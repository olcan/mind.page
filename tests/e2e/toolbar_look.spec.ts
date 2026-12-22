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
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { focusMindbox, mindbox, settled } from './editor_helpers.js'
import {
  ADMIN,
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

// Ignore only WebKit's synthetic Firestore WebChannel abort during reloads.
function isWebKitReloadAbort(browserName: string, reloading: boolean, err: Error) {
  const host = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  return (
    browserName === 'webkit' &&
    reloading &&
    (err.message.startsWith(`/${host}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${host}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
  )
}

async function setupPhoneToolbar(
  page: Page,
  user: TestUser,
  secret: string,
  todos: readonly (readonly [string, string])[],
  setReloading?: (v: boolean) => void,
  extraInstalls: readonly string[] = [],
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
  for (const name of extraInstalls) {
    expect(await install(page, name), `/_install ${name}`).toBeNull()
  }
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

    const backdrops: Record<string, { left: number; top: number; right: number; bottom: number; width: number }> = {}
    for (const cls of ['key-buttons-bg-pane', 'key-buttons-bg-floor']) {
      const el = document.querySelector<HTMLElement>(`.key-buttons-bg > .${cls}`)
      if (isShown(el)) {
        const r = el.getBoundingClientRect()
        backdrops[cls] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width }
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
  let reloading = false
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('pageerror', err => void (!isWebKitReloadAbort(browserName, reloading, err) && pageErrors.push(err.message)))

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

test('Page mode toolbar lift: placed bounds, real sparkle lifecycle, drag hide/return, focused dismissal, and trusted tap on every visible main-row and keyboard-row button', async ({
  browser,
  browserName,
}) => {
  const db = firestore()
  const [snapItems, snapInst, snapUser] = await Promise.all([
    db.collection('items').where('user', '==', ADMIN.uid).get(),
    db.collection('instances').where('user', '==', ADMIN.uid).get(),
    db.collection('users').doc(ADMIN.uid).get(),
  ])
  const keepItems = new Set(snapItems.docs.map(d => d.id))
  const keepInst = new Set(snapInst.docs.map(d => d.id))
  const context = await browser.newContext({
    viewport: { width: 669, height: 951 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: PHONE_UA,
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  let reloading = false
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('pageerror', err => void (!isWebKitReloadAbort(browserName, reloading, err) && pageErrors.push(err.message)))
  try {
    const filler =
      '#pl_todo_1 #pl_todo_2\n' + Array.from({ length: 90 }, (_, i) => `page lift filler line ${i + 1}`).join('\n')
    const { firstId, secondId } = await setupPhoneToolbar(
      page,
      ADMIN,
      secretFor(ADMIN, 'page lift phrase'),
      [
        ['#pl_todo_1', '#todo first lift todo'],
        ['#pl_todo_2', '#todo second lift todo'],
        ['#pl_tall', filler],
        ['#pl_nav', 'nav parent item'],
        ['#pl_nav/0', 'nav first child'],
        ['#pl_nav/1', 'nav second child'],
      ],
      v => (reloading = v),
      ['status', 'vault'],
    )
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
    const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
    await expect(async () => {
      if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') {
        await focusMindbox(page)
      }
      await mindbox(page).fill('/_scroller')
      await page.keyboard.press('Shift+Enter')
      await expect(chooser.or(refusal).first()).toBeVisible({ timeout: 15_000 })
      if (await refusal.isVisible()) {
        await page.keyboard.press('Escape')
        await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
        throw new Error('refused')
      }
    }).toPass({ timeout: 30_000 })

    reloading = true
    try {
      await chooser.locator('[data-scroller-choice="page"]').click()
      await waitForApp(page)
    } finally {
      reloading = false
    }
    expect(await page.evaluate(() => document.documentElement.dataset.scroller), 'entered Page mode').toBe('page')

    const firstRow = page.locator(`.todoer-widget .list > .list-item-container[data-id="${firstId}"] .list-item`)
    await expect(firstRow).toBeVisible({ timeout: 30_000 })
    await firstRow.evaluate(el => (el as HTMLElement).click())
    await expect(page.locator('.key-buttons-guests > button[data-guest="down"]')).toBeVisible({ timeout: 20_000 })

    // Clicking firstRow selects #pl_todo_1 (todoer row clicks never open an editor). Wait for
    // _update_dom() settlement, then press Escape ONLY if an item editor is open (Escape with no
    // open editor clears the MindBox and resets hideIndex, refolding #pl_tall) and blur textareas.
    await page.evaluate(() => (window as any)._update_dom?.())
    await settled(page)
    await expect
      .poll(
        async () => {
          if (await page.evaluate(() => Boolean(document.querySelector('.container.editing')))) {
            await page.keyboard.press('Escape')
            return false
          }
          return page.evaluate(() => {
            const active = document.activeElement as HTMLElement | null
            if (active?.tagName === 'TEXTAREA') {
              active.blur()
              return false
            }
            return true
          })
        },
        { message: 'no open item editor or focused textarea before baseline', timeout: 5_000 },
      )
      .toBe(true)

    let tallId = ''
    await expect
      .poll(
        async () => {
          tallId = await page.evaluate(() => window._item('#pl_tall', true)?.id ?? '')
          return Boolean(tallId)
        },
        { message: '#pl_tall item present after Page reload', timeout: 15_000 },
      )
      .toBe(true)
    const tallSel = `.column:not(.hidden) .container[data-item-id="${tallId}"] .item`
    const tallSuperSel = `.column:not(.hidden) .super-container:has(.container[data-item-id="${tallId}"])`
    const ensureTallVisible = (step: string) =>
      expect
        .poll(
          () =>
            page.evaluate(s => {
              const el = document.querySelector<HTMLElement>(s)
              if (el && el.getBoundingClientRect().height > 0) return true
              document.querySelector<HTMLElement>('.column:not(.hidden) .toggle.show')?.click()
              return false
            }, tallSel),
          { message: `#pl_tall visible in active column (${step})`, timeout: 15_000 },
        )
        .toBe(true)

    await ensureTallVisible('before baseline toolbar look')

    // Show the real #vault sparkle in Page mode via fresh #status host + active watcher state
    await page.evaluate(() => {
      const now = Date.now()
      const host = 'e2e-host'
      const st = window._item('#status', true) as any
      st._global_store._status = {
        v: 1,
        hosts: { [host]: { v: 1, updated: now, boot: 1, publisher: 'bridge', runs: [], finished: [], tasks: [] } },
      }
      const vt = window._item('#vault', true) as any
      vt._global_store._bridge = {
        v: 1,
        host,
        boot: 1,
        updated: now,
        runs: {},
        queued: {},
        workers: {},
        worktrees: {},
        watcher: { host, agent: 'claude-fable-5-2-max', took: '2026-12-21T10:00:00.000Z', updated: now, pid: 1 },
      }
      ;(window as any)._vault_sparkle?.show?.()
    })
    const readSparkle = () =>
      page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('body > .vault-sparkle')
        if (!el) return null
        const cs = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        const hit =
          r.width > 0 && r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null
        const menu = document.querySelector<HTMLElement>('.vault-sparkle-menu')
        const mcs = menu ? getComputedStyle(menu) : null
        return {
          hidden: el.hidden,
          display: cs.display,
          position: cs.position,
          expanded: el.getAttribute('aria-expanded'),
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          hitSelf: hit === el || el.contains(hit),
          menuVisible: Boolean(menu && mcs && mcs.display !== 'none' && menu.getBoundingClientRect().height > 0),
          menuPosition: mcs?.position ?? null,
        }
      })
    await expect
      .poll(
        async () => {
          const s = await readSparkle()
          return Boolean(s && !s.hidden && s.display !== 'none' && s.width > 0 && s.height > 0)
        },
        { message: 'real #vault sparkle visible at fixed baseline', timeout: 10_000 },
      )
      .toBe(true)
    const baseSparkle = (await readSparkle())!
    expect(
      [baseSparkle.position, baseSparkle.hitSelf, baseSparkle.expanded],
      'sparkle fixed baseline position and hit',
    ).toEqual(['fixed', true, null])

    const base = await readToolbarLook(page, 951 - CROP_HEIGHT)
    expect(base.buttons.map(b => b.name).sort(), 'fixed baseline controls').toEqual(WIDE_CONTROLS)

    const setGap = (gap: number, top: number) =>
      page.evaluate(
        ([g, t]) => {
          const v = window.visualViewport!
          if (g <= 0) {
            delete (v as any).height
            delete (v as any).offsetTop
          } else {
            Object.defineProperty(v, 'height', { configurable: true, get: () => window.innerHeight - g })
            Object.defineProperty(v, 'offsetTop', { configurable: true, get: () => g })
          }
          document.documentElement.scrollTop = t
          v.dispatchEvent(new Event('resize'))
          v.dispatchEvent(new Event('scroll'))
        },
        [gap, top] as const,
      )

    await ensureTallVisible('before away-tap probe')
    let tapTop = 0
    await expect
      .poll(
        async () => {
          const top = await page.evaluate(s => {
            const el = document.querySelector<HTMLElement>(s)
            if (!el) {
              document.querySelector<HTMLElement>('.column:not(.hidden) .toggle.show')?.click()
              return null
            }
            ;(window as any).__plHits = []
            if (!(el as any).__plListening) {
              ;(el as any).__plListening = true
              el.addEventListener(
                'click',
                e => {
                  e.stopPropagation()
                  ;(window as any).__plHits.push({ away: document.documentElement.dataset.keyButtonsLift })
                },
                true,
              )
            }
            const r = el.getBoundingClientRect()
            if (r.height <= 0) return null
            return Math.max(620, Math.round(r.top + window.scrollY + r.height / 2 - 925))
          }, tallSel)
          if (top === null) return false
          tapTop = top
          return true
        },
        { message: '#pl_tall present and measurable for away-tap probe', timeout: 15_000 },
      )
      .toBe(true)
    await setGap(469, tapTop)

    const awayInfo = await page.evaluate(() => ({
      state: document.documentElement.dataset.keyButtonsLift,
      barHidden: document.querySelector<HTMLElement>('[data-key-buttons="bar"]')?.hidden ?? null,
      rects: [...document.querySelectorAll<HTMLElement>('body > [data-key-buttons]:not([data-key-buttons="keyboard"])')].map(
        el => [getComputedStyle(el).display, el.getBoundingClientRect().height],
      ),
    }))
    expect([awayInfo.state, awayInfo.barHidden], 'toolbar enters away on gap scroll without keyboard hiding').toEqual([
      'away',
      false,
    ])
    expect(awayInfo.rects, 'away hides all 7 pieces with display:none').toEqual(Array(7).fill(['none', 0]))
    const awaySparkle = (await readSparkle())!
    expect([awaySparkle.display, awaySparkle.height], 'away hides real sparkle with display:none').toEqual(['none', 0])
    await page.touchscreen.tap(300, 925)
    expect(await page.evaluate(() => (window as any).__plHits), 'tap on exposed page while away reaches item').toEqual([
      { away: 'away' },
    ])

    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), { timeout: 5_000 })
      .toBe('placed')
    const placed = await readToolbarLook(page, 951 - CROP_HEIGHT)
    const close = (a: number, b: number) => Math.abs(a - b) <= 1.5
    expect(
      await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
        return bar ? getComputedStyle(bar).position : null
      }),
      'placed uses position:absolute',
    ).toBe('absolute')
    expect(placed.buttons.map(b => b.name).sort(), 'placed controls match baseline').toEqual(WIDE_CONTROLS)
    expect(placed.buttons.filter(b => !b.hitSelf), 'every placed button hit by elementFromPoint').toEqual([])
    expect(
      base.buttons.every(b => {
        const q = placed.buttons.find(x => x.name === b.name)
        return Boolean(q) && close(q!.left, b.left) && close(q!.top, b.top) && close(q!.right, b.right) && close(q!.bottom, b.bottom)
      }),
      'placed buttons match fixed baseline',
    ).toBe(true)
    expect(
      BACKDROPS.every(cls => {
        const a = base.backdrops[cls]
        const q = placed.backdrops[cls]
        return Boolean(a && q) && close(q!.left, a!.left) && close(q!.top, a!.top) && close(q!.right, a!.right) && close(q!.bottom, a!.bottom)
      }),
      'placed backdrops match fixed baseline',
    ).toBe(true)

    // Real #vault sparkle follows placed geometry, opens fixed menu on trusted tap while
    // toolbar hides away, closes cleanly back to placed, and hides/returns across a drag.
    const placedSparkle = (await readSparkle())!
    expect(placedSparkle.position, 'placed sparkle uses position:absolute').toBe('absolute')
    expect(placedSparkle.hitSelf, 'placed sparkle hit by elementFromPoint').toBe(true)
    expect(
      close(placedSparkle.left, baseSparkle.left) &&
        close(placedSparkle.top, baseSparkle.top) &&
        close(placedSparkle.right, baseSparkle.right) &&
        close(placedSparkle.bottom, baseSparkle.bottom),
      'placed sparkle matches fixed baseline bounds',
    ).toBe(true)

    await page.touchscreen.tap(
      placedSparkle.left + placedSparkle.width / 2,
      placedSparkle.top + placedSparkle.height / 2,
    )
    await expect(page.locator('.vault-sparkle-menu'), 'trusted tap on placed sparkle opened menu').toBeVisible({
      timeout: 5_000,
    })
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), {
        message: 'toolbar enters away while sparkle menu is open with displaced frame',
        timeout: 5_000,
      })
      .toBe('away')
    const menuSparkle = (await readSparkle())!
    expect(
      [
        menuSparkle.expanded,
        menuSparkle.position,
        menuSparkle.display !== 'none',
        menuSparkle.menuVisible,
        menuSparkle.menuPosition,
      ],
      'open sparkle menu keeps sparkle visible & fixed while toolbar is away',
    ).toEqual(['true', 'fixed', true, true, 'fixed'])
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('body > [data-key-buttons]:not([data-key-buttons="keyboard"])')].map(
          el => getComputedStyle(el).display,
        ),
      ),
      'all 7 toolbar pieces hidden while sparkle menu is open',
    ).toEqual(Array(7).fill('none'))

    // Close sparkle menu via trusted tap on its backdrop; toolbar & sparkle return to placed
    await page.touchscreen.tap(40, 40)
    await expect(page.locator('.vault-sparkle-menu'), 'backdrop tap closed sparkle menu').toBeHidden({ timeout: 5_000 })
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), {
        message: 'toolbar returns to placed after closing sparkle menu',
        timeout: 5_000,
      })
      .toBe('placed')
    const afterCloseSparkle = (await readSparkle())!
    expect(
      [afterCloseSparkle.expanded, afterCloseSparkle.position, close(afterCloseSparkle.bottom, baseSparkle.bottom)],
      'sparkle back to placed after menu close',
    ).toEqual([null, 'absolute', true])

    // Untrusted touchmove must not hide placed toolbar or sparkle in either engine
    await page.evaluate(() => {
      const mk = (type: string, touches: { clientX: number; clientY: number }[]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperty(ev, 'touches', { value: touches })
        return ev
      }
      document.body.dispatchEvent(mk('touchstart', [{ clientX: 300, clientY: 500 }]))
      document.body.dispatchEvent(mk('touchmove', [{ clientX: 300, clientY: 460 }]))
      document.body.dispatchEvent(mk('touchend', []))
    })
    expect(
      await page.evaluate(() => document.documentElement.dataset.keyButtonsLift),
      'untrusted touchmove keeps placed toolbar',
    ).toBe('placed')

    // Drag-to-hide and return: Chromium dispatches a real trusted CDP touch drag (zero scroll);
    // WebKit has no touchmove protocol command (wkInput only exposes Input.dispatchTapEvent), so
    // it exercises away + return via scroll displacement while Chromium exercises touchmove drag.
    if (browserName === 'chromium') {
      const cdp = await context.newCDPSession(page)
      try {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: 300, y: 500, id: 1 }],
        })
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: 300, y: 484, id: 1 }],
        })
        const dragged = await page.evaluate(() => {
          const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
          return [document.documentElement.dataset.keyButtonsLift ?? null, sp ? getComputedStyle(sp).display : null]
        })
        expect(dragged, 'real 16 px touch drag hides toolbar and sparkle at once before scroll').toEqual(['away', 'none'])
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      } finally {
        await cdp.detach()
      }
    } else {
      await setGap(469, tapTop + 60)
      const movedAway = await page.evaluate(() => {
        const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
        return [document.documentElement.dataset.keyButtonsLift ?? null, sp ? getComputedStyle(sp).display : null]
      })
      expect(movedAway, 'Page scroll hides toolbar and sparkle together').toEqual(['away', 'none'])
    }
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), {
        message: 'toolbar and sparkle return to placed after drag/scroll',
        timeout: 5_000,
      })
      .toBe('placed')
    const afterDragSparkle = (await readSparkle())!
    expect(
      [afterDragSparkle.position, close(afterDragSparkle.bottom, baseSparkle.bottom), afterDragSparkle.hitSelf],
      'sparkle returned to placed after drag',
    ).toEqual(['absolute', true, true])

    await page.locator('.key-buttons-guests > button[data-guest="down"]').tap()
    await expect
      .poll(
        () =>
          page.evaluate(
            id =>
              document
                .querySelector(`.todoer-widget .list > .list-item-container[data-id="${id}"]`)
                ?.classList.contains('selected') ?? false,
            secondId,
          ),
        { timeout: 5_000 },
      )
      .toBe(true)

    await ensureTallVisible('before page-end placement')
    const sh0 = await page.evaluate(() => document.documentElement.scrollHeight)
    await setGap(469, sh0 - 951)
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), { timeout: 5_000 })
      .toBe('placed')
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight),
      'placing at page end adds no scroll room',
    ).toBeLessThanOrEqual(sh0 + 1)

    await expect
      .poll(
        () =>
          page.evaluate(s => {
            const el = document.querySelector<HTMLElement>(s)
            if (!el) return false
            el.style.display = 'none'
            return true
          }, tallSuperSel),
        { message: '#pl_tall super-container present before shrink hide', timeout: 5_000 },
      )
      .toBe(true)
    await expect
      .poll(
        () =>
          page.evaluate(prevSh => {
            const root = document.documentElement
            const cur = root.scrollHeight
            const prev = root.dataset.keyButtonsLift
            root.dataset.keyButtonsLift = 'away'
            const nat = root.scrollHeight
            if (prev === undefined) delete root.dataset.keyButtonsLift
            else root.dataset.keyButtonsLift = prev
            return { shrunk: nat < prevSh - 500, noTail: cur <= nat + 1 }
          }, sh0),
        { message: 'shrink drops stale placement with no scroll tail past natural shrunken extent', timeout: 5_000 },
      )
      .toEqual({ shrunk: true, noTail: true })

    await expect
      .poll(
        () =>
          page.evaluate(s => {
            const el = document.querySelector<HTMLElement>(s)
            if (!el) return false
            el.style.display = ''
            return true
          }, tallSuperSel),
        { message: '#pl_tall super-container attached to restore after shrink', timeout: 5_000 },
      )
      .toBe(true)
    await setGap(0, 0)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
            return [
              document.documentElement.dataset.keyButtonsLift ?? null,
              document.documentElement.style.getPropertyValue('--key-buttons-lift'),
              bar ? getComputedStyle(bar).position : null,
            ]
          }),
        { message: 'toolbar returns to fixed with lift cleared', timeout: 5_000 },
      )
      .toEqual([null, '', 'fixed'])
    const back = await readToolbarLook(page, 951 - CROP_HEIGHT)
    expect(back.buttons.map(b => b.name).sort(), 'restored fixed controls match baseline').toEqual(WIDE_CONTROLS)
    expect(
      back.buttons.every(q => {
        const b = base.buttons.find(x => x.name === q.name)
        return Boolean(b) && close(q.top, b!.top) && close(q.bottom, b!.bottom)
      }),
      'restored fixed bounds match baseline',
    ).toBe(true)

    const backSparkle = (await readSparkle())!
    expect(
      [backSparkle.position, close(backSparkle.bottom, baseSparkle.bottom), backSparkle.hitSelf],
      'sparkle returned to fixed baseline',
    ).toEqual(['fixed', true, true])

    // Trusted tap on EVERY visible button of the main row ([data-key-buttons="bar"] > button)
    // in Page mode after the press-path change (top, back, down, left, right, up, create).
    const tapVisible = async (containerSel: string, key: string) => {
      const pt = await page.evaluate(
        ([sel, k]) => {
          const btn = document.querySelector<HTMLElement>(`${sel} > button[data-key="${k}"]`)
          if (!btn || btn.hidden) return null
          const r = btn.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) return null
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        },
        [containerSel, key] as const,
      )
      expect(pt, `visible button ${containerSel} ${key}`).not.toBeNull()
      await page.touchscreen.tap(pt!.x, pt!.y)
    }

    const visibleMainKeys = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('[data-key-buttons="bar"] > button')]
        .filter(b => !b.hidden && b.getBoundingClientRect().width > 0)
        .map(b => b.dataset.key ?? ''),
    )
    expect([...visibleMainKeys].sort(), 'all 7 main-row buttons visible').toEqual([
      'back',
      'create',
      'down',
      'left',
      'right',
      'top',
      'up',
    ])

    const tappedMain: string[] = []
    await ensureTallVisible('before main-row scroll taps')
    const hdrTop = await page.evaluate(() => document.querySelector<HTMLElement>('.header')?.offsetTop ?? 0)
    await page.evaluate(y => window._scroll_to(y), hdrTop + 320)
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            typeof history.state?.scrollPosition === 'number'
              ? Math.abs(history.state.scrollPosition - window.scrollY)
              : 9999,
          ),
        { message: 'history scrollPosition settled before main-row top tap', timeout: 5_000 },
      )
      .toBeLessThanOrEqual(4)

    await tapVisible('[data-key-buttons="bar"]', 'top')
    tappedMain.push('top')
    await expect
      .poll(() => page.evaluate(ht => Math.abs(window.scrollY - ht), hdrTop), {
        message: 'trusted tap on main-row top scrolled to header',
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(4)

    await tapVisible('[data-key-buttons="bar"]', 'back')
    tappedMain.push('back')
    await expect
      .poll(() => page.evaluate(() => window.scrollY), {
        message: 'trusted tap on main-row back scrolled back down',
        timeout: 5_000,
      })
      .toBeGreaterThanOrEqual(hdrTop + 200)

    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      ;(window as any).MindBox.set('#pl_nav')
    })
    await expect.poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false), { timeout: 5_000 }).toBe(true)

    const boxTrim = async () => (await mindbox(page).inputValue()).trim()

    await tapVisible('[data-key-buttons="bar"]', 'down')
    tappedMain.push('down')
    await expect
      .poll(boxTrim, { message: 'trusted tap on main-row down navigated to #pl_nav/1', timeout: 5_000 })
      .toBe('#pl_nav/1')

    await tapVisible('[data-key-buttons="bar"]', 'left')
    tappedMain.push('left')
    await expect
      .poll(boxTrim, { message: 'trusted tap on main-row left navigated to #pl_nav/0', timeout: 5_000 })
      .toBe('#pl_nav/0')

    await tapVisible('[data-key-buttons="bar"]', 'right')
    tappedMain.push('right')
    await expect
      .poll(boxTrim, { message: 'trusted tap on main-row right navigated to #pl_nav/1', timeout: 5_000 })
      .toBe('#pl_nav/1')

    await tapVisible('[data-key-buttons="bar"]', 'up')
    tappedMain.push('up')
    await expect
      .poll(boxTrim, { message: 'trusted tap on main-row up navigated to #pl_nav', timeout: 5_000 })
      .toBe('#pl_nav')

    await tapVisible('[data-key-buttons="bar"]', 'create')
    tappedMain.push('create')
    await expect
      .poll(boxTrim, { message: 'trusted tap on main-row create opened #pl_nav/2', timeout: 5_000 })
      .toBe('#pl_nav/2')
    const createdId = await page.evaluate(() => window._item('#pl_nav/2', true)?.id ?? '')
    expect(Boolean(createdId), 'main-row create created #pl_nav/2').toBe(true)
    const createdEditor = page.locator(`#textarea-${createdId}`)
    await expect(createdEditor, 'new #pl_nav/2 editor took focus').toBeFocused({ timeout: 5_000 })
    expect(tappedMain.sort(), 'every visible main-row button was tapped').toEqual([...visibleMainKeys].sort())

    // Trusted tap on EVERY visible button of the keys' row ([data-key-buttons="keyboard"] > button)
    // in Page mode while main toolbar is away (slash, underscore, hash, backtick, percent, indent,
    // outdent, done), using the focused #pl_nav/2 editor.
    const baseText = '#pl_nav/2\n- one\n- two'
    await createdEditor.fill(baseText)
    await page.evaluate(id => {
      const el = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }, createdId)
    await setSimulatedKeyboard(page, 'up', 40)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const keys = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')
            if (!keys || keys.hidden) return null
            const cs = getComputedStyle(keys)
            if (cs.visibility !== 'visible' || parseFloat(cs.opacity) < 0.99) return null
            return document.documentElement.dataset.keyButtonsLift ?? null
          }),
        { message: 'keyboard row settled visible while main toolbar is away', timeout: 5_000 },
      )
      .toBe('away')

    const visibleKbKeys = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('[data-key-buttons="keyboard"] > button')]
        .filter(b => !b.hidden && b.getBoundingClientRect().width > 0)
        .map(b => b.dataset.key ?? ''),
    )
    expect([...visibleKbKeys].sort(), 'all 8 keyboard-row buttons visible at 669 px').toEqual([
      'backtick',
      'done',
      'hash',
      'indent',
      'outdent',
      'percent',
      'slash',
      'underscore',
    ])

    const tappedKb: string[] = []
    let expectedText = baseText
    for (const [key, ch] of [
      ['slash', '/'],
      ['underscore', '_'],
      ['hash', '#'],
      ['backtick', '`'],
      ['percent', '%'],
    ] as const) {
      await tapVisible('[data-key-buttons="keyboard"]', key)
      tappedKb.push(key)
      expectedText += ch
      await expect(createdEditor, `trusted tap on keys-row ${key} inserted ${ch}`).toHaveValue(expectedText)
      await expect(createdEditor, `editor kept focus after keys-row ${key}`).toBeFocused()
    }

    const indentedText = expectedText.replace('\n- two', '\n  - two')
    await tapVisible('[data-key-buttons="keyboard"]', 'indent')
    tappedKb.push('indent')
    await expect(createdEditor, 'trusted tap on keys-row indent indented bullet line').toHaveValue(indentedText)
    await expect(createdEditor, 'editor kept focus after keys-row indent').toBeFocused()

    await tapVisible('[data-key-buttons="keyboard"]', 'outdent')
    tappedKb.push('outdent')
    await expect(createdEditor, 'trusted tap on keys-row outdent restored bullet line').toHaveValue(expectedText)
    await expect(createdEditor, 'editor kept focus after keys-row outdent').toBeFocused()

    await tapVisible('[data-key-buttons="keyboard"]', 'done')
    tappedKb.push('done')
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window._item('#pl_nav/2', true) as any
            return it ? [Boolean(it.editing), it.text] : null
          }),
        { message: 'trusted tap on keys-row done saved and closed #pl_nav/2 editor', timeout: 5_000 },
      )
      .toEqual([false, expectedText])
    expect(tappedKb.sort(), 'every visible keyboard-row button was tapped').toEqual([...visibleKbKeys].sort())

    // Look 13 + restored MindBox Slash check: start with the keyboard UP on the focused MindBox,
    // dismiss directly to setGap(68, 0) while MindBox retains focus & caret, verify placement at
    // baseline bottom, reopen the keyboard, verify computed visibility, and tap Slash into MindBox.
    await setSimulatedKeyboard(page, 'down', 0)
    await page.evaluate(() => (window as any).MindBox.set(''))
    await ensureTallVisible('before focused dismissal check')
    await focusMindbox(page)
    await mindbox(page).fill('keep me')
    await page.evaluate(() => {
      const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      el.setSelectionRange(4, 4)
    })
    await setSimulatedKeyboard(page, 'up', 40)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const keys = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')
            if (!keys || keys.hidden) return null
            const cs = getComputedStyle(keys)
            if (cs.visibility !== 'visible' || parseFloat(cs.opacity) < 0.99) return null
            return document.documentElement.dataset.keyButtonsLift ?? null
          }),
        { message: 'keyboard up and row settled visible on focused MindBox before dismissal', timeout: 5_000 },
      )
      .toBe('away')
    await setGap(68, 0)
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), {
        message: 'focused MindBox with keyboard down settles main toolbar placed at 68 px gap',
        timeout: 5_000,
      })
      .toBe('placed')
    const focusedPlaced = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      return {
        bottom: bar ? bar.getBoundingClientRect().bottom : null,
        focused: document.activeElement === el,
        value: el.value,
        caret: el.selectionStart,
      }
    })
    const baseBarBottom = base.buttons.find(b => b.name === 'nav:left')!.bottom
    expect(
      focusedPlaced.bottom !== null && Math.abs(focusedPlaced.bottom - baseBarBottom) <= 2,
      `focused MindBox placed bar bottom=${focusedPlaced.bottom} matches baseline ${baseBarBottom}`,
    ).toBe(true)
    expect([focusedPlaced.focused, focusedPlaced.value, focusedPlaced.caret], 'MindBox kept focus, text and caret').toEqual([
      true,
      'keep me',
      4,
    ])
    await setSimulatedKeyboard(page, 'up', 40)
    let mindboxSlashCenter: { x: number; y: number } | null = null
    await expect
      .poll(
        async () => {
          const info = await page.evaluate(() => {
            const keys = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')
            const btn = keys?.querySelector<HTMLElement>('button[data-key="slash"]')
            if (!keys || !btn || keys.hidden || btn.hidden) return null
            const cs = getComputedStyle(keys)
            if (cs.visibility !== 'visible' || parseFloat(cs.opacity) < 0.99) return null
            const r = btn.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) return null
            return {
              lift: document.documentElement.dataset.keyButtonsLift ?? null,
              x: r.left + r.width / 2,
              y: r.top + r.height / 2,
            }
          })
          if (!info) return null
          mindboxSlashCenter = { x: info.x, y: info.y }
          return { lift: info.lift }
        },
        { message: 'reopening keyboard hides main bar and restores computed-visible keyboard row', timeout: 5_000 },
      )
      .toEqual({ lift: 'away' })
    await page.touchscreen.tap(mindboxSlashCenter!.x, mindboxSlashCenter!.y)
    await expect(
      mindbox(page),
      'trusted tap on Slash inserted one slash in MindBox at kept caret while toolbar is away',
    ).toHaveValue('keep/ me')
    await expect(mindbox(page), 'MindBox kept focus after trusted Slash tap').toBeFocused()
    await setSimulatedKeyboard(page, 'down', 0)

    expect(pageErrors, `${browserName}: no pageerrors`).toEqual([])
  } finally {
    await context.close()
    const [curItems, curInst] = await Promise.all([
      db.collection('items').where('user', '==', ADMIN.uid).get(),
      db.collection('instances').where('user', '==', ADMIN.uid).get(),
    ])
    const refs = [
      ...curItems.docs.filter(d => !keepItems.has(d.id)).map(d => d.ref),
      ...curInst.docs.filter(d => !keepInst.has(d.id)).map(d => d.ref),
    ]
    for (let i = 0; i < refs.length; i += 400) {
      const b = db.batch()
      for (const r of refs.slice(i, i + 400)) b.delete(r)
      await b.commit()
    }
    if (snapUser.exists) await db.collection('users').doc(ADMIN.uid).set(snapUser.data()!)
  }
})
