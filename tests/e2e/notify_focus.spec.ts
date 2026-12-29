import { chromium, expect, test, type BrowserContext, type Page, type Request, type TestInfo } from '@playwright/test'
import { OFFLINE_BROWSER_ARGS } from '../../src/e2e_lanes.js'
import { isolateEmulatorWebChannelPosts } from './emulator_webchannel.js'
import {
  FAKE_GITHUB_TOKEN,
  firestore,
  install,
  interceptMindItems,
  loadUser,
  secretFor,
  waitForApp,
  type TestUser,
} from './helpers.js'

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const USER_SCROLL: TestUser = { uid: 'notify_focus_scroll_e2e', displayName: 'Notify Focus Scroll', email: 'notify_focus_scroll@e2e.test' }
const USER_OPEN: TestUser = { uid: 'notify_focus_open_e2e', displayName: 'Notify Focus Open', email: 'notify_focus_open@e2e.test' }
const USER_PRESS: TestUser = { uid: 'notify_focus_press_e2e', displayName: 'Notify Focus Press', email: 'notify_focus_press@e2e.test' }
const USER_START: TestUser = { uid: 'notify_focus_start_e2e', displayName: 'Notify Focus Start', email: 'notify_focus_start@e2e.test' }
const USER_TOPBOX: TestUser = { uid: 'notify_focus_topbox_e2e', displayName: 'Notify Focus Topbox', email: 'notify_focus_topbox@e2e.test' }
const USER_DESKTOP: TestUser = { uid: 'notify_focus_desktop_e2e', displayName: 'Notify Focus Desktop', email: 'notify_focus_desktop@e2e.test' }
const PHRASE = 'notify focus phrase'
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const IPHONE_CTX = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, userAgent: IPHONE_UA }

async function cleanupUser(uid: string) {
  const db = firestore()
  for (const col of ['items', 'instances'] as const) {
    const docs = (await db.collection(col).where('user', '==', uid).get()).docs
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch()
      for (const d of docs.slice(i, i + 400)) batch.delete(d.ref)
      await batch.commit()
    }
  }
  await db.collection('users').doc(uid).delete()
}

const allSaved = (p: Page) =>
  expect
    .poll(
      () => p.evaluate(() => (window as any).__items.every((it: any) => it.savedId && !it.saving && !it.saveTask && !it.unackedWrites?.length)),
      { message: 'all items saved', timeout: 60_000 },
    )
    .toBe(true)

const mainWidget = (p: Page) => p.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()

type ConfirmPollSample = {
  timeOrigin: number
  vis: 'visible' | 'hidden' | 'other'
  loadingVisible: boolean | null
  initTime: number | null
  rendered: boolean | null
  serverCurrent: boolean | null
  serverConfirmed: boolean | null
  disableSync: boolean
  hasInstance: boolean
  startMs: number | null
  syncTime: number | null
  instanceReloaded: boolean | null
  navReload: boolean
}

async function loaded(p: Page, onPoll?: (sample: ConfirmPollSample) => void) {
  await waitForApp(p)
  if (!onPoll) {
    await expect.poll(() => p.evaluate(() => (window as any)._server_confirmed), { timeout: 30_000 }).toBe(true)
    return
  }
  await expect
    .poll(
      async () => {
        const sample = await p.evaluate((): ConfirmPollSample => {
          const w = window as any
          const inst = w._instance && typeof w._instance === 'object' ? w._instance : null
          const vis =
            document.visibilityState === 'visible' ? 'visible' : document.visibilityState === 'hidden' ? 'hidden' : 'other'
          const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined
          return {
            timeOrigin: Math.round(performance.timeOrigin),
            vis,
            loadingVisible: document.querySelector('#sapper > .loading')?.classList.contains('visible') ?? null,
            initTime: typeof w._init_time === 'number' ? w._init_time : null,
            rendered: typeof w.__rendered === 'boolean' ? w.__rendered : null,
            serverCurrent: typeof w._server_current === 'boolean' ? w._server_current : null,
            serverConfirmed: typeof w._server_confirmed === 'boolean' ? w._server_confirmed : null,
            disableSync: Boolean(w._disable_sync),
            hasInstance: inst !== null,
            startMs: typeof inst?.start_ms === 'number' ? inst.start_ms : null,
            syncTime: typeof inst?.sync_time === 'number' ? inst.sync_time : null,
            instanceReloaded: inst ? inst.reloaded != null : null,
            navReload: nav?.type === 'reload',
          }
        })
        onPoll(sample)
        return sample.serverConfirmed
      },
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function initPhoneContext(context: BrowserContext, user: TestUser) {
  await context.addInitScript(
    ([token, sec]) => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
      if (!location.protocol.startsWith('http')) return
      localStorage.setItem('mindpage_github_token', token)
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
    },
    [FAKE_GITHUB_TOKEN, secretFor(user, PHRASE)] as const,
  )
}

async function setupTodoerOnA(a: Page, user: TestUser) {
  await loadUser(a, user)
  await loaded(a)
  expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
  await allSaved(a)
  await a.reload()
  await loaded(a)
  await a.evaluate(() => (window as any)._item('#todoer').eval('create_pinned_item()'))
  await expect.poll(() => a.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
}

const readState = (p: Page) =>
  p.evaluate(() => {
    const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement | null
    const scroller = (window as any)._scroller?.() ?? document.body
    return {
      hasFocus: document.hasFocus(),
      appFocused: (window as any)._focused as boolean,
      itemsFocusedClass: document.querySelector('.items')?.classList.contains('focused') ?? false,
      focusIndexLS: localStorage.getItem('mindpage_focus_index'),
      scrollTop: Math.round((scroller?.scrollTop ?? 0) * 10) / 10,
      widgetBottom: wg ? Math.round(wg.getBoundingClientRect().bottom * 10) / 10 : null,
    }
  })

async function focusPage(p: Page, other: Page) {
  await p.bringToFront()
  await p.locator('.status').tap()
  await expect.poll(() => p.evaluate(() => (window as any)._focused), { timeout: 5_000 }).toBe(true)
  await expect.poll(() => other.evaluate(() => (window as any)._focused), { timeout: 5_000 }).toBe(false)
}

async function assertFocusOwner(focusedPage: Page, otherPage: Page, label: string, expectedIndex?: string | null) {
  const [f, o] = await Promise.all([readState(focusedPage), readState(otherPage)])
  expect(f.appFocused, `${label}: focused window has _focused`).toBe(true)
  expect(f.itemsFocusedClass, `${label}: focused window has .items.focused`).toBe(true)
  expect(o.appFocused, `${label}: other window is not _focused`).toBe(false)
  expect(o.itemsFocusedClass, `${label}: other window lacks .items.focused`).toBe(false)
  if (expectedIndex !== undefined) expect(f.focusIndexLS, `${label}: mindpage_focus_index unchanged`).toBe(expectedIndex)
}

async function waitFocusOwner(focusedPage: Page, otherPage: Page, label: string, timeout = 5_000) {
  await expect
    .poll(
      async () => {
        const [f, o] = await Promise.all([readState(focusedPage), readState(otherPage)])
        return f.appFocused && !o.appFocused
      },
      { message: `${label}: focus transferred`, timeout },
    )
    .toBe(true)
}

async function settleFrames(p: Page) {
  await p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
}

function installDeferredProbe(p: Page) {
  return p.addInitScript(() => {
    ;(window as any).__e2e_defer_probe = false
    let fb: any
    Object.defineProperty(window, 'firebase', {
      configurable: true,
      get: () => fb,
      set(v) {
        fb = v
        let fs: any
        Object.defineProperty(fb, 'firestore', {
          configurable: true,
          get: () => fs,
          set(f) {
            fs = f
            let raw: any
            Object.defineProperty(fs, 'getDocFromServer', {
              configurable: true,
              enumerable: true,
              get: () =>
                raw &&
                function (this: unknown, ref: any, ...rest: unknown[]) {
                  const path = ref?.path ?? String(ref)
                  if ((window as any).__e2e_defer_probe && path.startsWith('items/')) {
                    ;(window as any).__e2e_defer_probe = false
                    return new Promise(() => {})
                  }
                  return raw.call(this, ref, ...rest)
                },
              set(fn) {
                raw = fn
              },
            })
          },
        })
      },
    })
  })
}

async function armDownwardScroll(p: Page, preTop: number, minDelta = 10) {
  await p.evaluate(
    ({ from, delta }) => {
      const scroller = (window as any)._scroller?.() ?? document.body
      ;(window as any).__nfScrollDone = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          scroller.removeEventListener('scroll', onScroll)
          reject(new Error(`timed out waiting for scroll < ${from - delta} (at ${scroller.scrollTop})`))
        }, 20_000)
        const onScroll = () => {
          if (scroller.scrollTop < from - delta) {
            scroller.removeEventListener('scroll', onScroll)
            clearTimeout(timer)
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(scroller.scrollTop)))
          }
        }
        scroller.addEventListener('scroll', onScroll, { passive: true })
      })
    },
    { from: preTop, delta: minDelta },
  )
}

const waitDownwardScroll = (p: Page) => p.evaluate(() => (window as any).__nfScrollDone as Promise<number>)

test.beforeAll(async () => {
  await cleanupUser(USER_SCROLL.uid)
  await cleanupUser(USER_OPEN.uid)
  await cleanupUser(USER_PRESS.uid)
  await cleanupUser(USER_START.uid)
  await cleanupUser(USER_TOPBOX.uid)
})
test.afterAll(async () => {
  await cleanupUser(USER_SCROLL.uid)
  await cleanupUser(USER_OPEN.uid)
  await cleanupUser(USER_PRESS.uid)
  await cleanupUser(USER_START.uid)
  await cleanupUser(USER_TOPBOX.uid)
})

test('clearing a waiting row keeps focus out of a scrolled iOS window, pre-loss input stays quiet, and real wheel and tap switch focus', async ({
  browser,
}) => {
  const context = await browser.newContext(IPHONE_CTX)
  await initPhoneContext(context, USER_SCROLL)
  const a = await context.newPage()
  const b = await context.newPage()
  const pageErrors: string[] = []
  a.on('pageerror', err => void pageErrors.push(`A: ${err.message}`))
  b.on('pageerror', err => void pageErrors.push(`B: ${err.message}`))

  try {
    expect(await interceptMindItems(a), 'mind.items on A').toBe(true)
    expect(await interceptMindItems(b), 'mind.items on B').toBe(true)
    await setupTodoerOnA(a, USER_SCROLL)

    await a.evaluate(() => {
      ;(window as any)._create('#nf_todo_keep #todo baseline todo')
      for (let i = 1; i <= 16; i++) (window as any)._create(`#nf_filler_${i}\n${`Long body paragraph for filler item ${i}. `.repeat(12)}`)
    })
    await allSaved(a)
    await expect.poll(() => a.evaluate(() => ((window as any)._item('#todoer', true)?._global_store?.rows_since ?? 0) > 0), { timeout: 30_000 }).toBe(true)
    await a.evaluate(() => {
      ;(window as any)._create(`#nf_chat_1/0 #_agent/vault\n<<user>> question\n<<agent('vault/default · run aa110001 · 1s')>>\n<!--inert-->\nAnswer line.\n<!--/inert-->`)
    })
    await allSaved(a)

    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    for (const p of [a, b]) await expect(mainWidget(p).locator('.list-item-container[data-waits="reply"]')).toHaveCount(1, { timeout: 30_000 })

    // 1. Scroll B below the pinned widget, focus A, assert both documents have focus, clear reply in A.
    await b.evaluate(() => {
      const scroller = (window as any)._scroller?.() ?? document.body
      const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      scroller.scrollTop = wg.getBoundingClientRect().bottom + scroller.scrollTop + 400
      ;(window as any).__nfSetupScrollAt = Date.now()
    })
    await expect.poll(async () => (await readState(b)).widgetBottom ?? 1, { timeout: 5_000 }).toBeLessThanOrEqual(0)
    await focusPage(a, b)
    // Hold master's other onScroll conditions true (>250 ms since setup scroll, >1000 ms since load/resize)
    // so only the reader-input scroll guard prevents B's place-keeping scroll from taking focus.
    await expect
      .poll(() => b.evaluate(() => Date.now() - ((window as any).__nfSetupScrollAt as number) > 300 && performance.now() > 1100), {
        timeout: 5_000,
      })
      .toBe(true)

    const [preA, preB] = await Promise.all([readState(a), readState(b)])
    expect(preA.hasFocus, 'A document has focus before clear').toBe(true)
    expect(preB.hasFocus, 'B document has focus before clear').toBe(true)
    expect(preB.widgetBottom!, 'B scrolled below pinned widget').toBeLessThanOrEqual(0)

    await armDownwardScroll(b, preB.scrollTop)
    await mainWidget(a).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_1/0' }).locator('mark.waits').tap()
    await expect(mainWidget(b).locator('.list-item-container[data-waits="reply"]')).toHaveCount(0, { timeout: 20_000 })
    await waitDownwardScroll(b)

    const postB = await readState(b)
    expect(postB.scrollTop, 'below-widget clear: B corrected scrollTop').toBeLessThan(preB.scrollTop - 10)
    expect(Math.abs(postB.widgetBottom! - preB.widgetBottom!), 'below-widget clear: B kept reading position').toBeLessThanOrEqual(2)
    await assertFocusOwner(a, b, 'below-widget reply clear', preA.focusIndexLS)

    // 2. Controlled-time pre-loss input: real wheel on B before loss, confirm loss, local passive scroll 50 ms later stays unfocused.
    await focusPage(b, a)
    await b.bringToFront()
    await b.evaluate(() => {
      const origNow = Date.now.bind(Date)
      ;(window as any).__nfOrigNow = origNow
      ;(window as any).__nfClock = origNow() + 2000
      Date.now = () => (window as any).__nfClock as number
    })
    try {
      await b.mouse.move(200, 400)
      const wheelTrusted = b.evaluate(
        () =>
          new Promise<boolean>(resolve => {
            const onWheel = (e: WheelEvent) => {
              window.removeEventListener('wheel', onWheel, true)
              resolve(e.isTrusted)
            }
            window.addEventListener('wheel', onWheel, { capture: true })
          }),
      )
      await b.mouse.wheel(0, 60)
      expect(await wheelTrusted, 'pre-loss wheel input was trusted').toBe(true)
      await settleFrames(b)
      await focusPage(a, b)
      const [preLossA, preLossB] = await Promise.all([readState(a), readState(b)])
      await armDownwardScroll(b, preLossB.scrollTop)
      await b.evaluate(() => {
        ;(window as any).__nfClock = ((window as any).__nfClock as number) + 50
        const scroller = (window as any)._scroller?.() ?? document.body
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 40)
      })
      await waitDownwardScroll(b)
      expect((await readState(b)).scrollTop, 'pre-loss local scroll moved B').toBeLessThan(preLossB.scrollTop - 20)
      await assertFocusOwner(a, b, 'pre-loss local scroll within 250 ms', preLossA.focusIndexLS)
    } finally {
      await b.evaluate(() => {
        if (typeof (window as any).__nfOrigNow === 'function') {
          Date.now = (window as any).__nfOrigNow
          delete (window as any).__nfOrigNow
        }
      })
    }

    // 3. Real wheel with measured movement focuses B, and tap back returns focus to A.
    const preWheelTop = (await readState(b)).scrollTop
    await b.bringToFront()
    await b.mouse.move(200, 400)
    await b.mouse.wheel(0, 120)
    await expect.poll(async () => (await readState(b)).scrollTop, { message: 'real wheel moved B', timeout: 5_000 }).toBeGreaterThan(preWheelTop + 20)
    await expect.poll(async () => (await readState(b)).appFocused, { message: 'real wheel focused B', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, 'real wheel on B')
    await focusPage(a, b)
    await assertFocusOwner(a, b, 'tap back to A')
    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await context.close()
  }
})

type FixedConsoleKind =
  | 'first_snapshot_cache'
  | 'first_snapshot_current'
  | 'first_snapshot_wait'
  | 'first_snapshot_unexpected'
  | 'initialized'
  | 'synchronized'
  | 'server_confirmed'
  | 'corpus_settled_confirmed'
  | 'corpus_settled_offline'
  | 'corpus_settled_timeout'
  | 'welcome_unconfirmed'
  | 'ingress_stopped'
  | 'sync_disabled'
  | 'auth_reloading'
  | 'init_failed'
  | 'receipt_failed'
  | 'prep_failed'
  | 'apply_failed'
  | 'evidence_failed'
  | 'authority_revoked_cache'
  | 'authority_revoked'
  | 'prefetch_failed'

const CONFIRM_DIAG_MAX_POLL_CHANGES = 6
const CONFIRM_DIAG_MAX_EVENTS_PER_WIN = 16
const CONFIRM_DIAG_MAX_BYTES = 8_192

function matchFixedConsoleEvent(type: string, raw: string): FixedConsoleKind | null {
  const body = raw.replace(/^\[\d+ms\]\s+/, '')
  if (type === 'debug') {
    if (/^received first snapshot \(\d+ items, cache\)$/.test(body)) return 'first_snapshot_cache'
    if (/^received first snapshot \(\d+ items, current\)$/.test(body)) return 'first_snapshot_current'
    if (body === 'ignoring first snapshot from cache (waiting for server) ...') return 'first_snapshot_wait'
    if (/^initialized \d+ items$/.test(body)) return 'initialized'
    if (/^synchronized \d+ items$/.test(body)) return 'synchronized'
    if (body === 'server-confirmed corpus') return 'server_confirmed'
    if (body === 'corpus settled: confirmed') return 'corpus_settled_confirmed'
    if (body === 'corpus settled: offline') return 'corpus_settled_offline'
    if (body === 'corpus settled: timeout') return 'corpus_settled_timeout'
    if (body === 'hidden-index authority revoked: cached revision') return 'authority_revoked_cache'
    return null
  }
  if (type === 'warning') {
    if (body.startsWith('welcome hooks on an unconfirmed corpus after ')) return 'welcome_unconfirmed'
    if (body.startsWith('hidden ingress STOPPED for this page: ')) return 'ingress_stopped'
    if (body === 'ignoring firestore snapshot due to _disable_sync') return 'sync_disabled'
    if (body === 'auth state modified, reloading ...') return 'auth_reloading'
    if (body === 'hidden-index authority revoked: cached revision') return 'authority_revoked_cache'
    if (body.startsWith('hidden-index authority revoked')) return 'authority_revoked'
    return null
  }
  if (type === 'error') {
    if (body === 'first snapshot with initialization already started (unexpected)') return 'first_snapshot_unexpected'
    if (body.startsWith('initialization failed:')) return 'init_failed'
    if (body.startsWith('remote change receipt failed:')) return 'receipt_failed'
    if (body.startsWith('remote change preparation failed:')) return 'prep_failed'
    if (body.startsWith('could not apply remote change:')) return 'apply_failed'
    if (body.startsWith('could not establish final state for remote change:')) return 'evidence_failed'
    if (body.startsWith('could not load hidden items from server')) return 'prefetch_failed'
  }
  return null
}

function createBConfirmCapture(a: Page, b: Page, emulatorHost: string, testInfo: TestInfo) {
  const t0Epoch = Date.now()
  const t0Perf = performance.now()
  const t0Iso = new Date(t0Epoch).toISOString()
  const nowMs = () => Math.round(performance.now() - t0Perf)
  const relMs = (epoch: number | null) => (epoch !== null && epoch > 0 ? Math.round(epoch - t0Epoch) : null)

  type Counter = { count: number; firstMs: number | null; lastMs: number | null }
  type ConsoleCounter = { total: number; unknown: number; firstMs: number | null; lastMs: number | null }
  type ChannelSummary = {
    reqs: number
    open: number
    failCount: number
    lastReqMs: number | null
    lastStatus: number | null
    lastStatusMs: number | null
    lastFailMs: number | null
  }
  type PollRecord = ConfirmPollSample & { tMs: number; n: number; initTimeRelMs: number | null; syncTimeRelMs: number | null }
  type FixedEvent = { tMs: number; seq: number; win: 'A' | 'B'; kind: FixedConsoleKind }

  const mkCounter = (): Counter => ({ count: 0, firstMs: null, lastMs: null })
  const bump = (c: Counter, t: number) => {
    c.count++
    if (c.firstMs === null) c.firstMs = t
    c.lastMs = t
  }
  const mkConsoleCounter = (): ConsoleCounter => ({ total: 0, unknown: 0, firstMs: null, lastMs: null })
  const bumpConsole = (c: ConsoleCounter, t: number, known: boolean) => {
    c.total++
    if (!known) c.unknown++
    if (c.firstMs === null) c.firstMs = t
    c.lastMs = t
  }
  const mkChannel = (): ChannelSummary => ({
    reqs: 0,
    open: 0,
    failCount: 0,
    lastReqMs: null,
    lastStatus: null,
    lastStatusMs: null,
    lastFailMs: null,
  })
  const mkWin = () => ({
    loadCount: 0,
    pageErrors: mkCounter(),
    crashes: mkCounter(),
    consoleErrors: mkConsoleCounter(),
    consoleWarnings: mkConsoleCounter(),
  })

  const windows = { A: mkWin(), B: mkWin() }
  const net = {
    A: { Listen: mkChannel(), Write: mkChannel() },
    B: { Listen: mkChannel(), Write: mkChannel() },
  }
  const events = {
    A: { head: [] as FixedEvent[], tail: [] as FixedEvent[], dropped: 0 },
    B: { head: [] as FixedEvent[], tail: [] as FixedEvent[], dropped: 0 },
  }
  let eventSeq = 0
  const pushEvent = (win: 'A' | 'B', kind: FixedConsoleKind, tMs: number) => {
    const bucket = events[win]
    const item: FixedEvent = { tMs, seq: ++eventSeq, win, kind }
    const half = CONFIRM_DIAG_MAX_EVENTS_PER_WIN / 2
    if (bucket.head.length < half) {
      bucket.head.push(item)
      return
    }
    bucket.tail.push(item)
    if (bucket.tail.length > half) {
      bucket.tail.shift()
      bucket.dropped++
    }
  }

  let bGotoMs: number | null = null
  let bLoadedStartMs: number | null = null
  let pollCount = 0
  let pollRepeats = 0
  let pollChangeCount = 0
  let lastSig = ''
  let pollFirst: PollRecord | null = null
  let pollLast: PollRecord | null = null
  const pollChanges: PollRecord[] = []
  const seenOrigins = new Set<number>()
  let disableSyncSeen = false
  let navReloadSeen = false
  let instanceReloadedSeen = false
  let attached = false

  const escapedHost = emulatorHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const channelRe = new RegExp(`^http://${escapedHost}/google\\.firestore\\.v1\\.Firestore/(Listen|Write)/channel(?:\\?|$)`)
  const activeReqs = new WeakMap<Request, 'Listen' | 'Write'>()
  const failedReqs = new WeakSet<Request>()

  for (const [win, p] of [['A', a], ['B', b]] as const) {
    p.on('load', () => {
      windows[win].loadCount++
    })
    p.on('pageerror', () => bump(windows[win].pageErrors, nowMs()))
    p.on('crash', () => bump(windows[win].crashes, nowMs()))
    p.on('console', msg => {
      const t = nowMs()
      const type = msg.type()
      const kind = matchFixedConsoleEvent(type, msg.text())
      if (kind) pushEvent(win, kind, t)
      if (type === 'error') bumpConsole(windows[win].consoleErrors, t, kind !== null)
      else if (type === 'warning') bumpConsole(windows[win].consoleWarnings, t, kind !== null)
    })
    p.on('request', req => {
      const m = channelRe.exec(req.url())
      if (!m) return
      const ch = m[1] as 'Listen' | 'Write'
      const s = net[win][ch]
      s.reqs++
      s.open++
      s.lastReqMs = nowMs()
      activeReqs.set(req, ch)
    })
    p.on('response', res => {
      const req = res.request()
      const ch = activeReqs.get(req)
      if (!ch) return
      const t = nowMs()
      const s = net[win][ch]
      s.lastStatus = res.status()
      s.lastStatusMs = t
      if (res.status() >= 400 && !failedReqs.has(req)) {
        failedReqs.add(req)
        s.failCount++
        s.lastFailMs = t
      }
    })
    p.on('requestfinished', req => {
      const ch = activeReqs.get(req)
      if (!ch) return
      const s = net[win][ch]
      if (s.open > 0) s.open--
      activeReqs.delete(req)
    })
    p.on('requestfailed', req => {
      const ch = activeReqs.get(req)
      if (!ch) return
      const s = net[win][ch]
      if (s.open > 0) s.open--
      activeReqs.delete(req)
      if (!failedReqs.has(req)) {
        failedReqs.add(req)
        s.failCount++
        s.lastFailMs = nowMs()
      }
    })
  }

  return {
    markBGoto() {
      bGotoMs = nowMs()
    },
    markBLoadedStart() {
      bLoadedStartMs = nowMs()
    },
    recordPoll(sample: ConfirmPollSample) {
      const tMs = nowMs()
      pollCount++
      seenOrigins.add(sample.timeOrigin)
      if (sample.disableSync) disableSyncSeen = true
      if (sample.navReload) navReloadSeen = true
      if (sample.instanceReloaded === true) instanceReloadedSeen = true
      const rec: PollRecord = {
        tMs,
        n: pollCount,
        ...sample,
        initTimeRelMs: relMs(sample.initTime),
        syncTimeRelMs: relMs(sample.syncTime),
      }
      const sig = JSON.stringify(sample)
      if (pollFirst === null) {
        pollFirst = rec
        lastSig = sig
      } else if (sig !== lastSig) {
        pollChangeCount++
        if (pollChanges.length < CONFIRM_DIAG_MAX_POLL_CHANGES) pollChanges.push(rec)
        lastSig = sig
      } else {
        pollRepeats++
      }
      pollLast = rec
    },
    async attachOnFailure() {
      if (attached) return
      attached = true
      try {
        const core = {
          version: 2,
          t0Iso,
          bGotoMs,
          bLoadedStartMs,
          failedAtMs: nowMs(),
          reloaded: seenOrigins.size > 1 || navReloadSeen || instanceReloadedSeen || windows.B.loadCount > 1,
          disableSyncSeen,
          poll: {
            count: pollCount,
            repeats: pollRepeats,
            changeCount: pollChangeCount,
            distinctOrigins: seenOrigins.size,
            first: pollFirst,
            last: pollLast,
          },
          windows,
          net,
        }
        const mergedEvents = [...events.A.head, ...events.A.tail, ...events.B.head, ...events.B.tail]
          .sort((x, y) => x.tMs - y.tMs || x.seq - y.seq)
          .map(({ tMs, win, kind }) => ({ tMs, win, kind }))
        const full = {
          ...core,
          poll: { ...core.poll, changes: pollChanges },
          events: { items: mergedEvents, dropped: { A: events.A.dropped, B: events.B.dropped } },
        }
        let json = JSON.stringify(full)
        if (Buffer.byteLength(json, 'utf8') > CONFIRM_DIAG_MAX_BYTES) {
          json = JSON.stringify({ ...core, omittedOptional: true })
        }
        await testInfo.attach('notify-focus-b-confirm-diag.json', {
          body: Buffer.from(json, 'utf8'),
          contentType: 'application/json',
        })
      } catch {}
    },
  }
}

test('accepting a notification open gives the showing iOS window app focus while queries and quiet actions keep focus unchanged', async ({
  context: laneContext,
}, testInfo) => {
  const swBrowser = await chromium.launch({ channel: 'chromium', args: OFFLINE_BROWSER_ARGS })
  let failed = false
  try {
    const context = await swBrowser.newContext({
      ...IPHONE_CTX,
      baseURL: testInfo.project.use.baseURL,
      storageState: await laneContext.storageState(),
      permissions: ['notifications'],
      serviceWorkers: 'allow',
    })
    await initPhoneContext(context, USER_OPEN)
    const a = await context.newPage()
    const b = await context.newPage()
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    await Promise.all([isolateEmulatorWebChannelPosts(a, emulatorHost), isolateEmulatorWebChannelPosts(b, emulatorHost)])
    const diag = createBConfirmCapture(a, b, emulatorHost, testInfo)
    const pageErrors: string[] = []
    for (const [tag, p] of [['A', a], ['B', b]] as const) {
      p.on('dialog', d => void d.accept())
      p.on('pageerror', err => void pageErrors.push(`${tag}: ${err.message}`))
      expect(await interceptMindItems(p), `mind.items on ${tag}`).toBe(true)
    }

    await setupTodoerOnA(a, USER_OPEN)
    await allSaved(a)
    const waitRelay = (p: Page) =>
      expect.poll(() => p.evaluate(() => (window as any)._notification_click_relay ?? null), { timeout: 15_000 }).toBe('mindpage:notificationclick')
    await waitRelay(a)

    const notifyCmd = await a.evaluate(() =>
      Promise.resolve((window as any)._create('/notify on', { command: true, return_alerts: true })).then(o => (typeof o === 'string' ? o : null)),
    )
    expect(notifyCmd, '/notify on succeeds').toBeNull()
    await expect.poll(() => a.evaluate(() => !!(window as any)._item('#todoer', true)?._global_store?.notify), { timeout: 10_000 }).toBe(true)

    const longBody = Array.from({ length: 35 }, (_, i) => `Paragraph ${i + 1}: ` + 'filler text '.repeat(12)).join('\n')
    await a.evaluate(body => {
      ;(window as any)._create(`#nf_open_chat/0 #_agent/vault\n<<user>> initial long question\n${body}`)
      ;(window as any)._create('#nf_open_todo\n#todo revisit notification focus')
    }, longBody)
    await allSaved(a)
    const chatId = (await a.evaluate(() => (window as any)._item('#nf_open_chat/0', true)?.saved_id ?? null)) as string
    const todoId = (await a.evaluate(() => (window as any)._item('#nf_open_todo', true)?.saved_id ?? null)) as string

    diag.markBGoto()
    try {
      await b.goto(a.url().replace(/[?#].*$/, ''))
      diag.markBLoadedStart()
      await loaded(b, s => diag.recordPoll(s))
    } catch (err) {
      await diag.attachOnFailure()
      throw err
    }
    await waitRelay(b)
    await expect
      .poll(() => b.evaluate(id => !!(window as any)._item('#todoer', true)?.store?.notify_seen?.[(window as any)._item('id:' + id, true)?.id ?? ''], todoId), { timeout: 30_000 })
      .toBe(true)

    const sw = context.serviceWorkers().find(w => w.url().endsWith('/service-worker.js')) ?? (await context.waitForEvent('serviceworker'))
    const swNotifs = (tag: string) =>
      sw.evaluate(async t => (await (globalThis as any).registration.getNotifications({ tag: t })).map((n: any) => ({ tag: n.tag, actions: Array.from(n.actions ?? [], (x: any) => x.action) })), tag)
    const dispatchClick = (tag: string, action?: string) =>
      sw.evaluate(
        async ({ t, act }) => {
          const g = globalThis as any
          const list = await g.registration.getNotifications({ tag: t })
          if (list.length !== 1) return { count: list.length }
          g.dispatchEvent(new g.NotificationEvent('notificationclick', act ? { notification: list[0], action: act } : { notification: list[0] }))
          return { count: list.length }
        },
        { t: tag, act: action },
      )
    const pendingCount = () =>
      sw.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('mindpage-notification-clicks', 1)
          req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('pending')) req.result.createObjectStore('pending', { keyPath: 'seq', autoIncrement: true }) }
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          return await new Promise<number>((resolve, reject) => {
            const tx = db.transaction('pending', 'readonly')
            const req = tx.objectStore('pending').count()
            req.onsuccess = () => resolve(req.result)
            tx.onerror = () => reject(tx.error)
          })
        } finally { db.close() }
      })

    await b.evaluate(() => void (window as any).MindBox.set('#nf_open_chat/0'))
    const targetState = (p: Page, id: string) =>
      p.evaluate(saved => {
        const sup = (window as any)._item('id:' + saved, true)?.elem as HTMLElement | null
        if (!sup || !sup.classList.contains('target')) return null
        const scroller = (window as any)._scroller?.() ?? document.body
        const vh = visualViewport?.height ?? innerHeight
        return { scrollTop: Math.round(scroller.scrollTop * 10) / 10, offsetTop: sup.offsetTop, inBand: sup.offsetTop >= scroller.scrollTop && sup.offsetTop <= scroller.scrollTop + vh - 200 }
      }, id)
    await expect.poll(async () => (await targetState(b, chatId))?.inBand, { timeout: 10_000 }).toBe(true)

    await b.evaluate(() => {
      const trace: Array<{ kind: string; hasFocus: boolean; appFocused: boolean }> = ((window as any).__nfOpenTrace = [])
      const origPost = ServiceWorker.prototype.postMessage
      ServiceWorker.prototype.postMessage = function (msg: any, ...rest: any[]) {
        if (msg?.type === 'mindpage:notificationclick:received') trace.push({ kind: 'ack', hasFocus: document.hasFocus(), appFocused: !!(window as any)._focused })
        return origPost.call(this, msg, ...rest)
      }
      window.addEventListener('focus', () => trace.push({ kind: 'window.focus', hasFocus: document.hasFocus(), appFocused: !!(window as any)._focused }))
    })
    const resetTrace = () => b.evaluate(() => void ((window as any).__nfOpenTrace.length = 0))
    const readTrace = () => b.evaluate(() => [...((window as any).__nfOpenTrace as Array<{ kind: string; hasFocus: boolean; appFocused: boolean }>)])

    let replyNum = 0
    const emitReply = async (body: string) => {
      replyNum++
      await b.evaluate(
        ({ id, r, text }) => {
          const it = (window as any)._item('id:' + id, true)
          it.write(`${it.text}\n<<agent('vault/default · run ${r} · 1s')>>\n<!--inert-->\n${text}\n<!--/inert-->`, '')
        },
        { id: chatId, r: `bb22000${replyNum}`, text: body },
      )
      await allSaved(b)
      await expect.poll(() => swNotifs(`todoer:${chatId}`), { message: `reply ${replyNum} notification shown`, timeout: 20_000 }).toHaveLength(1)
    }

    // 2a. Ordinary click, target heading scrolled offscreen (both documents focused -> scrolls & gives B app focus).
    await focusPage(a, b)
    await emitReply('First reply while B heading is offscreen.')
    await b.evaluate(saved => {
      const sup = (window as any)._item('id:' + saved, true).elem as HTMLElement
      ;((window as any)._scroller?.() ?? document.body).scrollTop = sup.offsetTop + 600
    }, chatId)
    await expect.poll(async () => (await targetState(b, chatId))?.inBand, { timeout: 5_000 }).toBe(false)
    await focusPage(a, b)
    expect((await readState(a)).hasFocus, '2a: A doc focused').toBe(true)
    expect((await readState(b)).hasFocus, '2a: B doc focused').toBe(true)
    const pre2a = (await targetState(b, chatId))!
    await resetTrace()
    expect(await dispatchClick(`todoer:${chatId}`), '2a: click dispatched').toEqual({ count: 1 })
    await expect.poll(() => swNotifs(`todoer:${chatId}`), { timeout: 10_000 }).toEqual([])
    await expect.poll(() => pendingCount(), { timeout: 10_000 }).toBe(0)
    await expect.poll(async () => (await targetState(b, chatId))?.inBand, { timeout: 10_000 }).toBe(true)
    expect((await targetState(b, chatId))!.scrollTop, '2a: B scrolled to heading').toBeLessThan(pre2a.scrollTop - 100)
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: '2a: B took app focus on scrolled open', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, '2a: ordinary click (with scroll)')
    const ack2a = (await readTrace()).find(e => e.kind === 'ack')
    expect(ack2a?.hasFocus, '2a: B doc had focus at ack').toBe(true)
    expect(ack2a?.appFocused, '2a: B was unfocused at ack').toBe(false)

    // 2b. Ordinary click, target heading ALREADY in view (no scroll -> still gives B app focus,
    //     and does NOT restore an unrelated editor caret remembered before B lost focus).
    await focusPage(b, a)
    await b.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
    expect(await b.evaluate(() => document.activeElement?.id), '2b: B remembered MindBox before loss').toBe('textarea-mindbox')
    await focusPage(a, b)
    expect(await b.evaluate(() => document.activeElement?.id ?? ''), '2b: B blurred MindBox on loss').not.toBe('textarea-mindbox')
    await emitReply('Second reply while B heading is already in view.')
    const pre2b = (await targetState(b, chatId))!
    expect(pre2b.inBand, '2b: B heading already in view').toBe(true)
    expect(await dispatchClick(`todoer:${chatId}`), '2b: click dispatched').toEqual({ count: 1 })
    await expect.poll(() => swNotifs(`todoer:${chatId}`), { timeout: 10_000 }).toEqual([])
    await expect.poll(() => pendingCount(), { timeout: 10_000 }).toBe(0)
    await waitFocusOwner(b, a, '2b: ordinary click (no scroll)')
    await assertFocusOwner(b, a, '2b: ordinary click (no scroll)')
    expect(await b.evaluate(() => document.activeElement?.id ?? ''), '2b: notification open did not restore unrelated MindBox caret').not.toBe('textarea-mindbox')
    expect(Math.abs((await targetState(b, chatId))!.scrollTop - pre2b.scrollTop), '2b: B did not scroll').toBeLessThanOrEqual(1)

    // 2c. Ordinary click while B lacks document.hasFocus() at ack time (focus emulation off):
    //     SW calls WindowClient.focus() on B AFTER ack; in headless Chromium a synthetic NotificationEvent
    //     lacks OS gesture so WindowClient.focus() declines, and bringToFront() completes the focus transition.
    const [cdpA, cdpB] = await Promise.all([context.newCDPSession(a), context.newCDPSession(b)])
    await Promise.all([
      cdpA.send('Emulation.setFocusEmulationEnabled', { enabled: false }),
      cdpB.send('Emulation.setFocusEmulationEnabled', { enabled: false }),
    ])
    await b.bringToFront()
    await focusPage(a, b)
    await expect.poll(async () => [(await readState(a)).hasFocus, (await readState(b)).hasFocus], { timeout: 10_000 }).toEqual([true, false])
    const clientBId = await sw.evaluate(async () => {
      const g = globalThis as any
      const wins = await g.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const bWin = wins.find((w: any) => !w.focused)
      g.__swFocusedIds = []
      const origFocus = g.WindowClient.prototype.focus
      g.WindowClient.prototype.focus = function (...args: unknown[]) {
        g.__swFocusedIds.push(this.id)
        return origFocus.apply(this, args)
      }
      return bWin?.id ?? null
    })
    expect(clientBId, '2c: B client id').toBeTruthy()
    await emitReply('Third reply while B lacks document.hasFocus().')
    await resetTrace()
    expect(await dispatchClick(`todoer:${chatId}`), '2c: click dispatched').toEqual({ count: 1 })
    await expect.poll(() => swNotifs(`todoer:${chatId}`), { timeout: 10_000 }).toEqual([])
    await expect.poll(() => pendingCount(), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => sw.evaluate(() => [...((globalThis as any).__swFocusedIds as string[])]), { timeout: 5_000 }).toEqual([clientBId])
    // Before B actually comes to front, B lacks document.hasFocus() and must NOT prematurely claim app focus;
    // unrelated focusin/blur events must not consume the armed pending request either.
    await b.evaluate(() => {
      window.dispatchEvent(new Event('focusin'))
      window.dispatchEvent(new Event('blur'))
    })
    const preFrontB = await readState(b)
    expect(preFrontB.hasFocus, '2c: B still lacks document.hasFocus() before bringToFront').toBe(false)
    expect(preFrontB.appFocused, '2c: B stays unfocused while still behind').toBe(false)
    // Complete the OS window focus that a trusted WindowClient.focus() performs.
    await b.bringToFront()
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: '2c: B took app focus after SW WindowClient.focus()', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, '2c: ordinary click (deferred until document focus)')
    const trace2c = await readTrace()
    const ackIdx = trace2c.findIndex(e => e.kind === 'ack')
    const focusIdx = trace2c.findIndex((e, i) => i > ackIdx && e.kind === 'window.focus')
    expect(ackIdx, '2c: ack recorded').toBeGreaterThanOrEqual(0)
    expect(trace2c[ackIdx]!.hasFocus, '2c: B lacked document.hasFocus() at ack time').toBe(false)
    expect(focusIdx, '2c: window.focus arrived after ack').toBeGreaterThan(ackIdx)
    expect(trace2c[focusIdx]!.hasFocus, '2c: B had document.hasFocus() at window.focus').toBe(true)

    // Re-enable focus emulation (both docs focused) so 2d's negative checks hold document.hasFocus() true on B.
    await Promise.all([
      cdpA.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
      cdpB.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ])

    // 2d. Discovery query and quiet `bell` action leave focus on A and mindpage_focus_index unchanged.
    await focusPage(a, b)
    await emitReply('Fourth reply for query and quiet bell check.')
    await expect.poll(() => swNotifs(`todoer:${chatId}`).then(l => l[0]?.actions ?? []), { timeout: 10_000 }).toContain('bell')
    await expect(mainWidget(a).locator('.list-item-container[data-waits="reply"]')).toHaveCount(1, { timeout: 10_000 })
    const pre2dIndex = (await readState(a)).focusIndexLS

    const queryStatus = await sw.evaluate(async ({ saved, cid }) => {
      const g = globalThis as any
      const wins = await g.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const targetWin = wins.find((w: any) => w.id === cid) ?? wins[0]
      const qid = 'nf-query-1'
      const answered = new Promise<{ showing: boolean; canHandle: boolean }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('query timed out')), 5000)
        const onMsg = (ev: any) => {
          if (ev.data?.type === 'mindpage:notificationclick:status' && ev.data?.id === qid) {
            clearTimeout(timer)
            g.removeEventListener('message', onMsg)
            resolve({ showing: !!ev.data.showing, canHandle: !!ev.data.canHandle })
          }
        }
        g.addEventListener('message', onMsg)
      })
      targetWin.postMessage({ type: 'mindpage:notificationclick:query', id: qid, tag: `todoer:${saved}`, data: { source: 'todoer', item: saved } })
      return answered
    }, { saved: chatId, cid: clientBId })
    expect(queryStatus, '2d: discovery query answered').toEqual({ showing: true, canHandle: true })
    await assertFocusOwner(a, b, '2d: discovery query keeps focus on A', pre2dIndex)

    expect(await dispatchClick(`todoer:${chatId}`, 'bell'), '2d: quiet bell dispatched').toEqual({ count: 1 })
    await expect.poll(() => swNotifs(`todoer:${chatId}`), { timeout: 10_000 }).toEqual([])
    await expect(mainWidget(a).locator('.list-item-container[data-waits="reply"]')).toHaveCount(0, { timeout: 15_000 })
    await assertFocusOwner(a, b, '2d: quiet bell action keeps focus on A', pre2dIndex)

    // 2e. Snooze action opens picker in showing window B and gives B app focus without restoring unrelated remembered editor.
    await b.evaluate(() => void (window as any).MindBox.set('#nf_open_todo'))
    await expect.poll(async () => (await targetState(b, todoId))?.inBand, { timeout: 10_000 }).toBe(true)
    await focusPage(b, a)
    await b.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
    expect(await b.evaluate(() => document.activeElement?.id), '2e: B remembered MindBox before loss').toBe('textarea-mindbox')
    await focusPage(a, b)
    await a.evaluate(() => (window as any)._item('#todoer').eval("_snooze(_item('#nf_open_todo', true), { time: Date.now() + 500, notify: true })"))
    await expect
      .poll(() => a.evaluate(id => ((window as any)._item('#todoer', true)?.store?.snooze_seen?.[(window as any)._item('id:' + id, true)?.id ?? ''] ?? 0) > 0, todoId), { timeout: 10_000 })
      .toBe(true)
    await a.evaluate(() => (window as any)._item('#todoer').eval('_start_sweep()'))
    await expect.poll(() => swNotifs(`todoer:${todoId}`).then(l => l[0]?.actions ?? []), { timeout: 20_000 }).toContain('snooze')
    await expect
      .poll(() => b.evaluate(() => { const td = (window as any)._item('#nf_open_todo', true)?._global_store?._todoer; return !!td && td.snoozed === 0 && td.notify === true && td.snooze_count === 1 }), { timeout: 15_000 })
      .toBe(true)
    expect(await dispatchClick(`todoer:${todoId}`, 'snooze'), '2e: snooze dispatched').toEqual({ count: 1 })
    await expect(b.locator('.snooze-modal'), '2e: snooze picker opened in B').toBeVisible({ timeout: 10_000 })
    await waitFocusOwner(b, a, '2e: snooze action focuses B')
    await assertFocusOwner(b, a, '2e: snooze action focuses B')
    expect(await b.evaluate(() => document.activeElement?.id ?? ''), '2e: snooze open did not restore unrelated MindBox caret').not.toBe('textarea-mindbox')
    await b.evaluate(() => (window as any)._modal_close?.())
    await expect(b.locator('.snooze-modal')).toBeHidden({ timeout: 5_000 })

    // 2f. Page-owned fallback `_notify_click` on unfocused B takes app focus.
    await focusPage(a, b)
    const fallbackOk = await b.evaluate(saved => (window as any)._item('#todoer').eval(`_notify_click(_item('id:${saved}', true).id)`), chatId)
    expect(fallbackOk, '2f: _notify_click accepted').toBe(true)
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: '2f: B took app focus on _notify_click', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, '2f: page-owned _notify_click focuses B')

    expect(pageErrors, 'no page errors').toEqual([])
  } catch (err) {
    failed = true
    throw err
  } finally {
    try {
      await swBrowser.close()
    } catch (closeErr) {
      if (!failed) throw closeErr
    }
  }
})


test('on a phone, trusted press, key, dictation and wheel take focus while scripted presses and code element focus stay local', async ({
  browser,
}) => {
  const context = await browser.newContext(IPHONE_CTX)
  await initPhoneContext(context, USER_PRESS)
  const a = await context.newPage()
  const b = await context.newPage()
  const pageErrors: string[] = []
  a.on('pageerror', err => void pageErrors.push(`A: ${err.message}`))
  b.on('pageerror', err => void pageErrors.push(`B: ${err.message}`))

  try {
    await loadUser(a, USER_PRESS)
    await loaded(a)
    await a.evaluate(() => {
      for (let i = 1; i <= 14; i++)
        (window as any)._create(`#nf_press_fill_${i}\n${`Scroll filler paragraph ${i}. `.repeat(12)}`)
    })
    await allSaved(a)
    await a.evaluate(() => {
      ;(window as any)._create('#nf_press_2\nSecond press item body.')
      ;(window as any)._create('#nf_press_1\nFirst press item body.')
    })
    await allSaved(a)
    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await b.locator('.toggle.show').first().tap()
    await expect
      .poll(
        () =>
          b.evaluate(() => {
            const it1 = (window as any)._item('#nf_press_1', true)
            const it2 = (window as any)._item('#nf_press_2', true)
            return {
              has1: !!it1,
              has2: !!it2,
              hasC1: !!it1?.elem?.querySelector('.container'),
              hasM2: !!it2?.elem?.querySelector('mark.label'),
            }
          }),
        { timeout: 10_000 },
      )
      .toEqual({ has1: true, has2: true, hasC1: true, hasM2: true })

    // 3a. Real tap in B takes app focus.
    await focusPage(a, b)
    await b.bringToFront()
    await b.locator('.status').tap()
    await waitFocusOwner(b, a, '3a: real tap in B')
    await assertFocusOwner(b, a, '3a: real tap in B')

    // 3b. Real key in B takes app focus while Meta+Backquote stays ignored (external keyboard switching).
    await focusPage(a, b)
    const idx3b = (await readState(a)).focusIndexLS
    await b.bringToFront()
    await b.keyboard.press('Meta+Backquote')
    await settleFrames(b)
    await assertFocusOwner(a, b, '3b-i: Meta+Backquote leaves focus on A', idx3b)
    await b.keyboard.press('Shift')
    await waitFocusOwner(b, a, '3b-ii: real Shift key in B')
    await assertFocusOwner(b, a, '3b-ii: real Shift key in B')
    await focusPage(a, b)
    await b.bringToFront()
    await b.keyboard.press('ArrowRight')
    await waitFocusOwner(b, a, '3b-iii: real ArrowRight key in B')
    await assertFocusOwner(b, a, '3b-iii: real ArrowRight key in B')

    // 3c-i. Scripted bubbling presses & tag mousedown in B do NOT take app focus.
    await focusPage(a, b)
    const idx3c1 = (await readState(a)).focusIndexLS
    const tagFound = await b.evaluate(() => {
      window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      window.dispatchEvent(new Event('touchstart', { bubbles: true }))
      window.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', bubbles: true }))
      const id2 = (window as any)._item('#nf_press_2', true)?.id
      const mark = document.querySelector(`#super-container-${id2} mark.label`)
      if (mark) mark.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      return !!mark
    })
    expect(tagFound, '3c-i: #nf_press_2 tag mark rendered').toBe(true)
    await settleFrames(b)
    await assertFocusOwner(a, b, '3c-i: scripted bubbling presses & tag mousedown keep focus on A', idx3c1)

    // Clear MindBox and ensure #nf_press_1 is expanded after 3c-i's tag click.
    await b.evaluate(() => {
      const clearBtn = document.querySelector('.header .button.clear') as HTMLElement | null
      clearBtn?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
    await expect.poll(() => b.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement)?.value ?? ''), { timeout: 5_000 }).toBe('')
    if (await b.locator('.toggle.show').first().isVisible()) await b.locator('.toggle.show').first().tap()
    await expect
      .poll(() => b.evaluate(() => !!(window as any)._item('#nf_press_1', true)?.elem?.querySelector('.container')), {
        timeout: 5_000,
      })
      .toBe(true)

    // 3c-ii. Non-bubbling todoer.js / updater.js scripted press opens editor in B WITHOUT taking app focus.
    await focusPage(a, b)
    const idx3c2 = (await readState(a)).focusIndexLS
    const containerFound = await b.evaluate(() => {
      const id1 = (window as any)._item('#nf_press_1', true)?.id
      const container = document.querySelector(`#super-container-${id1} .container`)
      if (!container) return false
      container.dispatchEvent(new Event('mousedown'))
      container.dispatchEvent(new Event('click'))
      return true
    })
    expect(containerFound, '3c-ii: #nf_press_1 container rendered').toBe(true)
    await expect
      .poll(
        () =>
          b.evaluate(() => {
            const id1 = (window as any)._item('#nf_press_1', true)?.id
            const ta = document.querySelector(`#super-container-${id1} textarea`) as HTMLTextAreaElement | null
            return !!ta && document.activeElement === ta
          }),
        { message: '3c-ii: scripted press opened item editor in B', timeout: 5_000 },
      )
      .toBe(true)
    await settleFrames(b)
    await assertFocusOwner(a, b, '3c-ii: scripted todoer/updater press keeps focus on A', idx3c2)

    // 3d. Direct element .focus() by code in B (item textarea and MindBox) does NOT take app focus.
    await focusPage(a, b)
    const idx3d1 = (await readState(a)).focusIndexLS
    const itemTaActive = await b.evaluate(() => {
      const id1 = (window as any)._item('#nf_press_1', true)?.id
      const ta = document.querySelector(`#super-container-${id1} textarea`) as HTMLTextAreaElement | null
      ta?.focus()
      return !!ta && document.activeElement === ta
    })
    expect(itemTaActive, '3d-i: item textarea received element focus').toBe(true)
    await settleFrames(b)
    await assertFocusOwner(a, b, '3d-i: item textarea.focus() keeps focus on A', idx3d1)

    await focusPage(a, b)
    const idx3d2 = (await readState(a)).focusIndexLS
    const boxActive = await b.evaluate(() => {
      const box = document.getElementById('textarea-mindbox') as HTMLTextAreaElement | null
      box?.focus()
      return document.activeElement === box
    })
    expect(boxActive, '3d-ii: MindBox textarea received element focus').toBe(true)
    await settleFrames(b)
    await assertFocusOwner(a, b, '3d-ii: MindBox textarea.focus() keeps focus on A', idx3d2)

    // 3e-i. Text inserted without keydown (as dictation does) on a plain focused input takes app focus.
    await focusPage(a, b)
    await b.evaluate(() => {
      const input = document.createElement('input')
      input.id = 'nf-dictation-probe'
      input.type = 'text'
      document.body.appendChild(input)
      input.focus()
      ;(window as any).__nfKeyDownCount = 0
      ;(window as any).__nfKeyDownCounter = () => {
        ;(window as any).__nfKeyDownCount++
      }
      window.addEventListener('keydown', (window as any).__nfKeyDownCounter, { capture: true })
    })
    expect((await readState(b)).appFocused, '3e-i: B starts unfocused with plain input focused').toBe(false)
    await b.bringToFront()
    await b.keyboard.insertText('dictated probe')
    await settleFrames(b)
    const probeRes = await b.evaluate(() => {
      window.removeEventListener('keydown', (window as any).__nfKeyDownCounter, { capture: true })
      const el = document.getElementById('nf-dictation-probe') as HTMLInputElement | null
      const val = el?.value ?? ''
      el?.remove()
      return { val, keydowns: (window as any).__nfKeyDownCount as number }
    })
    expect(probeRes.keydowns, '3e-i: insertText fired zero keydowns').toBe(0)
    expect(probeRes.val, '3e-i: text landed in input').toBe('dictated probe')
    await assertFocusOwner(b, a, '3e-i: dictation text input without keydown takes focus')

    // 3e-ii. Text inserted without keydown into MindBox (element-focused by code while B unfocused) takes app focus.
    await focusPage(a, b)
    await b.evaluate(() => {
      const box = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      box.focus()
      ;(window as any).__nfKeyDownCount = 0
      window.addEventListener('keydown', (window as any).__nfKeyDownCounter, { capture: true })
    })
    await b.bringToFront()
    await b.keyboard.insertText('#nf_press_2')
    await settleFrames(b)
    const boxDictRes = await b.evaluate(() => {
      window.removeEventListener('keydown', (window as any).__nfKeyDownCounter, { capture: true })
      const box = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      return { val: box.value, keydowns: (window as any).__nfKeyDownCount as number }
    })
    expect(boxDictRes.keydowns, '3e-ii: insertText into MindBox fired zero keydowns').toBe(0)
    expect(boxDictRes.val, '3e-ii: text landed in MindBox').toContain('#nf_press_2')
    await assertFocusOwner(b, a, '3e-ii: dictation into MindBox without keydown takes focus')
    await b.evaluate(() => {
      const clearBtn = document.querySelector('.header .button.clear') as HTMLElement | null
      clearBtn?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })

    // Re-expand items if clearing MindBox collapsed them so B is scrollable for 3f.
    if (await b.locator('.toggle.show').first().isVisible()) await b.locator('.toggle.show').first().tap()

    // 3f. Synthetic wheel + scroll keeps focus on A, while real wheel in B takes focus.
    await focusPage(a, b)
    await b.evaluate(() => {
      const scroller = (window as any)._scroller?.() ?? document.body
      scroller.scrollTop = 300
      ;(window as any).__nfScrollSetupAt = Date.now()
    })
    await expect
      .poll(() => b.evaluate(() => Date.now() - ((window as any).__nfScrollSetupAt as number) > 300 && performance.now() > 1100), {
        timeout: 5_000,
      })
      .toBe(true)
    const [pre3fA, pre3fB] = await Promise.all([readState(a), readState(b)])
    await armDownwardScroll(b, pre3fB.scrollTop)
    await b.evaluate(() => {
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 60 }))
      const scroller = (window as any)._scroller?.() ?? document.body
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 40)
    })
    await waitDownwardScroll(b)
    await assertFocusOwner(a, b, '3f-i: synthetic wheel + scroll keeps focus on A', pre3fA.focusIndexLS)

    const preRealWheelTop = (await readState(b)).scrollTop
    await b.bringToFront()
    await b.mouse.move(200, 400)
    await b.mouse.wheel(0, 120)
    await expect.poll(async () => (await readState(b)).scrollTop, { message: '3f-ii: real wheel moved B', timeout: 5_000 }).toBeGreaterThan(preRealWheelTop + 20)
    await waitFocusOwner(b, a, '3f-ii: real wheel takes focus on B')
    await assertFocusOwner(b, a, '3f-ii: real wheel takes focus on B')

    // 3g. Explicit claim reconciles stale focused state before a delayed storage event arrives.
    await focusPage(b, a)
    const reconcile = await b.evaluate(() => {
      const bumped = (parseInt(localStorage.getItem('mindpage_focus_index') || '0') || 0) + 1
      localStorage.setItem('mindpage_focus_index', String(bumped))
      ;(window as any)._focus()
      const afterClaim = parseInt(localStorage.getItem('mindpage_focus_index') || '0') || 0
      window.dispatchEvent(new Event('storage'))
      return { bumped, afterClaim, appFocused: !!(window as any)._focused }
    })
    expect(reconcile.afterClaim, '3g: explicit claim advanced mindpage_focus_index past stale value').toBeGreaterThan(reconcile.bumped)
    expect(reconcile.appFocused, '3g: B stayed focused after delayed storage event').toBe(true)

    // 3h. Stale-focused scroll after a bottom wheel must NOT overwrite a newer stored index before delayed storage arrives.
    await focusPage(b, a)
    const bottomTop = await b.evaluate(() => {
      const scroller = (window as any)._scroller?.() ?? document.body
      scroller.scrollTop = scroller.scrollHeight
      ;(window as any).__nf3hSetupAt = Date.now()
      return scroller.scrollTop
    })
    expect(bottomTop, '3h: B scrolled to a non-zero bottom position').toBeGreaterThan(100)
    await expect
      .poll(() => b.evaluate(() => Date.now() - ((window as any).__nf3hSetupAt as number) > 300), {
        message: '3h: pause past 250 ms scroll-throttle window before bottom wheel',
        timeout: 5_000,
      })
      .toBe(true)
    await b.evaluate(() => {
      const scroller = (window as any)._scroller?.() ?? document.body
      ;(window as any).__nf3hScrollDuringWheel = 0
      const onScroll = () => {
        ;(window as any).__nf3hScrollDuringWheel++
      }
      ;(window as any).__nf3hWheelPromise = new Promise<boolean>(resolve => {
        const timer = setTimeout(() => {
          window.removeEventListener('wheel', onWheel, { capture: true })
          resolve(false)
        }, 3000)
        const onWheel = (ev: WheelEvent) => {
          if (!ev.isTrusted) return
          clearTimeout(timer)
          window.removeEventListener('wheel', onWheel, { capture: true })
          resolve(true)
        }
        window.addEventListener('wheel', onWheel, { capture: true, passive: true })
      })
      ;(window as any).__nf3hScrollCleanup = () => scroller.removeEventListener('scroll', onScroll)
      scroller.addEventListener('scroll', onScroll, { passive: true })
    })
    await b.bringToFront()
    await b.mouse.move(200, 400)
    await b.mouse.wheel(0, 120)
    const wheelCheck = await b.evaluate(async () => {
      const trusted = await ((window as any).__nf3hWheelPromise as Promise<boolean>)
      ;(window as any).__nf3hScrollCleanup?.()
      const scroller = (window as any)._scroller?.() ?? document.body
      return {
        trusted,
        scrolls: (window as any).__nf3hScrollDuringWheel as number,
        top: scroller.scrollTop,
      }
    })
    expect(wheelCheck.trusted, '3h: bottom wheel arrived trusted').toBe(true)
    expect(wheelCheck.scrolls, '3h: bottom wheel stamped input without moving outer scroller').toBe(0)
    await armDownwardScroll(b, wheelCheck.top)
    const bumped3h = await b.evaluate(() => {
      const scroller = (window as any)._scroller?.() ?? document.body
      const bumped = (parseInt(localStorage.getItem('mindpage_focus_index') || '0') || 0) + 1
      localStorage.setItem('mindpage_focus_index', String(bumped))
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 80)
      return bumped
    })
    await waitDownwardScroll(b)
    const after3h = await b.evaluate(() => {
      const afterScroll = parseInt(localStorage.getItem('mindpage_focus_index') || '0') || 0
      window.dispatchEvent(new Event('storage'))
      return { afterScroll, appFocused: !!(window as any)._focused }
    })
    expect(after3h.afterScroll, '3h: queued scroll in stale-focused B must not overwrite newer stored index').toBe(bumped3h)
    expect(after3h.appFocused, '3h: delayed storage demotes B so A keeps focus').toBe(false)

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await context.close()
  }
})

test('cold start and link open keep focus on a phone while passive reloads of an unfocused window leave focus where it was', async ({
  browser,
}) => {
  const context = await browser.newContext(IPHONE_CTX)
  await initPhoneContext(context, USER_START)
  const preSeeded = Date.now() - 10_000
  await context.addInitScript(seed => {
    if (!location.protocol.startsWith('http')) return
    if (!localStorage.getItem('mindpage_focus_index')) localStorage.setItem('mindpage_focus_index', String(seed))
  }, preSeeded)
  const a = await context.newPage()
  const b = await context.newPage()
  await installDeferredProbe(b)
  const pageErrors: string[] = []
  a.on('pageerror', err => void pageErrors.push(`A: ${err.message}`))
  b.on('pageerror', err => void pageErrors.push(`B: ${err.message}`))

  try {
    // 4a. Sole cold start (even with pre-existing stored focus index) and system-opened link keep focus.
    await loadUser(a, USER_START)
    await loaded(a)
    expect((await readState(a)).appFocused, '4a-i: sole cold start takes focus').toBe(true)
    expect(Number((await readState(a)).focusIndexLS), '4a-i: cold start advanced stored index').toBeGreaterThan(preSeeded)

    await a.evaluate(() => void (window as any)._create('#nf_start_1\nStartup focus item.'))
    await allSaved(a)

    const baseUrl = a.url().replace(/[?#].*$/, '')
    await b.goto(`${baseUrl}#nf_start_1`)
    await loaded(b)
    await assertFocusOwner(b, a, '4a-ii: system-opened link takes focus')

    // 4b. Passive reload #1: page-cache restore (persisted pageshow) on unfocused B leaves focus on A.
    await focusPage(a, b)
    const idx4b = (await readState(a)).focusIndexLS
    const load4b = b.waitForEvent('load', { timeout: 20_000 })
    await b.evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))).catch(() => {})
    await load4b
    await loaded(b)
    expect(await b.evaluate(() => (window as any)._restored_reload_at), '4b: restore reload stamp set').toBeGreaterThan(0)
    await assertFocusOwner(a, b, '4b: page-cache restore reload of unfocused B keeps focus on A', idx4b)

    // 4c. Passive reload #2: resume probe timeout on unfocused B leaves focus on A.
    await focusPage(a, b)
    const idx4c = (await readState(a)).focusIndexLS
    const load4c = b.waitForEvent('load', { timeout: 20_000 })
    await b
      .evaluate(() => {
        ;(window as any)._probe_timeout_ms = 200
        ;(window as any).__e2e_defer_probe = true
        void (window as any)._probe_liveness(1_830_000)
      })
      .catch(() => {})
    await load4c
    await loaded(b)
    expect(await b.evaluate(() => (window as any)._probe_reload_at), '4c: probe reload stamp set').toBeGreaterThan(0)
    await assertFocusOwner(a, b, '4c: resume probe reload of unfocused B keeps focus on A', idx4c)

    // 4d-i. Reader-initiated reload (window._reload) on unfocused B takes focus.
    await focusPage(a, b)
    const load4d1 = b.waitForEvent('load', { timeout: 20_000 })
    await b.evaluate(() => void (window as any)._reload()).catch(() => {})
    await load4d1
    await loaded(b)
    await assertFocusOwner(b, a, '4d-i: reader-initiated _reload takes focus')

    // 4d-ii. Passive reload of already-focused B keeps focus on B when nobody else claimed meanwhile.
    const load4d2 = b.waitForEvent('load', { timeout: 20_000 })
    await b.evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))).catch(() => {})
    await load4d2
    await loaded(b)
    await assertFocusOwner(b, a, '4d-ii: passive reload of focused B keeps focus')

    // 4e. Passive reload #3: external auth transition reload on unfocused B (finishing after A reloads) leaves focus on A.
    // Clear B's top box first (after its launch fragment has settled): any non-whitespace text in the top box holds back automatic reload on departure.
    await expect.poll(() => b.evaluate(() => !!(window as any)._launch_fragment_done), { timeout: 10_000 }).toBe(true)
    await b.evaluate(() => {
      const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      el.value = ''
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await expect
      .poll(() => b.evaluate(() => [(document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value, (window as any)._mindboxApplied]), {
        timeout: 5_000,
      })
      .toEqual(['', ''])
    await a.evaluate(() => {
      location.hash = '#nf_start_1'
    })
    await focusPage(a, b)
    let releaseB!: () => void
    const bHold = new Promise<void>(r => {
      releaseB = r
    })
    let signalBReload!: () => void
    const bReloadSeen = new Promise<void>(r => {
      signalBReload = r
    })
    let heldOnce = false
    const holdRoute = async (route: any) => {
      if (!heldOnce && route.request().resourceType() === 'document') {
        heldOnce = true
        signalBReload()
        await bHold
      }
      await route.continue()
    }
    await b.route('**/*', holdRoute)
    try {
      const loadA = a.waitForEvent('load', { timeout: 20_000 })
      const loadB = b.waitForEvent('load', { timeout: 20_000 })
      await a.evaluate(() => void (window as any)._create('/_signout', { command: true })).catch(() => {})
      await bReloadSeen
      await loadA
      await waitForApp(a)
      await expect.poll(() => a.evaluate(() => (window as any)._focused), { message: '4e: A focused after /_signout reload', timeout: 10_000 }).toBe(true)
      const idx4e = (await readState(a)).focusIndexLS
      releaseB()
      await loadB
      await waitForApp(b)
      await assertFocusOwner(a, b, '4e: external auth reload of unfocused B keeps focus on A', idx4e)
    } finally {
      releaseB()
      await b.unroute('**/*', holdRoute).catch(() => {})
    }

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await context.close()
  }
})


test('a window with text in its top box asks instead of auto-reloading when sign-in ends in another window, and Later keeps the text', async ({
  browser,
}) => {
  const context = await browser.newContext(IPHONE_CTX)
  await initPhoneContext(context, USER_TOPBOX)
  const a = await context.newPage()
  const b = await context.newPage()
  const pageErrors: string[] = []
  a.on('pageerror', err => void pageErrors.push(`A: ${err.message}`))
  b.on('pageerror', err => void pageErrors.push(`B: ${err.message}`))
  try {
    await loadUser(a, USER_TOPBOX)
    await loaded(a)
    await a.evaluate(() => void (window as any)._create('#nf_box_1\nTop-box departure guard item.'))
    await allSaved(a)

    const baseUrl = a.url().replace(/[?#].*$/, '')
    await b.goto(`${baseUrl}#nf_box_1`)
    await loaded(b)
    await expect(b.locator('#textarea-mindbox'), 'B top box holds the address tag before peer sign-out').toHaveValue('#nf_box_1 ')

    let bLoaded = false
    b.on('load', () => {
      bLoaded = true
    })
    await a.evaluate(() => (window as any).firebase.auth.getAuth((window as any).firebase).signOut())

    const modal = b.locator('.background.visible .modal')
    await expect
      .poll(
        async () => {
          if (bLoaded) return 'reloaded'
          if (await modal.isVisible().catch(() => false)) {
            const txt = (await modal.textContent().catch(() => '')) ?? ''
            if (txt.includes('Your sign-in ended in this window')) return 'prompt'
          }
          return 'waiting'
        },
        { message: 'peer sign-out reaches recovery prompt or reload on B', timeout: 10_000 },
      )
      .not.toBe('waiting')

    expect(bLoaded, 'window with text in top box did not auto-reload').toBe(false)
    await expect(modal, 'non-destructive recovery prompt opens on B').toContainText('Your sign-in ended in this window')
    await b.locator('.modal .button.cancel', { hasText: /^Later$/ }).click()
    await expect(b.locator('.background.visible'), 'Later closes recovery prompt').toBeHidden({ timeout: 5_000 })
    expect(bLoaded, 'Later leaves B on the current document').toBe(false)
    await expect(b.locator('#textarea-mindbox'), 'Later keeps top-box text accessible').toHaveValue('#nf_box_1 ')
    await expect(b.locator('.pagehide-note'), 'recovery sign stays reachable after Later').toContainText('Sign-in ended')
    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await context.close()
  }
})

test('on a desktop, Meta+Alt+ArrowUp and synthetic wheel scrolling still refresh _focus_time while programmatic scroll stays quiet', async ({
  browser,
}) => {
  await cleanupUser(USER_DESKTOP.uid)
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await context.addInitScript(
    ([token, sec]) => {
      if (!location.protocol.startsWith('http')) return
      localStorage.setItem('mindpage_github_token', token)
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
    },
    [FAKE_GITHUB_TOKEN, secretFor(USER_DESKTOP, PHRASE)] as const,
  )
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))
  try {
    expect(await interceptMindItems(page), 'intercept mind.items on desktop page').toBe(true)
    await isolateEmulatorWebChannelPosts(page)
    await loadUser(page, USER_DESKTOP)
    await loaded(page)
    await page.evaluate(() => {
      for (let i = 1; i <= 14; i++) (window as any)._create(`#nf_desk_${i}\nline 1\nline 2\nline 3\nline 4\nline 5`)
    })
    await allSaved(page)
    await expect
      .poll(() => page.evaluate(() => document.body.scrollHeight - window.innerHeight), {
        message: 'desktop page is scrollable',
        timeout: 15_000,
      })
      .toBeGreaterThan(400)

    const headerTop = await page.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      const h = document.querySelector('.header') as HTMLElement | null
      const top = Math.round(h?.offsetTop ?? 0)
      document.body.scrollTop = top + 400
      return top
    })
    await page.waitForTimeout(1150)

    // 5a. Programmatic scroll without scroll input stays quiet on desktop.
    const t0 = await page.evaluate(() => (window as any)._focus_time as number)
    await page.waitForTimeout(40)
    await page.evaluate(() => {
      document.body.scrollTop += 100
    })
    await page.waitForTimeout(350)
    expect(await page.evaluate(() => (window as any)._focus_time), '5a: programmatic scroll leaves desktop _focus_time unchanged').toBe(t0)

    // 5b. Meta+Alt+ArrowUp (scrollToTopWithHistory) refreshes _focus_time on desktop even though metaKey is set.
    const topBefore5b = await page.evaluate(() => Math.round(document.body.scrollTop))
    expect(topBefore5b, '5b: page starts scrolled below header').toBeGreaterThan(headerTop + 200)
    await page.keyboard.press('Meta+Alt+ArrowUp')
    await expect
      .poll(() => page.evaluate(() => Math.round(document.body.scrollTop)), {
        message: '5b: Meta+Alt+ArrowUp scrolled back to header',
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(headerTop + 20)
    await expect
      .poll(() => page.evaluate(() => (window as any)._focus_time as number), {
        message: '5b: desktop Meta+Alt+ArrowUp scroll refreshes _focus_time',
        timeout: 3_000,
      })
      .toBeGreaterThan(t0)

    // 5c. Synthetic wheel + scroll still refreshes _focus_time on desktop (matching master).
    await page.waitForTimeout(350)
    const t1 = await page.evaluate(() => (window as any)._focus_time as number)
    await page.waitForTimeout(40)
    await page.evaluate(() => {
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }))
      document.body.scrollTop += 140
    })
    await expect
      .poll(() => page.evaluate(() => (window as any)._focus_time as number), {
        message: '5c: desktop synthetic wheel scroll refreshes _focus_time',
        timeout: 3_000,
      })
      .toBeGreaterThan(t1)

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await context.close()
  }
})
