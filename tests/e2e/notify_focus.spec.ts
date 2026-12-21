import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { decryptWithSecret, encryptWithSecret } from '../../src/crypto.js'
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
test.setTimeout(240_000)

const USER: TestUser = {
  uid: 'notify_focus_e2e',
  displayName: 'Notify Focus Test',
  email: 'notify_focus@e2e.test',
}
const PHRASE = 'notify focus phrase'
const SECRET = secretFor(USER, PHRASE)
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const RECORD_OUT =
  process.env.RECORD_NOTIFY_FOCUS === '1'
    ? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../tmp/gates/notify_focus_recording2.json')
    : null

type RecEvent = {
  win: string
  t: number
  perf: number
  kind: string
  hasFocus: boolean
  appFocused: boolean | null
  [k: string]: unknown
}

async function cleanup() {
  const db = firestore()
  const docs = (await db.collection('items').where('user', '==', USER.uid).get()).docs
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch()
    for (const d of docs.slice(i, i + 400)) batch.delete(d.ref)
    await batch.commit()
  }
  const insts = (await db.collection('instances').where('user', '==', USER.uid).get()).docs
  for (let i = 0; i < insts.length; i += 400) {
    const batch = db.batch()
    for (const d of insts.slice(i, i + 400)) batch.delete(d.ref)
    await batch.commit()
  }
  await db.collection('users').doc(USER.uid).delete()
}

async function writeStore(id: string, name: string, item: unknown) {
  const time = Date.now()
  const cipher = await encryptWithSecret(
    JSON.stringify({ hidden: true, time, attr: null, text: JSON.stringify({ name, item }) }),
    SECRET,
  )
  await firestore().collection('items').doc(id).set({
    user: USER.uid,
    time,
    hidden: true,
    text: null,
    attr: null,
    cipher,
  })
}

async function storeDocId(name: string): Promise<string | null> {
  const snap = await firestore().collection('items').where('user', '==', USER.uid).where('hidden', '==', true).get()
  for (const d of snap.docs) {
    try {
      const wrapper = JSON.parse(JSON.parse(await decryptWithSecret(d.data().cipher, SECRET)).text)
      if (wrapper.name === name) return d.id
    } catch {}
  }
  return null
}

async function serverStore(name: string): Promise<Record<string, any> | null> {
  const snap = await firestore().collection('items').where('user', '==', USER.uid).where('hidden', '==', true).get()
  for (const d of snap.docs) {
    try {
      const wrapper = JSON.parse(JSON.parse(await decryptWithSecret(d.data().cipher, SECRET)).text)
      if (wrapper.name === name) return wrapper.item
    } catch {}
  }
  return null
}

const allSaved = (p: Page) =>
  expect
    .poll(
      () =>
        p.evaluate(() =>
          (window as any).__items.every(
            (it: any) => it.savedId && !it.saving && !it.saveTask && !it.unackedWrites?.length,
          ),
        ),
      { message: 'all items saved', timeout: 60_000 },
    )
    .toBe(true)

const savedId = (p: Page, name: string) =>
  p.evaluate(n => (window as any)._item(n, true)?.saved_id ?? null, name) as Promise<string | null>

const mainWidget = (p: Page) => p.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()

async function loaded(p: Page) {
  await waitForApp(p)
  await expect.poll(() => p.evaluate(() => (window as any)._server_confirmed), { timeout: 30_000 }).toBe(true)
}

async function installRecorder(context: BrowserContext) {
  await context.addInitScript(
    ([token, secret]) => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
      localStorage.setItem('mindpage_github_token', token)
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')

      const rec: RecEvent[] = ((window as any).__focusRec = [])
      const tag = () => (window as any).__winTag ?? '?'
      const stackTop = () =>
        (new Error().stack ?? '')
          .split('\n')
          .slice(2, 6)
          .map(l => l.trim())
          .join(' <- ')
      const elemDesc = (el: EventTarget | null) => {
        if (!el) return 'null'
        if (el === window) return 'window'
        if (el === document) return 'document'
        if (el instanceof Element) {
          const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).join('.') : ''
          return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''}`
        }
        return String(el)
      }
      const push = (kind: string, extra: Record<string, unknown> = {}) => {
        rec.push({
          win: tag(),
          t: Date.now(),
          perf: Math.round(performance.now() * 10) / 10,
          kind,
          hasFocus: document.hasFocus(),
          appFocused: (window as any)._focused ?? null,
          ...extra,
        })
      }

      const origWinFocus = window.focus.bind(window)
      window.focus = function () {
        push('call:window.focus', { stack: stackTop() })
        return origWinFocus()
      }
      const origWinBlur = window.blur.bind(window)
      window.blur = function () {
        push('call:window.blur', { stack: stackTop() })
        return origWinBlur()
      }
      const origElFocus = HTMLElement.prototype.focus
      HTMLElement.prototype.focus = function (opts?: FocusOptions) {
        push('call:el.focus', { el: elemDesc(this), opts: opts ?? null, stack: stackTop() })
        return origElFocus.call(this, opts)
      }
      const origElBlur = HTMLElement.prototype.blur
      HTMLElement.prototype.blur = function () {
        push('call:el.blur', { el: elemDesc(this), stack: stackTop() })
        return origElBlur.call(this)
      }

      for (const ev of ['focus', 'blur', 'focusin', 'focusout'] as const) {
        window.addEventListener(
          ev,
          e => {
            push(`ev:window.${ev}`, { target: elemDesc(e.target) })
          },
          true,
        )
      }
      window.addEventListener(
        'scroll',
        e => {
          const t = e.target
          const top = t === document.body ? document.body.scrollTop : (document.scrollingElement?.scrollTop ?? 0)
          push('ev:scroll', { target: elemDesc(t), scrollTop: Math.round(top * 10) / 10 })
        },
        true,
      )

      const origSetItem = Storage.prototype.setItem
      Storage.prototype.setItem = function (k: string, v: string) {
        if (this === localStorage && k === 'mindpage_focus_index') {
          push('storage:set:mindpage_focus_index', { value: v, stack: stackTop() })
        }
        return origSetItem.call(this, k, v)
      }
      window.addEventListener('storage', e => {
        if (e.key === 'mindpage_focus_index' || e.key === null) {
          push('ev:storage', { key: e.key, oldValue: e.oldValue, newValue: e.newValue })
        }
      })

      if (typeof BroadcastChannel === 'function') {
        const origPost = BroadcastChannel.prototype.postMessage
        BroadcastChannel.prototype.postMessage = function (msg: unknown) {
          push('bc:post', { channel: this.name, msg })
          return origPost.call(this, msg)
        }
        const origBcDesc = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'onmessage')
        if (origBcDesc?.set) {
          Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
            configurable: true,
            get() {
              return origBcDesc.get?.call(this)
            },
            set(fn) {
              const ch = this
              const wrapped =
                typeof fn === 'function'
                  ? function (this: BroadcastChannel, ev: MessageEvent) {
                      push('bc:recv', { channel: ch.name, msg: ev.data })
                      return fn.call(this, ev)
                    }
                  : fn
              return origBcDesc.set!.call(this, wrapped)
            },
          })
        }
      }

      if (typeof ServiceWorker === 'function') {
        const origSwPost = ServiceWorker.prototype.postMessage
        ServiceWorker.prototype.postMessage = function (msg: unknown, transfer?: any) {
          push('sw:post', { msg })
          return transfer !== undefined ? origSwPost.call(this, msg, transfer) : origSwPost.call(this, msg)
        }
      }
      navigator.serviceWorker?.addEventListener?.('message', e => {
        push('sw:recv', { msg: e.data })
      })

      const tracked = new WeakMap<Element, boolean>()
      const watchClasses = () => {
        const root = document.documentElement
        if (!root) return
        const obs = new MutationObserver(muts => {
          for (const m of muts) {
            const el = m.target as Element
            if (!(el instanceof Element)) continue
            if (!el.matches('.items, .column, .top-edge, .header-container')) continue
            const now = el.classList.contains('focused')
            const prev = tracked.get(el)
            if (prev !== now) {
              tracked.set(el, now)
              push('class:focused', { el: elemDesc(el), focused: now })
            }
          }
        })
        obs.observe(root, { subtree: true, attributes: true, attributeFilter: ['class'] })
      }
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchClasses)
      else watchClasses()
    },
    [FAKE_GITHUB_TOKEN, SECRET] as const,
  )
}

async function clearRecs(a: Page, b: Page) {
  await a.evaluate(() => void ((window as any).__focusRec.length = 0))
  await b.evaluate(() => void ((window as any).__focusRec.length = 0))
}

async function readState(p: Page) {
  return p.evaluate(() => {
    const wg = document.querySelector(
      '.column:not(.hidden) .super-container:not(.hidden) .todoer-widget',
    ) as HTMLElement | null
    const itemsEl = document.querySelector('.items')
    const scroller = (window as any)._scroller?.() ?? document.body
    return {
      win: (window as any).__winTag as string,
      hasFocus: document.hasFocus(),
      appFocused: (window as any)._focused as boolean,
      itemsFocusedClass: itemsEl?.classList.contains('focused') ?? false,
      focusIndexLS: localStorage.getItem('mindpage_focus_index'),
      scrollTop: Math.round((scroller?.scrollTop ?? 0) * 10) / 10,
      scrollHeight: (scroller?.scrollHeight ?? 0) as number,
      clientHeight: (scroller?.clientHeight ?? 0) as number,
      widgetBottom: wg ? Math.round(wg.getBoundingClientRect().bottom * 10) / 10 : null,
      widgetHeight: wg ? Math.round(wg.getBoundingClientRect().height * 10) / 10 : null,
    }
  })
}

async function collectMerged(a: Page, b: Page): Promise<RecEvent[]> {
  const [ra, rb] = await Promise.all([
    a.evaluate(() => [...((window as any).__focusRec as RecEvent[])]),
    b.evaluate(() => [...((window as any).__focusRec as RecEvent[])]),
  ])
  return [...ra, ...rb].sort((x, y) => x.t - y.t)
}

test.beforeAll(async () => {
  await cleanup()
})
test.afterAll(async () => {
  await cleanup()
})

test('clearing a waiting row in one iOS window keeps focus out of the other window while real touch and wheel still focus it', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  await installRecorder(context)

  const a = await context.newPage()
  const b = await context.newPage()
  const pageErrors: string[] = []
  a.on('pageerror', err => void pageErrors.push(`A: ${err.message}`))
  b.on('pageerror', err => void pageErrors.push(`B: ${err.message}`))

  await a.evaluate(() => {
    ;(window as any).__winTag = 'A'
  })
  await b.evaluate(() => {
    ;(window as any).__winTag = 'B'
  })

  const recordings: Record<string, unknown> = {}

  try {
    expect(await interceptMindItems(a), 'mind.items on A').toBe(true)
    expect(await interceptMindItems(b), 'mind.items on B').toBe(true)

    await loadUser(a, USER)
    await loaded(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    await allSaved(a)
    const todoerId = (await savedId(a, '#todoer'))!
    await a.reload()
    await loaded(a)
    await a.evaluate(() => {
      ;(window as any).__winTag = 'A'
    })
    await a.evaluate(() => (window as any)._item('#todoer').eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)

    await a.evaluate(() => {
      ;(window as any)._create('#done completed')
      for (let i = 1; i <= 12; i++) {
        ;(window as any)._create(`#nf_filler_${i}\n${`Long body paragraph for filler item ${i}. `.repeat(12)}`)
      }
      ;(window as any)._create('#nf_todo_keep #todo baseline todo')
      ;(window as any)._create('#nf_todo_short #todo short bell')
      ;(window as any)._create('#nf_item_1\nAgent wrote this item note.')
    })
    await allSaved(a)
    await expect
      .poll(
        async () => {
          const st = await serverStore(`global_store_${todoerId}`)
          return [st?.rows_since > 0, !!st?.bells_base, !!st?.items_base]
        },
        { message: 'todoer baselines persisted', timeout: 60_000 },
      )
      .toEqual([true, true, true])

    const mkChat = (name: string, runId: string) =>
      `${name} #_agent/vault\n<<user>> question for ${name}\n<<agent('vault/default · run ${runId} · 1s')>>\n<!--inert-->\nAnswer line for ${name}.\n<!--/inert-->`
    await a.evaluate(
      chats => {
        for (const c of chats) (window as any)._create(c)
      },
      [
        mkChat('#nf_chat_1/0', 'aa110001'),
        mkChat('#nf_chat_2/0', 'aa110002'),
        mkChat('#nf_chat_3/0', 'aa110003'),
        mkChat('#nf_chat_4/0', 'aa110004'),
        mkChat('#nf_chat_5/0', 'aa110005'),
        mkChat('#nf_chat_6/0', 'aa110006'),
      ],
    )
    await allSaved(a)

    const shortId = (await savedId(a, '#nf_todo_short'))!
    const itemId = (await savedId(a, '#nf_item_1'))!
    await writeStore('e2e-nf-short-store', `global_store_${shortId}`, {
      _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } },
    })
    const itemText = (await a.evaluate(n => (window as any)._item(n, true)?.text ?? '', '#nf_item_1')) as string
    const itemHash = (await a.evaluate(t => (window as any)._hash_64_fnv1a(t), itemText)) as string
    const todoerDocId = (await storeDocId(`global_store_${todoerId}`)) ?? 'e2e-nf-todoer-store'
    const curTodoer = (await serverStore(`global_store_${todoerId}`)) ?? {}
    await writeStore(todoerDocId, `global_store_${todoerId}`, {
      ...curTodoer,
      _agent: { ...(curTodoer._agent ?? {}), wrote: { [itemId]: { by: 'claude', at: Date.now(), hash: itemHash } } },
    })

    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await b.evaluate(() => {
      ;(window as any).__winTag = 'B'
    })

    for (const p of [a, b]) {
      const w = mainWidget(p)
      await expect(w.locator('.list-item-container[data-waits="reply"]')).toHaveCount(6, { timeout: 30_000 })
      await expect(w.locator('.list-item-container[data-waits="item"]')).toHaveCount(1, { timeout: 30_000 })
      await expect(w.locator('.list-item-container', { hasText: '#nf_todo_short' }).locator('mark.waits')).toHaveCount(
        1,
        { timeout: 30_000 },
      )
    }

    const focusPage = async (p: Page, other: Page) => {
      await p.bringToFront()
      await p.locator('.status').tap()
      await expect.poll(() => p.evaluate(() => (window as any)._focused), { timeout: 5_000 }).toBe(true)
      await expect.poll(() => other.evaluate(() => (window as any)._focused), { timeout: 5_000 }).toBe(false)
    }

    const scrollBelowWidget = async (p: Page) => {
      await p.evaluate(() => {
        const scroller = (window as any)._scroller?.() ?? document.body
        const wg = document.querySelector(
          '.column:not(.hidden) .super-container:not(.hidden) .todoer-widget',
        ) as HTMLElement
        scroller.scrollTop = wg.getBoundingClientRect().bottom + scroller.scrollTop + 400
      })
      await expect
        .poll(async () => (await readState(p)).widgetBottom ?? 1, { timeout: 5_000 })
        .toBeLessThanOrEqual(-100)
    }

    const assertFocusKept = async (
      label: string,
      keeper: Page,
      other: Page,
      keeperTag: 'A' | 'B',
      otherTag: 'A' | 'B',
      preKeeperIdx: string | null,
      events: RecEvent[],
    ) => {
      const [sk, so] = await Promise.all([readState(keeper), readState(other)])
      expect([sk.appFocused, sk.itemsFocusedClass], `${label}: ${keeperTag} keeps app focus`).toEqual([true, true])
      expect([so.appFocused, so.itemsFocusedClass], `${label}: ${otherTag} stays unfocused`).toEqual([false, false])
      if (preKeeperIdx !== null) {
        expect(sk.focusIndexLS, `${label}: mindpage_focus_index unchanged`).toBe(preKeeperIdx)
      }
      expect(
        events.filter(
          e =>
            e.win === otherTag &&
            (e.kind === 'storage:set:mindpage_focus_index' ||
              e.kind === 'call:window.focus' ||
              e.kind === 'call:el.focus'),
        ),
        `${label}: ${otherTag} emits no focus calls or focus-index writes`,
      ).toEqual([])
      expect(
        events.filter(
          e =>
            e.kind === 'sw:post' ||
            e.kind === 'sw:recv' ||
            (e.kind === 'bc:post' && (e.msg as { type?: string } | undefined)?.type !== 'hello'),
        ),
        `${label}: no service-worker or non-hello window-channel messages on clear`,
      ).toEqual([])
    }

    // 1. Baseline at header (Page B widget in view): tapping reply bell in A keeps focus on A
    await focusPage(b, a)
    await focusPage(a, b)
    await a.waitForTimeout(350)
    await clearRecs(a, b)
    const pre1 = { a: await readState(a), b: await readState(b) }
    expect(pre1.b.widgetBottom!, 'at-header baseline: B widget is in view').toBeGreaterThan(0)
    await mainWidget(a).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_1/0' }).locator('mark.waits').tap()
    await expect(mainWidget(b).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_1/0' })).toHaveCount(0, { timeout: 20_000 })
    await a.waitForTimeout(1200)
    const ev1 = await collectMerged(a, b)
    recordings.check1_atHeader = { pre: pre1, post: { a: await readState(a), b: await readState(b) }, events: ev1 }
    await assertFocusKept('at-header reply clear', a, b, 'A', 'B', pre1.a.focusIndexLS, ev1)

    // 2. Primary fault: Page B scrolled below pinned todoer widget (`bottom_before <= 0`).
    //    Tap reply bell in A; B adjusts document.body.scrollTop to keep the reader's place,
    //    and MUST NOT steal focus from A.
    await scrollBelowWidget(b)
    await b.waitForTimeout(350)
    await focusPage(a, b)
    await a.waitForTimeout(350)
    await clearRecs(a, b)
    const pre2 = { a: await readState(a), b: await readState(b) }
    await mainWidget(a).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_2/0' }).locator('mark.waits').tap()
    await expect(mainWidget(b).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_2/0' })).toHaveCount(0, { timeout: 20_000 })
    await a.waitForTimeout(1200)
    const post2B = await readState(b)
    const ev2 = await collectMerged(a, b)
    recordings.check2_scrolledBelowWidget = { pre: pre2, post: { a: await readState(a), b: post2B }, events: ev2 }
    expect(post2B.scrollTop, 'scrolled-below: B still corrected scrollTop to keep reader place').toBeLessThan(pre2.b.scrollTop - 10)
    expect(Math.abs(post2B.widgetBottom! - pre2.b.widgetBottom!), 'scrolled-below: B kept reader place').toBeLessThanOrEqual(2)
    await assertFocusKept('scrolled-below reply clear', a, b, 'A', 'B', pre2.a.focusIndexLS, ev2)

    // 3. Immediate window switch (< 250 ms after a real wheel scroll in B):
    //    Wheel-scroll B (takes focus & updates readerScrollSeq), then immediately tap reply bell
    //    directly in A (touchstart focuses A, click clears #nf_chat_3/0). B's place-keeping scroll
    //    arrives within 250 ms of B's old wheel input and MUST NOT take focus back.
    await b.bringToFront()
    await b.mouse.move(200, 400)
    await b.mouse.wheel(0, 60)
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: 'wheel focuses B', timeout: 5_000 }).toBe(true)
    await clearRecs(a, b)
    await a.bringToFront()
    await mainWidget(a).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_3/0' }).locator('mark.waits').tap()
    await expect(mainWidget(b).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_3/0' })).toHaveCount(0, { timeout: 20_000 })
    await a.waitForTimeout(500)
    const ev3 = await collectMerged(a, b)
    recordings.check3_immediateAfterWheel = { post: { a: await readState(a), b: await readState(b) }, events: ev3 }
    await assertFocusKept('immediate-switch reply clear', a, b, 'A', 'B', null, ev3)

    // 4. Other ways a waiting row goes away (with B scrolled below widget):
    // 4a. Todo's own bell (`_clear_bell`): height unchanged, does not move focus
    await focusPage(a, b)
    await a.waitForTimeout(350)
    await clearRecs(a, b)
    const pre4a = { a: await readState(a), b: await readState(b) }
    await mainWidget(a).locator('.list-item-container', { hasText: '#nf_todo_short' }).locator('mark.waits').tap()
    await expect(mainWidget(b).locator('.list-item-container', { hasText: '#nf_todo_short' }).locator('mark.waits')).toHaveCount(0, { timeout: 20_000 })
    await a.waitForTimeout(500)
    const ev4a = await collectMerged(a, b)
    await assertFocusKept('todo bell clear', a, b, 'A', 'B', pre4a.a.focusIndexLS, ev4a)

    // 4b. Agent-written item row (`data-waits="item"`): shrinks widget & adjusts scrollTop, must keep focus on A
    await a.waitForTimeout(350)
    await clearRecs(a, b)
    const pre4b = { a: await readState(a), b: await readState(b) }
    await mainWidget(a).locator('.list-item-container[data-waits="item"]', { hasText: '#nf_item_1' }).locator('mark.waits').tap()
    await expect(mainWidget(b).locator('.list-item-container[data-waits="item"]', { hasText: '#nf_item_1' })).toHaveCount(0, { timeout: 20_000 })
    await a.waitForTimeout(500)
    const post4b = await readState(b)
    const ev4b = await collectMerged(a, b)
    expect(post4b.scrollTop, 'item row clear: B adjusted scrollTop').toBeLessThan(pre4b.b.scrollTop - 10)
    await assertFocusKept('item row clear', a, b, 'A', 'B', pre4b.a.focusIndexLS, ev4b)

    // 4c. Drop waiting reply row on the done bin: shrinks widget & adjusts scrollTop, must keep focus on A
    await a.waitForTimeout(350)
    await clearRecs(a, b)
    const pre4c = { a: await readState(a), b: await readState(b) }
    const row4 = mainWidget(a).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_4/0' })
    let dragging = false
    for (let attempt = 0; attempt < 5 && !dragging; attempt++) {
      await mainWidget(a).scrollIntoViewIfNeeded()
      const box = (await row4.boundingBox())!
      await a.mouse.move(box.x + 25, box.y + box.height / 2)
      await a.mouse.down()
      await a.waitForTimeout(200)
      await a.mouse.move(box.x + 35, box.y + box.height / 2 + 4, { steps: 5 })
      dragging = /dragging/.test((await mainWidget(a).getAttribute('class')) ?? '')
      if (!dragging) {
        await a.mouse.up()
        await a.waitForTimeout(400)
      }
    }
    expect(dragging, 'chat 4 entered dragging').toBe(true)
    const doneBin = (await mainWidget(a).locator('.done.bin').boundingBox())!
    await a.mouse.move(doneBin.x + doneBin.width / 2, doneBin.y + doneBin.height / 2, { steps: 15 })
    await a.waitForTimeout(200)
    await a.mouse.up()
    await expect(mainWidget(b).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_4/0' })).toHaveCount(0, { timeout: 20_000 })
    await a.waitForTimeout(500)
    const post4c = await readState(b)
    const ev4c = await collectMerged(a, b)
    expect(post4c.scrollTop, 'done-bin drop: B adjusted scrollTop').toBeLessThan(pre4c.b.scrollTop - 10)
    await assertFocusKept('done-bin drop', a, b, 'A', 'B', pre4c.a.focusIndexLS, ev4c)

    // 4d. Pure browser scroll clamping at the bottom of B (no todoer.js scroll write):
    //     Filter B to a long plain item and scroll B to maxScrollTop; A shortens that item so
    //     B's scrollHeight shrinks and the browser clamps document.body.scrollTop, firing scroll.
    await b.bringToFront()
    await b.evaluate(() => void (window as any).MindBox.set('#nf_filler_1'))
    await expect
      .poll(
        () =>
          b.evaluate(() => {
            const scroller = (window as any)._scroller?.() ?? document.body
            const target = document.querySelector('.container.target')
            const ok = target?.getAttribute('data-item-id') === (window as any)._item('#nf_filler_1', true)?.id
            if (!ok) return 0
            scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight
            return scroller.scrollTop
          }),
        { message: 'B filtered to #nf_filler_1 and scrolled to maxScrollTop', timeout: 15_000 },
      )
      .toBeGreaterThan(200)
    await b.waitForTimeout(350)
    await focusPage(a, b)
    await a.waitForTimeout(350)
    await clearRecs(a, b)
    const pre4d = { a: await readState(a), b: await readState(b) }
    await a.evaluate(() => void (window as any)._item('#nf_filler_1', true)?.write('#nf_filler_1\nshort', ''))
    await expect
      .poll(async () => (await readState(b)).scrollTop, { message: 'clamp check: B scrollTop clamped downward', timeout: 20_000 })
      .toBeLessThan(pre4d.b.scrollTop - 50)
    await a.waitForTimeout(400)
    const post4d = await readState(b)
    const ev4d = await collectMerged(a, b)
    recordings.check4d_scrollClamp = { pre: pre4d, post: { a: await readState(a), b: post4d }, events: ev4d }
    expect(ev4d.some(e => e.win === 'B' && e.kind === 'ev:scroll'), 'clamp check: B received browser scroll event').toBe(true)
    await assertFocusKept('scroll-clamp shrink', a, b, 'A', 'B', pre4d.a.focusIndexLS, ev4d)

    // 4e. Reply cleared by the OTHER window (B clears #nf_chat_5/0 while A is scrolled below widget):
    await b.evaluate(() => void (window as any).MindBox.set(''))
    await expect.poll(() => b.evaluate(() => (window as any).MindBox.get()), { timeout: 10_000 }).toBe('')
    await b.evaluate(() => {
      const scroller = (window as any)._scroller?.() ?? document.body
      const header = document.querySelector('.header') as HTMLElement
      scroller.scrollTop = header?.offsetTop ?? 0
    })
    await scrollBelowWidget(a)
    await a.waitForTimeout(350)
    await focusPage(b, a)
    await b.waitForTimeout(350)
    await clearRecs(a, b)
    const pre4e = { a: await readState(a), b: await readState(b) }
    await mainWidget(b).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_5/0' }).locator('mark.waits').tap()
    await expect(mainWidget(a).locator('.list-item-container[data-waits="reply"]', { hasText: '#nf_chat_5/0' })).toHaveCount(0, { timeout: 20_000 })
    await b.waitForTimeout(500)
    const post4e = await readState(a)
    const ev4e = await collectMerged(a, b)
    expect(post4e.scrollTop, 'other-window clear: A adjusted scrollTop').toBeLessThan(pre4e.a.scrollTop - 10)
    await assertFocusKept('other-window reply clear', b, a, 'B', 'A', pre4e.b.focusIndexLS, ev4e)

    // 5. Positive focus guards: real touch and real wheel scrolling still transfer focus cleanly
    await focusPage(a, b)
    await b.bringToFront()
    await b.mouse.move(200, 400)
    await b.mouse.wheel(0, 120)
    await expect.poll(() => b.evaluate(() => (window as any)._focused), { message: 'real wheel scroll focuses B', timeout: 5_000 }).toBe(true)
    await expect.poll(() => a.evaluate(() => (window as any)._focused), { message: 'real wheel scroll on B defocuses A', timeout: 5_000 }).toBe(false)
    await focusPage(a, b)

    expect(pageErrors, 'no page errors').toEqual([])

    if (RECORD_OUT) {
      mkdirSync(dirname(RECORD_OUT), { recursive: true })
      writeFileSync(RECORD_OUT, JSON.stringify(recordings, null, 2))
    }
  } finally {
    await context.close()
  }
})
