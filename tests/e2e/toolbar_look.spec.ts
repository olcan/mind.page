// Cross-engine (Chromium + WebKit) phone lower-toolbar look row.
// Runs in Chromium (regular gate) and WebKit (`E2E_WEBKIT=1`) at three phone widths (669x951,
// 334x951, 402x874), saving lower-toolbar pictures under tmp/gates/ (or TOOLBAR_LOOK_SHOTS) and
// asserting bounds, non-overlap, minimum size (>= 24 px), backdrop fit, and elementFromPoint hits.
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { settled } from './editor_helpers.js'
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

const WIDTHS = [
  { name: '669x951', width: 669, height: 951 },
  { name: '334x951', width: 334, height: 951 },
  { name: '402x874', width: 402, height: 874 },
] as const

const SHOTS_DIR =
  process.env.TOOLBAR_LOOK_SHOTS ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../tmp/gates')

async function cleanup() {
  const db = firestore()
  const docs = (await db.collection('items').where('user', '==', USER.uid).get()).docs
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch()
    for (const doc of docs.slice(i, i + 400)) batch.delete(doc.ref)
    await batch.commit()
  }
  await db.collection('users').doc(USER.uid).delete()
}

function readToolbarLook(page: Page) {
  return page.evaluate(() => {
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
      return {
        name,
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        inside: r.left >= -0.01 && r.right <= vw + 0.01 && r.top >= -0.01 && r.bottom <= vh + 0.01,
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

    const backdropWidths: Record<string, number> = {}
    for (const cls of ['key-buttons-bg-pane', 'key-buttons-bg-floor']) {
      const el = document.querySelector<HTMLElement>(`.key-buttons-bg > .${cls}`)
      if (isShown(el)) backdropWidths[cls] = el.getBoundingClientRect().width
    }

    return {
      coarse: matchMedia('(pointer: coarse)').matches,
      buttons,
      overlaps,
      minWidth: buttons.length ? Math.min(...buttons.map(b => b.width)) : 0,
      minHeight: buttons.length ? Math.min(...buttons.map(b => b.height)) : 0,
      backdropWidths,
    }
  })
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
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('pageerror', err => void pageErrors.push(err.message))

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(
      ([tok, secret]) => {
        localStorage.setItem('mindpage_github_token', tok)
        localStorage.setItem('mindpage_secret', secret)
        localStorage.setItem('mindpage_kdf', 'off')
      },
      [FAKE_GITHUB_TOKEN, SECRET] as const,
    )
    await loadUser(page, USER)
    await waitForApp(page)

    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    await expect
      .poll(() => page.evaluate(() => window.__items.every(i => Boolean(i.savedId) && !i.saving)), {
        message: 'installed items saved',
        timeout: 60_000,
      })
      .toBe(true)

    await page.reload()
    await waitForApp(page)
    // WebKit emits a synthetic `pageerror` (`... due to access control checks.`) when `page.reload()`
    // aborts an in-flight cross-origin Firestore emulator WebChannel stream; clear reload aborts
    // here while keeping `pageerror` unconditional across todo setup, selection, and all width checks.
    pageErrors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    for (const [label, body] of [
      ['#tl_todo_1', '#todo check lower toolbar across phone widths'],
      ['#tl_todo_2', '#todo second todo row'],
    ] as const) {
      await page.evaluate(t => void window._create(t), `${label}\n${body}`)
      await waitWritesSettled(page, label)
    }

    const firstId = await page.evaluate(() => window._item('#tl_todo_1', true)!.id)
    const firstRow = page.locator(`.todoer-widget .list > .list-item-container[data-id="${firstId}"] .list-item`)
    await expect(firstRow).toBeVisible({ timeout: 30_000 })
    // Select the first todo row so guest toolbar buttons appear alongside the nav bar and reload/reset.
    await firstRow.evaluate(el => (el as HTMLElement).click())
    await expect.poll(() => page.locator('.key-buttons-guests > button:not([hidden])').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(4)
    await expect(page.locator('[data-key-buttons="bar"]')).toBeVisible({ timeout: 10_000 })

    mkdirSync(SHOTS_DIR, { recursive: true })
    for (const { name, width, height } of WIDTHS) {
      await page.setViewportSize({ width, height })
      await expect
        .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), { timeout: 10_000 })
        .toEqual([width, height])
      await settled(page)

      const snap = await readToolbarLook(page)
      const clipH = Math.min(140, height)
      await page.screenshot({
        path: resolve(SHOTS_DIR, `toolbar_look_${browserName}_${name}.png`),
        clip: { x: 0, y: height - clipH, width, height: clipH },
      })

      expect(snap.coarse, `${browserName} ${name}: coarse pointer`).toBe(true)
      expect(snap.buttons.length, `${browserName} ${name}: visible toolbar buttons`).toBeGreaterThanOrEqual(10)
      expect(snap.buttons.filter(b => !b.inside), `${browserName} ${name}: every visible button inside viewport`).toEqual([])
      expect(snap.overlaps, `${browserName} ${name}: no overlapping buttons`).toEqual([])
      expect(snap.minWidth, `${browserName} ${name}: every visible button at least 24 px wide`).toBeGreaterThanOrEqual(24)
      expect(snap.minHeight, `${browserName} ${name}: every visible button at least 24 px tall`).toBeGreaterThanOrEqual(24)
      expect(snap.buttons.filter(b => !b.hitSelf), `${browserName} ${name}: every visible button hit by elementFromPoint at its centre`).toEqual([])
      expect(snap.buttons.filter(b => !b.clearOfHeader), `${browserName} ${name}: every visible button clear below header`).toEqual([])
      for (const [cls, w] of Object.entries(snap.backdropWidths)) {
        expect(w, `${browserName} ${name}: ${cls} fits within viewport`).toBeLessThanOrEqual(width + 0.5)
      }
    }

    expect(pageErrors, `${browserName}: no pageerrors`).toEqual([])
  } finally {
    await context.close()
  }
})
