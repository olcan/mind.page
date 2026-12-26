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
import { HAPTIC_DIAG } from '../../src/haptics.js'
import { SCROLLER_CHOOSER_ID, SCROLLER_PREF_KEY } from '../../src/scroller_trial.js'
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

const HAPT2_RE = new RegExp(
  '^hapt2 row=bar mode=(body|page) ' +
    'r=(unarm|move|scroll|cancel|rep|dur|hit|down|rel|noown|wall|age|ctl|type|ptype|pid|detail|emit|post) ' +
    'ty=(c|u|d|m|x|o) pt=(t|m|p|e|o|-) id=(s|d|x|n) det=(0|1|-) ' +
    'dt=(0|-?[1-9][0-9]{0,3}) w=(0|-?[1-9][0-9]{0,3})$',
)

async function verifyMainRowTopTap(
  page: Page,
  browserName: string,
  mode: 'body' | 'page',
  hapt2Warns: string[],
) {
  expect(
    await page.evaluate(() => (window as any)._scroller_mode ?? null),
    `${browserName} ${mode}: active scroller mode`,
  ).toBe(mode)
  expect(
    await page.evaluate(() => document.documentElement.dataset.scroller ?? null),
    `${browserName} ${mode}: dataset.scroller matches layout`,
  ).toBe(mode === 'page' ? 'page' : null)

  const readScrollTop = () =>
    page.evaluate(m => (m === 'page' ? window.scrollY : document.body.scrollTop), mode)

  const hdrTop = await page.evaluate(() => document.querySelector<HTMLElement>('.header')?.offsetTop ?? 0)
  await page.evaluate(y => window._scroll_to(y), hdrTop + 320)
  await expect
    .poll(
      () =>
        page.evaluate(
          ([m, ht]) => {
            const pos = m === 'page' ? window.scrollY : document.body.scrollTop
            const hist = typeof history.state?.scrollPosition === 'number' ? history.state.scrollPosition : 9999
            return pos >= ht + 200 && Math.abs(hist - pos) <= 4
          },
          [mode, hdrTop] as const,
        ),
      { message: `${browserName} ${mode}: settled scroll away from header before top tap`, timeout: 5_000 },
    )
    .toBe(true)
  await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
  expect(await readScrollTop(), `${browserName} ${mode}: still scrolled away from header`).toBeGreaterThanOrEqual(
    hdrTop + 200,
  )

  const topInfo = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
    const btn = document.querySelector<HTMLElement>('[data-key-buttons="bar"] > button[data-key="top"]')
    if (!bar || bar.hidden || !btn || btn.hidden) return null
    const bcs = getComputedStyle(bar)
    const cs = getComputedStyle(btn)
    if (bcs.display === 'none' || bcs.visibility === 'hidden') return null
    if (cs.display === 'none' || cs.visibility === 'hidden') return null
    const r = btn.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return null
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    const hit = document.elementFromPoint(cx, cy)
    return {
      cx,
      cy,
      hapticAttr: btn.getAttribute('data-haptic'),
      hitSelf: hit === btn || btn.contains(hit),
    }
  })
  expect(topInfo, `${browserName} ${mode}: visible main-row top button`).not.toBeNull()
  expect(topInfo!.hapticAttr, `${browserName} ${mode}: main-row top carries data-haptic=own`).toBe('own')
  expect(topInfo!.hitSelf, `${browserName} ${mode}: main-row top centre hit lands on button`).toBe(true)

  hapt2Warns.splice(0)
  await page.evaluate(() => {
    const w = window as unknown as {
      __haptics?: unknown[]
      _haptic?: { claim: (c: unknown, e: unknown, k?: unknown) => boolean }
      __topTapProbe?: {
        events: {
          type: string
          isTrusted: boolean
          pointerType: string | null
          pointerId: number | null
          isPrimary: boolean | null
          button: number | null
          detail: number | null
          postsBefore: number
        }[]
        claims: {
          sameBtn: boolean
          eventType: string | null
          isTrusted: boolean | null
          kind: unknown
          postsBefore: number
          result: boolean
          postsAfter: number
        }[]
        stop: () => void
      }
    }
    ;(w.__haptics ??= []).splice(0)
    const btn = document.querySelector<HTMLElement>('[data-key-buttons="bar"] > button[data-key="top"]')
    const events: NonNullable<typeof w.__topTapProbe>['events'] = []
    const claims: NonNullable<typeof w.__topTapProbe>['claims'] = []
    const types = ['pointerdown', 'pointerup', 'click', 'touchstart', 'touchend', 'mousedown', 'mouseup'] as const
    const listener = (e: Event) => {
      const pe = e as Partial<PointerEvent>
      events.push({
        type: e.type,
        isTrusted: e.isTrusted,
        pointerType: typeof pe.pointerType === 'string' ? pe.pointerType : null,
        pointerId: typeof pe.pointerId === 'number' ? pe.pointerId : null,
        isPrimary: typeof pe.isPrimary === 'boolean' ? pe.isPrimary : null,
        button: typeof pe.button === 'number' ? pe.button : null,
        detail: typeof pe.detail === 'number' ? pe.detail : null,
        postsBefore: (w.__haptics ?? []).length,
      })
    }
    for (const ty of types) {
      window.addEventListener(ty, listener, { capture: true, passive: true })
    }
    const hapticObj = w._haptic
    const origClaim = hapticObj?.claim
    if (hapticObj && typeof origClaim === 'function') {
      hapticObj.claim = function (control: unknown, e: unknown, kind?: unknown) {
        const postsBefore = (w.__haptics ?? []).length
        const result = origClaim.call(this, control, e, kind)
        const ev = e as { type?: unknown; isTrusted?: unknown } | null | undefined
        claims.push({
          sameBtn: control === btn,
          eventType: typeof ev?.type === 'string' ? ev.type : null,
          isTrusted: typeof ev?.isTrusted === 'boolean' ? ev.isTrusted : null,
          kind: kind ?? 'light',
          postsBefore,
          result,
          postsAfter: (w.__haptics ?? []).length,
        })
        return result
      }
    }
    w.__topTapProbe = {
      events,
      claims,
      stop: () => {
        for (const ty of types) {
          window.removeEventListener(ty, listener, { capture: true })
        }
        if (hapticObj && typeof origClaim === 'function') {
          hapticObj.claim = origClaim
        }
      },
    }
  })

  let probeResult: {
    events: {
      type: string
      isTrusted: boolean
      pointerType: string | null
      pointerId: number | null
      isPrimary: boolean | null
      button: number | null
      detail: number | null
      postsBefore: number
    }[]
    claims: {
      sameBtn: boolean
      eventType: string | null
      isTrusted: boolean | null
      kind: unknown
      postsBefore: number
      result: boolean
      postsAfter: number
    }[]
    posts: unknown[]
  }
  try {
    await page.touchscreen.tap(topInfo!.cx, topInfo!.cy)
    await expect
      .poll(() => readScrollTop().then(pos => Math.abs(pos - hdrTop)), {
        message: `${browserName} ${mode}: trusted tap on main-row top scrolled to header`,
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(4)
  } finally {
    probeResult = await page.evaluate(() => {
      const w = window as unknown as {
        __haptics?: unknown[]
        __topTapProbe?: { events: any[]; claims: any[]; stop: () => void }
      }
      const p = w.__topTapProbe
      p?.stop()
      delete w.__topTapProbe
      return {
        events: p?.events ?? [],
        claims: p?.claims ?? [],
        posts: (w.__haptics ?? []).splice(0),
      }
    })
  }

  const downIdx = probeResult.events.findIndex(
    ev => ev.type === 'pointerdown' && ev.isTrusted && ev.pointerType === 'touch' && ev.isPrimary === true && ev.button === 0,
  )
  const upIdx = probeResult.events.findIndex(
    (ev, idx) => idx > downIdx && ev.type === 'pointerup' && ev.isTrusted && ev.pointerType === 'touch' && ev.button === 0,
  )
  const clickIdx = probeResult.events.findIndex((ev, idx) => idx > upIdx && ev.type === 'click' && ev.isTrusted)
  expect(downIdx, `${browserName} ${mode}: trusted primary touch pointerdown`).toBeGreaterThanOrEqual(0)
  expect(upIdx, `${browserName} ${mode}: trusted touch pointerup after pointerdown`).toBeGreaterThan(downIdx)
  expect(clickIdx, `${browserName} ${mode}: trusted click after pointerup`).toBeGreaterThan(upIdx)

  const betweenDowns = probeResult.events.slice(upIdx + 1, clickIdx).filter(ev => ev.type === 'pointerdown')
  expect(betweenDowns, `${browserName} ${mode}: no intervening pointerdown between up and click`).toEqual([])

  const upEv = probeResult.events[upIdx]!
  const clickEv = probeResult.events[clickIdx]!
  expect(upEv.postsBefore, `${browserName} ${mode}: zero haptic posts at pointerup`).toBe(0)
  expect(clickEv.postsBefore, `${browserName} ${mode}: zero haptic posts in click capture before claim`).toBe(0)
  expect(clickEv.detail, `${browserName} ${mode}: click carries positive detail`).toBe(1)
  expect(clickEv.pointerType, `${browserName} ${mode}: click pointerType matches engine input premise`).toBe(
    browserName === 'webkit' ? 'mouse' : 'touch',
  )

  expect(probeResult.claims, `${browserName} ${mode}: click claim on main-row top`).toEqual([
    {
      sameBtn: true,
      eventType: 'click',
      isTrusted: true,
      kind: 'light',
      postsBefore: 0,
      result: true,
      postsAfter: 1,
    },
  ])
  expect(probeResult.posts, `${browserName} ${mode}: exactly one light haptic posted`).toEqual(['light'])

  if (Date.now() < HAPTIC_DIAG.endMs) {
    await expect
      .poll(() => hapt2Warns.length, { message: `${browserName} ${mode}: hapt2 diagnostic warning emitted`, timeout: 5_000 })
      .toBe(1)
    const diagLine = hapt2Warns[0]!
    expect(diagLine, `${browserName} ${mode}: hapt2 line matches exact grammar`).toMatch(HAPT2_RE)
    const expPt = browserName === 'webkit' ? 'm' : 't'
    const expId = browserName === 'webkit' ? 'd' : 's'
    expect(diagLine, `${browserName} ${mode}: hapt2 mode/reason/type/id/detail`).toContain(
      `hapt2 row=bar mode=${mode} r=post ty=c pt=${expPt} id=${expId} det=1 `,
    )
  }
  return hdrTop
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
  await context.addInitScript(() => {
    const w = window as unknown as {
      webkit?: { messageHandlers?: Record<string, unknown> }
      __haptics?: unknown[]
    }
    const handlers = { ...(w.webkit?.messageHandlers ?? {}) }
    handlers.mindPageHapticV1 = {
      postMessage: (word: unknown) => {
        ;(w.__haptics ??= []).push(word)
      },
    }
    Object.defineProperty(window, 'webkit', {
      value: { ...(w.webkit ?? {}), messageHandlers: handlers },
      configurable: true,
    })
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  const hapt2Warns: string[] = []
  let reloading = false
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('console', msg => {
    if (msg.type() === 'warning' && msg.text().startsWith('hapt2 ')) hapt2Warns.push(msg.text())
  })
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

    // Body layout positive check for main-row Top haptic (before switching to Page mode)
    await page.evaluate(() => (window as any)._update_dom?.())
    await settled(page)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const active = document.activeElement as HTMLElement | null
            if (active?.tagName === 'TEXTAREA') {
              active.blur()
              return false
            }
            return true
          }),
        { message: 'no focused textarea before Body main-row top tap', timeout: 5_000 },
      )
      .toBe(true)
    let bodyTallId = ''
    await expect
      .poll(
        async () => {
          bodyTallId = await page.evaluate(() => window._item('#pl_tall', true)?.id ?? '')
          return Boolean(bodyTallId)
        },
        { message: '#pl_tall item present in Body layout', timeout: 15_000 },
      )
      .toBe(true)
    const bodyTallSel = `.column:not(.hidden) .container[data-item-id="${bodyTallId}"] .item`
    await expect
      .poll(
        () =>
          page.evaluate(s => {
            const el = document.querySelector<HTMLElement>(s)
            if (el && el.getBoundingClientRect().height > 0) return true
            document.querySelector<HTMLElement>('.column:not(.hidden) .toggle.show')?.click()
            return false
          }, bodyTallSel),
        { message: '#pl_tall visible in Body layout before main-row top tap', timeout: 15_000 },
      )
      .toBe(true)
    await verifyMainRowTopTap(page, browserName, 'body', hapt2Warns)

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
    const hdrTop = await verifyMainRowTopTap(page, browserName, 'page', hapt2Warns)
    tappedMain.push('top')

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

    // Part B (Page layout): MindBox Create/Clear pair visible with 12 px bar-swallowed gap,
    // distinct icons/tints, screenshot above simulated keyboard, trusted gap no-op, trusted Clear
    // with kept focus + native undo + empty no-op, and trusted Create once with focus handoff
    // reverting the keyboard bar to the 8-button item layout.
    const kbClear = page.locator('[data-key-buttons="keyboard"] > button[data-key="clear"]')
    const kbCreate = page.locator('[data-key-buttons="keyboard"] > button[data-key="done"]')
    await expect(kbClear, 'Page mode: MindBox Clear button visible').toBeVisible()
    await expect(kbClear.locator('svg'), 'Page mode: MindBox Clear icon visible').toBeVisible()
    await expect(kbCreate, 'Page mode: MindBox Create button visible').toBeVisible()
    await expect(kbCreate.locator('svg'), 'Page mode: MindBox Create icon visible').toBeVisible()
    const pagePair = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')!
      const br = bar.getBoundingClientRect()
      const indent = bar.querySelector<HTMLElement>('button[data-key="indent"]')!.getBoundingClientRect()
      const clear = bar.querySelector<HTMLElement>('button[data-key="clear"]')!
      const cr = clear.getBoundingClientRect()
      const create = bar.querySelector<HTMLElement>('button[data-key="done"]')!
      const dr = create.getBoundingClientRect()
      const midY = (cr.top + cr.bottom) / 2
      const gapX = (indent.right + cr.left) / 2
      return {
        barBox: { top: Math.round(br.top), bottom: Math.round(br.bottom), width: Math.round(br.width) },
        gapPx: Math.round(cr.left - indent.right),
        gapHitIsBar: document.elementFromPoint(gapX, midY) === bar,
        gap: { x: gapX, y: midY },
        clear: {
          x: cr.left + cr.width / 2,
          y: midY,
          label: clear.getAttribute('aria-label'),
          path: clear.querySelector('svg path')?.getAttribute('d') ?? null,
          color: getComputedStyle(clear).color,
        },
        create: {
          x: dr.left + dr.width / 2,
          y: midY,
          label: create.getAttribute('aria-label'),
          path: create.querySelector('svg path')?.getAttribute('d') ?? null,
          color: getComputedStyle(create).color,
        },
      }
    })
    expect(pagePair.barBox.width, 'Page mode: 9-key MindBox bar width at 669 px').toBe(360)
    expect(pagePair.gapPx, 'Page mode: 12 px action margin between indent and clear').toBe(12)
    expect(pagePair.gapHitIsBar, 'Page mode: action gap midpoint hits bar surface').toBe(true)
    expect([pagePair.clear.label, pagePair.clear.path, pagePair.clear.color], 'Page mode: Clear look').toEqual([
      'Clear the box',
      'M4.5 4.5l7 7M11.5 4.5l-7 7',
      'rgb(255, 187, 187)',
    ])
    expect([pagePair.create.label, pagePair.create.path, pagePair.create.color], 'Page mode: Create look').toEqual([
      'Create from the box (Shift+Enter)',
      'M8 3.5v9M3.5 8h9',
      'rgb(153, 255, 153)',
    ])
    mkdirSync(SHOTS_DIR, { recursive: true })
    await page.screenshot({
      path: resolve(SHOTS_DIR, `s4_pair_page_${browserName}.png`),
      clip: { x: 0, y: Math.max(0, pagePair.barBox.top - 52), width: 669, height: 100 },
    })
    const takePageHaptics = () =>
      page.evaluate(() => ((window as unknown as { __haptics?: unknown[] }).__haptics ?? []).splice(0))
    expect(await page.evaluate(() => (window as any)._scroller_mode ?? null), 'Page mode active for keyboard bar haptics').toBe('page')
    // Trusted tap on the 12 px gap changes nothing and keeps focus
    await takePageHaptics()
    await page.touchscreen.tap(pagePair.gap.x, pagePair.gap.y)
    await expect(mindbox(page), 'Page mode: gap tap keeps MindBox value').toHaveValue('keep/ me')
    await expect(mindbox(page), 'Page mode: gap tap keeps MindBox focus').toBeFocused()
    expect(await takePageHaptics(), 'Page mode: trusted tap on 12 px keyboard bar gap emits zero haptics').toEqual([])
    // Fresh typing + trusted Clear empties box, keeps focus, and supports native undo; empty Clear is a no-op
    await page.keyboard.type(' ok')
    await expect(mindbox(page)).toHaveValue('keep/ ok me')
    expect(await takePageHaptics(), 'Page mode: hardware keyboard typing emits zero haptics').toEqual([])
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      const undos: string[] = []
      const onIn = (e: Event) => {
        if ((e as InputEvent).inputType === 'historyUndo') undos.push(ta.value)
      }
      ta.addEventListener('input', onIn)
      ;(window as any).__pl_undo_probe = { undos, stop: () => ta.removeEventListener('input', onIn) }
    })
    await takePageHaptics()
    await page.touchscreen.tap(pagePair.clear.x, pagePair.clear.y)
    await expect(mindbox(page), 'Page mode: trusted Clear empties MindBox after fresh typing').toHaveValue('')
    if (browserName === 'chromium') {
      expect(await takePageHaptics(), 'Page mode: trusted Clear tap emits one light').toEqual(['light'])
    }
    await expect(mindbox(page), 'Page mode: MindBox keeps focus after Clear').toBeFocused()
    await page.keyboard.press('ControlOrMeta+z')
    const pageFreshUndos = await page.evaluate(() => {
      const p = (window as any).__pl_undo_probe as { undos: string[]; stop: () => void }
      p.stop()
      delete (window as any).__pl_undo_probe
      return p.undos
    })
    expect(pageFreshUndos[0], 'Page mode: native forwardDelete undo step restored freshly typed text').toBe('keep/ ok me')
    if (browserName !== 'webkit') {
      await expect(mindbox(page), 'Page mode: native undo leaves freshly typed text in MindBox').toHaveValue('keep/ ok me')
    }
    await expect(mindbox(page), 'Page mode: MindBox keeps focus after undo').toBeFocused()
    // Committed query in focused MindBox: trusted Clear tap + Cmd+Z restores final value in BOTH engines
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.blur()
      ta.value = 'keep page'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.focus({ preventScroll: true })
    })
    await expect(mindbox(page)).toBeFocused()
    await expect(kbClear, 'Page mode: Clear visible again on committed query').toBeVisible()
    await page.touchscreen.tap(pagePair.clear.x, pagePair.clear.y)
    await expect(mindbox(page), 'Page mode: trusted Clear empties committed query').toHaveValue('')
    await expect(mindbox(page), 'Page mode: MindBox keeps focus after committed Clear').toBeFocused()
    await page.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(page), 'Page mode: native undo restores committed query after Clear').toHaveValue('keep page')
    await expect(mindbox(page), 'Page mode: MindBox keeps focus after committed undo').toBeFocused()
    await page.touchscreen.tap(pagePair.clear.x, pagePair.clear.y)
    await expect(mindbox(page)).toHaveValue('')
    await page.touchscreen.tap(pagePair.clear.x, pagePair.clear.y)
    await expect(mindbox(page), 'Page mode: empty Clear is a no-op').toHaveValue('')
    await expect(mindbox(page), 'Page mode: focus stays on empty Clear no-op').toBeFocused()
    // Fresh typing + trusted Create creates once and hands focus into the new note's editor (reverting bar to 8-key item Done)
    const pairTag = '#pl_pair_created'
    await page.keyboard.type(pairTag)
    await expect(mindbox(page)).toHaveValue(pairTag)
    await takePageHaptics()
    await page.touchscreen.tap(pagePair.create.x, pagePair.create.y)
    if (browserName === 'chromium') {
      expect(await takePageHaptics(), 'Page mode: trusted Create tap emits one light').toEqual(['light'])
    }
    await expect
      .poll(() => page.evaluate(t => (window.__items as any[]).filter(i => i.text === t).length, pairTag), {
        message: 'Page mode: trusted Create creates item exactly once',
        timeout: 10_000,
      })
      .toBe(1)
    const newPairId = await page.evaluate(t => (window.__items as any[]).find(i => i.text === t)?.id ?? null, pairTag)
    expect(newPairId, 'Page mode: created item id exists').toBeTruthy()
    const newEditor = page.locator(`#textarea-${newPairId}`)
    await expect(newEditor, 'Page mode: focus moved to new note editor').toBeFocused()
    await expect(kbClear, 'Page mode: Clear hides once focus moves into new note editor').toBeHidden()
    // Folded Page-layout editor Done checks (review 21): Done visible, tick icon, Done label,
    // computed color equal to MindBox Create green, 12 px bar-swallowed gap, trusted gap tap
    // no-op, and trusted Done center tap saves the edited note.
    await expect(page.locator('[data-key-buttons="keyboard"] > button[data-key="done"]'), 'Page mode: editor Done visible').toBeVisible()
    await expect(page.locator('[data-key-buttons="keyboard"] > button[data-key="done"] > svg'), 'Page mode: editor Done tick visible').toBeVisible()
    const pageDoneLook = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')!
      const br = bar.getBoundingClientRect()
      const vis = Array.from(bar.children)
        .filter(el => !(el as HTMLElement).hidden)
        .map(el => (el as HTMLElement).dataset.key)
      const ind = bar.querySelector<HTMLElement>('button[data-key="indent"]')!
      const dn = bar.querySelector<HTMLElement>('button[data-key="done"]')!
      const ir = ind.getBoundingClientRect()
      const dr = dn.getBoundingClientRect()
      const gapX = (ir.right + dr.left) / 2
      const gapY = (dr.top + dr.bottom) / 2
      const gapHit = document.elementFromPoint(gapX, gapY)
      return {
        vis,
        ariaLabel: dn.getAttribute('aria-label'),
        svgPath: dn.querySelector('svg path')?.getAttribute('d') ?? null,
        color: getComputedStyle(dn).color,
        gapPx: Math.round(dr.left - ir.right),
        gapHitIsBar: gapHit === bar,
        barWidth: Math.round(br.width),
        gapPt: { x: gapX, y: gapY },
        donePt: { x: dr.left + dr.width / 2, y: dr.top + dr.height / 2 },
      }
    })
    expect(
      {
        vis: pageDoneLook.vis,
        ariaLabel: pageDoneLook.ariaLabel,
        svgPath: pageDoneLook.svgPath,
        color: pageDoneLook.color,
        gapPx: pageDoneLook.gapPx,
        gapHitIsBar: pageDoneLook.gapHitIsBar,
        barWidth: pageDoneLook.barWidth,
      },
      'Page mode: new note editor Done keeps 8 keys, tick icon, Done label, Create green, and 12 px bar-swallowed gap',
    ).toEqual({
      vis: ['slash', 'underscore', 'hash', 'backtick', 'percent', 'outdent', 'indent', 'done'],
      ariaLabel: 'Done: save the item, or create from the box (Shift+Enter)',
      svgPath: 'M3 8.5l3.5 3.5L13 4.5',
      color: pagePair.create.color,
      gapPx: 12,
      gapHitIsBar: true,
      barWidth: 322,
    })
    // Trusted tap in the 12 px gap before editor Done does nothing and keeps focus/editor open
    await page.touchscreen.tap(pageDoneLook.gapPt.x, pageDoneLook.gapPt.y)
    await expect(newEditor, 'Page mode: trusted tap in editor Done gap keeps focus').toBeFocused()
    await expect(newEditor, 'Page mode: trusted tap in editor Done gap changes nothing').toHaveValue(pairTag)
    // Edit note text and save via trusted tap at editor Done center
    const savedPageText = `${pairTag} page_ok`
    await page.evaluate(
      ([id, val]) => {
        const el = document.querySelector<HTMLTextAreaElement>(`#textarea-${id}`)!
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
        document.execCommand('insertText', false, val)
      },
      [newPairId!, ' page_ok'] as const,
    )
    await page.touchscreen.tap(pageDoneLook.donePt.x, pageDoneLook.donePt.y)
    await expect
      .poll(() => page.evaluate(id => Boolean((window.__items as any[]).find(i => i.id === id)?.editing), newPairId))
      .toBe(false)
    await expect
      .poll(() => page.evaluate(id => (window.__items as any[]).find(i => i.id === id)?.text ?? '', newPairId))
      .toBe(savedPageText)
    await waitWritesSettled(page, pairTag)
    await expect(page.locator('[data-key-buttons="keyboard"]'), 'Page mode: keyboard row hides after editor Done save').toBeHidden()
    await setSimulatedKeyboard(page, 'down', 0)
    await expect(page.locator('[data-key-buttons="bar"]'), 'Page layout: main bar visible after keyboard leaves').toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.key-buttons-bg:not([hidden]) .key-buttons-bg-pane'), 'Page layout: frosted backdrop visible').toBeVisible({ timeout: 10_000 })
    expect(await page.evaluate(() => (window as any)._scroller_mode ?? null), 'Page mode active for rejected-glass link check').toBe('page')
    const pageGlassPts = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')!
      const btns = Array.from(bar.querySelectorAll<HTMLElement>('button')).filter(b => !b.hidden && b.getBoundingClientRect().width > 0)
      const r0 = btns[0].getBoundingClientRect()
      const r1 = btns[1].getBoundingClientRect()
      const gapX = Math.round((r0.right + r1.left) / 2)
      const gapY = Math.round((r0.top + r0.bottom) / 2)
      const mk = (id: string, left: number, top: number, z: number) => {
        const a = document.createElement('a')
        a.id = id
        a.href = '#' + id
        a.textContent = id
        Object.assign(a.style, {
          position: 'fixed',
          left: `${left}px`,
          top: `${top}px`,
          width: '48px',
          height: '32px',
          zIndex: String(z),
        })
        document.body.appendChild(a)
        return a
      }
      const under = mk('__tl_glass_under', gapX - 24, gapY - 16, 1)
      const off = mk('__tl_glass_off', 40, 200, 50)
      const counts = { under: 0, off: 0 }
      ;(window as any).__tl_glass_counts = counts
      under.addEventListener('click', e => { e.preventDefault(); counts.under++ })
      off.addEventListener('click', e => { e.preventDefault(); counts.off++ })
      const offR = off.getBoundingClientRect()
      const offX = Math.round(offR.left + offR.width / 2)
      const offY = Math.round(offR.top + offR.height / 2)
      return {
        gapX,
        gapY,
        offX,
        offY,
        underHit: document.elementFromPoint(gapX, gapY) === under,
        offHit: document.elementFromPoint(offX, offY) === off,
      }
    })
    try {
      expect([pageGlassPts.underHit, pageGlassPts.offHit], 'Page layout: hit test reaches link behind frosted bar and off-glass link').toEqual([true, true])
      await takePageHaptics()
      await page.touchscreen.tap(pageGlassPts.gapX, pageGlassPts.gapY)
      expect(await takePageHaptics(), 'Page layout: rejected frosted-glass tap over link emits zero haptics').toEqual([])
      expect(await page.evaluate(() => (window as any).__tl_glass_counts.under), 'Page layout: rejected glass tap blocks link click').toBe(0)
      await takePageHaptics()
      await page.touchscreen.tap(pageGlassPts.offX, pageGlassPts.offY)
      expect(await page.evaluate(() => (window as any).__tl_glass_counts.off), 'Page layout: off-glass link click runs').toBe(1)
      if (browserName === 'chromium') {
        expect(await takePageHaptics(), 'Page layout: off-glass link tap emits one light').toEqual(['light'])
      }
    } finally {
      await page.evaluate(() => {
        document.getElementById('__tl_glass_under')?.remove()
        document.getElementById('__tl_glass_off')?.remove()
        delete (window as any).__tl_glass_counts
      })
    }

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

test('Page mode jump scroll: placed toolbar hides before first frame of real todo row and tag jumps and returns placed cleanly', async ({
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
    const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} line ${i + 1}`).join('\n')
    const { firstId: bodyTodoId, secondId: jumpTodoId } = await setupPhoneToolbar(
      page,
      ADMIN,
      secretFor(ADMIN, 'page jump phrase'),
      [
        ['#pl_jump_other', '#todo other jump todo'],
        ['#pl_jump_low', `#todo jump far down target\n${lines('low', 40)}`],
        ['#pl_jump_tag', `tag jump far target\n${lines('tag', 40)}`],
        ['#pl_pad_1', lines('pad1', 55)],
        ['#pl_pad_2', lines('pad2', 55)],
        ['#pl_pad_3', lines('pad3', 55)],
        ['#pl_pinned', `#_pin\n${lines('pinned', 65)}`],
        ['#pl_tag_host', '#_pin\n#pl_jump_tag'],
      ],
      v => (reloading = v),
      ['status', 'vault'],
    )
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    // Old layout (Body mode, page layout off): a real todo row tap sends `mindpage-jump`
    // and the key bar does not react (remains fixed, visible, with no lift/moving state).
    expect(
      await page.evaluate(() => [
        (window as any)._scroller_mode ?? null,
        document.documentElement.dataset.scroller ?? null,
      ]),
      `${browserName}: starts in Body mode (page layout off)`,
    ).toEqual(['body', null])
    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      ;(window as any).MindBox.set('')
    })
    await expect.poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false), { timeout: 5_000 }).toBe(true)
    await page.evaluate(() => {
      const hdr = document.querySelector<HTMLElement>('.header')
      if (hdr) document.body.scrollTo(0, hdr.offsetTop)
    })
    await settled(page)
    const bodyRowBox = await page.evaluate(id => {
      const row = document.querySelector<HTMLElement>(`.todoer-widget .list > .list-item-container[data-id="${id}"] .list-item`)
      if (!row) return null
      row.scrollIntoView({ block: 'center' })
      const r = row.getBoundingClientRect()
      // Tap the row's plain text near its right side (off any leading label or #todo <mark>)
      const x = r.right - 12
      const y = r.top + r.height / 2
      const hit = document.elementFromPoint(x, y)
      return {
        x,
        y,
        w: r.width,
        h: r.height,
        onRowText: Boolean(hit && (hit === row || row.contains(hit)) && !hit.closest('mark')),
      }
    }, bodyTodoId)
    expect(
      bodyRowBox && bodyRowBox.w > 0 && bodyRowBox.h > 0 && bodyRowBox.onRowText,
      `${browserName}: Body todo row plain text visible for tap (${JSON.stringify(bodyRowBox)})`,
    ).toBe(true)
    await page.evaluate(() => {
      const w = window as any
      w.__bodyJumpRec = { count: 0, atEvent: null as any }
      w.__bodyJumpFn = () => {
        w.__bodyJumpRec.count++
        const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
        const bcs = bar ? getComputedStyle(bar) : null
        w.__bodyJumpRec.atEvent = {
          lift: document.documentElement.dataset.keyButtonsLift ?? null,
          moving: document.documentElement.dataset.keyButtonsMoving ?? null,
          barPos: bcs?.position ?? null,
          barVisible: Boolean(bar && !bar.hidden && bcs?.display !== 'none' && bcs?.visibility !== 'hidden'),
        }
      }
      window.addEventListener('mindpage-jump', w.__bodyJumpFn)
    })
    await page.touchscreen.tap(bodyRowBox!.x, bodyRowBox!.y)
    await expect
      .poll(
        () =>
          page.evaluate(
            id => document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target')?.id === `super-container-${id}`,
            bodyTodoId,
          ),
        { message: `${browserName}: Body todo row tap selects destination`, timeout: 10_000 },
      )
      .toBe(true)
    const bodyJump = await page.evaluate(() => {
      const w = window as any
      window.removeEventListener('mindpage-jump', w.__bodyJumpFn)
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const bcs = bar ? getComputedStyle(bar) : null
      return {
        ...w.__bodyJumpRec,
        after: {
          lift: document.documentElement.dataset.keyButtonsLift ?? null,
          moving: document.documentElement.dataset.keyButtonsMoving ?? null,
          barPos: bcs?.position ?? null,
          barVisible: Boolean(bar && !bar.hidden && bcs?.display !== 'none' && bcs?.visibility !== 'hidden'),
        },
      }
    })
    expect(bodyJump, `${browserName}: Body mode todo tap emits mindpage-jump and key bar does not react`).toEqual({
      count: 1,
      atEvent: { lift: null, moving: null, barPos: 'fixed', barVisible: true },
      after: { lift: null, moving: null, barPos: 'fixed', barVisible: true },
    })
    // In Body mode (page layout off) the app's own scrollTo / _scroll_to emits ZERO mindpage-jump events
    const bodyAppScroll = await page.evaluate(() => {
      let count = 0
      const onJump = () => {
        count++
      }
      window.addEventListener('mindpage-jump', onJump)
      const sc = (window as any)._scroller() as HTMLElement
      const hdr = document.querySelector<HTMLElement>('.header')
      const baseTop = hdr?.offsetTop ?? 0
      const before = sc.scrollTop
      const target = Math.abs(before - (baseTop + 260)) < 120 ? baseTop : baseTop + 260
      ;(window as any)._scroll_to(target)
      const after = sc.scrollTop
      window.removeEventListener('mindpage-jump', onJump)
      return { count, moved: Math.abs(after - before) >= 50 }
    })
    expect(bodyAppScroll, `${browserName}: Body mode app _scroll_to moves without emitting mindpage-jump`).toEqual({
      count: 0,
      moved: true,
    })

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

    // Show the real #vault sparkle so first-frame hiding and placed return cover it too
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
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('body > .vault-sparkle')
            return Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0)
          }),
        { message: 'real #vault sparkle visible at baseline', timeout: 10_000 },
      )
      .toBe(true)

    await expect(page.locator('[data-key-buttons="bar"]'), 'key_buttons main bar mounted after Page reload').toBeVisible({
      timeout: 20_000,
    })
    const baseBarBottom = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      return bar ? bar.getBoundingClientRect().bottom : null
    })
    const baseSparkleBottom = await page.evaluate(() => {
      const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
      return sp ? sp.getBoundingClientRect().bottom : null
    })
    expect(baseBarBottom, 'baseline bar bottom').not.toBeNull()
    expect(baseSparkleBottom, 'baseline sparkle bottom').not.toBeNull()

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

    const armFirstFrameProbe = (startY: number) =>
      page.evaluate(sy => {
        const w = window as any
        if (!w.__jumpOrigRaf) w.__jumpOrigRaf = window.requestAnimationFrame.bind(window)
        w.__jumpObs?.disconnect?.()
        const probe = { startY: sy, scrollEvents: 0, firstJump: null as any, active: true }
        w.__jumpProbe = probe
        if (w.__jumpOnScroll) window.removeEventListener('scroll', w.__jumpOnScroll, true)
        w.__jumpOnScroll = () => {
          if (probe.active && !probe.firstJump) probe.scrollEvents++
        }
        window.addEventListener('scroll', w.__jumpOnScroll, { capture: true, passive: true })
        const sample = (phase: string) => {
          if (!probe.active || probe.firstJump) return
          const dy = window.scrollY - probe.startY
          if (Math.abs(dy) < 100) return
          const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
          const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
          const bcs = bar ? getComputedStyle(bar) : null
          const scs = sp ? getComputedStyle(sp) : null
          probe.firstJump = {
            phase,
            scrollY: Math.round(window.scrollY),
            dy: Math.round(dy),
            lift: document.documentElement.dataset.keyButtonsLift ?? null,
            moving: document.documentElement.dataset.keyButtonsMoving ?? null,
            barDisplay: bcs?.display ?? null,
            barVisibility: bcs?.visibility ?? null,
            barBottom: bar ? Math.round(bar.getBoundingClientRect().bottom) : null,
            sparkleDisplay: scs?.display ?? null,
            sparkleVisibility: scs?.visibility ?? null,
            scrollEventsBefore: probe.scrollEvents,
          }
          w.__jumpObs?.disconnect?.()
        }
        // Microtask right after Svelte's tick() DOM update (before Step 7 scroll event fires):
        // captures jumps applied synchronously in tick().then(scrollToTarget).
        const itemsRoot = document.querySelector('.items') ?? document.body
        const obs = new MutationObserver(() => {
          queueMicrotask(() => sample('post-tick'))
        })
        obs.observe(itemsRoot, { childList: true, subtree: true, attributes: true })
        w.__jumpObs = obs
        window.requestAnimationFrame = (cb: FrameRequestCallback) =>
          w.__jumpOrigRaf((ts: number) => {
            cb(ts)
            // Microtask right after rAF callbacks (Step 10) and before paint (Step 11):
            // captures jumps applied inside update_dom().then(scrollToTarget) or onPopState
            // before the next frame's scroll event fires.
            Promise.resolve().then(() => sample('post-raf'))
          })
      }, startY)

    const clearToHeaderPlaced = async () => {
      await page.evaluate(() => {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        ;(window as any).MindBox.set('')
      })
      await expect.poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false), { timeout: 5_000 }).toBe(true)
      await page.evaluate(() => (window as any)._update_dom?.())
      await settled(page)
      const hdrTop = await page.evaluate(() => document.querySelector<HTMLElement>('.header')?.offsetTop ?? 0)
      await setGap(68, hdrTop)
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), {
          message: 'toolbar placed at header before jump',
          timeout: 5_000,
        })
        .toBe('placed')
      return hdrTop
    }

    const assertPlacedReturned = async (label: string, expectedTargetId?: string) => {
      await expect
        .poll(
          () =>
            page.evaluate(tid => {
              const lift = document.documentElement.dataset.keyButtonsLift ?? null
              if (!tid) return { lift, targetOk: true }
              const target = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target')
              if (!target || target.id !== `super-container-${tid}`) return { lift, targetOk: false }
              const r = target.getBoundingClientRect()
              return { lift, targetOk: r.top >= -2 && r.top <= window.innerHeight - 150 }
            }, expectedTargetId ?? null),
          {
            message: `${label}: toolbar returns to placed with intended target in view`,
            timeout: 5_000,
          },
        )
        .toEqual({ lift: 'placed', targetOk: true })
      const settledInfo = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
        const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
        const br = bar?.getBoundingClientRect()
        const sr = sp?.getBoundingClientRect()
        const bHit = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null
        const sHit = sr ? document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2) : null
        return {
          barPos: bar ? getComputedStyle(bar).position : null,
          barBottom: br?.bottom ?? null,
          barHit: Boolean(bar && bHit && (bHit === bar || bar.contains(bHit))),
          spPos: sp ? getComputedStyle(sp).position : null,
          spBottom: sr?.bottom ?? null,
          spHit: Boolean(sp && sHit && (sHit === sp || sp.contains(sHit))),
        }
      })
      expect(settledInfo.barPos, `${label}: bar position:absolute`).toBe('absolute')
      expect(
        settledInfo.barBottom !== null && Math.abs(settledInfo.barBottom - baseBarBottom!) <= 2,
        `${label}: bar bottom ${settledInfo.barBottom} matches baseline ${baseBarBottom}`,
      ).toBe(true)
      expect(settledInfo.barHit, `${label}: placed bar hit by elementFromPoint`).toBe(true)
      expect(settledInfo.spPos, `${label}: sparkle position:absolute`).toBe('absolute')
      expect(
        settledInfo.spBottom !== null && Math.abs(settledInfo.spBottom - baseSparkleBottom!) <= 2,
        `${label}: sparkle bottom ${settledInfo.spBottom} matches baseline ${baseSparkleBottom}`,
      ).toBe(true)
      expect(settledInfo.spHit, `${label}: placed sparkle hit by elementFromPoint`).toBe(true)
    }

    // 1. Real todo row tap jump (#pl_jump_low is below hideIndex and below #pl_pinned)
    const hdr1 = await clearToHeaderPlaced()
    const todoRowBox = await page.evaluate(id => {
      const row = document.querySelector<HTMLElement>(`.todoer-widget .list > .list-item-container[data-id="${id}"] .list-item`)
      if (!row) return null
      const r = row.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }
    }, jumpTodoId)
    expect(todoRowBox && todoRowBox.w > 0 && todoRowBox.h > 0, 'todo row visible for real tap').toBe(true)
    expect(
      await page.evaluate(
        id => Boolean(document.querySelector(`.column:not(.hidden) #super-container-${id}`)),
        jumpTodoId,
      ),
      '#pl_jump_low starts hidden below fold',
    ).toBe(false)

    await armFirstFrameProbe(hdr1)
    // Capture toolbar & sparkle visibility at the exact entry of `item.select()` (before blur,
    // query change, reordering, or scroll) to verify Part F's pre-selection `mindpage-jump`.
    await page.evaluate(tid => {
      const w = window as any
      const sampleItem = window._item('#pl_jump_low', true)
      const proto = sampleItem ? Object.getPrototypeOf(sampleItem) : null
      w.__selJumpCount = 0
      w.__selSnap = null
      w.__selJumpFn = () => {
        w.__selJumpCount++
      }
      window.addEventListener('mindpage-jump', w.__selJumpFn)
      if (proto && typeof proto.select === 'function') {
        const orig = proto.select
        w.__selRestore = () => {
          proto.select = orig
          window.removeEventListener('mindpage-jump', w.__selJumpFn)
        }
        proto.select = function (...args: any[]) {
          if (this.id === tid && !w.__selSnap) {
            const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
            const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
            const bcs = bar ? getComputedStyle(bar) : null
            const scs = sp ? getComputedStyle(sp) : null
            w.__selSnap = {
              jumpEventsBeforeSelect: w.__selJumpCount,
              lift: document.documentElement.dataset.keyButtonsLift ?? null,
              barHidden: Boolean(bar && (bar.hidden || bcs?.display === 'none' || bcs?.visibility === 'hidden')),
              sparkleHidden: Boolean(sp && (sp.hidden || scs?.display === 'none' || scs?.visibility === 'hidden')),
            }
          }
          return orig.apply(this, args)
        }
      }
    }, jumpTodoId)
    await page.touchscreen.tap(todoRowBox!.x, todoRowBox!.y)
    let todoFirstFrame: any = null
    await expect
      .poll(
        async () => {
          todoFirstFrame = await page.evaluate(() => (window as any).__jumpProbe?.firstJump ?? null)
          return Boolean(todoFirstFrame)
        },
        { message: `${browserName}: captured first jumped frame after real todo row tap`, timeout: 10_000 },
      )
      .toBe(true)
    const selectSnap = await page.evaluate(() => {
      const w = window as any
      w.__selRestore?.()
      return w.__selSnap
    })
    expect(
      selectSnap,
      `${browserName}: placed toolbar & sparkle already hidden at item.select() entry on todo row tap`,
    ).toEqual({
      jumpEventsBeforeSelect: 1,
      lift: 'away',
      barHidden: true,
      sparkleHidden: true,
    })
    const assertFirstFrameHidden = (label: string, frame: any) => {
      const barHidden = frame.barDisplay === 'none' || frame.barVisibility === 'hidden'
      const sparkleHidden = frame.sparkleDisplay === 'none' || frame.sparkleVisibility === 'hidden'
      expect(Math.abs(frame.dy), `${label}: jumped >= 200 px`).toBeGreaterThanOrEqual(200)
      expect(
        [barHidden, sparkleHidden, frame.scrollEventsBefore, frame.lift],
        `${browserName}: placed toolbar & sparkle hidden BEFORE scroll event / first frame paint on ${label} (${JSON.stringify(frame)})`,
      ).toEqual([true, true, 0, 'away'])
    }

    assertFirstFrameHidden('real todo row jump', todoFirstFrame)
    await assertPlacedReturned('after todo row jump', jumpTodoId)

    // Verify controls on the returned bar are immediately usable via a real touch tap (`nav:top`)
    const topAfterTodo = await page.evaluate(() => {
      const b = document.querySelector<HTMLElement>('[data-key-buttons="bar"] > button[data-key="top"]')
      if (!b || b.hidden) return null
      const r = b.getBoundingClientRect()
      return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
    })
    expect(topAfterTodo, `${browserName}: returned nav:top visible after todo row jump`).not.toBeNull()
    await page.touchscreen.tap(topAfterTodo!.x, topAfterTodo!.y)
    await expect
      .poll(() => page.evaluate(ht => Math.abs(window.scrollY - ht), hdr1), {
        message: `${browserName}: real tap on returned nav:top scrolls back to header`,
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(4)

    // 2. Real tag <mark> tap jump (#pl_tag_host -> #pl_jump_tag, below hideIndex and below #pl_pinned)
    const hdr2 = await clearToHeaderPlaced()
    const tagMarkBox = await page.evaluate(() => {
      const host = window._item('#pl_tag_host', true)
      const mark = host?.elem?.querySelector<HTMLElement>('mark[title="#pl_jump_tag"]')
      if (!mark) return null
      const r = mark.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }
    })
    expect(tagMarkBox && tagMarkBox.w > 0 && tagMarkBox.h > 0, 'tag mark visible for real tap').toBe(true)
    const tagTargetId = await page.evaluate(() => window._item('#pl_jump_tag', true)?.id ?? '')
    expect(Boolean(tagTargetId), '#pl_jump_tag id resolved').toBe(true)
    expect(
      await page.evaluate(
        id => Boolean(document.querySelector(`.column:not(.hidden) #super-container-${id}`)),
        tagTargetId,
      ),
      '#pl_jump_tag starts hidden below fold',
    ).toBe(false)

    await armFirstFrameProbe(hdr2)
    await page.touchscreen.tap(tagMarkBox!.x, tagMarkBox!.y)
    let tagFirstFrame: any = null
    await expect
      .poll(
        async () => {
          tagFirstFrame = await page.evaluate(() => (window as any).__jumpProbe?.firstJump ?? null)
          return Boolean(tagFirstFrame)
        },
        { message: `${browserName}: captured first jumped frame after real tag tap`, timeout: 10_000 },
      )
      .toBe(true)
    assertFirstFrameHidden('real tag jump', tagFirstFrame)
    await assertPlacedReturned('after tag jump', tagTargetId)

    // 3. Real Back (onPopState rAF) jump: tap placed nav:top -> settle placed at header -> tap placed nav:back
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            typeof history.state?.scrollPosition === 'number'
              ? Math.abs(history.state.scrollPosition - window.scrollY)
              : 9999,
          ),
        { message: 'history scrollPosition settled before Top/Back jump', timeout: 5_000 },
      )
      .toBeLessThanOrEqual(4)
    const tapBarBtn = async (key: string) => {
      const pt = await page.evaluate(k => {
        const b = document.querySelector<HTMLElement>(`[data-key-buttons="bar"] > button[data-key="${k}"]`)
        if (!b || b.hidden) return null
        const r = b.getBoundingClientRect()
        return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
      }, key)
      expect(pt, `visible placed nav:${key}`).not.toBeNull()
      await page.touchscreen.tap(pt!.x, pt!.y)
    }
    await tapBarBtn('top')
    await expect
      .poll(() => page.evaluate(ht => Math.abs(window.scrollY - ht), hdr2), {
        message: 'nav:top returned to header',
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(4)
    await assertPlacedReturned('at header before Back jump')
    await armFirstFrameProbe(hdr2)
    await tapBarBtn('back')
    let backFirstFrame: any = null
    await expect
      .poll(
        async () => {
          backFirstFrame = await page.evaluate(() => (window as any).__jumpProbe?.firstJump ?? null)
          return Boolean(backFirstFrame)
        },
        { message: `${browserName}: captured first jumped frame after real Back (onPopState rAF) tap`, timeout: 10_000 },
      )
      .toBe(true)
    assertFirstFrameHidden('real Back (onPopState rAF) jump', backFirstFrame)
    await assertPlacedReturned('after Back jump', tagTargetId)

    // 4. Reviewer's Down counterexample from aligned prone-fixed at p=0 WITHOUT synthetic resize:
    //    manually scroll from placed to header at p=0 (retaining prone & fixedEligible, no Up to undo),
    //    verify no scroller.scrollTo wrapper exists, press Down (nav:back -> scrollToTargetWithHistory),
    //    and assert the app's mindpage-jump hid bar & sparkle BEFORE native scrollTo entry, reached
    //    #pl_jump_tag, and recovered aligned fixed cleanly.
    expect(
      await page.evaluate(() => document.documentElement.scrollTo === HTMLElement.prototype.scrollTo),
      `${browserName}: key_buttons does not wrap scroller.scrollTo`,
    ).toBe(true)
    expect(
      await page.evaluate(() => Boolean(history.state?.scrolledToTop)),
      `${browserName}: no Up entry to undo before Down counterexample`,
    ).toBe(false)

    // Clear visualViewport gap and manually scroll to header WITHOUT dispatching `resize` so `prone` stays true
    await page.evaluate(ht => {
      const v = window.visualViewport!
      delete (v as any).height
      delete (v as any).offsetTop
      document.documentElement.scrollTop = ht
      window.dispatchEvent(new Event('scroll'))
    }, hdr2)
    await expect
      .poll(
        () =>
          page.evaluate(tid => {
            const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
            const target = document.querySelector<HTMLElement>(`.column:not(.hidden) #super-container-${tid}`)
            const tr = target?.getBoundingClientRect()
            return {
              lift: document.documentElement.dataset.keyButtonsLift ?? null,
              barPos: bar ? getComputedStyle(bar).position : null,
              targetOffscreen: Boolean(tr && tr.top > window.innerHeight),
            }
          }, tagTargetId),
        { message: `${browserName}: settled aligned fixed at p=0 with #pl_jump_tag offscreen below`, timeout: 5_000 },
      )
      .toEqual({ lift: null, barPos: 'fixed', targetOffscreen: true })

    // Instrument native scroller.scrollTo entry + jump/history events (test-side only, restored in finally)
    await page.evaluate(() => {
      const w = window as any
      const root = document.documentElement
      const orig = root.scrollTo
      const rec = { jumpEvents: 0, popstateEvents: 0, hashchangeEvents: 0, entry: null as any }
      const onJump = () => {
        rec.jumpEvents++
      }
      const onPop = () => {
        rec.popstateEvents++
      }
      const onHash = () => {
        rec.hashchangeEvents++
      }
      window.addEventListener('mindpage-jump', onJump)
      window.addEventListener('popstate', onPop)
      window.addEventListener('hashchange', onHash)
      root.scrollTo = function (...args: any[]) {
        if (!rec.entry) {
          const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
          const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
          const bcs = bar ? getComputedStyle(bar) : null
          const scs = sp ? getComputedStyle(sp) : null
          const toY = typeof args[0] === 'object' && args[0] !== null ? args[0].top : args[1]
          rec.entry = {
            fromY: Math.round(root.scrollTop),
            toY: Math.round(Number(toY)),
            jumpEventsBefore: rec.jumpEvents,
            popstateBefore: rec.popstateEvents,
            hashchangeBefore: rec.hashchangeEvents,
            lift: root.dataset.keyButtonsLift ?? null,
            barHidden: !bar || bar.hidden || bcs?.display === 'none' || bcs?.visibility === 'hidden',
            sparkleHidden: !sp || sp.hidden || scs?.display === 'none' || scs?.visibility === 'hidden',
          }
        }
        return (orig as any).apply(this, args)
      }
      w.__downProbe = rec
      w.__downCleanup = () => {
        if (root.scrollTo !== orig) delete (root as any).scrollTo
        window.removeEventListener('mindpage-jump', onJump)
        window.removeEventListener('popstate', onPop)
        window.removeEventListener('hashchange', onHash)
      }
    })
    try {
      await tapBarBtn('back')
      let downEntry: any = null
      await expect
        .poll(
          async () => {
            downEntry = await page.evaluate(() => (window as any).__downProbe?.entry ?? null)
            return Boolean(downEntry)
          },
          { message: `${browserName}: captured native scrollTo entry on Down from aligned prone-fixed`, timeout: 10_000 },
        )
        .toBe(true)
      expect(Math.abs(downEntry.toY - downEntry.fromY), `${browserName}: Down jump distance >= 200 px`).toBeGreaterThanOrEqual(200)
      expect(
        [
          downEntry.jumpEventsBefore,
          downEntry.popstateBefore,
          downEntry.hashchangeBefore,
          downEntry.lift,
          downEntry.barHidden,
          downEntry.sparkleHidden,
        ],
        `${browserName}: app emitted mindpage-jump and hid prone-fixed bar & sparkle BEFORE native scrollTo entry (${JSON.stringify(downEntry)})`,
      ).toEqual([1, 0, 0, 'away', true, true])
    } finally {
      await page.evaluate(() => (window as any).__downCleanup?.())
    }

    // Verify Down destination reached and aligned fixed bar & sparkle recover cleanly
    await expect
      .poll(
        () =>
          page.evaluate(tid => {
            const lift = document.documentElement.dataset.keyButtonsLift ?? null
            const target = document.querySelector<HTMLElement>(`.column:not(.hidden) #super-container-${tid}`)
            const tr = target?.getBoundingClientRect()
            return {
              lift,
              targetOk: Boolean(tr && tr.top >= -2 && tr.top <= window.innerHeight - 150),
            }
          }, tagTargetId),
        { message: `${browserName}: Down reached #pl_jump_tag and toolbar recovered to aligned fixed`, timeout: 5_000 },
      )
      .toEqual({ lift: null, targetOk: true })
    const fixedRecovered = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
      const br = bar?.getBoundingClientRect()
      const sr = sp?.getBoundingClientRect()
      const bHit = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null
      const sHit = sr ? document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2) : null
      return {
        barPos: bar ? getComputedStyle(bar).position : null,
        barBottom: br?.bottom ?? null,
        barHit: Boolean(bar && bHit && (bHit === bar || bar.contains(bHit))),
        spPos: sp ? getComputedStyle(sp).position : null,
        spBottom: sr?.bottom ?? null,
        spHit: Boolean(sp && sHit && (sHit === sp || sp.contains(sHit))),
      }
    })
    expect(fixedRecovered.barPos, `${browserName}: recovered bar position:fixed`).toBe('fixed')
    expect(
      fixedRecovered.barBottom !== null && Math.abs(fixedRecovered.barBottom - baseBarBottom!) <= 2,
      `${browserName}: recovered bar bottom ${fixedRecovered.barBottom} matches baseline ${baseBarBottom}`,
    ).toBe(true)
    expect(fixedRecovered.barHit, `${browserName}: recovered fixed bar hit by elementFromPoint`).toBe(true)
    expect(fixedRecovered.spPos, `${browserName}: recovered sparkle position:fixed`).toBe('fixed')
    expect(
      fixedRecovered.spBottom !== null && Math.abs(fixedRecovered.spBottom - baseSparkleBottom!) <= 2,
      `${browserName}: recovered sparkle bottom ${fixedRecovered.spBottom} matches baseline ${baseSparkleBottom}`,
    ).toBe(true)
    expect(fixedRecovered.spHit, `${browserName}: recovered fixed sparkle hit by elementFromPoint`).toBe(true)

    // 5a. Compensation sends NO mindpage-jump on iOS (header padding hold + zoom synchronization)
    // Clear query first so layout passes during height/zoom compensation do not auto-scroll to #pl_jump_tag
    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      ;(window as any).MindBox.set('')
    })
    await expect.poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false), { timeout: 5_000 }).toBe(true)
    await page.evaluate(() => (window as any)._update_dom?.())
    await settled(page)
    await page.evaluate(ht => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      ;(window as any)._scroll_to(ht)
    }, hdr2)
    await expect
      .poll(() => page.evaluate(ht => Math.abs(window.scrollY - ht), hdr2), {
        message: `${browserName}: returned to header before iOS compensation check`,
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(4)
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift ?? null), {
        message: `${browserName}: fixed bar settled at header before iOS compensation check`,
        timeout: 5_000,
      })
      .toBeNull()

    await page.evaluate(() => {
      const w = window as any
      const root = document.documentElement
      const orig = root.scrollTo
      const rec = { jumpEvents: 0, scrollCalls: 0 }
      const onJump = () => {
        rec.jumpEvents++
      }
      window.addEventListener('mindpage-jump', onJump)
      root.scrollTo = function (...args: any[]) {
        rec.scrollCalls++
        return (orig as any).apply(this, args)
      }
      w.__compProbe = rec
      w.__compCleanup = () => {
        if (root.scrollTo !== orig) delete (root as any).scrollTo
        window.removeEventListener('mindpage-jump', onJump)
      }
    })
    try {
      // Direct iOS header compensation (holdHeaderOnPaddingChange) on 85vh height growth
      // (WebKit lacks CSS scroll anchoring so holdHeaderOnPaddingChange calls native scrollTo directly;
      //  Chromium CSS scroll anchoring keeps header aligned natively; neither may emit mindpage-jump)
      await page.setViewportSize({ width: 402, height: 1044 })
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const pad = document.querySelector<HTMLElement>('.column:first-child .column-padding')
              return pad ? Math.abs(pad.offsetHeight - 0.85 * 1044) : 9999
            }),
          { message: `${browserName}: iOS 85vh padding grew to ~887 px`, timeout: 10_000 },
        )
        .toBeLessThanOrEqual(4)
      if (browserName === 'webkit') {
        await expect
          .poll(() => page.evaluate(() => (window as any).__compProbe?.scrollCalls ?? 0), {
            message: `${browserName}: iOS holdHeaderOnPaddingChange called native scrollTo`,
            timeout: 5_000,
          })
          .toBeGreaterThanOrEqual(1)
      }
      expect(
        await page.evaluate(() => (window as any).__compProbe?.jumpEvents ?? -1),
        `${browserName}: iOS header compensation sent zero mindpage-jump events`,
      ).toBe(0)

      // Zoom synchronization while resting at header sends zero mindpage-jump events
      const callsBeforeZoom = await page.evaluate(() => (window as any).__compProbe?.scrollCalls ?? 0)
      await page.evaluate(() => {
        localStorage.setItem('mindpage_zoom', '90%')
        window.onstorage?.(new Event('storage') as StorageEvent)
      })
      await expect
        .poll(
          () =>
            page.evaluate(prev => ({
              zoom: document.querySelector<HTMLElement>('.items')?.style.zoom ?? '',
              calls: (window as any).__compProbe?.scrollCalls ?? 0,
              prev,
            }), callsBeforeZoom),
          { message: `${browserName}: zoom sync adjusted scrollTo while resting at header`, timeout: 10_000 },
        )
        .toEqual(expect.objectContaining({ zoom: '90%' }))
      await expect
        .poll(() => page.evaluate(() => (window as any).__compProbe?.scrollCalls ?? 0), {
          message: `${browserName}: zoom sync called scrollTo`,
          timeout: 5_000,
        })
        .toBeGreaterThan(callsBeforeZoom)
      expect(
        await page.evaluate(() => (window as any).__compProbe?.jumpEvents ?? -1),
        `${browserName}: zoom synchronization sent zero mindpage-jump events`,
      ).toBe(0)
    } finally {
      await page.evaluate(() => {
        localStorage.removeItem('mindpage_zoom')
        window.onstorage?.(new Event('storage') as StorageEvent)
        ;(window as any).__compCleanup?.()
      })
      await page.setViewportSize({ width: 402, height: 874 })
    }

    // 5b. Non-iOS updateVerticalPadding compensation sends NO mindpage-jump (reuses seeded ADMIN Page mode)
    const ANDROID_UA =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
    const nonIosCtx = await browser.newContext({
      viewport: { width: 402, height: 874 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      userAgent: ANDROID_UA,
    })
    try {
      const nonIosPage = await nonIosCtx.newPage()
      nonIosPage.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
      nonIosPage.on('pageerror', err => void (!isWebKitReloadAbort(browserName, reloading, err) && pageErrors.push(err.message)))
      await interceptMindItems(nonIosPage)
      await nonIosPage.addInitScript(
        ([tok, sec]) => {
          localStorage.setItem('mindpage_github_token', tok)
          localStorage.setItem('mindpage_secret', sec)
          localStorage.setItem('mindpage_kdf', 'off')
        },
        [FAKE_GITHUB_TOKEN, secretFor(ADMIN, 'page jump phrase')] as const,
      )
      reloading = true
      try {
        await loadUser(nonIosPage, ADMIN)
        await waitForApp(nonIosPage)
      } finally {
        reloading = false
      }
      await expect.poll(() => nonIosPage.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
      const nonIosChooser = nonIosPage.locator(`#${SCROLLER_CHOOSER_ID}`)
      const nonIosRefusal = nonIosPage.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
      await expect(async () => {
        if ((await nonIosPage.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') {
          await focusMindbox(nonIosPage)
        }
        await mindbox(nonIosPage).fill('/_scroller')
        await nonIosPage.keyboard.press('Shift+Enter')
        await expect(nonIosChooser.or(nonIosRefusal).first()).toBeVisible({ timeout: 15_000 })
        if (await nonIosRefusal.isVisible()) {
          await nonIosPage.keyboard.press('Escape')
          await expect(nonIosPage.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
          throw new Error('refused')
        }
      }).toPass({ timeout: 30_000 })
      reloading = true
      try {
        await nonIosChooser.locator('[data-scroller-choice="page"]').click()
        await waitForApp(nonIosPage)
      } finally {
        reloading = false
      }
      expect(await nonIosPage.evaluate(() => (window as any)._scroller_mode), `${browserName}/non-ios: Page mode active`).toBe('page')
      await expect
        .poll(
          () =>
            nonIosPage.evaluate(() => {
              const pad = document.querySelector<HTMLElement>('.column:first-child .column-padding')
              const h = pad ? parseFloat(pad.style.height || '0') : 0
              return Math.abs(h - 0.85 * 874)
            }),
          { message: `${browserName}/non-ios: initial updateVerticalPadding applied inline height`, timeout: 15_000 },
        )
        .toBeLessThanOrEqual(4)
      await nonIosPage.evaluate(() => {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        const w = window as any
        const root = document.documentElement
        const orig = root.scrollTo
        const rec = { jumpEvents: 0, scrollCalls: 0 }
        const onJump = () => {
          rec.jumpEvents++
        }
        window.addEventListener('mindpage-jump', onJump)
        root.scrollTo = function (...args: any[]) {
          rec.scrollCalls++
          return (orig as any).apply(this, args)
        }
        w.__padProbe = rec
        w.__padCleanup = () => {
          if (root.scrollTo !== orig) delete (root as any).scrollTo
          window.removeEventListener('mindpage-jump', onJump)
        }
      })
      try {
        await nonIosPage.setViewportSize({ width: 402, height: 1044 })
        await expect
          .poll(
            () =>
              nonIosPage.evaluate(() => {
                const pad = document.querySelector<HTMLElement>('.column:first-child .column-padding')
                const h = pad ? parseFloat(pad.style.height || '0') : 0
                return {
                  padDiff: Math.abs(h - 0.85 * 1044),
                  scrollCalls: (window as any).__padProbe?.scrollCalls ?? 0,
                }
              }),
            { message: `${browserName}/non-ios: updateVerticalPadding grew padding and called scrollTo`, timeout: 10_000 },
          )
          .toEqual(expect.objectContaining({ padDiff: expect.any(Number) }))
        await expect
          .poll(
            () =>
              nonIosPage.evaluate(() => {
                const pad = document.querySelector<HTMLElement>('.column:first-child .column-padding')
                const h = pad ? parseFloat(pad.style.height || '0') : 0
                return Math.abs(h - 0.85 * 1044) <= 4 && ((window as any).__padProbe?.scrollCalls ?? 0) >= 1
              }),
            { message: `${browserName}/non-ios: updateVerticalPadding compensation executed scrollTo`, timeout: 10_000 },
          )
          .toBe(true)
        expect(
          await nonIosPage.evaluate(() => (window as any).__padProbe?.jumpEvents ?? -1),
          `${browserName}/non-ios: updateVerticalPadding compensation sent zero mindpage-jump events`,
        ).toBe(0)
      } finally {
        await nonIosPage.evaluate(() => (window as any).__padCleanup?.())
      }
    } finally {
      await nonIosCtx.close()
    }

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

test('Page mode todo row tap jump (linked _hold_scroll): mindpage-jump hides placed toolbar before direct scrollTop write and first frame', async ({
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
    const lines = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} line ${i + 1}`).join('\n')
    const todos: [string, string][] = [
      ['#pl_hold_1', '#todo linked hold row 1'],
      ['#pl_hold_2', '#todo linked hold row 2'],
      ...Array.from({ length: 18 }, (_, i) => [`#pl_hold_${i + 3}`, `#todo linked hold row ${i + 3}`] as [string, string]),
      ['#pl_hold_pinned', `#_pin\n${lines('holdpin', 95)}`],
    ]
    await setupPhoneToolbar(
      page,
      ADMIN,
      secretFor(ADMIN, 'page todo hold jump phrase'),
      todos,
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
    await expect
      .poll(
        () =>
          page.evaluate(() => [
            window._server_confirmed === true,
            window._server_current === true,
            document.querySelectorAll('.sync-sign').length,
          ]),
        { message: `${browserName}: server-confirmed and current with no sync sign after Page reload`, timeout: 30_000 },
      )
      .toEqual([true, true, 0])

    // Show the real #vault sparkle so pre-write and first-frame hiding cover it alongside the bar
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
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('body > .vault-sparkle')
            return Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0)
          }),
        { message: 'real #vault sparkle visible at baseline', timeout: 10_000 },
      )
      .toBe(true)

    await expect(page.locator('[data-key-buttons="bar"]'), 'key_buttons main bar mounted after Page reload').toBeVisible({
      timeout: 20_000,
    })
    const baseBarBottom = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      return bar ? bar.getBoundingClientRect().bottom : null
    })
    const baseSparkleBottom = await page.evaluate(() => {
      const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
      return sp ? sp.getBoundingClientRect().bottom : null
    })
    expect(baseBarBottom, 'baseline bar bottom').not.toBeNull()
    expect(baseSparkleBottom, 'baseline sparkle bottom').not.toBeNull()

    const placeAt = async (top: number, query: string) => {
      await page.evaluate(q => {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        ;(window as any).MindBox.set(q)
      }, query)
      await expect.poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false), { timeout: 5_000 }).toBe(true)
      await page.evaluate(() => (window as any)._update_dom?.())
      await settled(page)
      await page.evaluate(
        ([g, t]) => {
          const v = window.visualViewport!
          Object.defineProperty(v, 'height', { configurable: true, get: () => window.innerHeight - g })
          Object.defineProperty(v, 'offsetTop', { configurable: true, get: () => g })
          document.documentElement.scrollTop = t
          v.dispatchEvent(new Event('resize'))
          v.dispatchEvent(new Event('scroll'))
        },
        [68, top] as const,
      )
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift), {
          message: 'toolbar placed before linked todo row tap',
          timeout: 5_000,
        })
        .toBe('placed')
    }

    const hdrTop = await page.evaluate(() => document.querySelector<HTMLElement>('.header')?.offsetTop ?? 0)
    await placeAt(hdrTop, '#pl_hold_1 ')

    // Link a real BroadcastChannel peer holding a target so tapping a todo row in this window
    // (which also holds target `#pl_hold_1`) runs `_select_item` -> `_update_dom().then(() => _hold_scroll(to_y))`,
    // jumping via direct `scroller.scrollTop = to_y` without calling `scroller.scrollTo`.
    await page.evaluate(() => {
      const t = window._item('#todoer', true) as any
      const chName = t.eval('SEND_CHANNEL')
      const uid = t.eval('_send_account()')
      const w = (window as any)._todoer_windows
      const peerId = 'e2e-linked-peer'
      const bc = new BroadcastChannel(chName)
      ;(window as any).__e2eLinkedBC = bc
      const hello = () =>
        bc.postMessage({
          type: 'hello',
          id: peerId,
          uid,
          at: Date.now(),
          used: Date.now(),
          on: true,
          to: w.me,
          since: Date.now() - 1000,
          target: 'peer-target-id',
        })
      bc.onmessage = (ev: MessageEvent) => {
        const m = ev.data
        if (!m || m.id === peerId) return
        if (m.type === 'hello' || m.type === 'who') hello()
      }
      if (!t.eval('_send_on()')) t.eval('_send_toggle(true)')
      hello()
    })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const t = window._item('#todoer', true) as any
            const p = t.eval('_send_partner()')
            const peer = p ? (window as any)._todoer_windows?.peers?.get(p) : null
            return { linked: Boolean(p), peerTarget: peer?.target ?? null }
          }),
        { message: 'linked BroadcastChannel peer established with target', timeout: 10_000 },
      )
      .toEqual({ linked: true, peerTarget: 'peer-target-id' })

    // Pick a row well down the list and scroll so its top 6 px are clipped (`_row_view_top != top`,
    // giving a >= 200 px direct `scroller.scrollTop = to_y` jump when tapped).
    const prep = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll<HTMLElement>('.todoer-widget .list-item-container'))
      const pick = rows[Math.min(rows.length - 1, 14)]
      const el = pick?.querySelector<HTMLElement>('.list-item')
      if (!pick || !el) return null
      const r = el.getBoundingClientRect()
      const absY = r.top + window.scrollY
      return { id: pick.getAttribute('data-id')!, targetScroll: Math.round(absY + 6) }
    })
    expect(prep, 'picked clipped todo row for linked jump').not.toBeNull()
    await placeAt(prep!.targetScroll, '#pl_hold_1 ')

    const rowState = await page.evaluate(id => {
      const t = window._item('#todoer', true) as any
      const scroller = (window as any)._scroller?.() ?? document.documentElement
      const top = scroller.scrollTop
      const toY = t.eval(`_row_view_top(_item(${JSON.stringify(id)}), ${top})`)
      const el = document.querySelector<HTMLElement>(`.todoer-widget .list-item-container[data-id="${id}"] .list-item`)
      const r = el?.getBoundingClientRect()
      const box = r ? { x: r.right - 20, y: Math.max(4, r.top + r.height - 6) } : null
      const hit = box ? document.elementFromPoint(box.x, box.y) : null
      return {
        top: Math.round(top),
        toY: Math.round(toY),
        mine: Boolean(t.eval('_window_target()')),
        partner: Boolean(t.eval('_send_partner()')),
        box,
        rowHit: Boolean(el && hit && el.contains(hit)),
        hitDesc: hit ? `${hit.tagName.toLowerCase()}${hit.className ? `.${String(hit.className).trim().replace(/\s+/g, '.')}` : ''}` : null,
      }
    }, prep!.id)
    expect(rowState.mine && rowState.partner && rowState.box !== null, 'linked state ready with tap target').toBe(true)
    expect(
      rowState.rowHit,
      `${browserName}: intended todo row contains hit at (${rowState.box?.x}, ${rowState.box?.y}) (got ${rowState.hitDesc})`,
    ).toBe(true)
    expect(Math.abs(rowState.toY - rowState.top), 'linked _hold_scroll jump >= 200 px').toBeGreaterThanOrEqual(200)

    // Spy on direct `scroller.scrollTop = ...` writes, `scroller.scrollTo` calls, and the post-rAF
    // microtask before the next frame's `window:scroll` event.
    await page.evaluate(sy => {
      const w = window as any
      const scroller = w._scroller?.() ?? document.documentElement
      const protoDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
      const origScrollTo = scroller.scrollTo
      const origRaf = window.requestAnimationFrame.bind(window)
      const probe = (w.__todoHoldProbe = {
        startY: sy,
        scrollEvents: 0,
        scrollToCalls: 0,
        writeRecord: null as any,
        firstJump: null as any,
        active: true,
      })
      const readVis = () => {
        const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
        const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
        const bcs = bar ? getComputedStyle(bar) : null
        const scs = sp ? getComputedStyle(sp) : null
        return {
          lift: document.documentElement.dataset.keyButtonsLift ?? null,
          moving: document.documentElement.dataset.keyButtonsMoving ?? null,
          barDisplay: bcs?.display ?? null,
          barVisibility: bcs?.visibility ?? null,
          barBottom: bar ? Math.round(bar.getBoundingClientRect().bottom) : null,
          sparkleDisplay: scs?.display ?? null,
          sparkleVisibility: scs?.visibility ?? null,
        }
      }
      window.addEventListener(
        'scroll',
        () => {
          if (probe.active && !probe.firstJump) probe.scrollEvents++
        },
        { capture: true, passive: true },
      )
      scroller.scrollTo = function (...args: any[]) {
        if (probe.active) probe.scrollToCalls++
        return origScrollTo.apply(this, args)
      }
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get() {
          return protoDesc.get!.call(this)
        },
        set(v: number) {
          const fromY = Math.round(protoDesc.get!.call(this))
          const before = readVis()
          const scrollEventsBeforeWrite = probe.scrollEvents
          protoDesc.set!.call(this, v)
          const toY = Math.round(protoDesc.get!.call(this))
          if (probe.active && !probe.writeRecord && Math.abs(toY - fromY) >= 100) {
            probe.writeRecord = {
              fromY,
              toY,
              scrollToCalls: probe.scrollToCalls,
              scrollEventsBeforeWrite,
              liftBeforeWrite: before.lift,
              barDisplayBeforeWrite: before.barDisplay,
              barVisibilityBeforeWrite: before.barVisibility,
              sparkleDisplayBeforeWrite: before.sparkleDisplay,
              sparkleVisibilityBeforeWrite: before.sparkleVisibility,
            }
          }
        },
      })
      window.requestAnimationFrame = (cb: FrameRequestCallback) =>
        origRaf((ts: number) => {
          cb(ts)
          Promise.resolve().then(() => {
            if (!probe.active || probe.firstJump) return
            const dy = Math.round(window.scrollY - probe.startY)
            if (Math.abs(dy) < 100) return
            probe.firstJump = {
              scrollY: Math.round(window.scrollY),
              dy,
              scrollEventsBefore: probe.scrollEvents,
              ...readVis(),
            }
          })
        })
    }, rowState.top)

    await page.touchscreen.tap(rowState.box!.x, rowState.box!.y)
    let captured: { writeRecord: any; firstJump: any } | null = null
    await expect
      .poll(
        async () => {
          captured = await page.evaluate(() => {
            const p = (window as any).__todoHoldProbe
            return p?.writeRecord && p?.firstJump ? { writeRecord: p.writeRecord, firstJump: p.firstJump } : null
          })
          return Boolean(captured)
        },
        { message: `${browserName}: captured direct scrollTop write and first jumped frame on linked todo row tap`, timeout: 10_000 },
      )
      .toBe(true)

    const { writeRecord, firstJump } = captured!
    const barHiddenBeforeWrite =
      writeRecord.barDisplayBeforeWrite === 'none' || writeRecord.barVisibilityBeforeWrite === 'hidden'
    const sparkleHiddenBeforeWrite =
      writeRecord.sparkleDisplayBeforeWrite === 'none' || writeRecord.sparkleVisibilityBeforeWrite === 'hidden'
    expect(writeRecord.scrollToCalls, `${browserName}: jump bypassed scroller.scrollTo`).toBe(0)
    expect(Math.abs(writeRecord.toY - writeRecord.fromY), `${browserName}: direct scrollTop jump >= 200 px`).toBeGreaterThanOrEqual(200)
    expect(
      [barHiddenBeforeWrite, sparkleHiddenBeforeWrite, writeRecord.scrollEventsBeforeWrite, writeRecord.liftBeforeWrite],
      `${browserName}: placed toolbar & sparkle hidden BEFORE direct scroller.scrollTop write (${JSON.stringify(writeRecord)})`,
    ).toEqual([true, true, 0, 'away'])

    const barHiddenFirst = firstJump.barDisplay === 'none' || firstJump.barVisibility === 'hidden'
    const sparkleHiddenFirst = firstJump.sparkleDisplay === 'none' || firstJump.sparkleVisibility === 'hidden'
    expect(Math.abs(firstJump.dy), `${browserName}: first frame jumped >= 200 px`).toBeGreaterThanOrEqual(200)
    expect(
      [barHiddenFirst, sparkleHiddenFirst, firstJump.scrollEventsBefore, firstJump.lift],
      `${browserName}: placed toolbar & sparkle hidden BEFORE first frame / scroll event on linked todo row tap (${JSON.stringify(firstJump)})`,
    ).toEqual([true, true, 0, 'away'])

    // Verify clean return to placed at baseline bottom after the jump settles
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.keyButtonsLift ?? null), {
        message: `${browserName}: toolbar returns to placed after linked todo row jump`,
        timeout: 5_000,
      })
      .toBe('placed')
    const settledInfo = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const sp = document.querySelector<HTMLElement>('body > .vault-sparkle')
      const br = bar?.getBoundingClientRect()
      const sr = sp?.getBoundingClientRect()
      const bHit = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null
      const sHit = sr ? document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2) : null
      return {
        barPos: bar ? getComputedStyle(bar).position : null,
        barBottom: br?.bottom ?? null,
        barHit: Boolean(bar && bHit && (bHit === bar || bar.contains(bHit))),
        spPos: sp ? getComputedStyle(sp).position : null,
        spBottom: sr?.bottom ?? null,
        spHit: Boolean(sp && sHit && (sHit === sp || sp.contains(sHit))),
      }
    })
    expect(settledInfo.barPos, `${browserName}: bar position:absolute`).toBe('absolute')
    expect(
      settledInfo.barBottom !== null && Math.abs(settledInfo.barBottom - baseBarBottom!) <= 2,
      `${browserName}: bar bottom ${settledInfo.barBottom} matches baseline ${baseBarBottom}`,
    ).toBe(true)
    expect(settledInfo.barHit, `${browserName}: placed bar hit by elementFromPoint`).toBe(true)
    expect(settledInfo.spPos, `${browserName}: sparkle position:absolute`).toBe('absolute')
    expect(
      settledInfo.spBottom !== null && Math.abs(settledInfo.spBottom - baseSparkleBottom!) <= 2,
      `${browserName}: sparkle bottom ${settledInfo.spBottom} matches baseline ${baseSparkleBottom}`,
    ).toBe(true)
    expect(settledInfo.spHit, `${browserName}: placed sparkle hit by elementFromPoint`).toBe(true)

    await page.evaluate(() => (window as any).__e2eLinkedBC?.close?.())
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

test('plain width-change turn rule (always on): Body and Page modes, MindBox and item editor, preserved draft/selection/editing, unchanged model text with no outstanding save, and tap back with working input', async ({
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
    viewport: { width: 402, height: 874 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: PHONE_UA,
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  const turnWarns: string[] = []
  let reloading = false
  page.on('dialog', d => {
    if (d.type() == 'beforeunload') {
      void d.accept()
      return
    }
    void d.dismiss()
  })
  page.on('pageerror', err => void (!isWebKitReloadAbort(browserName, reloading, err) && pageErrors.push(err.message)))
  page.on('console', msg => {
    if (msg.type() === 'warning' && msg.text().startsWith('kb-turn ')) turnWarns.push(msg.text())
  })

  const waitFrames = () =>
    page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(r))
    })

  const installBlurCounter = (elId: string) =>
    page.evaluate(id => {
      const el = document.getElementById(id)
      if (!el) throw new Error(`missing element #${id}`)
      const prev = (window as any).__ptBlurClean as (() => void) | undefined
      prev?.()
      let count = 0
      const onBlur = () => {
        count++
      }
      el.addEventListener('blur', onBlur)
      ;(window as any).__ptBlurCount = () => count
      ;(window as any).__ptBlurClean = () => el.removeEventListener('blur', onBlur)
    }, elId)

  const readBlurCount = () => page.evaluate(() => ((window as any).__ptBlurCount?.() as number | undefined) ?? -1)

  const expectBlurred = async (
    loc: ReturnType<Page['locator']>,
    message: string,
    itemTaId: string | null = null,
  ) => {
    try {
      await expect(loc, message).not.toBeFocused({ timeout: 5_000 })
    } catch (err) {
      const diag = await page
        .evaluate(itemId => {
          const el = document.activeElement
          let active = 'none'
          if (el instanceof Element) {
            if (el.id === 'textarea-mindbox') {
              active = 'mindbox'
            } else if (itemId && el.id === itemId) {
              active = 'item'
            } else if (el.id.startsWith('textarea-')) {
              active = 'other-item'
            } else {
              active = el.tagName.toLowerCase()
            }
          }
          return {
            blurCount: ((window as any).__ptBlurCount?.() as number | undefined) ?? -1,
            active,
            width: window.innerWidth,
            shown: (window as any)._key_buttons?.shown ?? null,
          }
        }, itemTaId)
        .catch(() => null)
      const note = diag
        ? `blurCount=${diag.blurCount} active=${diag.active} width=${diag.width} shown=${diag.shown}`
        : 'diag=unavailable'
      if (err instanceof Error) {
        err.message = `${err.message}\n${note}`
        const mr = (err as Error & { matcherResult?: { message?: string } }).matcherResult
        if (mr && typeof mr.message === 'string') {
          mr.message = err.message
        }
      }
      throw err
    }
  }

  const readRows = () =>
    page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const keys = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')
      return {
        barHidden: bar?.hidden ?? true,
        keysHidden: keys?.hidden ?? true,
        shown: (window as any)._key_buttons?.shown ?? null,
      }
    })

  const readSelection = (elId: string) =>
    page.evaluate(id => {
      const el = document.getElementById(id) as HTMLTextAreaElement | null
      return el ? [el.selectionStart, el.selectionEnd] : null
    }, elId)

  const tapField = async (elId: string) => {
    const loc = page.locator(`#${elId}`)
    const b = await loc.boundingBox()
    expect(b, `boundingBox for #${elId}`).not.toBeNull()
    await page.touchscreen.tap(b!.x + b!.width / 2, b!.y + b!.height / 2)
    await expect(loc, `#${elId} focused after tap`).toBeFocused({ timeout: 5_000 })
  }

  const exerciseLayout = async (mode: 'body' | 'page') => {
    const tag = `${browserName}/${mode}`
    expect(
      await page.evaluate(() => [
        (window as any)._scroller_mode ?? null,
        document.documentElement.dataset.scroller ?? null,
      ]),
      `${tag}: expected scroller mode`,
    ).toEqual([mode, mode === 'page' ? 'page' : null])

    // Switch and trial warning line are removed; rule is active immediately with no command
    expect(
      await page.evaluate(() => [
        typeof (window as any)._key_buttons?.turn_on,
        typeof (window as any)._key_buttons?.set_turn,
      ]),
      `${tag}: controller switch methods removed`,
    ).toEqual(['undefined', 'undefined'])

    await page.setViewportSize({ width: 402, height: 874 })
    await setSimulatedKeyboard(page, 'down', 0)
    await waitFrames()

    const barLoc = page.locator('[data-key-buttons="bar"]')
    const keysLoc = page.locator('[data-key-buttons="keyboard"]')
    const resetLoc = page.locator('[data-key-buttons="reset"]')
    const box = mindbox(page)

    // 0. Clear-and-top reset button: first-frame SVG swap on typing, settled clear, and scroll away/back
    //    without tapping; two trusted taps with keyboard down toggle MindBox focus with text, scroll, and history unchanged
    await expect(resetLoc, `${tag}/top-focus: reset button visible`).toBeVisible({ timeout: 5_000 })
    const readResetFrame = (act: 'none' | 'type' | 'clear' | 'away' | 'back') =>
      page.evaluate(
        a =>
          new Promise<{ attr: boolean; svgs: string[]; y: number; top: number }>(resolve => {
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            const sc = (window as any)._scroller?.() ?? document.body
            if (a === 'type') {
              ta.value = 'x'
              ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }))
            } else if (a === 'clear') (window as any)._mindbox_clear?.()
            else if (a === 'away') sc.scrollTop = window._page_top!() + 240
            else if (a === 'back') sc.scrollTop = window._page_top!()
            requestAnimationFrame(() =>
              resolve({
                attr: document.documentElement.hasAttribute('data-mindbox-clear-top'),
                svgs: [...document.querySelectorAll<SVGElement>('[data-key-buttons="reset"] > svg')].map(s => getComputedStyle(s).display),
                y: sc.scrollTop,
                top: window._page_top!(),
              }),
            )
          }),
        act,
      )
    await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      ;(window as any)._mindbox_clear?.()
      window._scroll_to(window._page_top!())
    })
    await expect
      .poll(() => page.evaluate(() => !(window as any)._editor_change_pending && !(window as any)._history_update_pending), {
        timeout: 5_000,
      })
      .toBe(true)
    const initReset = await readResetFrame('none')
    expect([initReset.attr, initReset.svgs], `${tag}/top-focus: clear at top shows focus SVG`).toEqual([true, ['none', 'block']])
    await focusMindbox(page)
    const typedReset = await readResetFrame('type')
    expect([typedReset.attr, typedReset.svgs], `${tag}/top-focus: typing shows reset SVG by first frame`).toEqual([false, ['block', 'none']])
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await expect(box, `${tag}/top-focus: blurred before settled clear`).not.toBeFocused({ timeout: 5_000 })
    const clearedReset = await readResetFrame('clear')
    expect([clearedReset.attr, clearedReset.svgs], `${tag}/top-focus: settled clear shows focus SVG by first frame`).toEqual([true, ['none', 'block']])
    const awayReset = await readResetFrame('away')
    expect(awayReset.y - awayReset.top, `${tag}/top-focus: scrolled away premise`).toBeGreaterThanOrEqual(100)
    expect([awayReset.attr, awayReset.svgs], `${tag}/top-focus: scroll away shows reset SVG by first frame`).toEqual([false, ['block', 'none']])
    const backReset = await readResetFrame('back')
    expect(Math.abs(backReset.y - backReset.top), `${tag}/top-focus: scrolled back premise`).toBeLessThanOrEqual(2)
    expect([backReset.attr, backReset.svgs], `${tag}/top-focus: scroll back shows focus SVG by first frame`).toEqual([true, ['none', 'block']])
    await expect
      .poll(() => page.evaluate(() => !(window as any)._history_update_pending && document.documentElement.dataset.keyButtonsLift !== 'away'), { timeout: 5_000 })
      .toBe(true)
    const tapSnap = () =>
      page.evaluate(() => {
        const w = window as any
        return {
          active: document.activeElement?.id ?? '',
          text: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
          y: (w._scroller?.() ?? document.body).scrollTop as number,
          idx: (w._history_index ?? -1) as number,
          len: (w._history?.length ?? -1) as number,
        }
      })
    const tapReset = async () => {
      const b = (await resetLoc.boundingBox())!
      await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2)
    }
    const beforeTaps = await tapSnap()
    expect([beforeTaps.active, beforeTaps.text], `${tag}/top-focus: unfocused empty before taps`).toEqual(['', ''])
    await tapReset()
    await expect(box, `${tag}/top-focus: first tap focuses MindBox`).toBeFocused({ timeout: 5_000 })
    const tap1 = await tapSnap()
    expect(
      [tap1.text, Math.abs(tap1.y - beforeTaps.y) <= 1, tap1.idx, tap1.len],
      `${tag}/top-focus: first tap keeps text, scroll, history`,
    ).toEqual(['', true, beforeTaps.idx, beforeTaps.len])
    await tapReset()
    await expect(box, `${tag}/top-focus: second tap blurs MindBox`).not.toBeFocused({ timeout: 5_000 })
    const tap2 = await tapSnap()
    expect(
      [tap2.text, Math.abs(tap2.y - beforeTaps.y) <= 1, tap2.idx, tap2.len],
      `${tag}/top-focus: second tap keeps text, scroll, history`,
    ).toEqual(['', true, beforeTaps.idx, beforeTaps.len])

    // 1. MindBox: within-2 px tolerance control, then forward (402 -> 669) and reverse (669 -> 402) turns,
    //    one blur each, right row afterwards, draft & selection kept, no submission, tap back + working input
    await page.evaluate(() => {
      ;(window as any)._mindbox_clear?.()
      ;((window as any)._scroller?.() ?? document.body).scrollTo(0, 0)
    })
    await focusMindbox(page)
    const boxDraft = 'turn draft alpha'
    await box.fill(boxDraft)
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.focus()
      ta.setSelectionRange(5, 10)
    })
    await expect(box, `${tag}/mindbox: focused before resize`).toBeFocused()
    await expect(box, `${tag}/mindbox: draft present before resize`).toHaveValue(boxDraft)
    expect(await readSelection('textarea-mindbox'), `${tag}/mindbox: selection set before resize`).toEqual([5, 10])
    await setSimulatedKeyboard(page, 'up', 0)
    await expect(keysLoc, `${tag}/mindbox: keyboard row visible before resize`).toBeVisible({ timeout: 5_000 })
    await expect(barLoc, `${tag}/mindbox: main bar hidden before resize`).toBeHidden({ timeout: 5_000 })

    // Within-2 px tolerance control (402 -> 404 -> 402): 0 blurs, stays focused (also confirms no independent blur)
    const itemsBeforeBox = await page.evaluate(() => ((window as any).__items as any[]).length)
    turnWarns.length = 0
    await installBlurCounter('textarea-mindbox')
    const pinchSteps = await page.evaluate(() => {
      const view = window.visualViewport!
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const keys = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      const kb = (window as any)._key_buttons
      const props = ['width', 'height', 'scale'] as const
      const saved = props.map(k => [k, Object.getOwnPropertyDescriptor(view, k)] as const)
      const cur = { scale: 1, width: 402, height: 538 }
      for (const k of props) Object.defineProperty(view, k, { configurable: true, get: () => cur[k] })
      const steps: [number, number, number][] = [
        [1.03, 353, 472],
        [402 / 312, 312, 418],
        [1.29, 293, 392],
        [1.29, 293, 637],
        [1.29, 293, 392],
      ]
      try {
        return steps.map(([scale, width, height]) => {
          Object.assign(cur, { scale, width, height })
          view.dispatchEvent(new Event('resize'))
          return [kb?.shown ?? null, bar?.hidden ?? true, keys?.hidden ?? true, document.activeElement === ta, ta.selectionStart, ta.selectionEnd, (window as any).__ptBlurCount?.() ?? -1]
        })
      } finally {
        for (const [k, d] of saved) {
          if (d) Object.defineProperty(view, k, d)
          else delete (view as any)[k]
        }
        view.dispatchEvent(new Event('resize'))
      }
    })
    const kbPinch = ['keyboard', true, false, true, 5, 10, 0]
    const mainPinch = ['main', false, true, true, 5, 10, 0]
    expect(pinchSteps, `${tag}/mindbox/pinch: stays keyboard across pinch drift and handles zoomed close/reopen`).toEqual([kbPinch, kbPinch, kbPinch, mainPinch, kbPinch])
    await page.setViewportSize({ width: 404, height: 874 })
    await waitFrames()
    expect(await readBlurCount(), `${tag}/mindbox/tol: 0 blurs on +2 px`).toBe(0)
    await expect(box, `${tag}/mindbox/tol: stays focused on +2 px`).toBeFocused()
    expect(await readRows(), `${tag}/mindbox/tol: keyboard row stays active`).toEqual({ barHidden: true, keysHidden: false, shown: 'keyboard' })
    await page.setViewportSize({ width: 402, height: 874 })
    await waitFrames()
    expect(await readBlurCount(), `${tag}/mindbox/tol: 0 blurs returning to 402`).toBe(0)
    expect(await readSelection('textarea-mindbox'), `${tag}/mindbox/tol: selection intact`).toEqual([5, 10])

    // Forward turn (402 -> 669)
    await page.setViewportSize({ width: 669, height: 874 })
    await expectBlurred(box, `${tag}/mindbox/fwd: blurred on 402->669 width change`)
    await waitFrames()

    expect(await readBlurCount(), `${tag}/mindbox/fwd: exactly 1 blur`).toBe(1)
    expect(turnWarns, `${tag}/mindbox/fwd: zero kb-turn warnings`).toEqual([])
    await expect(keysLoc, `${tag}/mindbox/fwd: keyboard row hidden after blur`).toBeHidden({ timeout: 5_000 })
    await expect(barLoc, `${tag}/mindbox/fwd: main bar visible after blur`).toBeVisible({ timeout: 5_000 })
    expect(await readRows(), `${tag}/mindbox/fwd: main row shown`).toEqual({ barHidden: false, keysHidden: true, shown: 'main' })
    expect(await box.inputValue(), `${tag}/mindbox/fwd: draft preserved`).toBe(boxDraft)
    expect(await readSelection('textarea-mindbox'), `${tag}/mindbox/fwd: selection preserved`).toEqual([5, 10])
    expect(
      await page.evaluate(() => ((window as any).__items as any[]).length),
      `${tag}/mindbox/fwd: no submission / item count unchanged`,
    ).toBe(itemsBeforeBox)

    // Tap back into MindBox at 669 + working input + reverse turn (669 -> 402)
    await setSimulatedKeyboard(page, 'down', 0)
    await tapField('textarea-mindbox')
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
    await setSimulatedKeyboard(page, 'up', 0)
    await expect(keysLoc, `${tag}/mindbox/refocus: keyboard row returns on tap back`).toBeVisible({ timeout: 5_000 })
    await page.keyboard.type(' +more')
    await expect(box, `${tag}/mindbox/refocus: typing works after tap back`).toHaveValue(`${boxDraft} +more`)
    await expect(box, `${tag}/mindbox/refocus: stays focused while typing`).toBeFocused()
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.setSelectionRange(5, 10)
    })

    turnWarns.length = 0
    await installBlurCounter('textarea-mindbox')
    await page.setViewportSize({ width: 402, height: 874 })
    await expectBlurred(box, `${tag}/mindbox/rev: blurred on 669->402`)
    await waitFrames()
    expect(await readBlurCount(), `${tag}/mindbox/rev: exactly 1 blur`).toBe(1)
    expect(turnWarns, `${tag}/mindbox/rev: zero kb-turn warnings`).toEqual([])
    expect(await readRows(), `${tag}/mindbox/rev: main row shown`).toEqual({ barHidden: false, keysHidden: true, shown: 'main' })
    expect(await box.inputValue(), `${tag}/mindbox/rev: updated draft preserved`).toBe(`${boxDraft} +more`)
    expect(await readSelection('textarea-mindbox'), `${tag}/mindbox/rev: selection preserved`).toEqual([5, 10])
    expect(
      await page.evaluate(() => ((window as any).__items as any[]).length),
      `${tag}/mindbox/rev: no submission / item count unchanged`,
    ).toBe(itemsBeforeBox)

    await setSimulatedKeyboard(page, 'down', 0)
    await page.evaluate(() => (window as any)._mindbox_clear?.())
    await waitFrames()

    // 2. Item editor (#pt_edit): forward (402 -> 669) and reverse (669 -> 402) turns,
    //    one blur each, right row afterwards, draft/selection/editing kept, extended snapshot confirms unchanged model text and no outstanding save at observation,
    //    tap back + working input
    const editId = await page.evaluate(() => window._item('#pt_edit', true)?.id ?? '')
    expect(Boolean(editId), `${tag}/item: #pt_edit exists`).toBe(true)
    const editOrig = await page.evaluate(() => window._item('#pt_edit', true)?.text ?? '')
    const editTaId = `textarea-${editId}`
    const editLoc = page.locator(`#${editTaId}`)

    await page.evaluate(() => {
      ;(window as any).MindBox.set('#pt_edit')
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    })
    await expect
      .poll(() => page.evaluate(() => (document.querySelector('.container.target mark.label') as HTMLElement | null)?.title ?? null), {
        message: `${tag}/item: #pt_edit targeted`,
        timeout: 5_000,
      })
      .toBe('#pt_edit')
    await page.keyboard.press('Enter')
    await expect(editLoc, `${tag}/item: item editor opened and focused`).toBeFocused({ timeout: 5_000 })

    const itemDraft = '#pt_edit unsaved draft'
    await editLoc.fill(itemDraft)
    await page.evaluate(id => {
      const ta = document.getElementById(id) as HTMLTextAreaElement
      ta.focus()
      ta.setSelectionRange(9, 16)
    }, editTaId)
    await setSimulatedKeyboard(page, 'up', 0)
    await page.evaluate(async () => {
      await (window as any)._update_dom()
      await (window as any)._update_dom()
    })
    await expect(editLoc, `${tag}/item/fwd: focused before resize`).toBeFocused({ timeout: 5_000 })
    expect(await readSelection(editTaId), `${tag}/item/fwd: selection before resize`).toEqual([9, 16])
    await expect(keysLoc, `${tag}/item/fwd: keyboard row visible before resize`).toBeVisible({ timeout: 5_000 })
    await expect(barLoc, `${tag}/item/fwd: main bar hidden before resize`).toBeHidden({ timeout: 5_000 })
    expect(await page.evaluate(() => window.innerWidth), `${tag}/item/fwd: width 402 before resize`).toBe(402)

    const readItemState = () =>
      page.evaluate(
        id => {
          const it = ((window as any).__items as any[]).find(x => x.id === id)
          const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement | null
          return {
            editing: Boolean(it?.editing),
            editorText: typeof it?.editorText == 'string' ? it.editorText.replace(/\u200B/g, '') : null,
            text: it?.text ?? null,
            savedText: it?.savedText ?? null,
            saving: Boolean(it?.saving),
            saveTask: Boolean(it?.saveTask),
            unacked: (it?.unackedWrites?.length ?? 0) as number,
            focused: document.activeElement === ta,
            val: ta?.value ?? null,
            sel: ta ? [ta.selectionStart, ta.selectionEnd] : null,
          }
        },
        editId,
      )

    const itemsBeforeItem = await page.evaluate(() => ((window as any).__items as any[]).length)

    // Item forward turn (402 -> 669)
    turnWarns.length = 0
    await installBlurCounter(editTaId)
    await page.setViewportSize({ width: 669, height: 874 })
    await expectBlurred(editLoc, `${tag}/item/fwd: blurred on 402->669`, editTaId)
    await waitFrames()

    expect(await readBlurCount(), `${tag}/item/fwd: exactly 1 blur`).toBe(1)
    expect(turnWarns, `${tag}/item/fwd: zero kb-turn warnings`).toEqual([])
    await expect(keysLoc, `${tag}/item/fwd: keyboard row hidden after blur`).toBeHidden({ timeout: 5_000 })
    await expect(barLoc, `${tag}/item/fwd: main bar visible after blur`).toBeVisible({ timeout: 5_000 })
    expect(await readRows(), `${tag}/item/fwd: main row shown`).toEqual({ barHidden: false, keysHidden: true, shown: 'main' })
    expect(await readItemState(), `${tag}/item/fwd: draft, selection, editing preserved, model text unchanged, and no outstanding save at observation`).toEqual({
      editing: true,
      editorText: itemDraft,
      text: editOrig,
      savedText: editOrig,
      saving: false,
      saveTask: false,
      unacked: 0,
      focused: false,
      val: itemDraft,
      sel: [9, 16],
    })
    expect(
      await page.evaluate(() => ((window as any).__items as any[]).length),
      `${tag}/item/fwd: item count unchanged`,
    ).toBe(itemsBeforeItem)

    // Tap back into item editor at 669 + working input + reverse turn (669 -> 402)
    await setSimulatedKeyboard(page, 'down', 0)
    await tapField(editTaId)
    await page.evaluate(id => {
      const ta = document.getElementById(id) as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }, editTaId)
    await setSimulatedKeyboard(page, 'up', 0)
    await expect(keysLoc, `${tag}/item/refocus: keyboard row visible after tap back`).toBeVisible({ timeout: 5_000 })
    await page.keyboard.type(' ok')
    await expect(editLoc, `${tag}/item/refocus: typing works after tap back`).toHaveValue(`${itemDraft} ok`)
    await page.evaluate(id => {
      const ta = document.getElementById(id) as HTMLTextAreaElement
      ta.setSelectionRange(9, 16)
    }, editTaId)

    turnWarns.length = 0
    await installBlurCounter(editTaId)
    await page.setViewportSize({ width: 402, height: 874 })
    await expectBlurred(editLoc, `${tag}/item/rev: blurred on 669->402`, editTaId)
    await waitFrames()

    expect(await readBlurCount(), `${tag}/item/rev: exactly 1 blur`).toBe(1)
    expect(turnWarns, `${tag}/item/rev: zero kb-turn warnings`).toEqual([])
    await expect(keysLoc, `${tag}/item/rev: keyboard row hidden after blur`).toBeHidden({ timeout: 5_000 })
    await expect(barLoc, `${tag}/item/rev: main bar visible after blur`).toBeVisible({ timeout: 5_000 })
    expect(await readRows(), `${tag}/item/rev: main row shown`).toEqual({ barHidden: false, keysHidden: true, shown: 'main' })
    expect(await readItemState(), `${tag}/item/rev: updated draft, selection, editing preserved, model text unchanged, and no outstanding save at observation`).toEqual({
      editing: true,
      editorText: `${itemDraft} ok`,
      text: editOrig,
      savedText: editOrig,
      saving: false,
      saveTask: false,
      unacked: 0,
      focused: false,
      val: `${itemDraft} ok`,
      sel: [9, 16],
    })
    expect(
      await page.evaluate(() => ((window as any).__items as any[]).length),
      `${tag}/item/rev: item count unchanged`,
    ).toBe(itemsBeforeItem)

    // Tap back into item editor at 402 + working input + clean exit without saving
    await setSimulatedKeyboard(page, 'down', 0)
    await tapField(editTaId)
    await page.evaluate(id => {
      const ta = document.getElementById(id) as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }, editTaId)
    await page.keyboard.type('!')
    await expect(editLoc, `${tag}/item/rev-refocus: typing works after tap back`).toHaveValue(`${itemDraft} ok!`)
    await editLoc.fill(editOrig)
    await page.keyboard.press('Escape')
    await expect(editLoc, `${tag}/item/cleanup: editor closed`).toBeHidden({ timeout: 5_000 })
  }

  try {
    const filler = Array.from({ length: 60 }, (_, i) => `plain turn filler line ${i + 1}`).join('\n')
    await setupPhoneToolbar(
      page,
      ADMIN,
      secretFor(ADMIN, 'plain turn phrase'),
      [
        ['#pt_todo_1', '#todo first plain turn todo'],
        ['#pt_todo_2', '#todo second plain turn todo'],
        ['#pt_edit', '#pt_edit original line'],
        ['#pt_tall', filler],
      ],
      v => (reloading = v),
    )
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    // Exercise default Body layout first (active immediately after initial load, no command)
    await exerciseLayout('body')

    // Switch to Page layout via /_scroller (reloads the page) and exercise the same full lifecycle with no command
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
    await expect
      .poll(() => page.evaluate(() => (window as any)._key_buttons?.disposed === false), {
        message: `${browserName}/page: #key_buttons live`,
        timeout: 15_000,
      })
      .toBe(true)

    await exerciseLayout('page')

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

async function activateRealSparkle(page: Page) {
  await page.evaluate(() => {
    const now = Date.now()
    const host = 'e2e-shell-host'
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
      watcher: { host, name: 'claude-fable-5-2-max', agent: 'claude-fable-5-2-max', took: '2026-12-24T10:00:00.000Z', updated: now, pid: 1 },
    }
    ;(window as any)._vault_sparkle?.show?.()
  })
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('body > .vault-sparkle')
          if (!el || el.hidden) return false
          const r = el.getBoundingClientRect()
          return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0
        }),
      { message: 'real #vault sparkle visible', timeout: 10_000 },
    )
    .toBe(true)
}

test('marked native shell matches real /t/ Home Screen icon geometry at 669x951 across zero and 59/21/34 insets in Body and Page', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'CDP Emulation.setSafeAreaInsetsOverride runs in Chromium')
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
  await context.grantPermissions(['local-network-access'])
  // Simulate Home Screen standalone ONLY on real /t/, never on marked /
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'standalone', {
      configurable: true,
      get: () => (location.pathname === '/t/' ? true : undefined),
    })
  })
  let markRoot = false
  await context.route('**/*', async route => {
    const req = route.request()
    if (markRoot && req.resourceType() === 'document' && new URL(req.url()).pathname === '/') {
      const res = await route.fetch()
      await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
      return
    }
    await route.fallback()
  })

  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  const pageErrors: string[] = []
  let reloading = false
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('pageerror', err => void (!isWebKitReloadAbort(browserName, reloading, err) && pageErrors.push(err.message)))

  const baseViewport = 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0'
  const coverViewport = `${baseViewport},viewport-fit=cover`
  const INSETS_ZERO = { top: 59, left: 0, right: 0, bottom: 0 }
  const INSETS_FULL = { top: 59, left: 59, right: 21, bottom: 34 }

  const setAndConfirmInsets = async (insets: { top: number; left: number; right: number; bottom: number }, label: string) => {
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const p = document.createElement('div')
            p.style.cssText =
              'position:fixed;visibility:hidden;pointer-events:none;' +
              'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)'
            document.body.appendChild(p)
            const cs = getComputedStyle(p)
            const out = {
              top: Math.round(parseFloat(cs.paddingTop)),
              right: Math.round(parseFloat(cs.paddingRight)),
              bottom: Math.round(parseFloat(cs.paddingBottom)),
              left: Math.round(parseFloat(cs.paddingLeft)),
            }
            p.remove()
            return out
          }),
        { message: `${label}: CSS env() insets live`, timeout: 10_000 },
      )
      .toEqual(insets)
  }

  const readBoxes = () =>
    page.evaluate(() => {
      const rnd = (n: number) => Math.round(n) || 0
      const box = (el: HTMLElement | null) => {
        if (!el || el.hidden) return null
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden') return null
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return { left: rnd(r.left), top: rnd(r.top), right: rnd(r.right), bottom: rnd(r.bottom), width: rnd(r.width), height: rnd(r.height) }
      }
      const hitSelf = (el: HTMLElement) => {
        const r = el.getBoundingClientRect()
        const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return h === el || el.contains(h)
      }
      const items = document.querySelector<HTMLElement>('.items')!
      const itemsCs = getComputedStyle(items)
      const col = document.querySelector<HTMLElement>('.column:not(.hidden)')!
      const item = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden)')!
      const hdrBox = document.querySelector<HTMLElement>('.header-container')!
      const hdrPad = document.querySelector<HTMLElement>('.column:first-child .column-padding')!
      const hdrEd = document.querySelector<HTMLElement>('.header .editor')!
      const hdrUser = document.querySelector<HTMLElement>('.header .user')!
      const bar = document.querySelector<HTMLElement>('[data-key-buttons="bar"]')
      const pane = document.querySelector<HTMLElement>('.key-buttons-bg-pane')
      const floor = document.querySelector<HTMLElement>('.key-buttons-bg-floor')
      const sparkle = document.querySelector<HTMLElement>('body > .vault-sparkle')
      const buttons: Array<{ name: string; left: number; top: number; right: number; bottom: number; width: number; height: number; hitSelf: boolean }> = []
      for (const [sel, label] of [
        ['[data-key-buttons="reload"]', () => 'reload'],
        ['[data-key-buttons="reset"]', () => 'reset'],
        ['[data-key-buttons="bar"] > button', (el: HTMLElement) => `nav:${el.dataset.key ?? ''}`],
        ['.key-buttons-guests > button', (el: HTMLElement) => `guest:${el.dataset.guest ?? ''}`],
      ] as const) {
        for (const el of document.querySelectorAll<HTMLElement>(sel)) {
          const b = box(el)
          if (b) buttons.push({ name: label(el), ...b, hitSelf: hitSelf(el) })
        }
      }
      buttons.sort((a, b) => a.name.localeCompare(b.name))
      return {
        column: box(col),
        colMinHeight: getComputedStyle(col).minHeight,
        itemsPad: {
          left: rnd(parseFloat(itemsCs.paddingLeft)),
          right: rnd(parseFloat(itemsCs.paddingRight)),
          bottom: rnd(parseFloat(itemsCs.paddingBottom)),
        },
        item: box(item),
        header: {
          box: box(hdrBox),
          pad: { left: rnd(hdrPad.getBoundingClientRect().left), right: rnd(hdrPad.getBoundingClientRect().right) },
          editor: box(hdrEd),
          user: box(hdrUser),
        },
        bar: box(bar),
        glass: { pane: box(pane), floor: box(floor) },
        buttons,
        sparkle: sparkle ? { ...box(sparkle)!, hitSelf: hitSelf(sparkle) } : null,
      }
    })

  const measureWithMenu = async (label: string, exerciseStop: boolean) => {
    const base = await readBoxes()
    expect(base.column, `${label}: live nonempty column`).not.toBeNull()
    expect(base.item, `${label}: live nonempty item`).not.toBeNull()
    expect(base.header.box, `${label}: live nonempty header`).not.toBeNull()
    expect(base.bar, `${label}: live nonempty bar`).not.toBeNull()
    expect(base.glass.pane, `${label}: live nonempty pane glass`).not.toBeNull()
    expect(base.glass.floor, `${label}: live nonempty floor glass`).not.toBeNull()
    expect(base.sparkle, `${label}: live nonempty sparkle`).not.toBeNull()
    expect(base.buttons.map(b => b.name), `${label}: exact 17 visible touch controls (8 guests)`).toEqual(WIDE_CONTROLS)
    expect(base.buttons.every(b => b.hitSelf) && base.sparkle!.hitSelf, `${label}: all controls hit self`).toBe(true)
    expect(
      [base.bar!.right, base.bar!.bottom, base.sparkle!.right, base.sparkle!.bottom],
      `${label}: pinned touch bar right 623, sparkle right 659, bottoms 945`,
    ).toEqual([623, 945, 659, 945])

    await activateRealSparkle(page)
    await page.touchscreen.tap((base.sparkle!.left + base.sparkle!.right) / 2, (base.sparkle!.top + base.sparkle!.bottom) / 2)
    await expect(page.locator('.vault-sparkle-menu')).toBeVisible({ timeout: 5_000 })
    const openMenu = await page.evaluate(() => {
      const rnd = (n: number) => Math.round(n) || 0
      const box = (el: HTMLElement | null) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return { left: rnd(r.left), top: rnd(r.top), right: rnd(r.right), bottom: rnd(r.bottom), width: rnd(r.width), height: rnd(r.height) }
      }
      return {
        menu: box(document.querySelector<HTMLElement>('.vault-sparkle-menu')),
        stop: box(document.querySelector<HTMLElement>('.vault-sparkle-menu > button[data-vault-entry="stop"]')),
      }
    })
    expect(openMenu.menu, `${label}: live nonempty open sparkle menu`).not.toBeNull()
    expect(openMenu.stop, `${label}: live nonempty Stop Watching menu entry`).not.toBeNull()

    if (exerciseStop) {
      await page.touchscreen.tap((openMenu.stop!.left + openMenu.stop!.right) / 2, (openMenu.stop!.top + openMenu.stop!.bottom) / 2)
      await expect
        .poll(
          () =>
            page.evaluate(() => [
              document.querySelector('.vault-sparkle-menu') === null,
              Boolean((window as any)._vault_sparkle?.marks?.stopping),
            ]),
          { message: `${label}: real tap on sparkle menu Stop Watching acts and closes menu`, timeout: 10_000 },
        )
        .toEqual([true, true])
      await page.evaluate(() => {
        const sp = (window as any)._vault_sparkle
        if (sp?.marks) sp.marks.stopping = null
        sp?.show?.()
      })
    } else {
      await page.touchscreen.tap(20, 200)
      await expect(page.locator('.vault-sparkle-menu')).toBeHidden({ timeout: 5_000 })
    }
    return { ...base, openMenu }
  }

  try {
    await setAndConfirmInsets(INSETS_ZERO, 'setup')
    const filler = '#ep_todo_1 #ep_todo_2\n' + Array.from({ length: 70 }, (_, i) => `compare filler line ${i + 1}`).join('\n')
    const { firstId, secondId } = await setupPhoneToolbar(
      page,
      ADMIN,
      secretFor(ADMIN, 'edges plain compare phrase'),
      [
        ['#ep_todo_1', '#todo first compare todo'],
        ['#ep_todo_2', '#todo second compare todo'],
        ['#ep_tall', filler],
      ],
      v => (reloading = v),
      ['status', 'vault'],
    )
    await expect
      .poll(
        () => page.evaluate(() => window.__items.every((i: any) => Boolean(i.savedId) && !i.saving && !i.saveTask && !i.unackedWrites?.length)),
        { message: 'pinned todoer item saved before route visits', timeout: 30_000 },
      )
      .toBe(true)

    const visitAndMeasure = async (mode: 'body' | 'page', route: 't' | 'shell') => {
      const tag = `${mode}/${route}`
      const isShell = route === 'shell'
      markRoot = isShell
      await setAndConfirmInsets(INSETS_ZERO, `${tag}/boot`)
      reloading = true
      try {
        await page.goto(isShell ? '/' : '/t/')
        await waitForApp(page)
      } finally {
        reloading = false
      }
      if (mode === 'page') {
        await expect
          .poll(
            () =>
              page.evaluate(k => {
                const raw = localStorage.getItem(k)
                if (!raw) return 'missing'
                const parsed = JSON.parse(raw)
                return parsed && typeof parsed === 'object' && 'attempt' in parsed ? parsed.attempt : 'missing'
              }, SCROLLER_PREF_KEY),
            {
              message: `${tag}: saved Page preference attempt settled to null`,
              timeout: 15_000,
            },
          )
          .toBeNull()
      }

      // the sync sign makes the unmarked veil yield its paint while incoming updates are unconfirmed
      // (a cached startup under load): the veil is measured on a confirmed, current page with no sign
      await expect
        .poll(
          () =>
            page.evaluate(() => [
              window._server_confirmed === true,
              window._server_current === true,
              document.querySelectorAll('.sync-sign').length,
            ]),
          { message: `${tag}: server-confirmed and current with no sync sign before the veil is measured`, timeout: 30_000 },
        )
        .toEqual([true, true, 0])

      const meta = await page.evaluate(() => {
        const veil = document.querySelector<HTMLElement>('.top-veil')
        const cs = veil ? getComputedStyle(veil) : null
        return {
          mode: window._scroller_mode,
          translucent: document.documentElement.getAttribute('data-translucent'),
          marked: document.documentElement.hasAttribute('data-mindpage-edges'),
          standalone: (navigator as Navigator & { standalone?: boolean }).standalone ?? null,
          viewport: [...document.querySelectorAll('meta[name="viewport"]')].map(m => m.getAttribute('content')),
          statusBar: [...document.querySelectorAll('meta[name="apple-mobile-web-app-status-bar-style"]')].map(m => m.getAttribute('content')),
          probes: { edge: document.querySelectorAll('.edge-probe').length, keySafe: document.querySelectorAll('.key-buttons-safe').length },
          veil: veil && cs
            ? {
                height: Math.round(veil.getBoundingClientRect().height),
                bg: cs.backgroundColor,
                blur: cs.backdropFilter || cs.getPropertyValue('-webkit-backdrop-filter') || 'none',
                pointerEvents: cs.pointerEvents,
              }
            : null,
        }
      })
      expect(meta, `${tag}: mode, activation, marker, cover, status tag, zero probes, and veil paint`).toEqual({
        mode,
        translucent: 'active',
        marked: isShell,
        standalone: isShell ? null : true,
        viewport: [coverViewport],
        statusBar: isShell ? [] : ['black-translucent'],
        probes: { edge: 0, keySafe: 0 },
        veil: isShell
          ? { height: 59, bg: 'rgba(0, 0, 0, 0)', blur: 'none', pointerEvents: 'none' }
          : { height: 59, bg: 'rgba(255, 255, 255, 0.08)', blur: 'blur(3px)', pointerEvents: 'none' },
      })

      // Establish identical scroll position, todo selection, visible guests, and sparkle
      await page.evaluate(pm => {
        const sc = pm ? document.documentElement : document.body
        sc.scrollTo(0, (document.querySelector('.header') as HTMLElement).offsetTop)
        return new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      }, mode === 'page')
      const firstRow = page.locator(`.todoer-widget .list > .list-item-container[data-id="${firstId}"] .list-item`)
      await expect(firstRow).toBeVisible({ timeout: 20_000 })
      await firstRow.evaluate(el => (el as HTMLElement).click())
      await expect(page.locator('.key-buttons-guests > button[data-guest="down"]')).toBeVisible({ timeout: 15_000 })
      await activateRealSparkle(page)
      await settled(page)

      // 1. Measure at 0/0/0 (top 59)
      const snap0 = await measureWithMenu(`${tag}/0-0-0`, false)

      // 2. Switch to 59/21/34 (top 59) without resizing and compare against own 0/0/0 baseline
      await setAndConfirmInsets(INSETS_FULL, `${tag}/59-21-34`)
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      const snap59 = await measureWithMenu(`${tag}/59-21-34`, true)
      expect(snap59, `${tag}: 59/21/34 boxes match own 0/0/0 baseline`).toEqual(snap0)

      // 3. Exercise real guest navigation key (down -> secondId, up -> firstId)
      const downBtn = snap59.buttons.find(b => b.name === 'guest:down')!
      await page.touchscreen.tap((downBtn.left + downBtn.right) / 2, (downBtn.top + downBtn.bottom) / 2)
      await expect
        .poll(() => page.evaluate(() => document.querySelector<HTMLElement>('.todoer-widget .list-item-container.selected')?.dataset.id ?? ''), {
          message: `${tag}: real guest:down tap moves selection to second todo`,
          timeout: 10_000,
        })
        .toBe(secondId)
      const upBtn = snap59.buttons.find(b => b.name === 'guest:up')!
      await page.touchscreen.tap((upBtn.left + upBtn.right) / 2, (upBtn.top + upBtn.bottom) / 2)
      await expect
        .poll(() => page.evaluate(() => document.querySelector<HTMLElement>('.todoer-widget .list-item-container.selected')?.dataset.id ?? ''), {
          message: `${tag}: real guest:up tap restores first todo`,
          timeout: 10_000,
        })
        .toBe(firstId)

      // 4. Bare glass gap vs above both rows at 59/21/34 (150,929 inside bare lower glass gap; 150,840 above both rows)
      const gapX = 150
      const gapY = 929
      const aboveY = 840
      const pane = snap59.glass.pane!
      const floor = snap59.glass.floor!
      expect(gapX > pane.left && gapX < pane.right && gapY > pane.top && gapY < pane.bottom, `${tag}: (150,929) inside lower glass pane`).toBe(true)
      expect(
        snap59.buttons.every(b => gapX < b.left || gapX > b.right || gapY < b.top || gapY > b.bottom),
        `${tag}: (150,929) is bare glass with no button`,
      ).toBe(true)
      expect(aboveY, `${tag}: (150,840) is strictly above both glass rows`).toBeLessThan(Math.min(pane.top, floor.top))

      await page.evaluate(() => {
        document.getElementById('edges-plain-glass-probe')?.remove()
        const btn = document.createElement('button')
        btn.id = 'edges-plain-glass-probe'
        btn.type = 'button'
        Object.assign(btn.style, {
          position: 'fixed',
          left: '110px',
          bottom: '0px',
          width: '80px',
          height: '140px',
          zIndex: '1',
          opacity: '0',
          border: '0',
          padding: '0',
        })
        ;(window as any).__epGlassHits = []
        btn.addEventListener('click', e => (window as any).__epGlassHits.push([Math.round(e.clientX), Math.round(e.clientY)]))
        document.body.appendChild(btn)
      })
      try {
        await page.touchscreen.tap(gapX, gapY)
        await page.touchscreen.tap(gapX, aboveY)
        const hits = await page.evaluate(() => (window as any).__epGlassHits as number[][])
        expect(hits, `${tag}: bare glass gap (150,929) blocked and above both rows (150,840) passes`).toEqual([[gapX, aboveY]])
      } finally {
        await page.evaluate(() => document.getElementById('edges-plain-glass-probe')?.remove())
      }

      // 5. Keyboard row over the same reduced visual viewport at 59/21/34 and 0/0/0 + real key tap
      const readKeyboardRow = () =>
        page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('[data-key-buttons="keyboard"]')
          if (!el || el.hidden || getComputedStyle(el).display === 'none') return null
          const r = el.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) return null
          return {
            left: Math.round(r.left),
            top: Math.round(r.top),
            right: Math.round(r.right),
            bottom: Math.round(r.bottom),
            width: Math.round(r.width),
            height: Math.round(r.height),
          }
        })
      await focusMindbox(page)
      await setSimulatedKeyboard(page, 'up', 0)
      await expect
        .poll(async () => (await readKeyboardRow())?.bottom ?? -1, { message: `${tag}: keyboard row at visible edge`, timeout: 10_000 })
        .toBe(951 - KEYBOARD_PX)
      const kb59 = await readKeyboardRow()
      expect(kb59, `${tag}: live nonempty keyboard row at 59/21/34`).not.toBeNull()

      const hashBox = (await page.locator('[data-key-buttons="keyboard"] > button[data-key="hash"]').boundingBox())!
      await mindbox(page).fill('')
      await page.touchscreen.tap(hashBox.x + hashBox.width / 2, hashBox.y + hashBox.height / 2)
      await expect(mindbox(page), `${tag}: real keyboard-row tap inserts #`).toHaveValue('#')
      await mindbox(page).fill('')

      await setAndConfirmInsets(INSETS_ZERO, `${tag}/kb-0-0-0`)
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      const kb0 = await readKeyboardRow()
      expect(kb59, `${tag}: keyboard row at 59/21/34 matches 0/0/0`).toEqual(kb0)
      await setSimulatedKeyboard(page, 'down')
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())

      return { snap0, snap59, kb0, kb59 }
    }

    // Body: real /t/ then marked /
    await page.evaluate(k => localStorage.removeItem(k), SCROLLER_PREF_KEY)
    const bodyT = await visitAndMeasure('body', 't')
    const bodyShell = await visitAndMeasure('body', 'shell')
    expect(bodyShell.snap0, 'Body: marked / at 0/0/0 matches real /t/').toEqual(bodyT.snap0)
    expect(bodyShell.snap59, 'Body: marked / at 59/21/34 matches real /t/').toEqual(bodyT.snap59)
    expect(bodyShell.kb59, 'Body: marked / keyboard row matches real /t/').toEqual(bodyT.kb59)

    // Page: ready saved Page preference, waiting for attempt: null between loads
    await page.evaluate(
      k => localStorage.setItem(k, JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null })),
      SCROLLER_PREF_KEY,
    )
    const pageT = await visitAndMeasure('page', 't')
    const pageShell = await visitAndMeasure('page', 'shell')
    expect(pageShell.snap0, 'Page: marked / at 0/0/0 matches real /t/').toEqual(pageT.snap0)
    expect(pageShell.snap59, 'Page: marked / at 59/21/34 matches real /t/').toEqual(pageT.snap59)
    expect(pageShell.kb59, 'Page: marked / keyboard row matches real /t/').toEqual(pageT.kb59)

    expect(pageErrors, 'chromium: no pageerrors').toEqual([])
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
