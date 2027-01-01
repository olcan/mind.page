import { expect, test, type CDPSession, type Page } from '@playwright/test'
import { asUser, focusMindbox, mindbox } from './editor_helpers.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { SWIPE } from '../../src/shell_swipe.js'
import { ADMIN, firestore, install, interceptMindItems, loadAnonymous, secretFor, signInRecovering, waitForApp } from './helpers.js'

test.describe.configure({ mode: 'serial' })

const ADMIN_SECRET = secretFor(ADMIN, 'shell-swipe-secret')
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18_0 Mobile/15E148 Safari/604.1'

function makeWebKitAbortFilter(browserName: string, isSettling: () => boolean) {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  return (err: Error) =>
    browserName === 'webkit' &&
    isSettling() &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
}

type AccountSnapshot = { uid: string; userDoc: Record<string, unknown> | null; itemIds: Set<string>; instanceIds: Set<string> }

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
  if (snapshot.userDoc) await db.collection('users').doc(snapshot.uid).set(snapshot.userDoc)
}

async function waitAllSaved(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = window.__items as unknown as { text?: string; savedText?: string; saving?: boolean; saveTask?: unknown; unackedWrites?: unknown[] }[]
          return Array.isArray(list) && list.every(it => it.text === it.savedText && !it.saving && !it.saveTask && !it.unackedWrites?.length)
        }),
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function cdpTap(cdp: CDPSession, x: number, y: number) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

function takeHaptics(page: Page): Promise<unknown[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __haptics?: unknown[] }
    return (w.__haptics ?? []).splice(0)
  })
}

type CueRect = { top: number; left: number; right: number; bottom: number; width: number; height: number }
type CueAnimSnap = { count: number; delay: number; duration: number; fill: string; op490: number; op625: number; op750: number }
type CueSnap = {
  visible: boolean; dataShow: string | null; dataReason: string | null
  backActive: string | null; fwdActive: string | null
  backTone: string | null; fwdTone: string | null
  backP: string; fwdP: string; haptics: unknown[]
  ariaHidden?: string | null; zIndex?: string | null; outsideItems?: boolean
  backText?: string | null; fwdText?: string | null; backBg?: string; fwdBg?: string
  wrapRect?: CueRect | null; backRect?: CueRect | null; fwdRect?: CueRect | null
  pointerEvents?: (string | null)[]; hitThrough?: boolean
  wrapOpacity?: string; animCount?: number; afterContent?: string; afterBg?: string; afterColor?: string
  afterPointerEvents?: string; afterTop?: number; afterWidth?: number; afterHeight?: number
  afterHitThrough?: boolean; viewport?: { width: number; height: number }
}
type CueEndSnap = CueSnap & { touches: number }
type CueHoldSnap = CueSnap & { elapsed: number }
type CueReasonSnap = CueSnap & { elapsed: number; reasonAt: number; animDelay: number; animDuration: number; animFill: string }
type CueHoldState = {
  elapsed: number; firstReason: CueReasonSnap | null; reasonCount: number; hideBeforeReason: number
  cleanedAt: number | null; moveCount: number; startTs: number | null; lastMoveTs: number | null
  moveAfterReasonCount: number; lastMoveAfterReasonAt: number | null; sameAnim: boolean; dataReason: string | null; backP: string
}
type CueProbeResult = {
  moveCount: number; hiddenMoves: number; moves: CueSnap[]; lastHaptics: unknown[]
  startTs?: number | null; firstReason?: CueReasonSnap | null; reasonCount?: number; hideBeforeReason?: number
  cleanedAt?: number | null; lastMoveTs?: number | null; moveAfterReasonCount?: number; lastMoveAfterReasonAt?: number | null
  firstEnd: CueEndSnap | null; lastEnd: CueEndSnap | null; lastCancel?: CueEndSnap | null; cancelAnim: CueAnimSnap | null
}
const HOLD_CLEAN = { visible: false, dataShow: null, dataReason: null, backActive: null, fwdActive: null, animCount: 0 }
const HOLD_GREEN_BACK = { visible: true, dataShow: '1', wrapOpacity: '1', dataReason: null, backActive: '1', fwdActive: null, backTone: 'ok', fwdTone: null, backP: '0.5', animCount: 0, afterContent: 'none', haptics: ['light'] }
const HOLD_YELLOW_SLOW = { visible: true, dataShow: '1', dataReason: 'too slow', backActive: '1', fwdActive: null, backTone: 'cancel', fwdTone: null, backP: '0.5', afterContent: '"too slow"', animCount: 1, animDelay: 500, animDuration: 250, animFill: 'forwards', haptics: ['light'] }
const HOLD_GONE_END = { visible: false, dataShow: null, dataReason: null, backActive: null, fwdActive: null, haptics: ['light'] }

function parseRgba(bg: string): [number, number, number, number] {
  const m = bg.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/)
  if (!m) throw new Error(`unexpected backgroundColor: ${bg}`)
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
}

async function readExpectedCueCounts(page: Page): Promise<{ back: number; fwd: number }> {
  return page.evaluate(() => {
    const nav = (window as unknown as {
      navigation?: { currentEntry?: { index?: number; key?: string }; entries?: () => { key?: string; url?: string; sameDocument?: boolean }[] }
    }).navigation
    const idx = nav?.currentEntry?.index ?? -1
    const entries = nav?.entries?.() ?? []
    const ok = (e: { key?: string; url?: string; sameDocument?: boolean } | undefined) =>
      !!e && e.sameDocument === true && typeof e.key === 'string' && !!e.key && typeof e.url === 'string' && e.url.split('#')[0] === `${location.origin}/`
    let back = 0, fwd = 0
    for (let i = idx - 1; i >= 0 && back < 100; i--) { if (!ok(entries[i])) break; back++ }
    for (let i = idx + 1; i < entries.length && fwd < 100; i++) { if (!ok(entries[i])) break; fwd++ }
    return { back, fwd }
  })
}

// Synchronous style reads and hit tests; functional verification only, not for benchmarking.
async function startCueProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('.swipe-cue')
    const back = wrap?.querySelector<HTMLElement>('.swipe-cue-back') ?? null
    const fwd = wrap?.querySelector<HTMLElement>('.swipe-cue-fwd') ?? null
    const items = document.querySelector('.items')
    const rect = (el: HTMLElement | null): CueRect | null => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    }
    const readHaptics = () => [...((window as unknown as { __haptics?: unknown[] }).__haptics ?? [])]
    const readSnap = (full: boolean): CueSnap => {
      const dataShow = wrap?.getAttribute('data-show') ?? null
      const dataReason = wrap?.getAttribute('data-reason') ?? null
      const visible = !!wrap && getComputedStyle(wrap).visibility === 'visible'
      const backActive = back?.getAttribute('data-active') ?? null
      const fwdActive = fwd?.getAttribute('data-active') ?? null
      const snap: CueSnap = {
        visible, dataShow, dataReason, backActive, fwdActive,
        backTone: back?.getAttribute('data-tone') ?? null, fwdTone: fwd?.getAttribute('data-tone') ?? null,
        backP: back?.style.getPropertyValue('--p') ?? '', fwdP: fwd?.style.getPropertyValue('--p') ?? '',
        haptics: readHaptics(),
      }
      if (!full) return snap
      const activeEl = backActive === '1' ? back : fwdActive === '1' ? fwd : null
      const wrapRect = rect(wrap)
      const afterStyle = wrap ? getComputedStyle(wrap, '::after') : null
      const afterTop = afterStyle ? parseFloat(afterStyle.top) : NaN
      const afterWidth = afterStyle ? parseFloat(afterStyle.width) : NaN
      const afterHeight = afterStyle ? parseFloat(afterStyle.height) : NaN
      let hitThrough = false, afterHitThrough = false
      if (visible && dataShow === '1' && wrap && activeEl) {
        const ar = activeEl.getBoundingClientRect()
        const hit = document.elementFromPoint(Math.round(ar.left + ar.width / 2), Math.round(ar.top + ar.height / 2))
        hitThrough = !!hit && !wrap.contains(hit)
      }
      if (visible && dataShow === '1' && dataReason && wrap && wrapRect && Number.isFinite(afterTop) && Number.isFinite(afterHeight)) {
        const hit = document.elementFromPoint(Math.round(wrapRect.left + wrapRect.width / 2), Math.round(wrapRect.top + afterTop + afterHeight / 2))
        afterHitThrough = !!hit && !wrap.contains(hit)
      }
      return Object.assign(snap, {
        ariaHidden: wrap?.getAttribute('aria-hidden') ?? null,
        zIndex: wrap ? getComputedStyle(wrap).zIndex : null,
        outsideItems: !!wrap && !items?.contains(wrap),
        backText: back?.textContent ?? null, fwdText: fwd?.textContent ?? null,
        backBg: back ? getComputedStyle(back).backgroundColor : '', fwdBg: fwd ? getComputedStyle(fwd).backgroundColor : '',
        wrapRect, backRect: rect(back), fwdRect: rect(fwd),
        pointerEvents: [wrap, back, fwd].map(el => (el ? getComputedStyle(el).pointerEvents : null)),
        hitThrough,
        wrapOpacity: wrap ? getComputedStyle(wrap).opacity : '',
        animCount: wrap?.getAnimations?.().length ?? 0,
        afterContent: afterStyle?.content ?? 'none',
        afterBg: afterStyle?.backgroundColor ?? '',
        afterColor: afterStyle?.color ?? '',
        afterPointerEvents: afterStyle?.pointerEvents ?? '',
        afterTop, afterWidth, afterHeight, afterHitThrough,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      })
    }
    const moves: CueSnap[] = []
    let moveCount = 0, hiddenMoves = 0, lastKey = '', lastHaptics: unknown[] = []
    let startTs: number | null = null, lastMoveTs: number | null = null
    let seenShow = false, hideBeforeReason = 0, reasonCount = 0
    let firstReason: CueReasonSnap | null = null, firstAnim: Animation | null = null, cleanedAt: number | null = null
    let moveAfterReasonCount = 0, lastMoveAfterReasonAt: number | null = null
    let firstEnd: CueEndSnap | null = null, lastEnd: CueEndSnap | null = null, lastCancel: CueEndSnap | null = null, cancelAnim: CueAnimSnap | null = null
    const mo = wrap
      ? new MutationObserver(records => {
          const curShow = wrap.getAttribute('data-show')
          const curReason = wrap.getAttribute('data-reason')
          if (seenShow && !firstReason && (curShow !== '1' || records.some(m => m.attributeName === 'data-show' && m.oldValue === null))) hideBeforeReason++
          if (curShow === '1') seenShow = true
          const reasonRecs = records.filter(m => m.attributeName === 'data-reason')
          if (reasonRecs.length > 0 && curReason !== null) {
            const adds = reasonRecs.filter(m => m.oldValue === null).length
            reasonCount += adds > 0 ? adds : 1
            if (!firstReason) {
              const anims = wrap.getAnimations?.() ?? []
              firstAnim = anims[0] ?? null
              const timing = firstAnim?.effect?.getComputedTiming()
              const reasonAt = performance.now()
              firstReason = Object.assign(readSnap(true), {
                elapsed: startTs !== null ? reasonAt - startTs : -1,
                reasonAt,
                animDelay: Number(timing?.delay ?? -1),
                animDuration: Number(timing?.duration ?? -1),
                animFill: String(timing?.fill ?? ''),
              })
            }
          }
          if (firstReason && cleanedAt === null && curShow === null) cleanedAt = performance.now()
        })
      : null
    if (wrap && mo) mo.observe(wrap, { attributes: true, attributeFilter: ['data-reason', 'data-show'], attributeOldValue: true })
    const sampleCancelAnim = () => {
      if (!wrap?.hasAttribute('data-reason')) return
      const anims = wrap.getAnimations?.() ?? []
      if (anims.length === 1) {
        const a = anims[0], t = a.effect?.getComputedTiming(), prevTime = a.currentTime
        a.pause()
        a.currentTime = 490; const op490 = Number(getComputedStyle(wrap).opacity)
        a.currentTime = 625; const op625 = Number(getComputedStyle(wrap).opacity)
        a.currentTime = 750; const op750 = Number(getComputedStyle(wrap).opacity)
        a.currentTime = prevTime
        a.play()
        cancelAnim = { count: anims.length, delay: Number(t?.delay ?? -1), duration: Number(t?.duration ?? -1), fill: String(t?.fill ?? ''), op490, op625, op750 }
      }
    }
    const onStart = (e: Event) => {
      if (!e.isTrusted) return
      if (startTs === null) startTs = (e as TouchEvent).timeStamp
    }
    const onMove = (e: Event) => {
      if (!e.isTrusted) return
      moveCount++
      lastMoveTs = (e as TouchEvent).timeStamp
      if (firstReason !== null) { moveAfterReasonCount++; lastMoveAfterReasonAt = performance.now() }
      lastHaptics = readHaptics()
      const shown = !!wrap && (wrap.getAttribute('data-show') === '1' || getComputedStyle(wrap).visibility === 'visible')
      if (!shown) { hiddenMoves++; lastKey = 'hidden'; return }
      const bA = back?.getAttribute('data-active') ?? '', fA = fwd?.getAttribute('data-active') ?? ''
      const key = `${bA}:${fA}:${back?.style.getPropertyValue('--p') ?? ''}:${fwd?.style.getPropertyValue('--p') ?? ''}`
      if (key !== lastKey) { lastKey = key; moves.push(readSnap(true)) }
    }
    const onEnd = (e: Event) => {
      if (!e.isTrusted) return
      const touches = (e as TouchEvent).touches.length
      if (!firstEnd) firstEnd = Object.assign(readSnap(false), { touches })
      lastEnd = Object.assign(readSnap(touches === 0), { touches })
      if (touches === 0) sampleCancelAnim()
    }
    const onCancel = (e: Event) => {
      if (!e.isTrusted) return
      const touches = (e as TouchEvent).touches.length
      lastCancel = Object.assign(readSnap(true), { touches })
      sampleCancelAnim()
    }
    const opt: AddEventListenerOptions = { capture: true, passive: true }
    window.addEventListener('touchstart', onStart, opt)
    window.addEventListener('touchmove', onMove, opt)
    window.addEventListener('touchend', onEnd, opt)
    window.addEventListener('touchcancel', onCancel, opt)
    ;(window as unknown as { __cueProbe?: { read: () => CueProbeResult; sample: () => CueHoldSnap; hold: () => CueHoldState; off: () => void } }).__cueProbe = {
      read: () => ({
        moveCount, hiddenMoves, moves, lastHaptics, startTs, firstReason, reasonCount, hideBeforeReason,
        cleanedAt, lastMoveTs, moveAfterReasonCount, lastMoveAfterReasonAt, firstEnd, lastEnd, lastCancel, cancelAnim,
      }),
      sample: () => Object.assign(readSnap(true), { elapsed: startTs !== null ? performance.now() - startTs : -1 }),
      hold: () => {
        const anims = wrap?.getAnimations?.() ?? []
        return {
          elapsed: startTs !== null ? performance.now() - startTs : -1,
          firstReason, reasonCount, hideBeforeReason, cleanedAt, moveCount, startTs, lastMoveTs,
          moveAfterReasonCount, lastMoveAfterReasonAt,
          sameAnim: firstAnim !== null && anims.length === 1 && anims[0] === firstAnim,
          dataReason: wrap?.getAttribute('data-reason') ?? null,
          backP: back?.style.getPropertyValue('--p') ?? '',
        }
      },
      off: () => {
        mo?.disconnect()
        window.removeEventListener('touchstart', onStart, opt)
        window.removeEventListener('touchmove', onMove, opt)
        window.removeEventListener('touchend', onEnd, opt)
        window.removeEventListener('touchcancel', onCancel, opt)
      },
    }
  })
}

async function sampleCueProbe(page: Page): Promise<CueHoldSnap> {
  return page.evaluate(() => {
    const w = window as unknown as { __cueProbe?: { sample: () => CueHoldSnap } }
    if (!w.__cueProbe) throw new Error('cue probe not started')
    return w.__cueProbe.sample()
  })
}

async function readCueHold(page: Page): Promise<CueHoldState> {
  return page.evaluate(() => {
    const w = window as unknown as { __cueProbe?: { hold: () => CueHoldState } }
    if (!w.__cueProbe) throw new Error('cue probe not started')
    return w.__cueProbe.hold()
  })
}

async function readCueCleanup(page: Page) {
  return page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('.swipe-cue')
    const back = wrap?.querySelector<HTMLElement>('.swipe-cue-back') ?? null
    const fwd = wrap?.querySelector<HTMLElement>('.swipe-cue-fwd') ?? null
    return {
      visible: !!wrap && getComputedStyle(wrap).visibility === 'visible',
      dataShow: wrap?.getAttribute('data-show') ?? null,
      dataReason: wrap?.getAttribute('data-reason') ?? null,
      backActive: back?.getAttribute('data-active') ?? null,
      fwdActive: fwd?.getAttribute('data-active') ?? null,
      animCount: wrap?.getAnimations?.().length ?? 0,
    }
  })
}

async function finishCueProbe(page: Page): Promise<CueProbeResult> {
  return page.evaluate(() => {
    const w = window as unknown as { __cueProbe?: { read: () => CueProbeResult; off: () => void } }
    const res = w.__cueProbe?.read() ?? {
      moveCount: 0, hiddenMoves: 0, moves: [], lastHaptics: [],
      startTs: null, firstEnd: null, lastEnd: null, lastCancel: null, cancelAnim: null,
    }
    w.__cueProbe?.off()
    delete w.__cueProbe
    return res
  })
}

async function centerOf(page: Page, selector: string, opts: { scroll?: boolean } = {}): Promise<{ x: number; y: number }> {
  const pt = await page.evaluate(
    async ({ sel, doScroll }) => {
      const el = document.querySelector<HTMLElement>(sel)
      if (!el) return null
      if (doScroll) {
        el.scrollIntoView({ block: 'center', inline: 'nearest' })
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      }
      const r = el.getBoundingClientRect()
      const x = Math.round(r.left + r.width / 2)
      const y = Math.round(r.top + r.height / 2)
      const top = document.elementFromPoint(x, y)
      const hit = !!top && (top === el || el.contains(top) || top.contains(el))
      return r.width > 0 && r.height > 0 && hit ? { x, y } : null
    },
    { sel: selector, doScroll: opts.scroll !== false },
  )
  expect(pt, `visible hit-testable target for ${selector}`).toBeTruthy()
  return pt!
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

// Installed via addInitScript on every test document so we observe the exact same scroll and
// visualViewport events that src/shell_swipe.ts uses for SWIPE.recentScrollMs.
function installScrollObserver() {
  const w = window as any
  if (w.__swScrollObs) return
  const obs = (w.__swScrollObs = { count: 0, resizes: 0, lastAt: performance.now() })
  const note = () => {
    obs.count++
    obs.lastAt = performance.now()
  }
  window.addEventListener('scroll', note, { capture: true, passive: true })
  window.visualViewport?.addEventListener('scroll', note, { passive: true })
  window.visualViewport?.addEventListener('resize', () => {
    obs.resizes++
    note()
  }, { passive: true })
}

async function scrollCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1)
}

// One poll: flags, loading, quiet together (0 allowed).
async function waitScrollQuiet(page: Page, quietMs = SWIPE.recentScrollMs + 50): Promise<number> {
  await page.evaluate(installScrollObserver)
  let count: number | null = null
  await expect.poll(async () => {
    const n = await page.evaluate(ms => {
      const w = window as any
      const o = w.__swScrollObs
      return !w._popstate_scroll_pending && !w._history_update_pending && !w.__layoutPending && !document.querySelector('.loading.visible') && performance.now() - o.lastAt >= ms ? (o.count as number) : null
    }, quietMs)
    if (n !== null) count = n
    return n
  }, { message: 'scroll quiet', timeout: 15_000, intervals: [50, 50, 50, 100, 200] }).not.toBeNull()
  return count!
}

async function resizeViewport(page: Page, width: number, height: number) {
  const prev = await page.evaluate(() => (window as any).__swScrollObs?.resizes ?? 0)
  await page.setViewportSize({ width, height })
  await expect.poll(() => page.evaluate(([w, h, p]) => {
    const vv = window.visualViewport
    return innerWidth === w && innerHeight === h && (!vv || (Math.round(vv.width) === w && Math.round(vv.height) === h && (window as any).__swScrollObs.resizes > p))
  }, [width, height, prev] as const), { timeout: 10_000, intervals: [10, 20, 50, 100] }).toBe(true)
}

async function scrollAndRecord(page: Page, targetY: number, mode: 'body' | 'page'): Promise<number> {
  await page.evaluate(y => window._scroll_to(y), targetY)
  await expect
    .poll(
      () =>
        page.evaluate(m => {
          const w = window as unknown as { _history?: { scrollPosition?: number }[]; _history_index: number; _history_update_pending?: boolean }
          const st = w._history?.[w._history_index]
          const y = m === 'page' ? window.scrollY : document.body.scrollTop
          return !w._history_update_pending && typeof st?.scrollPosition === 'number' && Math.abs(st.scrollPosition - y) <= 2
        }, mode),
      { message: `scroll position near ${targetY} recorded in ${mode} mode`, timeout: 15_000 },
    )
    .toBe(true)
  await waitScrollQuiet(page)
  const actual = await page.evaluate(m => (m === 'page' ? window.scrollY : document.body.scrollTop), mode)
  expect(Math.abs(actual - targetY), `scroll reached ${targetY} in ${mode} (got ${actual})`).toBeLessThanOrEqual(2)
  return actual
}

async function waitSettledTraversal(page: Page, expectedQuery: string) {
  await expect(mindbox(page)).toHaveValue(expectedQuery, { timeout: 15_000 })
  await waitScrollQuiet(page)
}

const REAL_CONTROL_SELECTOR =
  '.header, .editor, .item-menu, .edit-menu, .state-marks, .button, .toggle, ' +
  'mark, [_clickable], .log-summary, .deps-summary, .dependents-summary, .deps-title, .dependents-title, ' +
  'code[data-tag-link], code[data-command-link], .lc-header, .lc-uncertain, a[href], button, input, textarea'

async function findReadingSpot(page: Page): Promise<{ x: number; y1: number; y2: number }> {
  const spot = await page.evaluate(sel => {
    const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
    const minY = Math.max(headerBottom + 30, 140)
    const maxY = window.innerHeight - 100
    for (const y of [minY + 40, minY + 120, minY + 200, minY + 280, minY + 360]) {
      if (y + 60 > maxY) continue
      const x = 180
      const e1 = document.elementFromPoint(x, y)
      const e2 = document.elementFromPoint(x, y + 60)
      const ok = (el: Element | null) => !!el && !!document.querySelector('.items')?.contains(el) && !el.closest(sel)
      if (ok(e1) && ok(e2)) return { x, y1: y, y2: y + 60 }
    }
    return null
  }, REAL_CONTROL_SELECTOR)
  expect(spot, 'found two ordinary reading-content touch points in viewport').toBeTruthy()
  return spot!
}

async function findEdgeReadingSpot(page: Page, side: 'left' | 'right'): Promise<{ x: number; y: number; width: number }> {
  const spot = await page.evaluate(
    async ({ sel, edge, band }) => {
      await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      const w = window.visualViewport?.width ?? window.innerWidth
      const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
      const minY = Math.max(headerBottom + 30, 140)
      const maxY = window.innerHeight - 180
      const xs = edge === 'left' ? [16, 12, 20, 8, 24] : [Math.floor(w - 16), Math.floor(w - 12), Math.floor(w - 20), Math.floor(w - 8), Math.ceil(w - 24)]
      const itemsRoot = document.querySelector('.items')
      const hasHScroll = (el: Element) => {
        for (let cur: Element | null = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
          const ox = getComputedStyle(cur).overflowX
          if (ox === 'scroll' || ((ox === 'auto' || ox === 'overlay') && cur.scrollWidth > cur.clientWidth + 1)) return true
        }
        return false
      }
      for (const y of [minY + 20, minY + 40, minY + 80, minY + 120, minY + 200, minY + 280, minY + 360]) {
        if (y > maxY) continue
        for (const x of xs) {
          if (edge === 'left' ? (x < 0 || x > band) : (x < w - band || x > w)) continue
          const hit = document.elementFromPoint(x, y)
          if (
            hit && itemsRoot?.contains(hit) && hit.closest('.item') &&
            !hit.closest(sel) && !hit.closest('svg, .todoer-widget > .list') && !hasHScroll(hit)
          ) {
            return { x, y, width: w }
          }
        }
      }
      return null
    },
    { sel: REAL_CONTROL_SELECTOR, edge: side, band: SWIPE.edgeBand },
  )
  expect(spot, `found hit-testable ${side}-edge reading spot inside .items`).toBeTruthy()
  if (side === 'left') expect(spot!.x).toBeLessThanOrEqual(SWIPE.edgeBand)
  else expect(spot!.x).toBeGreaterThanOrEqual(spot!.width - SWIPE.edgeBand)
  return spot!
}

async function cdpOneFingerSwipe(
  cdp: CDPSession,
  start: { x: number; y: number },
  steps: ReadonlyArray<{ dx: number; dy: number }>,
) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: start.x, y: start.y, id: 1 }],
  })
  for (const s of steps) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: start.x + s.dx, y: start.y + s.dy, id: 1 }],
    })
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function runScrollAndReturnCheck(
  page: Page,
  cdp: CDPSession,
  spot: { x: number; y1: number; y2: number },
  startPos: number,
  mode: 'body' | 'page',
  expectedKey: string,
  label: string,
) {
  const scrollBefore = await waitScrollQuiet(page)
  await page.evaluate(() => {
    const w = window as unknown as { __swTiming?: { startTs: number | null; endTs: number | null; off: () => void } }
    const rec = { startTs: null as number | null, endTs: null as number | null, off: () => {} }
    const onStart = (e: Event) => {
      const te = e as TouchEvent
      if (te.isTrusted && te.touches.length === 2 && rec.startTs === null) rec.startTs = te.timeStamp
    }
    const onEnd = (e: Event) => {
      const te = e as TouchEvent
      if (te.isTrusted && te.touches.length === 0) rec.endTs = te.timeStamp
    }
    window.addEventListener('touchstart', onStart, { capture: true, passive: true })
    window.addEventListener('touchend', onEnd, { capture: true, passive: true })
    rec.off = () => {
      window.removeEventListener('touchstart', onStart, { capture: true })
      window.removeEventListener('touchend', onEnd, { capture: true })
    }
    w.__swTiming = rec
  })
  let midState = { count: -1, returned: -1, sinceScroll: -1, writePending: true }
  try {
    await cdpTwoFingerSwipe(
      cdp,
      spot,
      [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }],
      {
        midHook: async i => {
          if (i !== 0) return
          midState = await page.evaluate(
            async ({ y, m, before, cooldownMs }) => {
              const setY = (v: number) => (m === 'page' ? window.scrollTo(0, v) : document.body.scrollTo(0, v))
              const getY = () => (m === 'page' ? window.scrollY : document.body.scrollTop)
              setY(y + 25)
              await new Promise<void>(r => requestAnimationFrame(() => r()))
              setY(y)
              const deadline = performance.now() + 400
              return new Promise<{ count: number; returned: number; sinceScroll: number; writePending: boolean }>(resolve => {
                const check = () => {
                  const w = window as unknown as { __swScrollObs?: { count: number; lastAt: number }; _history_update_pending?: boolean }
                  const obs = w.__swScrollObs ?? { count: -1, lastAt: 0 }
                  const returned = getY()
                  const sinceScroll = performance.now() - obs.lastAt
                  const writePending = !!w._history_update_pending
                  const ready = obs.count > before && Math.abs(returned - y) <= 1 && sinceScroll >= cooldownMs && !writePending
                  if (ready || performance.now() >= deadline) resolve({ count: obs.count, returned, sinceScroll, writePending })
                  else setTimeout(check, 8)
                }
                check()
              })
            },
            { y: startPos, m: mode, before: scrollBefore, cooldownMs: SWIPE.recentScrollMs + 10 },
          )
        },
      },
    )
  } finally {
    await page.evaluate(() => (window as unknown as { __swTiming?: { off: () => void } }).__swTiming?.off())
  }
  const gestureMs = await page.evaluate(() => {
    const rec = (window as unknown as { __swTiming?: { startTs: number | null; endTs: number | null } }).__swTiming
    return rec && rec.startTs !== null && rec.endTs !== null ? rec.endTs - rec.startTs : -1
  })
  expect(midState.count, `${label}: premise scroll delivered`).toBeGreaterThan(scrollBefore)
  expect(Math.abs(midState.returned - startPos), `${label}: premise offset restored before lift`).toBeLessThanOrEqual(1)
  expect(midState.sinceScroll, `${label}: premise recentScrollMs expired before lift`).toBeGreaterThanOrEqual(SWIPE.recentScrollMs + 10)
  expect(midState.writePending, `${label}: premise 250 ms write completed before lift (so write guard cannot mask scroll latch)`).toBe(false)
  expect(gestureMs, `${label}: premise gesture duration still within SWIPE.maxMs (${SWIPE.maxMs} ms)`).toBeGreaterThan(0)
  expect(gestureMs, `${label}: premise gesture duration still within SWIPE.maxMs (${SWIPE.maxMs} ms)`).toBeLessThanOrEqual(SWIPE.maxMs)
  await waitScrollQuiet(page)
  const key = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
  expect(key, label).toBe(expectedKey)
}

async function cdpTwoFingerSwipe(
  cdp: CDPSession,
  start: { x: number; y1: number; y2: number },
  steps: ReadonlyArray<{ dx: number; dy: number }>,
  opts: { thirdFingerAtStep?: number; midHook?: (stepIndex: number) => Promise<void> } = {},
) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: start.x, y: start.y1, id: 1 },
      { x: start.x, y: start.y2, id: 2 },
    ],
  })
  let last = { dx: 0, dy: 0 }
  for (let i = 0; i < steps.length; i++) {
    last = steps[i]
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: start.x + last.dx, y: start.y1 + last.dy, id: 1 },
        { x: start.x + last.dx, y: start.y2 + last.dy, id: 2 },
      ],
    })
    if (opts.thirdFingerAtStep === i) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x: start.x + last.dx, y: start.y1 + last.dy, id: 1 },
          { x: start.x + last.dx, y: start.y2 + last.dy, id: 2 },
          { x: start.x + last.dx, y: start.y2 + last.dy + 50, id: 3 },
        ],
      })
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [{ x: start.x + last.dx, y: start.y2 + last.dy + 50, id: 3 }],
      })
    }
    if (opts.midHook) await opts.midHook(i)
  }
  // Staggered lift: lift finger 2, then lift finger 1
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [{ x: start.x + last.dx, y: start.y2 + last.dy, id: 2 }],
  })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function performSwipe(page: Page, cdp: CDPSession | null, direction: -1 | 1) {
  if (cdp) {
    const spot = await findReadingSpot(page)
    // Physical right (+dx) = Back (-1); physical left (-dx) = Forward (+1)
    const sign = direction === -1 ? 1 : -1
    await cdpTwoFingerSwipe(cdp, spot, [
      { dx: 30 * sign, dy: 0 },
      { dx: 60 * sign, dy: 0 },
      { dx: 90 * sign, dy: 0 },
    ])
    return
  }
  // Playwright WebKit wkInput only exposes Input.dispatchTapEvent (no multi-touch/touchmove command),
  // so WebKit exercises the exact same guarded traversal action through the emulator-lane-only seam.
  await page.evaluate(dir => {
    const fn = (window as unknown as { __shellSwipeTraverse?: (d: number) => boolean }).__shellSwipeTraverse
    if (typeof fn !== 'function') throw new Error('expected emulator-lane __shellSwipeTraverse hook on marked shell')
    fn(dir)
  }, direction)
}

async function launchScroller(page: Page) {
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') await focusMindbox(page)
    await mindbox(page).fill('/_scroller')
    await page.keyboard.press('Shift+Enter')
    await expect(chooser.or(refusal).first()).toBeVisible({ timeout: 15_000 })
    if (await refusal.isVisible()) {
      const said = (await refusal.innerText()).trim()
      await page.keyboard.press('Escape')
      await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
      throw new Error(`refused: ${said}`)
    }
  }).toPass({ timeout: 30_000 })
  return chooser
}

test('shell swipe restores query and scroll', async ({ browser, browserName }) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  if (browserName === 'chromium') await ctx.grantPermissions(['local-network-access'])
  await ctx.addInitScript(installScrollObserver)
  await ctx.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
    Object.defineProperty(window, 'webkit', {
      value: {
        messageHandlers: {
          mindPageAuthV1: { postMessage: () => Promise.resolve({ error: 'cancelled' }) },
          mindPageHapticV1: {
            postMessage: (word: unknown) => {
              ;((window as unknown as { __haptics?: unknown[] }).__haptics ??= []).push(word)
            },
          },
        },
      },
      configurable: true,
    })
  })
  await ctx.route('**/*', async route => {
    const req = route.request()
    const u = new URL(req.url())
    if (req.resourceType() === 'document' && u.pathname === '/' && u.search === '') {
      const res = await route.fetch()
      await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
      return
    }
    await route.fallback()
  })

  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const cdp = browserName === 'chromium' ? await ctx.newCDPSession(page) : null

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.goto('/')
    await page.evaluate(secret => {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
    }, ADMIN_SECRET)
    settling = true
    await signInRecovering(page, ADMIN, '/')
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    // Seed tall distinct lists for Entry A (full list) and Entry B (#sw_b)
    const filler = (tag: string, n: number) =>
      Array.from({ length: 8 }, (_, k) => `Paragraph ${k + 1} for ${tag} item ${n}: ordinary reading content for shell swipe.`).join('\n\n')
    const notes = [
      `#sw_b Target parent B.\n\n${filler('B-root', 0)}`,
      ...Array.from({ length: 8 }, (_, i) => `#sw_b/${i + 1} Target list B item ${i + 1}.\n\n${filler('B', i + 1)}`),
      ...Array.from({ length: 6 }, (_, i) => `#sw_a_${i + 1} Recent list A item ${i + 1}.\n\n${filler('A', i + 1)}`),
    ]
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(page)

    // ---- Phase 0: Cross-document neighbor refusal (sameDocument === false) ---------------------
    // Chromium tests sameDocument: false at the EXACT allowed root URL ('/'), pinning sameDocument alone;
    // WebKit navigates from /server_id -> / so entries[cur - 1] is a real another-document entry.
    settling = true
    if (browserName === 'chromium') {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load' }),
        page.evaluate(() => (window as unknown as { navigation: { navigate: (u: string, o: object) => void } }).navigation.navigate('/', { history: 'push' })),
      ])
    } else {
      await page.goto('/server_id')
      await page.goto('/')
    }
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await revealAllItems(page)
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    const crossScrollsBefore = await waitScrollQuiet(page)

    const crossDocPremise = await page.evaluate(() => {
      const nav = (window as unknown as { navigation: EventTarget & { currentEntry: { index: number; key: string }; entries: () => { key: string; url: string; sameDocument: boolean }[] } }).navigation
      const entries = nav.entries()
      const cur = nav.currentEntry
      const prev = entries[cur.index - 1]
      const w = window as unknown as { __docToken?: string; __crossNavEvents?: number; _editor_change_pending?: boolean; _popstate_scroll_pending?: boolean; _history_update_pending?: boolean }
      w.__docToken = 'alive-doc-1'
      w.__crossNavEvents = 0
      nav.addEventListener('navigate', () => { w.__crossNavEvents = (w.__crossNavEvents ?? 0) + 1 })
      return {
        curIndex: cur.index,
        curKey: cur.key,
        prevSameDoc: prev?.sameDocument ?? null,
        prevUrl: prev?.url ?? null,
        originRoot: location.origin + '/',
        mode: window._scroller_mode,
        marked: document.documentElement.hasAttribute('data-mindpage-edges'),
        guardsClear: !w._editor_change_pending && !w._popstate_scroll_pending && !w._history_update_pending && !document.querySelector('.background.visible') && document.visibilityState === 'visible',
      }
    })
    expect(crossDocPremise.marked, 'premise: marked shell active').toBe(true)
    expect(crossDocPremise.mode, 'premise: Body mode is default').toBe('body')
    expect(crossDocPremise.guardsClear, 'premise: page guards clear before cross-document swipe').toBe(true)
    expect(crossDocPremise.prevSameDoc, 'premise: adjacent back entry is another document').toBe(false)
    if (browserName === 'chromium') {
      expect(crossDocPremise.prevUrl, 'premise: other-document neighbor shares exact allowed root URL').toBe(crossDocPremise.originRoot)
    }

    await performSwipe(page, cdp, -1)
    // Fixed bounded wait: absence of a cross-document reload has no completion event; loopback
    // document commit took ~300-500 ms when the sameDocument guard was mutated, so 800 ms bounds
    // both document unload/commit and any navigate event.
    await page.waitForTimeout(800)
    expect(await scrollCount(page), 'no scroll event masked the cross-document refusal').toBe(crossScrollsBefore)
    const afterCrossDoc = await page.evaluate(() => ({
      token: (window as unknown as { __docToken?: string }).__docToken ?? null,
      key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
      navEvents: (window as unknown as { __crossNavEvents?: number }).__crossNavEvents ?? -1,
    }))
    expect(afterCrossDoc, 'swipe back does nothing when neighbor is another document').toEqual({
      token: 'alive-doc-1',
      key: crossDocPremise.curKey,
      navEvents: 0,
    })

    // ---- Phase 1: Body layout (Page off keeps Body as physical scroll owner) -------------------
    const bodyMetrics = await page.evaluate(() => ({
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      scrollHeight: document.body.scrollHeight,
      clientHeight: document.body.clientHeight,
      isBody: window._scroller?.() === document.body,
      winY: window.scrollY,
    }))
    expect(bodyMetrics.isBody, 'Body is scroll owner when Page is off').toBe(true)
    expect(bodyMetrics.winY, 'window.scrollY stays 0 in Body mode').toBe(0)

    const aBodyTarget = Math.min(bodyMetrics.scrollHeight - bodyMetrics.clientHeight - 100, bodyMetrics.headerTop + 500)
    expect(aBodyTarget, 'premise: Body Entry A scrollable below header').toBeGreaterThan(bodyMetrics.headerTop + 250)
    const aBodyPos = await scrollAndRecord(page, aBodyTarget, 'body')

    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            hasB: Array.from(document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .item')).some(el => el.textContent?.includes('Target list B')),
            sh: document.body.scrollHeight - document.body.clientHeight,
          })),
        { timeout: 15_000 },
      )
      .toEqual(expect.objectContaining({ hasB: true }))

    const bBodyTarget = await page.evaluate(() => {
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      return Math.min(document.body.scrollHeight - document.body.clientHeight - 100, h + 1100)
    })
    expect(Math.abs(bBodyTarget - aBodyPos), 'premise: Entry B scroll distinct from Entry A').toBeGreaterThan(250)
    const bBodyPos = await scrollAndRecord(page, bBodyTarget, 'body')

    // 1a. Back & Forward legs restore query and physical Body scroll
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    const bodyAfterBack = await page.evaluate(() => ({
      bodyTop: document.body.scrollTop,
      winY: window.scrollY,
      query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      hasA: Array.from(document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .item')).some(el => el.textContent?.includes('Recent list A')),
    }))
    expect(bodyAfterBack.query).toBe('')
    expect(bodyAfterBack.hasA).toBe(true)
    expect(Math.abs(bodyAfterBack.bodyTop - aBodyPos), `Body Back scroll ${bodyAfterBack.bodyTop} vs ${aBodyPos}`).toBeLessThanOrEqual(2)
    expect(bodyAfterBack.winY, 'window.scrollY stays 0 on Body Back').toBe(0)

    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const bodyAfterFwd = await page.evaluate(() => ({
      bodyTop: document.body.scrollTop,
      winY: window.scrollY,
      query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
    }))
    expect(bodyAfterFwd.query).toBe('#sw_b')
    expect(Math.abs(bodyAfterFwd.bodyTop - bBodyPos), `Body Forward scroll ${bodyAfterFwd.bodyTop} vs ${bBodyPos}`).toBeLessThanOrEqual(2)
    expect(bodyAfterFwd.winY, 'window.scrollY stays 0 on Body Forward').toBe(0)

    // 1b. Settled focused query is fine (never requires blur to swipe)
    await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
    await expect(mindbox(page)).toBeFocused()
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')

    // 1b2. One-finger edge swipe in Body layout (Chromium Input.dispatchTouchEvent)
    if (cdp) {
      const navInfo = () =>
        page.evaluate(() => {
          const nav = (window as unknown as { navigation: { currentEntry: { key: string; index: number }; entries: () => { key: string }[] } }).navigation
          const cur = nav.currentEntry
          const entries = nav.entries()
          return {
            key: cur.key,
            index: cur.index,
            prevKey: entries[cur.index - 1]?.key ?? null,
            bodyTop: document.body.scrollTop,
            winY: window.scrollY,
            query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            openEditors: document.querySelectorAll('.items .super-container.editing, .items .item .editor').length,
          }
        })
      const bodyBefore = await navInfo()
      expect(bodyBefore.prevKey, 'premise: adjacent Back entry exists before edge swipe').toBeTruthy()

      // Negative control: central one-finger swipe (outside 24 px bands) does nothing
      const centerSpot = await findReadingSpot(page)
      await takeHaptics(page)
      const centerScrolls = await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, { x: centerSpot.x, y: centerSpot.y1 }, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
      await page.waitForTimeout(150)
      expect({ key: (await navInfo()).key, scrolls: await scrollCount(page), haptics: await takeHaptics(page), openEditors: (await navInfo()).openEditors }, 'central one-finger swipe outside 24 px bands does nothing').toEqual({
        key: bodyBefore.key,
        scrolls: centerScrolls,
        haptics: [],
        openEditors: 0,
      })

      // Body Back from left edge (verified actual hit after redraw; one adjacent key, restored query, Body scroll, window fixed, no editor, reveal+commit lights only)
      const leftBodySpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, leftBodySpot, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
      await waitSettledTraversal(page, '')
      await page.waitForTimeout(100)
      const bodyEdgeBack = await navInfo()
      expect(bodyEdgeBack.key, 'Body edge Back lands on exact adjacent entry key').toBe(bodyBefore.prevKey)
      expect(bodyEdgeBack.index, 'Body edge Back steps by exactly 1').toBe(bodyBefore.index - 1)
      expect(bodyEdgeBack.query, 'Body edge Back restores Entry A query').toBe('')
      expect(Math.abs(bodyEdgeBack.bodyTop - aBodyPos), `Body edge Back scroll ${bodyEdgeBack.bodyTop} vs ${aBodyPos}`).toBeLessThanOrEqual(2)
      expect(bodyEdgeBack.winY, 'Body edge Back keeps window.scrollY at 0').toBe(0)
      expect(bodyEdgeBack.openEditors, 'Body edge Back opens no accidental editor').toBe(0)
      expect(await takeHaptics(page), 'Body edge Back emits reveal + commit lights with no extra tick').toEqual(['light', 'light'])

      // Body Forward from right edge (re-verified actual hit after redraw on Entry A)
      const rightBodySpot = await findEdgeReadingSpot(page, 'right')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, rightBodySpot, [{ dx: -30, dy: 0 }, { dx: -60, dy: 0 }, { dx: -95, dy: 0 }])
      await waitSettledTraversal(page, '#sw_b')
      await page.waitForTimeout(100)
      const bodyEdgeFwd = await navInfo()
      expect(bodyEdgeFwd.key, 'Body edge Forward returns to exact Entry B key').toBe(bodyBefore.key)
      expect(bodyEdgeFwd.index, 'Body edge Forward steps by exactly 1').toBe(bodyBefore.index)
      expect(bodyEdgeFwd.query, 'Body edge Forward restores Entry B query').toBe('#sw_b')
      expect(Math.abs(bodyEdgeFwd.bodyTop - bBodyPos), `Body edge Forward scroll ${bodyEdgeFwd.bodyTop} vs ${bBodyPos}`).toBeLessThanOrEqual(2)
      expect(bodyEdgeFwd.winY, 'Body edge Forward keeps window.scrollY at 0').toBe(0)
      expect(bodyEdgeFwd.openEditors, 'Body edge Forward opens no accidental editor').toBe(0)
      expect(await takeHaptics(page), 'Body edge Forward emits reveal + commit lights with no extra tick').toEqual(['light', 'light'])

      // Real edge vertical scroll in Body mode (scrolling wins: Body moves, window fixed, no nav, no editor, no tick)
      const scrollEdgeSpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      const edgeScrollCountBefore = await waitScrollQuiet(page)
      const edgeScrollTopBefore = (await navInfo()).bodyTop
      await cdpOneFingerSwipe(cdp, scrollEdgeSpot, [{ dx: 0, dy: 25 }, { dx: 0, dy: 60 }, { dx: 0, dy: 100 }, { dx: 0, dy: 140 }])
      await page.waitForTimeout(150)
      const afterEdgeScroll = await navInfo()
      expect(afterEdgeScroll.bodyTop, 'real edge vertical drag scrolls Body').toBeLessThan(edgeScrollTopBefore - 10)
      expect(afterEdgeScroll.winY, 'Body edge vertical scroll keeps window.scrollY at 0').toBe(0)
      expect(await scrollCount(page), 'real edge vertical drag delivered scroll events').toBeGreaterThan(edgeScrollCountBefore)
      expect(afterEdgeScroll.key, 'real edge vertical scroll does not navigate').toBe(bodyBefore.key)
      expect(afterEdgeScroll.openEditors, 'real edge vertical scroll opens no editor').toBe(0)
      expect(await takeHaptics(page), 'real edge vertical scroll emits no swipe ticks').toEqual([])
      await waitScrollQuiet(page, 350)
      await scrollAndRecord(page, bBodyPos, 'body')

      // Horizontal overflow box at the left edge (scrollLeft === 0) refuses one-finger edge swipe
      const edgeHSpot = await page.evaluate(s => {
        const host =
          document.elementFromPoint(s.x, s.y)?.closest<HTMLElement>('.item') ??
          document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .item')!
        const box = document.createElement('div')
        box.id = 'e2e-edge-hscroll-box'
        box.style.cssText = `position:fixed;left:0;top:${Math.max(120, s.y - 20)}px;width:220px;height:100px;overflow-x:auto;z-index:2;background:#111;`
        const inner = document.createElement('div')
        inner.style.cssText = 'width:800px;height:100px;'
        inner.textContent = 'wide edge horizontal content'
        box.appendChild(inner)
        host.appendChild(box)
        const r = box.getBoundingClientRect()
        const x = 12, y = Math.round(r.top + 40)
        const hit = document.elementFromPoint(x, y)
        return { x, y, sl: box.scrollLeft, sw: box.scrollWidth, cw: box.clientWidth, inside: box.contains(hit) }
      }, scrollEdgeSpot)
      expect(edgeHSpot.inside && edgeHSpot.sl === 0 && edgeHSpot.sw > edgeHSpot.cw, 'premise: edge overflow box hit at x=12, scrollLeft=0').toBe(true)
      await takeHaptics(page)
      const edgeHScrolls = await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, { x: edgeHSpot.x, y: edgeHSpot.y }, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
      await page.waitForTimeout(150)
      expect({ key: (await navInfo()).key, scrolls: await scrollCount(page), haptics: await takeHaptics(page) }, 'edge horizontal overflow refuses one-finger swipe').toEqual({
        key: bodyBefore.key,
        scrolls: edgeHScrolls,
        haptics: [],
      })
      await page.evaluate(() => document.getElementById('e2e-edge-hscroll-box')?.remove())

      // Draft retention: live draft in focused MindBox blocks one-finger edge swipe and retains draft
      await scrollAndRecord(page, bodyMetrics.headerTop, 'body')
      const edgeDraftScrolls = await waitScrollQuiet(page)
      const edgeDraftSpot = await findEdgeReadingSpot(page, 'left')
      await page.evaluate(() => {
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(ta.value.length, ta.value.length)
      })
      await page.keyboard.insertText(' draft')
      await takeHaptics(page)
      await cdpOneFingerSwipe(cdp, edgeDraftSpot, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
      await page.waitForTimeout(150)
      const afterEdgeDraft = await navInfo()
      expect({ key: afterEdgeDraft.key, query: afterEdgeDraft.query, openEditors: afterEdgeDraft.openEditors, scrolls: await scrollCount(page), haptics: await takeHaptics(page) }, 'edge swipe during draft stays on entry and retains draft').toEqual({
        key: bodyBefore.key,
        query: '#sw_b draft',
        openEditors: 0,
        scrolls: edgeDraftScrolls,
        haptics: [],
      })
      for (let i = 0; i < 6; i++) await page.keyboard.press('Backspace')
      await expect(mindbox(page)).toHaveValue('#sw_b')
      await expect.poll(() => page.evaluate(() => !(window as unknown as { _editor_change_pending?: boolean })._editor_change_pending), { timeout: 10_000 }).toBe(true)
      await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).blur())
      await scrollAndRecord(page, bBodyPos, 'body')

      // Cancelled edge swipe (> 20 px, short) opens no accidental editor and emits reveal light only; fresh tap opens editor cleanly
      const cancelTapSpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, cancelTapSpot, [{ dx: 15, dy: 0 }, { dx: 32, dy: 0 }])
      await page.waitForTimeout(150)
      expect({ key: (await navInfo()).key, openEditors: (await navInfo()).openEditors, haptics: await takeHaptics(page) }, 'cancelled edge swipe > 20 px suppresses accidental editor with reveal tick only').toEqual({
        key: bodyBefore.key,
        openEditors: 0,
        haptics: ['light'],
      })
      await cdpTap(cdp, cancelTapSpot.x, cancelTapSpot.y)
      await expect.poll(() => page.evaluate(() => document.querySelectorAll('.items .super-container.editing, .items .item .editor').length), { timeout: 5_000 }).toBe(1)
      await page.keyboard.press('Escape')
      await expect.poll(() => page.evaluate(() => document.querySelectorAll('.items .super-container.editing, .items .item .editor').length), { timeout: 5_000 }).toBe(0)
      await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
      await waitScrollQuiet(page, 350)
      await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).blur())
      await scrollAndRecord(page, bBodyPos, 'body')

      // 1b3. Held two-finger pair in Body layout (Page off): green Back at 40 px -> yellow 'too slow' and fade while held -> two lifts leave it gone
      await expect.poll(() => readCueCleanup(page), { timeout: 5_000, intervals: [50, 100] }).toEqual(HOLD_CLEAN)
      expect(await page.evaluate(() => window._scroller_mode), 'held pair sequence runs in Body layout').toBe('body')
      const holdBodyBefore = await navInfo()
      const holdPairSpot = await findReadingSpot(page)
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await startCueProbe(page)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x: holdPairSpot.x, y: holdPairSpot.y1, id: 1 },
          { x: holdPairSpot.x, y: holdPairSpot.y2, id: 2 },
        ],
      })
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: holdPairSpot.x + 40, y: holdPairSpot.y1, id: 1 },
          { x: holdPairSpot.x + 40, y: holdPairSpot.y2, id: 2 },
        ],
      })
      expect(await sampleCueProbe(page), 'premise: Body pair green Back at 40 px, progress 0.5, one light').toMatchObject(HOLD_GREEN_BACK)
      await expect
        .poll(async () => (await readCueHold(page)).firstReason !== null, { message: 'Body pair turns yellow while held', timeout: 5_000, intervals: [25, 50] })
        .toBe(true)
      const bodyHeldYellow = await readCueHold(page)
      expect(bodyHeldYellow.firstReason, 'Body pair yellow latched while held before further input').toMatchObject(HOLD_YELLOW_SLOW)
      expect({ reasonCount: bodyHeldYellow.reasonCount, hideBeforeReason: bodyHeldYellow.hideBeforeReason }, 'Body pair transitions directly with one reason').toEqual({
        reasonCount: 1, hideBeforeReason: 0,
      })
      await expect.poll(() => readCueCleanup(page), { message: 'Body pair yellow cleans up while held', timeout: 5_000, intervals: [50, 100] }).toEqual(HOLD_CLEAN)
      const bodyCleanedHold = await readCueHold(page)
      expect(bodyCleanedHold.cleanedAt, 'Body pair cleaned up while held').not.toBeNull()
      expect(bodyCleanedHold.cleanedAt! - bodyHeldYellow.firstReason!.reasonAt, 'Body pair held full fade before cleanup').toBeGreaterThanOrEqual(700)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [{ x: holdPairSpot.x + 40, y: holdPairSpot.y2, id: 2 }],
      })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      const heldBodyCue = await finishCueProbe(page)
      expect(heldBodyCue.firstEnd, 'Body pair first lift leaves cue gone').toMatchObject({ touches: 1, ...HOLD_GONE_END })
      expect(heldBodyCue.lastEnd, 'Body pair second lift leaves cue gone').toMatchObject({ touches: 0, ...HOLD_GONE_END })
      expect({ reasonCount: heldBodyCue.reasonCount, hideBeforeReason: heldBodyCue.hideBeforeReason }, 'Body pair lifts trigger no repeat').toEqual({
        reasonCount: 1, hideBeforeReason: 0,
      })
      expect(await readCueCleanup(page), 'Body pair stays clean after both lifts').toEqual(HOLD_CLEAN)
      const afterHoldBody = await navInfo()
      expect(afterHoldBody.key, 'Body held pair leaves entry key unchanged').toBe(holdBodyBefore.key)
      expect(afterHoldBody.query, 'Body held pair leaves query unchanged').toBe(holdBodyBefore.query)
      expect(Math.abs(afterHoldBody.bodyTop - holdBodyBefore.bodyTop), 'Body held pair leaves scroll unchanged').toBeLessThanOrEqual(2)
      expect(afterHoldBody.winY, 'Body held pair keeps window.scrollY at 0').toBe(0)
      expect(afterHoldBody.openEditors, 'Body held pair opens no editor').toBe(0)
      expect(await takeHaptics(page), 'Body held pair posts one reveal light only').toEqual(['light'])
    }

    // 1c. Untrusted synthetic touch events ignored in BOTH engines (WebKit forbids `new Touch`, so attach `touches` on Event)
    const untrustedScrollsBefore = await waitScrollQuiet(page)
    const bKey = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
    await page.evaluate(() => {
      const target = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .item') ?? document.body
      const mk = (type: string, pts: [number, number, number][]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true })
        const list = pts.map(([id, x, y]) => ({ identifier: id, target, clientX: x, clientY: y }))
        Object.defineProperty(ev, 'touches', { value: list })
        Object.defineProperty(ev, 'changedTouches', { value: list })
        return ev
      }
      window.dispatchEvent(mk('touchstart', [[1, 100, 220], [2, 100, 280]]))
      window.dispatchEvent(mk('touchmove', [[1, 190, 220], [2, 190, 280]]))
      window.dispatchEvent(mk('touchend', []))
    })
    // Fixed bounded wait: same-document traverseTo commits in one task/frame (~5-20 ms), so 150 ms bounds an erroneous traversal.
    await page.waitForTimeout(150)
    expect(await scrollCount(page), 'untrusted touch check stayed scroll-quiet').toBe(untrustedScrollsBefore)
    expect(await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key), 'untrusted touch ignored').toBe(bKey)

    // 1d. Real two-finger negative controls in Chromium (pinning scrolling wins, 3:1, reversal, third finger, horizontal scroll region)
    if (cdp) {
      const spot = await findReadingSpot(page)
      const curKey = () => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)

      // Scrolling wins (scroll Body down and right back to exact original offset mid-swipe;
      // requires scroll delivery, restored offset, expired cooldown, completed 250 ms write, and gesture <= 1000 ms)
      await runScrollAndReturnCheck(page, cdp, spot, bBodyPos, 'body', bKey, 'scrolling wins: scroll-then-return rejects swipe')

      // 3:1 direction rule (2.5:1 diagonal: 75 px horizontal, 30 px vertical <= maxVert 56 so only 3:1 rejects)
      const ratioScrolls = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, spot, [
        { dx: 30, dy: 12 },
        { dx: 60, dy: 24 },
        { dx: 75, dy: 30 },
      ])
      // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo.
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, '3:1 direction rule rejects 2.5:1 diagonal swipe').toEqual({
        key: bKey,
        scrolls: ratioScrolls,
      })

      // Reversal (advance +80, pull back -20 to +60, resume +95)
      const revScrolls = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, spot, [
        { dx: 40, dy: 0 },
        { dx: 80, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'reversal mid-swipe rejects swipe').toEqual({
        key: bKey,
        scrolls: revScrolls,
      })

      // Third finger touches down and lifts mid-swipe
      const thirdScrolls = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(
        cdp,
        spot,
        [{ dx: 40, dy: 0 }, { dx: 95, dy: 0 }],
        { thirdFingerAtStep: 0 },
      )
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'third finger mid-swipe rejects swipe').toEqual({
        key: bKey,
        scrolls: thirdScrolls,
      })

      // Horizontally scrollable region even at its left limit (scrollLeft === 0).
      // Mounted as a fixed overlay child of the visible .item at `spot` so it sits inside .items
      // without changing item height or triggering a layout/scroll pass.
      const hSpot = await page.evaluate(s => {
        const host =
          document.elementFromPoint(s.x, s.y1)?.closest<HTMLElement>('.item') ??
          document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .item')!
        const box = document.createElement('div')
        box.id = 'e2e-hscroll-box'
        box.style.cssText = `position:fixed;left:60px;top:${Math.max(120, s.y1 - 20)}px;width:260px;height:120px;overflow-x:auto;z-index:2;background:#111;`
        const inner = document.createElement('div')
        inner.style.cssText = 'width:900px;height:120px;'
        inner.textContent = 'wide horizontal content'
        box.appendChild(inner)
        host.appendChild(box)
        const r = box.getBoundingClientRect()
        const x = Math.round(r.left + 80), y1 = Math.round(r.top + 25), y2 = Math.round(r.top + 85)
        const e1 = document.elementFromPoint(x, y1), e2 = document.elementFromPoint(x, y2)
        return { x, y1, y2, sl: box.scrollLeft, sw: box.scrollWidth, cw: box.clientWidth, inside: box.contains(e1) && box.contains(e2) }
      }, spot)
      const hScrollsBefore = await waitScrollQuiet(page)
      expect(hSpot.sl).toBe(0)
      expect(hSpot.sw).toBeGreaterThan(hSpot.cw + 100)
      expect(hSpot.inside, 'premise: both touch starts hit inside horizontally scrollable box').toBe(true)
      await cdpTwoFingerSwipe(cdp, hSpot, [{ dx: 45, dy: 0 }, { dx: 95, dy: 0 }])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'horizontally scrollable region at scrollLeft=0 rejects swipe').toEqual({
        key: bKey,
        scrolls: hScrollsBefore,
      })
      await page.evaluate(() => document.getElementById('e2e-hscroll-box')?.remove())

      // Real rendered tag control (<mark>): one contact on a real rendered <mark> tag, the other on nearby ordinary text,
      // paired with a successful swipe on nearby ordinary text in the same region (review 47).
      const tagSpot = await page.evaluate(sel => {
        const itemsRoot = document.querySelector('.items')
        const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
        const minY = Math.max(headerBottom + 16, 100)
        const maxY = window.innerHeight - 120
        const isOrdinary = (el: Element | null) => !!el && !!itemsRoot?.contains(el) && !el.closest(sel)
        for (const m of Array.from(document.querySelectorAll<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .item mark'))) {
          const r = m.getBoundingClientRect()
          if (r.width < 10 || r.height < 8 || r.top < minY || r.bottom > maxY - 120) continue
          const x = Math.round(r.left + r.width / 2), y1 = Math.round(r.top + r.height / 2)
          const hit1 = document.elementFromPoint(x, y1)
          if (!hit1?.closest('mark')) continue
          for (const dy of [55, 70, 90]) {
            const y2 = y1 + dy, y3 = y2 + 60
            if (y3 > window.innerHeight - 40) continue
            const hit2 = document.elementFromPoint(x, y2)
            const hit3 = document.elementFromPoint(x, y3)
            if (isOrdinary(hit2) && isOrdinary(hit3)) {
              return {
                x, y1, y2, y3,
                markTag: hit1.closest('mark')!.tagName,
                markClass: hit1.closest('mark')!.className,
              }
            }
          }
        }
        return null
      }, REAL_CONTROL_SELECTOR)
      expect(tagSpot, 'premise: found real rendered <mark> tag and nearby ordinary text in viewport').toBeTruthy()
      expect(tagSpot!.markTag).toBe('MARK')
      const tagScrollsBefore = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, { x: tagSpot!.x, y1: tagSpot!.y1, y2: tagSpot!.y2 }, [
        { dx: 30, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'real tag control rejects swipe when one contact starts on <mark>').toEqual({
        key: bKey,
        scrolls: tagScrollsBefore,
      })

      // Paired positive: swipe on nearby ordinary text (same x, y2 & y3 right below the <mark>) succeeds
      await cdpTwoFingerSwipe(cdp, { x: tagSpot!.x, y1: tagSpot!.y2, y2: tagSpot!.y3 }, [
        { dx: 30, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await waitSettledTraversal(page, '')
      await performSwipe(page, cdp, 1)
      await waitSettledTraversal(page, '#sw_b')
      // Tap-only SVG opt-in and compatibility mouse guard inside a real item (Chromium Body layout)
      const svgItemText = [
        '#sw_b/svg Tap-only SVG equivalence item.',
        '',
        '```_html',
        '<div id="e2e-svg-dot" class="dot" _clickable _cache_key="e2e-svg-dot"><script>',
        'var dot = document.getElementById("e2e-svg-dot")',
        'if (dot && !dot.querySelector("svg")) {',
        '  var SVG = "http://www.w3.org/2000/svg"',
        '  var XLINK = "http://www.w3.org/1999/xlink"',
        '  var XHTML = "http://www.w3.org/1999/xhtml"',
        '  var mk = function (tag, attrs) {',
        '    var el = document.createElementNS(SVG, tag)',
        '    if (attrs) for (var k in attrs) el.setAttribute(k, attrs[k])',
        '    return el',
        '  }',
        '  var svg = mk("svg", { width: "300", height: "170", viewBox: "0 0 300 170", style: "display:block" })',
        '  if (window.__e2eSvgMarked) svg.setAttribute("data-shell-swipe", "tap")',
        '  svg.appendChild(mk("polygon", { class: "bg", points: "0,0 300,0 300,170 0,170", fill: "#181818" }))',
        '  var nodeG = mk("g", { class: "node" })',
        '  var tipA = mk("a", { class: "svg-tip" })',
        '  tipA.setAttributeNS(XLINK, "xlink:title", "Node A tooltip")',
        '  tipA.appendChild(mk("rect", { x: "100", y: "10", width: "100", height: "46", fill: "#2a3b4c" }))',
        '  var nt = mk("text", { x: "150", y: "38", "text-anchor": "middle", fill: "#eee" })',
        '  nt.textContent = "Node A"',
        '  tipA.appendChild(nt)',
        '  nodeG.appendChild(tipA)',
        '  nodeG.addEventListener("click", function () {',
        '    window.__e2eSvgCounts = window.__e2eSvgCounts || { modals: 0, links: 0, editors: 0 }',
        '    window.__e2eSvgCounts.modals++',
        '    window._modal("e2e-svg-node-modal", { confirm: "OK", background: "confirm" })',
        '  })',
        '  svg.appendChild(nodeG)',
        '  var hrefA = mk("a", { class: "svg-href-link", href: "https://example.com/svg" })',
        '  hrefA.appendChild(mk("rect", { x: "10", y: "66", width: "85", height: "40", fill: "#3a2a4c" }))',
        '  var ht = mk("text", { x: "52", y: "91", "text-anchor": "middle", fill: "#eee" })',
        '  ht.textContent = "href"',
        '  hrefA.appendChild(ht)',
        '  hrefA.addEventListener("click", function (ev) {',
        '    ev.preventDefault()',
        '    window.__e2eSvgCounts = window.__e2eSvgCounts || { modals: 0, links: 0, editors: 0 }',
        '    window.__e2eSvgCounts.links++',
        '  })',
        '  svg.appendChild(hrefA)',
        '  var xlinkA = mk("a", { class: "svg-xlink-link" })',
        '  xlinkA.setAttributeNS(XLINK, "xlink:href", "https://example.com/xlink")',
        '  xlinkA.appendChild(mk("rect", { x: "107", y: "66", width: "86", height: "40", fill: "#4c3a2a" }))',
        '  var xt = mk("text", { x: "150", y: "91", "text-anchor": "middle", fill: "#eee" })',
        '  xt.textContent = "xlink"',
        '  xlinkA.appendChild(xt)',
        '  xlinkA.addEventListener("click", function (ev) {',
        '    ev.preventDefault()',
        '    window.__e2eSvgCounts = window.__e2eSvgCounts || { modals: 0, links: 0, editors: 0 }',
        '    window.__e2eSvgCounts.links++',
        '  })',
        '  svg.appendChild(xlinkA)',
        '  var fo = mk("foreignObject", { class: "svg-fo", x: "205", y: "66", width: "85", height: "40" })',
        '  var foDiv = document.createElementNS(XHTML, "div")',
        '  foDiv.setAttribute("style", "width:85px;height:40px;line-height:40px;text-align:center;background:#2a4c3a;color:#eee;")',
        '  foDiv.textContent = "fo"',
        '  fo.appendChild(foDiv)',
        '  svg.appendChild(fo)',
        '  dot._clickable = function (ev) { return !!(ev.target && ev.target.closest(".node, a")) }',
        '  dot.appendChild(svg)',
        '}',
        '</script></div>',
        '```',
        '',
        'Ordinary eligible prose below the tap-only SVG for swipe partner testing.',
      ].join('\n')

      await page.evaluate(text => {
        const w = window as unknown as {
          __e2eSvgMarked?: boolean
          __e2eSvgCounts?: { modals: number; links: number; editors: number }
          __e2eSvgObs?: MutationObserver
        }
        w.__e2eSvgMarked = false
        w.__e2eSvgCounts = { modals: 0, links: 0, editors: 0 }
        const itemsRoot = document.querySelector('.items')
        if (itemsRoot) {
          w.__e2eSvgObs?.disconnect()
          const obs = new MutationObserver(() => {
            if (itemsRoot.querySelector('.super-container.editing, .item .editor')) w.__e2eSvgCounts!.editors++
          })
          obs.observe(itemsRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
          w.__e2eSvgObs = obs
        }
        window._create(text)
      }, svgItemText)
      await waitAllSaved(page)
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const dot = document.getElementById('e2e-svg-dot')
              return !!dot?.querySelector('svg .node') && !dot.querySelector('script')
            }),
          { message: 'tap-only SVG item rendered and cached', timeout: 15_000 },
        )
        .toBe(true)

      const scrollSvgIntoView = async () => {
        const targetY = await page.evaluate(() => {
          const dot = document.getElementById('e2e-svg-dot')
          if (!dot) return null
          const r = dot.getBoundingClientRect()
          const cur = document.body.scrollTop
          const maxY = Math.max(0, document.body.scrollHeight - document.body.clientHeight)
          return Math.max(0, Math.min(maxY, Math.round(cur + r.top - 180)))
        })
        expect(targetY, 'premise: #e2e-svg-dot visible to scroll into view').not.toBeNull()
        await scrollAndRecord(page, targetY!, 'body')
      }

      const readSvgHits = async () =>
        page.evaluate(() => {
          const XLINK = 'http://www.w3.org/1999/xlink'
          const dot = document.getElementById('e2e-svg-dot') as HTMLElement | null
          const svg = dot?.querySelector('svg') as SVGSVGElement | null
          if (!dot || !svg) return null
          const r = svg.getBoundingClientRect()
          const pt = (sx: number, sy: number) => {
            const x = Math.round(r.left + sx)
            const y = Math.round(r.top + sy)
            return { x, y, hit: document.elementFromPoint(x, y) }
          }
          const node = pt(150, 33)
          const bgCenter = pt(150, 142)
          const href = pt(52, 86)
          const bgLeft = pt(52, 142)
          const xlink = pt(150, 86)
          const fo = pt(247, 86)
          const bgRight = pt(247, 142)
          const tipA = node.hit?.closest('a') ?? null
          const hrefA = href.hit?.closest('a') ?? null
          const xlinkA = xlink.hit?.closest('a') ?? null
          return {
            mode: window._scroller_mode,
            marked: svg.getAttribute('data-shell-swipe'),
            directClickableParent: svg.parentElement === dot && dot.hasAttribute('_clickable'),
            noHScroll: dot.scrollWidth <= dot.clientWidth,
            nodeOk: !!node.hit?.closest('.node') && !!tipA && tipA.hasAttributeNS(XLINK, 'title') && !tipA.hasAttribute('href') && !tipA.hasAttributeNS(XLINK, 'href'),
            bgCenterOk: !!bgCenter.hit?.classList.contains('bg'),
            bgLeftOk: !!bgLeft.hit?.classList.contains('bg'),
            bgRightOk: !!bgRight.hit?.classList.contains('bg'),
            hrefOk: !!hrefA && hrefA.hasAttribute('href'),
            xlinkOk: !!xlinkA && xlinkA.hasAttributeNS(XLINK, 'href') && !xlinkA.hasAttribute('href'),
            foOk: !!fo.hit?.closest('foreignObject'),
            node: { x: node.x, y: node.y },
            bgCenter: { x: bgCenter.x, y: bgCenter.y },
            href: { x: href.x, y: href.y },
            bgLeft: { x: bgLeft.x, y: bgLeft.y },
            xlink: { x: xlink.x, y: xlink.y },
            fo: { x: fo.x, y: fo.y },
            bgRight: { x: bgRight.x, y: bgRight.y },
          }
        })

      const readSvgActions = () =>
        page.evaluate(() => {
          const c = (window as unknown as { __e2eSvgCounts?: { modals: number; links: number; editors: number } }).__e2eSvgCounts
          return {
            modals: c?.modals ?? -1,
            links: c?.links ?? -1,
            editors: c?.editors ?? -1,
            openEditors: document.querySelectorAll('.items .super-container.editing, .items .item .editor').length,
            modalVisible: !!document.querySelector('.background.visible'),
          }
        })

      const curIdx = () =>
        page.evaluate(() => (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation.currentEntry.index)

      try {
        await scrollSvgIntoView()
        const unmarkedHits = await readSvgHits()
        expect(unmarkedHits, 'premise: unmarked equivalent SVG hit-testable inside item').toBeTruthy()
        expect({
          mode: unmarkedHits!.mode,
          marked: unmarkedHits!.marked,
          directClickableParent: unmarkedHits!.directClickableParent,
          noHScroll: unmarkedHits!.noHScroll,
          nodeOk: unmarkedHits!.nodeOk,
          bgCenterOk: unmarkedHits!.bgCenterOk,
          bgLeftOk: unmarkedHits!.bgLeftOk,
          bgRightOk: unmarkedHits!.bgRightOk,
          hrefOk: unmarkedHits!.hrefOk,
          xlinkOk: unmarkedHits!.xlinkOk,
          foOk: unmarkedHits!.foOk,
        }, 'premise: unmarked SVG geometry and hit targets').toEqual({
          mode: 'body',
          marked: null,
          directClickableParent: true,
          noHScroll: true,
          nodeOk: true,
          bgCenterOk: true,
          bgLeftOk: true,
          bgRightOk: true,
          hrefOk: true,
          xlinkOk: true,
          foOk: true,
        })

        // 1. Identical start on UNMARKED SVG is refused (stays on #sw_b, zero modal/edit)
        const unmarkedScrolls = await waitScrollQuiet(page)
        await cdpTwoFingerSwipe(cdp, { x: unmarkedHits!.node.x, y1: unmarkedHits!.node.y, y2: unmarkedHits!.bgCenter.y }, [
          { dx: 30, dy: 0 },
          { dx: 60, dy: 0 },
          { dx: 95, dy: 0 },
        ])
        await page.waitForTimeout(150)
        expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'unmarked SVG rejects two-finger swipe').toEqual({
          key: bKey,
          scrolls: unmarkedScrolls,
        })
        expect(await readSvgActions(), 'unmarked refusal triggers zero modal/edit/link actions').toEqual({
          modals: 0, links: 0, editors: 0, openEditors: 0, modalVisible: false,
        })

        // 2. Mark the exact same outer SVG with data-shell-swipe="tap"
        await page.evaluate(() => {
          ;(window as unknown as { __e2eSvgMarked?: boolean }).__e2eSvgMarked = true
          document.querySelector('#e2e-svg-dot > svg')?.setAttribute('data-shell-swipe', 'tap')
        })
        const markedHits = await readSvgHits()
        expect(markedHits?.marked, 'outer SVG carries data-shell-swipe="tap"').toBe('tap')
        expect(markedHits?.node, 'identical coordinates for marked start').toEqual(unmarkedHits!.node)
        expect(markedHits?.bgCenter, 'identical bg coordinates for marked start').toEqual(unmarkedHits!.bgCenter)

        // 3. Refusals inside marked SVG: both SVG link forms (href and xlink:href) and foreignObject
        for (const [label, start] of [
          ['a[href]', { x: markedHits!.href.x, y1: markedHits!.href.y, y2: markedHits!.bgLeft.y }],
          ['a[xlink:href]', { x: markedHits!.xlink.x, y1: markedHits!.xlink.y, y2: markedHits!.bgCenter.y }],
          ['foreignObject', { x: markedHits!.fo.x, y1: markedHits!.fo.y, y2: markedHits!.bgRight.y }],
        ] as const) {
          const sBefore = await waitScrollQuiet(page)
          await cdpTwoFingerSwipe(cdp, start, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
          await page.waitForTimeout(150)
          expect({ key: await curKey(), scrolls: await scrollCount(page) }, `marked SVG still refuses ${label}`).toEqual({
            key: bKey,
            scrolls: sBefore,
          })
          expect(await readSvgActions(), `${label} refusal triggers zero modal/edit/link actions`).toEqual({
            modals: 0, links: 0, editors: 0, openEditors: 0, modalVisible: false,
          })
        }

        // 4. Short cancellation on marked SVG (node-first and blank-bg-first) stays on #sw_b with zero modal/edit
        const shortScrolls1 = await waitScrollQuiet(page)
        await cdpTwoFingerSwipe(cdp, { x: markedHits!.node.x, y1: markedHits!.node.y, y2: markedHits!.bgCenter.y }, [
          { dx: 15, dy: 0 },
          { dx: 25, dy: 0 },
        ])
        await page.waitForTimeout(150)
        expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'short swipe on marked SVG cancels without navigating').toEqual({
          key: bKey,
          scrolls: shortScrolls1,
        })
        expect(await readSvgActions(), 'short cancellation (node first) triggers zero modal/edit').toEqual({
          modals: 0, links: 0, editors: 0, openEditors: 0, modalVisible: false,
        })

        const shortScrolls2 = await waitScrollQuiet(page)
        await cdpTwoFingerSwipe(cdp, { x: markedHits!.node.x, y1: markedHits!.bgCenter.y, y2: markedHits!.node.y }, [
          { dx: 4, dy: 0 },
        ])
        await page.waitForTimeout(150)
        expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'tiny two-finger cancel on blank SVG bg stays on entry').toEqual({
          key: bKey,
          scrolls: shortScrolls2,
        })
        expect(await readSvgActions(), 'short cancellation (blank bg first) triggers zero modal/edit').toEqual({
          modals: 0, links: 0, editors: 0, openEditors: 0, modalVisible: false,
        })

        // 5. Identical marked start (tooltip-only xlink:title node + blank bg) performs one adjacent Back
        const idxBeforeBack = await curIdx()
        await waitScrollQuiet(page)
        await cdpTwoFingerSwipe(cdp, { x: markedHits!.node.x, y1: markedHits!.node.y, y2: markedHits!.bgCenter.y }, [
          { dx: 30, dy: 0 },
          { dx: 60, dy: 0 },
          { dx: 95, dy: 0 },
        ])
        await waitSettledTraversal(page, '')
        await page.waitForTimeout(150)
        expect(await curIdx(), 'marked SVG swipe moves exactly one adjacent Back step').toBe(idxBeforeBack - 1)
        expect(await readSvgActions(), 'Back swipe triggers zero modal/edit actions').toEqual({
          modals: 0, links: 0, editors: 0, openEditors: 0, modalVisible: false,
        })

        // 6. Recheck hits after Back on Entry A and perform one adjacent Forward from the marked SVG
        await scrollSvgIntoView()
        const afterBackHits = await readSvgHits()
        expect(afterBackHits, 'SVG re-hit-tested after Back navigation').toBeTruthy()
        expect({
          marked: afterBackHits!.marked,
          directClickableParent: afterBackHits!.directClickableParent,
          nodeOk: afterBackHits!.nodeOk,
          bgCenterOk: afterBackHits!.bgCenterOk,
        }, 'post-Back SVG hit targets valid').toEqual({
          marked: 'tap',
          directClickableParent: true,
          nodeOk: true,
          bgCenterOk: true,
        })
        await waitScrollQuiet(page)
        await cdpTwoFingerSwipe(cdp, { x: afterBackHits!.node.x, y1: afterBackHits!.node.y, y2: afterBackHits!.bgCenter.y }, [
          { dx: -30, dy: 0 },
          { dx: -60, dy: 0 },
          { dx: -95, dy: 0 },
        ])
        await waitSettledTraversal(page, '#sw_b')
        await page.waitForTimeout(150)
        expect(await curIdx(), 'marked SVG swipe moves exactly one adjacent Forward step').toBe(idxBeforeBack)
        expect(await curKey(), 'Forward returns to Entry B').toBe(bKey)
        expect(await readSvgActions(), 'Forward swipe triggers zero modal/edit actions').toEqual({
          modals: 0, links: 0, editors: 0, openEditors: 0, modalVisible: false,
        })

        // 7. Recheck hits after Forward navigation, then tap node once -> exactly one modal, zero editor
        const afterFwdHits = await readSvgHits()
        expect(afterFwdHits, 'SVG re-hit-tested after Forward navigation').toBeTruthy()
        expect({
          marked: afterFwdHits!.marked,
          directClickableParent: afterFwdHits!.directClickableParent,
          nodeOk: afterFwdHits!.nodeOk,
          bgCenterOk: afterFwdHits!.bgCenterOk,
          hrefOk: afterFwdHits!.hrefOk,
          xlinkOk: afterFwdHits!.xlinkOk,
        }, 'post-Forward SVG hit targets valid').toEqual({
          marked: 'tap',
          directClickableParent: true,
          nodeOk: true,
          bgCenterOk: true,
          hrefOk: true,
          xlinkOk: true,
        })
        await cdpTap(cdp, afterFwdHits!.node.x, afterFwdHits!.node.y)
        await expect(page.locator('.background.visible .modal')).toContainText('e2e-svg-node-modal', { timeout: 5_000 })
        expect(await readSvgActions(), 'next node tap opens exactly one modal with zero editor').toEqual({
          modals: 1, links: 0, editors: 0, openEditors: 0, modalVisible: true,
        })
        await page.keyboard.press('Escape')
        await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

        // Restore Entry A scroll (aBodyPos) and return to Entry B (#sw_b) for subsequent sections
        await performSwipe(page, cdp, -1)
        await waitSettledTraversal(page, '')
        await scrollAndRecord(page, aBodyPos, 'body')
        await performSwipe(page, cdp, 1)
        await waitSettledTraversal(page, '#sw_b')
      } finally {
        await page.evaluate(() => {
          const w = window as unknown as { __e2eSvgObs?: MutationObserver }
          w.__e2eSvgObs?.disconnect()
          delete w.__e2eSvgObs
        })
      }
    }

    // 1e. Draft refusal: start at headerTop so focus + insertText scroll nothing, isolating the draft guard
    // from SWIPE.recentScrollMs; assert zero scroll events between insertion and swipe.
    await scrollAndRecord(page, bodyMetrics.headerTop, 'body')
    const draftScrollsBefore = await waitScrollQuiet(page)
    const draftYBefore = await page.evaluate(() => document.body.scrollTop)
    const keyBeforeDraft = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
    await page.keyboard.insertText(' draft')
    const draftPremise = await page.evaluate(() => ({
      val: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      pending: !!(window as unknown as { _editor_change_pending?: boolean })._editor_change_pending,
      focused: document.activeElement?.id === 'textarea-mindbox',
      bodyTop: document.body.scrollTop,
      scrolls: (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1,
    }))
    expect(draftPremise, 'premise: live draft pending in focused MindBox with zero scroll from insertion').toEqual({
      val: '#sw_b draft',
      pending: true,
      focused: true,
      bodyTop: draftYBefore,
      scrolls: draftScrollsBefore,
    })
    await performSwipe(page, cdp, -1)
    // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo while staying inside the 500 ms MindBox debounce.
    await page.waitForTimeout(150)
    const afterDraft = await page.evaluate(() => ({
      key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
      val: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      focused: document.activeElement?.id === 'textarea-mindbox',
      bodyTop: document.body.scrollTop,
      scrolls: (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1,
    }))
    expect(afterDraft, 'draft refusal: stays on entry, keeps draft and focus untouched, with zero scroll').toEqual({
      key: keyBeforeDraft,
      val: '#sw_b draft',
      focused: true,
      bodyTop: draftYBefore,
      scrolls: draftScrollsBefore,
    })
    // Restore settled #sw_b without leaving a draft
    await page.keyboard.press('Backspace')
    for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await expect.poll(() => page.evaluate(() => !(window as unknown as { _editor_change_pending?: boolean })._editor_change_pending), { timeout: 10_000 }).toBe(true)
    await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).blur())
    await scrollAndRecord(page, bBodyPos, 'body')

    // 1e2. Outgoing scroll-position race with controlled time (review 47): hold the route's real 250 ms
    // historyUpdateTimer callback while recentScrollMs (150 ms) expires so ONLY !historyUpdatePending
    // refuses the swipe, then release the write and verify Entry B saves and restores the new offset.
    const bMovedTarget = Math.max(bodyMetrics.headerTop + 120, bBodyPos - 260)
    expect(Math.abs(bMovedTarget - bBodyPos), 'premise: race scroll offset distinct from bBodyPos').toBeGreaterThan(150)
    expect(Math.abs(bMovedTarget - aBodyPos), 'premise: race scroll offset distinct from aBodyPos').toBeGreaterThan(100)
    await waitScrollQuiet(page)
    await page.evaluate(() => {
      const w = window as unknown as {
        __swRace?: { held: (() => void) | null; dummyId: number; restore: () => void }
        _history_update_pending?: boolean
      }
      const origSet = window.setTimeout.bind(window)
      const origClear = window.clearTimeout.bind(window)
      const rec = { held: null as (() => void) | null, dummyId: 987654321, restore: () => {} }
      let restored = false
      rec.restore = () => {
        if (restored) return
        restored = true
        window.setTimeout = origSet
        window.clearTimeout = origClear
      }
      window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (typeof fn === 'function' && delay === 250 && w._history_update_pending && !rec.held) {
          rec.held = () => fn(...args)
          window.setTimeout = origSet
          return rec.dummyId as unknown as ReturnType<typeof setTimeout>
        }
        return origSet(fn, delay, ...args)
      }) as typeof window.setTimeout
      window.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        if (Number(id) === rec.dummyId) {
          rec.held = null
          return
        }
        return origClear(id)
      }) as typeof window.clearTimeout
      w.__swRace = rec
    })
    try {
      await page.evaluate(y => document.body.scrollTo(0, y), bMovedTarget)
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const w = window as unknown as { __swRace?: { held: (() => void) | null }; _history_update_pending?: boolean }
              return !!w.__swRace?.held && !!w._history_update_pending
            }),
          { message: 'captured real 250 ms historyUpdateTimer callback while historyUpdatePending is true', timeout: 10_000 },
        )
        .toBe(true)
      // Wait only for observed scroll silence > SWIPE.recentScrollMs (150 ms) WITHOUT waiting for the held 250 ms write.
      const racePremise = await page.evaluate(
        ms =>
          new Promise<{ scrolls: number; sinceScroll: number; pending: boolean; bodyTop: number; savedPos: number | null; key: string }>(resolve => {
            const check = () => {
              const w = window as unknown as {
                __swScrollObs?: { count: number; lastAt: number }
                _history_update_pending?: boolean
                _history?: { scrollPosition?: number }[]
                _history_index: number
                navigation: { currentEntry: { key: string } }
              }
              const obs = w.__swScrollObs!
              const elapsed = performance.now() - obs.lastAt
              if (elapsed >= ms) {
                resolve({
                  scrolls: obs.count,
                  sinceScroll: elapsed,
                  pending: !!w._history_update_pending,
                  bodyTop: document.body.scrollTop,
                  savedPos: w._history?.[w._history_index]?.scrollPosition ?? null,
                  key: w.navigation.currentEntry.key,
                })
              } else setTimeout(check, Math.ceil(ms - elapsed) + 10)
            }
            check()
          }),
        SWIPE.recentScrollMs + 50,
      )
      expect(racePremise.pending, 'premise: historyUpdatePending still true after recentScrollMs expired').toBe(true)
      expect(racePremise.sinceScroll, 'premise: recentScrollMs expired before swipe').toBeGreaterThanOrEqual(SWIPE.recentScrollMs + 50)
      expect(Math.abs(racePremise.bodyTop - bMovedTarget), 'premise: Body scrolled to new outgoing offset').toBeLessThanOrEqual(2)
      expect(Math.abs((racePremise.savedPos ?? -1) - bBodyPos), 'premise: old scroll offset still saved while write is pending').toBeLessThanOrEqual(2)

      await performSwipe(page, cdp, -1)
      // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo.
      await page.waitForTimeout(150)
      const afterRace = await page.evaluate(() => ({
        key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
        scrolls: (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1,
        pending: !!(window as unknown as { _history_update_pending?: boolean })._history_update_pending,
      }))
      expect(afterRace, 'historyUpdatePending protects outgoing scroll position from swipe').toEqual({
        key: racePremise.key,
        scrolls: racePremise.scrolls,
        pending: true,
      })

      // Release controlled time: let the 250 ms write commit Entry B's new offset
      const savedAfterFlush = await page.evaluate(() => {
        const w = window as unknown as {
          __swRace?: { held: (() => void) | null; restore: () => void }
          _history_update_pending?: boolean
          _history?: { scrollPosition?: number }[]
          _history_index: number
        }
        w.__swRace?.restore()
        w.__swRace?.held?.()
        return { pending: !!w._history_update_pending, savedPos: w._history?.[w._history_index]?.scrollPosition ?? null }
      })
      expect(savedAfterFlush.pending, 'historyUpdatePending cleared once write committed').toBe(false)
      expect(Math.abs((savedAfterFlush.savedPos ?? -1) - bMovedTarget), 'Entry B saved outgoing scroll offset').toBeLessThanOrEqual(2)
    } finally {
      await page.evaluate(() => (window as unknown as { __swRace?: { restore: () => void } }).__swRace?.restore())
    }
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const restoredAfterRace = await page.evaluate(() => document.body.scrollTop)
    expect(Math.abs(restoredAfterRace - bMovedTarget), 'Forward restores Entry B saved outgoing scroll offset').toBeLessThanOrEqual(2)
    await scrollAndRecord(page, bBodyPos, 'body')

    // 1e3. Late scroll arms write during waitScrollQuiet
    const lateY = bBodyPos - 60
    await resizeViewport(page, 390, 840)
    let done = false
    const wait = waitScrollQuiet(page).then(n => {
      done = true
      return n
    })
    const armed = await page.evaluate(y => new Promise<[boolean, number, boolean]>(r => {
      const w = window as any
      const before = !!w._history_update_pending
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.body.addEventListener('scroll', () => r([before, w.__swScrollObs.count, !!w._history_update_pending]), { once: true })
        document.body.scrollTo(0, y)
      }))
    }), lateY)
    expect([armed[0], done, armed[2]], 'late scroll armed write during wait').toEqual([false, false, true])
    expect(await wait).toBeGreaterThanOrEqual(armed[1])
    expect(await page.evaluate(y => {
      const w = window as any
      return [!!w._history_update_pending, Math.abs((w._history?.[w._history_index]?.scrollPosition ?? -1) - y) <= 2]
    }, lateY)).toEqual([false, true])
    await resizeViewport(page, 390, 844)
    await scrollAndRecord(page, bBodyPos, 'body')

    // 1e4. Two-finger and single-finger edge swipes in Body layout with an open saved item editor
    // (Chromium real touch): pair contact on textarea and direct __shellSwipeTraverse stay refused;
    // single-finger edge strokes and two reading-content contacts traverse Back and Forward by one
    // exact step without blurring, focusing, saving, or losing the draft.
    if (cdp) {
      expect(await page.evaluate(() => window._scroller_mode), '1e4: Body layout active').toBe('body')
      await page.evaluate(y => window._scroll_to(y), bodyMetrics.headerTop)
      await waitScrollQuiet(page)

      const beforeOpen = await page.evaluate(() => {
        const list = window.__items as unknown as Array<{
          id: string
          label?: string
          savedId?: string
          text?: string
          savedText?: string
          editing?: boolean
          saving?: boolean
          saveSeq?: number
        }>
        const target = list.find(it => it.label === '#sw_b')
        return target
          ? {
              id: target.id,
              savedId: target.savedId ?? null,
              savedText: target.savedText ?? '',
              text: target.text ?? '',
              editing: !!target.editing,
              saving: !!target.saving,
              saveSeq: target.saveSeq ?? 0,
            }
          : null
      })
      expect(beforeOpen, '1e4: saved #sw_b item found').toBeTruthy()
      expect(beforeOpen!.savedId, '1e4: #sw_b is a saved item').toBeTruthy()
      expect(beforeOpen!.text, '1e4: #sw_b clean before opening').toBe(beforeOpen!.savedText)
      expect(beforeOpen!.editing, '1e4: #sw_b closed before opening').toBe(false)
      expect(beforeOpen!.saving, '1e4: #sw_b not saving before opening').toBe(false)

      const editId = beforeOpen!.id
      const originalSavedText = beforeOpen!.savedText
      const originalSaveSeq = beforeOpen!.saveSeq

      const openPt = await centerOf(
        page,
        `.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${editId}"] .item p`,
      )
      await cdpTap(cdp, openPt.x, openPt.y)

      const editTa = page.locator(`#textarea-${editId}`)
      await expect(editTa, '1e4: item editor textarea visible after tap').toBeVisible({ timeout: 10_000 })
      await expect(editTa, '1e4: item editor textarea focused after tap').toBeFocused({ timeout: 10_000 })

      const draftMarker = ' [swipe_edit_draft]'
      const caretBeforeType = await page.evaluate(id => {
        const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
        return { start: ta.selectionStart, end: ta.selectionEnd }
      }, editId)
      expect(caretBeforeType.start, '1e4: collapsed caret before typing').toBe(caretBeforeType.end)

      await page.keyboard.insertText(draftMarker)
      await waitScrollQuiet(page)

      const readEditState = () =>
        page.evaluate(id => {
          const strip = (s: string) => s.replace(/\u200b/g, '')
          const nav = (
            window as unknown as {
              navigation: {
                currentEntry: { key: string; index: number }
                entries: () => Array<{ key: string; index: number }>
              }
            }
          ).navigation
          const cur = nav.currentEntry
          const entries = nav.entries()
          const prev = entries[cur.index - 1] ?? null
          const w = window as unknown as {
            _history?: Array<{ editorText?: string; scrollPosition?: number }>
            _history_index: number
          }
          const histCur = w._history?.[w._history_index] ?? null
          const histPrev = w._history?.[w._history_index - 1] ?? null
          const list = window.__items as unknown as Array<{
            id: string
            editing?: boolean
            composing?: boolean
            text?: string
            savedText?: string
            editorText?: string
            saving?: boolean
            saveTask?: unknown
            unackedWrites?: unknown[]
            saveSeq?: number
          }>
          const item = list.find(it => it.id === id) ?? null
          const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement | null
          const taRect = ta ? ta.getBoundingClientRect() : null
          const taVisible = !!ta && !!taRect && taRect.width > 0 && taRect.height > 0 && getComputedStyle(ta).visibility !== 'hidden'
          return {
            key: cur.key,
            index: cur.index,
            prevKey: prev?.key ?? null,
            prevIndex: prev?.index ?? null,
            histIndex: w._history_index,
            histCurQuery: histCur?.editorText ?? null,
            histCurScroll: histCur?.scrollPosition ?? null,
            histPrevQuery: histPrev?.editorText ?? null,
            histPrevScroll: histPrev?.scrollPosition ?? null,
            query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            bodyTop: document.body.scrollTop,
            winY: window.scrollY,
            activeId: document.activeElement?.id ?? null,
            editing: !!item?.editing,
            composing: !!item?.composing,
            taVisible,
            domDraft: ta ? strip(ta.value) : null,
            modelDraft: typeof item?.editorText === 'string' ? strip(item.editorText) : null,
            itemText: item?.text ?? null,
            savedText: item?.savedText ?? null,
            saveSeq: item ? (item.saveSeq ?? 0) : -1,
            saving: !!item?.saving || !!item?.saveTask || !!item?.unackedWrites?.length,
            selStart: ta ? ta.selectionStart : -1,
            selEnd: ta ? ta.selectionEnd : -1,
          }
        }, editId)

      const typedState = await readEditState()
      expect(typedState.activeId, '1e4: item textarea focused after typing draft').toBe(`textarea-${editId}`)
      expect(typedState.selStart, '1e4: collapsed caret after typing draft').toBe(typedState.selEnd)
      expect(typedState.domDraft, '1e4: draft present in DOM textarea').toContain(draftMarker)
      expect(typedState.modelDraft, '1e4: draft present in item.editorText').toBe(typedState.domDraft)
      expect(typedState.savedText, '1e4: savedText unchanged after typing draft').toBe(originalSavedText)
      expect(typedState.itemText, '1e4: item.text unchanged after typing draft').toBe(originalSavedText)
      expect(typedState.saveSeq, '1e4: no save triggered by typing draft').toBe(originalSaveSeq)

      const expectedDraft = typedState.domDraft!
      const expectedCaret = typedState.selStart

      // Position Entry B so the textarea bottom sits in the upper viewport (hit-testable) while reading
      // prose stands below it, at a recorded scroll offset distinct from Entry A's aBodyPos.
      const bEditTarget = await page.evaluate(
        ({ id, aPos, headerTop }) => {
          const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
          const r = ta.getBoundingClientRect()
          const bottomDoc = document.body.scrollTop + r.bottom
          const maxY = document.body.scrollHeight - document.body.clientHeight - 100
          const clamp = (y: number) => Math.max(headerTop, Math.min(maxY, Math.round(y)))
          const c1 = clamp(bottomDoc - 240)
          if (Math.abs(c1 - aPos) >= 180) return c1
          const c2 = clamp(bottomDoc - 340)
          if (Math.abs(c2 - aPos) >= 180) return c2
          return clamp(bottomDoc - 140)
        },
        { id: editId, aPos: aBodyPos, headerTop: bodyMetrics.headerTop },
      )
      expect(Math.abs(bEditTarget - aBodyPos), '1e4: Entry B edit scroll target distinct from Entry A').toBeGreaterThanOrEqual(150)
      const bEditPos = await scrollAndRecord(page, bEditTarget, 'body')

      // Recheck adjacent keys, queries, recorded offsets, focus, and caret AFTER opening and settling
      const settledEdit = await readEditState()
      expect(settledEdit.prevKey, '1e4: adjacent Back entry key exists after opening').toBeTruthy()
      expect(settledEdit.key, '1e4: current and adjacent Back keys are distinct').not.toBe(settledEdit.prevKey)
      expect(settledEdit.index, '1e4: adjacent Back entry is index - 1').toBe(settledEdit.prevIndex! + 1)
      expect(settledEdit.histPrevQuery, '1e4: adjacent Back entry query is Entry A').toBe('')
      expect(settledEdit.histCurQuery, '1e4: current entry query is Entry B').toBe('#sw_b')
      expect(Math.abs((settledEdit.histPrevScroll ?? -1) - aBodyPos), '1e4: Entry A recorded scroll offset intact').toBeLessThanOrEqual(2)
      expect(Math.abs((settledEdit.histCurScroll ?? -1) - bEditPos), '1e4: Entry B recorded scroll offset settled').toBeLessThanOrEqual(2)
      expect(Math.abs((settledEdit.histCurScroll ?? 0) - (settledEdit.histPrevScroll ?? 0)), '1e4: adjacent recorded offsets distinct').toBeGreaterThanOrEqual(150)
      expect(settledEdit.activeId, '1e4: textarea stayed focused after scroll settle').toBe(`textarea-${editId}`)
      expect([settledEdit.selStart, settledEdit.selEnd], '1e4: collapsed caret intact after scroll settle').toEqual([expectedCaret, expectedCaret])

      const bEditKey = settledEdit.key
      const bEditIndex = settledEdit.index
      const aEditKey = settledEdit.prevKey!

      // Verified textarea + prose contact pair for refusal check
      const taAndProse = await page.evaluate(
        ({ id, sel }) => {
          const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement | null
          const itemsRoot = document.querySelector('.items')
          if (!ta || !itemsRoot) return null
          const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
          const r = ta.getBoundingClientRect()
          const x = Math.round(r.left + r.width / 2)
          const minTaY = Math.max(Math.ceil(headerBottom) + 10, Math.ceil(r.top) + 12, 20)
          const maxTaY = Math.min(Math.floor(r.bottom) - 12, window.innerHeight - 160)
          let taY: number | null = null
          for (let y = maxTaY; y >= minTaY; y -= 12) {
            if (document.elementFromPoint(x, y) === ta) {
              taY = y
              break
            }
          }
          if (taY === null) return null
          let proseY: number | null = null
          for (let y = Math.max(Math.ceil(r.bottom) + 24, taY + 60); y <= window.innerHeight - 80; y += 20) {
            const hit = document.elementFromPoint(x, y)
            if (hit && itemsRoot.contains(hit) && !hit.closest(sel)) {
              proseY = y
              break
            }
          }
          return proseY !== null ? { x, taY, proseY } : null
        },
        { id: editId, sel: REAL_CONTROL_SELECTOR },
      )
      expect(taAndProse, '1e4: verified textarea contact and reading-prose contact in viewport').toBeTruthy()

      await page.evaluate(() => {
        const nav = (window as unknown as { navigation: EventTarget }).navigation
        const w = window as unknown as { __e2eEditNavCount?: number; __e2eEditNavOff?: () => void }
        w.__e2eEditNavCount = 0
        const onNav = () => {
          w.__e2eEditNavCount = (w.__e2eEditNavCount ?? 0) + 1
        }
        nav.addEventListener('navigate', onNav)
        w.__e2eEditNavOff = () => {
          nav.removeEventListener('navigate', onNav)
          delete w.__e2eEditNavOff
        }
      })

      try {
        // Refusal 1: two-finger swipe with one contact on the open textarea -> refused
        await takeHaptics(page)
        await waitScrollQuiet(page)
        await cdpTwoFingerSwipe(
          cdp,
          { x: taAndProse!.x, y1: taAndProse!.taY, y2: taAndProse!.proseY },
          [
            { dx: 30, dy: 0 },
            { dx: 60, dy: 0 },
            { dx: 90, dy: 0 },
          ],
        )
        await page.waitForTimeout(150)
        const afterTaRefusal = await readEditState()
        const taNavEvents = await page.evaluate(() => (window as unknown as { __e2eEditNavCount?: number }).__e2eEditNavCount ?? -1)
        expect(taNavEvents, '1e4: textarea contact triggers zero navigate events').toBe(0)
        expect(afterTaRefusal.key, '1e4: textarea contact stays on Entry B').toBe(bEditKey)
        expect(afterTaRefusal.index, '1e4: textarea contact index unchanged').toBe(bEditIndex)
        expect(afterTaRefusal.query, '1e4: textarea contact query unchanged').toBe('#sw_b')
        expect(Math.abs(afterTaRefusal.bodyTop - bEditPos), '1e4: textarea contact scroll unchanged').toBeLessThanOrEqual(2)
        expect(afterTaRefusal.editing, '1e4: textarea contact keeps item editing').toBe(true)
        expect(afterTaRefusal.domDraft, '1e4: textarea contact keeps DOM draft').toBe(expectedDraft)
        expect(afterTaRefusal.modelDraft, '1e4: textarea contact keeps model draft').toBe(expectedDraft)
        expect(afterTaRefusal.savedText, '1e4: textarea contact leaves savedText unchanged').toBe(originalSavedText)
        expect(afterTaRefusal.saveSeq, '1e4: textarea contact triggers no save').toBe(originalSaveSeq)
        expect(afterTaRefusal.activeId, '1e4: textarea contact keeps focus on item textarea').toBe(`textarea-${editId}`)
        expect([afterTaRefusal.selStart, afterTaRefusal.selEnd], '1e4: textarea contact keeps collapsed caret').toEqual([expectedCaret, expectedCaret])
        expect(await takeHaptics(page), '1e4: textarea contact emits no haptics').toEqual([])
        expect(await readCueCleanup(page), '1e4: textarea contact shows no cue').toEqual(HOLD_CLEAN)

        // Refusal 2: direct emulator command stays blocked while item editor is open (no start target)
        await takeHaptics(page)
        const directRes = await page.evaluate(() =>
          (window as unknown as { __shellSwipeTraverse?: (dir: number) => boolean }).__shellSwipeTraverse?.(-1),
        )
        expect(directRes, '1e4: direct __shellSwipeTraverse(-1) stays blocked while editing').toBe(false)
        const directNavEvents = await page.evaluate(() => (window as unknown as { __e2eEditNavCount?: number }).__e2eEditNavCount ?? -1)
        expect(directNavEvents, '1e4: direct __shellSwipeTraverse triggers zero navigate events').toBe(0)
        const afterDirect = await readEditState()
        expect(afterDirect.key, '1e4: direct command stays on Entry B').toBe(bEditKey)
        expect(afterDirect.index, '1e4: direct command index unchanged').toBe(bEditIndex)
        expect(afterDirect.activeId, '1e4: direct command keeps focus on item textarea').toBe(`textarea-${editId}`)
        expect([afterDirect.selStart, afterDirect.selEnd], '1e4: direct command keeps collapsed caret').toEqual([expectedCaret, expectedCaret])
        expect(await takeHaptics(page), '1e4: direct command emits no haptics').toEqual([])
      } finally {
        await page.evaluate(() => (window as unknown as { __e2eEditNavOff?: () => void }).__e2eEditNavOff?.())
      }

      const assertSettledEditStep = async (
        state: Awaited<ReturnType<typeof readEditState>>,
        expected: { key: string; index: number; query: string; bodyTop: number },
        label: string,
      ) => {
        expect(state.key, `${label}: landed on exact adjacent key`).toBe(expected.key)
        expect(state.index, `${label}: stepped to exact index`).toBe(expected.index)
        expect(state.query, `${label}: restored exact query`).toBe(expected.query)
        expect(Math.abs(state.bodyTop - expected.bodyTop), `${label}: Body scroll ${state.bodyTop} vs ${expected.bodyTop}`).toBeLessThanOrEqual(2)
        expect(state.winY, `${label}: window.scrollY stays 0`).toBe(0)
        expect(state.editing, `${label}: same item by ID still editing`).toBe(true)
        expect(state.taVisible, `${label}: item textarea still rendered and visible`).toBe(true)
        expect(state.domDraft, `${label}: draft intact in DOM`).toBe(expectedDraft)
        expect(state.modelDraft, `${label}: draft intact in item.editorText`).toBe(expectedDraft)
        expect(state.savedText, `${label}: savedText unchanged`).toBe(originalSavedText)
        expect(state.itemText, `${label}: item.text unchanged`).toBe(originalSavedText)
        expect(state.saveSeq, `${label}: no save occurred`).toBe(originalSaveSeq)
        expect(state.saving, `${label}: no pending save`).toBe(false)
        expect(state.activeId, `${label}: focus stayed on item textarea without refocusing`).toBe(`textarea-${editId}`)
        expect([state.selStart, state.selEnd], `${label}: collapsed caret intact without refocusing`).toEqual([expectedCaret, expectedCaret])
        expect(await takeHaptics(page), `${label}: reveal + commit lights`).toEqual(['light', 'light'])
      }

      // One-finger left-edge swipe on fresh prose hit -> Back one exact step to Entry A
      const edgeBackSpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, edgeBackSpot, [
        { dx: 30, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await waitSettledTraversal(page, '')
      const afterEdgeBack = await readEditState()
      await assertSettledEditStep(
        afterEdgeBack,
        { key: aEditKey, index: bEditIndex - 1, query: '', bodyTop: aBodyPos },
        '1e4 edge Back',
      )

      // One-finger right-edge swipe on fresh prose hit after Entry A layout -> Forward one exact step to Entry B
      const edgeFwdSpot = await findEdgeReadingSpot(page, 'right')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, edgeFwdSpot, [
        { dx: -30, dy: 0 },
        { dx: -60, dy: 0 },
        { dx: -95, dy: 0 },
      ])
      await waitSettledTraversal(page, '#sw_b')
      const afterEdgeFwd = await readEditState()
      await assertSettledEditStep(
        afterEdgeFwd,
        { key: bEditKey, index: bEditIndex, query: '#sw_b', bodyTop: bEditPos },
        '1e4 edge Forward',
      )

      const findEditReadingPair = async (label: string): Promise<{ x: number; y1: number; y2: number }> => {
        const spot = await page.evaluate(sel => {
          const itemsRoot = document.querySelector('.items')
          if (!itemsRoot) return null
          const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
          const minY = Math.max(Math.ceil(headerBottom) + 30, 140)
          const maxY = window.innerHeight - 100
          const ok = (el: Element | null) => !!el && itemsRoot.contains(el) && !el.closest(sel)
          for (let y = minY + 20; y + 60 <= maxY; y += 20) {
            const x = 180
            if (ok(document.elementFromPoint(x, y)) && ok(document.elementFromPoint(x, y + 60))) {
              return { x, y1: y, y2: y + 60 }
            }
          }
          return null
        }, REAL_CONTROL_SELECTOR)
        expect(spot, `${label}: two verified reading-content hits in viewport`).toBeTruthy()
        return spot!
      }

      // Two verified reading hits -> Back one exact step to Entry A
      const backEditSpot = await findEditReadingPair('1e4 Back')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, backEditSpot, [
        { dx: 30, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 90, dy: 0 },
      ])
      await waitSettledTraversal(page, '')
      const afterBack = await readEditState()
      await assertSettledEditStep(
        afterBack,
        { key: aEditKey, index: bEditIndex - 1, query: '', bodyTop: aBodyPos },
        '1e4 Back',
      )

      // Two verified reading hits on Entry A -> Forward one exact step back to Entry B
      const fwdEditSpot = await findEditReadingPair('1e4 Forward')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, fwdEditSpot, [
        { dx: -30, dy: 0 },
        { dx: -60, dy: 0 },
        { dx: -90, dy: 0 },
      ])
      await waitSettledTraversal(page, '#sw_b')
      const afterFwd = await readEditState()
      await assertSettledEditStep(
        afterFwd,
        { key: bEditKey, index: bEditIndex, query: '#sw_b', bodyTop: bEditPos },
        '1e4 Forward',
      )

      // Ordinary browser history parity in the same open-editor fixture (goBack / goForward)
      await page.goBack()
      await waitSettledTraversal(page, '')
      const histBack = await readEditState()
      expect(histBack.key, '1e4 ordinary Back: same Entry A key as swipe').toBe(afterBack.key)
      expect(Math.abs(histBack.bodyTop - afterBack.bodyTop), `1e4 ordinary Back scroll ${histBack.bodyTop} vs swipe ${afterBack.bodyTop}`).toBeLessThanOrEqual(2)
      expect(histBack.activeId, '1e4 ordinary Back: same focus as swipe').toBe(afterBack.activeId)
      expect([histBack.selStart, histBack.selEnd], '1e4 ordinary Back: same caret as swipe').toEqual([afterBack.selStart, afterBack.selEnd])
      expect(histBack.domDraft, '1e4 ordinary Back: draft intact').toBe(expectedDraft)
      expect(histBack.saveSeq, '1e4 ordinary Back: no save').toBe(originalSaveSeq)

      await page.goForward()
      await waitSettledTraversal(page, '#sw_b')
      const histFwd = await readEditState()
      expect(histFwd.key, '1e4 ordinary Forward: same Entry B key as swipe').toBe(afterFwd.key)
      expect(Math.abs(histFwd.bodyTop - afterFwd.bodyTop), `1e4 ordinary Forward scroll ${histFwd.bodyTop} vs swipe ${afterFwd.bodyTop}`).toBeLessThanOrEqual(2)
      expect(histFwd.activeId, '1e4 ordinary Forward: same focus as swipe').toBe(afterFwd.activeId)
      expect([histFwd.selStart, histFwd.selEnd], '1e4 ordinary Forward: same caret as swipe').toEqual([afterFwd.selStart, afterFwd.selEnd])
      expect(histFwd.domDraft, '1e4 ordinary Forward: draft intact').toBe(expectedDraft)
      expect(histFwd.saveSeq, '1e4 ordinary Forward: no save').toBe(originalSaveSeq)

      // Cleanup: discard draft (text stays originalSavedText; discard may save soft-touched timestamp)
      await page.keyboard.press('Escape')
      await expect(page.locator('.background.visible .modal .button.confirm'), '1e4 cleanup: discard confirm dialog visible').toBeVisible({ timeout: 5_000 })
      await page.locator('.background.visible .modal .button.confirm').click()
      await expect(editTa, '1e4 cleanup: item editor closed after discard').toBeHidden({ timeout: 10_000 })
      await waitAllSaved(page)
      const afterDiscard = await readEditState()
      expect(afterDiscard.editing, '1e4 cleanup: item no longer editing').toBe(false)
      expect(afterDiscard.savedText, '1e4 cleanup: savedText unchanged after discard').toBe(originalSavedText)
      expect(afterDiscard.itemText, '1e4 cleanup: item.text unchanged after discard').toBe(originalSavedText)
      await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
      await waitScrollQuiet(page)
      await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).blur())
      await scrollAndRecord(page, bBodyPos, 'body')
    }

    // 1f. Intervening unnamed fragment crossing (must not strand on positionUnknown)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await page.evaluate(() => { location.hash = '#sw_gap' })
    await expect.poll(() => page.evaluate(() => location.hash === '#sw_gap' && history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    await scrollAndRecord(page, bBodyPos, 'body')

    // Back 1 -> lands on intervening fragment (#sw_gap, positionUnknown = true); Back 2 -> crosses onto Entry A
    await performSwipe(page, cdp, -1)
    await expect.poll(() => page.evaluate(() => location.hash === '#sw_gap' && history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    const afterFragBack = await page.evaluate(() => ({ hash: location.hash, bodyTop: document.body.scrollTop }))
    expect(afterFragBack.hash).toBe('')
    expect(Math.abs(afterFragBack.bodyTop - aBodyPos), 'Back across fragment restores Entry A scroll').toBeLessThanOrEqual(2)

    // Forward 1 -> lands on fragment (#sw_gap); Forward 2 -> crosses onto Entry B
    await performSwipe(page, cdp, 1)
    await expect.poll(() => page.evaluate(() => location.hash === '#sw_gap' && history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const afterFragFwd = await page.evaluate(() => document.body.scrollTop)
    expect(Math.abs(afterFragFwd - bBodyPos), 'Forward across fragment restores Entry B scroll').toBeLessThanOrEqual(2)

    // 1g. Stale owner's return (foreign same-document entry triggers route's stopReturn + .stop-note)
    // Build clean adjacent [Entry A, Entry B], step back to A, overwrite A's state with a stale owner
    // (as editor3.spec.ts's olderEntryBehind does), step forward to B, then swipe Back onto stale A.
    await performSwipe(page, cdp, -1)
    await expect.poll(() => page.evaluate(() => history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    const bStalePos = await scrollAndRecord(page, bBodyPos, 'body')
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await page.evaluate(() => history.replaceState({ owner: 'stale-other-account', run: 0, index: 0, editorText: '#foreign' }, ''))
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const keyBeforeStale = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)

    await performSwipe(page, cdp, -1)
    const stopNote = page.locator('.stop-note.visible')
    await expect(stopNote, 'stale owner entry triggers route stop-note return').toBeVisible({ timeout: 10_000 })
    await expect(stopNote).toHaveText('nothing to go back to')
    const afterStale = await page.evaluate(() => ({
      key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
      query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      bodyTop: document.body.scrollTop,
    }))
    expect(afterStale.key, 'returned to held entry key').toBe(keyBeforeStale)
    expect(afterStale.query, 'held query preserved after stale owner return').toBe('#sw_b')
    expect(Math.abs(afterStale.bodyTop - bStalePos), 'held Body scroll preserved after stale owner return').toBeLessThanOrEqual(2)
    await page.keyboard.press('Shift')

    // ---- Phase 2: Page layout (via real /_scroller + tap Page) ---------------------------------
    await asUser(page, () => void window._mindbox_reset!())
    await waitAllSaved(page)
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').tap()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await revealAllItems(page)

    const pageMetrics = await page.evaluate(() => ({
      mode: window._scroller_mode,
      attr: document.documentElement.dataset.scroller ?? null,
      marked: document.documentElement.hasAttribute('data-mindpage-edges'),
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      maxScroll: (document.scrollingElement?.scrollHeight ?? 0) - window.innerHeight,
      bodyTop: document.body.scrollTop,
    }))
    expect(pageMetrics.mode).toBe('page')
    expect(pageMetrics.attr).toBe('page')
    expect(pageMetrics.marked).toBe(true)
    expect(pageMetrics.bodyTop, 'body.scrollTop stays 0 in Page mode').toBe(0)

    const aPagePos = await scrollAndRecord(page, Math.min(pageMetrics.maxScroll - 100, pageMetrics.headerTop + 450), 'page')
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    const bPageTarget = await page.evaluate(() => {
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      return Math.min((document.scrollingElement?.scrollHeight ?? 0) - window.innerHeight - 100, h + 1050)
    })
    const bPagePos = await scrollAndRecord(page, bPageTarget, 'page')

    // 2a. Page Back & Forward legs restore query and physical Page scroll
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    const pageAfterBack = await page.evaluate(() => ({
      winY: window.scrollY,
      rootTop: document.scrollingElement?.scrollTop ?? -1,
      bodyTop: document.body.scrollTop,
    }))
    expect(Math.abs(pageAfterBack.winY - aPagePos), `Page Back window.scrollY ${pageAfterBack.winY} vs ${aPagePos}`).toBeLessThanOrEqual(2)
    expect(Math.abs(pageAfterBack.rootTop - aPagePos), 'Page Back scrollingElement.scrollTop matches').toBeLessThanOrEqual(2)
    expect(pageAfterBack.bodyTop, 'Page Back keeps body.scrollTop at 0').toBe(0)

    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const pageAfterFwd = await page.evaluate(() => ({
      winY: window.scrollY,
      rootTop: document.scrollingElement?.scrollTop ?? -1,
      bodyTop: document.body.scrollTop,
    }))
    expect(Math.abs(pageAfterFwd.winY - bPagePos), `Page Forward window.scrollY ${pageAfterFwd.winY} vs ${bPagePos}`).toBeLessThanOrEqual(2)
    expect(Math.abs(pageAfterFwd.rootTop - bPagePos), 'Page Forward scrollingElement.scrollTop matches').toBeLessThanOrEqual(2)
    expect(pageAfterFwd.bodyTop, 'Page Forward keeps body.scrollTop at 0').toBe(0)

    // 2b. Scrolling wins in Page mode too (Chromium)
    if (cdp) {
      const pageKey = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
      const spot = await findReadingSpot(page)
      await runScrollAndReturnCheck(page, cdp, spot, bPagePos, 'page', pageKey, 'Page mode scrolling wins')

      // 2c. One-finger edge swipe in Page layout (Page moves with body fixed, both ways + real edge scroll)
      const pageNavInfo = () =>
        page.evaluate(() => {
          const nav = (window as unknown as { navigation: { currentEntry: { key: string; index: number }; entries: () => { key: string }[] } }).navigation
          const cur = nav.currentEntry
          const entries = nav.entries()
          return {
            key: cur.key,
            index: cur.index,
            prevKey: entries[cur.index - 1]?.key ?? null,
            winY: window.scrollY,
            rootTop: document.scrollingElement?.scrollTop ?? -1,
            bodyTop: document.body.scrollTop,
            query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            openEditors: document.querySelectorAll('.items .super-container.editing, .items .item .editor').length,
          }
        })
      const pageBefore = await pageNavInfo()
      expect(pageBefore.prevKey, 'premise: Page mode adjacent Back entry exists').toBeTruthy()

      const leftPageSpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, leftPageSpot, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
      await waitSettledTraversal(page, '')
      await page.waitForTimeout(100)
      const pageEdgeBack = await pageNavInfo()
      expect(pageEdgeBack.key, 'Page edge Back lands on exact adjacent key').toBe(pageBefore.prevKey)
      expect(pageEdgeBack.index, 'Page edge Back steps by 1').toBe(pageBefore.index - 1)
      expect(pageEdgeBack.query, 'Page edge Back restores Entry A query').toBe('')
      expect(Math.abs(pageEdgeBack.winY - aPagePos), `Page edge Back window.scrollY ${pageEdgeBack.winY} vs ${aPagePos}`).toBeLessThanOrEqual(2)
      expect(Math.abs(pageEdgeBack.rootTop - aPagePos), 'Page edge Back scrollingElement.scrollTop matches').toBeLessThanOrEqual(2)
      expect(pageEdgeBack.bodyTop, 'Page edge Back keeps body.scrollTop at 0').toBe(0)
      expect(pageEdgeBack.openEditors, 'Page edge Back opens no accidental editor').toBe(0)
      expect(await takeHaptics(page), 'Page edge Back emits reveal + commit lights with no extra tick').toEqual(['light', 'light'])

      const rightPageSpot = await findEdgeReadingSpot(page, 'right')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await cdpOneFingerSwipe(cdp, rightPageSpot, [{ dx: -30, dy: 0 }, { dx: -60, dy: 0 }, { dx: -95, dy: 0 }])
      await waitSettledTraversal(page, '#sw_b')
      await page.waitForTimeout(100)
      const pageEdgeFwd = await pageNavInfo()
      expect(pageEdgeFwd.key, 'Page edge Forward returns to exact Entry B key').toBe(pageBefore.key)
      expect(pageEdgeFwd.index, 'Page edge Forward steps by 1').toBe(pageBefore.index)
      expect(pageEdgeFwd.query, 'Page edge Forward restores Entry B query').toBe('#sw_b')
      expect(Math.abs(pageEdgeFwd.winY - bPagePos), `Page edge Forward window.scrollY ${pageEdgeFwd.winY} vs ${bPagePos}`).toBeLessThanOrEqual(2)
      expect(Math.abs(pageEdgeFwd.rootTop - bPagePos), 'Page edge Forward scrollingElement.scrollTop matches').toBeLessThanOrEqual(2)
      expect(pageEdgeFwd.bodyTop, 'Page edge Forward keeps body.scrollTop at 0').toBe(0)
      expect(pageEdgeFwd.openEditors, 'Page edge Forward opens no accidental editor').toBe(0)
      expect(await takeHaptics(page), 'Page edge Forward emits reveal + commit lights with no extra tick').toEqual(['light', 'light'])

      // Real edge vertical scroll in Page mode (window moves, body fixed at 0)
      const pageScrollEdgeSpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      const pageEdgeScrollsBefore = await waitScrollQuiet(page)
      const pageEdgeWinYBefore = (await pageNavInfo()).winY
      await cdpOneFingerSwipe(cdp, pageScrollEdgeSpot, [{ dx: 0, dy: 25 }, { dx: 0, dy: 60 }, { dx: 0, dy: 100 }, { dx: 0, dy: 140 }])
      await page.waitForTimeout(150)
      const afterPageEdgeScroll = await pageNavInfo()
      expect(afterPageEdgeScroll.winY, 'real edge vertical drag scrolls Page window').toBeLessThan(pageEdgeWinYBefore - 10)
      expect(afterPageEdgeScroll.bodyTop, 'Page edge vertical scroll keeps body.scrollTop at 0').toBe(0)
      expect(await scrollCount(page), 'Page edge vertical scroll delivered scroll events').toBeGreaterThan(pageEdgeScrollsBefore)
      expect(afterPageEdgeScroll.key, 'Page edge vertical scroll does not navigate').toBe(pageBefore.key)
      expect(afterPageEdgeScroll.openEditors, 'Page edge vertical scroll opens no editor').toBe(0)
      expect(await takeHaptics(page), 'Page edge vertical scroll emits no swipe ticks').toEqual([])
      await waitScrollQuiet(page, 350)

      // 2d. Held edge single in Page layout: green Back at 40 px -> yellow 'too slow' while held -> trusted late move leaves original cleanup deadline alone -> real touchCancel leaves it gone
      await scrollAndRecord(page, bPagePos, 'page')
      await expect.poll(() => readCueCleanup(page), { timeout: 5_000, intervals: [50, 100] }).toEqual(HOLD_CLEAN)
      expect(await page.evaluate(() => window._scroller_mode), 'held edge single sequence runs in Page layout').toBe('page')
      const holdPageBefore = await pageNavInfo()
      const holdEdgeSpot = await findEdgeReadingSpot(page, 'left')
      await takeHaptics(page)
      await waitScrollQuiet(page)
      await startCueProbe(page)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: holdEdgeSpot.x, y: holdEdgeSpot.y, id: 1 }],
      })
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: holdEdgeSpot.x + 40, y: holdEdgeSpot.y, id: 1 }],
      })
      expect(await sampleCueProbe(page), 'premise: Page edge single green Back at 40 px, progress 0.5, one light').toMatchObject(HOLD_GREEN_BACK)
      await expect
        .poll(async () => (await readCueHold(page)).firstReason !== null, { message: 'Page edge single turns yellow while held', timeout: 5_000, intervals: [25, 50] })
        .toBe(true)
      const pageHeldYellow = await readCueHold(page)
      expect(pageHeldYellow.firstReason, 'Page edge single yellow latched while held before further input').toMatchObject(HOLD_YELLOW_SLOW)
      expect({ reasonCount: pageHeldYellow.reasonCount, hideBeforeReason: pageHeldYellow.hideBeforeReason }, 'Page edge single transitions directly with one reason').toEqual({
        reasonCount: 1, hideBeforeReason: 0,
      })
      // Trusted late move after yellow starts must be received, keep progress/animation untouched, and leave original cleanup deadline alone
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: holdEdgeSpot.x + 70, y: holdEdgeSpot.y, id: 1 }],
      })
      await expect
        .poll(async () => (await readCueHold(page)).moveAfterReasonCount, { message: 'Page received trusted late move after yellow started', timeout: 2_000, intervals: [15, 25] })
        .toBe(1)
      const pageAfterMove = await readCueHold(page)
      expect(pageAfterMove.moveCount, 'Page received second trusted move').toBeGreaterThanOrEqual(2)
      expect(pageAfterMove.moveAfterReasonCount, 'Page received trusted late move after yellow started').toBe(1)
      expect(pageAfterMove.lastMoveTs! - pageAfterMove.startTs!, 'Page trusted late move stamped past maxMs').toBeGreaterThan(SWIPE.maxMs)
      expect({ reasonCount: pageAfterMove.reasonCount, hideBeforeReason: pageAfterMove.hideBeforeReason }, 'Page late move triggers no repeat').toEqual({
        reasonCount: 1, hideBeforeReason: 0,
      })
      expect(pageAfterMove.cleanedAt, 'Page late move arrives while yellow is still active').toBeNull()
      expect({ sameAnim: pageAfterMove.sameAnim, dataReason: pageAfterMove.dataReason, backP: pageAfterMove.backP }, 'Page late move keeps same animation and frozen progress').toEqual({
        sameAnim: true, dataReason: 'too slow', backP: '0.5',
      })
      await expect.poll(() => readCueCleanup(page), { message: 'Page edge single yellow cleans up on original deadline while held', timeout: 5_000, intervals: [50, 100] }).toEqual(HOLD_CLEAN)
      const pageCleanedHold = await readCueHold(page)
      expect(pageCleanedHold.cleanedAt, 'Page edge single cleaned up while held').not.toBeNull()
      const pageYellowMs = pageCleanedHold.cleanedAt! - pageHeldYellow.firstReason!.reasonAt
      expect(pageYellowMs, 'Page held full fade before cleanup').toBeGreaterThanOrEqual(700)
      expect(pageYellowMs, 'Page late move leaves original cleanup deadline alone').toBeLessThan(1400)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
      const heldPageCue = await finishCueProbe(page)
      expect(heldPageCue.lastCancel, 'Page edge single real touchCancel leaves cue gone').toMatchObject({ touches: 0, ...HOLD_GONE_END, animCount: 0 })
      expect({ reasonCount: heldPageCue.reasonCount, hideBeforeReason: heldPageCue.hideBeforeReason, moveAfterReasonCount: heldPageCue.moveAfterReasonCount }, 'Page touchCancel triggers no repeat').toEqual({
        reasonCount: 1, hideBeforeReason: 0, moveAfterReasonCount: 1,
      })
      expect(await readCueCleanup(page), 'Page edge single stays clean after touchCancel').toEqual(HOLD_CLEAN)
      const afterHoldPage = await pageNavInfo()
      expect(afterHoldPage.key, 'Page held edge single leaves entry key unchanged').toBe(holdPageBefore.key)
      expect(afterHoldPage.query, 'Page held edge single leaves query unchanged').toBe(holdPageBefore.query)
      expect(Math.abs(afterHoldPage.winY - holdPageBefore.winY), 'Page held edge single leaves window.scrollY unchanged').toBeLessThanOrEqual(2)
      expect(Math.abs(afterHoldPage.rootTop - holdPageBefore.rootTop), 'Page held edge single leaves root scroll unchanged').toBeLessThanOrEqual(2)
      expect(afterHoldPage.bodyTop, 'Page held edge single keeps body.scrollTop at 0').toBe(0)
      expect(afterHoldPage.openEditors, 'Page held edge single opens no editor').toBe(0)
      expect(await takeHaptics(page), 'Page held edge single posts one reveal light only').toEqual(['light'])
    }

    // ---- Phase 3: Unmarked browser (nothing attached, nothing happens) -------------------------
    const unmarkedCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_UA,
    })
    await unmarkedCtx.addInitScript(installScrollObserver)
    await unmarkedCtx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
    const unmarked = await unmarkedCtx.newPage()
    unmarked.on('pageerror', err => void pageErrors.push(err.message))
    const unmarkedCdp = browserName === 'chromium' ? await unmarkedCtx.newCDPSession(unmarked) : null
    try {
      await loadAnonymous(unmarked)
      const unmarkedFlags = await unmarked.evaluate(() => ({
        marked: document.documentElement.hasAttribute('data-mindpage-edges'),
        hook: typeof (window as unknown as { __shellSwipeTraverse?: unknown }).__shellSwipeTraverse,
      }))
      expect(unmarkedFlags, 'unmarked browser has neither shell mark nor swipe hook').toEqual({
        marked: false,
        hook: 'undefined',
      })
      await asUser(unmarked, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#MindPage')
      await expect(mindbox(unmarked)).toHaveValue('#MindPage')
      await unmarked.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
      const unmarkedScrollsBefore = await waitScrollQuiet(unmarked)
      const beforeUnmarked = await unmarked.evaluate(() => ({
        key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
        idx: (window as unknown as { _history_index: number })._history_index,
        query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      }))
      if (unmarkedCdp) {
        const spot = await findReadingSpot(unmarked)
        await cdpTwoFingerSwipe(unmarkedCdp, spot, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
        // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo on an unmarked browser.
        await unmarked.waitForTimeout(150)
        expect(await scrollCount(unmarked), 'unmarked swipe produced no scroll event').toBe(unmarkedScrollsBefore)
        const edgeSpot = await findEdgeReadingSpot(unmarked, 'left')
        await cdpOneFingerSwipe(unmarkedCdp, edgeSpot, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
        await unmarked.waitForTimeout(150)
        expect(await scrollCount(unmarked), 'unmarked one-finger edge swipe produced no scroll event').toBe(unmarkedScrollsBefore)
      }
      const afterUnmarked = await unmarked.evaluate(() => ({
        key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
        idx: (window as unknown as { _history_index: number })._history_index,
        query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      }))
      expect(afterUnmarked, 'unmarked browser does nothing on two-finger swipe').toEqual(beforeUnmarked)
      const unmarkedHaptics = await unmarked.evaluate(() => ({
        hasHandler: typeof (window as unknown as { webkit?: { messageHandlers?: { mindPageHapticV1?: unknown } } }).webkit?.messageHandlers?.mindPageHapticV1,
        direct: (window as unknown as { _haptic?: (k: string) => boolean })._haptic?.('light') ?? null,
      }))
      expect(unmarkedHaptics, 'unmarked browser has no haptic bridge and _haptic returns false').toEqual({
        hasHandler: 'undefined',
        direct: false,
      })
      if (unmarkedCdp) {
        const clearBtn = await centerOf(unmarked, '.header .editor .buttons > .button.clear', { scroll: false })
        await cdpTap(unmarkedCdp, clearBtn.x, clearBtn.y)
        await expect(mindbox(unmarked), 'unmarked browser Clear tap still works with no haptic bridge').toHaveValue('')
      }
    } finally {
      if (unmarkedCdp) await unmarkedCdp.detach().catch(() => {})
      await unmarkedCtx.close()
    }

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    if (cdp) await cdp.detach().catch(() => {})
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

// Shared Body & Page layout runner for two-finger swipes and haptics over the live #todoer list (Body & Page).
async function runTodoerTwoFingerRow(
  browser: import('@playwright/test').Browser,
  browserName: string,
  mode: 'body' | 'page',
) {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  if (browserName === 'chromium') await ctx.grantPermissions(['local-network-access'])
  await ctx.addInitScript(installScrollObserver)
  await ctx.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
    Object.defineProperty(window, 'webkit', {
      value: {
        messageHandlers: {
          mindPageAuthV1: { postMessage: () => Promise.resolve({ error: 'cancelled' }) },
          mindPageHapticV1: {
            postMessage: (word: unknown) => {
              ;((window as unknown as { __haptics?: unknown[] }).__haptics ??= []).push(word)
            },
          },
        },
      },
      configurable: true,
    })
  })
  await ctx.route('**/*', async route => {
    const req = route.request()
    const u = new URL(req.url())
    if (req.resourceType() === 'document' && u.pathname === '/' && u.search === '') {
      const res = await route.fetch()
      await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
      return
    }
    await route.fallback()
  })

  const page = await ctx.newPage()
  const dialogMessages: string[] = []
  page.on('dialog', d => {
    if (d.type() !== 'beforeunload') dialogMessages.push(d.message())
    void (d.type() === 'beforeunload' ? d.accept() : d.dismiss())
  })
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const cdp = browserName === 'chromium' ? await ctx.newCDPSession(page) : null

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.goto('/')
    await page.evaluate(secret => {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
    }, ADMIN_SECRET)
    settling = true
    await signInRecovering(page, ADMIN, '/')
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    // Install #todoer from local MIND_ITEMS_DIR checkout, save, and reload into the target layout
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await waitAllSaved(page)
    settling = true
    if (mode === 'page') {
      const chooser = await launchScroller(page)
      await chooser.locator('[data-scroller-choice="page"]').tap()
      await waitForApp(page)
      await expect(chooser).toHaveCount(0)
    } else {
      await page.reload()
      await waitForApp(page)
    }
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __hiddenAuthoritative?: boolean }).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    // Assert exact layout mode (Body vs Page) and marked shell
    const layoutCheck = await page.evaluate(() => ({
      mode: window._scroller_mode,
      marked: document.documentElement.hasAttribute('data-mindpage-edges'),
    }))
    expect(layoutCheck, `active layout must be ${mode}`).toEqual({ mode, marked: true })

    // Create pinned todoer widget, three todos with plain text right of their tags, a destination item, and tall prose below
    await page.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => unknown }).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)

    const filler = (tag: string) =>
      Array.from({ length: 10 }, (_, k) => `Paragraph ${k + 1} for ${tag}: ordinary reading prose below the todo widget.`).join('\n\n')
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 15))
      }
    }, [
      `#tw_dest [prose link](#tw_prose) destination note for two-finger swipe.\n\n${filler('dest')}`,
      `#tw_prose Plain prose note below todoer.\n\n${filler('prose')}`,
      '#tw_c #todo Charlie plain text for two finger swipe test',
      '#tw_b #todo Bravo plain text for two finger swipe test',
      '#tw_a #todo Alpha plain text for two finger swipe test',
    ])
    await waitAllSaved(page)

    const rowOrder = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('.todoer-widget:first-of-type .list > .list-item-container:not(.sortable-fallback)')).map(el => {
          const id = el.getAttribute('data-id') ?? ''
          return (window._item(id, true) as unknown as { label?: string } | null)?.label ?? id
        }),
      )
    await expect.poll(rowOrder, { message: 'three todos mounted in main widget', timeout: 20_000 }).toEqual(['#tw_a', '#tw_b', '#tw_c'])
    // Wait for initial order save and watch install
    await expect.poll(() => page.evaluate(() => !!(window as unknown as { _todoer_touch_watch?: unknown })._todoer_touch_watch), { timeout: 10_000 }).toBe(true)
    if (mode === 'page') {
      expect(await page.evaluate(() => (window as unknown as { _todoer_reader?: unknown })._todoer_reader ?? null), 'watch is independent of Body-only reader watch in Page mode').toBeNull()
    }

    // Verify generic _clickable exclusion on all bins and on dnd-row
    const binClickable = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.todoer-widget:first-of-type .bin')).every(el => el.hasAttribute('_clickable')),
    )
    expect(binClickable, 'all bins carry generic _clickable exclusion').toBe(true)

    // Create adjacent Back/Forward history entries: #tw_prose -> Entry A ('', todoer at top) -> #tw_dest -> Back onto Entry A
    await revealAllItems(page)
    const headerTop = await page.evaluate(() => (document.querySelector('.header') as HTMLElement).offsetTop)
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#tw_prose')
    await expect(mindbox(page)).toHaveValue('#tw_prose')
    await waitScrollQuiet(page)
    await asUser(page, () => void window._mindbox_reset!())
    await waitSettledTraversal(page, '')
    const aPos2 = await scrollAndRecord(page, headerTop, mode)
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#tw_dest')
    await expect(mindbox(page)).toHaveValue('#tw_dest')
    await waitScrollQuiet(page)
    await page.goBack()
    await waitSettledTraversal(page, '')
    await scrollAndRecord(page, aPos2, mode)
    // Now on Entry A ('' with todoer at top): Back = #tw_prose, Forward = #tw_dest!

    const readTodoerSpot = async () =>
      page.evaluate(sel => {
        const w = document.querySelector<HTMLElement>('.todoer-widget')
        if (!w) return null
        const rows = Array.from(w.querySelectorAll<HTMLElement>('.list > .list-item-container'))
        const plainPoint = (row: HTMLElement) => {
          const item = row.querySelector<HTMLElement>('.list-item')
          if (!item) return null
          const r = item.getBoundingClientRect()
          const y = Math.round(r.top + r.height / 2)
          for (let x = Math.round(r.right - 20); x >= Math.round(r.left + 8); x -= 12) {
            const hit = document.elementFromPoint(x, y)
            if (hit && item.contains(hit) && !hit.closest(sel)) return { x, y }
          }
          return null
        }
        const markPoint = (row: HTMLElement) => {
          const m = row.querySelector<HTMLElement>('.list-item mark')
          if (!m) return null
          const r = m.getBoundingClientRect()
          const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
          return document.elementFromPoint(x, y)?.closest('mark') ? { x, y } : null
        }
        const pA = rows[0] ? plainPoint(rows[0]) : null
        const pB = rows[1] ? plainPoint(rows[1]) : null
        const pC = rows[2] ? plainPoint(rows[2]) : null
        const mA = rows[0] ? markPoint(rows[0]) : null
        // Find an off-list ordinary prose spot below the widgets (inside #tw_prose's .item)
        let off: { x: number; y: number; proseId: string } | null = null
        const proseItem = window._item('#tw_prose', true) as unknown as { id?: string } | null
        const proseEl = proseItem?.id ? document.querySelector<HTMLElement>(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${proseItem.id}"] .item`) : null
        if (proseEl) {
          const pr = proseEl.getBoundingClientRect()
          for (let y = Math.max(Math.round(pr.top + 20), 120); y < Math.min(Math.round(pr.bottom - 10), window.innerHeight - 60); y += 24) {
            const x = Math.round(pr.left + 120)
            const hit = document.elementFromPoint(x, y)
            if (hit && proseEl.contains(hit) && !hit.closest(sel)) { off = { x, y, proseId: proseItem!.id! }; break }
          }
        }
        const wr = w.getBoundingClientRect()
        return { pA, pB, pC, mA, off, widgetRight: Math.round(wr.right) }
      }, REAL_CONTROL_SELECTOR)

    const dragClean = () =>
      page.evaluate(() => {
        const S = (window as unknown as { Sortable?: { active?: unknown; dragged?: unknown; ghost?: unknown } }).Sortable
        const w = document.querySelector('.todoer-widget')
        return {
          active: !!S?.active,
          dragged: !!S?.dragged,
          ghost: !!S?.ghost,
          dragging: !!w?.classList.contains('dragging'),
          chosen: document.querySelectorAll('.todoer-widget .sortable-chosen, .todoer-widget .sortable-ghost').length,
          editing: (window.__items as unknown as { editing?: boolean }[]).some(it => it.editing),
          modal: !!document.querySelector('.background.visible'),
        }
      })

    if (cdp) {
      const spot = await readTodoerSpot()
      expect(spot?.pA && spot?.pB && spot?.pC && spot?.mA && spot?.off, `premise: plain row points, mark, and off-list prose found in ${mode}`).toBeTruthy()
      const pA = spot!.pA!, pC = spot!.pC!
      let pB = spot!.pB!, off = spot!.off!
      const cleanExpected = { active: false, dragged: false, ghost: false, dragging: false, chosen: 0, editing: false, modal: false }

      // 1. Staggered two-finger swipe over plain todo rows with 48 px vertical drift (41..56 px trial band)
      //    reveals frosted triangle cue with counts, posts reveal light before lift, hides at first lift,
      //    and traverses Forward (#tw_dest) and Back ('') cleanly with separate commit light
      const swipeX = Math.min(pA.x, pC.x)
      await waitScrollQuiet(page)
      const expFwd = await readExpectedCueCounts(page)
      expect(expFwd.fwd, `${mode}: premise one forward entry from Entry A`).toBe(1)
      await takeHaptics(page)
      await startCueProbe(page)
      // Leftward (Forward -> #tw_dest) with dy = 48, staggered finger 1 -> finger 2
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: swipeX, y: pA.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: swipeX, y: pA.y, id: 1 }, { x: swipeX, y: pC.y, id: 2 }] })
      for (const [dx, dy] of [[-60, 16], [-120, 32], [-180, 48]]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: swipeX + dx, y: pA.y + dy, id: 1 }, { x: swipeX + dx, y: pC.y + dy, id: 2 }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: swipeX - 180, y: pC.y + 48, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await waitSettledTraversal(page, '#tw_dest')
      const fwdCue = await finishCueProbe(page)
      expect(fwdCue.moveCount, `${mode}: captured >= 3 Forward moves`).toBeGreaterThanOrEqual(3)
      expect(fwdCue.hiddenMoves, `${mode}: every Forward move stays visible`).toBe(0)
      expect(fwdCue.moves.map(m => m.fwdP), `${mode}: Forward reveals at full progress`).toEqual(['1'])
      const fm0 = fwdCue.moves[0]
      expect(fm0, `${mode}: Forward reveal shows counts, green forward tint, pointer transparency, and 1 light before lift`).toMatchObject({
        visible: true, dataShow: '1', ariaHidden: 'true', zIndex: '21', outsideItems: true,
        backText: String(expFwd.back), fwdText: '1',
        backActive: null, fwdActive: '1', backTone: null, fwdTone: 'ok',
        pointerEvents: ['none', 'none', 'none'], hitThrough: true, haptics: ['light'],
      })
      const [fwdR, fwdG, fwdB, fwdA] = parseRgba(fm0.fwdBg!)
      expect([fwdR, fwdG, fwdB], `${mode}: Forward active tint is green`).toEqual([65, 195, 115])
      expect(fwdA, `${mode}: Forward full-progress alpha`).toBeCloseTo(0.48, 2)
      expect(parseRgba(fm0.backBg!).slice(0, 3), `${mode}: unselected Back tint stays neutral`).toEqual([120, 128, 140])
      expect(fwdCue.lastHaptics, `${mode}: further Forward moves do not duplicate reveal light`).toEqual(['light'])
      expect(fm0.wrapRect!.top, `${mode}: cue clears sync sign`).toBeGreaterThanOrEqual(40)
      expect(Math.abs(fm0.fwdRect!.left - fm0.backRect!.right - 8), `${mode}: inner bases 8 px apart`).toBeLessThanOrEqual(1)
      expect(Math.abs(fm0.backRect!.width - 57), `${mode}: unselected back stays 57 px wide`).toBeLessThanOrEqual(1)
      expect(Math.abs(fm0.fwdRect!.width - 57 * Math.SQRT2), `${mode}: full forward grows to sqrt(2) width (2x area)`).toBeLessThanOrEqual(1.5)
      expect(Math.abs(fm0.fwdRect!.height - 62 * Math.SQRT2), `${mode}: full forward grows to sqrt(2) height (2x area)`).toBeLessThanOrEqual(1.5)
      expect(fwdCue.firstEnd, `${mode}: cue hides and resets immediately at first trusted lift`).toEqual({
        touches: 1, visible: false, dataShow: null, dataReason: null, backActive: null, fwdActive: null,
        backTone: null, fwdTone: null, backP: '', fwdP: '', haptics: ['light'],
      })
      expect(fwdCue.lastEnd, `${mode}: Forward terminal lift stays hidden with no cancel phrase`).toMatchObject({
        touches: 0, visible: false, dataShow: null, dataReason: null, animCount: 0, afterContent: 'none',
      })
      expect(await takeHaptics(page), `${mode}: two-finger swipe Forward emits reveal and commit lights`).toEqual(['light', 'light'])

      // At #tw_dest (fwd === 0): pre-reveal rejection stays quiet; boundary-0 red refusal grows progressively and emits reveal light only
      const destSpot = await findReadingSpot(page)
      const expDest = await readExpectedCueCounts(page)
      expect(expDest.fwd, `${mode}: premise zero forward entries at #tw_dest`).toBe(0)
      await startCueProbe(page)
      await cdpTwoFingerSwipe(cdp, destSpot, [{ dx: -15, dy: 0 }])
      const preRej = await finishCueProbe(page)
      expect(preRej.moveCount, `${mode}: captured pre-reveal move sample`).toBeGreaterThan(0)
      expect(preRej.moves, `${mode}: pre-reveal <20 px swipe never shows cue`).toEqual([])
      expect(preRej.lastEnd, `${mode}: pre-reveal terminal lift stays hidden with no yellow`).toMatchObject({
        touches: 0, visible: false, dataShow: null, dataReason: null, animCount: 0,
      })
      expect(preRej.cancelAnim, `${mode}: pre-reveal starts no fade animation`).toBeNull()
      expect(preRej.lastHaptics, `${mode}: pre-reveal moves emit nothing`).toEqual([])
      expect(await takeHaptics(page), `${mode}: pre-reveal rejection emits nothing`).toEqual([])

      // Light one unique paragraph in #tw_dest via real _light_line; verify lit prose admits swipes while link stays excluded
      const litLine = 'Paragraph 2 for dest: ordinary reading prose below the todo widget.'
      const readLit = () =>
        page.evaluate(line => {
          const w = window as any
          const t = document.querySelector('.column:not(.hidden) .container.target') ?? document.querySelector('.container.target')
          const root = t?.getAttribute('data-item-id') === w._item('#tw_dest', true)?.id ? t?.querySelector<HTMLElement>('.item > .content') : null
          const nav = w.navigation, idx = nav?.currentEntry?.index ?? -1
          const ps = root ? Array.from(root.querySelectorAll<HTMLElement>('p')) : []
          const bP = ps.find(p => p.hasAttribute('data-todoer-line-lit')) ?? ps.find(p => p.textContent?.includes(line)) ?? null
          const dP = ps.find(p => p !== bP && p.textContent?.includes('Paragraph 3 for dest:')) ?? null
          const hitP = (p: HTMLElement | null) => {
            if (!p || !root) return null
            const r = p.getBoundingClientRect(), y = Math.round((r.top + r.bottom) / 2), el = document.elementFromPoint(180, y)
            return el && p.contains(el) && root.contains(el) && !el.closest('mark, a[href], button, input, textarea') ? y : null
          }
          const lk = root?.querySelector<HTMLElement>('mark.link[title="#tw_prose"], a[href]') ?? null
          const lr = lk?.getBoundingClientRect() ?? null
          const lx = lr ? Math.round(lr.left + lr.width / 2) : null, ly = lr ? Math.round(lr.top + lr.height / 2) : null
          const link = lk && lx !== null && ly !== null && document.elementFromPoint(lx, ly)?.closest('mark.link, a[href]') === lk ? { x: lx, y: ly } : null
          return {
            clk: !!root?.hasAttribute('_clickable'), dim: !!root?.hasAttribute('data-todoer-line-dim'),
            live: !!root && w._todoer_windows?.light?.el === root, hasLight: !!w._todoer_windows?.light,
            y1: hitP(bP), y2: hitP(dP), link,
            key: (nav?.currentEntry?.key ?? null) as string | null,
            backKey: (idx > 0 ? nav?.entries?.()[idx - 1]?.key ?? null : null) as string | null,
            editing: (w.__items as { editing?: boolean }[]).some(it => it.editing),
            query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement | null)?.value ?? null,
          }
        }, litLine)
      const lightDest = async () => {
        await page.evaluate(line => {
          ;(window as any)._item('#todoer').eval('_light_line')((window as any)._item('#tw_dest', true), line)
        }, litLine)
        await expect.poll(async () => { const s = await readLit(); return s.clk && s.dim && s.live }, { timeout: 10_000 }).toBe(true)
        await waitScrollQuiet(page)
        const s = await readLit()
        expect([s.clk, s.dim, s.live, s.y1 !== null, s.y2 !== null, s.link !== null], `${mode}: lit prose & link hits`).toEqual([true, true, true, true, true, true])
        return { x: 180, y1: s.y1!, y2: s.y2!, link: s.link!, key: s.key!, backKey: s.backKey! }
      }

      let lit = await lightDest()
      await page.emulateMedia({ reducedMotion: 'reduce' })
      try {
        await startCueProbe(page)
        await cdpTwoFingerSwipe(cdp, lit, [{ dx: 15, dy: 0 }, { dx: 30, dy: 0 }])
        const rmCue = await finishCueProbe(page)
        expect(rmCue.firstEnd, `${mode}: rm first-lift short`).toMatchObject({ touches: 1, visible: true, dataShow: '1', dataReason: 'too short', backTone: 'cancel' })
        expect(rmCue.lastEnd, `${mode}: rm trailing lift steady`).toMatchObject({
          touches: 0, visible: true, dataShow: '1', dataReason: 'too short', backTone: 'cancel',
          animCount: 0, wrapOpacity: '1', afterContent: '"too short"', afterHitThrough: true, haptics: ['light'],
        })
        expect(rmCue.cancelAnim, `${mode}: rm no anim`).toBeNull()
        expect(parseRgba(rmCue.lastEnd!.backBg!), `${mode}: rm yellow`).toEqual([240, 200, 45, 0.42])
        expect(Math.abs(rmCue.lastEnd!.backRect!.width - 57), `${mode}: rm unscaled`).toBeLessThanOrEqual(1)
        expect(await takeHaptics(page), `${mode}: rm short emits reveal light only`).toEqual(['light'])
      } finally {
        await page.emulateMedia({ reducedMotion: 'no-preference' })
      }
      await page.waitForTimeout(200)
      expect(await readLit(), `${mode}: short swipe keeps light, key, query, no editor`).toMatchObject({
        clk: true, dim: true, live: true, key: lit.key, query: '#tw_dest', editing: false,
      })

      await cdpTap(cdp, lit.x, lit.y1)
      await expect.poll(async () => { const s = await readLit(); return [s.clk, s.dim, s.hasLight, s.editing, s.query] }, { timeout: 5_000 }).toEqual([false, false, false, false, '#tw_dest'])
      await page.waitForTimeout(200)
      expect(await readLit(), `${mode}: prose tap cleared light without editor`).toMatchObject({ editing: false, query: '#tw_dest', key: lit.key })

      lit = await lightDest()
      expect(expDest.back).toBeGreaterThan(0)
      expect(lit.link.x + 120).toBeLessThanOrEqual(380)
      await expect.poll(() => page.evaluate(() => document.querySelector('.swipe-cue')?.getAttribute('data-show') ?? null), { timeout: 3_000 }).toBeNull()
      await startCueProbe(page)
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: lit.link.x, y: lit.link.y, id: 1 }, { x: lit.x, y: lit.y1, id: 2 }] })
      for (const dx of [40, 80, 120]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: lit.link.x + dx, y: lit.link.y, id: 1 }, { x: lit.x + dx, y: lit.y1, id: 2 }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      const linkCue = await finishCueProbe(page)
      expect([linkCue.moves.length, linkCue.lastEnd?.visible ?? false, (await takeHaptics(page)).length], `${mode}: link contact blocks reveal/tick`).toEqual([0, false, 0])
      await page.waitForTimeout(200)
      const afterLink = await readLit()
      expect(afterLink, `${mode}: link swipe keeps light, key, query, no editor`).toMatchObject({
        clk: true, dim: true, live: true, key: lit.key, query: '#tw_dest', editing: false,
      })
      expect([afterLink.y1 !== null, afterLink.y2 !== null]).toEqual([true, true])
      lit = { ...lit, y1: afterLink.y1!, y2: afterLink.y2! }
      expect(lit.backKey).toBeTruthy()

      await startCueProbe(page)
      await cdpTwoFingerSwipe(cdp, lit, [{ dx: -20, dy: 0 }, { dx: -40, dy: 0 }, { dx: -60, dy: 0 }])
      const redRef = await finishCueProbe(page)
      expect(redRef.moveCount, `${mode}: captured >= 3 boundary-0 red moves`).toBeGreaterThanOrEqual(3)
      expect(redRef.hiddenMoves, `${mode}: every boundary-0 move stays visible`).toBe(0)
      expect(redRef.moves.map(m => m.fwdP), `${mode}: ordered boundary-0 progress 0, 0.5, 1`).toEqual(['0', '0.5', '1'])
      expect(redRef.lastHaptics, `${mode}: boundary-0 moves keep 1 reveal light`).toEqual(['light'])
      const [rm0, rm1, rm2] = redRef.moves
      expect(rm0, `${mode}: boundary-0 reveal shows red forward tint and 1 light`).toMatchObject({
        visible: true, dataShow: '1', backText: String(expDest.back), fwdText: '0',
        backTone: null, fwdTone: 'no', haptics: ['light'],
      })
      expect(Math.abs(rm0.fwdRect!.width - 57), `${mode}: equal initial width at 20 px`).toBeLessThanOrEqual(1)
      expect(Math.abs(rm1.fwdRect!.width - 57 * (1 + (Math.SQRT2 - 1) * 0.5)), `${mode}: mid-swipe width at 40 px`).toBeLessThanOrEqual(1.5)
      expect(Math.abs(rm2.fwdRect!.width - 57 * Math.SQRT2), `${mode}: full-swipe width at 60 px (2x area)`).toBeLessThanOrEqual(1.5)
      expect(Math.abs(rm2.backRect!.width - 57), `${mode}: unselected back stays unscaled`).toBeLessThanOrEqual(1)
      expect(Math.abs(rm2.fwdRect!.left - rm2.backRect!.right - 8), `${mode}: inner bases stay 8 px apart during growth`).toBeLessThanOrEqual(1)
      const [rc0, rc1, rc2] = [rm0, rm1, rm2].map(m => parseRgba(m.fwdBg!))
      for (const c of [rc0, rc1, rc2]) expect(c.slice(0, 3), `${mode}: boundary-0 active tint is red`).toEqual([230, 70, 70])
      expect(rc0[3], `${mode}: red alpha at p=0`).toBeCloseTo(0.28, 2)
      expect(rc1[3], `${mode}: red alpha at p=0.5`).toBeCloseTo(0.40, 2)
      expect(rc2[3], `${mode}: red alpha at p=1`).toBeCloseTo(0.52, 2)
      expect(rc0[3] < rc1[3] && rc1[3] < rc2[3], `${mode}: red tint alpha rises across 0, 0.5, 1`).toBe(true)
      expect(parseRgba(rm2.backBg!).slice(0, 3), `${mode}: unselected Back tint stays neutral`).toEqual([120, 128, 140])
      expect(redRef.firstEnd, `${mode}: first lift hides red`).toMatchObject({ touches: 1, visible: false, dataShow: null, dataReason: null, fwdTone: null })
      const rl = redRef.lastEnd!
      expect(rl, `${mode}: terminal lift shows yellow 'nothing there'`).toMatchObject({
        touches: 0, visible: true, dataShow: '1', dataReason: 'nothing there',
        backText: String(expDest.back), fwdText: '0', backActive: null, fwdActive: '1', backTone: null, fwdTone: 'cancel', fwdP: '1',
        pointerEvents: ['none', 'none', 'none'], hitThrough: true,
        afterContent: '"nothing there"', afterPointerEvents: 'none', afterHitThrough: true, haptics: ['light'],
      })
      const [ylR, ylG, ylB, ylA] = parseRgba(rl.fwdBg!)
      expect([ylR, ylG, ylB], `${mode}: yellow rgb`).toEqual([240, 200, 45])
      expect(ylA, `${mode}: yellow alpha`).toBeCloseTo(0.54, 2)
      expect(parseRgba(rl.backBg!).slice(0, 3), `${mode}: neutral Back`).toEqual([120, 128, 140])
      expect(Math.abs(rl.fwdRect!.width - 57 * Math.SQRT2), `${mode}: yellow scale`).toBeLessThanOrEqual(1.5)
      expect(Math.abs(rl.backRect!.width - 57), `${mode}: neutral unscaled`).toBeLessThanOrEqual(1)
      expect(parseRgba(rl.afterColor!).slice(0, 3), `${mode}: dark phrase`).toEqual([31, 23, 0])
      const [abR, abG, abB, abA] = parseRgba(rl.afterBg!)
      expect([abR, abG, abB], `${mode}: yellow badge`).toEqual([245, 208, 66])
      expect(abA, `${mode}: badge alpha`).toBeCloseTo(0.94, 2)
      const cx = rl.wrapRect!.left + rl.wrapRect!.width / 2
      expect(rl.wrapRect!.top >= 40 && rl.afterTop! >= rl.wrapRect!.height + 5 && rl.afterWidth! > 40 && rl.afterHeight! > 14, `${mode}: phrase below box`).toBe(true)
      expect(cx - rl.afterWidth! / 2 >= 0 && cx + rl.afterWidth! / 2 <= rl.viewport!.width && rl.wrapRect!.top + rl.afterTop! + rl.afterHeight! <= rl.viewport!.height, `${mode}: phrase in viewport`).toBe(true)
      expect(redRef.cancelAnim, `${mode}: 500+250 fade`).toMatchObject({ count: 1, delay: 500, duration: 250, fill: 'forwards' })
      expect([redRef.cancelAnim!.op490, redRef.cancelAnim!.op625, redRef.cancelAnim!.op750].map(v => Math.round(v * 100) / 100), `${mode}: fade curve`).toEqual([1, 0.5, 0])
      expect(await takeHaptics(page), `${mode}: revealed then refused swipe emits reveal light only`).toEqual(['light'])
      expect(await mindbox(page).inputValue(), `${mode}: refused forward boundary stays on #tw_dest`).toBe('#tw_dest')
      expect(await readLit(), `${mode}: refused forward boundary keeps light, key, query, no editor`).toMatchObject({
        clk: true, dim: true, live: true, key: lit.key, query: '#tw_dest', editing: false,
      })

      // Immediate green Back to Entry A ('') during/after yellow over lit prose clears all yellow residue
      await startCueProbe(page)
      await cdpTwoFingerSwipe(cdp, lit, [{ dx: 60, dy: 0 }, { dx: 120, dy: 0 }, { dx: 180, dy: 0 }])
      await waitSettledTraversal(page, '')
      expect(await page.evaluate(() => (window as any).navigation?.currentEntry?.key ?? null), `${mode}: Back key`).toBe(lit.backKey)
      const backCue = await finishCueProbe(page)
      expect(backCue.moveCount, `${mode}: captured >= 3 Back moves`).toBeGreaterThanOrEqual(3)
      expect(backCue.hiddenMoves, `${mode}: every Back move stays visible`).toBe(0)
      const bm0 = backCue.moves[0]
      expect(bm0, `${mode}: Back reveal lights left triangle green without yellow residue and 1 light before lift`).toMatchObject({
        visible: true, dataShow: '1', dataReason: null, wrapOpacity: '1', animCount: 0, afterContent: 'none',
        backText: String(expDest.back), fwdText: '0',
        backActive: '1', fwdActive: null, backTone: 'ok', fwdTone: null,
        hitThrough: true, haptics: ['light'],
      })
      expect(parseRgba(bm0.backBg!).slice(0, 3), `${mode}: Back active tint is green`).toEqual([65, 195, 115])
      expect(parseRgba(bm0.fwdBg!).slice(0, 3), `${mode}: unselected Forward tint stays neutral`).toEqual([120, 128, 140])
      expect(backCue.lastHaptics, `${mode}: Back moves keep 1 reveal light`).toEqual(['light'])
      expect(Math.abs(bm0.backRect!.width - 57 * Math.SQRT2), `${mode}: Back triangle doubles in area`).toBeLessThanOrEqual(1.5)
      expect(Math.abs(bm0.fwdRect!.width - 57), `${mode}: unselected Forward stays 57 px`).toBeLessThanOrEqual(1)
      expect(backCue.firstEnd, `${mode}: Back cue hides at first lift`).toMatchObject({ visible: false, dataShow: null, dataReason: null })
      expect(backCue.lastEnd, `${mode}: Back terminal lift stays hidden without residue`).toMatchObject({
        touches: 0, visible: false, dataShow: null, dataReason: null, animCount: 0, afterContent: 'none',
      })
      expect(await takeHaptics(page), `${mode}: two-finger swipe Back emits reveal and commit lights`).toEqual(['light', 'light'])
      const scrollAfterBack = await page.evaluate(m => (m === 'page' ? window.scrollY : document.body.scrollTop), mode)
      expect(Math.abs(scrollAfterBack - aPos2), `${mode}: scroll restored after two-finger swipe over lit prose`).toBeLessThanOrEqual(2)
      expect(await rowOrder(), `${mode}: todo order unchanged after swipe`).toEqual(['#tw_a', '#tw_b', '#tw_c'])
      expect(await dragClean(), `${mode}: no residual drag/editor after swipe`).toEqual(cleanExpected)

      // 1b. Two-finger swipe starting on a guarded todo row <mark> (row A) + certified plain text (row C)
      //     goes right (Back -> #tw_prose) in bounds with reveal and commit lights, zero choose/start/tag/row clicks, then returns
      await waitScrollQuiet(page)
      const markBack = await page.evaluate(sel => {
        const nav = (window as unknown as { navigation?: { currentEntry?: { index?: number }; entries?: () => { key?: string }[] } }).navigation
        const idx = nav?.currentEntry?.index
        const backKey = typeof idx === 'number' && idx > 0 ? (nav?.entries?.()[idx - 1]?.key ?? null) : null
        const w = document.querySelector<HTMLElement>('.todoer-widget')
        const rows = w ? Array.from(w.querySelectorAll<HTMLElement>('.list > .list-item-container[data-id]')) : []
        const m = rows[0]?.querySelector<HTMLElement>('.list-item mark')
        const itemC = rows[2]?.querySelector<HTMLElement>('.list-item')
        if (!m || !itemC) return null
        const mr = m.getBoundingClientRect()
        const x1 = Math.round(mr.left + mr.width / 2), y1 = Math.round(mr.top + mr.height / 2)
        const hit1 = document.elementFromPoint(x1, y1)
        const markHit =
          !!hit1?.closest('mark')?.closest('.todoer-widget > .list > .list-item-container[data-id] > .list-item') &&
          !hit1.closest('a[href], [_clickable], button')
        const cr = itemC.getBoundingClientRect()
        const y2 = Math.round(cr.top + cr.height / 2)
        let x2: number | null = null
        for (let x = Math.ceil(cr.left + 8); x <= Math.min(Math.floor(cr.right - 8), window.innerWidth - 130); x += 8) {
          const hit2 = document.elementFromPoint(x, y2)
          if (hit2 && itemC.contains(hit2) && !hit2.closest(sel)) { x2 = x; break }
        }
        return x2 !== null && markHit && x1 >= 10 && x1 + 120 <= window.innerWidth - 10
          ? { backKey, x1, y1, x2, y2 }
          : null
      }, REAL_CONTROL_SELECTOR)
      expect(markBack?.backKey, `${mode}: premise hit-tested todo row mark + plain row C points in bounds and adjacent Back key`).toBeTruthy()
      await takeHaptics(page)
      await page.evaluate(() => {
        const counts = { choose: 0, start: 0, tagClicks: 0, rowClicks: 0 }
        const onChoose = (e: Event) => { if (e.target instanceof Element && e.target.matches('.todoer-widget > .list')) counts.choose++ }
        const onStart = (e: Event) => { if (e.target instanceof Element && e.target.matches('.todoer-widget > .list')) counts.start++ }
        const onClick = (e: Event) => {
          if (!(e.target instanceof Element) || !e.target.closest('.todoer-widget > .list > .list-item-container[data-id] > .list-item')) return
          if (e.target.closest('mark')) counts.tagClicks++
          else counts.rowClicks++
        }
        document.addEventListener('choose', onChoose, true)
        document.addEventListener('start', onStart, true)
        document.addEventListener('click', onClick, true)
        ;(window as unknown as { __markSwipeProbe?: { counts: typeof counts; off: () => void } }).__markSwipeProbe = {
          counts,
          off: () => {
            document.removeEventListener('choose', onChoose, true)
            document.removeEventListener('start', onStart, true)
            document.removeEventListener('click', onClick, true)
          },
        }
      })
      let markSwipeCounts: { choose: number; start: number; tagClicks: number; rowClicks: number }
      let markCue: CueProbeResult = { moveCount: 0, hiddenMoves: 0, moves: [], lastHaptics: [], firstEnd: null, lastEnd: null, cancelAnim: null }
      await startCueProbe(page)
      try {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [
            { x: markBack!.x1, y: markBack!.y1, id: 1 },
            { x: markBack!.x2, y: markBack!.y2, id: 2 },
          ],
        })
        for (const dx of [60, 120]) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [
              { x: markBack!.x1 + dx, y: markBack!.y1, id: 1 },
              { x: markBack!.x2 + dx, y: markBack!.y2, id: 2 },
            ],
          })
        }
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [{ x: markBack!.x2 + 120, y: markBack!.y2, id: 2 }],
        })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await waitSettledTraversal(page, '#tw_prose')
      } finally {
        markCue = await finishCueProbe(page)
        markSwipeCounts = await page.evaluate(() => {
          const w = window as unknown as {
            __markSwipeProbe?: { counts: { choose: number; start: number; tagClicks: number; rowClicks: number }; off: () => void }
          }
          const res = w.__markSwipeProbe?.counts ?? { choose: -1, start: -1, tagClicks: -1, rowClicks: -1 }
          w.__markSwipeProbe?.off()
          delete w.__markSwipeProbe
          return res
        })
      }
      expect(
        {
          key: await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key),
          query: await mindbox(page).inputValue(),
        },
        `${mode}: two-finger swipe starting on guarded todo row mark traverses Back to #tw_prose`,
      ).toEqual({ key: markBack!.backKey, query: '#tw_prose' })
      expect(markCue.moveCount, `${mode}: captured >= 2 mark swipe moves`).toBeGreaterThanOrEqual(2)
      expect(markCue.moves[0], `${mode}: mark swipe reveals green Back cue with 1 light before lift`).toMatchObject({
        visible: true, dataShow: '1', backTone: 'ok', fwdTone: null, haptics: ['light'],
      })
      expect(markCue.lastHaptics, `${mode}: mark swipe keeps 1 reveal light across moves`).toEqual(['light'])
      expect(markCue.firstEnd, `${mode}: mark swipe hides cue at first lift`).toMatchObject({ visible: false, dataShow: null })
      expect(await takeHaptics(page), `${mode}: todo row mark swipe Back emits reveal and commit lights`).toEqual(['light', 'light'])
      expect(markSwipeCounts, `${mode}: todo row mark swipe triggers zero choose/start/tag/row clicks`).toEqual({
        choose: 0,
        start: 0,
        tagClicks: 0,
        rowClicks: 0,
      })
      expect(await rowOrder(), `${mode}: todo order unchanged after mark swipe`).toEqual(['#tw_a', '#tw_b', '#tw_c'])
      expect(await dragClean(), `${mode}: drag state clean after mark swipe`).toEqual(cleanExpected)

      // Return Forward to Entry A ('') and refresh coordinates
      await performSwipe(page, cdp, 1)
      await waitSettledTraversal(page, '')
      expect(await takeHaptics(page), `${mode}: return swipe Forward to Entry A emits reveal and commit lights`).toEqual(['light', 'light'])
      const scrollAfterMarkReturn = await page.evaluate(m => (m === 'page' ? window.scrollY : document.body.scrollTop), mode)
      expect(Math.abs(scrollAfterMarkReturn - aPos2), `${mode}: scroll restored after returning from mark swipe`).toBeLessThanOrEqual(2)
      expect(await rowOrder(), `${mode}: todo order unchanged after returning from mark swipe`).toEqual(['#tw_a', '#tw_b', '#tw_c'])
      expect(await dragClean(), `${mode}: drag state clean after returning from mark swipe`).toEqual(cleanExpected)
      const spotAfterMark = (await readTodoerSpot())!
      expect(spotAfterMark?.pB && spotAfterMark?.off, `${mode}: refreshed todoer coordinates after mark swipe`).toBeTruthy()
      pB = spotAfterMark.pB!
      off = spotAfterMark.off!

      // 2. Early sideways grab (>= 10 px horizontal on row B) cancelled by OFF-LIST 2nd finger, then next real tap ON list and OFF list both work
      await waitScrollQuiet(page)
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pB.x, y: pB.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: pB.x + 12, y: pB.y, id: 1 }] })
      // Premise: sideways grab actually fired (row B is chosen/dragged before finger 2 lands!)
      await expect.poll(() => page.evaluate(() => !!(window as unknown as { Sortable?: { dragged?: Element | null } }).Sortable?.dragged?.classList?.contains('sortable-chosen')), { timeout: 5_000 }).toBe(true)
      // Push 6 px further so fallback _onDragStart sets ignoreNextClick (before first 50 ms drag-over!)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: pB.x + 18, y: pB.y, id: 1 }] })
      // Finger 2 lands OFF the list on prose -> cancels synchronously!
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pB.x + 18, y: pB.y, id: 1 }, { x: off.x, y: off.y, id: 2 }] })
      expect(await dragClean(), `${mode}: sideways grab cancelled synchronously by off-list 2nd finger`).toEqual(cleanExpected)
      // Lift both fingers -> pair must NOT select or open editor
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: off.x, y: off.y, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(80)
      expect(await mindbox(page).inputValue(), `${mode}: cancelled sideways grab does not select todo`).toBe('')
      expect(await dragClean(), `${mode}: no editor/drag after lifting cancelled sideways grab`).toEqual(cleanExpected)
      expect(await rowOrder()).toEqual(['#tw_a', '#tw_b', '#tw_c'])
      expect(await takeHaptics(page), `${mode}: cancelled sideways grab emits pickup medium only`).toEqual(['medium'])

      // Next real tap ON the list (row B) MUST act (selects #tw_b)
      await page.touchscreen.tap(pB.x, pB.y)
      await expect(mindbox(page), `${mode}: next real tap on todo row acts after cancel`).toHaveValue('#tw_b', { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: plain todo row text tap emits one light`).toEqual(['light'])
      await page.goBack()
      await waitSettledTraversal(page, '')
      expect(await takeHaptics(page), `${mode}: programmatic history back stays quiet`).toEqual([])
      await scrollAndRecord(page, aPos2, mode)

      // Repeat early sideways cancel, then next real tap OFF the list (prose item) MUST act (opens its editor)
      const spot2 = (await readTodoerSpot())!
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spot2.pB!.x, y: spot2.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spot2.pB!.x + 12, y: spot2.pB!.y, id: 1 }] })
      await expect.poll(() => page.evaluate(() => !!(window as unknown as { Sortable?: { dragged?: Element | null } }).Sortable?.dragged?.classList?.contains('sortable-chosen')), { timeout: 5_000 }).toBe(true)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spot2.pB!.x + 18, y: spot2.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spot2.pB!.x + 18, y: spot2.pB!.y, id: 1 }, { x: spot2.off!.x, y: spot2.off!.y, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(80)
      await page.touchscreen.tap(spot2.off!.x, spot2.off!.y)
      await expect(page.locator(`#textarea-${spot2.off!.proseId}`), `${mode}: next real tap off the list opens prose editor after cancel`).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await expect(page.locator(`#textarea-${spot2.off!.proseId}`)).toBeHidden({ timeout: 10_000 })
      await scrollAndRecord(page, aPos2, mode)

      // 2b. Unrelated prose pinch does NOT arm mouse guard; scripted button.click() & keyboard Enter (detail===0) pass even while guard IS armed
      const spotPinch = (await readTodoerSpot())!
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotPinch.off!.x, y: spotPinch.off!.y, id: 1 }, { x: spotPinch.off!.x, y: spotPinch.off!.y + 40, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotPinch.off!.x, y: spotPinch.off!.y - 10, id: 1 }, { x: spotPinch.off!.x, y: spotPinch.off!.y + 50, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      expect(await page.evaluate(() => !!(window as unknown as { _todoer_touch_watch?: { suppress_mouse?: boolean } })._todoer_touch_watch?.suppress_mouse), `${mode}: unrelated prose pinch does not arm mouse guard`).toBe(false)
      await page.touchscreen.tap(spotPinch.off!.x, spotPinch.off!.y)
      await expect(page.locator(`#textarea-${spotPinch.off!.proseId}`), `${mode}: tap after unrelated prose pinch opens editor`).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await expect(page.locator(`#textarea-${spotPinch.off!.proseId}`)).toBeHidden({ timeout: 10_000 })
      await scrollAndRecord(page, aPos2, mode)

      // Arm guard with a widget-touching pair; scripted btn.click() (isTrusted===false) & keyboard Enter (detail===0) MUST pass without retiring guard
      const spotGuard = (await readTodoerSpot())!
      await page.evaluate(() => {
        const b = document.createElement('button')
        b.id = 'tw-probe-btn'
        b.textContent = 'probe'
        b.style.cssText = 'position:fixed;left:4px;bottom:4px;z-index:9999'
        ;(window as unknown as { __twProbeLog?: [boolean, number][] }).__twProbeLog = []
        b.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') ev.stopPropagation() })
        b.addEventListener('keyup', ev => { if (ev.key === 'Enter' || ev.key === ' ') ev.stopPropagation() })
        b.addEventListener('click', ev => { (window as unknown as { __twProbeLog: [boolean, number][] }).__twProbeLog.push([ev.isTrusted, ev.detail]) })
        document.body.appendChild(b)
      })
      try {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotGuard.pB!.x, y: spotGuard.pB!.y, id: 1 }, { x: spotGuard.off!.x, y: spotGuard.off!.y, id: 2 }] })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotGuard.pB!.x + 30, y: spotGuard.pB!.y, id: 1 }, { x: spotGuard.off!.x + 30, y: spotGuard.off!.y, id: 2 }] })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        const armedNow = await page.evaluate(() => !!(window as unknown as { _todoer_touch_watch?: { suppress_mouse?: boolean } })._todoer_touch_watch?.suppress_mouse)
        expect(armedNow, `${mode}: premise: widget pair armed mouse guard`).toBe(true)
        await takeHaptics(page)
        await page.evaluate(() => document.getElementById('tw-probe-btn')?.click())
        await page.focus('#tw-probe-btn')
        await page.keyboard.press('Enter')
        expect(await takeHaptics(page), `${mode}: scripted click and keyboard Enter emit zero haptics`).toEqual([])
        const probeRes = await page.evaluate(() => ({
          log: (window as unknown as { __twProbeLog?: [boolean, number][] }).__twProbeLog ?? [],
          stillArmed: !!(window as unknown as { _todoer_touch_watch?: { suppress_mouse?: boolean } })._todoer_touch_watch?.suppress_mouse,
        }))
        expect(probeRes, `${mode}: scripted click (isTrusted===false) & keyboard Enter (isTrusted===true, detail===0) pass while guard stays armed`).toEqual({
          log: [[false, 0], [true, 0]],
          stillArmed: true,
        })
      } finally {
        await page.evaluate(() => { document.getElementById('tw-probe-btn')?.remove(); delete (window as unknown as { __twProbeLog?: [boolean, number][] }).__twProbeLog })
      }

      // 3. Late off-list 2nd finger AFTER bin entry (even with no swipe traversal): restores row B to index 1, zero bin action
      const spot3 = (await readTodoerSpot())!
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spot3.pB!.x, y: spot3.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spot3.pB!.x + 14, y: spot3.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spot3.pB!.x + 22, y: spot3.pB!.y, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { message: 'drag started', timeout: 5_000 }).toBe(true)
      const dragGeom = await page.evaluate(() => {
        const l = document.querySelector<HTMLElement>('.todoer-widget .list')?.getBoundingClientRect()
        const b = document.querySelector<HTMLElement>('.todoer-widget .done.bin')?.getBoundingClientRect()
        return l && b && b.width > 0
          ? { wakeX: Math.round(l.left + 30), doneX: Math.round(b.left + b.width / 2), doneY: Math.round(b.top + b.height / 2) }
          : null
      })
      expect(dragGeom, 'premise: done bin visible during drag').toBeTruthy()
      // Move left of dragging list's right edge first so bins-asleep wakes (if pressed on the right half)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: dragGeom!.wakeX, y: spot3.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: dragGeom!.doneX, y: dragGeom!.doneY, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget .done.bin')?.children.length ?? 0), { message: 'row B entered done bin', timeout: 5_000 }).toBe(1)
      // Late 2nd finger lands OFF the list -> cancels drag even without navigation
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: dragGeom!.doneX, y: dragGeom!.doneY, id: 1 }, { x: spot3.off!.x, y: spot3.off!.y, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(100)
      expect(await dragClean(), `${mode}: late bin cancel cleans up completely`).toEqual(cleanExpected)
      expect(await rowOrder(), `${mode}: row B restored at index 1 after bin cancel`).toEqual(['#tw_a', '#tw_b', '#tw_c'])
      expect(await page.evaluate(() => (window._item('#tw_b', true) as unknown as { text?: string })?.text ?? ''), `${mode}: #tw_b stays #todo (done bin did not act)`).toContain('#todo')
      expect(await page.evaluate(() => document.querySelector('.todoer-widget .done.bin')?.children.length ?? -1)).toBe(0)
      expect(await takeHaptics(page), `${mode}: cancelled Done-bin drop emits pickup medium only`).toEqual(['medium'])

      // 4. Exclusion: orange do-not-disturb target (.dnd-row > .list-item) rejects swipe without toggling DND off
      const curKey = () => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
      const kBeforeExcl = await curKey()
      await page.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => unknown }).eval('_dnd_toggle(true)'))
      await expect.poll(() => page.locator('.todoer-widget .dnd-row').count(), { timeout: 10_000 }).toBe(1)
      const dndSpot = await page.evaluate(() => {
        const dnd = document.querySelector<HTMLElement>('.todoer-widget .dnd-row > .list-item')
        const r = dnd?.getBoundingClientRect()
        return r ? { x: Math.round(r.right - 20), y: Math.round(r.top + r.height / 2), hasClickable: !!dnd?.closest('[_clickable]') } : null
      })
      expect(dndSpot?.hasClickable, 'premise: .dnd-row carries generic _clickable').toBe(true)
      const spotWithDnd = (await readTodoerSpot())!
      await waitScrollQuiet(page)
      await takeHaptics(page)
      await cdpTwoFingerSwipe(cdp, { x: dndSpot!.x, y1: dndSpot!.y, y2: spotWithDnd.pC!.y }, [{ dx: -60, dy: 0 }, { dx: -120, dy: 0 }])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), dndStillOn: await page.locator('.todoer-widget .dnd-row').count() }, `${mode}: .dnd-row rejects swipe and stays on`).toEqual({ key: kBeforeExcl, dndStillOn: 1 })
      expect(await takeHaptics(page), `${mode}: two-finger swipe on .dnd-row emits nothing`).toEqual([])
      await cdpTap(cdp, dndSpot!.x, dndSpot!.y)
      await expect.poll(() => page.locator('.todoer-widget .dnd-row').count(), { timeout: 10_000 }).toBe(0)
      expect(await takeHaptics(page), `${mode}: ordinary tap on .dnd-row toggles DND off and emits one light`).toEqual(['light'])

      // 5. Selection latch at first touch: text selected before finger 1, cleared by Sortable sideways choose before finger 2 -> swipe still refused
      const spotSel = (await readTodoerSpot())!
      const selCreated = await page.evaluate(proseId => {
        const ps = Array.from(document.querySelectorAll(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${proseId}"] .item p`))
        const txt = ps.flatMap(p => Array.from(p.childNodes)).find(n => n.nodeType === Node.TEXT_NODE && (n.textContent?.trim().length ?? 0) >= 8)
        if (!txt) return false
        const range = document.createRange()
        range.setStart(txt, 0)
        range.setEnd(txt, Math.min(12, txt.textContent?.length ?? 0))
        const sel = window.getSelection()!
        sel.removeAllRanges()
        sel.addRange(range)
        return !sel.isCollapsed
      }, spotSel.off!.proseId)
      expect(selCreated, 'premise: non-collapsed selection standing before first touch').toBe(true)
      const kBeforeSel = await curKey()
      await waitScrollQuiet(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotSel.pA!.x, y: spotSel.pA!.y, id: 1 }] })
      // Move 11 px sideways (fits <= prePairMove 12 px, triggers Sortable sideways choose which clears selection!)
      // Send finger 2 immediately without a multi-second poll so we stay inside the 150 ms pairing window (deterministic unit tests pin causality)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotSel.pA!.x - 11, y: spotSel.pA!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotSel.pA!.x - 11, y: spotSel.pA!.y, id: 1 }, { x: spotSel.pC!.x - 11, y: spotSel.pC!.y, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotSel.pA!.x - 70, y: spotSel.pA!.y, id: 1 }, { x: spotSel.pC!.x - 70, y: spotSel.pC!.y, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotSel.pA!.x - 130, y: spotSel.pA!.y, id: 1 }, { x: spotSel.pC!.x - 130, y: spotSel.pC!.y, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(150)
      expect(await curKey(), `${mode}: selection latched at first touch rejects swipe even after Sortable clears it`).toBe(kBeforeSel)
      expect(await dragClean()).toEqual(cleanExpected)

      // 6. Regular one-finger sideways drag still works afterwards (no added delay, no broken recovery)
      const spotDrag = (await readTodoerSpot())!
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotDrag.pB!.x, y: spotDrag.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotDrag.pB!.x + 12, y: spotDrag.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotDrag.pB!.x + 18, y: spotDrag.pB!.y, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(true)
      const topRowBox = await page.evaluate(() => {
        const r = document.querySelector<HTMLElement>('.todoer-widget .list > .list-item-container:not(.sortable-fallback)')?.getBoundingClientRect()
        return r ? { x: Math.round(r.left + 40), y: Math.round(r.top + 4) } : null
      })
      expect(topRowBox, 'premise: live top row box during drag').toBeTruthy()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: topRowBox!.x, y: topRowBox!.y, id: 1 }] })
      await expect.poll(rowOrder, { timeout: 5_000 }).toEqual(['#tw_b', '#tw_a', '#tw_c'])
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(false)
      expect(await rowOrder(), `${mode}: regular one-finger sideways drag still reorders`).toEqual(['#tw_b', '#tw_a', '#tw_c'])
      expect(await takeHaptics(page), `${mode}: one-finger sideways reorder emits pickup medium and landing light only`).toEqual(['medium', 'light'])

      // 6a. Same-spot drop taken by the list emits pickup medium then exactly one light; touchCancel in-list emits medium only
      const waitRowsSettled = () =>
        expect.poll(
          () => page.evaluate(() => Array.from(document.querySelectorAll('.todoer-widget .list > .list-item-container')).every(r => !(r as unknown as { animated?: unknown }).animated)),
          { timeout: 5_000 },
        ).toBe(true)
      await waitRowsSettled()
      const spotSame = (await readTodoerSpot())!
      expect(spotSame?.pB, `${mode}: row 1 point for same-spot drop`).toBeTruthy()
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotSame.pB!.x, y: spotSame.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotSame.pB!.x - 12, y: spotSame.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotSame.pB!.x - 18, y: spotSame.pB!.y, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(true)
      // Let Sortable's 50 ms _emulateDragOver run once after _onDragStart so its private ignoreNextClick clears naturally
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotSame.pB!.x - 19, y: spotSame.pB!.y, id: 1 }] })
      await page.waitForTimeout(80)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(false)
      expect(await rowOrder(), `${mode}: same-spot drop keeps row order`).toEqual(['#tw_b', '#tw_a', '#tw_c'])
      expect(await takeHaptics(page), `${mode}: same-spot drop emits pickup medium then one light`).toEqual(['medium', 'light'])

      await waitRowsSettled()
      const spotCancel = (await readTodoerSpot())!
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotCancel.pB!.x, y: spotCancel.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotCancel.pB!.x - 12, y: spotCancel.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotCancel.pB!.x - 18, y: spotCancel.pB!.y, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(true)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotCancel.pB!.x - 19, y: spotCancel.pB!.y, id: 1 }] })
      await page.waitForTimeout(80)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(false)
      expect(await dragClean(), `${mode}: in-list touchCancel cleans up drag`).toEqual(cleanExpected)
      expect(await rowOrder(), `${mode}: in-list touchCancel keeps row order`).toEqual(['#tw_b', '#tw_a', '#tw_c'])
      expect(await takeHaptics(page), `${mode}: in-list touchCancel emits pickup medium only`).toEqual(['medium'])

      // 6b. Todo row tap -> 1 light; inner tag tap -> exactly 1 light (not 2); scroll starting on row -> 0 ticks
      const spotTap = (await readTodoerSpot())!
      expect(spotTap?.pB && spotTap?.mA, `${mode}: row 1 plain text and row 0 mark points`).toBeTruthy()
      await takeHaptics(page)
      await cdpTap(cdp, spotTap.pB!.x, spotTap.pB!.y)
      await expect(mindbox(page), `${mode}: plain todo row tap selects #tw_a`).toHaveValue('#tw_a', { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: plain todo row tap emits one light`).toEqual(['light'])
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await scrollAndRecord(page, aPos2, mode)

      const spotInner = (await readTodoerSpot())!
      expect(spotInner?.mA, `${mode}: inner tag mark inside row 0`).toBeTruthy()
      await takeHaptics(page)
      await cdpTap(cdp, spotInner.mA!.x, spotInner.mA!.y)
      await expect(mindbox(page), `${mode}: inner tag tap navigates to #tw_b`).toHaveValue(/^#tw_b\b/, { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: inner tag tap inside todo row emits exactly one light`).toEqual(['light'])
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await scrollAndRecord(page, aPos2, mode)

      const spotRowScroll = (await readTodoerSpot())!
      await takeHaptics(page)
      // Wait for scrollend on the active scroll target (window in Page mode, document.body in Body
      // mode — matching scrollEventTarget in src/routes/index.svelte): a Chromium touch fling that
      // rubber-bands at scrollTop 0 emits no DOM scroll events for ~400–700 ms while the compositor
      // fling is still active, so waitScrollQuiet alone can return before scrollend and let
      // _scroll_to(aPos2) race the remaining fling tail.
      await page.evaluate(m => {
        const w = window as unknown as { __rowScrollDone?: { scrolled: boolean; ended: boolean } }
        const target: EventTarget = m === 'page' ? window : document.body
        const state: { scrolled: boolean; ended: boolean } = { scrolled: false, ended: false }
        w.__rowScrollDone = state
        const onScroll = () => {
          state.scrolled = true
        }
        const onEnd = () => {
          state.ended = true
          target.removeEventListener('scroll', onScroll)
          target.removeEventListener('scrollend', onEnd)
        }
        target.addEventListener('scroll', onScroll, { passive: true })
        target.addEventListener('scrollend', onEnd, { passive: true })
      }, mode)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotRowScroll.pB!.x, y: spotRowScroll.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotRowScroll.pB!.x, y: spotRowScroll.pB!.y - 24, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotRowScroll.pB!.x, y: spotRowScroll.pB!.y - 52, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect
        .poll(
          () => page.evaluate(() => (window as unknown as { __rowScrollDone?: { scrolled: boolean; ended: boolean } }).__rowScrollDone),
          { message: `${mode}: scroll starting on todo row finished (scroll + scrollend)`, timeout: 5_000 },
        )
        .toEqual({ scrolled: true, ended: true })
      await waitScrollQuiet(page)
      expect(await mindbox(page).inputValue(), `${mode}: scroll starting on todo row does not select row`).toBe('')
      expect(await takeHaptics(page), `${mode}: scroll starting on todo row emits nothing`).toEqual([])
      await scrollAndRecord(page, aPos2, mode)

      // 6c. Single-finger edge swipes over live Body todoer rows (round 162):
      //     reuses this case's setup, history, touch, cue, and click/drag probes.
      if (mode === 'body') {
        const edgeCheckSpot = (await readTodoerSpot())!
        const vw = await page.evaluate(() => window.visualViewport?.width ?? window.innerWidth)
        for (const [name, pt] of [['pA', edgeCheckSpot.pA], ['pB', edgeCheckSpot.pB], ['pC', edgeCheckSpot.pC]] as const) {
          expect(pt, `body: existing drag start ${name} present`).toBeTruthy()
          expect(pt!.x, `body: existing drag start ${name} outside left 24 px edge band`).toBeGreaterThan(SWIPE.edgeBand)
          expect(pt!.x, `body: existing drag start ${name} outside right 24 px edge band`).toBeLessThan(vw - SWIPE.edgeBand)
        }

        const leftPlainMarker = 'Plain left edge row text'
        const rightPlainMarker = 'Right edge plain text spanning all the way'
        const tempEdgeIds = await page.evaluate(
          async ({ leftText, rightText }) => {
            const ids: string[] = []
            for (const text of [leftText, rightText]) {
              const created = window._create(text) as unknown as { id?: string } | null
              if (created?.id) ids.push(created.id)
              await new Promise(r => setTimeout(r, 15))
            }
            return ids
          },
          {
            leftText: `${leftPlainMarker} #todo`,
            rightText: `- #todo ${rightPlainMarker} across the viewport to reach the far right edge`,
          },
        )
        expect(tempEdgeIds.length, 'body edge: created left-plain and suffix right-plain/left-tag edge rows').toBe(2)
        await waitAllSaved(page)
        await expect.poll(async () => (await rowOrder()).length, { timeout: 15_000 }).toBe(5)

        const readNavKeys = () =>
          page.evaluate(() => {
            const nav = (window as unknown as {
              navigation?: { currentEntry?: { index?: number; key?: string }; entries?: () => { key?: string }[] }
            }).navigation
            const idx = nav?.currentEntry?.index ?? -1
            const entries = nav?.entries?.() ?? []
            return {
              key: nav?.currentEntry?.key ?? null,
              prevKey: idx > 0 ? (entries[idx - 1]?.key ?? null) : null,
              nextKey: idx >= 0 && idx + 1 < entries.length ? (entries[idx + 1]?.key ?? null) : null,
            }
          })
        const waitExactNav = async (expectedKey: string, expectedQuery: string, label: string) => {
          await expect
            .poll(
              () => page.evaluate(() => (window as unknown as { navigation?: { currentEntry?: { key?: string } } }).navigation?.currentEntry?.key ?? null),
              { message: `${label}: exact adjacent history key`, timeout: 15_000 },
            )
            .toBe(expectedKey)
          await waitSettledTraversal(page, expectedQuery)
        }
        const readListBins = (targetPage: Page) =>
          targetPage.evaluate(() => {
            const w = document.querySelector<HTMLElement>('.todoer-widget')
            const order = w
              ? Array.from(w.querySelectorAll<HTMLElement>('.list > .list-item-container:not(.sortable-fallback)')).map(
                  el => el.getAttribute('data-id') ?? '',
                )
              : []
            const bins = w ? Array.from(w.querySelectorAll<HTMLElement>(':scope > .bin')) : []
            return {
              order,
              binCount: bins.length,
              binsEmpty: bins.length > 0 && bins.every(b => b.children.length === 0),
            }
          })

        type EdgeProbe = {
          deliveredX: number | null
          deliveredInRow: boolean
          deliveredInMark: boolean
          deliveredMarkTitle: string | null
          deliveredMarkHasOnclick: boolean
          choose: number
          start: number
          draggingSeen: boolean
          tagClicks: number
          rowClicks: number
          cueShown: boolean
        }
        const startEdgeProbe = (targetPage: Page) =>
          targetPage.evaluate(() => {
            const w = window as unknown as { __bodyEdgeProbe?: { read: () => EdgeProbe; off: () => void } }
            w.__bodyEdgeProbe?.off()
            const widget = document.querySelector<HTMLElement>('.todoer-widget')
            const cue = document.querySelector<HTMLElement>('.swipe-cue')
            const state: EdgeProbe = {
              deliveredX: null,
              deliveredInRow: false,
              deliveredInMark: false,
              deliveredMarkTitle: null,
              deliveredMarkHasOnclick: false,
              choose: 0,
              start: 0,
              draggingSeen: !!widget?.classList.contains('dragging'),
              tagClicks: 0,
              rowClicks: 0,
              cueShown: cue?.getAttribute('data-show') === '1',
            }
            const onTouchStart = (e: Event) => {
              const te = e as TouchEvent
              if (!te.isTrusted || state.deliveredX !== null || te.touches.length !== 1) return
              const t = te.touches[0]
              state.deliveredX = t.clientX
              const el = t.target instanceof Element ? t.target : (t.target as Node | null)?.parentElement ?? null
              state.deliveredInRow = !!el?.closest('.todoer-widget > .list > .list-item-container[data-id] > .list-item')
              const m = el?.closest('mark') ?? null
              state.deliveredInMark = !!m
              state.deliveredMarkTitle = m?.getAttribute('title') ?? null
              state.deliveredMarkHasOnclick = typeof (m as unknown as { onclick?: unknown } | null)?.onclick === 'function'
            }
            const onChoose = (e: Event) => {
              if (e.target instanceof Element && e.target.matches('.todoer-widget > .list')) state.choose++
            }
            const onStart = (e: Event) => {
              if (e.target instanceof Element && e.target.matches('.todoer-widget > .list')) state.start++
            }
            const onClick = (e: Event) => {
              if (!(e.target instanceof Element) || !e.target.closest('.todoer-widget > .list > .list-item-container[data-id] > .list-item')) return
              if (e.target.closest('mark')) state.tagClicks++
              else state.rowClicks++
            }
            const moW = widget
              ? new MutationObserver(() => {
                  if (widget.classList.contains('dragging')) state.draggingSeen = true
                })
              : null
            if (widget && moW) moW.observe(widget, { attributes: true, attributeFilter: ['class'] })
            const moC = cue
              ? new MutationObserver(() => {
                  if (cue.getAttribute('data-show') === '1') state.cueShown = true
                })
              : null
            if (cue && moC) moC.observe(cue, { attributes: true, attributeFilter: ['data-show'] })
            window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
            document.addEventListener('choose', onChoose, true)
            document.addEventListener('start', onStart, true)
            document.addEventListener('click', onClick, true)
            w.__bodyEdgeProbe = {
              read: () => ({ ...state }),
              off: () => {
                moW?.disconnect()
                moC?.disconnect()
                window.removeEventListener('touchstart', onTouchStart, true)
                document.removeEventListener('choose', onChoose, true)
                document.removeEventListener('start', onStart, true)
                document.removeEventListener('click', onClick, true)
              },
            }
          })
        const finishEdgeProbe = (targetPage: Page) =>
          targetPage.evaluate(() => {
            const w = window as unknown as { __bodyEdgeProbe?: { read: () => EdgeProbe; off: () => void } }
            const res = w.__bodyEdgeProbe!.read()
            w.__bodyEdgeProbe?.off()
            delete w.__bodyEdgeProbe
            return res
          })

        const readEdgeRows = (targetPage: Page) =>
          targetPage.evaluate(
            ({ band, sel, leftMarker, rightMarker }) => {
              const width = window.visualViewport?.width ?? window.innerWidth
              const w = document.querySelector<HTMLElement>('.todoer-widget')
              if (!w) return null
              const items = Array.from(w.querySelectorAll<HTMLElement>('.list > .list-item-container[data-id] > .list-item'))
              const leftItem = items.find(el => (el.textContent ?? '').includes(leftMarker)) ?? null
              const rightItem = items.find(el => (el.textContent ?? '').includes(rightMarker)) ?? null
              const findPlain = (item: HTMLElement | null, side: 'left' | 'right') => {
                if (!item) return null
                const r = item.getBoundingClientRect()
                if (r.bottom <= 40 || r.top >= window.innerHeight - 20) return null
                const y = Math.round(r.top + Math.min(12, r.height / 2))
                const xs =
                  side === 'left'
                    ? [Math.max(Math.ceil(r.left + 3), 8), Math.min(Math.floor(r.left + 8), band), 16, 20, band]
                    : [Math.min(Math.floor(r.right - 3), width - 4), Math.max(Math.ceil(r.right - 8), width - band), width - 16, width - 20, Math.ceil(width - band)]
                for (const x of xs) {
                  if (side === 'left' ? (x < 0 || x > band) : (x < width - band || x > width)) continue
                  const hit = document.elementFromPoint(x, y)
                  if (hit && item.contains(hit) && !hit.closest(sel)) return { x, y }
                }
                return null
              }
              const findActionTag = (item: HTMLElement | null) => {
                const mark = item?.querySelector<HTMLElement>('mark[title="#todo"]') ?? null
                if (!mark) return null
                const r = mark.getBoundingClientRect()
                const y = Math.round(r.top + r.height / 2)
                const x = Math.min(Math.max(Math.ceil(r.left + 4), 8), Math.min(Math.floor(r.right - 2), band))
                const hit = document.elementFromPoint(x, y)
                if (!hit || !mark.contains(hit) || x > band) return null
                return { x, y, hasOnclick: typeof (mark as unknown as { onclick?: unknown }).onclick === 'function' }
              }
              const leftPlain = findPlain(leftItem, 'left')
              let otherRowY: number | null = null
              if (leftPlain) {
                let bestDist = 0
                for (const el of items) {
                  if (el === leftItem) continue
                  const r = el.getBoundingClientRect()
                  const y = Math.round(r.top + r.height / 2)
                  const dist = Math.abs(y - leftPlain.y)
                  if (dist > bestDist && y > 40 && y < window.innerHeight - 20) {
                    bestDist = dist
                    otherRowY = y
                  }
                }
              }
              const list = w.querySelector<HTMLElement>(':scope > .list') as (HTMLElement & { _todoer_yield_edge?: unknown }) | null
              return {
                width,
                hasHook: typeof list?._todoer_yield_edge === 'function',
                leftPlain,
                rightPlain: findPlain(rightItem, 'right'),
                leftTag: findActionTag(rightItem),
                otherRowY,
              }
            },
            { band: SWIPE.edgeBand, sel: REAL_CONTROL_SELECTOR, leftMarker: leftPlainMarker, rightMarker: rightPlainMarker },
          )

        try {
          // Establish clean adjacent Back (#tw_prose) and Forward (#tw_dest) around Entry A ('') at aPos2
          await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#tw_prose')
          await waitSettledTraversal(page, '#tw_prose')
          await asUser(page, () => void window._mindbox_reset!())
          await waitSettledTraversal(page, '')
          await scrollAndRecord(page, aPos2, 'body')
          await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#tw_dest')
          await waitSettledTraversal(page, '#tw_dest')
          await page.goBack()
          await waitSettledTraversal(page, '')
          await scrollAndRecord(page, aPos2, 'body')

          const baseNav = await readNavKeys()
          expect(baseNav.key && baseNav.prevKey && baseNav.nextKey, 'body edge: adjacent Back and Forward keys present').toBeTruthy()
          const baseListBins = await readListBins(page)
          expect(baseListBins.binsEmpty, 'body edge: bins start empty').toBe(true)

          // 6c-1. Both directions on plain row: left edge -> Back (#tw_prose), right edge -> Forward (#tw_dest)
          for (const dir of [
            { side: 'left' as const, dx: [30, 60, 95], targetKey: baseNav.prevKey!, targetQuery: '#tw_prose', returnDir: 1 as const },
            { side: 'right' as const, dx: [-30, -60, -95], targetKey: baseNav.nextKey!, targetQuery: '#tw_dest', returnDir: -1 as const },
          ]) {
            const rows = (await readEdgeRows(page))!
            const pt = dir.side === 'left' ? rows.leftPlain : rows.rightPlain
            expect(pt, `body edge: ${dir.side} plain row edge point found`).toBeTruthy()
            await waitScrollQuiet(page)
            await startEdgeProbe(page)
            await cdpOneFingerSwipe(cdp, pt!, dir.dx.map(dx => ({ dx, dy: 0 })))
            await waitExactNav(dir.targetKey, dir.targetQuery, `body edge ${dir.side} plain row (hasHook=${rows.hasHook})`)
            const probe = await finishEdgeProbe(page)
            expect(probe.deliveredInRow, `body edge ${dir.side}: delivered target inside row`).toBe(true)
            expect(probe.deliveredInMark, `body edge ${dir.side}: plain row target not inside mark`).toBe(false)
            if (dir.side === 'left') expect(probe.deliveredX!, 'body edge left: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
            else expect(probe.deliveredX!, 'body edge right: delivered x >= vw - 24').toBeGreaterThanOrEqual(rows.width - SWIPE.edgeBand)
            expect(
              { choose: probe.choose, start: probe.start, draggingSeen: probe.draggingSeen, tagClicks: probe.tagClicks, rowClicks: probe.rowClicks, cueShown: probe.cueShown },
              `body edge ${dir.side} plain row: zero choose/drag/clicks and cue shown`,
            ).toEqual({ choose: 0, start: 0, draggingSeen: false, tagClicks: 0, rowClicks: 0, cueShown: true })
            expect(await dragClean(), `body edge ${dir.side} plain row: clean state`).toEqual(cleanExpected)

            await performSwipe(page, cdp, dir.returnDir)
            await waitExactNav(baseNav.key!, '', `body edge return from ${dir.side}`)
            await scrollAndRecord(page, aPos2, 'body')
            expect(await readListBins(page), `body edge ${dir.side}: list order and bins unchanged`).toEqual(baseListBins)
          }

          // 6c-2. Real tag with its own onclick inside left edge band -> Back (#tw_prose), not tag navigation
          const tagRows = (await readEdgeRows(page))!
          expect(tagRows.leftTag?.hasOnclick, 'body edge: real action tag mark found inside left edge band with own onclick').toBe(true)
          await waitScrollQuiet(page)
          await startEdgeProbe(page)
          await cdpOneFingerSwipe(cdp, tagRows.leftTag!, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
          await waitExactNav(baseNav.prevKey!, '#tw_prose', 'body edge left action tag')
          const tagProbe = await finishEdgeProbe(page)
          expect(tagProbe.deliveredX!, 'body edge action tag: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
          expect(tagProbe, 'body edge action tag: delivered on real onclick mark with zero choose/drag/clicks').toMatchObject({
            deliveredInRow: true,
            deliveredInMark: true,
            deliveredMarkTitle: '#todo',
            deliveredMarkHasOnclick: true,
            choose: 0,
            start: 0,
            draggingSeen: false,
            tagClicks: 0,
            rowClicks: 0,
            cueShown: true,
          })
          expect(await dragClean(), 'body edge action tag: clean state').toEqual(cleanExpected)
          await performSwipe(page, cdp, 1)
          await waitExactNav(baseNav.key!, '', 'body edge return from action tag')
          await scrollAndRecord(page, aPos2, 'body')
          expect(await readListBins(page), 'body edge action tag: list order and bins unchanged').toEqual(baseListBins)

          // 6c-3. Short cancelled edge stroke (> 20 px, < 60 px) suppresses tag click with no nav/grab, then fresh tap on the tag works
          const cancelRows = (await readEdgeRows(page))!
          await waitScrollQuiet(page)
          await startEdgeProbe(page)
          await startCueProbe(page)
          await cdpOneFingerSwipe(cdp, cancelRows.leftTag!, [{ dx: 15, dy: 0 }, { dx: 32, dy: 0 }])
          const cancelCue = await finishCueProbe(page)
          const cancelProbe = await finishEdgeProbe(page)
          expect(cancelCue.lastEnd?.dataReason, 'body edge short cancel: yellow too short cancel').toBe('too short')
          expect(cancelProbe.deliveredX!, 'body edge short cancel: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
          expect(cancelProbe, 'body edge short cancel: zero choose/drag/clicks').toMatchObject({
            deliveredInMark: true,
            deliveredMarkTitle: '#todo',
            choose: 0,
            start: 0,
            draggingSeen: false,
            tagClicks: 0,
            rowClicks: 0,
          })
          expect(await readNavKeys(), 'body edge short cancel: stayed on Entry A').toMatchObject({ key: baseNav.key })
          expect(await mindbox(page).inputValue(), 'body edge short cancel: query unchanged').toBe('')
          expect(await readListBins(page), 'body edge short cancel: list and bins unchanged').toEqual(baseListBins)
          // Fresh tap on the real action tag immediately runs its onclick (MindBox -> #todo)
          await cdpTap(cdp, cancelRows.leftTag!.x, cancelRows.leftTag!.y)
          await waitSettledTraversal(page, '#todo')
          await page.goBack()
          await waitExactNav(baseNav.key!, '', 'body edge return after fresh tag tap')
          await scrollAndRecord(page, aPos2, 'body')
          const navAfterTagTap = await readNavKeys()
          expect(navAfterTagTap.prevKey, 'body edge: Back key still intact after fresh tag tap').toBe(baseNav.prevKey)

          // 6c-4. Early second contact after a 10 px lead inside left edge band promotes cleanly to a pair (Back to #tw_prose)
          const pairRows = (await readEdgeRows(page))!
          expect(pairRows.leftPlain && pairRows.otherRowY, 'body edge early pair: row points ready').toBeTruthy()
          await waitScrollQuiet(page)
          await startEdgeProbe(page)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: pairRows.leftPlain!.x, y: pairRows.leftPlain!.y, id: 1 }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: pairRows.leftPlain!.x + 10, y: pairRows.leftPlain!.y, id: 1 }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [
              { x: pairRows.leftPlain!.x + 10, y: pairRows.leftPlain!.y, id: 1 },
              { x: pairRows.leftPlain!.x + 10, y: pairRows.otherRowY!, id: 2 },
            ],
          })
          for (const dx of [60, 120]) {
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [
                { x: pairRows.leftPlain!.x + 10 + dx, y: pairRows.leftPlain!.y, id: 1 },
                { x: pairRows.leftPlain!.x + 10 + dx, y: pairRows.otherRowY!, id: 2 },
              ],
            })
          }
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: [{ x: pairRows.leftPlain!.x + 130, y: pairRows.otherRowY!, id: 2 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await waitExactNav(baseNav.prevKey!, '#tw_prose', 'body edge early second contact pair')
          const pairProbe = await finishEdgeProbe(page)
          expect(pairProbe.deliveredX!, 'body edge early pair: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
          expect(pairProbe, 'body edge early pair: zero choose/drag/clicks').toMatchObject({
            deliveredInRow: true,
            choose: 0,
            start: 0,
            draggingSeen: false,
            tagClicks: 0,
            rowClicks: 0,
          })
          expect(await dragClean(), 'body edge early pair: clean state').toEqual(cleanExpected)
          await performSwipe(page, cdp, 1)
          await waitExactNav(baseNav.key!, '', 'body edge return from early pair')
          await scrollAndRecord(page, aPos2, 'body')
          expect(await readListBins(page), 'body edge early pair: list and bins unchanged').toEqual(baseListBins)

          // 6c-5. Open #tw_prose editor with unsaved draft: quick edge stroke on cooperating row navigates Back
          // with zero grab/clicks and draft intact, then off-band plain row drag grabs normally while still editing
          const editSpot = (await readTodoerSpot())!
          expect(editSpot.off, 'body edge open-editor: off-list prose spot found').toBeTruthy()
          const editProseId = editSpot.off!.proseId
          const readProseEditState = () =>
            page.evaluate(id => {
              const strip = (s: string) => s.replace(/\u200b/g, '')
              const list = window.__items as unknown as Array<{
                id: string
                editing?: boolean
                text?: string
                savedText?: string
                editorText?: string
                saving?: boolean
                saveTask?: unknown
                unackedWrites?: unknown[]
                saveSeq?: number
              }>
              const item = list.find(it => it.id === id) ?? null
              const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement | null
              return {
                found: !!item,
                editing: !!item?.editing,
                domDraft: ta ? strip(ta.value) : null,
                modelDraft: typeof item?.editorText === 'string' ? strip(item.editorText) : null,
                itemText: item?.text ?? null,
                savedText: item?.savedText ?? null,
                saveSeq: item ? (item.saveSeq ?? 0) : -1,
                saving: !!item?.saving || !!item?.saveTask || !!item?.unackedWrites?.length,
                activeId: document.activeElement?.id ?? null,
                selStart: ta ? ta.selectionStart : -1,
                selEnd: ta ? ta.selectionEnd : -1,
                bodyTop: document.body.scrollTop,
              }
            }, editProseId)

          const proseBeforeOpen = await readProseEditState()
          expect(proseBeforeOpen.found, 'body edge open-editor: #tw_prose item found by ID').toBe(true)
          expect(proseBeforeOpen.editing, 'body edge open-editor: #tw_prose closed before opening').toBe(false)
          expect(proseBeforeOpen.saving, 'body edge open-editor: #tw_prose not saving before opening').toBe(false)
          const proseOriginalSavedText = proseBeforeOpen.savedText!
          const proseOriginalSaveSeq = proseBeforeOpen.saveSeq

          await cdpTap(cdp, editSpot.off!.x, editSpot.off!.y)
          const proseEd = page.locator(`#textarea-${editProseId}`)
          await expect(proseEd, 'body edge open-editor: prose editor visible').toBeVisible({ timeout: 10_000 })
          await expect(proseEd, 'body edge open-editor: prose editor focused').toBeFocused({ timeout: 10_000 })
          await proseEd.fill((await proseEd.inputValue()) + ' unsaved_draft')
          await scrollAndRecord(page, aPos2, 'body')
          await waitScrollQuiet(page)

          // Recheck departure key, adjacent Back key/query, row hit, and unsaved draft after opening and settling
          const editNav = await page.evaluate(() => {
            const nav = (window as unknown as {
              navigation?: { currentEntry?: { index?: number; key?: string }; entries?: () => { key?: string }[] }
            }).navigation
            const idx = nav?.currentEntry?.index ?? -1
            const entries = nav?.entries?.() ?? []
            const w = window as unknown as { _history?: { editorText?: string }[]; _history_index: number }
            return {
              key: nav?.currentEntry?.key ?? null,
              index: idx,
              prevKey: idx > 0 ? (entries[idx - 1]?.key ?? null) : null,
              prevQuery: w._history?.[w._history_index - 1]?.editorText ?? null,
              curQuery: w._history?.[w._history_index]?.editorText ?? null,
            }
          })
          expect(editNav.key, 'body edge open-editor: departure key present after opening').toBeTruthy()
          expect(editNav.prevKey, 'body edge open-editor: adjacent Back key present after opening').toBeTruthy()
          expect(editNav.prevKey, 'body edge open-editor: departure and Back keys distinct').not.toBe(editNav.key)
          expect(editNav.curQuery, 'body edge open-editor: departure query is empty').toBe('')
          expect(editNav.prevQuery, 'body edge open-editor: adjacent Back query is #tw_prose').toBe('#tw_prose')

          const settledProse = await readProseEditState()
          expect(settledProse.editing, 'body edge open-editor: #tw_prose editing after settle').toBe(true)
          expect(settledProse.domDraft, 'body edge open-editor: draft present in DOM').toContain('unsaved_draft')
          expect(settledProse.modelDraft, 'body edge open-editor: draft present in model').toBe(settledProse.domDraft)
          expect(settledProse.itemText, 'body edge open-editor: item.text unchanged after typing').toBe(proseOriginalSavedText)
          expect(settledProse.savedText, 'body edge open-editor: savedText unchanged after typing').toBe(proseOriginalSavedText)
          expect(settledProse.saveSeq, 'body edge open-editor: no save triggered by typing').toBe(proseOriginalSaveSeq)
          expect(settledProse.saving, 'body edge open-editor: no pending save after typing').toBe(false)
          expect(settledProse.activeId, 'body edge open-editor: prose textarea focused after settle').toBe(`textarea-${editProseId}`)
          expect(settledProse.selStart, 'body edge open-editor: collapsed caret after settle').toBe(settledProse.selEnd)
          const expectedProseDraft = settledProse.domDraft!
          const expectedProseCaret = settledProse.selStart

          const editEdgeRows = (await readEdgeRows(page))!
          expect(editEdgeRows.hasHook, 'body edge open-editor: list exposes _todoer_yield_edge').toBe(true)
          expect(editEdgeRows.leftPlain, 'body edge open-editor: left plain edge point visible after opening').toBeTruthy()
          const editBaseListBins = await readListBins(page)
          expect(editBaseListBins, 'body edge open-editor: list order and bins intact after opening').toEqual(baseListBins)

          // Quick left-edge stroke (6c-1) while editing -> Back to adjacent key, zero choose/start/drag/clicks, cue shown
          await waitScrollQuiet(page)
          await startEdgeProbe(page)
          await cdpOneFingerSwipe(cdp, editEdgeRows.leftPlain!, [
            { dx: 30, dy: 0 },
            { dx: 60, dy: 0 },
            { dx: 95, dy: 0 },
          ])
          await waitExactNav(editNav.prevKey!, editNav.prevQuery!, `body edge open-editor left plain row (hasHook=${editEdgeRows.hasHook})`)
          const edgeEditProbe = await finishEdgeProbe(page)
          expect(edgeEditProbe.deliveredX!, 'body edge open-editor: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
          expect(edgeEditProbe.deliveredInRow, 'body edge open-editor: delivered inside row').toBe(true)
          expect(edgeEditProbe.deliveredInMark, 'body edge open-editor: plain row target not inside mark').toBe(false)
          expect(
            {
              choose: edgeEditProbe.choose,
              start: edgeEditProbe.start,
              draggingSeen: edgeEditProbe.draggingSeen,
              tagClicks: edgeEditProbe.tagClicks,
              rowClicks: edgeEditProbe.rowClicks,
              cueShown: edgeEditProbe.cueShown,
            },
            'body edge open-editor: zero choose/start/drag/clicks and cue shown',
          ).toEqual({ choose: 0, start: 0, draggingSeen: false, tagClicks: 0, rowClicks: 0, cueShown: true })
          expect(await dragClean(), 'body edge open-editor: drag clean with editing=true after Back').toEqual({
            ...cleanExpected,
            editing: true,
          })

          const afterEdgeBackProse = await readProseEditState()
          expect(afterEdgeBackProse.editing, 'body edge open-editor Back: same item by ID still editing').toBe(true)
          expect(afterEdgeBackProse.domDraft, 'body edge open-editor Back: DOM draft intact').toBe(expectedProseDraft)
          expect(afterEdgeBackProse.modelDraft, 'body edge open-editor Back: model draft intact').toBe(expectedProseDraft)
          expect(afterEdgeBackProse.itemText, 'body edge open-editor Back: item.text unchanged').toBe(proseOriginalSavedText)
          expect(afterEdgeBackProse.savedText, 'body edge open-editor Back: savedText unchanged').toBe(proseOriginalSavedText)
          expect(afterEdgeBackProse.saveSeq, 'body edge open-editor Back: zero saves').toBe(proseOriginalSaveSeq)
          expect(afterEdgeBackProse.saving, 'body edge open-editor Back: no pending save').toBe(false)
          expect(afterEdgeBackProse.activeId, 'body edge open-editor Back: focus stayed on prose textarea').toBe(`textarea-${editProseId}`)
          expect([afterEdgeBackProse.selStart, afterEdgeBackProse.selEnd], 'body edge open-editor Back: collapsed caret intact').toEqual([
            expectedProseCaret,
            expectedProseCaret,
          ])

          // Return to departure key and verify order, bins, and intact editing state
          await page.goForward()
          await waitExactNav(editNav.key!, '', 'body edge open-editor return to departure key')
          await scrollAndRecord(page, aPos2, 'body')
          expect(await readListBins(page), 'body edge open-editor: list order and bins unchanged after return').toEqual(editBaseListBins)
          expect(await dragClean(), 'body edge open-editor: drag clean with editing=true after return').toEqual({
            ...cleanExpected,
            editing: true,
          })

          // While still editing, reuse old drag sequence on verified off-band plain row content (24 < x < width - 24)
          const offBandPt = await page.evaluate(
            ({ band, sel, marker }) => {
              const width = window.visualViewport?.width ?? window.innerWidth
              const w = document.querySelector<HTMLElement>('.todoer-widget')
              if (!w) return null
              const rows = Array.from(w.querySelectorAll<HTMLElement>('.list > .list-item-container[data-id] > .list-item'))
              const ordered = [
                ...rows.filter(el => (el.textContent ?? '').includes(marker)),
                ...rows.filter(el => !(el.textContent ?? '').includes(marker)),
              ]
              const minX = Math.max(band + 16, 40)
              const maxX = Math.min(Math.floor(width / 2) - 40, Math.floor(width - band - 100))
              for (const item of ordered) {
                const r = item.getBoundingClientRect()
                if (r.bottom <= 40 || r.top >= window.innerHeight - 20) continue
                const y = Math.round(r.top + Math.min(12, r.height / 2))
                for (let x = Math.max(minX, Math.ceil(r.left + 8)); x <= Math.min(maxX, Math.floor(r.right - 8)); x += 12) {
                  if (x <= band || x >= width - band) continue
                  const hit = document.elementFromPoint(x, y)
                  if (hit && item.contains(hit) && !hit.closest(sel)) return { x, y, width }
                }
              }
              return null
            },
            { band: SWIPE.edgeBand, sel: REAL_CONTROL_SELECTOR, marker: leftPlainMarker },
          )
          expect(offBandPt, 'body edge open-editor off-band drag: verified plain row point found').toBeTruthy()
          expect(offBandPt!.x, 'body edge open-editor off-band drag: planned x > 24').toBeGreaterThan(SWIPE.edgeBand)
          expect(offBandPt!.x, 'body edge open-editor off-band drag: planned x < width - 24').toBeLessThan(offBandPt!.width - SWIPE.edgeBand)

          await waitScrollQuiet(page)
          await startEdgeProbe(page)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: offBandPt!.x, y: offBandPt!.y, id: 1 }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: offBandPt!.x + 14, y: offBandPt!.y, id: 1 }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: offBandPt!.x + 24, y: offBandPt!.y, id: 1 }],
          })
          await expect
            .poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), {
              message: 'body edge open-editor off-band drag: row starts drag',
              timeout: 5_000,
            })
            .toBe(true)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: offBandPt!.x + 85, y: offBandPt!.y, id: 1 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await expect
            .poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), {
              timeout: 5_000,
            })
            .toBe(false)
          const offBandProbe = await finishEdgeProbe(page)
          expect(offBandProbe.deliveredX!, 'body edge open-editor off-band drag: delivered x > 24').toBeGreaterThan(SWIPE.edgeBand)
          expect(offBandProbe.deliveredX!, 'body edge open-editor off-band drag: delivered x < width - 24').toBeLessThan(
            offBandPt!.width - SWIPE.edgeBand,
          )
          expect(offBandProbe.deliveredInRow, 'body edge open-editor off-band drag: delivered inside row').toBe(true)
          expect(offBandProbe.deliveredInMark, 'body edge open-editor off-band drag: plain row target not inside mark').toBe(false)
          expect(offBandProbe.choose, 'body edge open-editor off-band drag: row chosen').toBeGreaterThanOrEqual(1)
          expect(offBandProbe.start, 'body edge open-editor off-band drag: drag started').toBeGreaterThanOrEqual(1)
          expect(offBandProbe.draggingSeen, 'body edge open-editor off-band drag: widget entered dragging').toBe(true)
          expect(offBandProbe.cueShown, 'body edge open-editor off-band drag: no swipe cue shown').toBe(false)
          expect(await readNavKeys(), 'body edge open-editor off-band drag: stayed on departure key').toMatchObject({ key: editNav.key })
          expect(await mindbox(page).inputValue(), 'body edge open-editor off-band drag: query unchanged').toBe('')
          expect(await readListBins(page), 'body edge open-editor off-band drag: list and bins unchanged').toEqual(editBaseListBins)
          expect(await dragClean(), 'body edge open-editor off-band drag: drag clean with editing=true before Discard').toEqual({
            ...cleanExpected,
            editing: true,
          })

          // Check saves and intact draft BEFORE Discard cleanup (Discard can save a timestamp)
          const beforeDiscardProse = await readProseEditState()
          expect(beforeDiscardProse.editing, 'body edge open-editor before Discard: same item by ID still editing').toBe(true)
          expect(beforeDiscardProse.domDraft, 'body edge open-editor before Discard: DOM draft unchanged').toBe(expectedProseDraft)
          expect(beforeDiscardProse.modelDraft, 'body edge open-editor before Discard: model draft unchanged').toBe(expectedProseDraft)
          expect(beforeDiscardProse.itemText, 'body edge open-editor before Discard: item.text unchanged').toBe(proseOriginalSavedText)
          expect(beforeDiscardProse.savedText, 'body edge open-editor before Discard: savedText unchanged').toBe(proseOriginalSavedText)
          expect(beforeDiscardProse.saveSeq, 'body edge open-editor before Discard: zero saves before cleanup').toBe(proseOriginalSaveSeq)
          expect(beforeDiscardProse.saving, 'body edge open-editor before Discard: no pending save before cleanup').toBe(false)

          await page.evaluate(id => (document.getElementById(`textarea-${id}`) as HTMLTextAreaElement | null)?.focus(), editProseId)
          await expect(proseEd, 'body edge open-editor cleanup: prose editor focused before Escape').toBeFocused({ timeout: 5_000 })
          await page.keyboard.press('Escape')
          await expect(
            page.locator('.background.visible .modal .button.confirm'),
            'body edge open-editor cleanup: discard confirm dialog visible',
          ).toBeVisible({ timeout: 5_000 })
          await page.locator('.background.visible .modal .button.confirm').click()
          await expect(proseEd, 'body edge open-editor cleanup: editor closed cleanly').toBeHidden({ timeout: 10_000 })
          await waitAllSaved(page)
          const afterDiscardProse = await readProseEditState()
          expect(afterDiscardProse.editing, 'body edge open-editor cleanup: item no longer editing').toBe(false)
          expect(afterDiscardProse.itemText, 'body edge open-editor cleanup: item.text unchanged after discard').toBe(proseOriginalSavedText)
          expect(afterDiscardProse.savedText, 'body edge open-editor cleanup: savedText unchanged after discard').toBe(proseOriginalSavedText)
          await scrollAndRecord(page, aPos2, 'body')
          expect(await dragClean(), 'body edge open-editor cleanup: clean after discard').toEqual(cleanExpected)

          // 6c-6. Long hold (>= 250 ms) inside left edge band still starts delayed drag and vetoes swipe
          const holdRows = (await readEdgeRows(page))!
          await waitScrollQuiet(page)
          await startEdgeProbe(page)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: holdRows.leftPlain!.x, y: holdRows.leftPlain!.y, id: 1 }],
          })
          await expect
            .poll(
              () => page.evaluate(() => !!(window as unknown as { Sortable?: { dragged?: Element | null } }).Sortable?.dragged?.classList?.contains('sortable-chosen')),
              { message: 'body edge long hold: Sortable chose row after 250 ms delay', timeout: 5_000 },
            )
            .toBe(true)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: holdRows.leftPlain!.x + 24, y: holdRows.leftPlain!.y, id: 1 }],
          })
          await expect
            .poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), {
              message: 'body edge long hold: delayed drag entered dragging',
              timeout: 5_000,
            })
            .toBe(true)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: holdRows.leftPlain!.x + 85, y: holdRows.leftPlain!.y, id: 1 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await expect
            .poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), {
              timeout: 5_000,
            })
            .toBe(false)
          const holdProbe = await finishEdgeProbe(page)
          expect(holdProbe.deliveredX!, 'body edge long hold: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
          expect(holdProbe.deliveredInRow, 'body edge long hold: delivered inside row').toBe(true)
          expect(holdProbe.choose, 'body edge long hold: row chosen').toBeGreaterThanOrEqual(1)
          expect(holdProbe.start, 'body edge long hold: drag started').toBeGreaterThanOrEqual(1)
          expect(holdProbe.draggingSeen, 'body edge long hold: dragging seen').toBe(true)
          expect(holdProbe.cueShown, 'body edge long hold: no swipe cue shown').toBe(false)
          expect(await readNavKeys(), 'body edge long hold: stayed on Entry A').toMatchObject({ key: baseNav.key })
          expect(await readListBins(page), 'body edge long hold: list and bins unchanged').toEqual(baseListBins)
          expect(await dragClean(), 'body edge long hold: clean after drop').toEqual(cleanExpected)

          // 6c-7. Vertical scroll starting inside left edge band works in BOTH directions (up and down) with zero grab/nav
          for (const dir of [
            { name: 'finger up (scroll down)', startOffset: 0, dy: [-16, -32, -48, -64], expectDeltaSign: 1 },
            { name: 'finger down (scroll up)', startOffset: 90, dy: [16, 32, 48, 60], expectDeltaSign: -1 },
          ]) {
            await scrollAndRecord(page, aPos2 + dir.startOffset, 'body')
            const edgeScrollPt = await page.evaluate(band => {
              const w = document.querySelector<HTMLElement>('.todoer-widget')
              if (!w) return null
              const items = Array.from(w.querySelectorAll<HTMLElement>('.list > .list-item-container[data-id] > .list-item'))
              for (let i = items.length - 1; i >= 0; i--) {
                const r = items[i].getBoundingClientRect()
                if (r.top < 50 || r.bottom > window.innerHeight - 80) continue
                const y = Math.round(r.top + r.height / 2)
                const x = Math.min(Math.max(Math.ceil(r.left + 4), 8), band)
                const hit = document.elementFromPoint(x, y)
                if (hit && items[i].contains(hit)) return { x, y }
              }
              return null
            }, SWIPE.edgeBand)
            expect(edgeScrollPt, `body edge vertical scroll (${dir.name}): visible edge row point found`).toBeTruthy()
            await waitScrollQuiet(page)
            const beforeTop = await page.evaluate(() => document.body.scrollTop)
            await page.evaluate(() => {
              const w = window as unknown as { __edgeVScroll?: { scrolled: boolean; ended: boolean } }
              const s = { scrolled: false, ended: false }
              w.__edgeVScroll = s
              const onScroll = () => { s.scrolled = true }
              const onEnd = () => {
                s.ended = true
                document.body.removeEventListener('scroll', onScroll)
                document.body.removeEventListener('scrollend', onEnd)
              }
              document.body.addEventListener('scroll', onScroll, { passive: true })
              document.body.addEventListener('scrollend', onEnd, { passive: true })
            })
            await startEdgeProbe(page)
            // Step at real frame cadence with a stationary settle point before lift so Chromium does not inject a synthetic fling
            const nextFrame = () => page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => r())))
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x: edgeScrollPt!.x, y: edgeScrollPt!.y, id: 1 }],
            })
            for (const dy of dir.dy) {
              await nextFrame()
              await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchMove',
                touchPoints: [{ x: edgeScrollPt!.x, y: edgeScrollPt!.y + dy, id: 1 }],
              })
            }
            const lastDy = dir.dy[dir.dy.length - 1]
            await nextFrame()
            await nextFrame()
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: edgeScrollPt!.x, y: edgeScrollPt!.y + lastDy, id: 1 }],
            })
            await nextFrame()
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            await expect
              .poll(() => page.evaluate(() => (window as unknown as { __edgeVScroll?: { scrolled: boolean; ended: boolean } }).__edgeVScroll), {
                message: `body edge vertical scroll (${dir.name}) settled`,
                timeout: 5_000,
              })
              .toEqual({ scrolled: true, ended: true })
            await waitScrollQuiet(page)
            const afterTop = await page.evaluate(() => document.body.scrollTop)
            const vProbe = await finishEdgeProbe(page)
            expect((afterTop - beforeTop) * dir.expectDeltaSign, `body edge vertical scroll (${dir.name}) moved scrollTop`).toBeGreaterThan(10)
            expect(vProbe.deliveredX!, `body edge vertical scroll (${dir.name}): delivered x <= 24`).toBeLessThanOrEqual(SWIPE.edgeBand)
            expect(vProbe, `body edge vertical scroll (${dir.name}): zero choose/drag/clicks`).toMatchObject({
              deliveredInRow: true,
              choose: 0,
              start: 0,
              draggingSeen: false,
              tagClicks: 0,
              rowClicks: 0,
              cueShown: false,
            })
            expect(await readNavKeys(), `body edge vertical scroll (${dir.name}): no navigation`).toMatchObject({ key: baseNav.key })
          }
          await scrollAndRecord(page, aPos2, 'body')

          // 6c-8. Unmarked shell (no data-mindpage-edges, no native webkit handler): edge quick sideways touch grabs row as today
          const plainCtx = await browser.newContext({
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
            userAgent: IPHONE_UA,
          })
          await plainCtx.grantPermissions(['local-network-access'])
          await plainCtx.addInitScript(installScrollObserver)
          const plainPage = await plainCtx.newPage()
          plainPage.on('dialog', d => void d.accept())
          const plainCdp = await plainCtx.newCDPSession(plainPage)
          try {
            expect(await interceptMindItems(plainPage), 'body edge unmarked: mind.items local checkout required').toBe(true)
            await plainPage.goto('/')
            await plainPage.evaluate(secret => {
              localStorage.setItem('mindpage_github_token', 'e2e-local')
              localStorage.setItem('mindpage_secret', secret)
              localStorage.setItem('mindpage_kdf', 'off')
            }, ADMIN_SECRET)
            await signInRecovering(plainPage, ADMIN, '/')
            await waitForApp(plainPage)
            await expect.poll(() => plainPage.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
            const unmarkedEnv = await plainPage.evaluate(() => ({
              mode: window._scroller_mode,
              marked: document.documentElement.hasAttribute('data-mindpage-edges'),
              hasNativeAuth: !!(window as unknown as { webkit?: { messageHandlers?: { mindPageAuthV1?: unknown } } }).webkit?.messageHandlers?.mindPageAuthV1,
            }))
            expect(unmarkedEnv, 'body edge unmarked: Body layout with swipe not live').toEqual({
              mode: 'body',
              marked: false,
              hasNativeAuth: false,
            })
            await expect
              .poll(() => plainPage.locator('.todoer-widget:first-of-type .list > .list-item-container').count(), { timeout: 20_000 })
              .toBe(5)
            await revealAllItems(plainPage)
            const plainHeaderTop = await plainPage.evaluate(() => (document.querySelector('.header') as HTMLElement).offsetTop)
            await asUser(plainPage, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#tw_prose')
            await waitSettledTraversal(plainPage, '#tw_prose')
            await asUser(plainPage, () => void window._mindbox_reset!())
            await waitSettledTraversal(plainPage, '')
            await scrollAndRecord(plainPage, plainHeaderTop, 'body')
            const plainNavBefore = await plainPage.evaluate(() => (window as unknown as { navigation?: { currentEntry?: { key?: string } } }).navigation?.currentEntry?.key ?? null)
            const plainRows = (await readEdgeRows(plainPage))!
            expect(plainRows.leftPlain, 'body edge unmarked: left plain edge point found').toBeTruthy()
            await waitScrollQuiet(plainPage)
            await startEdgeProbe(plainPage)
            await plainCdp.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x: plainRows.leftPlain!.x, y: plainRows.leftPlain!.y, id: 1 }],
            })
            await plainCdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: plainRows.leftPlain!.x + 14, y: plainRows.leftPlain!.y, id: 1 }],
            })
            await plainCdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: plainRows.leftPlain!.x + 24, y: plainRows.leftPlain!.y, id: 1 }],
            })
            await expect
              .poll(() => plainPage.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), {
                message: 'body edge unmarked: quick sideways edge touch grabs row',
                timeout: 5_000,
              })
              .toBe(true)
            await plainCdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: plainRows.leftPlain!.x + 85, y: plainRows.leftPlain!.y, id: 1 }],
            })
            await plainCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            await expect
              .poll(() => plainPage.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), {
                timeout: 5_000,
              })
              .toBe(false)
            const plainProbe = await finishEdgeProbe(plainPage)
            expect(plainProbe.deliveredX!, 'body edge unmarked: delivered x <= 24').toBeLessThanOrEqual(SWIPE.edgeBand)
            expect(plainProbe.deliveredInRow, 'body edge unmarked: delivered inside row').toBe(true)
            expect(plainProbe.choose, 'body edge unmarked: row chosen').toBeGreaterThanOrEqual(1)
            expect(plainProbe.start, 'body edge unmarked: drag started').toBeGreaterThanOrEqual(1)
            expect(plainProbe.draggingSeen, 'body edge unmarked: widget entered dragging').toBe(true)
            expect(await plainPage.evaluate(() => (window as unknown as { navigation?: { currentEntry?: { key?: string } } }).navigation?.currentEntry?.key ?? null), 'body edge unmarked: no navigation').toBe(plainNavBefore)
            expect(await mindbox(plainPage).inputValue(), 'body edge unmarked: query unchanged').toBe('')
          } finally {
            await plainCdp.detach().catch(() => {})
            await plainCtx.close()
          }
        } finally {
          if (await page.locator('.container.editing').count()) {
            await page.keyboard.press('Escape')
            if (await page.locator('.background.visible .modal .button.confirm').isVisible({ timeout: 1_000 }).catch(() => false)) {
              await page.locator('.background.visible .modal .button.confirm').click()
            }
          }
          await page.evaluate(ids => {
            for (const id of ids) {
              const it = window._item(id, true) as unknown as { delete?: (confirm: boolean) => void } | null
              it?.delete?.(false)
            }
          }, tempEdgeIds)
          await waitAllSaved(page)
          if ((await mindbox(page).inputValue()) !== '') {
            await asUser(page, () => void window._mindbox_reset!())
            await waitSettledTraversal(page, '')
          }
          await scrollAndRecord(page, aPos2, 'body')
          await expect.poll(rowOrder, { timeout: 10_000 }).toEqual(['#tw_b', '#tw_a', '#tw_c'])
        }
      }

      // 7. Page & item haptics with real CDP touches in active layout (Body or Page)
      await page.evaluate(text => void window._create(text), [
        '#tw_haptic_note #tw_dest [go dest](#tw_dest) [**ext**](https://example.invalid/haptic)',
        '<!--inert-->',
        'agent',
        '- run `/_haptics`',
        '<!--/inert-->',
        '```_log',
        'INFO: haptic log line',
        '```',
      ].join('\n'))
      await waitAllSaved(page)
      await revealAllItems(page)
      const hNoteId = await page.evaluate(() => (window._item('#tw_haptic_note', true) as unknown as { id?: string } | null)?.id ?? null)
      expect(hNoteId, `${mode}: #tw_haptic_note mounted`).toBeTruthy()
      const hNoteSel = `.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${hNoteId}"]`

      // 7a. Closed inert block tap (even on inert command copy) toggles block open (no modal) and emits 1 light;
      //     live command link inside open block emits exactly 1 light (not 2); tapping open block closes it and emits 1 light
      expect(await page.evaluate(s => document.querySelector(`${s} .inert-block`)?.classList.contains('opened') ?? null, hNoteSel), `${mode}: inert block starts closed`).toBe(false)
      const closedCmdPt = await centerOf(page, `${hNoteSel} .inert-block > .inert-line > .inert-status code.command-link[data-command-link="/_haptics"]`)
      await takeHaptics(page)
      await cdpTap(cdp, closedCmdPt.x, closedCmdPt.y)
      await expect.poll(() => page.evaluate(s => document.querySelector(`${s} .inert-block`)?.classList.contains('opened') ?? false, hNoteSel), { timeout: 10_000 }).toBe(true)
      expect(await page.locator('.background.visible').count(), `${mode}: closed inert command copy does not open modal`).toBe(0)
      expect(await takeHaptics(page), `${mode}: tapping closed inert block toggles it open and emits one light`).toEqual(['light'])

      const liveCmdPt = await centerOf(page, `${hNoteSel} .vault-result[data-child-tags-wired] code.command-link[data-command-link="/_haptics"]`)
      await takeHaptics(page)
      await cdpTap(cdp, liveCmdPt.x, liveCmdPt.y)
      await expect(page.locator('.background.visible .modal'), `${mode}: live command link opens confirmation modal`).toBeVisible({ timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: live command link inside open inert block emits exactly one light`).toEqual(['light'])

      const runBtnPt = await centerOf(page, '.background.visible .modal .button.confirm', { scroll: false })
      await takeHaptics(page)
      await cdpTap(cdp, runBtnPt.x, runBtnPt.y)
      await expect(page.locator('.background.visible .modal'), `${mode}: /_haptics status modal shows on`).toContainText('Haptics: on.', { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: modal confirm button tap emits one light`).toEqual(['light'])

      await takeHaptics(page)
      await page.keyboard.press('Escape')
      await expect(page.locator('.background.visible')).toBeHidden({ timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: Escape dismissing status modal emits nothing`).toEqual([])

      const openInertNamePt = await centerOf(page, `${hNoteSel} .inert-block > .inert-line > .inert-name`)
      await takeHaptics(page)
      await cdpTap(cdp, openInertNamePt.x, openInertNamePt.y)
      await expect.poll(() => page.evaluate(s => document.querySelector(`${s} .inert-block`)?.classList.contains('opened') ?? true, hNoteSel), { timeout: 10_000 }).toBe(false)
      expect(await takeHaptics(page), `${mode}: tapping open inert block closes it and emits one light`).toEqual(['light'])

      // 7a2. Item footer section toggle (.log-summary) opens and closes logs with 1 light each
      const logSumPt = await centerOf(page, `${hNoteSel} .log-summary`)
      await takeHaptics(page)
      await cdpTap(cdp, logSumPt.x, logSumPt.y)
      await expect.poll(() => page.evaluate(s => document.querySelector(s)?.classList.contains('showLogs') ?? false, hNoteSel), { timeout: 10_000 }).toBe(true)
      expect(await takeHaptics(page), `${mode}: .log-summary open tap emits one light`).toEqual(['light'])
      const logSumPt2 = await centerOf(page, `${hNoteSel} .log-summary`)
      await takeHaptics(page)
      await cdpTap(cdp, logSumPt2.x, logSumPt2.y)
      await expect.poll(() => page.evaluate(s => document.querySelector(s)?.classList.contains('showLogs') ?? true, hNoteSel), { timeout: 10_000 }).toBe(false)
      expect(await takeHaptics(page), `${mode}: .log-summary close tap emits one light`).toEqual(['light'])

      // 7a3. Top .column-padding tap jumps to page top and emits 1 light
      await page.evaluate(m => {
        if (m === 'page') window.scrollTo(0, 0)
        else document.body.scrollTop = 0
      }, mode)
      await waitScrollQuiet(page)
      const colPadPt = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('.column:not(.hidden) .column-padding')
        const r = el?.getBoundingClientRect()
        if (!el || !r || r.height < 120) return null
        const x = Math.round(r.left + r.width / 2)
        const y = Math.round(Math.min(Math.max(r.top + r.height / 2, 160), r.bottom - 40))
        return document.elementFromPoint(x, y) === el ? { x, y } : null
      })
      expect(colPadPt, `${mode}: .column-padding hittable above header when scrolled to 0`).toBeTruthy()
      await takeHaptics(page)
      await cdpTap(cdp, colPadPt!.x, colPadPt!.y)
      await expect.poll(
        () => page.evaluate(m => (m === 'page' ? window.scrollY : document.body.scrollTop), mode),
        { message: `${mode}: .column-padding tap scrolls to page top`, timeout: 5_000 },
      ).toBeGreaterThan(200)
      expect(await takeHaptics(page), `${mode}: .column-padding scroll-to-top tap emits one light`).toEqual(['light'])

      // 7b. Real anchor <a href> -> 1 light + click runs
      await page.evaluate(s => {
        const a = document.querySelector<HTMLAnchorElement>(`${s} a[href="https://example.invalid/haptic"]`)!
        ;(window as unknown as { __hapticAnchorClicks?: number }).__hapticAnchorClicks = 0
        a.addEventListener('click', e => {
          e.preventDefault()
          const w = window as unknown as { __hapticAnchorClicks?: number }
          w.__hapticAnchorClicks = (w.__hapticAnchorClicks ?? 0) + 1
        })
      }, hNoteSel)
      const anchorPt = await centerOf(page, `${hNoteSel} a[href="https://example.invalid/haptic"] strong`)
      await takeHaptics(page)
      await cdpTap(cdp, anchorPt.x, anchorPt.y)
      await expect.poll(() => page.evaluate(() => (window as unknown as { __hapticAnchorClicks?: number }).__hapticAnchorClicks ?? 0), { timeout: 5_000 }).toBe(1)
      expect(await takeHaptics(page), `${mode}: real anchor tap emits one light`).toEqual(['light'])

      // 7c. Real live tag <mark> -> 1 light + navigates MindBox
      const tagPt = await centerOf(page, `${hNoteSel} mark[title="#tw_dest"]:not(.link)`)
      await takeHaptics(page)
      await cdpTap(cdp, tagPt.x, tagPt.y)
      await expect(mindbox(page), `${mode}: live tag tap selects #tw_dest`).toHaveValue(/^#tw_dest\b/, { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: live tag tap emits one light`).toEqual(['light'])
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await revealAllItems(page)

      // 7d. Real item link mark.link -> 1 light + navigates MindBox
      const itemLinkPt = await centerOf(page, `${hNoteSel} mark.link[title="#tw_dest"]`)
      await takeHaptics(page)
      await cdpTap(cdp, itemLinkPt.x, itemLinkPt.y)
      await expect(mindbox(page), `${mode}: item link tap selects #tw_dest`).toHaveValue(/^#tw_dest\b/, { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: item link tap emits one light`).toEqual(['light'])
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await revealAllItems(page)

      // 7e. App button (.item-menu > .button.index) -> 1 light + selects item
      const iconBtnPt = await centerOf(page, `${hNoteSel} .item-menu > .button.index`)
      await takeHaptics(page)
      await cdpTap(cdp, iconBtnPt.x, iconBtnPt.y)
      await expect(mindbox(page), `${mode}: .button.index tap selects item`).toHaveValue('#tw_haptic_note', { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: app button tap emits one light`).toEqual(['light'])
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await revealAllItems(page)

      // 7f. Active-layout scroll cancels pending tap (0 px finger travel), two-finger overlap (both lift orders), real touchCancel
      const negBtnPt = await centerOf(page, `${hNoteSel} .item-menu > .button.index`)
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: negBtnPt.x, y: negBtnPt.y, id: 1 }] })
      const scrolledBy = await page.evaluate(
        m =>
          new Promise<number>(resolve => {
            const before = m === 'page' ? window.scrollY : document.body.scrollTop
            const max = m === 'page' ? document.documentElement.scrollHeight - window.innerHeight : document.body.scrollHeight - document.body.clientHeight
            const delta = before + 30 <= max ? 30 : -30
            if (m === 'page') window.scrollBy(0, delta)
            else document.body.scrollTop = before + delta
            requestAnimationFrame(() => requestAnimationFrame(() => resolve((m === 'page' ? window.scrollY : document.body.scrollTop) - before)))
          }),
        mode,
      )
      expect(Math.abs(scrolledBy), `${mode}: active layout scroller moved during pending touch`).toBeGreaterThan(5)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(40)
      expect(await takeHaptics(page), `${mode}: active-layout scroll cancels pending tap`).toEqual([])
      if ((await mindbox(page).inputValue()) !== '') {
        await asUser(page, () => void window._mindbox_reset!())
        await waitSettledTraversal(page, '')
      }
      await revealAllItems(page)

      const ensureNegBtn = async () => {
        if (await page.locator('.container.editing').count()) {
          await page.keyboard.press('Escape')
          await expect(page.locator('.container.editing')).toHaveCount(0, { timeout: 5_000 })
        }
        if ((await mindbox(page).inputValue()) !== '') {
          await asUser(page, () => void window._mindbox_reset!())
          await waitSettledTraversal(page, '')
        }
        await revealAllItems(page)
        return centerOf(page, `${hNoteSel} .item-menu > .button.index`)
      }

      const negBtnPt2 = await ensureNegBtn()
      const otherY = negBtnPt2.y + 80 < 780 ? negBtnPt2.y + 80 : negBtnPt2.y - 80
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: negBtnPt2.x, y: negBtnPt2.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: negBtnPt2.x, y: negBtnPt2.y, id: 1 }, { x: negBtnPt2.x, y: otherY, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: negBtnPt2.x, y: negBtnPt2.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(40)
      expect(await takeHaptics(page), `${mode}: 2-finger overlap (lift 2 then 1) emits nothing`).toEqual([])

      const negBtnPt3 = await ensureNegBtn()
      const otherY3 = negBtnPt3.y + 80 < 780 ? negBtnPt3.y + 80 : negBtnPt3.y - 80
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: negBtnPt3.x, y: negBtnPt3.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: negBtnPt3.x, y: negBtnPt3.y, id: 1 }, { x: negBtnPt3.x, y: otherY3, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: negBtnPt3.x, y: otherY3, id: 2 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(40)
      expect(await takeHaptics(page), `${mode}: 2-finger overlap (lift 1 then 2) emits nothing`).toEqual([])

      const negBtnPt4 = await ensureNegBtn()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: negBtnPt4.x, y: negBtnPt4.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
      await page.waitForTimeout(40)
      expect(await takeHaptics(page), `${mode}: real touchCancel emits nothing`).toEqual([])

      // 7g. Todo Done button (refused -> light only; accepted -> success only) and Done bin drop -> medium + success
      await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#tw_c')
      await expect(mindbox(page)).toHaveValue('#tw_c')
      await expect(page.locator('.todoer-bin-buttons > button.done')).toBeVisible({ timeout: 10_000 })
      const twCId = await page.evaluate(() => (window._item('#tw_c', true) as unknown as { id?: string } | null)?.id ?? null)
      expect(twCId).toBeTruthy()
      await page.locator(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${twCId}"] .item`).click()
      const twCEd = page.locator(`#textarea-${twCId}`)
      await expect(twCEd).toBeVisible({ timeout: 10_000 })
      await twCEd.fill((await twCEd.inputValue()) + ' unsaved_draft')
      const doneBtnPt = await centerOf(page, '.todoer-bin-buttons > button.done', { scroll: false })
      dialogMessages.length = 0
      await takeHaptics(page)
      await cdpTap(cdp, doneBtnPt.x, doneBtnPt.y)
      await expect.poll(() => dialogMessages.length, { message: `${mode}: refused Done tap triggers refusal alert`, timeout: 10_000 }).toBeGreaterThan(0)
      expect(await page.evaluate(() => (window._item('#tw_c', true) as unknown as { text?: string } | null)?.text ?? ''), `${mode}: refused Done leaves #tw_c as #todo`).toContain('#todo')
      expect(await takeHaptics(page), `${mode}: refused Done tap emits light only`).toEqual(['light'])
      await twCEd.focus()
      await page.keyboard.press('Escape')
      if (await page.locator('.background.visible .modal .button.confirm').isVisible({ timeout: 1_500 }).catch(() => false)) {
        await page.locator('.background.visible .modal .button.confirm').click()
      }
      await expect(twCEd).toBeHidden({ timeout: 10_000 })
      await expect(page.locator('.todoer-bin-buttons > button.done')).toBeVisible({ timeout: 10_000 })
      const doneBtnPt2 = await centerOf(page, '.todoer-bin-buttons > button.done', { scroll: false })
      await takeHaptics(page)
      await cdpTap(cdp, doneBtnPt2.x, doneBtnPt2.y)
      await expect.poll(() => page.evaluate(id => (window._item(id, true) as unknown as { text?: string } | null)?.text ?? '', twCId!), { timeout: 10_000 }).not.toContain('#todo')
      expect(await takeHaptics(page), `${mode}: accepted Done tap emits success only`).toEqual(['success'])
      await waitAllSaved(page)

      // Done bin drop on #tw_a (currently row 1 after #tw_b, #tw_a) -> ['medium', 'success']
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await scrollAndRecord(page, aPos2, mode)
      await expect.poll(rowOrder, { timeout: 10_000 }).toEqual(['#tw_b', '#tw_a'])
      const spotDone = (await readTodoerSpot())!
      expect(spotDone?.pB, `${mode}: #tw_a row point for Done bin drop`).toBeTruthy()
      await takeHaptics(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spotDone.pB!.x, y: spotDone.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotDone.pB!.x + 14, y: spotDone.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: spotDone.pB!.x + 22, y: spotDone.pB!.y, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(true)
      const doneGeom = await page.evaluate(() => {
        const l = document.querySelector<HTMLElement>('.todoer-widget .list')?.getBoundingClientRect()
        const b = document.querySelector<HTMLElement>('.todoer-widget .done.bin')?.getBoundingClientRect()
        return l && b && b.width > 0
          ? { wakeX: Math.round(l.left + 30), doneX: Math.round(b.left + b.width / 2), doneY: Math.round(b.top + b.height / 2) }
          : null
      })
      expect(doneGeom).toBeTruthy()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: doneGeom!.wakeX, y: spotDone.pB!.y, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: doneGeom!.doneX, y: doneGeom!.doneY, id: 1 }] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget .done.bin')?.children.length ?? 0), { timeout: 5_000 }).toBe(1)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect.poll(() => page.evaluate(() => document.querySelector('.todoer-widget')?.classList.contains('dragging') ?? false), { timeout: 5_000 }).toBe(false)
      await expect.poll(() => page.evaluate(() => (window._item('#tw_a', true) as unknown as { text?: string } | null)?.text ?? ''), { timeout: 10_000 }).not.toContain('#todo')
      expect(await takeHaptics(page), `${mode}: Done bin drop emits medium and success only`).toEqual(['medium', 'success'])
      await waitAllSaved(page)

      // 7h. Real remote Firestore update (remotely completing #tw_b using #tw_c's saved #done cipher) -> silent
      const remoteIds = await page.evaluate(() => {
        const items = window.__items as unknown as { label?: string; savedId?: string; id?: string }[]
        return {
          doneDocId: items.find(i => i.label === '#tw_c')?.savedId ?? null,
          targetDocId: items.find(i => i.label === '#tw_b')?.savedId ?? null,
        }
      })
      expect(remoteIds.doneDocId && remoteIds.targetDocId).toBeTruthy()
      await takeHaptics(page)
      const doneSnap = await firestore().collection('items').doc(remoteIds.doneDocId!).get()
      await firestore().collection('items').doc(remoteIds.targetDocId!).update({
        cipher: doneSnap.data()!.cipher,
        time: Date.now() + 5000,
      })
      await expect.poll(
        () => page.evaluate(docId => (window.__items as unknown as { savedId?: string; text?: string }[]).find(i => i.savedId === docId)?.text ?? '', remoteIds.targetDocId!),
        { message: `${mode}: remote Firestore update arrived`, timeout: 15_000 },
      ).not.toContain('#todo')
      expect(await takeHaptics(page), `${mode}: real remote Firestore update emits nothing`).toEqual([])

      // 7i. /_haptics off silences real taps and _haptic(); bare status, invalid arg, /_haptics on restores
      const offMsg = await page.evaluate(() => window._create('/_haptics off', { command: true, return_alerts: true }))
      expect(offMsg).toBe('Haptics: off.')
      expect(await page.evaluate(() => localStorage.getItem('mindpage_haptics'))).toBe('off')
      await revealAllItems(page)
      const mutedBtnPt = await centerOf(page, `${hNoteSel} .item-menu > .button.index`)
      await takeHaptics(page)
      await cdpTap(cdp, mutedBtnPt.x, mutedBtnPt.y)
      await expect(mindbox(page), `${mode}: muted tap still selects item`).toHaveValue('#tw_haptic_note', { timeout: 10_000 })
      expect(await page.evaluate(() => (window as unknown as { _haptic?: (k: string) => boolean })._haptic?.('light') ?? null), `${mode}: muted _haptic returns false`).toBe(false)
      expect(await takeHaptics(page), `${mode}: muted real tap and _haptic emit nothing`).toEqual([])
      expect(await page.evaluate(() => window._create('/_haptics', { command: true, return_alerts: true }))).toBe('Haptics: off.')
      expect(await page.evaluate(() => window._create('/_haptics bogus', { command: true, return_alerts: true }))).toBe('Use /_haptics, /_haptics on, or /_haptics off.')
      expect(await page.evaluate(() => localStorage.getItem('mindpage_haptics'))).toBe('off')
      expect(await page.evaluate(() => window._create('/_haptics on', { command: true, return_alerts: true }))).toBe('Haptics: on.')
      expect(await page.evaluate(() => localStorage.getItem('mindpage_haptics'))).toBeNull()
      await asUser(page, () => void window._mindbox_reset!())
      await waitSettledTraversal(page, '')
      await revealAllItems(page)
      const proseId = await page.evaluate(() => (window._item('#tw_prose', true) as unknown as { id?: string } | null)?.id ?? null)
      const unmutedBtnPt = await centerOf(page, `.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${proseId}"] .item-menu > .button.index`)
      await takeHaptics(page)
      await cdpTap(cdp, unmutedBtnPt.x, unmutedBtnPt.y)
      await expect(mindbox(page), `${mode}: unmuted tap selects #tw_prose`).toHaveValue('#tw_prose', { timeout: 10_000 })
      expect(await takeHaptics(page), `${mode}: unmuted real tap emits one light`).toEqual(['light'])
      // Narrow and short landscape window clearance check on the cue envelope
      for (const vp of [{ width: 667, height: 375, expectTop: 40 }, { width: 320, height: 568, expectTop: null }]) {
        await resizeViewport(page, vp.width, vp.height)
        await waitScrollQuiet(page)
        const r = await page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('.swipe-cue')
          if (!el) return null
          const b = el.getBoundingClientRect()
          return { top: b.top, left: b.left, right: b.right, width: b.width, height: b.height }
        })
        expect(r, `${mode}: swipe-cue envelope present at ${vp.width}x${vp.height}`).toBeTruthy()
        expect(r!.top, `${mode}: cue clears sync sign at ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(40)
        if (vp.expectTop !== null) expect(Math.abs(r!.top - vp.expectTop), `${mode}: landscape top clamp engages`).toBeLessThanOrEqual(1)
        expect(r!.left >= 0 && r!.right <= vp.width, `${mode}: cue fits inside ${vp.width} px width`).toBe(true)
        expect(Math.abs(r!.width - 170) <= 1 && Math.abs(r!.height - 88) <= 1, `${mode}: 170x88 envelope preserved`).toBe(true)
      }
      await resizeViewport(page, 390, 844)
      await waitScrollQuiet(page)
      expect(await page.evaluate(() => window._scroller_mode), `${mode}: layout mode preserved`).toBe(mode)
    } else {
      // WebKit (E2E_WEBKIT=1): exercises real Safari-mode Sortable 1.15.0 (touchstart path, supportPointer=false),
      // separating clean first real taps (on list and off list, with NO intervening synthetic click!) from
      // unrelated prose pinch and scripted button activation checks
      const cancelSafariDrag = () =>
        page.evaluate(async () => {
          const w = document.querySelector<HTMLElement>('.todoer-widget')!
          const list = w.querySelector<HTMLElement>('.list')!
          const rowB = list.children[1] as HTMLElement
          const rowBDiv = rowB.querySelector<HTMLElement>('.list-item')!
          const r = rowBDiv.getBoundingClientRect()
          const x = Math.round(r.right - 20), y = Math.round(r.top + r.height / 2)
          const mkTouchEv = (type: string, pts: [number, number, number][]) => {
            const ev = new Event(type, { bubbles: true, cancelable: true })
            const arr = pts.map(([id, cx, cy]) => ({ identifier: id, target: rowBDiv, clientX: cx, clientY: cy }))
            Object.defineProperty(ev, 'touches', { value: arr })
            Object.defineProperty(ev, 'changedTouches', { value: arr })
            return ev
          }
          // Start real Sortable touchstart press on row B, wait 270 ms for choose, move 10 px to enter fallback _onDragStart (sets ignoreNextClick)
          rowBDiv.dispatchEvent(mkTouchEv('touchstart', [[1, x, y]]))
          await new Promise(res => setTimeout(res, 270))
          document.dispatchEvent(mkTouchEv('touchmove', [[1, x + 10, y]]))
          const chosenBefore = rowB.classList.contains('sortable-chosen')
          // 2nd finger lands -> cancels synchronously before first drag-over (NO synthetic click injected!)
          window.dispatchEvent(mkTouchEv('touchstart', [[1, x + 10, y], [2, x + 10, y + 60]]))
          window.dispatchEvent(mkTouchEv('touchend', []))
          const S = (window as unknown as { Sortable?: { active?: unknown; dragged?: unknown } }).Sortable
          return {
            chosenBefore,
            activeAfter: !!S?.active,
            draggedAfter: !!S?.dragged,
            draggingAfter: w.classList.contains('dragging'),
            tapX: x,
            tapY: y,
          }
        })

      // 1. First real tap ON the list after cancel (no intervening synthetic click!) -> selects #tw_b
      await takeHaptics(page)
      const wk1 = await cancelSafariDrag()
      expect(wk1.chosenBefore, 'WebKit premise: Sortable chose row B via touchstart path').toBe(true)
      expect([wk1.activeAfter, wk1.draggedAfter, wk1.draggingAfter]).toEqual([false, false, false])
      expect(await takeHaptics(page), `WebKit ${mode}: Safari drag cancelled before onStart emits nothing`).toEqual([])

      expect(await mindbox(page).inputValue()).toBe('')
      const wkMarks = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll<HTMLElement>('.todoer-widget .list > .list-item-container'))
        return {
          rowDivsMarked: rows.length > 0 && rows.every(r => r.querySelector('.list-item')?.getAttribute('data-haptic') === 'tap'),
          rowBoxesUnmarked: rows.every(r => !r.hasAttribute('data-haptic')),
          colPadMarked: document.querySelector('.column:not(.hidden) .column-padding')?.getAttribute('data-haptic') === 'tap',
        }
      })
      expect(wkMarks, `WebKit ${mode}: todo rows and .column-padding carry data-haptic=tap`).toEqual({
        rowDivsMarked: true,
        rowBoxesUnmarked: true,
        colPadMarked: true,
      })
      await page.touchscreen.tap(wk1.tapX, wk1.tapY)
      await expect(mindbox(page), `WebKit ${mode}: next real tap on todo row acts after cancel`).toHaveValue('#tw_b', { timeout: 10_000 })
      await performSwipe(page, null, -1)
      await waitSettledTraversal(page, '')
      await scrollAndRecord(page, aPos2, mode)

      // 2. First real tap OFF the list after a separate clean cancel (no intervening synthetic click!) -> opens prose editor
      const wkSpot = (await readTodoerSpot())!
      expect(wkSpot?.off, `WebKit ${mode}: off-list prose spot found`).toBeTruthy()
      const wk2 = await cancelSafariDrag()
      expect(wk2.chosenBefore).toBe(true)
      expect([wk2.activeAfter, wk2.draggedAfter, wk2.draggingAfter]).toEqual([false, false, false])
      await page.touchscreen.tap(wkSpot.off!.x, wkSpot.off!.y)
      await expect(page.locator(`#textarea-${wkSpot.off!.proseId}`), `WebKit ${mode}: next real tap off the list opens prose editor after cancel`).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await expect(page.locator(`#textarea-${wkSpot.off!.proseId}`)).toBeHidden({ timeout: 10_000 })
      await scrollAndRecord(page, aPos2, mode)

      // 1b. Started Safari drag (reaches onStart / .dragging): same-spot drop emits medium + light; 2nd-finger cancel emits medium only
      const runStartedSafariDrag = (cancelWithSecondFinger: boolean) =>
        page.evaluate(async doCancel => {
          const w = document.querySelector<HTMLElement>('.todoer-widget')!
          const list = w.querySelector<HTMLElement>('.list')!
          const rowB = list.children[1] as HTMLElement
          const rowBDiv = rowB.querySelector<HTMLElement>('.list-item')!
          const r = rowBDiv.getBoundingClientRect()
          const x = Math.round(r.left + Math.min(80, r.width / 2)), y = Math.round(r.top + r.height / 2)
          const mkTouchEv = (type: string, pts: [number, number, number][]) => {
            const ev = new Event(type, { bubbles: true, cancelable: true })
            const arr = pts.map(([id, cx, cy]) => ({ identifier: id, target: rowBDiv, clientX: cx, clientY: cy }))
            Object.defineProperty(ev, 'touches', { value: arr })
            Object.defineProperty(ev, 'changedTouches', { value: arr })
            return ev
          }
          rowBDiv.dispatchEvent(mkTouchEv('touchstart', [[1, x, y]]))
          await new Promise(res => setTimeout(res, 270))
          document.dispatchEvent(mkTouchEv('touchmove', [[1, x - 8, y]]))
          document.dispatchEvent(mkTouchEv('touchmove', [[1, x - 14, y]]))
          await new Promise(res => setTimeout(res, 20))
          const draggingStarted = w.classList.contains('dragging')
          if (doCancel) {
            window.dispatchEvent(mkTouchEv('touchstart', [[1, x - 14, y], [2, x - 14, y + 60]]))
            window.dispatchEvent(mkTouchEv('touchend', []))
          } else {
            document.dispatchEvent(mkTouchEv('touchend', [[1, x - 14, y]]))
          }
          return { draggingStarted, draggingAfter: w.classList.contains('dragging') }
        }, cancelWithSecondFinger)
      await takeHaptics(page)
      const wkSame = await runStartedSafariDrag(false)
      expect(wkSame, `WebKit ${mode}: started Safari same-spot drag enters and leaves dragging`).toEqual({ draggingStarted: true, draggingAfter: false })
      expect(await takeHaptics(page), `WebKit ${mode}: started Safari same-spot drop emits medium then light`).toEqual(['medium', 'light'])
      await takeHaptics(page)
      const wkCanc = await runStartedSafariDrag(true)
      expect(wkCanc, `WebKit ${mode}: started Safari drag cancelled by 2nd finger enters and leaves dragging`).toEqual({ draggingStarted: true, draggingAfter: false })
      expect(await takeHaptics(page), `WebKit ${mode}: started Safari drag cancelled by 2nd finger emits medium only`).toEqual(['medium'])

      // 3. Separate: unrelated prose pinch does NOT arm mouse guard; scripted button.click() passes while guard IS armed
      const wkGuard = await page.evaluate(proseId => {
        const proseEl = document.querySelector<HTMLElement>(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${proseId}"] .item p`)!
        const rowBDiv = document.querySelector<HTMLElement>('.todoer-widget .list > .list-item-container:nth-of-type(2) .list-item')!
        const mkT = (type: string, targets: HTMLElement[]) => {
          const ev = new Event(type, { bubbles: true, cancelable: true })
          const arr = targets.map((target, i) => ({ identifier: i + 1, target, clientX: 100, clientY: 100 + i * 50 }))
          Object.defineProperty(ev, 'touches', { value: arr })
          Object.defineProperty(ev, 'changedTouches', { value: arr })
          return ev
        }
        const w = (window as unknown as { _todoer_touch_watch?: { suppress_mouse?: boolean } })._todoer_touch_watch!
        // Reset guard via single touch on prose, then unrelated 2-finger pinch on prose
        proseEl.dispatchEvent(mkT('touchstart', [proseEl]))
        proseEl.dispatchEvent(mkT('touchstart', [proseEl, proseEl]))
        const armedAfterProsePinch = !!w.suppress_mouse
        // Now arm via widget-touching pair and invoke scripted btn.click() (isTrusted===false)
        rowBDiv.dispatchEvent(mkT('touchstart', [rowBDiv, proseEl]))
        const armedAfterWidgetPair = !!w.suppress_mouse
        const b = document.createElement('button')
        let scriptedClicks = 0
        b.addEventListener('click', () => { scriptedClicks++ })
        document.body.appendChild(b)
        b.click()
        const stillArmedAfterScripted = !!w.suppress_mouse
        b.remove()
        return { armedAfterProsePinch, armedAfterWidgetPair, scriptedClicks, stillArmedAfterScripted }
      }, wkSpot.off!.proseId)
      expect(wkGuard, `WebKit ${mode}: prose pinch leaves guard off; scripted btn.click() passes while armed`).toEqual({
        armedAfterProsePinch: false,
        armedAfterWidgetPair: true,
        scriptedClicks: 1,
        stillArmedAfterScripted: true,
      })
      // WebKit haptics checks that do not require CDP multi-touch: direct bridge, scripted/keyboard silence, remote update, /_haptics command & mute
      await takeHaptics(page)
      expect(await page.evaluate(() => (window as unknown as { _haptic?: (k: string) => boolean })._haptic?.('light') ?? null), `WebKit ${mode}: _haptic posts when on`).toBe(true)
      expect(await takeHaptics(page), `WebKit ${mode}: direct _haptic posts light`).toEqual(['light'])
      await page.evaluate(() => {
        const b = document.createElement('button')
        b.id = 'wk-haptic-probe'
        b.textContent = 'probe'
        document.body.appendChild(b)
        b.click()
        b.focus()
      })
      await page.keyboard.press('Enter')
      await page.evaluate(() => document.getElementById('wk-haptic-probe')?.remove())
      expect(await takeHaptics(page), `WebKit ${mode}: scripted click and keyboard Enter stay silent`).toEqual([])

      expect(await page.evaluate(() => window._create('/_haptics', { command: true, return_alerts: true }))).toBe('Haptics: on.')
      expect(await page.evaluate(() => window._create('/_haptics off', { command: true, return_alerts: true }))).toBe('Haptics: off.')
      expect(await page.evaluate(() => (window as unknown as { _haptic?: (k: string) => boolean })._haptic?.('light') ?? null)).toBe(false)
      expect(await takeHaptics(page), `WebKit ${mode}: muted _haptic posts nothing`).toEqual([])
      expect(await page.evaluate(() => window._create('/_haptics', { command: true, return_alerts: true }))).toBe('Haptics: off.')
      expect(await page.evaluate(() => window._create('/_haptics bogus', { command: true, return_alerts: true }))).toBe('Use /_haptics, /_haptics on, or /_haptics off.')
      expect(await page.evaluate(() => window._create('/_haptics on', { command: true, return_alerts: true }))).toBe('Haptics: on.')
      expect(await page.evaluate(() => (window as unknown as { _haptic?: (k: string) => boolean })._haptic?.('light') ?? null)).toBe(true)
      expect(await takeHaptics(page), `WebKit ${mode}: unmuted _haptic posts light`).toEqual(['light'])

      // Real remote Firestore deletion stays silent in WebKit too
      const wkRemoteId = await page.evaluate(() => (window._item('#tw_c', true) as unknown as { saved_id?: string } | null)?.saved_id ?? null)
      expect(wkRemoteId).toBeTruthy()
      await takeHaptics(page)
      await firestore().collection('items').doc(wkRemoteId!).delete()
      await expect.poll(() => page.evaluate(() => !!window._item('#tw_c', true)), { timeout: 15_000 }).toBe(false)
      expect(await takeHaptics(page), `WebKit ${mode}: remote Firestore update stays silent`).toEqual([])

      expect(await page.evaluate(() => window._scroller_mode)).toBe(mode)
    }

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    if (cdp) await cdp.detach().catch(() => {})
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
}

test('todoer two-finger swipe in Body layout lets go, restores order, blocks bin actions, and keeps next tap working', async ({ browser, browserName }) => {
  test.setTimeout(180_000)
  await runTodoerTwoFingerRow(browser, browserName, 'body')
})

test('todoer two-finger swipe in Page layout lets go, restores order, blocks bin actions, and keeps next tap working', async ({ browser, browserName }) => {
  test.setTimeout(180_000)
  await runTodoerTwoFingerRow(browser, browserName, 'page')
})
