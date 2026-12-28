import { expect, test, type Page } from '@playwright/test'
import { asUser, mindbox, focusMindbox, savedId, itemText, userSet, visible, createNavigationItems, scrollTop, headerTop, entries, scrollDown, nearTop, expand, focusMindboxInPlace, blur, restoreDone, settled, historyReads } from './editor_helpers.js'
import { firestore, loadAdmin, loadAnonymous, waitForApp } from './helpers.js'

// the editor suite's last rows, on a lane of their own (playwright.config.ts: `editor4`; cut from
// editor.spec.ts on 2026-11-21): a change of the document width, a tag that names no item, a tall item's
// caret, focus rings, a label's <style>, an edit through a layout that moves it, and what a reload and a
// re-ranking add to the history. Serial over the lane's seeded anonymous account, as there: the rows build on
// each other's items (the dangling-tag row's among them) and on the navigation row's, which the first row
// here creates
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

// Shared cancel-honoring timer hold helper for history tests: tracks setTimeout(targetMs) with
// unique IDs, removes cancelled entries on clearTimeout, and releases all surviving callbacks so
// stale callbacks are exercised while unrelated timers (e.g. scroll) are never stranded
const holdTimer = async (page: Page, targetMs = 250) => {
  await page.evaluate(msTarget => {
    const w = window as any
    const realSet = window.setTimeout.bind(window)
    const realClear = window.clearTimeout.bind(window)
    const held = new Map<number, () => void>()
    let nextId = 900_000
    w.__due_hold = held
    w.__due_stats = { scheduled: 0, cleared: 0, fired: 0 }
    ;(window as any).setTimeout = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === msTarget) {
        const id = ++nextId
        w.__due_stats.scheduled++
        held.set(id, () => {
          held.delete(id)
          w.__due_stats.fired++
          cb(...args)
        })
        return id
      }
      return realSet(cb, ms, ...args)
    }
    ;(window as any).clearTimeout = (id?: number) => {
      if (typeof id === 'number' && held.delete(id)) {
        w.__due_stats.cleared++
        return
      }
      realClear(id)
    }
    w.__release_hold = (runSurviving = true) => {
      ;(window as any).setTimeout = realSet
      ;(window as any).clearTimeout = realClear
      const surviving = [...held.values()]
      held.clear()
      if (runSurviving) for (const fn of surviving) fn()
      return { ...w.__due_stats, surviving: surviving.length }
    }
  }, targetMs)
}
const releaseTimer = (page: Page, runSurviving = true) =>
  page.evaluate(
    run =>
      ((window as any).__release_hold?.(run) ?? { scheduled: 0, cleared: 0, fired: 0, surviving: 0 }) as {
        scheduled: number
        cleared: number
        fired: number
        surviving: number
      },
    runSurviving,
  )

// the items of editor.spec.ts's navigation row, which rows of this lane name (#e2e_source, #e2e_target and
// #e2e_target/sub): created first, as that row creates them
test("setup: the navigation row's items, created as editor.spec.ts creates them", async ({ page }) => {
  await createNavigationItems(page)
})

test('a change of the document width scrolls the item the query names back into view: at the layout at the new width and at the one its re-measured heights trigger; a scroll by hand or an Up after the first correction supersedes it; the window expires', async ({ page }) => {
  // the owner (2026-10-11): going full-screen and back lost the position, the reflow moving the items under
  // a scroll position that stays. A layout at a new document width opens a 2 s window in which every layout
  // brings the target back into view (updateItemLayout's scroll, through scrollToTarget: a no-op for a target
  // in view) unless the page was scrolled away from the position the last target scroll left (reflowCorrecting).
  // A page without a target is deferred.
  // THE FIXTURE: a root whose block is four viewport widths high (8000 px at 2000, 6000 at 1500, 4000 at
  // 1000), a middle item of a fixed height, and a short leaf, the query naming the leaf (the pinned items,
  // the root and the middle item list above it). The layout's balancing walk (layoutItems) puts the middle
  // item in the column the root is not in, and the leaf after it stays in that column only while it is at
  // most 450 px above the root's, or fits within 810 px of it (670 px for a short leaf). The middle item's
  // height is 7260 px plus the SPLIT, the root's column base less the other column's height, measured with
  // the root laid out (the seed's pinned items are not balanced: one is tall): at 2000 (the root 8000) the
  // leaf follows the middle item, 7260 < 8670; at 1500 (the root 6000) it goes to the root's column,
  // 7260 > 6670. The layout at a new width still uses the root's height of the old width, so the leaf changes
  // column only at the layout its re-measured height triggers (the reflow re-renders the items, their
  // afterUpdate re-measures, tryLayout runs 250 ms later, held 500 ms past a scroll): at 2000 the second
  // layout takes it from below the 8000 px root to below the middle item, 820 px up; at 1500 from below the
  // middle item to below the 6000 px root, 1180 px up. The root's block is read at every width (the
  // premise), and so is each layout (window.__layoutCount)
  const S = 2000 // two columns of 1000 px (the column's maximum width)
  const N = 1500 // two columns (about 738 px each, measured; one column per 700 px of width)
  await page.setViewportSize({ width: S, height: 900 })
  await loadAdmin(page)
  const names = ['#e2e_reflow', '#e2e_reflow/mid', '#e2e_reflow/mid/leaf'] as const
  const columns = () => page.evaluate(() => document.querySelectorAll('.column:not(.hidden)').length)
  const layouts = () => page.evaluate(() => (window as any).__layoutCount as number)
  const targetTop = () => page.evaluate(() => (document.querySelector('.super-container.target') as HTMLElement).offsetTop)
  // the target in the band a target scroll leaves alone (inScrollBand)
  const inBand = () =>
    page.evaluate(() => {
      const top = (document.querySelector('.super-container.target') as HTMLElement).offsetTop
      return top >= document.body.scrollTop && top <= document.body.scrollTop + visualViewport!.height - 200
    })
  const rootHeight = () =>
    page.evaluate(() => (document.getElementById('super-container-' + window._item('#e2e_reflow', true)!.id) as HTMLElement).offsetHeight)
  // no layout for `ms` (tryLayout's retry is 250 ms, its hold past a scroll 500 ms)
  const quiet = async (ms = 800) => {
    let last = await layouts()
    let since = Date.now()
    await expect
      .poll(
        async () => {
          const count = await layouts()
          if (count != last) [last, since] = [count, Date.now()]
          return Date.now() - since >= ms
        },
        { message: `no layout for ${ms} ms`, timeout: 20_000 }
      )
      .toBe(true)
  }
  // the view resized: the layout at the new width awaited, the root's block following the width (the premise)
  const resize = async (width: number) => {
    const before = await layouts()
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(layouts, { message: `the layout at ${width}`, timeout: 15_000 }).toBeGreaterThan(before)
    const height = await rootHeight()
    expect(height >= 4 * width && height < 4 * width + 300, `the root's block follows the width (${height} at ${width})`).toBe(true)
  }
  // a correction observed: the position at the tag click's destination (the target's top less a quarter of the
  // view, no higher than the header)
  const corrected = (message: string) =>
    expect
      .poll(
        () =>
          page.evaluate(() => {
            const target = document.querySelector('.super-container.target') as HTMLElement
            const destination = Math.max((document.querySelector('.header') as HTMLElement).offsetTop, target.offsetTop - visualViewport!.height / 4)
            return Math.abs(document.body.scrollTop - destination) <= 2
          }),
        { message, timeout: 10_000 }
      )
      .toBe(true)
  // the view resized for the phases that watch the layouts: the count before the resize anchors them (the
  // first layout is before + 1, the second before + 2, whenever each is observed)
  const reflowTo = async (width: number) => {
    const before = await layouts()
    // the 250 ms timers armed from the resize to the watcher's action are HELD (lane_races review 0): the
    // second layout is tryLayout's 250 ms timer, armed by the re-measure right after the first layout, and
    // on a loaded host it fired inside the four frames the watcher waits, so the premise "the second layout
    // not yet run" read one past (three of seven full gates, then twice alone); held, it runs after the
    // action (firstLayout releases it a frame later, the action's scroll event dispatched), where the app's
    // own rule, a layout waits 500 ms past a scroll, orders it as in production. A write the correction's
    // scroll arms is held and released the same way; clearTimeout on a held id drops it, as the real one
    await page.evaluate(() => {
      const w = window as any
      const held: { id: number; cb: (...args: unknown[]) => void; args: unknown[] }[] = (w.__heldTimers = [])
      const setTimeout_ = (w.__setTimeout = window.setTimeout)
      const clearTimeout_ = (w.__clearTimeout = window.clearTimeout)
      // the ids are unique across the row's four holds: a hold that restarted them handed a previous hold's
      // write id to tryLayout, and the next scroll's clearTimeout(historyUpdateTimer), the app's stale id,
      // dropped the held layout for good (layoutPending stuck; the editor lane once, "the second layout after
      // the Up" never came)
      w.__fakeTimerId ??= 1 << 30
      ;(window as any).setTimeout = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        ms == 250 ? (held.push({ id: ++w.__fakeTimerId, cb, args }), w.__fakeTimerId) : setTimeout_(cb, ms, ...args)
      ;(window as any).clearTimeout = (id?: number) => {
        const i = held.findIndex(h => h.id == id)
        i >= 0 ? held.splice(i, 1) : clearTimeout_(id)
      }
    })
    await page.setViewportSize({ width, height: 900 })
    return before
  }
  // THE FIRST LAYOUT, WATCHED FRAME BY FRAME IN THE PAGE: the frame the first layout's correction landed (the
  // position at the destination) or, with the target in the band, the frame of the layout itself; then
  // FOUR FRAMES LATER, once that layout's correction has flushed (a tick and two frames; a scroll inside
  // that gap is still overridden by the first correction, which is admitted whatever position the resize
  // left: a known limit of about 50 ms), the action: a scroll by hand to the top, or an Up (two modifiers,
  // the window handler) with its entry checked. Resolves with the count at the action (the second layout
  // comes about 270 ms after a first layout that scrolled nothing, 500 ms past a correction's scroll: a
  // poll from the test could read the count after it), the target's top at the first layout, and whether
  // the position held across the four frames (the first correction scrolled nothing more)
  const releaseHeld = () =>
    page.evaluate(() => {
      const w = window as any
      if (w.__setTimeout) window.setTimeout = w.__setTimeout
      if (w.__clearTimeout) window.clearTimeout = w.__clearTimeout
      const late = (w.__heldTimers?.splice(0) ?? []) as { cb: (...args: unknown[]) => void; args: unknown[] }[]
      late.forEach(h => h.cb(...h.args))
      return late.length
    })
  const firstLayout = (before: number, action: 'none' | 'hand' | 'up' | 'hold' = 'none') =>
    page.evaluate(
      ({ before, action }) =>
        new Promise<{ count: number; top: number; at: boolean; inBand: boolean; held: boolean; pushed: boolean | null; heldTimers: number }>((resolve, reject) => {
          const w = window as any
          const started = Date.now()
          const tick = () => {
            const target = document.querySelector('.super-container.target') as HTMLElement | null
            if ((w.__layoutCount as number) > before && target) {
              const header = (document.querySelector('.header') as HTMLElement).offsetTop
              const top = target.offsetTop
              const position = document.body.scrollTop
              const at = Math.abs(position - Math.max(header, top - visualViewport!.height / 4)) <= 2
              const inBand = top >= position && top <= position + visualViewport!.height - 200
              if (at || inBand) {
                let frames = 4
                const act = () => {
                  if (--frames > 0) return requestAnimationFrame(act)
                  const held = Math.abs(document.body.scrollTop - position) <= 2
                  const count = w.__layoutCount as number
                  let pushed: boolean | null = null
                  if (action == 'hold') {
                    resolve({ count, top, at, inBand, held, pushed, heldTimers: (w.__heldTimers?.length as number) ?? 0 })
                    return
                  }
                  if (action == 'hand') document.body.scrollTo(0, header)
                  if (action == 'up') {
                    const index = w._history_index as number // the Up's entry is the next index (the entry the row's Back left ahead goes)
                    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', code: 'ArrowUp', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }))
                    pushed = w._history_index == index + 1 && w._history[w._history_index].scrolledToTop === true
                  }
                  // the hold of reflowTo ends a frame later, the action's scroll event dispatched: the wrappers
                  // removed, the held timers run (tryLayout's among them, which re-arms itself past the scroll)
                  requestAnimationFrame(() => {
                    window.setTimeout = w.__setTimeout
                    window.clearTimeout = w.__clearTimeout
                    const late = w.__heldTimers.splice(0) as { cb: (...args: unknown[]) => void; args: unknown[] }[]
                    late.forEach(h => h.cb(...h.args))
                    resolve({ count, top, at, inBand, held, pushed, heldTimers: late.length })
                  })
                }
                requestAnimationFrame(act)
                return
              }
            }
            if (Date.now() - started > 15_000) reject(new Error('no first layout with the target placed'))
            else requestAnimationFrame(tick)
          }
          tick()
        }),
      { before, action }
    )
  // the second layout, the one the re-measured root triggers, awaited inside the window
  const second = async (before: number, message: string) => {
    const t = Date.now()
    await expect.poll(layouts, { message, timeout: 5_000 }).toBeGreaterThanOrEqual(before + 2)
    expect(Date.now() - t, 'the second layout came inside the window').toBeLessThan(2000)
  }
  const rootFollows = async (width: number) => {
    const height = await rootHeight()
    expect(height >= 4 * width && height < 4 * width + 300, `the root's block follows the width (${height} at ${width})`).toBe(true)
  }
  const targeted = (id: string) =>
    expect.poll(() => page.evaluate(id => !!document.querySelector(`.super-container.target #item-${id}`), id), { timeout: 15_000 }).toBe(true)
  await expect.poll(columns, { timeout: 15_000 }).toBe(2)
  // the root first, laid out under its own query to measure the split (its pos is its column's height at its
  // placement, the header's included; the other column's height is its items' pos plus outerHeight)
  await page.evaluate(() => void window._create('#e2e_reflow\n\n<div style="height: 400vw"></div>'))
  await expect.poll(() => savedId(page, '#e2e_reflow'), { timeout: 30_000 }).toBeTruthy()
  const rootId = await page.evaluate(() => window._item('#e2e_reflow', true)!.id)
  await focusMindboxInPlace(page)
  await mindbox(page).fill('#e2e_reflow')
  await targeted(rootId)
  await quiet()
  const split = await page.evaluate(id => {
    const w = window as any
    const root = w.__items.find((item: any) => item.id == id)
    const others = w.__items.slice(0, w.__hideIndex).filter((item: any) => item.column != root.column)
    return root.pos - Math.max(0, ...others.map((item: any) => item.pos + item.outerHeight))
  }, rootId)
  const middle = Math.round(7260 + split)
  await page.evaluate(h => void window._create(`#e2e_reflow/mid\n\n<div style="height: ${h}px"></div>`), middle)
  await page.evaluate(() => void window._create('#e2e_reflow/mid/leaf the leaf'))
  for (const name of names) await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
  const id = await page.evaluate(() => window._item('#e2e_reflow/mid/leaf', true)!.id)
  await focusMindboxInPlace(page)
  await mindbox(page).fill('#e2e_reflow/mid/leaf')
  await targeted(id)
  await quiet()
  expect(await inBand(), "the query's own scroll put the leaf in view").toBe(true)
  await blur(page)
  // the leaf is then REACHED THROUGH BACK (review 4 of scroll_history): its view left for the first one (a
  // new entry: the query is cleared with a target selected) and restored. A restore holds its entry's
  // position through the layouts it causes and no longer, so every correction below is of a restored view
  // (marked as an explicit scroll, which lasts until the query changes, the restore suppressed them all)
  await asUser(page, () => void (window as any).MindBox.clear())
  await expect(mindbox(page)).toHaveValue('')
  await quiet()
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_reflow/mid/leaf')
  await targeted(id)
  await restoreDone(page)
  await quiet()
  expect(await inBand(), 'Back restored the leaf in view').toBe(true)
  // 1. the owner's case, one column: the leaf lies far below the position left (the premise) and the layout
  // at the new width scrolls to its upper middle; the re-measured root moves nothing in one column
  const left1 = await scrollTop(page)
  await resize(1000)
  expect((await targetTop()) - left1, 'the premise: at the position left the leaf would lie below the view').toBeGreaterThan(700)
  await corrected('scrolled to the leaf at one column')
  await quiet()
  expect(await inBand(), 'the leaf in view at one column').toBe(true)
  // 2. two columns of 750: the leaf lands in the root's column at the layout at the new width and stays there
  await resize(N)
  await expect.poll(inBand, { message: 'the leaf in view at two columns of 750' }).toBe(true)
  await quiet()
  // 3. the layout the re-measure triggers: at 2000 the root grows by 2000 px above the leaf, which the layout at
  // the new width keeps in the root's column (the first correction); the re-measured root then sends the
  // leaf to the middle item's column, 820 px up and out of the band at the position the first correction
  // left (the premise); the second layout corrects again, inside the window
  const left3 = await scrollTop(page)
  const before3 = await reflowTo(S)
  const first3 = await firstLayout(before3)
  await rootFollows(S)
  expect([first3.count, first3.at, first3.held], 'the first correction, the second layout not yet run').toEqual([before3 + 1, true, true])
  expect(first3.top - left3, 'the premise: the leaf below the view at the position left').toBeGreaterThan(700)
  await second(before3, 'the layout the re-measured root triggers')
  await expect.poll(targetTop, { message: 'the second layout moved the leaf up, out of the band' }).toBeLessThan(first3.top - 225)
  await expect.poll(inBand, { message: 'the second correction brought the leaf back' }).toBe(true)
  await quiet()
  // 4. a scroll by hand after the layout at the new width supersedes the correction of the second layout: at
  // 1500 the leaf keeps its place at the first layout (the middle item's column, in view, nothing to
  // correct), the page is scrolled to the top four frames after that layout (its correction flushed, a
  // no-op), and the second layout, which moves the leaf to the root's column, leaves the page at the top
  const before4 = await reflowTo(N)
  const first4 = await firstLayout(before4, 'hand')
  await rootFollows(N)
  expect([first4.count, first4.inBand, first4.held], 'the premise: the leaf in view after the first layout, its correction a no-op, the second layout not yet run').toEqual([before4 + 1, true, true])
  await nearTop(page, 'scrolled to the top by hand')
  await second(before4, 'the second layout after the scroll by hand')
  await page.waitForTimeout(300) // the correction's flush (two frames) would have scrolled by now
  await nearTop(page, 'the scroll by hand survives the second layout')
  expect(await inBand(), 'the leaf out of view at the top: the second layout had something to correct').toBe(false)
  // 4b. nested wheel with unchanged root position (alongside the real scroll-away control above): wheeling
  // inside a scrollable code block bumps readerScrollSeq via window capture without moving document.body;
  // unfocused reflowCorrecting keeps the position/expiry rule so the second correction still restores the leaf
  const before4b = await reflowTo(S)
  const first4b = await firstLayout(before4b, 'hold')
  try {
    await rootFollows(S)
    expect([first4b.count, first4b.at, first4b.held], 'nested-wheel premise: first correction landed, second layout held').toEqual([before4b + 1, true, true])
    const box = await page.evaluate(() => {
      const content = document.querySelector<HTMLElement>('.super-container.target .item > .content')!
      const pre = document.createElement('pre')
      pre.id = 'e2e-nested-wheel'
      pre.style.cssText = 'position:absolute;top:0;right:0;width:220px;height:60px;overflow-y:auto;overscroll-behavior:contain;z-index:10;margin:0;padding:4px'
      pre.textContent = Array.from({ length: 24 }, (_, i) => `nested code line ${i + 1}`).join('\n')
      content.style.position = 'relative'
      content.appendChild(pre)
      const r = pre.getBoundingClientRect()
      const w = window as any
      return {
        x: Math.round((r.left + r.right) / 2),
        y: Math.round((r.top + r.bottom) / 2),
        seq: (w._reader_scroll_seq as number) ?? 0,
        bodyTop: document.body.scrollTop,
        preTop: pre.scrollTop,
      }
    })
    await page.mouse.move(box.x, box.y)
    await page.mouse.wheel(0, 80)
    await expect
      .poll(
        () =>
          page.evaluate(
            ([seqBefore, preBefore]) => {
              const pre = document.getElementById('e2e-nested-wheel')
              return (((window as any)._reader_scroll_seq as number) ?? 0) > seqBefore && (pre?.scrollTop ?? 0) > preBefore
            },
            [box.seq, box.preTop] as const,
          ),
        { timeout: 5_000, message: 'nested wheel scrolled code block and bumped readerScrollSeq' },
      )
      .toBe(true)
    const afterWheel = await page.evaluate(() => {
      const pre = document.getElementById('e2e-nested-wheel')
      const res = {
        seq: ((window as any)._reader_scroll_seq as number) ?? 0,
        preTop: pre?.scrollTop ?? 0,
        bodyTop: document.body.scrollTop,
        layouts: (window as any).__layoutCount as number,
      }
      pre?.remove()
      return res
    })
    expect(afterWheel.preTop, 'nested-wheel premise: inner code block scrolled').toBeGreaterThan(box.preTop)
    expect(afterWheel.seq, 'nested-wheel premise: window capture bumped readerScrollSeq').toBeGreaterThan(box.seq)
    expect(Math.abs(afterWheel.bodyTop - box.bodyTop), 'nested-wheel premise: root scrollTop stayed unchanged').toBeLessThanOrEqual(1)
    expect(afterWheel.layouts, 'nested-wheel premise: second layout still held before release').toBe(first4b.count)
  } finally {
    await releaseHeld()
  }
  await second(before4b, 'the second layout after nested wheel')
  await expect.poll(targetTop, { message: 'nested wheel: second layout moved the leaf up, out of the band' }).toBeLessThan(first4b.top - 225)
  await expect.poll(inBand, { message: 'blurred reader keeps second correction after nested wheel with unchanged root position' }).toBe(true)
  await quiet()
  // 4c. withheld flush bookkeeping (Variant A, target unchanged): MindBox focused, leaf already in band on
  // pass 1 -> withhold skips movement alone and still writes reflowScrollTop; wheeling away, blurring, and
  // running an unchanged-target layout inside 2 s must stay at the departed position (an early return leaves
  // reflowScrollTop null and pulls back to the leaf)
  await focusMindboxInPlace(page)
  expect(await inBand(), '4c premise: leaf in band with MindBox focused before resize').toBe(true)
  const before4c = await reflowTo(N)
  const first4c = await firstLayout(before4c, 'hold')
  let departed4c = 0
  try {
    await rootFollows(N)
    expect([first4c.count, first4c.inBand, first4c.held], '4c premise: first layout ran with leaf in band and MindBox focused').toEqual([before4c + 1, true, true])
    const beforeWheel4c = await scrollTop(page)
    await page.mouse.move(400, 400)
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -800)
    await expect
      .poll(async () => beforeWheel4c - (await scrollTop(page)), { timeout: 5_000, message: '4c: real wheel departed upward' })
      .toBeGreaterThanOrEqual(1800)
    expect(await inBand(), '4c premise: leaf out of band after wheel').toBe(false)
    await blur(page)
    departed4c = await scrollTop(page)
    const beforeUnchanged4c = await layouts()
    await page.evaluate(() => (window as any).__layout())
    await expect.poll(layouts, { timeout: 5_000 }).toBeGreaterThan(beforeUnchanged4c)
    await page.waitForTimeout(200)
    expect(Math.abs((await scrollTop(page)) - departed4c), '4c: unchanged-target layout after wheel + blur stays at departed position').toBeLessThanOrEqual(2)
    expect(await inBand(), '4c: did not pull back to leaf when target unchanged').toBe(false)
  } finally {
    await releaseHeld()
  }
  await second(before4c, 'the second layout after 4c wheel + blur')
  await page.waitForTimeout(300)
  expect(Math.abs((await scrollTop(page)) - departed4c), '4c: departed position survives held pass 2').toBeLessThanOrEqual(2)
  expect(await inBand(), '4c: leaf remains out of band after pass 2').toBe(false)
  // 4d. withheld flush bookkeeping (Variant B, target ID unstamped before pass 1, target moves on pass 2):
  // stamp lastScrolledTarget to #e2e_reflow/mid outside the width window, then select stationary leaf in band
  // (mover=false -> lastScrolledTarget stays != leaf.id). On pass 1 with MindBox focused, withhold must still
  // write lastScrolledTarget=leaf.id alongside reflowScrollTop so a wheel + blur before pass 2 moves the leaf
  // stays at the departed position (saving position alone lets moved bypass reflowCorrecting)
  await resize(S)
  await quiet(2200)
  const sourceId = await page.evaluate(() => window._item('#e2e_source', true)!.id)
  const midId = await page.evaluate(() => window._item('#e2e_reflow/mid', true)!.id)
  await focusMindboxInPlace(page)
  await mindbox(page).fill('#e2e_source')
  await targeted(sourceId)
  await quiet(400)
  await focusMindboxInPlace(page)
  await mindbox(page).fill('#e2e_reflow/mid')
  await targeted(midId)
  await quiet(400)
  // Reveal the nested leaf below the tall #e2e_reflow/mid and lay out once while #e2e_reflow/mid is still
  // target so leaf.lastVisible and leaf.lastPos are stamped (leaving lastScrolledTarget === midId).
  if (!(await page.evaluate(leafId => !!document.getElementById('super-container-' + leafId), id))) {
    await expand(page)
  }
  await expect.poll(() => page.evaluate(leafId => !!document.getElementById('super-container-' + leafId), id), { timeout: 10_000 }).toBe(true)
  await page.evaluate(() => (window as any).__layout())
  await quiet(400)
  await focusMindboxInPlace(page)
  await mindbox(page).fill('#e2e_reflow/mid/leaf')
  await targeted(id)
  await quiet(400)
  const leafMoverBefore4d = await page.evaluate(leafId => !!(window as any).__items.find((it: any) => it.id == leafId)?.mover, id)
  expect(leafMoverBefore4d, '4d premise: leaf stationary on select so lastScrolledTarget stayed != leaf.id').toBe(false)
  // Position the leaf in band AFTER fill() (Playwright fill scrolls MindBox into view), then refocus in place.
  await page.evaluate(leafId => {
    const el = document.getElementById('super-container-' + leafId) as HTMLElement
    document.body.scrollTo(0, Math.max(0, el.offsetTop - 200))
  }, id)
  await focusMindboxInPlace(page)
  expect(await inBand(), '4d premise: leaf in band with MindBox focused').toBe(true)
  const before4d = await reflowTo(N)
  const first4d = await firstLayout(before4d, 'hold')
  let departed4d = 0
  try {
    await rootFollows(N)
    expect([first4d.count, first4d.inBand, first4d.held], '4d premise: pass 1 ran with leaf in band and MindBox focused').toEqual([before4d + 1, true, true])
    const beforeWheel4d = await scrollTop(page)
    await page.mouse.move(400, 400)
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -800)
    await expect
      .poll(async () => beforeWheel4d - (await scrollTop(page)), { timeout: 5_000, message: '4d: real wheel departed upward' })
      .toBeGreaterThanOrEqual(1800)
    expect(await inBand(), '4d premise: leaf out of band after wheel').toBe(false)
    await blur(page)
    departed4d = await scrollTop(page)
  } finally {
    await releaseHeld()
  }
  await second(before4d, 'the second layout after 4d wheel + blur (unstamped ID moved)')
  await expect.poll(targetTop, { message: '4d premise: pass 2 moved the leaf up to the root column' }).toBeLessThan(first4d.top - 225)
  const leafMoverOn4d = await page.evaluate(leafId => !!(window as any).__items.find((it: any) => it.id == leafId)?.mover, id)
  expect(leafMoverOn4d, '4d premise: leaf flagged mover on pass 2').toBe(true)
  await page.waitForTimeout(300)
  expect(Math.abs((await scrollTop(page)) - departed4d), '4d: pass 2 move stays at departed position because pass 1 stamped lastScrolledTarget').toBeLessThanOrEqual(2)
  expect(await inBand(), '4d: did not pull back to moved leaf').toBe(false)
  await quiet()
  // 5. an Up (the scroll to the top with a history entry) after the first correction supersedes the second:
  // at 2000 the first layout corrects (the leaf back in the root's column, 2000 px lower), the Up follows four
  // frames after the correction landed, and the second layout leaves the page at the top with the entry Down
  // undoes intact (a settled query sets no explicitScrollQuery, so the Up relies on this)
  const before5 = await reflowTo(S)
  const first5 = await firstLayout(before5, 'up')
  await rootFollows(S)
  expect([first5.count, first5.at, first5.held, first5.pushed], 'the first correction, the second layout not yet run, the Up pushed its entry').toEqual([before5 + 1, true, true, true])
  await nearTop(page, 'the Up scrolled to the top')
  await second(before5, 'the second layout after the Up')
  await page.waitForTimeout(300)
  await nearTop(page, 'the Up survives the second layout')
  expect(await page.evaluate(() => (window as any)._history[(window as any)._history_index].scrolledToTop), 'the entry Down undoes is intact').toBe(true)
  expect(await inBand(), 'the leaf out of view at the top').toBe(false)
  // 6. the window expires: at 1500 both corrections run from the top (the leaf out of view at the first layout,
  // moved up at the second); then, 2 s after the second with no scroll, the middle item's block shrinks to
  // 1000 px (selected inside its .content: the .item's first styled child is the menu placeholder) and its
  // model takes the container's measurement, the one onItemResized reads, so the measurement callback the
  // re-render triggers finds no change and no further layout follows; the layout on demand sends the leaf
  // to the middle item's column, above the position kept: nothing scrolls
  const before6 = await reflowTo(N)
  const first6 = await firstLayout(before6)
  await rootFollows(N)
  expect([first6.count, first6.at, first6.held], 'the first correction at 1500, from the top').toEqual([before6 + 1, true, true])
  await second(before6, 'the second layout at 1500')
  await expect.poll(inBand, { message: 'the second correction at 1500' }).toBe(true)
  const t6 = Date.now()
  await quiet(2200)
  expect(Date.now() - t6, 'the window expired').toBeGreaterThanOrEqual(2000)
  const position6 = await scrollTop(page)
  const shrunk = await page.evaluate(() => {
    const w = window as any
    const mid = w.__items.find((item: any) => item.label == '#e2e_reflow/mid')
    const container = document.getElementById('super-container-' + mid.id)!.querySelector('.container') as HTMLElement
    const block = container.querySelector('.item > .content div[style]') as HTMLElement
    block.style.height = '1000px'
    const measured = container.offsetHeight
    mid.height = measured
    const count = w.__layoutCount as number
    w.__layout()
    return { block: block.offsetHeight, measured, layouts: (w.__layoutCount as number) - count, count: w.__layoutCount as number }
  })
  expect(shrunk.block, 'the middle block shrunk').toBe(1000)
  expect(shrunk.measured >= 1000 && shrunk.measured < 1300, `the container measured with the block (${shrunk.measured})`).toBe(true)
  expect(shrunk.layouts, 'one layout ran').toBe(1)
  await expect.poll(targetTop, { message: 'the layout moved the leaf above the position kept (the premise)' }).toBeLessThan(position6)
  await page.waitForTimeout(300)
  expect(Math.abs((await scrollTop(page)) - position6), 'no correction after the window').toBeLessThanOrEqual(2)
  expect(await layouts(), 'no further layout: the measurement callback found the model consistent').toBe(shrunk.count)
  // the fixture, deleted by its saved ids and the deletions persisted (deleteDoc is fire-and-forget)
  const ids = await Promise.all(names.map(name => savedId(page, name)))
  await page.evaluate(names => names.forEach(name => window._item(name, true)!.delete(false)), [...names])
  for (const doc of ids) await expect.poll(async () => (await firestore().collection('items').doc(doc!).get()).exists, { timeout: 30_000 }).toBe(false)
})

test("a tag that names no item ranks its item up and marks it red where the owner's own text names it, relative or absolute; where only an agent's reply names it, it is dangling and does neither", async ({ page }) => {
  // the owner's report (2026-10-04): a chat child whose reply carried `#//why_each_row`, a sibling no item
  // has, kept surfacing at the top of the list, as if its time were updated: the tag sat in missingTags,
  // which ranks items by their count just before the time and gives them show-more prominence. The split
  // (index.svelte updateMissingTags) is by WHO WROTE THE TOKEN since 2026-11-28 (the owner: a missing
  // `#/child` of their own text should be as a missing `#item`; until then every relative token was
  // dangling by its form): a resolved tag no item carries is DANGLING when only an agent's inert section
  // names it (danglingTags: the faded mark and nothing else) and MISSING when the owner's own text names
  // it, by a relative token or an absolute one (missingTags: the red mark, the error border, the rank)
  await loadAdmin(page)
  const create = async (text: string, name: string) => {
    await page.evaluate(t => void window._create(t), text)
    await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
  }
  await create("#e2e_rankdefs the chat delimiters, as values\n```js\nconst user = ''\nconst agent = (...args) => ''\n```", '#e2e_rankdefs')
  await create('#e2e_rank_c absolute #e2e_missing_rank', '#e2e_rank_c') // the oldest of the four: a missing absolute tag
  await create('#e2e_rank_d sibling #//nowhere_rank_d and #///nope and [a link](#///nolink)', '#e2e_rank_d') // the owner's own relative tag that names no item (a root's sibling: `#nowhere_rank_d`), and two tokens no label resolves, one of them a link's
  await create("#e2e_rank_a #_e2e_rankdefs chat\n<<user>> q\n<<agent('vault/default · run ab12cd34 · 1s')>>\n<!--inert-->\nsee #//nowhere_rank\n<!--/inert-->", '#e2e_rank_a') // older than b: an agent's reply names a sibling no item has
  await create('#e2e_rank_b plain', '#e2e_rank_b') // the newest, nothing missing
  const state = (name: string) =>
    page.evaluate(name => {
      const item = ((window as any).__items as any[]).find(item => item.label == name)!
      return { missing: item.missingTags, dangling: item.danglingTags }
    }, name)
  await expect.poll(() => state('#e2e_rank_a'), { message: "a: an agent's token, dangling, not missing" }).toEqual({ missing: [], dangling: ['#nowhere_rank'] })
  await expect.poll(() => state('#e2e_rank_d'), { message: "d: the owner's relative token, missing" }).toEqual({ missing: ['#nowhere_rank_d'], dangling: [] })
  expect(await state('#e2e_rank_c'), 'c: missing').toEqual({ missing: ['#e2e_missing_rank'], dangling: [] })
  expect(await state('#e2e_rank_b')).toEqual({ missing: [], dangling: [] })
  // the shown order: the missing ones first (promoted over newer items), then by time, b before a. The
  // newest items sit behind the show-more cut while prominent items fill it (c and d are pulled in by
  // their prominence): expand until all four show
  const names = ['#e2e_rank_c', '#e2e_rank_d', '#e2e_rank_b', '#e2e_rank_a']
  const showAll = async () => {
    for (let i = 0; i < 4; i++) {
      const shown = await visible(page)
      if (names.every(n => shown.includes(n)) || !(await page.locator('.toggle.show').count())) return shown
      await expand(page)
    }
    return visible(page)
  }
  const order = await showAll()
  const at = (name: string) => order.indexOf(name)
  expect(names.every(n => at(n) >= 0), `all four shown: ${order.join(' ')}`).toBe(true)
  expect(at('#e2e_rank_c'), 'the missing absolute tag promotes c').toBeLessThan(at('#e2e_rank_b'))
  expect(at('#e2e_rank_d'), "the owner's missing relative tag promotes d").toBeLessThan(at('#e2e_rank_b'))
  expect(at('#e2e_rank_b'), "the agent's dangling tag does not promote a over the newer b").toBeLessThan(at('#e2e_rank_a'))
  // the marks and borders: a's reply shows the faded dangling mark with the token as written (the sibling
  // resolved by the shared resolver to `#nowhere_rank`, as the item's tags are, not to a child of a) and
  // no error border; d's own relative token is a red missing mark with the border, beside the tokens no
  // label resolves, plain and a link's, which stay dangling (there is nothing to go to); c's red missing
  // mark with the border
  const marks = (name: string) =>
    page.evaluate(name => {
      const elem = window._item(name, true)!.elem!
      return {
        marks: [...elem.querySelectorAll('.content mark:not(.label, .hidden)')].map(m => [m.textContent, m.className]),
        error: !!elem.querySelector('.container.error'),
      }
    }, name)
  await expect.poll(() => marks('#e2e_rank_a'), { message: "a's marks" }).toEqual({ marks: [['#//nowhere_rank', 'dangling']], error: false })
  await expect.poll(() => marks('#e2e_rank_d'), { message: "d's marks" }).toEqual({ marks: [['nowhere_rank_d', 'missing'], ['#///nope', 'dangling'], ['a link', 'link dangling']], error: true })
  await expect.poll(() => marks('#e2e_rank_c'), { message: "c's marks" }).toEqual({ marks: [['e2e_missing_rank', 'missing']], error: true })
  // once siblings of those names exist, the tags are carried: the marks go live, nothing dangling or
  // missing, and d's border is gone (its unresolvable token is no error)
  await create('#nowhere_rank now here', '#nowhere_rank')
  await create('#nowhere_rank_d now here', '#nowhere_rank_d')
  await expect.poll(() => state('#e2e_rank_a')).toEqual({ missing: [], dangling: [] })
  await expect.poll(() => state('#e2e_rank_d')).toEqual({ missing: [], dangling: [] })
  await showAll() // the layout re-ran: a and d may sit behind the cut again
  await expect.poll(() => marks('#e2e_rank_a').then(m => m.marks)).toEqual([['nowhere_rank', '']])
  await expect.poll(() => marks('#e2e_rank_d')).toEqual({ marks: [['nowhere_rank_d', ''], ['#///nope', 'dangling'], ['a link', 'link dangling']], error: false })
})

test("ctrl+arrows in a tall item bring the caret's edge into view", async ({ page }) => {
  // the textarea is as tall as its text, so the caret moved to the start or end sits at its top or
  // bottom edge, possibly far outside the viewport: the Ctrl move brings that edge into view (review 0
  // B1 of arrow_edges: a plain scroll, no history entry; the next press is still the edge jump)
  await loadAdmin(page)
  const body = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n\n')
  await page.evaluate(body => void window._create(`#e2e_tall/pad ${body}`), body) // a child of the item, for the page to continue below the editor
  await expect.poll(() => savedId(page, '#e2e_tall/pad'), { timeout: 30_000 }).toBeTruthy()
  await page.evaluate(body => void window._create(`#e2e_tall ${body}`), body)
  await expect.poll(() => savedId(page, '#e2e_tall'), { timeout: 30_000 }).toBeTruthy()
  await userSet(page, '#e2e_tall', { scroll: true })
  const id = await page.evaluate(() => window._item('#e2e_tall', true)!.id)
  await expect.poll(() => page.evaluate(id => !!document.querySelector(`#item-${id} p`), id), { timeout: 15_000 }).toBe(true)
  const paragraph = page.locator(`#item-${id} p`).nth(30)
  await paragraph.scrollIntoViewIfNeeded()
  const box = (await paragraph.boundingBox())!
  await paragraph.click({ position: { x: box.width / 2, y: box.height / 2 } })
  const textarea = page.locator(`#textarea-${id}`)
  await expect(textarea).toBeFocused()
  // the caret in the middle of the text, the textarea's edges both outside the viewport
  const rect = () => page.evaluate(id => {
    const r = document.getElementById(`textarea-${id}`)!.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, height: innerHeight }
  }, id)
  await page.evaluate(id => {
    const t = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
    t.setSelectionRange(Math.floor(t.value.length / 2), Math.floor(t.value.length / 2))
    const r = t.getBoundingClientRect()
    document.body.scrollBy(0, r.top + r.height / 2 - innerHeight / 2) // the middle of the textarea mid-viewport
  }, id)
  const before = await rect()
  expect(before.top < 0 && before.bottom > before.height, 'both edges outside the viewport').toBe(true)
  const [length] = await entries(page)
  await page.keyboard.press('Control+ArrowUp')
  await expect(textarea).toBeFocused()
  // within a pixel: scrollIntoView lands on a fractional scroll position (-0.44 px seen)
  await expect.poll(async () => (await rect()).top, { message: 'the top edge in view' }).toBeGreaterThanOrEqual(-1)
  expect((await rect()).top).toBeLessThan(before.height)
  expect(await page.evaluate(id => (document.getElementById(`textarea-${id}`) as HTMLTextAreaElement).selectionEnd, id)).toBe(0)
  await page.keyboard.press('Control+ArrowDown')
  await expect(textarea).toBeFocused()
  await expect.poll(async () => (await rect()).bottom, { message: 'the bottom edge in view' }).toBeLessThanOrEqual(before.height + 1)
  expect((await rect()).bottom).toBeGreaterThan(0)
  expect(await page.evaluate(id => {
    const t = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
    return t.selectionStart == t.value.length
  }, id)).toBe(true)
  expect((await entries(page))[0], 'plain scrolls: no history entry').toBe(length)
  // the editor left ENTIRELY past a boundary (review 1): below the viewport after a scroll to the top,
  // ⌃↑ brings its top edge back; above the viewport after a scroll to the bottom, ⌃↓ brings its bottom
  // edge back. The child is hidden past hideIndex while editing, so it is shown through the toggle first
  // (the click leaves the editor open; it is refocused in place), which keeps the page scrollable past the editor
  await page.evaluate(top => document.body.scrollTo(0, top), await headerTop(page))
  expect((await rect()).top, 'the editor entirely below the viewport').toBeGreaterThan(before.height)
  await expect(textarea).toBeFocused()
  await page.keyboard.press('Control+ArrowUp')
  await expect.poll(async () => (await rect()).top, { message: 'the top edge back in view' }).toBeLessThan(before.height)
  expect((await rect()).top).toBeGreaterThanOrEqual(-1)
  await page.locator('.toggle.show').first().click()
  await expect
    .poll(() => page.evaluate(() => !!document.querySelector(`#super-container-${window._item('#e2e_tall/pad', true)!.id}`)), { timeout: 15_000 })
    .toBe(true)
  await page.evaluate(id => (document.getElementById(`textarea-${id}`) as HTMLTextAreaElement).focus({ preventScroll: true }), id)
  await expect(textarea).toBeFocused()
  await page.evaluate(() => document.body.scrollTo(0, document.body.scrollHeight))
  expect((await rect()).bottom, 'the editor entirely above the viewport').toBeLessThan(0)
  await page.keyboard.press('Control+ArrowDown')
  await expect.poll(async () => (await rect()).bottom, { message: 'the bottom edge back in view' }).toBeGreaterThan(0)
  expect((await rect()).bottom).toBeLessThanOrEqual(before.height + 1)
  expect((await entries(page))[0], 'still no history entry').toBe(length)
  await page.keyboard.press('Escape') // nothing edited: the editor closes
  await expect(textarea).toBeHidden()
})

test('no link on the page shows a focus ring', async ({ page }) => {
  // the ring showed on a link after the window returned from another app (the owner, 2026-09-29);
  // the rule is the page's, so an ordinary link of an item and one outside every item lose it alike
  await loadAdmin(page)
  await page.evaluate(() => void window._create('#e2e_link_ring see [the proposal](https://example.com/proposal)'))
  await expect.poll(() => savedId(page, '#e2e_link_ring'), { timeout: 30_000 }).toBeTruthy()
  await userSet(page, '#e2e_link_ring', { scroll: true })
  await expect.poll(() => page.evaluate(() => !!window._item('#e2e_link_ring', true)?.elem?.querySelector('a[href*="example.com"]')), { timeout: 15_000 }).toBe(true)
  const rings = await page.evaluate(() => {
    const ring = (a: HTMLAnchorElement) => {
      a.focus()
      return [document.activeElement === a, getComputedStyle(a).outlineStyle]
    }
    const inItem = window._item('#e2e_link_ring', true)!.elem!.querySelector('a[href*="example.com"]') as HTMLAnchorElement
    const outside = document.body.appendChild(Object.assign(document.createElement('a'), { href: 'https://example.com/outside', textContent: 'outside' }))
    const result = { inItem: ring(inItem), outside: ring(outside) }
    outside.remove()
    return result
  })
  expect(rings).toEqual({ inItem: [true, 'none'], outside: [true, 'none'] })
})

test('a <style> after the label keeps the header minimal and applies as item-specific css; visible html after the label does not', async ({ page }) => {
  // item-specific css lives in a <style> whose #item the renderer rewrites to the element's id
  // (Item.svelte); html BEFORE the label is moved off the label line into its own block, so the
  // place for it is after the label on the first line, where it has no box and must not unset
  // headerMinimal, which the #chat styles float a chat's role header beside (the owner,
  // 2026-10-10: the header dropped a line whenever a chat carried such a style)
  await loadAdmin(page)
  await page.evaluate(() =>
    window._create(
      ['#e2e_hdr_style <style> #item .e2e_hdr_probe { color: rgb(1, 2, 3) } </style>', 'body <span class="e2e_hdr_probe">probe</span>'].join('\n')
    )
  )
  await page.evaluate(() => void window._create('#e2e_hdr_span <span>after</span>'))
  await expect.poll(() => savedId(page, '#e2e_hdr_style'), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => savedId(page, '#e2e_hdr_span'), { timeout: 30_000 }).toBeTruthy()
  await page.evaluate(() => void (location.hash = '#e2e_hdr_style')) // bring it up so it renders
  const probe = page.locator('.e2e_hdr_probe')
  await expect(probe).toBeVisible({ timeout: 30_000 })
  await expect(probe, 'the style applies to the item').toHaveCSS('color', 'rgb(1, 2, 3)')
  const elemId = (name: string) => page.evaluate(name => window._item(name, true)?.id ?? null, name) // the element id is the item's id
  await expect(page.locator(`#item-${await elemId('#e2e_hdr_style')}`)).toHaveClass(/\bheaderMinimal\b/)
  await page.evaluate(() => void (location.hash = '#e2e_hdr_span'))
  const span = page.locator(`#item-${await elemId('#e2e_hdr_span')}`)
  await expect(span).toBeVisible({ timeout: 30_000 })
  await expect(span, 'visible html after the label is not minimal').not.toHaveClass(/\bheaderMinimal\b/)
})

test('an item being edited keeps its unsaved text, its selection and its focus through a layout that moves it to another column, in both directions; the save carries the text', async ({ page }) => {
  // the owner (2026-10-13): "sometimes when i'm editing an item and haven't saved yet and there is a layout
  // event and items move around, the text in the item gets reverted to the saved text as if the unsaved
  // edits were lost. i can recover the unsaved edits by hitting close button and then choosing cancel when
  // prompted about unsaved edits". The items render per column (index.svelte: a keyed each over the items
  // inside a block per column), and a keyed each cannot move a component between two blocks: an item a
  // layout moves to another column is destroyed in one block and created in the other, its Item and
  // Editor with it, and the new textarea seeded from the SAVED text prop (the draft lived on in
  // item.editorText, bound to the model, which the close button's Cancel assigned back to item.text: the
  // recovery). Now the Editor stashes its textarea's state at its destroy (editorStates in Editor.svelte)
  // and the Editor created in its place resumes it (the Item created while editing asks for it, and the
  // entry's draft is the model's): the value and the selection with its direction, read at the destroy
  // from the DETACHED element (which keeps them), and the focus, the destroyed editor's own, which its
  // removal blur (fired while the element is still connected in Chromium) settles a microtask later.
  // THE FIXTURE: a root with a 1200 px block and a short leaf, the query naming the leaf (the root lists
  // above it): at two columns the root fills column 0 past the balancing threshold (layoutItems: half a
  // screen height over the other column), so the leaf opens column 1; at one column every item is in
  // column 0. The viewport crosses the two-column threshold (700 px a column) both ways.
  await page.setViewportSize({ width: 1600, height: 900 }) // floor(1600 / 700) = 2 columns
  await loadAdmin(page)
  await page.evaluate(() => void window._create('#e2e_remount\n\n<div style="height: 1200px"></div>'))
  await page.evaluate(() => void window._create('#e2e_remount/leaf draft survives'))
  await focusMindbox(page)
  await mindbox(page).pressSequentially('#e2e_remount/leaf')
  await expect.poll(() => page.evaluate(() => !!window._item('#e2e_remount/leaf', true)?.elem), { timeout: 10_000 }).toBe(true)
  const id = await page.evaluate(() => window._item('#e2e_remount/leaf')!.id)
  const textarea = page.locator(`#textarea-${id}`)
  const column = () => page.evaluate(id => window.__items.find(item => item.id == id)!.column as number, id)
  const columns = () => page.evaluate(() => document.querySelectorAll('.column:not(.hidden)').length)
  // the textarea's state, the value ZWSP-insensitive as the suite compares; `fresh` tells an element a
  // remount created from the one stamped before (the locator resolves to whichever is in the document)
  const state = () =>
    textarea.evaluate((t: HTMLTextAreaElement) => ({
      value: t.value.replaceAll('​', ''),
      start: t.selectionStart,
      end: t.selectionEnd,
      direction: t.selectionDirection,
      focused: document.activeElement === t,
      fresh: !(t as any).__stamped,
    }))
  const stamp = () => textarea.evaluate((t: HTMLTextAreaElement) => void ((t as any).__stamped = true))
  // the delimiter marks that the editor's backdrop shows for the caret
  const marks = () => textarea.evaluate((t: HTMLTextAreaElement) => [...t.closest('.editor')!.querySelectorAll('.backdrop span.highlight')].map(span => [span.className, span.textContent]))
  expect(await columns()).toBe(2)
  expect(await column(), 'the leaf opens column 1 at two columns (the premise)').toBe(1)
  // the live item's paragraph (the measuring column is hidden), clicked at its center, past its label tag
  // (a tag navigates); the click auto-waits, since the item re-renders after the save below and an explicit
  // box read null for a moment in the lane
  const paragraph = page.locator(`.column:not(.hidden) #item-${id} p`).first()
  const clickParagraph = () => paragraph.click()
  await clickParagraph()
  await expect(textarea).toBeFocused()
  await stamp()
  await textarea.press('ControlOrMeta+a')
  // (the draft ends with an opening bracket: with the caret after it the editor marks it, and with a
  // selection it marks nothing. The editor that a remount creates draws its text before the selection
  // is back, the caret then at the text's end: its marks must be the selection's, none, and they were
  // that bracket's, the code review of 2026-11-28 of the editor's highlight pass)
  await textarea.pressSequentially('#e2e_remount/leaf draft survives typed (')
  await expect.poll(marks, { message: 'the caret after the trailing bracket marks it' }).toEqual([['highlight unmatched', '(']])
  for (let i = 0; i < 3; i++) await textarea.press('Shift+ArrowLeft') // a backward selection over "d ("
  await expect.poll(marks, { message: 'a selection: no marks' }).toEqual([])
  const typed = await state()
  expect(typed).toEqual({ value: '#e2e_remount/leaf draft survives typed (', start: 37, end: 40, direction: 'backward', focused: true, fresh: false })
  for (const [width, count, target] of [
    [900, 1, 0],
    [1600, 2, 1],
  ] as const) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(columns, { message: `${count} column(s) at ${width}`, timeout: 15_000 }).toBe(count)
    await expect.poll(column, { message: `the leaf moved to column ${target} at ${width}`, timeout: 15_000 }).toBe(target)
    await expect.poll(state, { message: `the editor's state at ${width}`, timeout: 5_000 }).toEqual({ ...typed, fresh: true })
    await expect.poll(marks, { message: `the new editor's marks at ${width} are the selection's: none` }).toEqual([])
    await stamp()
  }
  // THE MARKS OF AN EDITOR CREATED ANEW ARE THOSE OF THE SELECTION IT PUTS BACK, also where no event
  // of the selection's repairs them: with the caret at the text's start, which is where the new
  // Item's own selection begins (0, 0), so that the event tells nothing new; and in an editor without
  // the focus (the focus in the box), which hears no such event at all. The new editor used to draw
  // before it put the selection back, the caret then at the text's end: the trailing bracket's mark
  await textarea.evaluate((t: HTMLTextAreaElement) => t.setSelectionRange(0, 0))
  await expect.poll(state).toMatchObject({ start: 0, end: 0, focused: true })
  for (const [width, count, target, focused] of [
    [900, 1, 0, true],
    [1600, 2, 1, false],
  ] as const) {
    if (!focused) await focusMindbox(page)
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(columns, { message: `${count} column(s) at ${width}`, timeout: 15_000 }).toBe(count)
    await expect.poll(column, { message: `the leaf moved to column ${target} at ${width}`, timeout: 15_000 }).toBe(target)
    await expect
      .poll(state, { message: `the editor's state at ${width}, the caret at the start`, timeout: 5_000 })
      .toEqual({ ...typed, start: 0, end: 0, direction: expect.any(String), focused, fresh: true })
    expect(await marks(), `the new editor at ${width} has no mark of the text's end`).toEqual([])
    await stamp()
  }
  // (back in the editor, with the selection that the rest of the row goes on from)
  await textarea.evaluate((t: HTMLTextAreaElement) => (t.focus(), t.setSelectionRange(37, 40, 'backward')))
  await expect.poll(state).toEqual(typed)
  await page.keyboard.press('Shift+Enter') // save
  await expect(textarea).toBeHidden()
  const saved = '#e2e_remount/leaf draft survives typed ('
  await expect.poll(() => itemText(page, '#e2e_remount/leaf')).toBe(saved)
  // the save persisted before the discard below: a cancel while the item is still saving discards without
  // the prompt (onItemEditing), which the lane's load made ordinary
  await expect
    .poll(
      () =>
        page.evaluate(id => {
          const item = window.__items.find(item => item.id == id)!
          return !item.saving && item.savedText
        }, id),
      { timeout: 30_000 }
    )
    .toBe(saved)
  // a later session of the Item the remount created does not resume the entry the saved session's end
  // wrote (the Item withdraws the resume at that end; review 1: kept for the Item's life, it brought the
  // entry back at every later edit): a re-edit opens on a fresh element at the Item's retained selection
  // (pre-existing: a click sets no caret), a suffix is typed from a collapsed caret and discarded, and the
  // next re-edit shows the SAVED text with a collapsed caret, not the entry's draft and backward range
  await clickParagraph()
  await expect(textarea).toBeFocused()
  await expect.poll(state).toEqual({ value: saved, start: 37, end: 40, direction: expect.any(String), focused: true, fresh: true })
  await stamp()
  await textarea.press('ArrowRight') // collapses the selection to its end (End scrolls on a Mac)
  await textarea.pressSequentially(' discarded')
  await page.keyboard.press('Escape')
  await expect(page.getByText(/Discard unsaved changes to #e2e_remount\/leaf/)).toBeVisible()
  await page.locator('.modal .button.confirm', { hasText: 'Discard' }).click()
  await expect(textarea).toBeHidden()
  await expect.poll(() => itemText(page, '#e2e_remount/leaf')).toBe(saved)
  await clickParagraph()
  await expect(textarea).toBeFocused()
  await expect.poll(state, { message: 'the re-edit after the discard' }).toEqual({ value: saved, start: 40, end: 40, direction: expect.any(String), focused: true, fresh: true })
  expect((await state()).direction, 'not the entry\'s backward range').not.toBe('backward')
  await page.keyboard.press('Escape') // nothing to discard
  await expect(textarea).toBeHidden()
  // the fixture, deleted by its saved ids and the deletions persisted (deleteDoc is fire-and-forget)
  const names = ['#e2e_remount', '#e2e_remount/leaf']
  for (const name of names) await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
  const ids = await Promise.all(names.map(name => savedId(page, name)))
  await page.evaluate(names => names.forEach(name => window._item(name, true)!.delete(false)), names)
  for (const doc of ids) await expect.poll(async () => (await firestore().collection('items').doc(doc!).get()).exists, { timeout: 30_000 }).toBe(false)
})

// A RELOAD ON A FINAL KEPT ENTRY OF THE FULL LIST ADDS NO HISTORY ENTRY (the owner, 2026-11-18: "a reload w/o a
// query seems to add a (duplicate, no-op) step"). A launch on the entry the browser kept for it compares the
// order it loads with the one the entry recorded, and after most sessions the two differ: the session's soft
// touches are gone after a reload, and an item changed since ranks by its new time. On a FINAL entry of the
// empty query (a launch's first view, a click on the tag the query names) the launch pushed its first view after
// it, a second entry of the same list, and dropped the entries ahead. It takes that entry over now, replaced
// where it is by the view it loads (`launch` in index.svelte's onEditorChange); a re-ranking within the session
// is a new entry as before, except on the launch's own first view, whose entry it is written over (`first`).
// the browser's list of positions by key, the one it is on and what the entry there holds
const places = (page: Page) =>
  page.evaluate(() => {
    const nav = (window as any).navigation
    const { index, run, editorText, final, orderHash } = history.state
    return { keys: nav.entries().map((e: any) => e.key) as string[], at: nav.currentEntry.key as string, state: { index, run, editorText, final, orderHash } }
  })
// the order of the items as the page ranks them now, as an entry records it
const orderShown = (page: Page) => page.evaluate(() => (window as any)._hash((window as any).__items.map((item: any) => item.id).join()) as string)
// a typed query's entry, then a tag click's from its item (final), over the navigation row's items, each at a position of its own
const typedThenTag = async (page: Page, { recorded, place }: ReturnType<typeof historyReads>) => {
  await focusMindbox(page)
  await mindbox(page).pressSequentially('#e2e_source')
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).toBe('#e2e_source')
  await expect.poll(() => page.evaluate(() => !!window._item('#e2e_source')!.elem)).toBe(true)
  await blur(page)
  await place(40)
  const sourceId = await page.evaluate(() => window._item('#e2e_source')!.id)
  const tag = page.locator(`#item-${sourceId} mark[title="#e2e_target"]`)
  await tag.scrollIntoViewIfNeeded()
  await recorded()
  await tag.click()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  return place(80)
}

// The kept entry is a real one in the middle of the browser's list: a final entry of the empty query (a click
// on the tag the query names), a tag's entry behind it and a query's ahead. What the reload finds different is
// installed by the row, a STALE ORDER on that entry (what any change of the notebook since the entry was
// written leaves), in the same browser turn as the reload, so that nothing of the page's can write the entry in
// between; the row's listener notes at `pagehide` that the entry still held it, and the baseline is read in
// that turn. (From the dropped change of 2026-11-18, run noop_entries, whose first shape of the row rewrote an
// item behind an offline page: the page took the change before the reload in one run of six, review 9 of
// scroll_history. A change that arrives from another client is the next row's.)
test('a reload on a kept first view whose order differs adds no history entry: the entry is taken over where it is by the view loaded, the entry ahead is kept and Back goes where it went before the reload', async ({ page }) => {
  const reads = historyReads(page)
  const { recorded, place, shows } = reads

  await loadAdmin(page)
  const top = await headerTop(page)
  await typedThenTag(page, reads)
  // the first view again, in a final entry of its own: a click on the tag the query names, on its own item
  const targetId = await page.evaluate(() => window._item('#e2e_target')!.id)
  const label = page.locator(`#item-${targetId} mark[title="#e2e_target"]`).first()
  await label.scrollIntoViewIfNeeded()
  await recorded()
  const atTag = await scrollTop(page)
  await label.click()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  // an entry ahead of it, left at a position of its own: a query set from a blurred box; then Back
  await blur(page)
  await userSet(page, '#e2e_source')
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  const atAhead = await place(60)
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  await settled(page)

  // the stale order and the reload in ONE turn, the baseline read in it (kept across the reload with the
  // order the entry held when the page went away)
  const read = () => {
    const nav = (window as any).navigation
    const { index, run, editorText, final, orderHash } = history.state
    return { keys: nav.entries().map((e: any) => e.key) as string[], at: nav.currentEntry.key as string, state: { index, run, editorText, final }, orderHash: orderHash as string }
  }
  await page
    .evaluate(read => {
      sessionStorage.setItem('e2e_kept_before', JSON.stringify(new Function(`return (${read})()`)()))
      window.addEventListener('pagehide', () => sessionStorage.setItem('e2e_kept_order', String(history.state?.orderHash)))
      history.replaceState({ ...history.state, orderHash: 'stale' }, '')
      location.reload()
    }, read.toString())
    .catch(() => undefined) // (the turn's result can be lost to the navigation it starts: the two notes below say that it ran)
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('e2e_kept_order')).catch(() => null), { message: 'premise: the page went away with the stale order on its entry', timeout: 30_000 }).toBe('stale')
  await waitForApp(page)
  const before = JSON.parse((await page.evaluate(() => sessionStorage.getItem('e2e_kept_before')))!) as ReturnType<typeof read>
  expect(before.state, 'premise: a final entry of the empty query').toMatchObject({ editorText: '', final: true })
  expect(before.keys.indexOf(before.at), 'premise: one entry ahead of it').toBe(before.keys.length - 2)
  expect(before.keys.length, 'premise: and entries behind it').toBeGreaterThan(3)

  // THE RELOAD ADDED NOTHING: the same positions, the browser on the same one, the entry its own (index, run,
  // query, final), and its order the one loaded
  await shows('', top, 'the reloaded page shows the first view at the header')
  await settled(page)
  const after = await page.evaluate(read => new Function(`return (${read})()`)() as any, read.toString())
  expect({ keys: after.keys, at: after.at, state: after.state }, 'a reload on a kept first view of another order: no entry added, the entry where and what it was').toEqual({ keys: before.keys, at: before.at, state: before.state })
  expect([after.orderHash, before.orderHash == 'stale'], 'the entry holds the order loaded (the baseline held its own)').toEqual([await orderShown(page), false])

  // both neighbours as before the reload: Forward onto the entry ahead (a push would have dropped it), Back
  // from the first view onto the tag's entry, at its position
  await recorded()
  await page.goForward()
  await shows('#e2e_source', atAhead, 'Forward onto the entry ahead of the first view')
  await page.goBack()
  await shows('', top, 'Back to the first view')
  await page.goBack()
  await shows('#e2e_target ', atTag, 'Back from the first view, as before the reload')
})

// A CHANGE FROM ANOTHER CLIENT changes the list's order, a re-ranking within the session that no user action
// triggered. On the LAUNCH'S OWN first view (the entry the launch wrote or took over) it is written over that
// entry, which stays final, since the first change of 2026-11-19 (`first` in index.svelte's onEditorChange): until
// then it pushed an entry there, and an order change as a page started left a second entry of the same query after
// that reload (the next row). On a final first view that is NOT the launch's (the full list reached by a click on
// the tag the query names) it was a new entry of the same query until the second change of that day, which writes
// every change that is not the user's over the entry the browser is on (the row after the next). And the owner's
// case of 2026-11-18 without an installed order: Back onto the first view, whose entry holds the order from before
// a change made while the browser was on the entry ahead, and a reload there, which loads the change's order: no
// entry added, the entry ahead stays (the launch takes the entry over), and it still does after a further change,
// which the reloaded page writes over its own entry (a push dropped it). The item changed is the one ranked last
// among the unpinned (a new time, its text as it was): it moves up, so the order changes wherever it is shown
test("a change from another client is written over a final first view, the launch's own, which keeps its mark of Up and its narration's choice, and another one; a reload on the first view that Back left it on adds none, and the entry ahead stays, through a change after the reload too; a list opened again at the launch entry's index too", async ({ page }) => {
  const reads = historyReads(page)
  const { recorded, place, shows } = reads
  await loadAdmin(page)
  const top = await headerTop(page)
  await shows('', top, 'the first view at the header')
  await recorded()
  const change = async () => {
    const saved = await page.evaluate(() => [...(window as any).__items].reverse().find((item: any) => !item.pinned && !item.log && item.savedId).savedId as string)
    await firestore().collection('items').doc(saved).update({ time: Date.now() })
  }
  // on a final first view, the launch's own or another: the entry where it was, final, of the order the change gave
  const changedInPlace = async (message: string) => {
    const before = await places(page)
    await change()
    await expect.poll(async () => (await places(page)).state.orderHash, { message: `${message}: the change re-ranked the page`, timeout: 30_000 }).not.toBe(before.state.orderHash)
    await settled(page)
    expect(await places(page), `${message}: no entry added, the entry updated where it is and still final`).toEqual({ ...before, state: { ...before.state, orderHash: await orderShown(page) } })
  }

  // THE LAUNCH'S ENTRY WITH WHAT IS ITS OWN TO KEEP (review 0 of reload_rerank, B3): an entry that Up made,
  // whose mark is what lets Down undo the Up, and which holds a narration's choice that is not the page's
  // live one (`intro`: the lane's page does not narrate, so its live value is false, and the row installs
  // `true` on the entry in the turn of the reload; entry 0 always holds true, this one is entry 1), reloaded
  // on with its order unchanged: the launch writes nothing and leaves both. A re-ranking written over the
  // entry wrote the page's whole view until that review: the mark gone, the live choice saved over the entry's
  const below = await scrollDown(page)
  await recorded()
  await blur(page)
  await page.keyboard.press('Control+Meta+ArrowUp')
  await nearTop(page, 'Up: the top of the page, in an entry of its own')
  await recorded()
  await page
    .evaluate(() => {
      window.addEventListener('pagehide', () => sessionStorage.setItem('e2e_up_left', String(history.state?.scrolledToTop)))
      history.replaceState({ ...history.state, intro: true }, '')
      location.reload()
    })
    .catch(() => undefined) // (the turn's result can be lost to the navigation it starts)
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('e2e_up_left')).catch(() => null), { message: "premise: the page went away on Up's entry", timeout: 30_000 }).toBe('true')
  await waitForApp(page)
  await shows('', top, 'the reloaded page shows the first view at the header')
  await settled(page)
  await recorded()
  const own = () => page.evaluate(() => (({ scrolledToTop, intro, final, editorText }) => ({ scrolledToTop, intro, final, editorText }))(history.state))
  const marked = await own()
  expect(marked, "premise: a reload that changes nothing leaves Up's entry as it was: its mark, its narration's choice, final").toEqual({ scrolledToTop: true, intro: true, final: true, editorText: '' })
  expect((await places(page)).state.index, 'premise: and it is not entry 0, which always holds the intro').toBeGreaterThan(0)

  // a change on the launch's first view is written over its entry, which keeps what is its own
  await changedInPlace("a change from another client on the launch's first view")
  expect(await own(), "the launch's entry keeps its mark of Up and its narration's choice through the re-ranking written over it").toEqual(marked)
  // so Down still undoes the Up, once the session knows the entry below (a reloaded session holds the entry
  // it was reloaded on alone): a visit, then Down from the top is Back to the position Up left
  await page.goBack()
  await shows('', below, 'Back onto the view Up left, where it was left')
  await page.goForward()
  await shows('', top, "Forward onto Up's entry")
  await recorded()
  await blur(page)
  await page.keyboard.press('Control+Meta+ArrowDown')
  await shows('', below, 'Down undoes the Up: Back to the position it left')
  await recorded()

  // a first view that is not the launch's, final too (a click on the tag the query names): a change there is
  // written over it as well (until the second change of 2026-11-19: a new entry). Then an entry ahead of it (a
  // query set from a blurred box), a change while the browser is on that one, and Back onto the first view
  await typedThenTag(page, reads)
  const targetId = await page.evaluate(() => window._item('#e2e_target')!.id)
  const label = page.locator(`#item-${targetId} mark[title="#e2e_target"]`).first()
  await label.scrollIntoViewIfNeeded()
  await recorded()
  await label.click()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  const list = await places(page)
  expect(list.state, "premise: a first view that is not the launch's, final").toMatchObject({ editorText: '', final: true })
  await changedInPlace("a change from another client on a first view that is not the launch's")
  await recorded()
  const atList = await scrollTop(page)
  await blur(page)
  await userSet(page, '#e2e_source')
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  await place(60)
  const ahead = await places(page)
  await change()
  await expect.poll(async () => (await places(page)).state.orderHash, { message: 'the change re-ranked the entry ahead', timeout: 30_000 }).not.toBe(ahead.state.orderHash)
  await page.goBack()
  await shows('', atList, 'Back onto the first view')
  await recorded()
  const kept = await places(page)
  expect({ keys: kept.keys, state: { ...kept.state, orderHash: undefined } }, 'premise: the first view as it was, the entry ahead of it').toEqual({ keys: ahead.keys, state: { ...list.state, orderHash: undefined } })
  expect(kept.state.orderHash, 'premise: the entry holds the order from before the change').not.toBe(await orderShown(page))

  // the reload: no entry added, the entry where and what it was, of the order loaded; the entry ahead
  await page.reload()
  await waitForApp(page)
  await shows('', top, 'the reloaded page shows the first view at the header')
  await settled(page)
  const reloaded = await places(page)
  expect({ ...reloaded, state: { ...reloaded.state, orderHash: kept.state.orderHash } }, 'a reload on the first view: no entry added, the entry where and what it was').toEqual(kept)
  expect(reloaded.state.orderHash, 'the entry holds the order loaded').toBe(await orderShown(page))
  await recorded()

  // the entry is the reloaded page's own first view now: a change is written over it, and the entry ahead stays
  await changedInPlace('a change from another client after the reload')
  await recorded()
  await page.goForward()
  await expect(mindbox(page), 'Forward onto the entry ahead from before the reload').toHaveValue('#e2e_source')
  expect((await places(page)).at, 'the entry ahead, kept').toBe(ahead.at)
  await page.goBack()
  await shows('', top, 'Back onto the first view again')

  // A NEW BRANCH (review 0 of reload_rerank, B1): Back onto the tag's view and a click on the tag's own label
  // open the full list again, in a new final entry at the launch entry's index and in its run (another position
  // of the browser's: its key). A change there is written over it as over any final entry since the second change
  // of 2026-11-19 (until then a new entry after it); that the list is not the launch's (`first`) is told by the
  // user's own re-ranking there, a step: at the end of this row
  await recorded()
  const launched = await places(page)
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  await restoreDone(page)
  await label.scrollIntoViewIfNeeded()
  await recorded()
  await label.click()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  const reopened = await places(page)
  expect(
    [reopened.state.run, reopened.state.index, reopened.state.editorText, reopened.state.final, reopened.at == launched.at],
    "the list opened again: the launch entry's run and index, the empty query, final, at another position of the browser's"
  ).toEqual([launched.state.run, launched.state.index, '', true, false])
  await changedInPlace('a change from another client on the list opened again')
  // and the user's own re-ordering there is a step: the list opened again is not the launch's, whose user's
  // re-ordering is written over it (`first`: the mark is cleared by the push that opened this list)
  await moveUp(page)
  const moved = await places(page)
  expect([moved.keys.indexOf(moved.at), moved.state.editorText, moved.state.final], "the user's re-ordering on the list opened again: a new entry right after it").toEqual([moved.keys.indexOf(reopened.at) + 1, '', false])



  // BACK BEFORE FLUSH THEN FORWARD (fold + position), UP/DOWN, AND ONE-STEP RESET while a remote reorder is pending
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
  await restoreDone(page)
  await expand(page)
  const expandedHide = await page.evaluate(() => (window as any).__hideIndex as number)
  const oldTailId = await page.evaluate((n: number) => (window as any).__items[n - 1]?.id as string, expandedHide)
  await recorded()
  const atExpanded = await place(120)
  expect(await page.evaluate(() => [history.state.hideIndex, history.state.scrollPosition]), 'premise: fold and scroll recorded before remote reorder').toEqual([expandedHide, atExpanded])
  const promotedBefore = await page.evaluate((n: number) => {
    const items = (window as any).__items as any[]
    const rev = [...items].reverse().findIndex((item: any) => !item.pinned && !item.log && item.savedId)
    const idx = rev < 0 ? -1 : items.length - 1 - rev
    return { id: idx >= 0 ? (items[idx].id as string) : '', index: idx, outsideFold: idx >= n }
  }, expandedHide)
  expect(promotedBefore.outsideFold, 'premise: chosen remote item starts outside the expanded fold').toBe(true)
  const shownBeforeBack = await orderShown(page)
  const nativeBeforeBack = await page.evaluate(() => history.state.orderHash as string)
  await holdTimer(page, 250)
  let backReleased = false
  try {
    await change()
    await expect.poll(async () => (await orderShown(page)) !== shownBeforeBack && (await page.evaluate(() => ((window as any).__due_hold?.size ?? 0) > 0)), { message: 'remote reorder armed held 250 ms timer before Back', timeout: 15_000 }).toBe(true)
    const beforeBack = await page.evaluate(
      ([promoId, tailId, n]) => {
        const w = window as any
        const items = w.__items as any[]
        const sess = w._history[w._history_index]
        return {
          promotedIndex: items.findIndex((item: any) => item.id === promoId),
          shownHide: w.__hideIndex as number,
          tailAtN: items[n]?.id === tailId,
          nativeHash: history.state.orderHash as string,
          nativeHide: history.state.hideIndex as number,
          sessionHash: sess?.orderHash as string,
          sessionHide: sess?.hideIndex as number,
        }
      },
      [promotedBefore.id, oldTailId, expandedHide] as const,
    )
    expect(beforeBack.promotedIndex, 'before Back: chosen item entered the visible list').toBeGreaterThanOrEqual(0)
    expect(beforeBack.promotedIndex, 'before Back: chosen item promoted inside expanded fold').toBeLessThan(expandedHide)
    expect(
      {
        shownHide: beforeBack.shownHide,
        tailAtN: beforeBack.tailAtN,
        nativeHash: beforeBack.nativeHash,
        nativeHide: beforeBack.nativeHide,
        sessionHash: beforeBack.sessionHash,
        sessionHide: beforeBack.sessionHide,
      },
      'before Back: fold grew to N+1 keeping old tail at index N while native and session bases stayed unmodified',
    ).toEqual({
      shownHide: expandedHide + 1,
      tailAtN: true,
      nativeHash: nativeBeforeBack,
      nativeHide: expandedHide,
      sessionHash: nativeBeforeBack,
      sessionHide: expandedHide,
    })
    await page.goBack()
    await expect(mindbox(page), 'Back before pending flush reaches tag view').toHaveValue('#e2e_target ')
    await restoreDone(page)
    // Release surviving callbacks right while on the Back destination: cancellation must have
    // cleared the departed pending-history timer, and any surviving callbacks must leave destination intact
    const backHold = await releaseTimer(page, true)
    backReleased = true
    expect(backHold.cleared, 'Back cancelled the departed pending-history timer').toBeGreaterThanOrEqual(1)
  } finally {
    if (!backReleased) await releaseTimer(page, true)
  }
  expect(await page.evaluate(() => history.state.editorText), 'stale pending reorder did not overwrite Back destination').toBe('#e2e_target ')
  await page.evaluate(() => {
    const w = window as any
    w.__forward_pop_hide = undefined
    window.addEventListener(
      'popstate',
      () => {
        w.__forward_pop_hide = history.state?.hideIndex
      },
      { once: true },
    )
  })
  await page.goForward()
  await shows('', atExpanded, 'Forward reopens the full list at its saved scroll position')
  await restoreDone(page)
  const afterForward = await page.evaluate(
    ([tailId, n]) => {
      const w = window as any
      const items = w.__items as any[]
      return {
        nativeAtPop: w.__forward_pop_hide as number | undefined,
        shownHide: w.__hideIndex as number,
        tailAtN: items[n]?.id === tailId,
        tailVisible: !!document.querySelector(`.column:not(.hidden) .container[data-item-id="${tailId}"]`),
      }
    },
    [oldTailId, expandedHide] as const,
  )
  expect(afterForward, 'Forward preserves native N at popstate and reopens grown fold N+1 with the old tail visible').toEqual({
    nativeAtPop: expandedHide,
    shownHide: expandedHide + 1,
    tailAtN: true,
    tailVisible: true,
  })

  // UP/DOWN before pending flush: Up flushes pending order + live departure scroll, Down undoes Up back to it
  await recorded()
  const shownBeforeUp = await orderShown(page)
  const nativeBeforeUp = await page.evaluate(() => history.state.orderHash as string)
  let upPendingOrder = ''
  await holdTimer(page, 250)
  try {
    await change()
    await expect.poll(async () => (await orderShown(page)) !== shownBeforeUp && (await page.evaluate(() => ((window as any).__due_hold?.size ?? 0) > 0)), { message: 'remote reorder armed held 250 ms timer before Up', timeout: 15_000 }).toBe(true)
    expect(await page.evaluate(() => history.state.orderHash), 'old native hash still uncommitted at Up dispatch').toBe(nativeBeforeUp)
    upPendingOrder = await orderShown(page)
    await blur(page)
    await page.keyboard.press('Control+Meta+ArrowUp')
  } finally {
    await releaseTimer(page, true)
  }
  await nearTop(page, 'Up before pending flush reaches header')
  await recorded()
  const upState = await page.evaluate(() => {
    const w = window as any
    const idx = w._history_index as number
    return {
      currentOrder: history.state.orderHash,
      currentUp: history.state.scrolledToTop,
      departedOrder: w._history[idx - 1]?.orderHash,
      departedPos: w._history[idx - 1]?.scrollPosition,
    }
  })
  expect(upState, 'Up flushed pending order and kept departed scroll position').toEqual({
    currentOrder: upPendingOrder,
    currentUp: true,
    departedOrder: upPendingOrder,
    departedPos: atExpanded,
  })
  await page.keyboard.press('Control+Meta+ArrowDown')
  await shows('', atExpanded, 'Down undoes Up back to the departed scroll position')
  await recorded()

  // ONE-STEP RESET before pending flush: flushes pending order + live departure scroll onto departed query entry
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  await restoreDone(page)
  const atResetQuery = await place(100)
  const shownBeforeReset = await orderShown(page)
  const nativeBeforeReset = await page.evaluate(() => history.state.orderHash as string)
  let resetPendingOrder = ''
  await holdTimer(page, 250)
  try {
    await change()
    await expect.poll(async () => (await orderShown(page)) !== shownBeforeReset && (await page.evaluate(() => ((window as any).__due_hold?.size ?? 0) > 0)), { message: 'remote reorder armed held 250 ms timer before one-step Reset', timeout: 15_000 }).toBe(true)
    expect(await page.evaluate(() => history.state.orderHash), 'old native hash still uncommitted at Reset dispatch').toBe(nativeBeforeReset)
    resetPendingOrder = await orderShown(page)
    const resetActed = await asUser(page, () => (window as any)._mindbox_reset())
    expect(resetActed, 'one-step Reset acted under user origin').toBe(true)
  } finally {
    await releaseTimer(page, true)
  }
  await shows('', top, 'one-step Reset cleared query and scrolled to header')
  await recorded()
  const afterReset = await page.evaluate(() => {
    const w = window as any
    const idx = w._history_index as number
    return {
      currentText: history.state.editorText,
      currentFinal: history.state.final,
      departedText: w._history[idx - 1]?.editorText,
      departedOrder: w._history[idx - 1]?.orderHash,
      departedPos: w._history[idx - 1]?.scrollPosition,
    }
  })
  expect(afterReset, 'one-step Reset flushed pending order and departure scroll onto departed query entry').toEqual({
    currentText: '',
    currentFinal: true,
    departedText: '#e2e_target ',
    departedOrder: resetPendingOrder,
    departedPos: atResetQuery,
  })
  await page.goBack()
  await shows('#e2e_target ', atResetQuery, 'Back from one-step Reset restores query at its departure position')
  await page.goForward()
  await shows('', top, 'Forward returns to the cleared header entry')
})

// A RE-RANKING AS THE PAGE STARTS (the owner on the release of 2026-11-18: "i'm still seeing a reload on empty
// mindbox, with #vault in back, adds another empty step, so i have to hit back twice on reload to get to
// #vault"). The launch writes or takes over a FINAL entry, and the first ranking after it whose order differed
// pushed one more entry of the same query (history compares the ordered item ids): item code that touches an
// item or marks one as the page starts, a change from another client, a ranking that counts a missing tag
// which the launch ranked without, where the count moves the item. The fixture is an item whose `_init`
// touches itself (a soft touch, gone with every reload, and the item's saved time is old: every launch of a
// page that holds it changes the order while the page is still initializing), written behind the app before
// the page loads. The re-ranking is written
// over the launch's entry, which STAYS FINAL: written as a re-ranking's own view is, not final, the next typed
// query would replace the full list instead of following it
test("a re-ranking as a reloaded page starts adds no history entry on the full list: the entry is updated where it is, the entry ahead is kept and Back reaches the tag's view behind in one step; the entry stays final, so a query typed on it is a new entry and Back from that returns to the full list; a re-ranking while that Back is restoring the entry leaves it its own position", async ({ page }) => {
  const reads = historyReads(page)
  const { recorded, place, shows } = reads
  const fixture = await firestore()
    .collection('items')
    .add({ user: 'anonymous', time: Date.UTC(2021, 0, 1), attr: null, text: '#e2e_startup_touch #_init\n```js\nfunction _init() { _this.touch() }\n```' })
  const touched = () =>
    page.evaluate(() => {
      const item = (window as any).__items.find((item: any) => item.label == '#e2e_startup_touch')
      return item.time > item.savedTime
    })

  await loadAdmin(page)
  const top = await headerTop(page)
  expect(await touched(), 'premise: the item code touched its item as the page started').toBe(true)
  await typedThenTag(page, reads)
  // the full list in a final entry of its own (a click on the tag the query names), an entry ahead of it left
  // at a position of its own (a query set from a blurred box), then Back onto the full list
  const targetId = await page.evaluate(() => window._item('#e2e_target')!.id)
  const label = page.locator(`#item-${targetId} mark[title="#e2e_target"]`).first()
  await label.scrollIntoViewIfNeeded()
  await recorded()
  const atTag = await scrollTop(page)
  await label.click()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  await blur(page)
  await userSet(page, '#e2e_source')
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  const atAhead = await place(60)
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  await settled(page)
  const before = await places(page)
  expect(before.state, 'premise: a final entry of the empty query').toMatchObject({ editorText: '', final: true })
  expect(before.keys.indexOf(before.at), 'premise: one entry ahead of it').toBe(before.keys.length - 2)

  // THE RELOAD, WITH ITS RE-RANKING, ADDED NOTHING: the same positions, the browser on the same one, the entry
  // its own (index, run, query, final), of the order shown, which is the touched one
  await page.reload()
  await waitForApp(page)
  await shows('', top, 'the reloaded page shows the first view at the header')
  await settled(page)
  await recorded()
  expect(await touched(), 'premise: the item code touched its item again as the reloaded page started').toBe(true)
  const after = await places(page)
  expect(after, 'a reload whose start re-ranks the list: no entry added, the entry where it was, final, of the order shown').toEqual({ ...before, state: { ...before.state, orderHash: await orderShown(page) } })

  // Back from the full list reaches the tag's view in ONE step, and the entry ahead is still there (a push
  // would have dropped it)
  await page.goBack()
  await shows('#e2e_target ', atTag, "Back from the reloaded full list reaches the tag's view in one step")
  await page.goForward()
  await shows('', top, 'Forward onto the full list')
  await recorded()
  await page.goForward()
  await shows('#e2e_source', atAhead, 'Forward onto the entry ahead of the full list')

  // the entry is still final: a query typed on it is a new entry right after it, and Back returns to the list
  await page.goBack()
  await shows('', top, 'Back onto the full list')
  await recorded()
  const atList = await page.evaluate(() => history.state.scrollPosition as number)
  await blur(page)
  await userSet(page, '#e2e_source')
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  await recorded()
  const typed = await places(page)
  expect([typed.keys.indexOf(after.at), typed.keys.indexOf(typed.at)], 'a query typed on the full list is a new entry right after it').toEqual([after.keys.indexOf(after.at), after.keys.indexOf(after.at) + 1])
  // A RE-RANKING WHILE BACK IS RESTORING THE ENTRY (review 0 of reload_rerank, B2): the route reads the
  // position of the entry reached and scrolls to it frames later; a re-ranking in between (an item's listener
  // that touches an item; here a one-shot listener of the row's, registered after the route's, which touches
  // the item ranked last) is written over the launch's entry while the viewport is still the departed view's,
  // and saved that position on it. The typed view is left at a position of its own, 60 px from the list's
  const atTyped = await place(60)
  await page.evaluate(() => {
    const w = window as any
    window.addEventListener(
      'popstate',
      () => {
        const order = history.state.orderHash
        const last = [...w.__items].reverse().find((item: any) => !item.pinned && !item.log && item.savedId)
        w._item(last.id).touch()
        w.__restoring = { rewritten: history.state.orderHash != order, viewport: document.body.scrollTop, stored: history.state.scrollPosition, held: w._history[w._history_index].scrollPosition }
      },
      { once: true }
    )
  })
  await page.goBack()
  await shows('', top, 'Back from the typed query returns to the full list')
  expect((await places(page)).at, "on the full list's entry").toBe(after.at)
  expect(await page.evaluate(() => (window as any).__restoring), "a re-ranking before the restore has scrolled is written over the entry reached, the viewport still the typed view's, and the entry keeps its own position").toEqual({
    rewritten: true,
    viewport: atTyped,
    stored: atList,
    held: atList,
  })

  // A REMOTE REORDER while Back is restoring the entry: deferred pending proposal still preserves the
  // reached entry's saved position (never the departed viewport's) and commits it cleanly after restore
  await page.goForward()
  await shows('#e2e_source', atTyped, 'Forward back to typed view before remote-during-restore check')
  await restoreDone(page)
  await recorded()
  await page.evaluate(() => {
    const w = window as any
    const realRaf = window.requestAnimationFrame.bind(window)
    w.__held_rafs = []
    w.__hold_raf = true
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      if (w.__hold_raf) {
        w.__held_rafs.push(cb)
        return w.__held_rafs.length
      }
      return realRaf(cb)
    }
    w.__release_raf = () => {
      w.__hold_raf = false
      window.requestAnimationFrame = realRaf
      for (const cb of w.__held_rafs.splice(0)) realRaf(cb)
    }
  })
  await page.goBack()
  await expect.poll(() => page.evaluate(() => !!(window as any)._popstate_scroll_pending), { message: 'Back restore is pending before rAF release', timeout: 10_000 }).toBe(true)
  // Baseline the REACHED list after Back while rAF frames remain held so Back alone cannot satisfy the change
  const orderAtPop = await orderShown(page)
  const remoteTarget = await page.evaluate(() => {
    const it = [...(window as any).__items].reverse().find((item: any) => !item.pinned && !item.log && item.savedId && item.label != '#e2e_startup_touch')
    return { savedId: it.savedId as string, savedTime: it.savedTime as number }
  })
  const remoteTargetId = remoteTarget.savedId
  const newTargetTime = Date.now()
  await firestore().collection('items').doc(remoteTargetId).update({ time: newTargetTime })
  await expect
    .poll(
      async () => {
        const order = await orderShown(page)
        return page.evaluate(
          ([prev, cur, targetId, expectedTime]) => {
            const target = (window as any).__items.find((item: any) => item.savedId === targetId)
            return {
              savedTimeApplied: target?.savedTime === expectedTime,
              changedFromReached: cur !== prev,
              restoring: !!(window as any)._popstate_scroll_pending,
              committed: history.state.orderHash === cur,
              viewport: document.body.scrollTop,
            }
          },
          [orderAtPop, order, remoteTargetId, newTargetTime] as const,
        )
      },
      { message: 'remote reorder applied new saved time and committed while restore was still pending', intervals: [50, 50, 100], timeout: 15_000 },
    )
    .toEqual({ savedTimeApplied: true, changedFromReached: true, restoring: true, committed: true, viewport: atTyped })
  const restoredRemoteOrder = await orderShown(page)
  expect(
    await page.evaluate(() => ({
      stored: history.state.scrollPosition,
      held: (window as any)._history[(window as any)._history_index].scrollPosition,
    })),
    'while restore was still held at departed viewport, committed remote reorder preserved entry position',
  ).toEqual({ stored: atList, held: atList })
  await page.evaluate(() => (window as any).__release_raf())
  await shows('', top, 'Back restore reached full list header after releasing rAF')
  await restoreDone(page)
  await recorded()
  expect(
    await page.evaluate(() => ({
      stored: history.state.scrollPosition,
      held: (window as any)._history[(window as any)._history_index].scrollPosition,
      orderHash: history.state.orderHash,
    })),
    'remote reorder during restore preserved entry position and committed latest orderHash',
  ).toEqual({ stored: atList, held: atList, orderHash: restoredRemoteOrder })
  await firestore().collection('items').doc(remoteTargetId).update({ time: remoteTarget.savedTime })
  await fixture.delete()
})

// a re-ordering the USER makes: a Cmd+click on an item's number moves the item one place up (src/number_click.ts),
// an item of the list that ranks by its time just below another's, so the order changes: a re-ranking within a
// trusted click. The first view renders the items above its fold: its toggle (a click of the user's that replaces
// the entry's shown count) shows more until two such items are on the page
const moveUp = async (page: Page) => {
  const pair = () =>
    page.evaluate(() => {
      const items = (window as any).__items as any[]
      const plain = (item: any) => !item.pinned && !item.log && !item.hasError && !item.missingTags.length && !item.pushable && !item.previewable && !item.editing && !!document.querySelector(`.column:not(.hidden) .container[data-item-id="${item.id}"] .button.index`)
      return (items[items.findIndex((item, k) => k > 0 && plain(item) && plain(items[k - 1]) && item.time < items[k - 1].time)]?.id as string) ?? null
    })
  await settled(page)
  let id = await pair()
  for (let more = 0; !id && more < 3; more++) {
    await page.locator('.toggle.show').first().click()
    await settled(page)
    id = await pair()
  }
  expect(id, 'premise: two items on the page that rank by their times, one below the other').toBeTruthy()
  const order = await orderShown(page)
  await page.locator(`.column:not(.hidden) .container[data-item-id="${id}"] .button.index`).click({ modifiers: ['Meta'] })
  await expect.poll(() => orderShown(page), { message: 'premise: the click moved the item' }).not.toBe(order)
  await settled(page)
}

// every write of an entry of the notebook's, noted beside the app from each document's start (an init script:
// a reload included): a push or a replacement, and the order it wrote
const noteWrites = (page: Page) =>
  page.addInitScript(() => {
    const w = window as any
    w.__writes = []
    for (const kind of ['pushState', 'replaceState']) {
      const real = (History.prototype as any)[kind]
      ;(History.prototype as any)[kind] = function (this: History, ...args: any[]) {
        if (args[0]?.owner) w.__writes.push({ kind, orderHash: args[0].orderHash })
        return real.apply(this, args)
      }
    }
  })
const writes = (page: Page) => page.evaluate(() => (window as any).__writes as { kind: string; orderHash: string }[])

// A CHANGE THAT NO USER ACTION TRIGGERED ADDS NO STEP (the owner, 2026-11-19: "changes that are not triggered by a
// user action should not add new steps"; the decision is writeMode in src/history_entries.ts, its table in
// tests/unit/history_entries.spec.ts: this row is for what only a browser shows, the ORIGIN of each change).
// - A re-ordering: on the LAUNCH'S OWN first view, item code at `_init` and at `_on_welcome` (a reload each), then
//   in one document the missing tags the launch counts after its first ranking (a touch of the item that leads,
//   which moves nothing of its own), a touch and a `pushable` mark from a timer of item code and a change from
//   another client; on a TAG CLICK'S entry a timer's touch, `pushable` taken off, and a change from
//   another client (while a timer's `running` flip leaves both order and history untouched since 2026-12-13).
//   Each re-ordering is written over the entry: the browser's positions, the one it is on and the entry's
//   own fields as they were, every write since a replacement.
// - ITEM CODE THAT CHANGES THE QUERY BY ITSELF (review 0, blocker 1), on that final entry with an entry ahead: a
//   timer's `MindBox.set`, a timer's `select()`, and the selected item deleted by a timer. The query is accepted
//   and written over the entry, which stays final, and Forward is kept (each pushed, or wrote `final: false`).
// - WHAT THE USER DOES is a step as before, on a final first view that is not the launch's: a Cmd+click on an
//   item's number (src/number_click.ts), a write of item code within a click, and A WRITE AFTER A WAIT whose
//   intent the click's handler carried to it (blocker 2: `window._carry_input`, as the todoer's drop into the
//   agent bin does); the same write after the same wait from no input is written over. On the launch's own
//   first view the Cmd+click is written over the entry (`first`).
// The fixture is one item written behind the app before the page loads: its code acts only when the row asks
const QUIET = '#e2e_quiet'
const QUIET_TEXT = [
  `${QUIET} #_init #_welcome item code that changes the page when the row asks it to`,
  '```js',
  "const asked = () => sessionStorage.getItem('e2e_quiet')",
  'function _init() {',
  '  window.__e2e_quiet = act =>',
  '    setTimeout(() => {',
  "      if (act == 'touch') _this.touch()",
  "      if (act == 'pushable') _this.pushable = !_this.pushable",
  "      if (act == 'running') _this.running = !_this.running",
  "      if (act == 'leader') _item(window.__items.find(item => !item.pinned && !item.log).id).touch()",
  "      if (act == 'query') MindBox.set('#e2e_source')",
  "      if (act == 'select') _item('#e2e_quiet_gone').select()",
  "      if (act == 'delete') _item('#e2e_quiet_gone').delete(false)",
  "      if (act == 'group') MindBox.set('#e2e_steps')",
  '    })',
  "  if (asked() == 'init') _this.touch()",
  '}',
  "function _on_welcome() { if (asked() == 'welcome') _this.touch() }",
  '```',
].join('\n')
test("a change that no user action triggered adds no history entry: a re-ordering by item code, a mark or another client is written over the launch's own first view and over a tag click's entry, and so is a query that item code sets, selects or backs up by itself, the entry final as it was and Forward kept; what the user does is a step as before, across a wait of its handler's too", async ({ page }) => {
  const reads = historyReads(page)
  const { recorded, place, shows } = reads
  await noteWrites(page)
  const add = (time: number, text: string) => firestore().collection('items').add({ user: 'anonymous', time, attr: null, text })
  const fixture = await add(Date.UTC(2021, 0, 1), QUIET_TEXT)
  const gone = await add(Date.UTC(2021, 0, 3), '#e2e_quiet_gone an item that item code selects and deletes')
  // two items that share a label (no item is named by it: under it they rank by their times alone)
  const newer = await add(Date.now() - 3_600_000, '#e2e_steps the newer of two items that share a label')
  const older = await add(Date.now() - 7_200_000, '#e2e_steps the older of the two')
  const quiet = (act: string) => page.evaluate(act => (window as any).__e2e_quiet(act), act)
  const touched = () => page.evaluate(label => (({ time, savedTime }) => time > savedTime)((window as any).__items.find((item: any) => item.label == label)), QUIET)
  // a change from another client: the item ranked last among the unpinned, not the row's own (a new time saved on
  // the fixture would make it lead the list from then on, and a touch of it would move nothing)
  const remote = async () => {
    const saved = await page.evaluate(() => [...(window as any).__items].reverse().find((item: any) => !item.pinned && !item.log && item.savedId && !String(item.label).startsWith('#e2e_quiet')).savedId as string)
    await firestore().collection('items').doc(saved).update({ time: Date.now() })
  }
  // whether the fixture leads the unpinned items that rank by their times (an old item: only a touch puts it there)
  const leads = () => page.evaluate(label => (window as any).__items.find((item: any) => !item.pinned && !item.log && !item.missingTags.length && !item.hasError && !item.pushable)?.label == label, QUIET)
  // the change written over the entry the browser is on: the positions, the one the browser is on and the entry
  // as they were but for the order, which is the one shown; nothing pushed in the writes from `since` on; after a
  // reload (`since` 0) another order among them, the launch's (the order the source changed)
  const overwritten = async (before: Awaited<ReturnType<typeof places>>, since: number, message: string) => {
    await settled(page)
    await recorded()
    const [after, shown] = [await places(page), await orderShown(page)]
    const all = (await writes(page)).slice(since)
    expect(after, `${message}: no entry added, the entry where and what it was, of the order shown`).toEqual({ ...before, state: { ...before.state, orderHash: shown } })
    expect([all.filter(w => w.kind != 'replaceState').length, since > 0 || all.some(w => w.orderHash != shown)], `${message}: every write a replacement`).toEqual([0, true])
  }
  // a source set off on the entry the browser is on: the order it gives, written over the entry
  const onEntry = async (cause: () => Promise<unknown>, message: string) => {
    await settled(page)
    const [before, since, order] = [await places(page), (await writes(page)).length, await orderShown(page)]
    await cause()
    await expect.poll(() => orderShown(page), { message: `${message}, premise: the page re-ranked`, timeout: 30_000 }).not.toBe(order)
    await overwritten(before, since, message)
  }

  await loadAdmin(page)
  const top = await headerTop(page)
  await typedThenTag(page, reads)
  // the full list in a final entry of its own (a click on the tag the query names), an entry ahead of it left at
  // a position of its own (a query set within a key press, from a blurred box), then Back onto the full list
  const targetId = await page.evaluate(() => window._item('#e2e_target')!.id)
  const label = page.locator(`#item-${targetId} mark[title="#e2e_target"]`).first()
  await label.scrollIntoViewIfNeeded()
  await recorded()
  const atTag = await scrollTop(page)
  await label.click()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  await blur(page)
  await userSet(page, '#e2e_source')
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  const atAhead = await place(60)
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
  await recorded()
  await settled(page)
  const list = await places(page)
  expect(list.state, 'premise: a final entry of the empty query').toMatchObject({ editorText: '', final: true })
  expect(list.keys.indexOf(list.at), 'premise: one entry ahead of it').toBe(list.keys.length - 2)

  // THE LAUNCH'S OWN FIRST VIEW. A source of the page's start (a reload each, asked for through the session's
  // storage) touches the fixture, which its old time keeps last until then: the entry ends on an order in which
  // the fixture leads, after the launch's own write of another one
  const launched = async (source: string, message: string) => {
    await page.evaluate(source => sessionStorage.setItem('e2e_quiet', source), source)
    await page.reload()
    await waitForApp(page)
    await shows('', top, `${message}: the reloaded page shows the first view at the header`)
    if (!source) return
    await expect.poll(touched, { message: `${message}, premise: the item code touched its item` }).toBe(true)
    await expect.poll(leads, { message: `${message}, premise: the touched item leads the list` }).toBe(true)
    await overwritten(list, 0, message)
  }
  await launched('init', 'item code that touches an item at _init')
  await launched('welcome', 'item code that touches an item at _on_welcome')
  // and the sources the row sets off after a launch, in one document. First the missing tags: an old item with a
  // tag that no item carries ranks above the items without one, and the launch ranks before it counts them, so
  // the first ranking after it moves the item (a touch of the item that leads, which moves nothing of its own)
  const missing = await add(Date.UTC(2021, 0, 2), '#e2e_quiet_missing an old item with a tag no item carries, #e2e_quiet_nowhere')
  await launched('', 'a launch that sets off nothing')
  const rankOf = () => page.evaluate(() => (window as any).__items.findIndex((item: any) => item.label == '#e2e_quiet_missing') as number)
  const unranked = await rankOf()
  await onEntry(() => quiet('leader'), 'a ranking that counts a missing tag the launch ranked without')
  expect(await rankOf(), 'premise: the item with the missing tag moved up').toBeLessThan(unranked)
  await onEntry(() => quiet('touch'), "a touch from a timer of item code on the launch's own first view")
  await onEntry(() => quiet('pushable'), "a pushable mark from a timer of item code on the launch's own first view")
  await onEntry(remote, "a change from another client on the launch's own first view")
  await page.evaluate(() => sessionStorage.removeItem('e2e_quiet'))
  // Back from the reloaded full list reaches the tag's view in ONE step, and the entry ahead is still there
  await page.goBack()
  await shows('#e2e_target ', atTag, "Back from the reloaded full list reaches the tag's view in one step")
  await page.goForward()
  await expect(mindbox(page)).toHaveValue('')
  await page.goForward()
  await shows('#e2e_source', atAhead, 'Forward onto the entry ahead of the full list, kept')

  // A TAG CLICK'S ENTRY (final, not the launch's): Back onto it, and each source while the browser is on it
  await page.goBack()
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  await recorded()
  const tag = await places(page)
  expect(tag.state, "premise: the tag click's entry, final").toMatchObject({ editorText: '#e2e_target ', final: true })
  // (the mark set on the launch's entry first: a pushable item ranks under the target whatever its time)
  await onEntry(() => quiet('pushable'), "a pushable mark taken off by a timer of item code on a tag click's entry")
  await onEntry(() => quiet('touch'), "a touch from a timer of item code on a tag click's entry")
  await onEntry(remote, "a change from another client on a tag click's entry")
  // since 2026-12-13 `running` keeps the item's time and place, so flipping it from a timer neither reorders
  // the list nor writes a history entry
  {
    await settled(page)
    const [before, since, order, layoutBefore] = [
      await places(page),
      (await writes(page)).length,
      await orderShown(page),
      await page.evaluate(() => (window as any).__layoutCount as number),
    ]
    await quiet('running')
    await expect
      .poll(
        () =>
          page.evaluate(
            ([label, prev]) =>
              Boolean((window._item(label, true) as any)?.running) &&
              (window as any).__layoutCount > prev &&
              !(window as any)._editor_change_pending &&
              !(window as any).__layoutPending,
            [QUIET, layoutBefore] as const,
          ),
        { message: "a running mark from a timer of item code on a tag click's entry, premise: running flipped and layout settled", timeout: 15_000 },
      )
      .toBe(true)
    await settled(page)
    expect(await orderShown(page), "a running mark from a timer keeps order unchanged on a tag click's entry").toBe(order)
    expect(await places(page), "a running mark from a timer adds no history entry").toEqual(before)
    expect((await writes(page)).slice(since), "a running mark from a timer performs no history write").toEqual([])
  }
  // ITEM CODE THAT CHANGES THE QUERY BY ITSELF: accepted, written over the entry, which keeps its place, its
  // index and its `final`; nothing pushed, so the entry ahead stays
  // a keystroke of the user's into the focused MindBox (one trusted input event), and a timer of item code armed
  // inside its dispatch by a listener of the row's: the timer fires within the debounce whatever the driver's
  // pace, and is no input itself
  const typedThen = async (act: string, typed: string) => {
    await focusMindboxInPlace(page)
    await page.evaluate(act => {
      const w = window as any
      document.getElementById('textarea-mindbox')!.addEventListener('input', () => ((w.__e2e_pending = w._editor_change_pending), w.__e2e_quiet(act)), { once: true })
    }, act)
    await page.keyboard.insertText(typed)
  }
  const accepted = async (cause: () => Promise<unknown>, query: string, message: string) => {
    await settled(page)
    const [before, since] = [await places(page), (await writes(page)).length]
    await cause()
    await expect.poll(() => page.evaluate(() => [history.state.editorText, (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value]), { message: `${message}: the query is accepted, in the box and on the entry`, timeout: 10_000 }).toEqual([query, query])
    await settled(page)
    const after = await places(page)
    expect({ ...after, state: { ...after.state, orderHash: '' } }, `${message}: no entry added, the entry where it was and final as it was`).toEqual({ ...before, state: { ...before.state, editorText: query, orderHash: '' } })
    expect((await writes(page)).slice(since).filter(w => w.kind != 'replaceState').length, `${message}: nothing pushed`).toBe(0)
  }
  await accepted(() => quiet('query'), '#e2e_source', 'a query set by a timer of item code')
  // A KEYSTROKE OF THE USER'S THAT IS PENDING IN THE DEBOUNCE lends its origin to no other write (review 1 of
  // phantom_steps, blocker 1): the select below comes within the debounce of a typed character and supersedes
  // it. It is item code's own: accepted, written over the entry, nothing pushed (the pending origin was a
  // boolean, and the select took it: a push over the entry ahead, and the typed query never got an entry)
  await accepted(() => typedThen('select', 'x'), '#e2e_quiet_gone', "a select by a timer of item code, over a keystroke of the user's pending in the debounce")
  expect(await page.evaluate(() => (window as any).__e2e_pending), 'premise: the keystroke was pending when the timer was armed').toBe(true)
  await accepted(() => quiet('delete'), '', 'the selected item deleted by a timer of item code')
  await page.goBack()
  await expect(mindbox(page), "Back from the tag click's entry reaches the query before it in one step").toHaveValue('#e2e_source')
  await page.goForward()
  await expect.poll(async () => (await places(page)).at).toBe(tag.at)
  await page.goForward()
  await expect.poll(async () => (await places(page)).at, { message: 'Forward from it: the full list ahead, kept' }).toBe(list.at)
  await page.goBack()
  await expect.poll(async () => (await places(page)).at).toBe(tag.at)
  await expect(mindbox(page)).toHaveValue('')
  await restoreDone(page)
  // THE SAME KEYSTROKE, APPLIED EARLY BY A RE-RANKING, keeps its origin (the other side of the case above): the
  // typed query is the user's whoever applies it, a new entry after the final one it was typed on
  await typedThen('touch', 'e2e_typed_query')
  await expect.poll(() => page.evaluate(() => history.state.editorText), { message: 'the typed query, applied by the re-ranking', timeout: 10_000 }).toBe('e2e_typed_query')
  expect(await page.evaluate(() => (window as any).__e2e_pending), 'premise: the keystroke was pending when the timer was armed').toBe(true)
  await settled(page)
  const typed = await places(page)
  expect([typed.keys.indexOf(typed.at), typed.state.final], "a typed query that a passive re-ranking applies early is the user's still: a new entry right after the one it was typed on").toEqual([typed.keys.indexOf(tag.at) + 1, false])
  await blur(page)
  await page.goBack()
  await expect.poll(async () => (await places(page)).at).toBe(tag.at)
  await expect(mindbox(page)).toHaveValue('')
  await restoreDone(page)

  // WHAT THE USER DOES, on that entry: the empty query by now, final, and not the launch's. A Cmd+click on an
  // item's number moves the item one place up (an item of the list ranked by its time just below another's): a
  // re-ranking within a trusted click. (The first view renders the items above its fold: its toggle, a click of
  // the user's that replaces the entry's shown count, shows more until two such items are on the page)
  const here = await places(page)
  expect([here.state.editorText, here.state.final], "premise: a final first view that is not the launch's").toEqual(['', true])
  const stepped = async (message: string) => {
    const after = await places(page)
    expect([after.keys.indexOf(after.at), after.state.editorText, after.state.final], `${message}: a new entry right after the list`).toEqual([after.keys.indexOf(here.at) + 1, '', false])
    await page.goBack()
    await expect.poll(async () => (await places(page)).at, { message: `${message}: Back from it reaches the list in one step` }).toBe(here.at)
    await restoreDone(page)
  }
  await moveUp(page)
  await stepped("the user's re-ranking on a first view that is not the launch's")
  // item code run by the user's click: a write (of the item ranked last among the unpinned, its text as it is,
  // which the app re-ranks from a timer) at once, and after a wait of the handler's own with the click's intent
  // carried to it (`_carry_input`, captured in the click)
  await page.evaluate(() => {
    const w = window as any
    w.__e2e_write = (wait: number | null, carry: boolean) => {
      const last = [...w.__items].reverse().find((item: any) => !item.pinned && !item.log && item.savedId && !item.missingTags.length && !String(item.label).startsWith('#e2e_quiet'))
      const handle = w._item(last.id)
      const write = () => handle.write(handle.text, '')
      if (wait === null) write()
      else setTimeout(carry ? w._carry_input(write) : write, wait)
    }
    const button = Object.assign(document.createElement('button'), { id: 'e2e-write', textContent: 'write' })
    Object.assign(button.style, { position: 'fixed', top: '40px', left: '40px', zIndex: '1000' })
    button.addEventListener('click', () => w.__e2e_write(w.__e2e_wait, true))
    document.body.appendChild(button)
  })
  const clicked = async (wait: number | null, message: string) => {
    const order = await orderShown(page)
    await page.evaluate(wait => void ((window as any).__e2e_wait = wait), wait)
    await page.locator('#e2e-write').click()
    await expect.poll(() => orderShown(page), { message: `${message}, premise: the write re-ranked the page` }).not.toBe(order)
    await settled(page)
    await stepped(message)
  }
  await clicked(null, "a write of item code within the user's click")
  await clicked(300, "a write of item code after a wait of its handler's, the click's intent carried to it")
  // the same write after the same wait from no input: written over the list
  await onEntry(() => page.evaluate(() => (window as any).__e2e_write(300, false)), "the same write after the same wait, from no input, on a first view that is not the launch's")
  await page.evaluate(() => document.getElementById('e2e-write')?.remove())
  // on the launch's own first view (a reload there): the user's re-ranking is written over the entry, which stays final
  await page.reload()
  await waitForApp(page)
  await expect(mindbox(page)).toHaveValue('')
  await settled(page)
  await recorded()
  const own = await places(page)
  await moveUp(page)
  const since = await places(page)
  expect({ keys: since.keys, at: since.at, final: since.state.final }, "the user's re-ranking on the launch's own first view: written over it, which stays final").toEqual({ keys: own.keys, at: own.at, final: true })
  expect(since.state.orderHash, 'of the order the click gave').toBe(await orderShown(page))
  // A QUERY THAT ITEM CODE WRITES OVER THE LAUNCH'S ENTRY IS NO FIRST VIEW (review 1 of phantom_steps, blocker 2): a
  // shared label set by a timer is accepted and written over the launch's entry, final as it was; the user's
  // Cmd+click on the older item's number under that label is then a step, and the entry behind it holds the
  // order from before the click (recognized by its run and index alone, the launch's entry took the user's
  // re-ordering as a replacement too, and Back could not reach the order before it)
  await settled(page)
  const launchAt = await places(page)
  await quiet('group')
  await expect.poll(() => page.evaluate(() => history.state.editorText), { message: 'the label that item code set, on the entry', timeout: 10_000 }).toBe('#e2e_steps')
  await settled(page)
  const grouped = await places(page)
  expect([grouped.at, grouped.keys, grouped.state.final], "premise: the label is written over the launch's entry, final as it was").toEqual([launchAt.at, launchAt.keys, true])
  const ordered = await orderShown(page)
  await page.locator(`.column:not(.hidden) .container[data-item-id="${older.id}"] .button.index`).click({ modifiers: ['Meta'] })
  await expect.poll(() => orderShown(page), { message: 'premise: the click moved the older item up' }).not.toBe(ordered)
  await settled(page)
  const reordered = await places(page)
  expect([reordered.keys.indexOf(reordered.at), reordered.state.editorText, reordered.state.final], "the user's re-ordering under a label that item code set on the launch's entry: a new entry right after it").toEqual([reordered.keys.indexOf(launchAt.at) + 1, '#e2e_steps', false])
  await page.goBack()
  await expect.poll(async () => (({ at, state }) => [at, state.orderHash])(await places(page)), { message: 'Back reaches the entry that holds the order from before the click' }).toEqual([launchAt.at, grouped.state.orderHash])
  await restoreDone(page)

  // IMMEDIATE USER ACTION BEFORE PENDING REMOTE FLUSH:
  // (a) same-order click on non-launch final entry compares against displayed view -> zero push, Forward kept
  await recorded()
  const shownBeforeSameClick = await orderShown(page)
  const nativeBeforeSameClick = await page.evaluate(() => history.state.orderHash as string)
  await holdTimer(page, 250)
  try {
    await remote()
    await expect.poll(async () => (await orderShown(page)) !== shownBeforeSameClick && (await page.evaluate(() => ((window as any).__due_hold?.size ?? 0) > 0)), { message: 'remote reorder armed held 250 ms timer before same-order click', timeout: 15_000 }).toBe(true)
    expect(await page.evaluate(() => history.state.orderHash), 'old native hash still uncommitted at same-order click dispatch').toBe(nativeBeforeSameClick)
    await asUser(page, () => void (window._item(window.__items[0].id) as any).touch())
    expect((await places(page)).at, 'same-order user click during pending reorder stayed on launchAt without pushing').toBe(launchAt.at)
  } finally {
    await releaseTimer(page, true)
  }
  await recorded()
  await page.goForward()
  expect((await places(page)).at, 'Forward to reordered entry survived same-order user click during pending reorder').toBe(reordered.at)
  await page.goBack()
  await expect.poll(async () => (await places(page)).at).toBe(launchAt.at)
  await restoreDone(page)

  // (b) immediate user re-ordering click before pending remote flush: flushes pending order onto departed entry before push
  await recorded()
  const shownBeforeReorderClick = await orderShown(page)
  const nativeBeforeReorderClick = await page.evaluate(() => history.state.orderHash as string)
  let pendingOrderBeforePush = ''
  await holdTimer(page, 250)
  try {
    await remote()
    await expect.poll(async () => (await orderShown(page)) !== shownBeforeReorderClick && (await page.evaluate(() => ((window as any).__due_hold?.size ?? 0) > 0)), { message: 'remote reorder armed held 250 ms timer before user reorder click', timeout: 15_000 }).toBe(true)
    expect(await page.evaluate(() => history.state.orderHash), 'old native hash still uncommitted at Cmd-click dispatch').toBe(nativeBeforeReorderClick)
    pendingOrderBeforePush = await orderShown(page)
    const secondGroupId = await page.evaluate(
      ([a, b]) => {
        const ids = (window as any).__items.map((item: any) => item.id) as string[]
        return ids.indexOf(a) > ids.indexOf(b) ? a : b
      },
      [newer.id, older.id] as const,
    )
    await page.locator(`.column:not(.hidden) .container[data-item-id="${secondGroupId}"] .button.index`).click({ modifiers: ['Meta'] })
  } finally {
    await releaseTimer(page, true)
  }
  await expect.poll(() => orderShown(page), { message: 'user reorder moved second #e2e_steps item up' }).not.toBe(pendingOrderBeforePush)
  await settled(page)
  const afterImmediateReorder = await places(page)
  expect(afterImmediateReorder.keys.indexOf(afterImmediateReorder.at), 'immediate user reorder pushed right after launchAt').toBe(afterImmediateReorder.keys.indexOf(launchAt.at) + 1)
  await page.goBack()
  await expect.poll(async () => (({ at, state }) => [at, state.orderHash])(await places(page)), { message: 'Back reaches launchAt with flushed pending remote orderHash' }).toEqual([launchAt.at, pendingOrderBeforePush])
  await restoreDone(page)

  // PENDING TYPING SETTLED EARLY BY A REMOTE CHANGE: hold the 500 ms debounce timer to exclude
  // ordinary expiry, proving only the remote change settled the typed query under user origin
  await focusMindboxInPlace(page)
  await holdTimer(page, 500)
  try {
    await page.keyboard.insertText(' remote_typed')
    expect(await page.evaluate(() => [!!(window as any)._editor_change_pending, ((window as any).__due_hold?.size ?? 0) > 0]), 'premise: typed suffix is held in 500 ms debounce').toEqual([true, true])
    await remote()
    await expect.poll(() => page.evaluate(() => history.state.editorText), { message: 'remote change settled held typed query before debounce could fire', timeout: 15_000 }).toBe('#e2e_steps remote_typed')
  } finally {
    await releaseTimer(page, true)
  }
  await settled(page)
  const remoteTyped = await places(page)
  expect([remoteTyped.keys.indexOf(remoteTyped.at), remoteTyped.state.final], 'typed query settled by remote change pushed as user entry right after launchAt').toEqual([remoteTyped.keys.indexOf(launchAt.at) + 1, false])
  await blur(page)
  await page.goBack()
  await expect.poll(async () => (({ at, state }) => [at, state.editorText, state.final])(await places(page)), { message: 'Back returns to launchAt final entry' }).toEqual([launchAt.at, '#e2e_steps', true])

  for (const doc of [missing, gone, newer, older, fixture]) await doc.delete()
})

// A RELOAD WITH A QUERY IN THE BOX ADDS NO STEP (the owner, 2026-11-19, on the reload's remaining steps: "i'd
// like these fixed also"). The launch leaves the entry the browser is on as it is while its first view shows,
// then applies the address's query over it (its fragment step), and the entry keeps its `final`: a typed tag's
// (not final), a tag click's and a select's by an item's id (final). The page shows the query again, as before
// (what a reload should show is the owner's other todo). Until 2026-11-19 the launch pushed the address's query
// after its first view, and the first view itself after a final entry of another query: one entry more for a
// typed tag, two for a clicked one or a select, and Forward was gone. Every step of the setup is the user's: typed
// text, a tag's click, and a query or a select made within a key press (as a click in a widget makes them)
test("a reload with a query in the box adds no history entry: a typed tag, a tag click's and a select's by an item's id each show the query again in the entry the browser is on, which keeps its final; Back reaches the entry before in one step and Forward the entry ahead", async ({ page }) => {
  const reads = historyReads(page)
  const { recorded } = reads
  await noteWrites(page)
  const unnamed = await firestore().collection('items').add({ user: 'anonymous', time: Date.now(), attr: null, text: 'an unnamed item of the reload row, selected by its id' })
  await loadAdmin(page)
  // a reload on the entry the browser is on: no position added, the browser on the same one, the query shown
  // again and kept by the entry (the fragment step gives it the space a tag's click does), its index, run and
  // `final` as they were, nothing pushed; then Back and Forward
  const reloaded = async (query: string, behind: string, ahead: string, message: string) => {
    await recorded()
    const before = await places(page)
    await page.reload()
    await waitForApp(page)
    await expect(mindbox(page), `${message}: the reloaded page shows the query again`).toHaveValue(query.trim() + ' ')
    await expect.poll(() => page.evaluate(() => (window as any)._launch_fragment_done === true), { message: `${message}: the launch's fragment step has run` }).toBe(true)
    await settled(page)
    const after = await places(page)
    const kept = (p: typeof before) => ({ keys: p.keys, at: p.at, index: p.state.index, run: p.state.run, final: p.state.final, query: p.state.editorText.trim() })
    expect(kept(after), `${message}: no entry added, the entry where it was, its query and final as they were`).toEqual(kept(before))
    expect((await writes(page)).filter(w => w.kind != 'replaceState').length, `${message}: nothing pushed`).toBe(0)
    await page.goBack()
    await expect(mindbox(page), `${message}: Back reaches the entry before it in one step`).toHaveValue(behind)
    await page.goForward()
    await expect(mindbox(page)).toHaveValue(query.trim() + ' ')
    await page.goForward()
    await expect(mindbox(page), `${message}: Forward reaches the entry ahead, kept`).toHaveValue(ahead)
    await page.goBack()
    await expect(mindbox(page)).toHaveValue(query.trim() + ' ')
    await restoreDone(page)
  }

  // a TYPED tag (its entry not final), the tag click's entry from its item ahead of it, Back onto the typed one
  await focusMindbox(page)
  await mindbox(page).pressSequentially('#e2e_source')
  await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).toBe('#e2e_source')
  await expect.poll(() => page.evaluate(() => !!window._item('#e2e_source')!.elem)).toBe(true)
  await blur(page)
  const sourceId = await page.evaluate(() => window._item('#e2e_source')!.id)
  await page.locator(`#item-${sourceId} mark[title="#e2e_target"]`).scrollIntoViewIfNeeded()
  await page.locator(`#item-${sourceId} mark[title="#e2e_target"]`).click()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  expect((await places(page)).state, 'premise: a typed query, not final').toMatchObject({ editorText: '#e2e_source', final: false })
  await reloaded('#e2e_source', '', '#e2e_target ', 'a reload on a typed tag')
  expect((await places(page)).state.final, 'the typed entry is still not final').toBe(false)

  // a tag CLICK's entry (final), a query ahead of it
  await page.goForward()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  await restoreDone(page)
  await blur(page)
  await userSet(page, '#e2e_target/sub')
  await expect(mindbox(page)).toHaveValue('#e2e_target/sub')
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_target ')
  expect((await places(page)).state, "premise: a tag click's entry, final").toMatchObject({ editorText: '#e2e_target ', final: true })
  await reloaded('#e2e_target', '#e2e_source ', '#e2e_target/sub', "a reload on a tag click's entry")

  // a SELECT's entry by an item's id (an unnamed item: `id:<saved id>`, final), a query ahead of it again
  await expect.poll(() => page.evaluate(id => window._exists(id), unnamed.id), { message: 'premise: the unnamed item is in the page', timeout: 30_000 }).toBe(true)
  await asUser(page, id => (window._item(id) as any).select(), unnamed.id)
  await expect(mindbox(page)).toHaveValue('id:' + unnamed.id)
  await blur(page)
  await userSet(page, '#e2e_source')
  await expect(mindbox(page)).toHaveValue('#e2e_source')
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('id:' + unnamed.id)
  expect((await places(page)).state, "premise: a select's entry, final").toMatchObject({ editorText: 'id:' + unnamed.id, final: true })
  await reloaded('id:' + unnamed.id, '#e2e_target ', '#e2e_source', "a reload on a select's entry by an item's id")
  await unnamed.delete()
})

// WHAT THE USER STARTS KEEPS ITS ORIGIN ACROSS A WAIT OF THE APP'S OWN, AND LENDS IT TO NOTHING ELSE (reviews 0 to 2
// of phantom_steps): the intent is captured at the action and handed to the write that continues it
// (index.svelte's carryInput), and the typed query's is bound to its text in the MindBox's debounce.
// - A COMMAND THROUGH ITS DIALOG, answered by a key: `/_rename`'s confirmation resolves from a timer of the
//   Modal's, so the rename and the clear of the box came from no input. On a FINAL entry that holds the command
//   (the copy an Up makes) the clear is the user's new query: a new entry, and Back restores the command's entry
//   (taken for a passive write, the clear was written over that entry, which then no longer held the command).
// - A TYPED QUERY THROUGH THE DEBOUNCE, on a clock the row drives (page.clock, installed before the page loads
//   and held from the first typed text on): typed text, a re-ranking that applies it early (the typed query is
//   the user's whoever applies it: a new entry after the final one), more typing, and ONE applied query once the
//   typing is quiet. Before 2026-11-19 the early application left its timer live: it met the new typing's own,
//   and the two postponed each other for as long as the box kept the focus (issues/Typed Query Stays Pending
//   When A Stale Debounce Timer Meets New Typing).
// - WHAT A PASSIVE CALL MAKES OF A PENDING TYPED QUERY (review 2, blocker 1), each on an entry with one ahead:
//   a timer's select of the very name typed, on an entry that is NOT final, settles the text as the user's
//   typing is written, the entry replaced and not final (the select's forced, final entry came with the user's
//   origin: a push over the entry ahead); and a typed query that item code supersedes and then sets again, the
//   box focused throughout, is item code's: written over the FINAL entry, which stays final (the typed text's
//   origin outlived the query between, and the debounce pushed it as the user's)
test("what the user starts keeps its origin across the app's own waits and lends it to nothing else: a command confirmed by a key in its dialog clears the box in a new entry; a typed query that a re-ranking applies early, then typed further, is applied once more when the typing is quiet; a timer's select of the name typed is written as typing, and a typed query that item code supersedes is item code's, the entry ahead kept each time", async ({ page }) => {
  const { recorded } = historyReads(page)
  await page.clock.install() // before the page has any timer of its own; it runs with the wall's until it is held
  await loadAdmin(page)
  const browserKey = () => page.evaluate(() => (window as any).navigation.currentEntry.key as string)
  const keys = () => page.evaluate(() => (window as any).navigation.entries().map((e: any) => e.key) as string[])
  const stored = () => page.evaluate(() => [history.state.editorText, history.state.final])
  const pending = () => page.evaluate(() => (window as any)._editor_change_pending as boolean)

  // the command, typed (its entry is not final), then the copy an Up makes of it from a scrolled page: final
  const COMMAND = '/_rename #e2e_waits #e2e_waited'
  await page.evaluate(() => {
    void window._create('#e2e_waits an item whose tag the command renames')
    void window._create('#e2e_waits_b another item of the row')
  })
  await expect.poll(async () => !!(await savedId(page, '#e2e_waits')) && !!(await savedId(page, '#e2e_waits_b')), { timeout: 30_000 }).toBe(true)
  await focusMindbox(page)
  await mindbox(page).fill(COMMAND)
  await expect.poll(stored, { message: "the typed command's entry", timeout: 10_000 }).toEqual([COMMAND, false])
  await blur(page)
  await scrollDown(page)
  await recorded()
  await page.keyboard.press('Control+Meta+ArrowUp')
  await nearTop(page, 'Up: the top of the page, in an entry of its own')
  const upKey = await browserKey()
  expect(await stored(), "premise: the Up's copy holds the command, final").toEqual([COMMAND, true])
  // the command entered from the box, and its dialog confirmed by a NEW press of Enter (the Modal answers a key
  // from a timer)
  await focusMindboxInPlace(page)
  await page.keyboard.press('Shift+Enter')
  await expect(page.locator('.background.visible .modal'), "the command's dialog").toContainText('Rename')
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => [window._exists('#e2e_waited'), history.state.editorText]), { message: 'the rename is applied and the box cleared', timeout: 30_000 }).toEqual([true, ''])
  await settled(page)
  const cleared = await places(page)
  expect([cleared.keys.indexOf(cleared.at), cleared.state.editorText], "the clear is the command's, the user's: a new entry right after the one that holds the command").toEqual([cleared.keys.indexOf(upKey) + 1, ''])
  await page.goBack()
  await expect(mindbox(page), "Back restores the command's entry").toHaveValue(COMMAND)
  await restoreDone(page)
  expect([await browserKey(), await stored()], 'the entry the command was entered on, as it was').toEqual([upKey, [COMMAND, true]])

  // the debounce, on the row's clock, held from here. The box focused on a final entry (the Up's)
  await focusMindboxInPlace(page)
  const [length, index] = await entries(page)
  await page.clock.pauseAt(Date.now() + 1_000)
  await page.keyboard.insertText(' typed')
  expect([await pending(), (await stored())[0]], 'typed text: pending in the debounce, the entry as it was').toEqual([true, COMMAND])
  // 100 ms on, a re-ranking applies it early (a touch from the page's script, which is no input): the typed
  // query is the user's, a new entry after the final one it was typed on
  await page.clock.runFor(100)
  await page.evaluate(() => void (window._item(window.__items[window.__items.length - 1].id) as any).touch())
  // (a push from the Up's entry: the entry ahead of it, the cleared box's, is replaced, so the session's length stays)
  expect([await pending(), await stored(), await entries(page), (await browserKey()) == upKey], "the early application: the typed query in a new entry, the user's").toEqual([false, [COMMAND + ' typed', false], [length, index + 1], false])
  const typedKey = await browserKey()
  // 100 ms on, more typing: pending again; then the quiet. The first timer is gone with the early application,
  // and the new one applies the query once, 500 ms after the last typed text
  await page.clock.runFor(100)
  await page.keyboard.insertText(' more')
  expect(await pending(), 'more typing: pending again').toBe(true)
  await page.clock.runFor(499)
  expect([await pending(), (await stored())[0]], 'not yet applied within the quiet').toEqual([true, COMMAND + ' typed'])
  await page.clock.runFor(2)
  expect([await pending(), await stored(), await entries(page), await browserKey()], 'applied once the typing has been quiet for the debounce, in the same entry').toEqual([false, [COMMAND + ' typed more', false], [length, index + 1], typedKey])
  await page.clock.runFor(5_000)
  expect([await pending(), (await stored())[0]], 'and nothing is pending afterwards').toEqual([false, COMMAND + ' typed more'])

  // A TIMER'S SELECT OF THE VERY NAME TYPED, within the debounce, on that entry, which is NOT final, with an entry
  // ahead of it (a select of the user's, within a key press, and Back; a traversal's restore scrolls from a
  // frame, so the clock runs a few after each)
  const typeOver = async (text: string) => {
    await page.evaluate(() => {
      const box = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      box.focus({ preventScroll: true })
      box.select()
    })
    await page.keyboard.insertText(text)
  }
  await asUser(page, () => void (window._item('#e2e_waits_b') as any).select())
  const aheadKey = await browserKey()
  expect([await stored(), aheadKey == typedKey], "premise: the user's select, final, in an entry of its own").toEqual([['#e2e_waits_b', true], false])
  await page.goBack()
  await expect.poll(browserKey, { message: 'Back onto the typed entry' }).toBe(typedKey)
  await page.clock.runFor(50)
  await typeOver('#e2e_waited')
  expect(await pending(), 'the name typed: pending in the debounce').toBe(true)
  await page.evaluate(() => void setTimeout(() => (window._item('#e2e_waited') as any).select()))
  await page.clock.runFor(1)
  expect([await pending(), await browserKey(), await stored(), (await keys()).includes(aheadKey)], "a timer's select of the name the user typed settles it as their typing: the entry replaced where it is, not final, the entry ahead kept").toEqual([false, typedKey, ['#e2e_waited', false], true])
  await page.goForward()
  await expect.poll(browserKey, { message: 'Forward still reaches the entry ahead, by its key' }).toBe(aheadKey)
  await page.clock.runFor(50)

  // A TYPED QUERY THAT ITEM CODE SUPERSEDES AND THEN SETS AGAIN, the box focused throughout, on the select's entry,
  // which is FINAL, with an entry ahead of it (another select of the user's, and Back)
  await asUser(page, () => void (window._item('#e2e_waited') as any).select())
  const lastKey = await browserKey()
  expect([await stored(), lastKey == aheadKey], "premise: the user's second select, final, in an entry of its own").toEqual([['#e2e_waited', true], false])
  await page.goBack()
  await expect.poll(browserKey, { message: "Back onto the first select's entry" }).toBe(aheadKey)
  await page.clock.runFor(50)
  await typeOver('e2e typed b')
  expect(await pending(), 'the query typed: pending in the debounce').toBe(true)
  await page.evaluate(
    () =>
      void setTimeout(() => {
        ;(window as any).MindBox.set('e2e typed c')
        ;(window as any).MindBox.set('e2e typed b')
      }),
  )
  await page.clock.runFor(1)
  expect([await pending(), (await stored())[0], await mindbox(page).inputValue()], "item code's two sets wait in the debounce, the box focused").toEqual([true, '#e2e_waits_b', 'e2e typed b'])
  await page.clock.runFor(1_100)
  expect([await pending(), await browserKey(), await stored(), (await keys()).includes(lastKey)], "the query item code set last is item code's, though it is the text the user had typed: written over the entry, final as it was, the entry ahead kept").toEqual([false, aheadKey, ['e2e typed b', true], true])
})

// Selecting an item whose new rank stands at or past the preceding hideIndex (as in tasks.spec.ts
// when a linked viewer selects #lke_solo below tall pinned fillers): onEditorChange lays out before
// raising hideIndex (leaving lastVisible=false and lastScrolledTarget unset), then scrollToNewTarget()
// scrolls directly to the target. After the reader scrolls away and records the new position, a
// subsequent background layout pass (e.g. a deferred tryLayout or window.__layout()) must NOT treat
// the already-shown target as an unscrolled mover and yank the viewport back, overwriting the entry
// that Back later restores
test("a background layout after scrolling away from a newly selected previously-hidden target keeps the reader's position for Back", async ({ page }) => {
  await loadAdmin(page)
  const PAD1 = '#e2e_sel_pad1'
  // An unpinned tall parent keeps TARGET's post-select rank at pinnedCount + 1 (>= pre-select hideIndex
  // even when an earlier serial row leaves one prominent missing-tag item above the cutoff)
  const PARENT = '#e2e_sel_parent'
  const TARGET = '#e2e_sel_parent/target'
  const tallBody = (prefix: string) => Array.from({ length: 45 }, (_, i) => `${prefix} line ${i + 1}`).join('\n')
  await page.evaluate(
    ([p1, parent, tgt, b1, bp, bt]) => {
      void window._create(`${p1} #_pin\n${b1}`)
      void window._create(`${parent}\n${bp}`)
      void window._create(`${tgt}\n${bt}`)
    },
    [PAD1, PARENT, TARGET, tallBody('pad1'), tallBody('parent'), tallBody('target')] as const,
  )
  await expect
    .poll(
      () =>
        page.evaluate(
          labels =>
            labels.every(l => {
              const it = ((window as any).__items as any[]).find(i => i.labelText == l)
              return !!it && !!it.savedId && !it.saving && !it.saveTask && !it.unackedWrites?.length
            }),
          [PAD1, PARENT, TARGET],
        ),
      { message: 'fixtures saved with no write in flight before reload', timeout: 30_000 },
    )
    .toBe(true)
  const [savedPad1, savedParent, savedTarget] = await page.evaluate(
    ([p1, parent, tgt]) =>
      [window._item(p1, true)!.saved_id!, window._item(parent, true)!.saved_id!, window._item(tgt, true)!.saved_id!] as const,
    [PAD1, PARENT, TARGET] as const,
  )

  try {
    // Reload so sessionTime > target.time and PARENT/TARGET start measured (< 100) yet folded past hideIndex
    // on the empty query (fresh page with lastScrolledTarget unset, matching viewer B in tasks.spec.ts)
    await page.reload()
    await waitForApp(page)

    const premise = await page.evaluate(label => {
      const items = (window as any).__items as any[]
      const targetIndex = items.findIndex(i => i.labelText == label)
      return {
        targetIndex,
        hideIndex: (window as any).__hideIndex as number,
        targetId: targetIndex >= 0 ? (items[targetIndex].id as string) : null,
      }
    }, TARGET)
    expect(premise.targetId, 'premise: target item exists after reload').toBeTruthy()
    expect(
      premise.targetIndex,
      `premise: target sits at or past hideIndex on empty query (index=${premise.targetIndex}, hideIndex=${premise.hideIndex})`,
    ).toBeGreaterThanOrEqual(premise.hideIndex)

    // Select the previously-hidden target (same select() path as todoer's linked _open_here)
    await asUser(page, id => void (window._item(id) as any).select(), premise.targetId!)
    await expect(mindbox(page)).toHaveValue(TARGET)
    await expect(page.locator('.column:not(.hidden) .super-container.target')).toBeVisible({ timeout: 10_000 })
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)

    const geom = await page.evaluate(id => {
      const items = (window as any).__items as any[]
      const targetIndex = items.findIndex(i => i.id == id)
      const header = (document.querySelector('.header') as HTMLElement).offsetTop
      const el = document.getElementById('super-container-' + id) as HTMLElement
      const vh = visualViewport!.height
      const scrollTop = document.body.scrollTop
      return {
        targetIndex,
        hideIndex: (window as any).__hideIndex as number,
        header,
        scrollTop,
        targetTop: el.offsetTop,
        inBand: el.offsetTop >= scrollTop && el.offsetTop <= scrollTop + vh - 200,
        targetDest: Math.max(header, el.offsetTop - vh / 4),
        maxScroll: document.body.scrollHeight - document.body.clientHeight,
      }
    }, premise.targetId!)
    expect(
      geom.targetIndex,
      `premise: target's new index (${geom.targetIndex}) stays at or past pre-select hideIndex (${premise.hideIndex})`,
    ).toBeGreaterThanOrEqual(premise.hideIndex)
    expect(
      geom.targetIndex,
      `premise: target's new index (${geom.targetIndex}) is now shown (< ${geom.hideIndex})`,
    ).toBeLessThan(geom.hideIndex)
    expect(
      geom.inBand,
      `premise: direct scroll landed target in the viewport band (targetTop=${geom.targetTop}, scrollTop=${geom.scrollTop})`,
    ).toBe(true)
    const savedY = geom.header + 350
    expect(geom.maxScroll, 'premise: page scrollable past savedY').toBeGreaterThanOrEqual(savedY)
    expect(geom.targetDest - savedY, `premise: targetDest (${geom.targetDest}) sits far below savedY (${savedY})`).toBeGreaterThan(500)

    // Reader scrolls up away from the target and records savedY on TARGET's history entry
    await page.evaluate(y => document.body.scrollTo(0, y), savedY)
    await expect
      .poll(
        () =>
          page.evaluate(y => {
            const st = (window as any)._history?.[(window as any)._history_index]
            return !(window as any)._history_update_pending && st && Math.abs(st.scrollPosition - y) <= 2 && Math.abs(document.body.scrollTop - y) <= 2
          }, savedY),
        { message: `savedY (${savedY}) recorded on TARGET entry`, timeout: 15_000 },
      )
      .toBe(true)

    // Trigger a background layout pass (as a deferred tryLayout does once 500 ms pass after scroll)
    await page.evaluate(() => (window as any).__layout())
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)
    await expect
      .poll(() => page.evaluate(() => !(window as any)._history_update_pending), { message: 'any scroll write settled after layout', timeout: 10_000 })
      .toBe(true)

    const afterLayout = await page.evaluate(() => ({
      live: document.body.scrollTop,
      stored: (window as any)._history?.[(window as any)._history_index]?.scrollPosition as number,
    }))
    expect(
      Math.abs(afterLayout.live - savedY),
      `background layout did not yank viewport back to targetDest (${geom.targetDest}): expected ${savedY}, got ${afterLayout.live}`,
    ).toBeLessThanOrEqual(2)
    expect(
      Math.abs(afterLayout.stored - savedY),
      `background layout did not overwrite stored scrollPosition: expected ${savedY}, got ${afterLayout.stored}`,
    ).toBeLessThanOrEqual(2)

    // Clear to empty query (pushing header-top entry), then Back must restore savedY
    await asUser(page, () => void (window as any).MindBox.clear())
    await expect(mindbox(page)).toHaveValue('')
    await page.evaluate(y => document.body.scrollTo(0, y), geom.header)
    await expect
      .poll(
        () =>
          page.evaluate(y => {
            const st = (window as any)._history?.[(window as any)._history_index]
            return !(window as any)._history_update_pending && st && Math.abs(st.scrollPosition - y) <= 2
          }, geom.header),
        { message: 'cleared entry recorded at header top', timeout: 10_000 },
      )
      .toBe(true)

    await page.goBack()
    await expect(mindbox(page)).toHaveValue(TARGET, { timeout: 10_000 })
    await expect
      .poll(() => page.evaluate(() => !(window as any)._popstate_scroll_pending), { message: 'Back restore settled', timeout: 10_000 })
      .toBe(true)
    await settled(page)
    const afterBack = await scrollTop(page)
    expect(Math.abs(afterBack - savedY), `Back restored savedY (${savedY}, got ${afterBack})`).toBeLessThanOrEqual(2)
  } finally {
    for (const label of [PAD1, PARENT, TARGET]) {
      await page.evaluate(l => void window._item(l, true)?.delete(false), label)
    }
    const db = firestore()
    const del = db.batch()
    for (const id of [savedPad1, savedParent, savedTarget]) del.delete(db.collection('items').doc(id))
    await del.commit()
  }
})

// Positive control (case 1): opening an unmeasured child of an unmeasured tall parent in a wide
// window lands in the parent's column on the direct scroll, then moves to the other column on the
// first measured layout at unchanged width. Because scrollToTarget() syncs only lastVisible and
// leaves lastScrolledTarget unset, that real column move still scrolls the reader to the child even
// after the final size report clears renderingVisibleItems before updateItemLayout tests it.
test('a target that moves to another column on its first measured layout at unchanged width is still scrolled into view', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const IMG_URL = 'https://e2e-held.invalid/target_mark_case1.svg'
  let releaseImg: () => void = () => {}
  let imgRequested: () => void = () => {}
  const imgRequestedP = new Promise<void>(r => {
    imgRequested = r
  })
  const imgReleaseP = new Promise<void>(r => {
    releaseImg = r
  })
  const smallSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#48f"/></svg>'
  await page.route(IMG_URL, async route => {
    imgRequested()
    await imgReleaseP
    await route.fulfill({ status: 200, contentType: 'image/svg+xml', headers: { 'Cache-Control': 'no-store' }, body: smallSvg })
  })

  const SRC_ID = 'e2e-tm-c1-src'
  const PARENT_ID = 'e2e-tm-c1-p'
  const CHILD_ID = 'e2e-tm-c1-c'
  const createdIds = [SRC_ID, PARENT_ID, CHILD_ID]
  const db = firestore()
  let refused = 0
  try {
    // Seed directly in Firestore with timestamps older than the 121 seeded items so both parent and
    // child sit past the first 100 items measured at startup (height === 0, rendered === false).
    // The pinned source (#_pin/2, after the seeded pinned items) puts a small spacer so the column
    // balance keeps the tall parent in its initial column on both the unmeasured and measured passes.
    const batch = db.batch()
    batch.set(db.collection('items').doc(SRC_ID), {
      user: 'anonymous',
      time: 1600000000003,
      text: '#e2e_tm_c1_src #_pin/2\n\n[open child](#e2e_tm_c1_p/c)\n\n<div style="height:180px"></div>',
    })
    batch.set(db.collection('items').doc(PARENT_ID), {
      user: 'anonymous',
      time: 1600000000002,
      text: '#e2e_tm_c1_p\n\n<div style="height:3600px">tall parent for case 1</div>',
    })
    batch.set(db.collection('items').doc(CHILD_ID), {
      user: 'anonymous',
      time: 1600000000001,
      text: `#e2e_tm_c1_p/c\n\nchild body\n\n<img src="${IMG_URL}" _uncached width="24" height="24" style="display:block">`,
    })
    await batch.commit()

    await loadAdmin(page)
    const link = page.locator(`#super-container-${SRC_ID} mark`, { hasText: 'open child' })
    await expect(link).toBeVisible({ timeout: 10_000 })

    const premise = await page.evaluate(
      ([pid, cid]) => {
        const items = (window as any).__items as any[]
        const pIdx = items.findIndex(i => i.id == pid)
        const cIdx = items.findIndex(i => i.id == cid)
        const p = items[pIdx]
        const c = items[cIdx]
        return {
          columns: document.querySelectorAll('.column:not(.hidden)').length,
          width: document.documentElement.clientWidth,
          header: (document.querySelector('.header') as HTMLElement).offsetTop,
          hideIndex: (window as any).__hideIndex as number,
          pIdx,
          cIdx,
          pHeight: p?.height ?? -1,
          cHeight: c?.height ?? -1,
          pRendered: !!p?.rendered,
          cRendered: !!c?.rendered,
        }
      },
      [PARENT_ID, CHILD_ID] as const,
    )
    expect(premise.columns, 'premise: wide viewport lays out two shown columns').toBe(2)
    expect(premise.pIdx, 'premise: parent past initial 100-item startup render').toBeGreaterThanOrEqual(100)
    expect(premise.cIdx, 'premise: child past initial 100-item startup render').toBeGreaterThanOrEqual(100)
    expect([premise.pHeight, premise.cHeight, premise.pRendered, premise.cRendered], 'premise: parent and child start unmeasured').toEqual([
      0,
      0,
      false,
      false,
    ])

    // Click the link to #e2e_tm_c1_p/c; the held image orders the final size report strictly after
    // both direct scrollToNewTarget() callbacks (tick + update_dom) without any timed sleep.
    await link.click()
    await imgRequestedP
    const beforeRelease = await page.evaluate(
      async ([pid, cid]) => {
        await (window as any)._update_dom()
        const items = (window as any).__items as any[]
        const cIdx = items.findIndex(i => i.id == cid)
        const p = items.find(i => i.id == pid)
        const c = items[cIdx]
        const shownCols = [...document.querySelectorAll('.column:not(.hidden)')]
        const pEl = document.getElementById('super-container-' + pid) as HTMLElement | null
        const cEl = document.getElementById('super-container-' + cid) as HTMLElement | null
        const vh = visualViewport!.height
        const scrollTop = document.body.scrollTop
        return {
          cIdx,
          hideIndex: (window as any).__hideIndex as number,
          layoutCount: (window as any).__layoutCount as number,
          width: document.documentElement.clientWidth,
          pCol: pEl ? shownCols.indexOf(pEl.closest('.column')!) : -1,
          cCol: cEl ? shownCols.indexOf(cEl.closest('.column')!) : -1,
          pModelCol: p?.column as number,
          cModelCol: c?.column as number,
          cRendered: !!c?.rendered,
          cTop: cEl?.offsetTop ?? -1,
          scrollTop,
          inBand: !!cEl && cEl.offsetTop >= scrollTop && cEl.offsetTop <= scrollTop + vh - 200,
        }
      },
      [PARENT_ID, CHILD_ID] as const,
    )
    releaseImg()

    expect(
      beforeRelease.cIdx,
      `premise: child's post-rank index (${beforeRelease.cIdx}) stays at or past pre-click hideIndex (${premise.hideIndex})`,
    ).toBeGreaterThanOrEqual(premise.hideIndex)
    expect(beforeRelease.cIdx, 'premise: child is now shown').toBeLessThan(beforeRelease.hideIndex)
    expect(beforeRelease.cRendered, 'premise: held image keeps child unrendered until release').toBe(false)
    expect(
      beforeRelease.cCol,
      `premise: direct scroll lands child in parent's column (${beforeRelease.pCol}) before measured layout`,
    ).toBe(beforeRelease.pCol)
    expect(
      beforeRelease.inBand,
      `first landing puts child in the viewport band (cTop=${beforeRelease.cTop}, scrollTop=${beforeRelease.scrollTop})`,
    ).toBe(true)
    expect(
      beforeRelease.scrollTop - premise.header,
      `first landing scrolled far down below tall parent (scrollTop=${beforeRelease.scrollTop}, header=${premise.header})`,
    ).toBeGreaterThan(1500)

    // Wait for the final size report (img.onload) and the measured layout it triggers to finish
    await expect
      .poll(
        () =>
          page.evaluate(
            ([cid, prevLayouts]) => {
              const c = ((window as any).__items as any[]).find(i => i.id == cid)
              return (
                !!c?.rendered &&
                (window as any).__layoutCount > prevLayouts &&
                !(window as any).__layoutPending &&
                !document.querySelector('#sapper > .loading.visible')
              )
            },
            [CHILD_ID, beforeRelease.layoutCount] as const,
          ),
        { message: 'final size report and measured layout settled', timeout: 15_000 },
      )
      .toBe(true)
    await expect(page.locator(`#super-container-${CHILD_ID}`)).toBeVisible({ timeout: 10_000 })
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)

    const afterLayout = await page.evaluate(
      ([pid, cid]) => {
        const shownCols = [...document.querySelectorAll('.column:not(.hidden)')]
        const pEl = document.getElementById('super-container-' + pid) as HTMLElement
        const cEl = document.getElementById('super-container-' + cid) as HTMLElement
        const vh = visualViewport!.height
        const scrollTop = document.body.scrollTop
        return {
          width: document.documentElement.clientWidth,
          pCol: shownCols.indexOf(pEl.closest('.column')!),
          cCol: shownCols.indexOf(cEl.closest('.column')!),
          cTop: cEl.offsetTop,
          scrollTop,
          inBand: cEl.offsetTop >= scrollTop && cEl.offsetTop <= scrollTop + vh - 200,
        }
      },
      [PARENT_ID, CHILD_ID] as const,
    )
    expect(afterLayout.width, 'viewport width stayed unchanged').toBe(beforeRelease.width)
    expect(
      afterLayout.cCol,
      `measured layout moved child from column ${beforeRelease.cCol} to the other column`,
    ).not.toBe(beforeRelease.cCol)
    expect(afterLayout.cCol, 'child moved out of tall parent column').not.toBe(afterLayout.pCol)
    expect(
      beforeRelease.cTop - afterLayout.cTop,
      `child moved far up the page (${beforeRelease.cTop} -> ${afterLayout.cTop})`,
    ).toBeGreaterThan(1500)
    expect(
      afterLayout.inBand,
      `final position after column move keeps child in viewport band (cTop=${afterLayout.cTop}, scrollTop=${afterLayout.scrollTop})`,
    ).toBe(true)
  } finally {
    releaseImg()
    await page.unroute(IMG_URL).catch(() => {})
    for (const id of createdIds) {
      try {
        await db.collection('items').doc(id).delete()
      } catch {
        refused++
      }
    }
  }
  expect(refused, 'server cleanup deleted every created fixture').toBe(0)
})

// Positive control (case 2): after a direct visit to a previously-folded child below a tall parent
// and an intervening no-target search that raises hideIndex and folds the child away, pasting the
// child's name into the MindBox relies on updateItemLayout's scroll alone. Syncing only lastVisible
// leaves lastScrolledTarget unset across the intervening search so that return visit still scrolls.
test('searching for a previously directly-opened target again in the MindBox after an intervening no-target search still scrolls it into view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const PARENT_ID = 'e2e-tm-c2-p'
  const CHILD_ID = 'e2e-tm-c2-c'
  const NOTE_IDS = Array.from({ length: 8 }, (_, i) => `e2e-tm-c2-n${i}`)
  const createdIds = [PARENT_ID, CHILD_ID, ...NOTE_IDS]
  const db = firestore()
  let refused = 0
  try {
    // Seed with timestamps newer than the seeded items (so startup measures all 10 within the first
    // 100 items) yet strictly before loadAdmin's sessionTime (so all start folded past hideIndex).
    const baseTime = Date.now() - 60_000
    const batch = db.batch()
    batch.set(db.collection('items').doc(PARENT_ID), {
      user: 'anonymous',
      time: baseTime,
      text: '#e2e_tm_c2_p\n\n<div style="height:3000px">tall parent for case 2</div>',
    })
    batch.set(db.collection('items').doc(CHILD_ID), {
      user: 'anonymous',
      time: baseTime - 1000,
      text: '#e2e_tm_c2_p/c\n\nchild body for case 2',
    })
    NOTE_IDS.forEach((id, i) => {
      batch.set(db.collection('items').doc(id), {
        user: 'anonymous',
        time: baseTime - (i + 2) * 1000,
        text: `#e2e_tm_c2_n${i} e2e_tm_c2_note body ${i}`,
      })
    })
    await batch.commit()

    await loadAdmin(page)
    await expect
      .poll(() => page.evaluate(() => !(window as any).__layoutPending), { message: 'startup background layout settled', timeout: 15_000 })
      .toBe(true)
    const premise = await page.evaluate(
      ([pid, cid]) => {
        const items = (window as any).__items as any[]
        const p = items.find(i => i.id == pid)
        const cIdx = items.findIndex(i => i.id == cid)
        const c = items[cIdx]
        return {
          hideIndex: (window as any).__hideIndex as number,
          header: (document.querySelector('.header') as HTMLElement).offsetTop,
          cIdx,
          pHeight: p?.height ?? 0,
          cHeight: c?.height ?? 0,
          pRendered: !!p?.rendered,
          cRendered: !!c?.rendered,
        }
      },
      [PARENT_ID, CHILD_ID] as const,
    )
    expect(premise.pHeight, 'premise: parent measured at startup').toBeGreaterThan(2500)
    expect(premise.cHeight, 'premise: child measured at startup').toBeGreaterThan(0)
    expect([premise.pRendered, premise.cRendered], 'premise: parent and child rendered at startup').toEqual([true, true])
    expect(premise.cIdx, 'premise: child starts folded past hideIndex').toBeGreaterThanOrEqual(premise.hideIndex)

    // 1. Open the previously-folded child directly (no intervening layout follows)
    await asUser(page, id => void (window._item(id) as any).select(), CHILD_ID)
    await expect(mindbox(page)).toHaveValue('#e2e_tm_c2_p/c')
    await expect(page.locator(`#super-container-${CHILD_ID}.target`)).toBeVisible({ timeout: 10_000 })
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)

    const afterDirect = await page.evaluate(cid => {
      const items = (window as any).__items as any[]
      const cIdx = items.findIndex(i => i.id == cid)
      const cEl = document.getElementById('super-container-' + cid) as HTMLElement
      const vh = visualViewport!.height
      const scrollTop = document.body.scrollTop
      return {
        cIdx,
        hideIndex: (window as any).__hideIndex as number,
        layoutCount: (window as any).__layoutCount as number,
        layoutPending: !!(window as any).__layoutPending,
        cTop: cEl.offsetTop,
        scrollTop,
        inBand: cEl.offsetTop >= scrollTop && cEl.offsetTop <= scrollTop + vh - 200,
      }
    }, CHILD_ID)
    expect(afterDirect.cIdx, 'premise: direct visit ranked child at or past pre-select hideIndex').toBeGreaterThanOrEqual(premise.hideIndex)
    expect(afterDirect.inBand, 'premise: direct visit landed child in viewport band').toBe(true)
    expect(afterDirect.scrollTop - premise.header, 'premise: direct visit scrolled far down below tall parent').toBeGreaterThan(1500)
    expect(afterDirect.layoutPending, 'premise: no background layout pending after direct visit').toBe(false)

    // 2. Return to the header and apply a no-target search that raises hideIndex and folds the child
    await page.evaluate(y => document.body.scrollTo(0, y), premise.header)
    await focusMindbox(page)
    await mindbox(page).fill('e2e_tm_c2_note')
    await expect
      .poll(
        () =>
          page.evaluate(cid => {
            const items = (window as any).__items as any[]
            const cIdx = items.findIndex(i => i.id == cid)
            return !(window as any)._editor_change_pending && (window as any)._mindboxApplied === 'e2e_tm_c2_note' && cIdx >= (window as any).__hideIndex
          }, CHILD_ID),
        { message: 'intervening no-target search applied and folded child away', timeout: 10_000 },
      )
      .toBe(true)
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)

    const afterSearch = await page.evaluate(cid => {
      const items = (window as any).__items as any[]
      const cIdx = items.findIndex(i => i.id == cid)
      return {
        hideIndex: (window as any).__hideIndex as number,
        cIdx,
        hasTarget: !!document.querySelector('.super-container.target'),
        scrollTop: document.body.scrollTop,
        layoutCount: (window as any).__layoutCount as number,
      }
    }, CHILD_ID)
    expect(afterSearch.hasTarget, 'premise: intervening search has no target').toBe(false)
    expect(afterSearch.hideIndex, 'premise: intervening search raised hideIndex past child rank').toBeGreaterThan(afterDirect.cIdx)
    expect(afterSearch.cIdx, 'premise: child is folded again after search').toBeGreaterThanOrEqual(afterSearch.hideIndex)
    expect(Math.abs(afterSearch.scrollTop - premise.header), 'premise: viewport is at the header').toBeLessThanOrEqual(2)
    expect(afterSearch.layoutCount, 'premise: no extra background layout ran between direct visit and search').toBe(afterDirect.layoutCount + 1)

    // 3. Paste the child's name into the focused MindBox (layout-only path, no select())
    await expect(mindbox(page)).toBeFocused()
    await mindbox(page).fill('#e2e_tm_c2_p/c')
    await expect
      .poll(
        () =>
          page.evaluate(cid => {
            const el = document.querySelector('.column:not(.hidden) .super-container.target')
            return !(window as any)._editor_change_pending && (window as any)._mindboxApplied === '#e2e_tm_c2_p/c' && el?.id === 'super-container-' + cid
          }, CHILD_ID),
        { message: 'MindBox query for child applied', timeout: 10_000 },
      )
      .toBe(true)
    await expect(page.locator(`#super-container-${CHILD_ID}.target`)).toBeVisible({ timeout: 10_000 })
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)

    const afterRevisit = await page.evaluate(cid => {
      const items = (window as any).__items as any[]
      const cIdx = items.findIndex(i => i.id == cid)
      const cEl = document.getElementById('super-container-' + cid) as HTMLElement
      const vh = visualViewport!.height
      const scrollTop = document.body.scrollTop
      return {
        cIdx,
        cTop: cEl.offsetTop,
        scrollTop,
        inBand: cEl.offsetTop >= scrollTop && cEl.offsetTop <= scrollTop + vh - 200,
      }
    }, CHILD_ID)
    expect(
      afterRevisit.cIdx,
      `premise: child returned at index ${afterRevisit.cIdx} inside preceding cutoff ${afterSearch.hideIndex}`,
    ).toBeLessThan(afterSearch.hideIndex)
    expect(afterRevisit.cTop - premise.header, 'premise: child stands far down below tall parent').toBeGreaterThan(1500)
    expect(
      afterRevisit.inBand,
      `searching for the same child again in the MindBox scrolls it into the viewport band (cTop=${afterRevisit.cTop}, scrollTop=${afterRevisit.scrollTop})`,
    ).toBe(true)
  } finally {
    for (const id of createdIds) {
      try {
        await db.collection('items').doc(id).delete()
      } catch {
        refused++
      }
    }
  }
  expect(refused, 'server cleanup deleted every created fixture').toBe(0)
})

// BACK AND FORWARD RESTORE THE POSITION BEFORE THE FIRST PAINT (the owner, 2026-12-12: "on iphone,
// the back gesture (swipe from lefy edge) works but causes a brief flicker. in the case where back
// is near top, it seems to momentarily (maybe within 150ms or so) scroll down a couple screens
// around where the first toggle is and then back up to where it should be"). Before this fix
// onPopState scrolled only after update_dom() (tick + two animation frames), so after Svelte
// flushed the reached entry's list into the DOM, Frame 1 sampled that list at the departed view's
// scroll position (or clamped to the bottom of the shorter list, beside its .toggle.show) before
// Frame 2 snapped it to the entry's saved position. Built on the phone-width probe: records from
// popstate through settlement plus one frame, asserts the reached list is in a shown column on the
// first and last samples, NO sample showing the reached list sits more than 50 px from its target
// position, and the final sample lands within 2 px, across Back (mid and deep/clamped against A's
// returned maximum), Forward, Back to an entry not near the top, and a history link traversal
test("Back and Forward at phone width restore the entry's scroll position before the first paint: no recorded frame shows the reached list at the departed position, and a history link still skips the scroll", async ({ browser }) => {
  const IPHONE = {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18_0 Mobile/15E148 Safari/604.1',
  }
  const db = firestore()
  const now = Date.now()
  const filler = (tag: string, n: number) =>
    Array.from({ length: 10 }, (_, k) => `Paragraph ${k + 1} for ${tag} item ${n}: lorem ipsum dolor sit amet.`).join('\n\n')
  const seededIds: string[] = []
  const batch = db.batch()
  const aItems = [
    { id: 'e2e_bf_only_a', text: `#e2e_bf_only_a Unique to entry A.\n\n${filler('A-only', 0)}`, time: now + 7000 },
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `e2e_bf_a_${i + 1}`,
      text: `#e2e_bf_a_${i + 1} Recent item ${i + 1} for entry A.\n\n${filler('A', i + 1)}`,
      time: now + (6 - i) * 1000,
    })),
  ]
  const oldBase = now - 30 * 86400 * 1000
  const bItems = Array.from({ length: 12 }, (_, i) => ({
    id: `e2e_bf_b_${i + 1}`,
    text: `#e2e_bf_b_${i + 1} #e2e_bf_b Target list item ${i + 1}.\n\n${filler('B', i + 1)}`,
    time: oldBase - i * 1000,
  }))
  for (const it of [...aItems, ...bItems]) {
    seededIds.push(it.id)
    batch.set(db.collection('items').doc(it.id), { user: 'anonymous', text: it.text, time: it.time })
  }
  await batch.commit()

  const context = await browser.newContext(IPHONE)
  await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
  const phone = await context.newPage()
  try {
    await loadAnonymous(phone)
    const aInit = await phone.evaluate(() => ({
      isIOS: !!document.querySelector('.top-edge'),
      scrollRestoration: history.scrollRestoration,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      scrollHeight: document.body.scrollHeight,
      clientHeight: document.body.clientHeight,
      firstToggleTop: (document.querySelector('.toggle') as HTMLElement | null)?.offsetTop ?? null,
      onlyA: !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_only_a'),
      onlyB: !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_b_1'),
    }))
    expect(aInit.isIOS, 'premise: phone context runs iOS branch').toBe(true)
    expect(aInit.scrollRestoration, 'premise: SvelteKit keeps history.scrollRestoration manual').toBe('manual')
    expect([aInit.onlyA, aInit.onlyB], 'premise: Entry A shows only A items in a shown column').toEqual([true, false])
    expect(aInit.firstToggleTop, 'premise: Entry A has a toggle below the header').toBeGreaterThan(aInit.headerTop)

    const top = aInit.headerTop
    const scrollAndRecord = async (targetY: number) => {
      await phone.evaluate(y => document.body.scrollTo(0, y), targetY)
      await expect
        .poll(
          () =>
            phone.evaluate(() => {
              const st = (window as any)._history?.[(window as any)._history_index]
              return !(window as any)._history_update_pending && st ? Math.abs(st.scrollPosition - document.body.scrollTop) <= 2 : false
            }),
          { message: `scroll position near ${targetY} recorded on current entry`, timeout: 15_000 },
        )
        .toBe(true)
      const actual = await scrollTop(phone)
      expect(Math.abs(actual - targetY), `scroll reached ${targetY}`).toBeLessThanOrEqual(2)
      return actual
    }
    await scrollAndRecord(top)

    // Entry B ("#e2e_bf_b"): distinct list, expanded tall enough to scroll both within and past A's returned maxScroll
    await asUser(phone, q => (window as any).MindBox.set(q), '#e2e_bf_b')
    await expect(mindbox(phone)).toHaveValue('#e2e_bf_b')
    await expect
      .poll(
        () =>
          phone.evaluate(() => ({
            onlyA: !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_only_a'),
            onlyB: !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_b_1'),
          })),
        { message: 'Entry B list replaced Entry A in DOM', timeout: 15_000 },
      )
      .toEqual({ onlyA: false, onlyB: true })
    for (let k = 0; k < 2; k++) {
      const sh = await phone.evaluate(() => document.body.scrollHeight)
      if (sh > aInit.scrollHeight + 2500) break
      const btn = phone.locator('.toggle.show').first()
      if ((await btn.count()) === 0) break
      const prevSh = sh
      await btn.click()
      await expect
        .poll(() => phone.evaluate(() => document.body.scrollHeight), { message: 'Entry B expanded', timeout: 15_000 })
        .toBeGreaterThan(prevSh)
    }
    const bScrollHeight = await phone.evaluate(() => document.body.scrollHeight)
    const aMaxScroll = aInit.scrollHeight - aInit.clientHeight
    const bMid = Math.min(aMaxScroll - 200, top + 1700)
    expect(bMid - top, 'premise: bMid sits ~2 screens below header').toBeGreaterThan(1000)

    type Frame = { frame: number; scrollTop: number; onlyA: boolean; onlyB: boolean; pending: boolean }
    const measureTraversal = async (
      trigger: () => Promise<unknown>,
      isReached: (f: Frame) => boolean,
      targetY: number,
      label: string,
    ) => {
      await phone.evaluate(() => {
        const w = window as any
        w.__bf_frames = [] as Frame[]
        w.__bf_done = false
        window.addEventListener(
          'popstate',
          () => {
            let n = 0
            let settledSeen = false
            const step = () => {
              n++
              const pending = !!w._popstate_scroll_pending
              w.__bf_frames.push({
                frame: n,
                scrollTop: Math.round(document.body.scrollTop * 10) / 10,
                onlyA: !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_only_a'),
                onlyB: !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_b_1'),
                pending,
              })
              if (settledSeen) {
                w.__bf_done = true
                return
              }
              if (!pending) settledSeen = true
              if (n < 120) requestAnimationFrame(step)
              else w.__bf_done = true
            }
            requestAnimationFrame(step)
          },
          { once: true },
        )
      })
      await trigger()
      await expect
        .poll(() => phone.evaluate(() => !!(window as any).__bf_done && !(window as any)._popstate_scroll_pending), {
          message: `${label}: recorded through settlement plus one frame`,
          timeout: 15_000,
        })
        .toBe(true)
      const frames = (await phone.evaluate(() => {
        const w = window as any
        const out = w.__bf_frames as Frame[]
        delete w.__bf_frames
        delete w.__bf_done
        return out
      })) as Frame[]
      expect(frames.length, `${label}: recorded at least settlement + 1 frame`).toBeGreaterThanOrEqual(2)
      expect(isReached(frames[0]), `${label}: first sample shows reached list in a shown column`).toBe(true)
      expect(isReached(frames[frames.length - 1]), `${label}: last sample still shows reached list in a shown column`).toBe(true)
      const reached = frames.filter(isReached)
      const wrong = reached.filter(f => Math.abs(f.scrollTop - targetY) > 50)
      expect(wrong, `${label}: no frame showing reached list may sit > 50 px from ${targetY}`).toEqual([])
      expect(
        Math.abs(frames[frames.length - 1].scrollTop - targetY),
        `${label}: final offset within 2 px of ${targetY} (got ${frames[frames.length - 1].scrollTop})`,
      ).toBeLessThanOrEqual(2)
    }

    // 1. Back to Entry A (at top) from Entry B scrolled ~2 screens down (within A's maxScroll)
    await scrollAndRecord(bMid)
    await measureTraversal(
      () => phone.evaluate(() => history.back()),
      f => f.onlyA && !f.onlyB,
      top,
      'Back to Entry A (near top) from Entry B (~2 screens down)',
    )
    // Read Entry A's returned maximum scroll after returning to A (A can grow slightly on return)
    const aReturnedMax = await phone.evaluate(() => document.body.scrollHeight - document.body.clientHeight)

    // 2. Forward to Entry B (saved at bMid) from Entry A (at top)
    await measureTraversal(
      () => phone.evaluate(() => history.forward()),
      f => f.onlyB && !f.onlyA,
      bMid,
      'Forward to Entry B (~2 screens down) from Entry A (near top)',
    )

    // 3. Back to Entry A (at top) from Entry B scrolled past A's returned maxScroll (browser clamps beside A's .toggle.show)
    const bDeep = Math.min(bScrollHeight - aInit.clientHeight - 50, Math.max(aInit.scrollHeight, aReturnedMax + aInit.clientHeight) + 800)
    expect(bDeep, 'premise: bDeep exceeds Entry A initial and returned maxScroll').toBeGreaterThan(Math.max(aMaxScroll, aReturnedMax) + 200)
    await scrollAndRecord(bDeep)
    // A background layout (e.g. renderRange completing) after Forward restored Entry B's larger
    // hideIndex must not treat newly revealed items as movers and scroll the viewport back up
    await phone.evaluate(() => (window as any).__layout?.())
    await phone.evaluate(() => (window as any)._update_dom())
    expect(Math.abs((await scrollTop(phone)) - bDeep), `background layout keeps deep scroll ${bDeep}`).toBeLessThanOrEqual(2)
    await measureTraversal(
      () => phone.evaluate(() => history.back()),
      f => f.onlyA && !f.onlyB,
      top,
      'Back to Entry A (near top) from deep Entry B (clamped)',
    )
    const aAfterDeepMax = await phone.evaluate(() => document.body.scrollHeight - document.body.clientHeight)
    expect(bDeep, 'premise: bDeep also exceeded Entry A returned maxScroll on the deep Back').toBeGreaterThan(aAfterDeepMax + 200)

    // 4. Back to Entry A NOT near top (aNotTop) from Entry B at top
    const aNotTop = Math.min(aMaxScroll - 100, top + 1500)
    await scrollAndRecord(aNotTop)
    await phone.evaluate(() => history.forward())
    await expect(mindbox(phone)).toHaveValue('#e2e_bf_b')
    await expect
      .poll(() => phone.evaluate(() => !(window as any)._popstate_scroll_pending), { timeout: 15_000 })
      .toBe(true)
    await scrollAndRecord(top)
    await measureTraversal(
      () => phone.evaluate(() => history.back()),
      f => f.onlyA && !f.onlyB,
      aNotTop,
      'Back to Entry A (not near top) from Entry B (near top)',
    )

    // 5. History link traversal (skipScrollForPopState): skips scrolling to the target entry's saved position
    await phone.evaluate(() => history.forward())
    await expect(mindbox(phone)).toHaveValue('#e2e_bf_b')
    await expect
      .poll(() => phone.evaluate(() => !(window as any)._popstate_scroll_pending), { timeout: 15_000 })
      .toBe(true)
    await scrollAndRecord(bMid)
    await asUser(phone, () => void (window._item('#e2e_bf_only_a') as any).select())
    await expect(mindbox(phone)).toHaveValue('#e2e_bf_only_a')
    await expect
      .poll(() => phone.evaluate(() => !!document.querySelector('.column:not(.hidden) #super-container-e2e_bf_only_a') && !document.querySelector('.column:not(.hidden) #super-container-e2e_bf_b_1')), { timeout: 15_000 })
      .toBe(true)
    // let select()'s own update_dom().then(scrollToTarget) finish before scrolling above the header
    await phone.evaluate(() => (window as any)._update_dom())
    await settled(phone)
    const aboveHeader = top - 150
    await scrollAndRecord(aboveHeader)
    const link = phone.locator('.history-item:not(.current)', { hasText: '#e2e_bf_b' }).first()
    await expect(link, 'premise: history link to #e2e_bf_b is rendered above the header').toHaveCount(1)
    await measureTraversal(
      () => link.dispatchEvent('mousedown'),
      f => f.onlyB && !f.onlyA,
      aboveHeader,
      'History link to Entry B skips scroll restore',
    )
  } finally {
    await context.close()
    const del = db.batch()
    for (const id of seededIds) del.delete(db.collection('items').doc(id))
    await del.commit()
  }
})

// B1 (back_flicker review 0): selecting B right before going Back to a tall named item A queues
// B's update_dom().then(scrollToTarget), which looks up the CURRENT .super-container.target (now A)
// in Frame 2 and yanks A up to its heading. Because no reader input intervened (readerScrollSeq is
// unchanged), Back's late pass must correct that yank back to A's saved scroll position so both the
// live viewport and the stored history entry keep A's saved position
test("a prior selection's queued target scroll does not overwrite Back's saved position on a tall named item", async ({ page }) => {
  await loadAdmin(page)
  const A = '#e2e_b1_a'
  const B = '#e2e_b1_b'
  const tallBody = Array.from({ length: 65 }, (_, i) => `B1 paragraph ${i + 1}: filler text to keep heading far above saved viewport.`).join('\n\n')
  await page.evaluate(([a, b, body]) => {
    void window._create(`${a}\n\n${body}`)
    void window._create(`${b} short target`)
  }, [A, B, tallBody] as const)
  await expect.poll(() => savedId(page, A), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => savedId(page, B), { timeout: 30_000 }).toBeTruthy()
  const [idA, idB] = await page.evaluate(([a, b]) => [window._item(a, true)!.id, window._item(b, true)!.id] as const, [A, B] as const)
  const [savedIdA, savedIdB] = await page.evaluate(([a, b]) => [window._item(a, true)!.saved_id!, window._item(b, true)!.saved_id!] as const, [A, B] as const)

  try {
    await asUser(page, id => void (window._item(id) as any).select(), idA)
    await expect(mindbox(page)).toHaveValue(A)
    await page.evaluate(() => (window as any)._update_dom())
    await settled(page)

    const geom = await page.evaluate(id => {
      const header = (document.querySelector('.header') as HTMLElement).offsetTop
      const el = document.getElementById('super-container-' + id) as HTMLElement
      const maxScroll = document.body.scrollHeight - document.body.clientHeight
      return { header, headingTop: el.offsetTop, maxScroll, vh: visualViewport!.height }
    }, idA)
    const savedA = Math.min(geom.maxScroll - 50, geom.headingTop + 900)
    expect(savedA - geom.headingTop, "premise: A's heading sits well above its saved viewport").toBeGreaterThan(500)
    const targetDest = Math.max(geom.header, geom.headingTop - geom.vh / 4)
    expect(savedA - targetDest, 'premise: scrolling to A heading moves > 400 px away from savedA').toBeGreaterThan(400)

    await page.evaluate(y => document.body.scrollTo(0, y), savedA)
    await expect
      .poll(
        () =>
          page.evaluate(y => {
            const st = (window as any)._history?.[(window as any)._history_index]
            return !(window as any)._history_update_pending && st && Math.abs(st.scrollPosition - y) <= 2 && Math.abs(document.body.scrollTop - y) <= 2
          }, savedA),
        { message: 'savedA recorded on Entry A', timeout: 15_000 },
      )
      .toBe(true)

    // Hold animation frames in a single FIFO queue across BOTH a real selection of B and Back to A,
    // then release Frame 1 and Frame 2 in registration order
    await page.evaluate(() => {
      const w = window as any
      w.__b1_origRaf = window.requestAnimationFrame.bind(window)
      w.__b1_q = [] as FrameRequestCallback[]
      window.requestAnimationFrame = (cb => {
        w.__b1_q.push(cb)
        return w.__b1_q.length
      }) as typeof requestAnimationFrame
    })

    // Real selection of B while frames are held (records savedA on A and queues B's update_dom().then(scrollToTarget))
    await asUser(page, id => void (window._item(id) as any).select(), idB)
    await expect(mindbox(page)).toHaveValue(B)
    const afterSelectB = await page.evaluate(
      () => new Promise<number>(resolve => setTimeout(() => resolve((window as any).__b1_q.length as number), 0)),
    )
    expect(afterSelectB, "premise: selecting B queued its update_dom() frame callback before Back").toBeGreaterThan(0)

    // Go Back to A before B's first frame runs; Back's early scroll and update_dom() append AFTER B's callback
    await page.goBack()
    await expect(mindbox(page)).toHaveValue(A)
    const frameResult = await page.evaluate(
      () =>
        new Promise<{
          f1Count: number
          afterF1: number
          f2Count: number
          scrollCallsDuringF2: number[]
          afterF2: number
          pendingAfterF2: boolean
        }>(resolve =>
          setTimeout(async () => {
            const w = window as any
            const q = w.__b1_q as FrameRequestCallback[]
            // Frame 1 in registration order: B's 1st rAF queues B's 2nd rAF first; Back's early scroll lands at savedA; Back's 1st rAF queues Back's 2nd rAF second
            const f1 = q.splice(0)
            for (const cb of f1) cb(performance.now())
            await Promise.resolve()
            await Promise.resolve()
            const afterF1 = document.body.scrollTop

            // Frame 2 in registration order: B's 2nd rAF runs scrollToTarget() (yanking up to A's heading), then Back's 2nd rAF corrects back to savedA
            const scrollCallsDuringF2: number[] = []
            const origBodyScrollTo = document.body.scrollTo.bind(document.body)
            document.body.scrollTo = function (...args: any[]) {
              const res = origBodyScrollTo(...(args as [number, number]))
              scrollCallsDuringF2.push(Math.round(document.body.scrollTop))
              return res
            }
            const f2 = q.splice(0)
            for (const cb of f2) cb(performance.now())
            await Promise.resolve()
            await Promise.resolve()
            document.body.scrollTo = origBodyScrollTo

            // Restore real rAF and drain any remaining queued callbacks
            const orig = w.__b1_origRaf as typeof requestAnimationFrame
            window.requestAnimationFrame = orig
            for (const cb of q.splice(0)) orig(cb)
            delete w.__b1_origRaf
            delete w.__b1_q
            resolve({
              f1Count: f1.length,
              afterF1,
              f2Count: f2.length,
              scrollCallsDuringF2,
              afterF2: document.body.scrollTop,
              pendingAfterF2: !!w._popstate_scroll_pending,
            })
          }, 0),
        ),
    )

    expect(Math.abs(frameResult.afterF1 - savedA), `premise: Frame 1 restored savedA (${savedA})`).toBeLessThanOrEqual(2)
    expect(
      frameResult.scrollCallsDuringF2.some(y => Math.abs(y - targetDest) <= 20),
      `premise: B's stale Frame 2 callback actually yanked toward A's heading (~${Math.round(targetDest)}; calls=${JSON.stringify(frameResult.scrollCallsDuringF2)})`,
    ).toBe(true)
    expect(frameResult.pendingAfterF2, 'Back restore settled after Frame 2').toBe(false)
    expect(Math.abs(frameResult.afterF2 - savedA), `Back's late pass corrected Frame 2 back to savedA (${savedA}, got ${frameResult.afterF2})`).toBeLessThanOrEqual(2)

    // Wait for the 250 ms history scroll write to settle, then verify BOTH live and stored positions equal savedA
    // (two real frames and the timers due first: the correction's scroll event must reach onScroll before the poll)
    await settled(page)
    await expect
      .poll(() => page.evaluate(() => !(window as any)._history_update_pending && !(window as any)._popstate_scroll_pending), {
        message: 'callbacks and scroll write settled',
        timeout: 15_000,
      })
      .toBe(true)
    const final = await page.evaluate(() => ({
      live: document.body.scrollTop,
      historyState: history.state?.scrollPosition as number,
      sessionEntry: (window as any)._history[(window as any)._history_index]?.scrollPosition as number,
    }))
    expect(Math.abs(final.live - savedA), `live scrollTop stays at savedA (${savedA}, got ${final.live})`).toBeLessThanOrEqual(2)
    expect(Math.abs(final.historyState - savedA), `history.state.scrollPosition stays at savedA (${savedA}, got ${final.historyState})`).toBeLessThanOrEqual(2)
    expect(Math.abs(final.sessionEntry - savedA), `session entry scrollPosition stays at savedA (${savedA}, got ${final.sessionEntry})`).toBeLessThanOrEqual(2)
  } finally {
    await page.evaluate(() => {
      const w = window as any
      if (w.__b1_origRaf) {
        window.requestAnimationFrame = w.__b1_origRaf
        delete w.__b1_origRaf
        delete w.__b1_q
      }
    })
    for (const label of [A, B]) {
      await page.evaluate(l => void window._item(l, true)?.delete(false), label)
    }
    // the page's deletes can still be in flight: both fixtures also go on the server, and a failed commit fails the row
    const db = firestore()
    const del = db.batch()
    for (const id of [savedIdA, savedIdB]) del.delete(db.collection('items').doc(id))
    await del.commit()
  }
})
