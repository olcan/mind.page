// Cross-engine (Chromium + WebKit) phone lower-toolbar look row.
// Runs in Chromium (regular gate) and WebKit (`E2E_WEBKIT=1`) at three phone widths (669x951,
// 334x951, 402x874), saving lower-toolbar pictures under tmp/gates/ (or TOOLBAR_LOOK_SHOTS) and
// asserting exact sorted visible control names, 32 px minimum touch size, both backdrop strips
// (pane and floor) with left/right edges inside the viewport, non-overlap, bounds inside the
// viewport and bottom 140 px picture crop, header clearance, elementFromPoint centre hits, and
// zero pageerrors (ignoring only WebKit's known Firestore emulator channel abort during reload).
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { mindbox, settled } from './editor_helpers.js'
import {
  FAKE_GITHUB_TOKEN,
  firestore,
  install,
  interceptMindItems,
  loadUser,
  secretFor,
  waitForApp,
  waitWritesSettled,
  type TestUser,
} from './helpers.js'

const USER: TestUser = { uid: 'toolbar_look_e2e', displayName: 'Toolbar Look Test', email: 'toolbar_look@e2e.test' }
const SECRET = secretFor(USER, 'toolbar look phrase')
// iPhone 17 Pro / iOS 26.5 Safari UA (triggers isIOS() alongside hasTouch: true in both engines)
const PHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1'

const SHARED_CONTROLS = [
  'reset',
  'nav:top',
  'nav:back',
  'nav:create',
  'nav:left',
  'nav:up',
  'nav:down',
  'nav:right',
  'guest:history',
  'guest:agent',
  'guest:done',
  'guest:snooze',
  'guest:cancel',
  'guest:up',
  'guest:down',
] as const
const WIDE_CONTROLS = [...SHARED_CONTROLS, 'reload', 'guest:dnd'].sort()
const NARROW_CONTROLS = [...SHARED_CONTROLS].sort()

const WIDTHS = [
  { name: '669x951', width: 669, height: 951, controls: WIDE_CONTROLS },
  { name: '334x951', width: 334, height: 951, controls: NARROW_CONTROLS },
  { name: '402x874', width: 402, height: 874, controls: WIDE_CONTROLS },
] as const

const BACKDROPS = ['key-buttons-bg-floor', 'key-buttons-bg-pane'] as const
const MIN_TOUCH_SIZE = 32
const CROP_HEIGHT = 140

const SHOTS_DIR =
  process.env.TOOLBAR_LOOK_SHOTS ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../tmp/gates')

async function cleanAccount(uid: string) {
  const db = firestore()
  const docs = (await db.collection('items').where('user', '==', uid).get()).docs
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch()
    for (const doc of docs.slice(i, i + 400)) batch.delete(doc.ref)
    await batch.commit()
  }
  await db.collection('users').doc(uid).delete().catch(() => {})
}

const cleanup = () => cleanAccount(USER.uid)

async function setupPhoneToolbar(
  page: Page,
  user: TestUser,
  secret: string,
  todos: readonly (readonly [string, string])[],
  setReloading?: (v: boolean) => void,
) {
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(
    ([tok, sec]) => {
      localStorage.setItem('mindpage_github_token', tok)
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
    },
    [FAKE_GITHUB_TOKEN, secret] as const,
  )
  setReloading?.(true)
  try {
    await loadUser(page, user)
    await waitForApp(page)
  } finally {
    setReloading?.(false)
  }

  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
  for (const [label, body] of todos) {
    await page.evaluate(t => void window._create(t), `${label}\n${body}`)
    await waitWritesSettled(page, label)
  }
  await expect
    .poll(() => page.evaluate(() => window.__items.every(i => Boolean(i.savedId) && !i.saving)), {
      message: 'installed and todo items saved',
      timeout: 60_000,
    })
    .toBe(true)

  setReloading?.(true)
  try {
    await page.reload()
    await waitForApp(page)
  } finally {
    setReloading?.(false)
  }

  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
  const firstId = await page.evaluate(l => window._item(l, true)!.id, todos[0]![0])
  const secondId = await page.evaluate(l => window._item(l, true)!.id, todos[1]![0])
  const firstRow = page.locator(`.todoer-widget .list > .list-item-container[data-id="${firstId}"] .list-item`)
  await expect(firstRow).toBeVisible({ timeout: 30_000 })
  await firstRow.evaluate(el => (el as HTMLElement).click())
  await expect(page.locator('[data-key-buttons="bar"]')).toBeVisible({ timeout: 20_000 })
  return { firstId, secondId }
}

function readToolbarLook(page: Page, cropTop: number) {
  return page.evaluate(cropY => {
    const vw = window.innerWidth
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight
    const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0

    const isShown = (el: HTMLElement | null): el is HTMLElement => {
      for (let cur = el; cur; cur = cur.parentElement) {
        if (cur.hidden) return false
        const cs = getComputedStyle(cur)
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false
      }
      if (!el) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }

    const candidates: [string, HTMLElement][] = []
    for (const [sel, label] of [
      ['[data-key-buttons="reload"]', () => 'reload'],
      ['[data-key-buttons="reset"]', () => 'reset'],
      ['[data-key-buttons="bar"] > button', (el: HTMLElement) => `nav:${el.dataset.key ?? el.getAttribute('aria-label') ?? '?'}`],
      ['.key-buttons-guests > button', (el: HTMLElement) => `guest:${el.dataset.guest ?? el.getAttribute('aria-label') ?? '?'}`],
    ] as const) {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        if (isShown(el)) candidates.push([label(el), el])
      }
    }

    const buttons = candidates.map(([name, el]) => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      const inside = r.left >= -0.01 && r.right <= vw + 0.01 && r.top >= -0.01 && r.bottom <= vh + 0.01
      return {
        name,
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        inside,
        inCrop: inside && r.top >= cropY - 0.01,
        clearOfHeader: r.top >= headerBottom - 0.01,
        hitSelf: hit === el || el.contains(hit),
      }
    })

    const overlaps: [string, string][] = []
    for (let i = 0; i < buttons.length; i++) {
      for (let j = i + 1; j < buttons.length; j++) {
        const a = buttons[i]!
        const b = buttons[j]!
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
          overlaps.push([a.name, b.name])
        }
      }
    }

    const backdrops: Record<string, { left: number; right: number; width: number }> = {}
    for (const cls of ['key-buttons-bg-pane', 'key-buttons-bg-floor']) {
      const el = document.querySelector<HTMLElement>(`.key-buttons-bg > .${cls}`)
      if (isShown(el)) {
        const r = el.getBoundingClientRect()
        backdrops[cls] = { left: r.left, right: r.right, width: r.width }
      }
    }

    return {
      coarse: matchMedia('(pointer: coarse)').matches,
      buttons,
      overlaps,
      minWidth: buttons.length ? Math.min(...buttons.map(b => b.width)) : 0,
      minHeight: buttons.length ? Math.min(...buttons.map(b => b.height)) : 0,
      backdrops,
    }
  }, cropTop)
}

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('phone lower toolbar look across 669x951, 334x951, and 402x874 (Chromium and WebKit)', async ({ browser, browserName }) => {
  const context = await browser.newContext({
    viewport: { width: WIDTHS[0].width, height: WIDTHS[0].height },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: PHONE_UA,
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  let reloading = false
  // WebKit emits a synthetic `pageerror` (`... due to access control checks.`) when a page reload
  // (sign-in's own reload or the post-install reload) aborts an in-flight cross-origin Firestore
  // emulator WebChannel stream; ignore only that exact WebKit reload abort while keeping every
  // other pageerror fatal from page creation through close.
  const isWebKitReloadAbort = (err: Error) =>
    browserName === 'webkit' &&
    reloading &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('pageerror', err => {
    if (!isWebKitReloadAbort(err)) pageErrors.push(err.message)
  })

  try {
    await setupPhoneToolbar(
      page,
      USER,
      SECRET,
      [
        ['#tl_todo_1', '#todo check lower toolbar across phone widths'],
        ['#tl_todo_2', '#todo second todo row'],
      ],
      v => (reloading = v),
    )

    mkdirSync(SHOTS_DIR, { recursive: true })
    for (const { name, width, height, controls } of WIDTHS) {
      await page.setViewportSize({ width, height })
      await expect
        .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), { timeout: 10_000 })
        .toEqual([width, height])
      await settled(page)

      const clipH = Math.min(CROP_HEIGHT, height)
      const cropTop = height - clipH
      let snap!: Awaited<ReturnType<typeof readToolbarLook>>
      await expect
        .poll(
          async () => {
            snap = await readToolbarLook(page, cropTop)
            return snap.buttons.map(b => b.name).sort()
          },
          { message: `${browserName} ${name}: expected visible toolbar controls`, timeout: 10_000 },
        )
        .toEqual(controls)

      await page.screenshot({
        path: resolve(SHOTS_DIR, `toolbar_look_${browserName}_${name}.png`),
        clip: { x: 0, y: cropTop, width, height: clipH },
      })

      expect(snap.coarse, `${browserName} ${name}: coarse pointer`).toBe(true)
      expect(snap.buttons.filter(b => !b.inside), `${browserName} ${name}: every visible button inside viewport`).toEqual([])
      expect(
        snap.buttons.filter(b => !b.inCrop),
        `${browserName} ${name}: every visible button inside bottom ${clipH} px picture crop`,
      ).toEqual([])
      expect(snap.overlaps, `${browserName} ${name}: no overlapping buttons`).toEqual([])
      expect(snap.minWidth, `${browserName} ${name}: every visible button at least ${MIN_TOUCH_SIZE} px wide`).toBeGreaterThanOrEqual(
        MIN_TOUCH_SIZE,
      )
      expect(snap.minHeight, `${browserName} ${name}: every visible button at least ${MIN_TOUCH_SIZE} px tall`).toBeGreaterThanOrEqual(
        MIN_TOUCH_SIZE,
      )
      expect(snap.buttons.filter(b => !b.hitSelf), `${browserName} ${name}: every visible button hit by elementFromPoint at its centre`).toEqual([])
      expect(snap.buttons.filter(b => !b.clearOfHeader), `${browserName} ${name}: every visible button clear below header`).toEqual([])
      expect(Object.keys(snap.backdrops).sort(), `${browserName} ${name}: both backdrop strips visible`).toEqual([...BACKDROPS])
      for (const cls of BACKDROPS) {
        const box = snap.backdrops[cls]!
        expect(box.left, `${browserName} ${name}: ${cls} left edge inside viewport`).toBeGreaterThanOrEqual(-0.01)
        expect(box.right, `${browserName} ${name}: ${cls} right edge inside viewport`).toBeLessThanOrEqual(width + 0.01)
        expect(box.width, `${browserName} ${name}: ${cls} positive width`).toBeGreaterThan(0)
      }
    }

    expect(pageErrors, `${browserName}: no pageerrors`).toEqual([])
  } finally {
    await context.close()
  }
})

// Simulated mobile on-screen keyboard (same 336 px visualViewport shrink as key_buttons.spec.ts,
// plus visualViewport.offsetTop pan for scrolled iOS Safari views)
const KEYBOARD_PX = 336
const KEYBOARD_ROW_PX = 44
const setSimulatedKeyboard = (page: Page, state: 'up' | 'down', offsetTop = 0) =>
  page.evaluate(
    ([state, px, pan]) => {
      const view = window.visualViewport!
      const kept = ((window as any).__kept ??= { tall: window.innerHeight })
      if (state == 'down') {
        delete (view as any).height
        delete (view as any).offsetTop
        delete (window as any).__kept
      } else {
        Object.defineProperty(view, 'height', { configurable: true, get: () => kept.tall - (px as number) })
        Object.defineProperty(view, 'offsetTop', { configurable: true, get: () => pan as number })
      }
      view.dispatchEvent(new Event('resize'))
      view.dispatchEvent(new Event('scroll'))
      return { height: view.height, offsetTop: view.offsetTop, innerHeight: window.innerHeight }
    },
    [state, KEYBOARD_PX, offsetTop] as const,
  )

test('post-pagehide sign at 334x951 stays above simulated keyboard and pan after first tap into editor, opens one safe dialog, and leaves guest toolbar usable', async ({
  browser,
}) => {
  const user: TestUser = { uid: 'toolbar_sign_e2e', displayName: 'Toolbar Sign', email: 'toolbar_sign@e2e.test' }
  const secret = secretFor(user, 'toolbar sign phrase')
  await cleanAccount(user.uid)
  const context = await browser.newContext({
    viewport: { width: 334, height: 951 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: PHONE_UA,
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('pageerror', err => pageErrors.push(err.message))
  try {
    const { secondId } = await setupPhoneToolbar(page, user, secret, [
      ['#ts_todo_1', '#todo first phone todo'],
      ['#ts_todo_2', '#todo second phone todo'],
    ])
    await expect(page.locator('.key-buttons-guests > button[data-guest="down"]')).toBeVisible({ timeout: 20_000 })
    await settled(page)
    const before = await page.evaluate(() => window._init_time)

    // Destructive SDK event last on this disposable page: FIRST signal is a real touch tap straight
    // into the MindBox; the field must take focus without a modal intercepting the tap, a draft
    // typed there must survive everything below, and the sign alone appears.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })))
    const box = mindbox(page)
    await page.locator('.header .backdrop').first().tap()
    await expect(box, 'first real tap focused MindBox').toBeFocused()
    await expect(page.locator('.background.visible'), 'no modal opened under first tap').toBeHidden()
    const prefix = await box.inputValue()
    const TYPED = ' phone draft typed after first tap'
    await box.pressSequentially(TYPED)
    const DRAFT = `${prefix}${TYPED}`
    await expect(box, 'draft typed into MindBox').toHaveValue(DRAFT)

    const actionBtn = page.locator('.pagehide-note button', { hasText: /^Review & reload$/ })
    await expect(actionBtn, 'sign action appears after first tap').toBeVisible({ timeout: 5_000 })

    const readSignGeom = () =>
      page.evaluate(() => {
        const btn = document.querySelector<HTMLElement>('.pagehide-note button')!
        const note = document.querySelector<HTMLElement>('.pagehide-note')!
        const r = btn.getBoundingClientRect()
        const nr = note.getBoundingClientRect()
        const v = window.visualViewport!
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        const bars = [...document.querySelectorAll<HTMLElement>('[data-key-buttons="bar"] > button, .key-buttons-guests > button')]
          .map(el => el.getBoundingClientRect())
          .filter(b => b.width > 0 && b.height > 0)
        const toolbarTop = bars.length ? Math.min(...bars.map(b => b.top)) : window.innerHeight
        return {
          btnW: r.width,
          btnH: r.height,
          btnTop: r.top,
          btnBottom: r.bottom,
          noteLeft: nr.left,
          noteRight: nr.right,
          noteBottom: nr.bottom,
          vTop: v.offsetTop,
          vBottom: v.offsetTop + v.height,
          toolbarTop,
          hitSelf: hit === btn || btn.contains(hit),
          notePointerEvents: getComputedStyle(note).pointerEvents,
        }
      })

    // 1. Keyboard up (336 px) at zero pan: action rectangle sits inside visible area above 44 px keyboard row
    await setSimulatedKeyboard(page, 'up', 0)
    const up0 = await readSignGeom()
    expect(up0.btnW >= 44 && up0.btnH >= 36, 'action meets CSS 44x36 thumb target (kb up)').toBe(true)
    expect(up0.noteLeft >= 0 && up0.noteRight <= 334, 'notice fits 334 px width (kb up)').toBe(true)
    expect(up0.btnTop >= up0.vTop && up0.btnBottom <= up0.vBottom - KEYBOARD_ROW_PX + 0.5, 'action inside visible area above keyboard row (pan 0)').toBe(true)
    expect(up0.hitSelf, 'action hit by elementFromPoint (kb up)').toBe(true)
    expect(up0.notePointerEvents, 'only action interactive').toBe('none')

    // 2. Visual viewport panned down 120 px with keyboard still up: action follows pan above keyboard row
    await setSimulatedKeyboard(page, 'up', 120)
    const upPan = await readSignGeom()
    expect(upPan.btnW >= 44 && upPan.btnH >= 36, 'action meets CSS 44x36 thumb target (panned)').toBe(true)
    expect(upPan.btnTop >= upPan.vTop && upPan.btnBottom <= upPan.vBottom - KEYBOARD_ROW_PX + 0.5, 'action inside visible area above keyboard row (pan 120)').toBe(true)
    expect(upPan.hitSelf, 'action hit by elementFromPoint (panned)').toBe(true)

    // 3. Real touch tap on action while keyboard is up opens exactly one safe dialog (Later + deliberate Reload)
    await actionBtn.tap()
    const modal = page.locator('.background.visible .modal')
    await expect(modal, 'real tap on Review & reload opens warning modal').toBeVisible({ timeout: 5_000 })
    const laterBtn = page.locator('.button.cancel', { hasText: /^Later$/ })
    const reloadBtn = page.locator('.button.extra', { hasText: /^Reload$/ })
    await expect(laterBtn).toBeVisible()
    await expect(reloadBtn).toBeVisible()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    await expect(modal, 'plain Enter stays inert in phone modal').toBeVisible()
    await laterBtn.tap()
    await expect(page.locator('.background.visible'), 'exactly one dialog (no second modal queued)').toBeHidden()
    await expect(box, 'MindBox draft survived dialog and Later').toHaveValue(DRAFT)
    expect(await page.evaluate(() => window._init_time), 'no reload after Later').toBe(before)

    // 4. Lower keyboard & blur editor: sign clears both mobile toolbar rows, reopens on tap, and guest controls work
    await setSimulatedKeyboard(page, 'down', 0)
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
    await expect(page.locator('.key-buttons-guests > button[data-guest="down"]')).toBeVisible({ timeout: 10_000 })
    await settled(page)
    const down = await readSignGeom()
    expect(down.btnW >= 44 && down.btnH >= 36, 'action meets CSS 44x36 thumb target (kb down)').toBe(true)
    expect(down.noteLeft >= 0 && down.noteRight <= 334, 'notice fits 334 px width (kb down)').toBe(true)
    expect(down.noteBottom <= down.toolbarTop, 'notice clears both toolbar rows').toBe(true)
    expect(down.hitSelf, 'action hit by elementFromPoint (kb down)').toBe(true)

    await actionBtn.tap()
    await expect(modal, 'real tap clears key_buttons capture and reopens modal').toBeVisible({ timeout: 5_000 })
    await laterBtn.tap()
    await expect(page.locator('.background.visible')).toBeHidden()
    await expect(box, 'MindBox draft still intact').toHaveValue(DRAFT)

    await page.locator('.key-buttons-guests > button[data-guest="down"]').tap()
    await expect
      .poll(
        () =>
          page.evaluate(
            id => document.querySelector(`.todoer-widget .list > .list-item-container[data-id="${id}"]`)?.classList.contains('selected') ?? false,
            secondId,
          ),
        { message: 'guest:down tap moved todo selection', timeout: 5_000 },
      )
      .toBe(true)
    expect(pageErrors, 'no pageerrors').toEqual([])
  } finally {
    await context.close()
    await cleanAccount(user.uid)
  }
})
