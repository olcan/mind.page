import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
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

async function loaded(p: Page) {
  await waitForApp(p)
  await expect.poll(() => p.evaluate(() => (window as any)._server_confirmed), { timeout: 30_000 }).toBe(true)
}

async function initPhoneContext(context: BrowserContext, user: TestUser) {
  await context.addInitScript(
    ([token, sec]) => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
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
})
test.afterAll(async () => {
  await cleanupUser(USER_SCROLL.uid)
  await cleanupUser(USER_OPEN.uid)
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

    // 2. Controlled-time pre-loss input: wheel on B before loss, confirm loss, local passive scroll 50 ms later stays unfocused.
    await focusPage(b, a)
    await b.evaluate(() => {
      const origNow = Date.now.bind(Date)
      ;(window as any).__nfOrigNow = origNow
      ;(window as any).__nfClock = origNow() + 2000
      Date.now = () => (window as any).__nfClock as number
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 60 }))
    })
    try {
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

test('accepting a notification open gives the showing iOS window app focus while queries and quiet actions keep focus unchanged', async ({
  context: laneContext,
}, testInfo) => {
  const swBrowser = await chromium.launch({ channel: 'chromium', args: OFFLINE_BROWSER_ARGS })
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

    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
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
    expect((await readTrace()).find(e => e.kind === 'ack')?.hasFocus, '2a: B doc had focus at ack').toBe(true)

    // 2b. Ordinary click, target heading ALREADY in view (no scroll -> still gives B app focus).
    await focusPage(a, b)
    await emitReply('Second reply while B heading is already in view.')
    const pre2b = (await targetState(b, chatId))!
    expect(pre2b.inBand, '2b: B heading already in view').toBe(true)
    expect(await dispatchClick(`todoer:${chatId}`), '2b: click dispatched').toEqual({ count: 1 })
    await expect.poll(() => swNotifs(`todoer:${chatId}`), { timeout: 10_000 }).toEqual([])
    await expect.poll(() => pendingCount(), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: '2b: B took app focus without scroll', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, '2b: ordinary click (no scroll)')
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
    // Before B actually comes to front, B lacks document.hasFocus() and must NOT prematurely claim app focus.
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

    // 2e. Snooze action opens picker in showing window B and gives B app focus.
    await b.evaluate(() => void (window as any).MindBox.set('#nf_open_todo'))
    await expect.poll(async () => (await targetState(b, todoId))?.inBand, { timeout: 10_000 }).toBe(true)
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
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: '2e: B took app focus on snooze open', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, '2e: snooze action focuses B')
    await b.evaluate(() => (window as any)._modal_close?.())
    await expect(b.locator('.snooze-modal')).toBeHidden({ timeout: 5_000 })

    // 2f. Page-owned fallback `_notify_click` on unfocused B takes app focus.
    await focusPage(a, b)
    const fallbackOk = await b.evaluate(saved => (window as any)._item('#todoer').eval(`_notify_click(_item('id:${saved}', true).id)`), chatId)
    expect(fallbackOk, '2f: _notify_click accepted').toBe(true)
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: '2f: B took app focus on _notify_click', timeout: 5_000 }).toBe(true)
    await assertFocusOwner(b, a, '2f: page-owned _notify_click focuses B')

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await swBrowser.close()
  }
})
