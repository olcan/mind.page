import { expect, test, type Browser, type CDPSession, type Page } from '@playwright/test'
import { encryptWithSecret } from '../../src/crypto.js'
import { scrollOffset } from '../../src/scroll_offset.js'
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
  pageTop: number
  vpTop: number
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
      _page_top?: () => number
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
      pageTop: w._page_top?.() ?? 0,
      vpTop: window.visualViewport?.offsetTop ?? 0,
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
async function centerPointIn(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const pt = await page.evaluate(sel => {
    const el = document.querySelector<HTMLElement>(sel)
    if (!el) return null
    const r = el.getBoundingClientRect()
    const top = Math.max(r.top + 2, 10)
    const bottom = Math.min(r.bottom - 2, window.innerHeight - 10)
    if (bottom <= top || r.width <= 4) return null
    const x = Math.round(r.left + r.width / 2)
    const y = Math.round((top + bottom) / 2)
    const hit = document.elementFromPoint(x, y)
    if (!hit || (!el.contains(hit) && !hit.contains(el))) return null
    return { x, y }
  }, selector)
  expect(pt, `hit-testable center point inside ${selector}`).toBeTruthy()
  return pt!
}

async function scrollToQuietSub300(page: Page, y: number) {
  await page.evaluate(dest => window._scroll_to(dest), y)
  await waitFrames(page, 4)
}

type ViewportOverrides = {
  innerHeight?: number
  vpTop?: number
  vpHeight?: number
  vpWidth?: number
}

async function withViewportMetrics<T>(
  page: Page,
  overrides: ViewportOverrides,
  fn: () => Promise<T>,
): Promise<T> {
  await page.evaluate(ov => {
    type Saved = { obj: object; key: string; hadOwn: boolean; desc: PropertyDescriptor | undefined }
    const saved: Saved[] = []
    const apply = (obj: object, key: string, val: number) => {
      const hadOwn = Object.prototype.hasOwnProperty.call(obj, key)
      const desc = hadOwn ? Object.getOwnPropertyDescriptor(obj, key) : undefined
      saved.push({ obj, key, hadOwn, desc })
      Object.defineProperty(obj, key, { configurable: true, get: () => val })
    }
    if (ov.innerHeight !== undefined) apply(window, 'innerHeight', ov.innerHeight)
    const vv = window.visualViewport
    if (!vv && (ov.vpTop !== undefined || ov.vpHeight !== undefined || ov.vpWidth !== undefined)) {
      throw new Error('visualViewport unavailable')
    }
    if (vv) {
      if (ov.vpTop !== undefined) apply(vv, 'offsetTop', ov.vpTop)
      if (ov.vpHeight !== undefined) apply(vv, 'height', ov.vpHeight)
      if (ov.vpWidth !== undefined) apply(vv, 'width', ov.vpWidth)
    }
    ;(window as unknown as { __csSavedMetrics?: Saved[] }).__csSavedMetrics = saved
  }, overrides)
  try {
    return await fn()
  } finally {
    await page.evaluate(() => {
      const w = window as unknown as {
        __csSavedMetrics?: { obj: object; key: string; hadOwn: boolean; desc: PropertyDescriptor | undefined }[]
      }
      const saved = w.__csSavedMetrics ?? []
      for (let i = saved.length - 1; i >= 0; i--) {
        const entry = saved[i]
        if (entry.hadOwn && entry.desc) Object.defineProperty(entry.obj, entry.key, entry.desc)
        else delete (entry.obj as Record<string, unknown>)[entry.key]
      }
      delete w.__csSavedMetrics
    })
  }
}

type ScrollerWriteReport = {
  calls: { method: string; y: number }[]
  jumps: number
}

async function withScrollerWriteCounter<T>(
  page: Page,
  fn: () => Promise<T>,
): Promise<{ result: T; report: ScrollerWriteReport }> {
  await page.evaluate(() => {
    const w = window as unknown as {
      _scroller?: () => HTMLElement
      __csWriteTrap?: { stop: () => ScrollerWriteReport }
    }
    w.__csWriteTrap?.stop()
    const scroller = w._scroller?.() ?? document.body
    const calls: { method: string; y: number }[] = []
    let jumps = 0
    const onJump = () => {
      jumps++
    }
    window.addEventListener('mindpage-jump', onJump)

    const hadScrollTo = Object.prototype.hasOwnProperty.call(scroller, 'scrollTo')
    const origScrollToDesc = hadScrollTo ? Object.getOwnPropertyDescriptor(scroller, 'scrollTo') : undefined
    const origScrollTo = scroller.scrollTo
    scroller.scrollTo = function (this: HTMLElement, ...args: unknown[]) {
      const y =
        typeof args[0] === 'object' && args[0] !== null
          ? Number((args[0] as ScrollToOptions).top ?? 0)
          : Number(args[1] ?? 0)
      calls.push({ method: 'scrollTo', y })
      return origScrollTo.apply(this, args as Parameters<HTMLElement['scrollTo']>)
    } as typeof scroller.scrollTo

    const hadScrollBy = Object.prototype.hasOwnProperty.call(scroller, 'scrollBy')
    const origScrollByDesc = hadScrollBy ? Object.getOwnPropertyDescriptor(scroller, 'scrollBy') : undefined
    const origScrollBy = scroller.scrollBy
    scroller.scrollBy = function (this: HTMLElement, ...args: unknown[]) {
      const y =
        typeof args[0] === 'object' && args[0] !== null
          ? Number((args[0] as ScrollToOptions).top ?? 0)
          : Number(args[1] ?? 0)
      calls.push({ method: 'scrollBy', y })
      return origScrollBy.apply(this, args as Parameters<HTMLElement['scrollBy']>)
    } as typeof scroller.scrollBy

    const hadScrollTop = Object.prototype.hasOwnProperty.call(scroller, 'scrollTop')
    const origScrollTopDesc = hadScrollTop ? Object.getOwnPropertyDescriptor(scroller, 'scrollTop') : undefined
    const protoScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    if (protoScrollTop?.get && protoScrollTop?.set) {
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get() {
          return protoScrollTop.get!.call(this)
        },
        set(v: number) {
          calls.push({ method: 'scrollTop', y: v })
          protoScrollTop.set!.call(this, v)
        },
      })
    }

    let stopped = false
    w.__csWriteTrap = {
      stop: () => {
        if (stopped) return { calls, jumps }
        stopped = true
        window.removeEventListener('mindpage-jump', onJump)
        if (hadScrollTo && origScrollToDesc) Object.defineProperty(scroller, 'scrollTo', origScrollToDesc)
        else delete (scroller as unknown as Record<string, unknown>).scrollTo
        if (hadScrollBy && origScrollByDesc) Object.defineProperty(scroller, 'scrollBy', origScrollByDesc)
        else delete (scroller as unknown as Record<string, unknown>).scrollBy
        if (hadScrollTop && origScrollTopDesc) Object.defineProperty(scroller, 'scrollTop', origScrollTopDesc)
        else delete (scroller as unknown as Record<string, unknown>).scrollTop
        return { calls, jumps }
      },
    }
  })
  try {
    const result = await fn()
    const report = await page.evaluate(() => {
      const w = window as unknown as { __csWriteTrap?: { stop: () => ScrollerWriteReport } }
      const out = w.__csWriteTrap?.stop() ?? { calls: [], jumps: 0 }
      delete w.__csWriteTrap
      return out
    })
    return { result, report }
  } catch (err) {
    await page.evaluate(() => {
      const w = window as unknown as { __csWriteTrap?: { stop: () => ScrollerWriteReport } }
      w.__csWriteTrap?.stop()
      delete w.__csWriteTrap
    })
    throw err
  }
}

type LayoutTimerReport = {
  captured: boolean
  delay: number | null
  released: boolean
  cleared: boolean
  retries: number[]
}

type LayoutTimerRelease = {
  layouts: number
  pending: boolean
  retries: number[]
}

type LayoutTimerReleaseOpts = {
  holdNext?: boolean
  freshScrollMode?: 'body' | 'page'
}

type LayoutTimerHandle = {
  read: () => Promise<LayoutTimerReport>
  release: (opts?: LayoutTimerReleaseOpts) => Promise<LayoutTimerRelease>
}

const EMPTY_TIMER: LayoutTimerReport = { captured: false, delay: null, released: false, cleared: false, retries: [] }

async function withFirstLayoutTimer<T>(
  page: Page,
  opts: { hold: boolean },
  fn: (handle: LayoutTimerHandle) => Promise<T>,
): Promise<{ result: T; timer: LayoutTimerReport }> {
  await page.evaluate(hold => {
    type TimerTrap = {
      read: () => LayoutTimerReport
      release: (opts?: LayoutTimerReleaseOpts) => LayoutTimerRelease
      restore: () => LayoutTimerReport
    }
    const w = window as unknown as {
      __layoutCount?: number
      __layoutPending?: boolean
      __csTimerTrap?: TimerTrap
    }
    w.__csTimerTrap?.restore()
    if (w.__layoutPending) throw new Error('withFirstLayoutTimer requires a settled fixture (__layoutPending === false)')
    const origSet = window.setTimeout
    const origClear = window.clearTimeout
    let captured = false
    let delay: number | null = null
    let heldId: ReturnType<typeof window.setTimeout> | null = null
    let heldFn: ((...a: unknown[]) => void) | null = null
    let heldArgs: unknown[] = []
    let released = false
    let holdRetry = false
    let cleared = false
    let restored = false
    const retries: number[] = []
    const snap = (): LayoutTimerReport => ({ captured, delay, released, cleared, retries: retries.slice() })
    const clearHeld = () => {
      if (heldId !== null) {
        origClear.call(window, heldId)
        heldId = null
      }
    }
    window.setTimeout = function (...args: unknown[]) {
      const handler = args[0]
      const ms = args[1] === undefined ? 0 : Number(args[1])
      if (!captured && w.__layoutPending && typeof handler === 'function') {
        captured = true
        delay = ms
        heldFn = handler as (...a: unknown[]) => void
        heldArgs = args.slice(2)
        if (hold) return (heldId = origSet.call(window, () => {}, 600_000))
        released = true
        return origSet.apply(window, args as Parameters<typeof window.setTimeout>)
      }
      if (captured && typeof handler === 'function' && handler === heldFn) {
        retries.push(ms)
        if (holdRetry) {
          holdRetry = false
          released = false
          return (heldId = origSet.call(window, () => {}, 600_000))
        }
      }
      return origSet.apply(window, args as Parameters<typeof window.setTimeout>)
    } as unknown as typeof window.setTimeout
    window.clearTimeout = function (id?: ReturnType<typeof window.setTimeout>) {
      if (hold && heldId !== null && id === heldId) {
        cleared = true
        clearHeld()
        return
      }
      return origClear.call(window, id)
    } as unknown as typeof window.clearTimeout
    w.__csTimerTrap = {
      read: snap,
      release: (releaseOpts?: LayoutTimerReleaseOpts) => {
        if (hold && captured && !released && !cleared) {
          released = true
          holdRetry = !!releaseOpts?.holdNext
          clearHeld()
          try {
            // Freshness control: dispatch a same-position scroll on the mode's target immediately before
            // invoking the held callback so a slow driver cannot age lastScrollTime past 500 ms.
            if (releaseOpts?.freshScrollMode) {
              const s = (w as unknown as { _scroller?: () => HTMLElement })._scroller?.() ?? document.body
              const target: EventTarget = releaseOpts.freshScrollMode === 'page' ? window : s
              target.dispatchEvent(new Event('scroll'))
            }
            heldFn?.(...heldArgs)
          } finally {
            holdRetry = false
          }
        }
        return {
          layouts: w.__layoutCount ?? 0,
          pending: !!w.__layoutPending,
          retries: retries.slice(),
        }
      },
      restore: () => {
        if (!restored) {
          restored = true
          clearHeld()
          window.setTimeout = origSet
          window.clearTimeout = origClear
        }
        return snap()
      },
    }
  }, opts.hold)

  const handle: LayoutTimerHandle = {
    read: () =>
      page.evaluate(empty => {
        const w = window as unknown as { __csTimerTrap?: { read: () => LayoutTimerReport } }
        return w.__csTimerTrap?.read() ?? empty
      }, EMPTY_TIMER),
    release: (releaseOpts?: LayoutTimerReleaseOpts) =>
      page.evaluate(opts => {
        const w = window as unknown as {
          __layoutCount?: number
          __layoutPending?: boolean
          __csTimerTrap?: { release: (o?: LayoutTimerReleaseOpts) => LayoutTimerRelease }
        }
        return (
          w.__csTimerTrap?.release(opts) ?? {
            layouts: w.__layoutCount ?? 0,
            pending: !!w.__layoutPending,
            retries: [],
          }
        )
      }, releaseOpts),
  }

  try {
    const result = await fn(handle)
    const timer = await page.evaluate(empty => {
      const w = window as unknown as { __csTimerTrap?: { restore: () => LayoutTimerReport } }
      const out = w.__csTimerTrap?.restore() ?? empty
      delete w.__csTimerTrap
      return out
    }, EMPTY_TIMER)
    return { result, timer }
  } finally {
    if (!page.isClosed()) {
      await page.evaluate(() => {
        const w = window as unknown as { __csTimerTrap?: { restore: () => LayoutTimerReport } }
        w.__csTimerTrap?.restore()
        delete w.__csTimerTrap
      })
    }
  }
}

async function waitScrollStable(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>(resolve => {
        const scroller = (window as unknown as { _scroller?: () => HTMLElement })._scroller?.() ?? document.body
        let prev = scroller.scrollTop
        let stable = 0
        const step = () => {
          const cur = scroller.scrollTop
          if (Math.abs(cur - prev) <= 0.5 && ++stable >= 3) return resolve()
          if (Math.abs(cur - prev) > 0.5) {
            stable = 0
            prev = cur
          }
          requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
  )
}

function assertCollapsedWrite(
  label: string,
  mode: 'body' | 'page',
  before: ItemGeom,
  after: ItemGeom,
  report: ScrollerWriteReport,
) {
  expect(after.mode, `${label}: layout mode unchanged`).toBe(mode)
  expect(after.layouts, `${label}: exactly one layout pass`).toBe(before.layouts + 1)
  expect(after.pending, `${label}: layout settled`).toBe(false)
  expect(report.calls.length, `${label}: exactly one scroller write`).toBe(1)
  expect(report.calls[0].y, `${label}: write moved upward`).toBeLessThan(before.scrollTop)
  expect(report.jumps, `${label}: Page jump matches layout`).toBe(mode === 'page' ? 1 : 0)
  expect(
    Math.abs(after.cardRect.bottom - (after.vpTop + after.vh / 4)),
    `${label}: closed card bottom lands within 1 px of vpTop + vh/4`,
  ).toBeLessThanOrEqual(1)
}

async function readOffsetMetrics(page: Page) {
  return page.evaluate(() => ({
    innerHeight: window.innerHeight,
    bodyHeight: document.body.offsetHeight,
    clientWidth: document.documentElement.clientWidth,
    vvWidth: window.visualViewport?.width ?? null,
    vvHeight: window.visualViewport?.height ?? window.innerHeight,
    vvTop: window.visualViewport?.offsetTop ?? 0,
  }))
}

async function readInertLineRect(page: Page, itemId: string) {
  return page.evaluate(id => {
    const el = document.querySelector<HTMLElement>(`#item-${id} .inert-block .inert-line`)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, height: r.height, width: r.width }
  }, itemId)
}

async function ensureCodeToggleOpen(page: Page, cdp: CDPSession | null, itemId: string) {
  const openLoc = page.locator(`#item-${itemId} .cs-code-open`)
  if (await openLoc.isVisible()) return
  const g = await readGeometry(page, itemId)
  await scrollToQuietSub300(page, Math.max(g.pageTop, g.scrollTop + g.cardRect.top - 120))
  const closedPt = await centerPointIn(page, `#item-${itemId} .cs-code-closed`)
  await tapPoint(page, cdp, closedPt.x, closedPt.y)
  await expect(openLoc).toBeVisible({ timeout: 5_000 })
  await waitFrames(page, 4)
}

async function ensureInertOpen(page: Page, cdp: CDPSession | null, itemId: string) {
  const openedLoc = page.locator(`#item-${itemId} .inert-block.opened`)
  if (await openedLoc.isVisible()) return
  const line = await readInertLineRect(page, itemId)
  if (!line || line.top < 40 || line.bottom > 760) {
    const g = await readGeometry(page, itemId)
    await scrollToQuietSub300(page, Math.max(g.pageTop, g.scrollTop + g.cardRect.bottom - 200))
  }
  const linePt = await centerPointIn(page, `#item-${itemId} .inert-block .inert-line`)
  await tapPoint(page, cdp, linePt.x, linePt.y)
  await expect(openedLoc).toBeVisible({ timeout: 5_000 })
  await waitFrames(page, 4)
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

function makeCodeToggleNote(label: string, bodyHeight = 2200, trigger = 'toggle'): string {
  const closed =
    `<span class="cs-code-closed" style="display:none;cursor:pointer" ` +
    `onclick="event.stopPropagation();event.preventDefault();const c=this.closest('.container');c.querySelector('.cs-code-open').style.display='block';this.style.display='none';window._item_hooks?.[c.dataset.itemId]?.resize('${trigger}')">` +
    `show code section</span>`
  const open =
    `<div class="cs-code-open" style="cursor:pointer" ` +
    `onclick="event.stopPropagation();event.preventDefault();const c=this.closest('.container');this.style.display='none';c.querySelector('.cs-code-closed').style.display='inline';window._item_hooks?.[c.dataset.itemId]?.resize('${trigger}')">` +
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
  ctxOpts?: { viewport?: { width: number; height: number }; hasTouch?: boolean },
) {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const hasTouch = ctxOpts?.hasTouch ?? true
  const context = await browser.newContext({ viewport: ctxOpts?.viewport ?? { width: 430, height: 844 }, hasTouch })
  const page = await context.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const cdp = hasTouch && browserName === 'chromium' ? await context.newCDPSession(page) : null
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
      expect(beforeInert.mode, `${mode}: expected layout mode`).toBe(targetMode)
      expect(beforeInert.pending, `${mode}: premise — inert fixture is settled`).toBe(false)
      expect(
        beforeInert.itemRect.top,
        `${mode}: premise — inert item top is above viewport before collapse`,
      ).toBeLessThan(-1000)

      const collapsePt = await visiblePointIn(page, `#item-${replyId} .inert-block`)
      await startScrollTrace(page)
      const inertRun = await withScrollerWriteCounter(page, () =>
        withFirstLayoutTimer(page, { hold: false }, async () => {
          await tapPoint(page, cdp, collapsePt.x, collapsePt.y)
          await expect(page.locator(`#item-${replyId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
          await waitLayoutSettled(page, beforeInert.layouts + 1)
          const settled = await readGeometry(page, replyId)
          await finishScrollTraceAndAssertOnce(page, beforeInert.scrollTop, settled.scrollTop, `${mode} inert`)
          return settled
        }),
      )
      const afterInert = inertRun.result.result
      const inertTimer = inertRun.result.timer
      console.info(
        `[collapse_scroll ${browserName} ${mode} inert] delay=${inertTimer.delay} writes=${inertRun.report.calls.length} jumps=${inertRun.report.jumps} before scrollTop=${beforeInert.scrollTop.toFixed(1)} -> after scrollTop=${afterInert.scrollTop.toFixed(1)}`,
      )
      expect(inertTimer.captured, `${mode}: inert collapse captured layout timer`).toBe(true)
      expect(inertTimer.delay, `${mode}: quiet inert collapse requests delay 0`).toBe(0)
      expect(inertTimer.retries, `${mode}: quiet inert collapse needs no retry timer`).toEqual([])
      assertCollapsedWrite(`${mode} inert`, targetMode, beforeInert, afterInert, inertRun.report)
      expect(afterInert.firstLineRect.height, `${mode}: inert item first line has positive height`).toBeGreaterThan(0)
      expect(afterInert.firstLineRect.width, `${mode}: inert item first line has positive width`).toBeGreaterThan(0)
      expect(afterInert.firstLineRect.top, `${mode}: inert item first line top inside viewport`).toBeGreaterThanOrEqual(
        0,
      )
      expect(
        afterInert.firstLineRect.bottom,
        `${mode}: inert item first line bottom inside viewport`,
      ).toBeLessThanOrEqual(afterInert.vh)
      expect(afterInert.scrollTop, `${mode}: inert collapse had room above pageTop`).toBeGreaterThan(
        afterInert.pageTop + 1,
      )

      // 2) Item-code toggle (`resize('toggle')`): starts open, scroll deep inside, tap to collapse.
      const codeId = await itemIdByLabel(page, '#cs_code_toggle')
      const codeOpen = await readGeometry(page, codeId)
      expect(codeOpen.itemRect.height, `${mode}: item-code toggle starts tall`).toBeGreaterThan(1800)

      await scrollAndWaitQuiet(page, codeOpen.itemOffsetTop + 1300)
      const beforeCode = await readGeometry(page, codeId)
      expect(beforeCode.mode, `${mode}: expected layout mode`).toBe(targetMode)
      expect(beforeCode.pending, `${mode}: premise — code-toggle fixture is settled`).toBe(false)
      expect(
        beforeCode.itemRect.top,
        `${mode}: premise — item-code toggle top is above viewport before collapse`,
      ).toBeLessThan(-1000)

      const codePt = await visiblePointIn(page, `#item-${codeId} .cs-code-open`)
      await startScrollTrace(page)
      const codeRun = await withScrollerWriteCounter(page, () =>
        withFirstLayoutTimer(page, { hold: false }, async () => {
          await tapPoint(page, cdp, codePt.x, codePt.y)
          await expect(page.locator(`#item-${codeId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
          await waitLayoutSettled(page, beforeCode.layouts + 1)
          const settled = await readGeometry(page, codeId)
          await finishScrollTraceAndAssertOnce(page, beforeCode.scrollTop, settled.scrollTop, `${mode} code-toggle`)
          return settled
        }),
      )
      const afterCode = codeRun.result.result
      const codeTimer = codeRun.result.timer
      console.info(
        `[collapse_scroll ${browserName} ${mode} code-toggle] delay=${codeTimer.delay} writes=${codeRun.report.calls.length} jumps=${codeRun.report.jumps} before scrollTop=${beforeCode.scrollTop.toFixed(1)} -> after scrollTop=${afterCode.scrollTop.toFixed(1)}`,
      )
      expect(codeTimer.captured, `${mode}: code-toggle collapse captured layout timer`).toBe(true)
      expect(codeTimer.delay, `${mode}: quiet code-toggle collapse requests delay 0`).toBe(0)
      expect(codeTimer.retries, `${mode}: quiet code-toggle collapse needs no retry timer`).toEqual([])
      assertCollapsedWrite(`${mode} code-toggle`, targetMode, beforeCode, afterCode, codeRun.report)
      expect(afterCode.firstLineRect.height, `${mode}: code-toggle first line has positive height`).toBeGreaterThan(0)
      expect(afterCode.firstLineRect.width, `${mode}: code-toggle first line has positive width`).toBeGreaterThan(0)
      expect(afterCode.firstLineRect.top, `${mode}: code-toggle first line top inside viewport`).toBeGreaterThanOrEqual(
        0,
      )
      expect(
        afterCode.firstLineRect.bottom,
        `${mode}: code-toggle first line bottom inside viewport`,
      ).toBeLessThanOrEqual(afterCode.vh)
      expect(afterCode.scrollTop, `${mode}: code-toggle collapse had room above pageTop`).toBeGreaterThan(
        afterCode.pageTop + 1,
      )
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
      after.cardRect.bottom - after.vpTop,
      `${mode}: lower-200 closed card bottom stays at or below quarter line (b >= q)`,
    ).toBeGreaterThanOrEqual(after.vh / 4)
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

    expect(before.mode, `${mode}: expected layout mode`).toBe(mode)
    expect(before.pending, `${mode}: premise — expand fixture is settled`).toBe(false)
    const headPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    const { timer: expandTimer } = await withFirstLayoutTimer(page, { hold: false }, async () => {
      await tapPoint(page, cdp, headPt.x, headPt.y)
      await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
      await waitLayoutSettled(page, before.layouts + 1)
    })
    expect(expandTimer.captured, `${mode}: expand captured layout timer`).toBe(true)
    expect(expandTimer.delay, `${mode}: expand stays on ordinary 250 ms timer`).toBe(250)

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
      afterCollapse.cardRect.top - afterCollapse.vpTop,
      `${mode}: tall-preamble closed card top stays above viewport (t < 0)`,
    ).toBeLessThan(0)
    expect(
      afterCollapse.cardRect.bottom - afterCollapse.vpTop,
      `${mode}: tall-preamble closed card bottom stays at or below quarter line (b >= q)`,
    ).toBeGreaterThanOrEqual(afterCollapse.vh / 4)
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
    const beforeDocTop = before.scrollTop + before.cardRect.top
    const afterDocTop = after.scrollTop + after.cardRect.top
    console.info(
      `[collapse_scroll_b2 ${browserName} ${mode} sub-300] shrink=${shrink.toFixed(1)} ` +
        `before=${before.scrollTop.toFixed(1)} after=${after.scrollTop.toFixed(1)} ` +
        `cardBottom=${after.cardRect.bottom.toFixed(1)} layouts=${before.layouts}->${after.layouts}`,
    )
    expect(shrink, `${mode}: actual shrink is positive`).toBeGreaterThan(100)
    expect(shrink, `${mode}: actual shrink is under 300 px`).toBeLessThan(300)
    expect(
      Math.abs(afterDocTop - beforeDocTop),
      `${mode}: stable-top fixture kept card document top unchanged`,
    ).toBeLessThanOrEqual(1)
    expect(
      before.cardRect.bottom - shrink,
      `${mode}: premise — measured shrink leaves uncorrected closed bottom above vpTop`,
    ).toBeLessThan(before.vpTop)
    expect(after.scrollTop, `${mode}: sub-300 px collapse had room above pageTop`).toBeGreaterThan(after.pageTop + 1)
    expect(
      Math.abs(after.cardRect.bottom - (after.vpTop + after.vh / 4)),
      `${mode}: sub-300 px closed card bottom lands within 1 px of vpTop + vh/4`,
    ).toBeLessThanOrEqual(1)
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
    expect(before.mode, `${mode}: expected layout mode`).toBe(mode)
    expect(before.pending, `${mode}: premise — wheel control starts settled`).toBe(false)
    expect(before.itemRect.top, `${mode}: premise — item top far above viewport`).toBeLessThan(-1000)

    const collapsePt = await visiblePointIn(page, `#item-${id} .inert-block`)
    let readerPos: ItemGeom | null = null
    const wheelRun = await withScrollerWriteCounter(page, async () => {
      await withFirstLayoutTimer(page, { hold: true }, async timer => {
        await tapPoint(page, cdp, collapsePt.x, collapsePt.y)
        await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })

        const held = await timer.read()
        expect(held.captured, `${mode} wheel: captured first layout timer`).toBe(true)
        expect(held.delay, `${mode} wheel: quiet tap requested delay 0`).toBe(0)
        const mid = await readGeometry(page, id)
        expect(mid.pending, `${mode}: premise — layout pass held pending when reader scrolls`).toBe(true)
        expect(mid.layouts, `${mode}: premise — layout pass has not yet run`).toBe(before.layouts)

        await page.mouse.move(215, 420)
        await page.mouse.wheel(0, 180)
        await expect
          .poll(
            () => page.evaluate(() => (window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0),
            { timeout: 5_000 },
          )
          .toBeGreaterThan(before.readerSeq)
        await expect
          .poll(() => page.evaluate(() => (window._scroller?.() ?? document.body).scrollTop), { timeout: 5_000 })
          .toBeGreaterThan(before.scrollTop + 40)
        await waitScrollStable(page)

        readerPos = await readGeometry(page, id)
        expect(readerPos.layouts, `${mode}: premise — layout still held while reader scrolled`).toBe(before.layouts)

        const released = await timer.release()
        expect(released.layouts, `${mode} wheel: task recheck deferred layout after wheel`).toBe(before.layouts)
        expect(released.pending, `${mode} wheel: layout stays pending on ordinary timing`).toBe(true)
        expect(released.retries[0], `${mode} wheel: recheck handed off to 250 ms timer`).toBe(250)
      })
      await waitLayoutSettled(page, before.layouts + 1)
      return readGeometry(page, id)
    })
    const after = wheelRun.result
    expect(after.mode, `${mode}: wheel layout mode unchanged`).toBe(mode)
    expect(after.layouts, `${mode} wheel: single ordinary layout pass completed`).toBe(before.layouts + 1)
    expect(wheelRun.report.calls, `${mode}: reader wheel cancelled collapse scroll (zero writes)`).toEqual([])
    expect(wheelRun.report.jumps, `${mode}: reader wheel cancelled Page jump`).toBe(0)
    expect(
      Math.abs(after.scrollTop - readerPos!.scrollTop),
      `${mode}: reader scroll wins — scroll stays within 1 px of where reader scrolled`,
    ).toBeLessThanOrEqual(1)

    // Also verify a keypress before the delay-0 task runs fails the task recheck (hands off to 250 ms) and cancels.
    const headAgain = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, headAgain.itemOffsetTop - 120)
    const reopenPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    await tapPoint(page, cdp, reopenPt.x, reopenPt.y)
    await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page)

    const reopened = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, reopened.itemOffsetTop + 1300)
    const beforeKey = await readGeometry(page, id)
    expect(beforeKey.mode, `${mode}: expected layout mode`).toBe(mode)
    expect(beforeKey.pending, `${mode}: premise — key control starts settled`).toBe(false)
    expect(beforeKey.itemRect.top, `${mode}: premise — item top far above viewport before typed control`).toBeLessThan(
      -1000,
    )

    const collapsePt2 = await visiblePointIn(page, `#item-${id} .inert-block`)
    const keyRun = await withScrollerWriteCounter(page, async () => {
      await withFirstLayoutTimer(page, { hold: true }, async timer => {
        await tapPoint(page, cdp, collapsePt2.x, collapsePt2.y)
        await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })

        const held = await timer.read()
        expect(held.captured, `${mode} key: captured first layout timer`).toBe(true)
        expect(held.delay, `${mode} key: quiet tap requested delay 0`).toBe(0)
        const midKey = await readGeometry(page, id)
        expect(midKey.pending, `${mode}: premise — layout held pending when reader types`).toBe(true)
        expect(midKey.layouts, `${mode}: premise — layout not yet run before keypress`).toBe(beforeKey.layouts)

        await page.keyboard.press('Shift')
        const released = await timer.release()
        expect(released.layouts, `${mode} key: task recheck deferred layout after keypress`).toBe(beforeKey.layouts)
        expect(released.pending, `${mode} key: layout stays pending on ordinary timing`).toBe(true)
        expect(released.retries, `${mode} key: recheck handed off to ordinary 250 ms timer`).toEqual([250])
      })
      await waitLayoutSettled(page, beforeKey.layouts + 1)
      return readGeometry(page, id)
    })
    const afterKey = keyRun.result
    expect(afterKey.mode, `${mode}: key layout mode unchanged`).toBe(mode)
    expect(afterKey.layouts, `${mode} key: single ordinary layout pass completed`).toBe(beforeKey.layouts + 1)
    expect(keyRun.report.calls, `${mode}: keypress cancelled collapse scroll (zero writes)`).toEqual([])
    expect(keyRun.report.jumps, `${mode}: keypress cancelled Page jump`).toBe(0)
    expect(
      Math.abs(afterKey.scrollTop - beforeKey.scrollTop),
      `${mode}: reader keypress before layout cancels collapse scroll within 1 px`,
    ).toBeLessThanOrEqual(1)
  })
})

test('ordinary 250 ms path: recent scroll/wheel event controls, non-toggle resize, scripted toggle, already-pending pass, and editor-focused collapse in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const notes = [
    ...FILLER_TOP,
    ...FILLER_BOTTOM,
    makeCodeToggleNote('#cs_ord_nontoggle', 2200, 'content'),
    '#cs_ord_editor editable note with enough text for a caret\n\nsecond line of editable note',
    makeCodeToggleNote('#cs_ord_code'),
    makeInertNote('#cs_ord_reply', makeTallInertBody(90)),
  ]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const replyId = await itemIdByLabel(page, '#cs_ord_reply')
    const codeId = await itemIdByLabel(page, '#cs_ord_code')
    const nonToggleId = await itemIdByLabel(page, '#cs_ord_nontoggle')
    const editorId = await itemIdByLabel(page, '#cs_ord_editor')

    const openReplyAndScrollDeep = async () => {
      const h = await readGeometry(page, replyId)
      await scrollAndWaitQuiet(page, h.itemOffsetTop - 120)
      const openPt = await visiblePointIn(page, `#item-${replyId} .inert-block .inert-line`)
      await tapPoint(page, cdp, openPt.x, openPt.y)
      await expect(page.locator(`#item-${replyId} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
      await waitLayoutSettled(page)
      const opened = await readGeometry(page, replyId)
      expect(opened.itemRect.height, `${mode}: opened reply is tall`).toBeGreaterThan(1800)
      await scrollAndWaitQuiet(page, opened.itemOffsetTop + 1300)
      return readGeometry(page, replyId)
    }

    const withTrustedClickEvent = async <T>(
      kind: 'scroll' | 'wheel',
      fn: () => Promise<T>,
    ): Promise<{ value: T; fired: boolean }> => {
      await page.evaluate(
        ([k, m]) => {
          const w = window as unknown as {
            _scroller?: () => HTMLElement
            __csClickEvent?: { fired: boolean; cleanup: () => void }
          }
          w.__csClickEvent?.cleanup()
          const state = {
            fired: false,
            cleanup: () => {
              window.removeEventListener('click', onClick, { capture: true })
            },
          }
          const onClick = (e: MouseEvent) => {
            if (!e.isTrusted) return
            state.fired = true
            state.cleanup()
            if (k === 'scroll') {
              const target: EventTarget = m === 'page' ? window : (w._scroller?.() ?? document.body)
              target.dispatchEvent(new Event('scroll'))
            } else {
              window.dispatchEvent(new WheelEvent('wheel', { deltaY: 0 }))
            }
          }
          w.__csClickEvent = state
          window.addEventListener('click', onClick, { capture: true })
        },
        [kind, mode] as const,
      )
      try {
        const value = await fn()
        const fired = await page.evaluate(() => {
          const w = window as unknown as { __csClickEvent?: { fired: boolean; cleanup: () => void } }
          const out = !!w.__csClickEvent?.fired
          w.__csClickEvent?.cleanup()
          delete w.__csClickEvent
          return out
        })
        return { value, fired }
      } finally {
        if (!page.isClosed()) {
          await page.evaluate(() => {
            const w = window as unknown as { __csClickEvent?: { cleanup: () => void } }
            w.__csClickEvent?.cleanup()
            delete w.__csClickEvent
          })
        }
      }
    }

    // 1a) Event control: synchronous scroll event on mode's scroll target just before toggle resize
    // (`lastScrollTime < 500`, `lastReaderScrollTime >= 500`).
    const beforeScroll = await openReplyAndScrollDeep()
    expect(beforeScroll.mode, `${mode}: expected layout mode`).toBe(mode)
    const readerTimeBeforeScroll = await page.evaluate(
      () => (window as unknown as { _last_reader_scroll_time?: number })._last_reader_scroll_time ?? 0,
    )
    const ptScroll = await visiblePointIn(page, `#item-${replyId} .inert-block`)
    const scrollCtrl = await withTrustedClickEvent('scroll', () =>
      withScrollerWriteCounter(page, () =>
        withFirstLayoutTimer(page, { hold: false }, async () => {
          await tapPoint(page, cdp, ptScroll.x, ptScroll.y)
          await expect(page.locator(`#item-${replyId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
          await waitLayoutSettled(page, beforeScroll.layouts + 1)
          return readGeometry(page, replyId)
        }),
      ),
    )
    const readerTimeAfterScroll = await page.evaluate(
      () => (window as unknown as { _last_reader_scroll_time?: number })._last_reader_scroll_time ?? 0,
    )
    expect(scrollCtrl.fired, `${mode} recent-scroll event control: capture listener fired on trusted click`).toBe(true)
    expect(scrollCtrl.value.result.result.readerSeq, `${mode} recent-scroll event control: readerSeq unchanged`).toBe(
      beforeScroll.readerSeq,
    )
    expect(readerTimeAfterScroll, `${mode} recent-scroll event control: reader clock unchanged`).toBe(
      readerTimeBeforeScroll,
    )
    expect(scrollCtrl.value.result.timer.captured, `${mode} recent-scroll event control: captured timer`).toBe(true)
    expect(
      scrollCtrl.value.result.timer.delay,
      `${mode} recent-scroll event control: stays on ordinary 250 ms timer`,
    ).toBe(250)
    assertCollapsedWrite(
      `${mode} recent-scroll event control`,
      mode,
      beforeScroll,
      scrollCtrl.value.result.result,
      scrollCtrl.value.report,
    )

    // 1b) Event control: synchronous zero-movement wheel event on window just before toggle resize
    // (`lastReaderScrollTime < 500`, `lastScrollTime >= 500`).
    const beforeWheel = await openReplyAndScrollDeep()
    const readerTimeBeforeWheel = await page.evaluate(
      () => (window as unknown as { _last_reader_scroll_time?: number })._last_reader_scroll_time ?? 0,
    )
    const ptWheel = await visiblePointIn(page, `#item-${replyId} .inert-block`)
    const wheelCtrl = await withTrustedClickEvent('wheel', () =>
      withScrollerWriteCounter(page, () =>
        withFirstLayoutTimer(page, { hold: false }, async () => {
          await tapPoint(page, cdp, ptWheel.x, ptWheel.y)
          await expect(page.locator(`#item-${replyId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
          await waitLayoutSettled(page, beforeWheel.layouts + 1)
          return readGeometry(page, replyId)
        }),
      ),
    )
    const readerTimeAfterWheel = await page.evaluate(
      () => (window as unknown as { _last_reader_scroll_time?: number })._last_reader_scroll_time ?? 0,
    )
    expect(wheelCtrl.fired, `${mode} recent-wheel event control: capture listener fired on trusted click`).toBe(true)
    expect(wheelCtrl.value.result.result.readerSeq, `${mode} recent-wheel event control: readerSeq incremented`).toBe(
      beforeWheel.readerSeq + 1,
    )
    expect(readerTimeAfterWheel, `${mode} recent-wheel event control: reader clock advanced`).toBeGreaterThan(
      readerTimeBeforeWheel,
    )
    expect(wheelCtrl.value.result.timer.captured, `${mode} recent-wheel event control: captured timer`).toBe(true)
    expect(
      wheelCtrl.value.result.timer.delay,
      `${mode} recent-wheel event control: stays on ordinary 250 ms timer`,
    ).toBe(250)
    assertCollapsedWrite(
      `${mode} recent-wheel event control`,
      mode,
      beforeWheel,
      wheelCtrl.value.result.result,
      wheelCtrl.value.report,
    )

    // 2a) Non-toggle shrink from trusted user tap stays on ordinary 250 ms path with zero scroller writes.
    const ntOpen = await readGeometry(page, nonToggleId)
    await scrollAndWaitQuiet(page, ntOpen.itemOffsetTop + 1300)
    const beforeNT = await readGeometry(page, nonToggleId)
    expect(beforeNT.pending, `${mode} non-toggle: settled before tap`).toBe(false)
    const ntPt = await visiblePointIn(page, `#item-${nonToggleId} .cs-code-open`)
    const ntRun = await withScrollerWriteCounter(page, () =>
      withFirstLayoutTimer(page, { hold: false }, async () => {
        await tapPoint(page, cdp, ntPt.x, ntPt.y)
        await expect(page.locator(`#item-${nonToggleId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitLayoutSettled(page, beforeNT.layouts + 1)
        return readGeometry(page, nonToggleId)
      }),
    )
    expect(ntRun.result.timer.captured, `${mode} non-toggle: captured timer`).toBe(true)
    expect(ntRun.result.timer.delay, `${mode} non-toggle: stays on ordinary 250 ms timer`).toBe(250)
    expect(ntRun.result.result.layouts, `${mode} non-toggle: one layout pass`).toBe(beforeNT.layouts + 1)
    expect(ntRun.report.calls, `${mode} non-toggle: zero scroller writes`).toEqual([])
    expect(ntRun.report.jumps, `${mode} non-toggle: zero Page jumps`).toBe(0)

    // 2b) Scripted (non-user) toggle shrink stays on ordinary 250 ms path (`userInput() === false`).
    const codeOpen = await readGeometry(page, codeId)
    await scrollAndWaitQuiet(page, codeOpen.itemOffsetTop + 1300)
    const beforeScripted = await readGeometry(page, codeId)
    expect(beforeScripted.pending, `${mode} scripted-toggle: settled before click`).toBe(false)
    const scriptedRun = await withFirstLayoutTimer(page, { hold: false }, async () => {
      await page.evaluate(itemId => {
        const el = document.querySelector<HTMLElement>(`#item-${itemId} .cs-code-open`)
        el?.click()
      }, codeId)
      await expect(page.locator(`#item-${codeId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
      await waitLayoutSettled(page, beforeScripted.layouts + 1)
      return readGeometry(page, codeId)
    })
    expect(scriptedRun.timer.captured, `${mode} scripted-toggle: captured timer`).toBe(true)
    expect(scriptedRun.timer.delay, `${mode} scripted-toggle: stays on ordinary 250 ms timer`).toBe(250)
    expect(scriptedRun.result.layouts, `${mode} scripted-toggle: one layout pass`).toBe(beforeScripted.layouts + 1)

    // 3) Collapse while a layout pass is already pending leaves that existing pass alone (no delay-0 takeover).
    const beforePend = await openReplyAndScrollDeep()
    expect(beforePend.pending, `${mode} pending-pass: settled before triggering pending layout`).toBe(false)
    const pendPt = await visiblePointIn(page, `#item-${replyId} .inert-block`)
    const pendRun = await withScrollerWriteCounter(page, () =>
      withFirstLayoutTimer(page, { hold: true }, async timer => {
        await page.evaluate(itemId => {
          const c = document.querySelector<HTMLElement>(`#super-container-${itemId} > .container`)
          const openEl = c?.querySelector<HTMLElement>('.cs-code-open')
          const closedEl = c?.querySelector<HTMLElement>('.cs-code-closed')
          if (!c || !openEl || !closedEl) throw new Error('missing non-toggle elements')
          openEl.style.display = 'block'
          closedEl.style.display = 'none'
          ;(window as unknown as { _item_hooks?: Record<string, { resize: (t: string) => void }> })._item_hooks?.[
            itemId
          ]?.resize('content')
        }, nonToggleId)
        const held = await timer.read()
        expect(held.captured, `${mode} pending-pass: captured existing non-toggle timer`).toBe(true)
        expect(held.delay, `${mode} pending-pass: existing non-toggle timer is 250 ms`).toBe(250)
        const midPend = await readGeometry(page, replyId)
        expect(midPend.pending, `${mode} pending-pass: layoutPending is true before collapse tap`).toBe(true)
        expect(midPend.layouts, `${mode} pending-pass: no layout ran yet`).toBe(beforePend.layouts)

        await tapPoint(page, cdp, pendPt.x, pendPt.y)
        await expect(page.locator(`#item-${replyId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
        await waitFrames(page, 2)

        const whileHeld = await readGeometry(page, replyId)
        const stateWhileHeld = await timer.read()
        expect(stateWhileHeld.cleared, `${mode} pending-pass: existing layout timer was not cleared`).toBe(false)
        expect(whileHeld.pending, `${mode} pending-pass: existing pass remains pending until released`).toBe(true)
        expect(whileHeld.layouts, `${mode} pending-pass: collapse did not run ahead of pending pass`).toBe(
          beforePend.layouts,
        )
        expect(Math.abs(whileHeld.scrollTop - beforePend.scrollTop), `${mode} pending-pass: no premature scroll`)
          .toBeLessThanOrEqual(1)

        await timer.release()
        await waitLayoutSettled(page, beforePend.layouts + 1)
        return readGeometry(page, replyId)
      }),
    )
    assertCollapsedWrite(`${mode} pending-pass`, mode, beforePend, pendRun.result.result, pendRun.report)

    // 4) Editor-focused collapse stays on the ordinary 250 ms path, keeps editor focus, and scrolls up once.
    const edGeom = await readGeometry(page, editorId)
    await scrollAndWaitQuiet(page, edGeom.itemOffsetTop - 120)
    await page.locator(`#item-${editorId} p`).first().click()
    await expect(page.locator(`#textarea-${editorId}`)).toBeFocused({ timeout: 5_000 })
    await waitLayoutSettled(page)

    const beforeEd = await openReplyAndScrollDeep()
    await page.evaluate(id => {
      const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(4, 4)
    }, editorId)
    await waitFrames(page, 2)
    expect(beforeEd.pending, `${mode} editor-collapse: settled before collapse`).toBe(false)
    expect(
      await page.evaluate(() => document.activeElement?.id ?? null),
      `${mode} editor-collapse: premise — editor focused before collapse tap`,
    ).toBe(`textarea-${editorId}`)

    const edPt = await visiblePointIn(page, `#item-${replyId} .inert-block`)
    const edRun = await withScrollerWriteCounter(page, () =>
      withFirstLayoutTimer(page, { hold: false }, async () => {
        await tapPoint(page, cdp, edPt.x, edPt.y)
        await expect(page.locator(`#item-${replyId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
        await waitLayoutSettled(page, beforeEd.layouts + 1)
        return readGeometry(page, replyId)
      }),
    )
    expect(edRun.result.timer.captured, `${mode} editor-collapse: captured layout timer`).toBe(true)
    expect(edRun.result.timer.delay, `${mode} editor-collapse: stays on ordinary 250 ms timer`).toBe(250)
    assertCollapsedWrite(`${mode} editor-collapse`, mode, beforeEd, edRun.result.result, edRun.report)
    expect(
      await page.evaluate(() => document.activeElement?.id ?? null),
      `${mode} editor-collapse: editor kept keyboard focus after collapse`,
    ).toBe(`textarea-${editorId}`)
    await page.keyboard.press('Escape')
    await expect(page.locator(`#textarea-${editorId}`)).toBeHidden({ timeout: 5_000 })
    await waitLayoutSettled(page)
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

const PREAMBLE_Q_HTML = '<div style="height: 360px">tall preamble for quarter-line checks</div>\n\n'

for (const targetMode of ['body', 'page'] as const) {
  const rowTitle =
    targetMode === 'body'
      ? 'Body (old layout) · collapse to the quarter line'
      : 'Page · collapse to the quarter line'
  test(rowTitle, async ({ browser, browserName }) => {
    const notes = [
      ...FILLER_BOTTOM,
      makeCodeToggleNote('#cs_small_q', 180),
      makeInertNote('#cs_preamble_q', makeTallInertBody(3), PREAMBLE_Q_HTML),
      ...FILLER_TOP,
    ]
    await runInLayouts(browser, browserName, notes, [targetMode], async ({ page, cdp, mode }) => {
      expect(mode, 'expected target layout').toBe(targetMode)

      // Measure closed small-toggle geometry first (starts open).
      const smallId = await itemIdByLabel(page, '#cs_small_q')
      const smallInit = await readGeometry(page, smallId)
      await scrollToQuietSub300(page, smallInit.scrollTop + smallInit.cardRect.top - 120)
      const firstClosePt = await visiblePointIn(page, `#item-${smallId} .cs-code-open`)
      await tapPoint(page, cdp, firstClosePt.x, firstClosePt.y)
      await expect(page.locator(`#item-${smallId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
      await waitFrames(page, 6)
      const smallClosed = await readGeometry(page, smallId)
      const smallH = smallClosed.cardRect.height
      const smallDocTop = smallClosed.scrollTop + smallClosed.cardRect.top
      const q = smallClosed.vh / 4
      expect(smallH, `${mode}: small closed height > 1 so b = 1 clips top`).toBeGreaterThan(1)
      expect(smallH, `${mode}: small closed height < q`).toBeLessThan(q)

      // 1) b = 1 (sliver) -> moves up q - 1; 2) b = -4 (narrow miss above screen) -> moves up q + 4.
      for (const spec of [
        { name: 'b = 1', targetB: 1, nominalUp: q - 1 },
        { name: 'b = -4', targetB: -4, nominalUp: q + 4 },
      ]) {
        await ensureCodeToggleOpen(page, cdp, smallId)
        await scrollToQuietSub300(page, Math.round(smallDocTop + smallH - spec.targetB))
        const before = await readGeometry(page, smallId)
        const uncorrectedB = before.cardRect.top + smallH - before.vpTop
        const t = before.cardRect.top - before.vpTop
        expect(before.pending, `${mode} ${spec.name}: no pending layout before tap`).toBe(false)
        expect(t, `${mode} ${spec.name}: clipped above viewport (t < 0)`).toBeLessThan(0)
        expect(Math.abs(uncorrectedB - spec.targetB), `${mode} ${spec.name}: uncorrected b matches`).toBeLessThanOrEqual(
          1,
        )
        if (spec.targetB > 0) expect(uncorrectedB, `${mode} ${spec.name}: positive sliver > 0`).toBeGreaterThan(0)
        else expect(uncorrectedB, `${mode} ${spec.name}: strictly above viewport < 0`).toBeLessThan(0)
        expect(before.scrollTop - before.pageTop, `${mode} ${spec.name}: room to scroll`).toBeGreaterThan(
          spec.nominalUp + 20,
        )

        const pt = await visiblePointIn(page, `#item-${smallId} .cs-code-open`)
        const { result: after, report } = await withScrollerWriteCounter(page, async () => {
          await tapPoint(page, cdp, pt.x, pt.y)
          await expect(page.locator(`#item-${smallId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
          await waitFrames(page, 6)
          return readGeometry(page, smallId)
        })
        const expectedUp = q - uncorrectedB
        const movedUp = before.scrollTop - after.scrollTop
        expect(report.calls.length, `${mode} ${spec.name}: exactly one scroller write`).toBe(1)
        if (mode === 'page') expect(report.jumps, `${mode} ${spec.name}: one Page jump`).toBe(1)
        expect(Math.abs(movedUp - expectedUp), `${mode} ${spec.name}: upward travel matches q - b`).toBeLessThanOrEqual(
          1,
        )
        expect(Math.abs(movedUp - spec.nominalUp), `${mode} ${spec.name}: matches nominal travel`).toBeLessThanOrEqual(
          1.5,
        )
        expect(
          Math.abs(after.cardRect.bottom - (after.vpTop + q)),
          `${mode} ${spec.name}: closed bottom lands at vpTop + q`,
        ).toBeLessThanOrEqual(1)
        expect(after.layouts, `${mode} ${spec.name}: sub-300 px queued no layout`).toBe(before.layouts)
      }

      // Measure tall-preamble closed geometry first (starts closed).
      const preId = await itemIdByLabel(page, '#cs_preamble_q')
      const preInit = await readGeometry(page, preId)
      const preDocTop = preInit.scrollTop + preInit.cardRect.top
      const preH = preInit.cardRect.height
      const preLineInit = await readInertLineRect(page, preId)
      expect(preLineInit, `${mode}: preamble closed inert line exists`).toBeTruthy()
      const preLineTopOffset = preLineInit!.top - preInit.cardRect.top
      const preLineHeight = preLineInit!.height
      expect(preH, `${mode}: tall-preamble closed height exceeds q + 50 so t < 0`).toBeGreaterThan(q + 50)

      // 3) b = q - 4 (tall preamble, t < 0): moves up 4 px and keeps fully visible closed line visible.
      await ensureInertOpen(page, cdp, preId)
      await scrollToQuietSub300(page, Math.round(preDocTop + preH - (q - 4)))
      const beforeQMinus4 = await readGeometry(page, preId)
      const uncorrectedQM4 = beforeQMinus4.cardRect.top + preH - beforeQMinus4.vpTop
      expect(beforeQMinus4.cardRect.top - beforeQMinus4.vpTop, `${mode} q-4: t < 0`).toBeLessThan(0)
      expect(Math.abs(uncorrectedQM4 - (q - 4)), `${mode} q-4: uncorrected b near q - 4`).toBeLessThanOrEqual(1)
      expect(uncorrectedQM4, `${mode} q-4: strictly above quarter line`).toBeLessThan(q - 2)
      expect(
        beforeQMinus4.cardRect.top + preLineTopOffset,
        `${mode} q-4: closed line already inside viewport top before move`,
      ).toBeGreaterThanOrEqual(beforeQMinus4.vpTop)
      expect(
        beforeQMinus4.cardRect.top + preLineTopOffset + preLineHeight,
        `${mode} q-4: closed line already inside viewport bottom before move`,
      ).toBeLessThanOrEqual(beforeQMinus4.vpTop + beforeQMinus4.vh)

      const qm4Pt = await visiblePointIn(page, `#item-${preId} .inert-block`)
      const qm4Run = await withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, qm4Pt.x, qm4Pt.y)
        await expect(page.locator(`#item-${preId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
        await waitFrames(page, 6)
        return { geom: await readGeometry(page, preId), line: await readInertLineRect(page, preId) }
      })
      const afterQM4 = qm4Run.result.geom
      const movedQM4 = beforeQMinus4.scrollTop - afterQM4.scrollTop
      expect(qm4Run.report.calls.length, `${mode} q-4: exactly one scroller write`).toBe(1)
      if (mode === 'page') expect(qm4Run.report.jumps, `${mode} q-4: one Page jump`).toBe(1)
      expect(Math.abs(movedQM4 - (q - uncorrectedQM4)), `${mode} q-4: upward travel matches q - b`).toBeLessThanOrEqual(
        1,
      )
      expect(Math.abs(movedQM4 - 4), `${mode} q-4: upward travel near 4 px`).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(afterQM4.cardRect.bottom - (afterQM4.vpTop + q)),
        `${mode} q-4: closed bottom lands at vpTop + q`,
      ).toBeLessThanOrEqual(1)
      expect(afterQM4.cardRect.top - afterQM4.vpTop, `${mode} q-4: card top still clipped`).toBeLessThan(0)
      expect(qm4Run.result.line, `${mode} q-4: closed line exists after move`).toBeTruthy()
      expect(qm4Run.result.line!.top, `${mode} q-4: closed line stays inside viewport top`).toBeGreaterThanOrEqual(
        afterQM4.vpTop,
      )
      expect(qm4Run.result.line!.bottom, `${mode} q-4: closed line stays inside viewport bottom`).toBeLessThanOrEqual(
        afterQM4.vpTop + afterQM4.vh,
      )

      // 4) b = q (exact equality via temporary vpTop from measured fractional closed bottom): zero writes.
      await scrollToQuietSub300(page, Math.round(preDocTop + preH - (q + 20)))
      const closedExactRef = await readGeometry(page, preId)
      const exactVpTop = closedExactRef.cardRect.bottom - q
      expect(exactVpTop, `${mode} b=q: positive temporary vpTop`).toBeGreaterThan(10)
      expect(closedExactRef.cardRect.top - exactVpTop, `${mode} b=q: t < 0`).toBeLessThan(0)
      expect(exactVpTop + q - closedExactRef.cardRect.bottom, `${mode} b=q: IEEE-754 exact zero`).toBe(0)

      await ensureInertOpen(page, cdp, preId)
      await scrollToQuietSub300(page, closedExactRef.scrollTop)
      const beforeExact = await readGeometry(page, preId)
      expect(beforeExact.scrollTop, `${mode} b=q: returned to exact measured scrollTop`).toBe(closedExactRef.scrollTop)
      expect(beforeExact.cardRect.top, `${mode} b=q: stable card top`).toBe(closedExactRef.cardRect.top)
      const exactPt = await visiblePointIn(page, `#item-${preId} .inert-block`)
      const exactRun = await withViewportMetrics(page, { vpTop: exactVpTop }, () =>
        withScrollerWriteCounter(page, async () => {
          await tapPoint(page, cdp, exactPt.x, exactPt.y)
          await expect(page.locator(`#item-${preId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
          await waitFrames(page, 6)
          return readGeometry(page, preId)
        }),
      )
      expect(exactRun.result.cardRect.top - exactRun.result.vpTop, `${mode} b=q: t < 0 after close`).toBeLessThan(0)
      expect(
        exactRun.result.vpTop + exactRun.result.vh / 4 - exactRun.result.cardRect.bottom,
        `${mode} b=q: exact up === 0`,
      ).toBe(0)
      expect(exactRun.report.calls, `${mode} b=q: zero scroller writes at exact quarter line`).toEqual([])
      expect(exactRun.report.jumps, `${mode} b=q: zero Page jump announcements`).toBe(0)
      expect(exactRun.result.scrollTop, `${mode} b=q: scrollTop unchanged`).toBe(beforeExact.scrollTop)

      // 5) b = q + 2 (below quarter line, tall preamble t < 0): zero writes.
      await ensureInertOpen(page, cdp, preId)
      await scrollToQuietSub300(page, Math.round(preDocTop + preH - (q + 2)))
      const beforeQP2 = await readGeometry(page, preId)
      const uncorrectedQP2 = beforeQP2.cardRect.top + preH - beforeQP2.vpTop
      expect(beforeQP2.cardRect.top - beforeQP2.vpTop, `${mode} q+2: t < 0`).toBeLessThan(0)
      expect(uncorrectedQP2, `${mode} q+2: strictly below quarter line`).toBeGreaterThan(q + 0.5)
      expect(Math.abs(uncorrectedQP2 - (q + 2)), `${mode} q+2: uncorrected b near q + 2`).toBeLessThanOrEqual(1)
      const qp2Pt = await visiblePointIn(page, `#item-${preId} .inert-block`)
      const qp2Run = await withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, qp2Pt.x, qp2Pt.y)
        await expect(page.locator(`#item-${preId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, preId)
      })
      expect(qp2Run.report.calls, `${mode} q+2: zero scroller writes below quarter line`).toEqual([])
      expect(qp2Run.report.jumps, `${mode} q+2: zero Page jump announcements`).toBe(0)
      expect(qp2Run.result.scrollTop, `${mode} q+2: scrollTop unchanged`).toBe(beforeQP2.scrollTop)
      expect(qp2Run.result.cardRect.bottom - qp2Run.result.vpTop, `${mode} q+2: b > q`).toBeGreaterThan(q)
    })
  })
}

test('top-edge guard spares wholly visible cards and clips at vpTop in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const notes = [...FILLER_BOTTOM, makeCodeToggleNote('#cs_top_guard', 180), ...FILLER_TOP]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const id = await itemIdByLabel(page, '#cs_top_guard')
    const init = await readGeometry(page, id)
    await scrollToQuietSub300(page, init.scrollTop + init.cardRect.top - 120)
    const firstPt = await visiblePointIn(page, `#item-${id} .cs-code-open`)
    await tapPoint(page, cdp, firstPt.x, firstPt.y)
    await expect(page.locator(`#item-${id} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
    await waitFrames(page, 6)

    const closed = await readGeometry(page, id)
    const closedH = closed.cardRect.height
    const docTop = closed.scrollTop + closed.cardRect.top
    const q = closed.vh / 4
    expect(closedH, `${mode}: small toggle closed height < q`).toBeLessThan(q - 40)

    // 1) Positive top (0 < t < b < q) with ample travel: zero writes.
    await ensureCodeToggleOpen(page, cdp, id)
    await scrollToQuietSub300(page, Math.round(docTop - 8))
    const beforePos = await readGeometry(page, id)
    expect(beforePos.scrollTop - beforePos.pageTop, `${mode} t>0: ample travel`).toBeGreaterThan(q)
    expect(beforePos.cardRect.top - beforePos.vpTop, `${mode} t>0: positive top`).toBeGreaterThan(0)
    expect(beforePos.cardRect.top + closedH - beforePos.vpTop, `${mode} t>0: b < q`).toBeLessThan(q)
    const posPt = await visiblePointIn(page, `#item-${id} .cs-code-open`)
    const posRun = await withScrollerWriteCounter(page, async () => {
      await tapPoint(page, cdp, posPt.x, posPt.y)
      await expect(page.locator(`#item-${id} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
      await waitFrames(page, 6)
      return readGeometry(page, id)
    })
    expect(posRun.report.calls, `${mode} t>0: zero writes for wholly visible card above q`).toEqual([])
    expect(posRun.report.jumps, `${mode} t>0: zero Page jumps`).toBe(0)
    expect(posRun.result.scrollTop, `${mode} t>0: scrollTop unchanged`).toBe(beforePos.scrollTop)

    // 2) Exact t = 0 with vpTop ≈ 20 (b < q): zero writes.
    await ensureCodeToggleOpen(page, cdp, id)
    await scrollToQuietSub300(page, Math.round(docTop - 20))
    const beforeZero = await readGeometry(page, id)
    const vpTopZero = beforeZero.cardRect.top
    expect(vpTopZero, `${mode} t=0: vpTop near 20`).toBeGreaterThan(15)
    expect(vpTopZero, `${mode} t=0: vpTop near 20`).toBeLessThan(25)
    expect(closedH, `${mode} t=0: b < q`).toBeLessThan(q)
    const zeroPt = await visiblePointIn(page, `#item-${id} .cs-code-open`)
    const zeroRun = await withViewportMetrics(page, { vpTop: vpTopZero }, () =>
      withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, zeroPt.x, zeroPt.y)
        await expect(page.locator(`#item-${id} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, id)
      }),
    )
    expect(zeroRun.result.cardRect.top - zeroRun.result.vpTop, `${mode} t=0: exact t === 0`).toBe(0)
    expect(zeroRun.result.cardRect.bottom - zeroRun.result.vpTop, `${mode} t=0: b < q`).toBeLessThan(q)
    expect(zeroRun.report.calls, `${mode} t=0: zero writes at exact top edge`).toEqual([])
    expect(zeroRun.report.jumps, `${mode} t=0: zero Page jumps`).toBe(0)
    expect(zeroRun.result.scrollTop, `${mode} t=0: scrollTop unchanged`).toBe(beforeZero.scrollTop)

    // 3) t = -1 with vpTop ≈ 20 (cardRect.top > 0 so comparing to 0 fails): moves up q - b, whole card inside.
    await ensureCodeToggleOpen(page, cdp, id)
    await scrollToQuietSub300(page, Math.round(docTop - 19))
    const beforeNeg1 = await readGeometry(page, id)
    const vpTopNeg1 = beforeNeg1.cardRect.top + 1
    expect(beforeNeg1.cardRect.top, `${mode} t=-1: raw rect.top > 0 so >= 0 guard fails`).toBeGreaterThan(15)
    expect(vpTopNeg1, `${mode} t=-1: vpTop near 20`).toBeGreaterThan(15)
    expect(vpTopNeg1, `${mode} t=-1: vpTop near 20`).toBeLessThan(25)
    const expectedB = closedH - 1
    const expectedUp = q - expectedB
    expect(expectedUp, `${mode} t=-1: positive upward move`).toBeGreaterThan(40)
    const neg1Pt = await visiblePointIn(page, `#item-${id} .cs-code-open`)
    const neg1Run = await withViewportMetrics(page, { vpTop: vpTopNeg1 }, () =>
      withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, neg1Pt.x, neg1Pt.y)
        await expect(page.locator(`#item-${id} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, id)
      }),
    )
    const movedNeg1 = beforeNeg1.scrollTop - neg1Run.result.scrollTop
    expect(neg1Run.report.calls.length, `${mode} t=-1: exactly one upward write`).toBe(1)
    if (mode === 'page') expect(neg1Run.report.jumps, `${mode} t=-1: one Page jump`).toBe(1)
    expect(Math.abs(movedNeg1 - expectedUp), `${mode} t=-1: moved up by q - b`).toBeLessThanOrEqual(1)
    expect(
      Math.abs(neg1Run.result.cardRect.bottom - (neg1Run.result.vpTop + q)),
      `${mode} t=-1: closed bottom lands at vpTop + q`,
    ).toBeLessThanOrEqual(1)
    expect(neg1Run.result.cardRect.top, `${mode} t=-1: whole card top inside visual viewport`).toBeGreaterThanOrEqual(
      neg1Run.result.vpTop,
    )
    expect(
      neg1Run.result.cardRect.bottom,
      `${mode} t=-1: whole card bottom inside visual viewport`,
    ).toBeLessThanOrEqual(neg1Run.result.vpTop + neg1Run.result.vh)
  })
})

test('nonzero viewport offset and scrollTo wrapper offset compensation in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const notes = [
    ...FILLER_BOTTOM,
    makeCodeToggleNote('#cs_offset_small', 180),
    makeInertNote('#cs_offset_pre', makeTallInertBody(3), PREAMBLE_Q_HTML),
    ...FILLER_TOP,
  ]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const smallId = await itemIdByLabel(page, '#cs_offset_small')
    const smallInit = await readGeometry(page, smallId)
    await scrollToQuietSub300(page, smallInit.scrollTop + smallInit.cardRect.top - 120)
    const initPt = await visiblePointIn(page, `#item-${smallId} .cs-code-open`)
    await tapPoint(page, cdp, initPt.x, initPt.y)
    await expect(page.locator(`#item-${smallId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
    await waitFrames(page, 6)
    const smallClosed = await readGeometry(page, smallId)
    const smallH = smallClosed.cardRect.height
    const smallDocTop = smallClosed.scrollTop + smallClosed.cardRect.top
    expect(smallH, `${mode}: small closed height > 40 so bottom 40 clips top`).toBeGreaterThan(40)

    // 1) Nonzero vpTop = 250, vh = 400 (viewport 250-650), bottom = 230, scrollOffset = 0 -> 120 px up to 350.
    await ensureCodeToggleOpen(page, cdp, smallId)
    await scrollToQuietSub300(page, Math.round(smallDocTop + smallH - 230))
    const beforeVp = await readGeometry(page, smallId)
    const uncorrectedVpBottom = beforeVp.cardRect.top + smallH
    expect(beforeVp.cardRect.top, `${mode} vpTop=250: card top < 250`).toBeLessThan(250)
    expect(Math.abs(uncorrectedVpBottom - 230), `${mode} vpTop=250: uncorrected bottom near 230`).toBeLessThanOrEqual(1)
    const vpPt = await visiblePointIn(page, `#item-${smallId} .cs-code-open`)
    const vpRun = await withViewportMetrics(page, { vpTop: 250, vpHeight: 400 }, async () => {
      const m = await readOffsetMetrics(page)
      expect(scrollOffset(m.innerHeight, m.bodyHeight, m.clientWidth, { width: m.vvWidth })).toBe(0)
      return withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, vpPt.x, vpPt.y)
        await expect(page.locator(`#item-${smallId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, smallId)
      })
    })
    const movedVp = beforeVp.scrollTop - vpRun.result.scrollTop
    const expectedVpUp = 250 + 400 / 4 - uncorrectedVpBottom
    expect(vpRun.report.calls.length, `${mode} vpTop=250: one upward write`).toBe(1)
    expect(Math.abs(movedVp - expectedVpUp), `${mode} vpTop=250: moved up ~120 px`).toBeLessThanOrEqual(1)
    expect(Math.abs(movedVp - 120), `${mode} vpTop=250: near 120 px`).toBeLessThanOrEqual(1.5)
    expect(Math.abs(vpRun.result.cardRect.bottom - 350), `${mode} vpTop=250: bottom lands at 350`).toBeLessThanOrEqual(1)

    // 2) Negative scrollOffset = -300 (pinch: innerHeight=272, vv.height=272, vv.width=clientWidth/2, t < 0, bottom=40).
    // Desired move: 68 - 40 = 28 px up (not 328 px without subtracting offset).
    await ensureCodeToggleOpen(page, cdp, smallId)
    await scrollToQuietSub300(page, Math.round(smallDocTop + smallH - 40))
    const beforeNeg = await readGeometry(page, smallId)
    const uncorrectedNegBottom = beforeNeg.cardRect.top + smallH
    expect(beforeNeg.cardRect.top, `${mode} offset=-300: card top clipped above 0`).toBeLessThan(0)
    expect(Math.abs(uncorrectedNegBottom - 40), `${mode} offset=-300: bottom near 40`).toBeLessThanOrEqual(1)
    const baseM = await readOffsetMetrics(page)
    const negPt = await visiblePointIn(page, `#item-${smallId} .cs-code-open`)
    const negRun = await withViewportMetrics(
      page,
      { innerHeight: 272, vpTop: 0, vpHeight: 272, vpWidth: baseM.clientWidth / 2 },
      async () => {
        const m = await readOffsetMetrics(page)
        expect(scrollOffset(m.innerHeight, m.bodyHeight, m.clientWidth, { width: m.vvWidth })).toBe(-300)
        return withScrollerWriteCounter(page, async () => {
          await tapPoint(page, cdp, negPt.x, negPt.y)
          await expect(page.locator(`#item-${smallId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
          await waitFrames(page, 6)
          return readGeometry(page, smallId)
        })
      },
    )
    const movedNeg = beforeNeg.scrollTop - negRun.result.scrollTop
    const expectedNegUp = 272 / 4 - uncorrectedNegBottom
    expect(negRun.report.calls.length, `${mode} offset=-300: one upward write`).toBe(1)
    expect(Math.abs(movedNeg - expectedNegUp), `${mode} offset=-300: moved up ~28 px, not 328`).toBeLessThanOrEqual(1)
    expect(Math.abs(movedNeg - 28), `${mode} offset=-300: near 28 px`).toBeLessThanOrEqual(1.5)
    expect(Math.abs(negRun.result.cardRect.bottom - 68), `${mode} offset=-300: bottom lands at 68`).toBeLessThanOrEqual(
      1,
    )

    // 3) Positive scrollOffset = +120 (tall preamble t < 0, bottom = q - 20): moves 20 px up, not 100 px down.
    const preId = await itemIdByLabel(page, '#cs_offset_pre')
    const preInit = await readGeometry(page, preId)
    const preH = preInit.cardRect.height
    const preDocTop = preInit.scrollTop + preInit.cardRect.top
    const q = preInit.vh / 4
    await ensureInertOpen(page, cdp, preId)
    await scrollToQuietSub300(page, Math.round(preDocTop + preH - (q - 20)))
    const beforePosOff = await readGeometry(page, preId)
    const uncorrectedPosOffBottom = beforePosOff.cardRect.top + preH
    expect(beforePosOff.cardRect.top, `${mode} offset=+120: card top clipped above 0`).toBeLessThan(0)
    expect(Math.abs(uncorrectedPosOffBottom - (q - 20)), `${mode} offset=+120: bottom near q - 20`).toBeLessThanOrEqual(
      1,
    )
    const posOffPt = await visiblePointIn(page, `#item-${preId} .inert-block`)
    const posOffRun = await withViewportMetrics(
      page,
      { innerHeight: baseM.bodyHeight + 120, vpTop: 0, vpHeight: baseM.vvHeight, vpWidth: baseM.clientWidth },
      async () => {
        const m = await readOffsetMetrics(page)
        expect(scrollOffset(m.innerHeight, m.bodyHeight, m.clientWidth, { width: m.vvWidth })).toBe(120)
        return withScrollerWriteCounter(page, async () => {
          await tapPoint(page, cdp, posOffPt.x, posOffPt.y)
          await expect(page.locator(`#item-${preId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
          await waitFrames(page, 6)
          return readGeometry(page, preId)
        })
      },
    )
    const movedPosOff = beforePosOff.scrollTop - posOffRun.result.scrollTop
    const expectedPosOffUp = q - uncorrectedPosOffBottom
    expect(posOffRun.report.calls.length, `${mode} offset=+120: one upward write`).toBe(1)
    expect(
      Math.abs(movedPosOff - expectedPosOffUp),
      `${mode} offset=+120: moved up ~20 px, not 100 px down`,
    ).toBeLessThanOrEqual(1)
    expect(Math.abs(movedPosOff - 20), `${mode} offset=+120: near 20 px`).toBeLessThanOrEqual(1.5)
    expect(
      Math.abs(posOffRun.result.cardRect.bottom - q),
      `${mode} offset=+120: bottom lands at q`,
    ).toBeLessThanOrEqual(1)
  })
})

test('header floor clamping, zero-room no-write, and wholly lower card stay put in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const notes = [
    ...FILLER_BOTTOM,
    makeCodeToggleNote('#cs_lower_card', 180),
    ...FILLER_TOP,
    makeCodeToggleNote('#cs_floor_toggle #_pin', 180),
  ]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const floorId = await itemIdByLabel(page, '#cs_floor_toggle')
    const floorInit = await readGeometry(page, floorId)
    await scrollToQuietSub300(page, floorInit.pageTop)
    const floorClosePt = await visiblePointIn(page, `#item-${floorId} .cs-code-open`)
    await tapPoint(page, cdp, floorClosePt.x, floorClosePt.y)
    await expect(page.locator(`#item-${floorId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
    await waitFrames(page, 6)
    const floorClosed = await readGeometry(page, floorId)
    const floorH = floorClosed.cardRect.height
    const q = floorClosed.vh / 4
    expect(floorH, `${mode} floor: closed height < q - 50`).toBeLessThan(q - 50)

    // 1) Limited room above pageTop (room = 50 px < up): clamps to pageTop without overshooting.
    await ensureCodeToggleOpen(page, cdp, floorId)
    await scrollToQuietSub300(page, Math.round(floorClosed.pageTop + 50))
    const beforeLim = await readGeometry(page, floorId)
    const limRoom = beforeLim.scrollTop - beforeLim.pageTop
    const limVpTop = Math.ceil(beforeLim.cardRect.top + 30)
    const limUp = limVpTop + q - (beforeLim.cardRect.top + floorH)
    expect(limRoom, `${mode} limited-room: ~50 px above pageTop`).toBeGreaterThan(40)
    expect(limRoom, `${mode} limited-room: < desired up`).toBeLessThan(limUp - 40)
    expect(beforeLim.cardRect.top - limVpTop, `${mode} limited-room: t < 0`).toBeLessThan(0)
    const limPt = await visiblePointIn(page, `#item-${floorId} .cs-code-open`)
    const limRun = await withViewportMetrics(page, { vpTop: limVpTop }, () =>
      withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, limPt.x, limPt.y)
        await expect(page.locator(`#item-${floorId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, floorId)
      }),
    )
    expect(limRun.report.calls.length, `${mode} limited-room: one clamped write`).toBe(1)
    if (mode === 'page') expect(limRun.report.jumps, `${mode} limited-room: one Page jump`).toBe(1)
    expect(Math.abs(limRun.result.scrollTop - limRun.result.pageTop), `${mode} limited-room: stopped at pageTop`)
      .toBeLessThanOrEqual(1)
    expect(
      limRun.result.cardRect.bottom,
      `${mode} limited-room: bottom stayed short of vpTop + q`,
    ).toBeLessThan(limRun.result.vpTop + q - 20)

    // 2) Zero room above pageTop (current <= pageTop, t < 0, up > 0): zero writes and zero Page jumps.
    await ensureCodeToggleOpen(page, cdp, floorId)
    await scrollToQuietSub300(page, Math.floor(floorClosed.pageTop))
    const beforeZeroRoom = await readGeometry(page, floorId)
    const zeroRoomVpTop = Math.ceil(beforeZeroRoom.cardRect.top + 30)
    const zeroRoomUp = zeroRoomVpTop + q - (beforeZeroRoom.cardRect.top + floorH)
    expect(beforeZeroRoom.scrollTop, `${mode} zero-room: at or above pageTop`).toBeLessThanOrEqual(
      beforeZeroRoom.pageTop,
    )
    expect(Math.abs(beforeZeroRoom.scrollTop - beforeZeroRoom.pageTop), `${mode} zero-room: at pageTop`).toBeLessThanOrEqual(
      1,
    )
    expect(beforeZeroRoom.cardRect.top - zeroRoomVpTop, `${mode} zero-room: t < 0`).toBeLessThan(0)
    expect(zeroRoomUp, `${mode} zero-room: positive up request`).toBeGreaterThan(40)
    const zeroRoomPt = await visiblePointIn(page, `#item-${floorId} .cs-code-open`)
    const zeroRoomRun = await withViewportMetrics(page, { vpTop: zeroRoomVpTop }, () =>
      withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, zeroRoomPt.x, zeroRoomPt.y)
        await expect(page.locator(`#item-${floorId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, floorId)
      }),
    )
    expect(zeroRoomRun.report.calls, `${mode} zero-room: zero writes when already at pageTop`).toEqual([])
    expect(zeroRoomRun.report.jumps, `${mode} zero-room: zero Page jump announcements`).toBe(0)
    expect(zeroRoomRun.result.scrollTop, `${mode} zero-room: scrollTop unchanged`).toBe(beforeZeroRoom.scrollTop)

    // 3) Wholly lower card (closed card wholly below visual viewport [0, 400]): zero writes, drops below-recovery.
    const lowerId = await itemIdByLabel(page, '#cs_lower_card')
    const lowerInit = await readGeometry(page, lowerId)
    const lowerDocTop = lowerInit.scrollTop + lowerInit.cardRect.top
    await scrollToQuietSub300(page, Math.round(lowerDocTop - 500))
    const beforeLower = await readGeometry(page, lowerId)
    expect(beforeLower.cardRect.top, `${mode} lower-card: card top >= 400 (wholly below [0, 400])`).toBeGreaterThan(480)
    const lowerPt = await visiblePointIn(page, `#item-${lowerId} .cs-code-open`)
    const lowerRun = await withViewportMetrics(page, { vpTop: 0, vpHeight: 400 }, () =>
      withScrollerWriteCounter(page, async () => {
        await tapPoint(page, cdp, lowerPt.x, lowerPt.y)
        await expect(page.locator(`#item-${lowerId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
        await waitFrames(page, 6)
        return readGeometry(page, lowerId)
      }),
    )
    expect(lowerRun.result.cardRect.top, `${mode} lower-card: closed card remains wholly below viewport`).toBeGreaterThan(
      lowerRun.result.vpTop + lowerRun.result.vh,
    )
    expect(lowerRun.report.calls, `${mode} lower-card: zero writes for wholly lower card`).toEqual([])
    expect(lowerRun.report.jumps, `${mode} lower-card: zero Page jump announcements`).toBe(0)
    expect(lowerRun.result.scrollTop, `${mode} lower-card: scrollTop unchanged`).toBe(beforeLower.scrollTop)
  })
})

type ScrollRange = { scrollTop: number; maxScroll: number }

async function readScrollRange(page: Page): Promise<ScrollRange> {
  return page.evaluate(() => {
    const s = (window as unknown as { _scroller?: () => HTMLElement })._scroller?.() ?? document.body
    return { scrollTop: s.scrollTop, maxScroll: Math.max(0, s.scrollHeight - s.clientHeight) }
  })
}

async function withScrollCounter<T>(
  page: Page,
  mode: 'body' | 'page',
  fn: (readCount: () => Promise<number>) => Promise<T>,
): Promise<T> {
  await page.evaluate(m => {
    const w = window as unknown as {
      _scroller?: () => HTMLElement
      __csScrollWatch?: { count: number; stop: () => void }
    }
    w.__csScrollWatch?.stop()
    const target: EventTarget = m === 'page' ? window : (w._scroller?.() ?? document.body)
    const onScroll = () => { state.count++ }
    const state = { count: 0, stop: () => target.removeEventListener('scroll', onScroll) }
    target.addEventListener('scroll', onScroll, { passive: true })
    w.__csScrollWatch = state
  }, mode)
  try {
    return await fn(() =>
      page.evaluate(() => (window as unknown as { __csScrollWatch?: { count: number } }).__csScrollWatch?.count ?? 0),
    )
  } finally {
    if (!page.isClosed()) {
      await page.evaluate(() => {
        const w = window as unknown as { __csScrollWatch?: { stop: () => void } }
        w.__csScrollWatch?.stop()
        delete w.__csScrollWatch
      })
    }
  }
}

function assertDeferred(label: string, rel: LayoutTimerRelease, beforeLayouts: number, retries = [250]) {
  expect(rel.layouts, `${label}: layout deferred`).toBe(beforeLayouts)
  expect(rel.pending, `${label}: layout stays pending`).toBe(true)
  expect(rel.retries, `${label}: ordinary retry timers`).toEqual(retries)
}

for (const targetMode of ['body', 'page'] as const) {
  test(`desktop mouse clamp near bottom: immediate remaining step and controls in ${targetMode === 'body' ? 'Body' : 'Page'} layout`, async ({
    browser,
    browserName,
  }) => {
    const notes = [
      '#cs_clamp_tail\n\n<div style="height: 450px"></div>',
      makeInertNote('#cs_clamp_reply', makeTallInertBody(90)),
      ...FILLER_TOP,
    ]
    await runInLayouts(
      browser,
      browserName,
      notes,
      [targetMode],
      async ({ page, mode }) => {
        expect(mode, 'expected target layout').toBe(targetMode)
        const id = await itemIdByLabel(page, '#cs_clamp_reply')
        const closedInit = await readGeometry(page, id)
        const closedDocTop = closedInit.scrollTop + closedInit.cardRect.top
        const closedH = closedInit.cardRect.height
        const closedMax = (await readScrollRange(page)).maxScroll
        expect(closedMax, `${mode}: closedMax leaves closed card above viewport`).toBeGreaterThan(
          closedDocTop + closedH + 220,
        )
        expect(closedDocTop - closedInit.pageTop, `${mode}: room above pageTop`).toBeGreaterThan(600)

        const readerSeq = () =>
          page.evaluate(() => (window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0)

        const openAndScroll = async (dest: (openMax: number) => number) => {
          const openLoc = page.locator(`#item-${id} .inert-block.opened`)
          if (!(await openLoc.isVisible())) {
            const h = await readGeometry(page, id)
            await scrollAndWaitQuiet(page, Math.max(h.pageTop, h.itemOffsetTop - 120))
            const openPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
            await page.mouse.click(openPt.x, openPt.y)
            await expect(openLoc).toBeVisible({ timeout: 5_000 })
            await waitLayoutSettled(page)
          }
          const openRange = await readScrollRange(page)
          await scrollAndWaitQuiet(page, dest(openRange.maxScroll))
          return readGeometry(page, id)
        }

        const runClampedHeld = async (
          label: string,
          onHeld: (ctx: {
            before: ItemGeom
            mid: ItemGeom
            midRange: ScrollRange
            timer: LayoutTimerHandle
            scrollCount: () => Promise<number>
          }) => Promise<void>,
        ) => {
          const before = await openAndScroll(openMax => Math.min(openMax - 80, closedMax + 900))
          expect(before.mode, `${label}: expected layout mode`).toBe(mode)
          expect(before.pending, `${label}: settled before click`).toBe(false)
          expect(before.scrollTop, `${label}: prior scrollTop exceeds closedMax`).toBeGreaterThan(closedMax + 300)
          const pt = await visiblePointIn(page, `#item-${id} .inert-block`)
          const run = await withScrollerWriteCounter(page, () =>
            withFirstLayoutTimer(page, { hold: true }, timer =>
              withScrollCounter(page, mode, async scrollCount => {
                await page.mouse.click(pt.x, pt.y)
                await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
                const held = await timer.read()
                expect(held.captured, `${label}: captured first layout timer`).toBe(true)
                expect(held.delay, `${label}: quiet tap requested delay 0`).toBe(0)
                await expect.poll(scrollCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)
                const mid = await readGeometry(page, id)
                const midRange = await readScrollRange(page)
                expect(before.scrollTop, `${label}: previous position exceeds new max`).toBeGreaterThan(
                  midRange.maxScroll + 200,
                )
                expect(Math.abs(mid.scrollTop - midRange.maxScroll), `${label}: clamped to new max`)
                  .toBeLessThanOrEqual(1)
                expect(mid.layouts, `${label}: layout held during clamp`).toBe(before.layouts)
                expect(mid.pending, `${label}: layout pending while held`).toBe(true)
                await onHeld({ before, mid, midRange, timer, scrollCount })
                await waitLayoutSettled(page, before.layouts + 1)
                return { before, mid, midRange, after: await readGeometry(page, id) }
              }),
            ),
          )
          return { ...run.result.result, report: run.report }
        }

        const runUnclampedHeld = async (
          label: string,
          dest: number,
          checkRange: (r: ScrollRange) => void,
        ) => {
          const before = await openAndScroll(() => dest)
          const pt = await visiblePointIn(page, `#item-${id} .inert-block`)
          const run = await withScrollerWriteCounter(page, () =>
            withFirstLayoutTimer(page, { hold: true }, timer =>
              withScrollCounter(page, mode, async scrollCount => {
                await page.mouse.click(pt.x, pt.y)
                await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
                expect((await timer.read()).delay, `${label}: delay 0`).toBe(0)
                await waitFrames(page, 2)
                const midRange = await readScrollRange(page)
                checkRange(midRange)
                expect(midRange.scrollTop, `${label}: zero native move`).toBe(before.scrollTop)
                expect(await scrollCount(), `${label}: zero clamp scroll events`).toBe(0)
                assertDeferred(label, await timer.release({ freshScrollMode: mode }), before.layouts)
                await waitLayoutSettled(page, before.layouts + 1)
                return readGeometry(page, id)
              }),
            ),
          )
          assertCollapsedWrite(label, mode, before, run.result.result, run.report)
        }

        // 1) Browser clamp near bottom: immediate layout on release, no retry, one app write, quarter line.
        const clampRun = await runClampedHeld(`${mode} clamp`, async ({ before, mid, timer }) => {
          expect(before.scrollTop - mid.scrollTop, `${mode} clamp: native clamp moved upward`).toBeGreaterThan(200)
          expect(mid.cardRect.bottom, `${mode} clamp: remaining step owed after clamp`).toBeLessThan(
            mid.vpTop + mid.vh / 4 - 40,
          )
          const released = await timer.release({ freshScrollMode: mode })
          expect(released.layouts, `${mode} clamp: immediate layout on release`).toBe(before.layouts + 1)
          expect(released.pending, `${mode} clamp: layout no longer pending`).toBe(false)
          expect(released.retries, `${mode} clamp: no retry timer`).toEqual([])
        })
        const appMove = clampRun.mid.scrollTop - clampRun.after.scrollTop
        assertCollapsedWrite(`${mode} clamp`, mode, clampRun.before, clampRun.after, clampRun.report)
        expect(appMove, `${mode} clamp: app moved remaining distance upward`).toBeGreaterThan(40)
        expect(clampRun.report.calls[0].y, `${mode} clamp: app write above clamped top`).toBeLessThan(
          clampRun.mid.scrollTop - 30,
        )

        // 2) Control: room below (no browser move) — fresh general scroll while held still defers to 250 ms.
        const exactClosedMax = (await readScrollRange(page)).maxScroll
        const roomDest = Math.round(closedDocTop + closedH + 100)
        expect(roomDest, `${mode} room-below: room remains below`).toBeLessThan(exactClosedMax - 100)
        await runUnclampedHeld(`${mode} room-below`, roomDest, r => {
          expect(r.maxScroll - r.scrollTop, `${mode} room-below: room below persists`).toBeGreaterThan(100)
        })

        // 3) Control: already at exact closedMax (zero native move) — fresh general scroll defers to 250 ms.
        await runUnclampedHeld(`${mode} at-max`, exactClosedMax, r => {
          expect(Math.abs(r.maxScroll - r.scrollTop), `${mode} at-max: stands at closedMax`).toBeLessThanOrEqual(1)
        })

        // 4) Control: room appears below after clamp while held (no longer at max) — defers to 250 ms.
        const savedPad = await page.evaluate(
          () => document.querySelector<HTMLElement>('.items')?.style.paddingBottom ?? '',
        )
        try {
          const growRun = await runClampedHeld(`${mode} grow-below`, async ({ before, midRange, timer }) => {
            await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>('.items')
              if (el) el.style.paddingBottom = `${parseFloat(getComputedStyle(el).paddingBottom) + 250}px`
            })
            const grew = await readScrollRange(page)
            expect(grew.scrollTop, `${mode} grow-below: scrollTop unchanged`).toBe(midRange.scrollTop)
            expect(grew.maxScroll - grew.scrollTop, `${mode} grow-below: not at max`).toBeGreaterThan(150)
            assertDeferred(`${mode} grow-below`, await timer.release({ freshScrollMode: mode }), before.layouts)
          })
          assertCollapsedWrite(`${mode} grow-below`, mode, growRun.before, growRun.after, growRun.report)
        } finally {
          await page.evaluate(pad => {
            const el = document.querySelector<HTMLElement>('.items')
            if (el) el.style.paddingBottom = pad
          }, savedPad)
        }

        // 5) Control: movement away by 4 px while held (no reader input) — defers to 250 ms.
        const movedRun = await runClampedHeld(`${mode} moved-away`, async ({ before, midRange, timer, scrollCount }) => {
          const countBefore = await scrollCount()
          await page.evaluate(dest => {
            const s = (window as unknown as { _scroller?: () => HTMLElement })._scroller?.() ?? document.body
            Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')?.set?.call(s, dest)
          }, midRange.scrollTop - 4)
          await expect.poll(scrollCount, { timeout: 5_000 }).toBeGreaterThan(countBefore)
          expect((await readScrollRange(page)).scrollTop, `${mode} moved-away: moved ~4 px`).toBeLessThanOrEqual(
            midRange.scrollTop - 3,
          )
          expect(await readerSeq(), `${mode} moved-away: readerSeq unchanged`).toBe(before.readerSeq)
          assertDeferred(`${mode} moved-away`, await timer.release({ freshScrollMode: mode }), before.layouts)
        })
        assertCollapsedWrite(`${mode} moved-away`, mode, movedRun.before, movedRun.after, movedRun.report)

        // 6) Control: reader cancellation while held after clamp + ordinary retry keeps 500 ms scroll guard.
        const readerRun = await runClampedHeld(`${mode} reader-cancel`, async ({ before, midRange, timer }) => {
          await page.evaluate(() => window.dispatchEvent(new WheelEvent('wheel', { deltaY: 0 })))
          const curRange = await readScrollRange(page)
          expect(await readerSeq(), `${mode} reader-cancel: readerSeq incremented`).toBe(before.readerSeq + 1)
          expect(curRange.scrollTop, `${mode} reader-cancel: stayed at clampTop`).toBe(midRange.scrollTop)
          expect(Math.abs(curRange.maxScroll - curRange.scrollTop), `${mode} reader-cancel: still at max`)
            .toBeLessThanOrEqual(1)
          assertDeferred(
            `${mode} reader-cancel recheck`,
            await timer.release({ holdNext: true, freshScrollMode: mode }),
            before.layouts,
            [250],
          )
          assertDeferred(
            `${mode} reader-cancel retry`,
            await timer.release({ freshScrollMode: mode }),
            before.layouts,
            [250, 250],
          )
        })
        expect(readerRun.report.calls, `${mode} reader-cancel: zero app writes`).toEqual([])
        expect(readerRun.report.jumps, `${mode} reader-cancel: zero Page jumps`).toBe(0)
        expect(
          Math.abs(readerRun.after.scrollTop - readerRun.midRange.scrollTop),
          `${mode} reader-cancel: stayed at clamp`,
        ).toBeLessThanOrEqual(1)
      },
      { viewport: { width: 1280, height: 800 }, hasTouch: false },
    )
  })
}
