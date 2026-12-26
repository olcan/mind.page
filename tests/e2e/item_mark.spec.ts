import { readFileSync } from 'fs'
import { resolve } from 'path'
import vm from 'vm'
import { expect, test, type Page } from '@playwright/test'
import { loadAnonymous } from './helpers.js'

// The app's item-mark element (.item-mark, window._set_item_marks, window._handleItemMarkClick):
// rendering in both places with its title, click separation from the number and the item,
// press-released-off-mark consumption, item-authored lookalike protection, emulated-finger tap on
// digits beside a mark, editor focus/draft preservation, no-op on equal calls (verified with
// MutationObserver.takeRecords() and HTMLElement.prototype.offsetHeight instrumentation), and
// pixel-by-pixel look parity using the shipping vault.md stylesheets at 1x and 2x (desktop and phone).

function loadVaultMarkCss(): { released: (id: string) => string; element: () => string } {
  const path = resolve(process.env.MIND_ITEMS_DIR ?? '../mind.items', 'vault.md')
  const text = readFileSync(path, 'utf8')
  const block = text.match(/```js:js_removed\n([\s\S]*?)\n```/)
  if (!block) throw new Error(`no js:js_removed block in ${path}`)
  const ctx = vm.createContext({
    Object,
    Array,
    Map,
    Set,
    RegExp,
    Math,
    Date,
    JSON,
    Number,
    String,
    Boolean,
    encodeURIComponent,
    keys: Object.keys,
    entries: Object.entries,
    values: Object.values,
    _this: { deephash: 'test', id: 'vault', store: {} },
  })
  vm.runInContext(block[1], ctx)
  const watchedCss = vm.runInContext('vault_watched_css', ctx) as (ids: string[], all?: boolean) => string
  const watchedElementCss = vm.runInContext('vault_watched_element_css', ctx) as () => string
  if (typeof watchedCss != 'function' || typeof watchedElementCss != 'function')
    throw new Error(`vault_watched_css / vault_watched_element_css missing in ${path}`)
  return { released: (id: string) => watchedCss([id]), element: () => watchedElementCss() }
}

const firstShown = (page: Page) =>
  page.evaluate(
    () =>
      document
        .querySelector('.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id]')
        ?.getAttribute('data-item-id') ?? null,
  )

async function diffPixels(page: Page, pngA: string, pngB: string) {
  return page.evaluate(
    async ([a, b]) => {
      const decode = async (b64: string) => {
        const img = new Image()
        img.src = 'data:image/png;base64,' + b64
        await img.decode()
        const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height })
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        return ctx.getImageData(0, 0, img.width, img.height)
      }
      const [ia, ib] = [await decode(a), await decode(b)]
      if (ia.width !== ib.width || ia.height !== ib.height)
        return { sameSize: false, sizeA: [ia.width, ia.height], sizeB: [ib.width, ib.height], diff: -1, maxDelta: -1, sparkleA: 0, sparkleB: 0 }
      let diff = 0
      let maxDelta = 0
      let sparkleA = 0
      let sparkleB = 0
      const samples: unknown[] = []
      for (let i = 0; i < ia.data.length; i += 4) {
        if (ia.data[i + 2] - ia.data[i] > 25 && ia.data[i + 2] - ia.data[i + 1] > ia.data[i + 1] - ia.data[i]) sparkleA++
        if (ib.data[i + 2] - ib.data[i] > 25 && ib.data[i + 2] - ib.data[i + 1] > ib.data[i + 1] - ib.data[i]) sparkleB++
        const d = Math.max(
          Math.abs(ia.data[i] - ib.data[i]),
          Math.abs(ia.data[i + 1] - ib.data[i + 1]),
          Math.abs(ia.data[i + 2] - ib.data[i + 2]),
          Math.abs(ia.data[i + 3] - ib.data[i + 3]),
        )
        if (d > 0) {
          diff++
          if (d > maxDelta) maxDelta = d
          if (samples.length < 8) {
            const p = i / 4
            samples.push({
              x: p % ia.width,
              y: Math.floor(p / ia.width),
              a: [...ia.data.slice(i, i + 4)],
              b: [...ib.data.slice(i, i + 4)],
            })
          }
        }
      }
      return { sameSize: true, sizeA: [ia.width, ia.height], sizeB: [ib.width, ib.height], diff, maxDelta, sparkleA, sparkleB, samples }
    },
    [pngA, pngB] as const,
  )
}

test('an item mark renders in both places with its title, takes its own click without selecting or editing, keeps editor focus and draft, and redraws nothing on equal calls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 800 })
  await loadAnonymous(page)
  const errors: string[] = []
  page.on('pageerror', err => errors.push(String(err)))

  const css = loadVaultMarkCss()
  const shownIds = await page.evaluate(() =>
    [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id]')]
      .slice(0, 2)
      .map(el => el.getAttribute('data-item-id')!),
  )
  const [id, otherId] = shownIds
  expect(id && otherId).toBeTruthy()
  const box = `.column:not(.hidden) .container[data-item-id="${id}"]`
  const otherBox = `.column:not(.hidden) .container[data-item-id="${otherId}"]`
  await page.addStyleTag({ content: css.element() })

  // Install a wrapper around window._handleItemMarkClick (default exists and does nothing)
  const hadDefault = await page.evaluate(() => {
    const app = window as any
    const exists = typeof app._handleItemMarkClick == 'function'
    const orig = app._handleItemMarkClick
    app.__markClicks = []
    app._handleItemMarkClick = (clickedId: string, e: MouseEvent) => {
      app.__markClicks.push({ id: clickedId, type: e?.type ?? null, targetClass: (e?.target as HTMLElement)?.className ?? null })
      return orig(clickedId, e)
    }
    return exists
  })
  expect(hadDefault, 'app exposes default window._handleItemMarkClick').toBe(true)

  const TITLE = 'claude is watching (3s delay)\nclick to poke'
  const before = await page.evaluate(id => {
    const raw = (window.__items as any[]).find(it => it.id == id)
    return {
      index: raw.index as number,
      order: (window.__items as any[]).map(it => it.id),
      height: raw.height as number,
      time: raw.time as number,
      saves: (raw.saveSeq ?? 0) as number,
    }
  }, id)

  // Set per-item mark
  const firstSet = await page.evaluate(([id, title]) => (window as any)._set_item_marks({ [id]: title }), [id, TITLE])
  expect(firstSet).toBe(true)

  const readMark = () =>
    page.evaluate(box => {
      const container = document.querySelector(box) as HTMLElement
      const index = container.querySelector('.item-menu > .index') as HTMLElement
      const mark = index.querySelector(':scope > .item-mark') as HTMLElement | null
      return {
        marked: container.classList.contains('item-marked'),
        count: index.querySelectorAll('.item-mark').length,
        empty: mark ? mark.childNodes.length === 0 : null,
        title: mark?.getAttribute('title') ?? null,
        firstIsText: index.firstChild?.nodeType === Node.TEXT_NODE,
        digits: index.textContent?.trim() ?? '',
      }
    }, box)
  expect(await readMark()).toEqual({
    marked: true,
    count: 1,
    empty: true,
    title: TITLE,
    firstIsText: true,
    digits: String(before.index + 1),
  })

  // Drain any startup layout timer queued during initial render (onItemResized -> tryLayout)
  // before measuring layout deltas.
  await expect.poll(() => page.evaluate(() => (window as any).__layoutPending)).toBe(false)

  // Equal call redraws nothing and causes zero DOM mutations, offsetHeight reads, layout passes,
  // ranking changes, or saves. Uses takeRecords() BEFORE disconnect(), proves a deliberate write
  // and deliberate offsetHeight read are seen by the instrumentation, and checks both an equal
  // call and a changed call (including the [defaultTitle, overrides] tuple form).
  const settleCheck = await page.evaluate(
    async ([box, otherBox, id, title]) => {
      const settled = () =>
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 100))))
      const container = document.querySelector(box) as HTMLElement
      const ownHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!
      let heightReads = 0
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
        configurable: true,
        get(this: HTMLElement) {
          if (this.matches('.container[data-item-id]')) heightReads++
          return ownHeight.get!.call(this)
        },
      })
      let cbMutations = 0
      const obs = new MutationObserver(list => {
        cbMutations += list.length
      })
      obs.observe(container, { attributes: true, childList: true, subtree: true })
      const drainMutations = () => {
        const queued = obs.takeRecords().length
        const total = cbMutations + queued
        cbMutations = 0
        return total
      }
      try {
        // Positive controls: deliberate write and deliberate offsetHeight read MUST be seen
        const probeWriteChanged = (window as any)._set_item_marks({ [id]: title + ' (probe)' })
        const probeWriteMutations = drainMutations()
        void container.offsetHeight
        const probeHeightReads = heightReads
        heightReads = 0
        ;(window as any)._set_item_marks({ [id]: title })
        drainMutations()

        // Retry up to 3 times if the 10-second time-label refresh hits the baseline window
        let result: Record<string, unknown> | null = null
        for (let attempt = 0; attempt < 3; attempt++) {
          await settled()
          const baselineReads = heightReads
          const baselineMutations = drainMutations()
          heightReads = 0
          if (baselineReads > 0 || baselineMutations > 0) continue

          const layoutBefore = (window as any).__layoutCount as number
          const res = (window as any)._set_item_marks({ [id]: title })
          const bad = (window as any)._set_item_marks(['invalid'])
          await settled()
          const equalMutations = drainMutations()
          const equalHeightReads = heightReads
          const equalLayoutDelta = ((window as any).__layoutCount as number) - layoutBefore

          // Title-only change on already-marked item: mutates DOM (>=1), triggers 0 height reads & 0 layouts
          heightReads = 0
          const layoutBeforeTitle = (window as any).__layoutCount as number
          const titleChangeRes = (window as any)._set_item_marks({ [id]: title + ' (updated)' })
          await settled()
          const titleChangeMutations = drainMutations()
          const titleChangeHeightReads = heightReads
          const titleChangeLayoutDelta = ((window as any).__layoutCount as number) - layoutBeforeTitle
          ;(window as any)._set_item_marks({ [id]: title })
          drainMutations()

          // Tuple [defaultTitle, overrides]: sets default on otherId and keeps id's TITLE untouched
          heightReads = 0
          const tupleRes = (window as any)._set_item_marks(['all default tip', { [id]: title }])
          const tupleMutations = drainMutations()
          const tupleHeightReads = heightReads
          const otherTitle = document.querySelector(`${otherBox} .item-menu > .index > .item-mark`)?.getAttribute('title') ?? null
          const idTitle = document.querySelector(`${box} .item-menu > .index > .item-mark`)?.getAttribute('title') ?? null
          const tupleEqual = (window as any)._set_item_marks(['all default tip', { [id]: title }])
          const tupleEqualMutations = drainMutations()

          // Restore single-item mark for subsequent click tests
          ;(window as any)._set_item_marks({ [id]: title })
          drainMutations()
          const raw = (window.__items as any[]).find(it => it.id == id)
          result = {
            probeWriteChanged,
            probeWriteSeen: probeWriteMutations > 0,
            probeHeightReads,
            res,
            bad,
            equalMutations,
            equalHeightReads,
            equalLayoutDelta,
            titleChangeRes,
            titleChangeSeen: titleChangeMutations > 0,
            titleChangeHeightReads,
            titleChangeLayoutDelta,
            tupleRes,
            tupleMutations,
            tupleHeightReads,
            otherTitle,
            idTitle,
            tupleEqual,
            tupleEqualMutations,
            order: (window.__items as any[]).map(it => it.id),
            height: raw.height as number,
            time: raw.time as number,
            saves: (raw.saveSeq ?? 0) as number,
          }
          break
        }
        return result
      } finally {
        obs.takeRecords()
        obs.disconnect()
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', ownHeight)
      }
    },
    [box, otherBox, id, TITLE] as const,
  )
  expect(settleCheck).toEqual({
    probeWriteChanged: true,
    probeWriteSeen: true,
    probeHeightReads: 1,
    res: false,
    bad: undefined,
    equalMutations: 0,
    equalHeightReads: 0,
    equalLayoutDelta: 0,
    titleChangeRes: true,
    titleChangeSeen: true,
    titleChangeHeightReads: 0,
    titleChangeLayoutDelta: 0,
    tupleRes: true,
    tupleMutations: 0, // id kept identical TITLE under tuple override -> 0 mutations on id's container!
    tupleHeightReads: 0,
    otherTitle: 'all default tip',
    idTitle: TITLE,
    tupleEqual: false,
    tupleEqualMutations: 0,
    order: before.order,
    height: before.height,
    time: before.time,
    saves: before.saves,
  })

  // Focus MindBox, then click the mark by the number: calls _handleItemMarkClick, keeps focus,
  // selects nothing, moves nothing, opens no editor
  await page.evaluate(box => document.querySelector(box)!.scrollIntoView({ block: 'center' }), box)
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
  await expect(page.locator('#textarea-mindbox')).toBeFocused()
  const histBefore = await page.evaluate(() => (window as any)._history_index as number)
  const markPoint = await page.evaluate(box => {
    const r = document.querySelector(`${box} .item-menu > .index > .item-mark`)!.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, box)
  await page.mouse.click(markPoint[0], markPoint[1])
  expect(await page.evaluate(() => (window as any).__markClicks)).toEqual([
    { id, type: 'click', targetClass: 'item-mark' },
  ])
  expect(await page.evaluate(() => (window as any)._history_index)).toBe(histBefore)
  expect(await page.evaluate(id => (window.__items as any[]).find(it => it.id == id).time, id)).toBe(before.time)
  await expect(page.locator(`#textarea-${id}`)).toHaveCount(0)
  await expect(page.locator('#textarea-mindbox'), 'clicking the mark by the number keeps focus').toBeFocused()

  // Press on the mark released OFF the mark (on the adjacent digits, or on the item's body within
  // 250 ms) is consumed: neither a mark click, nor a number click, nor opening the editor/preview.
  const digitsPoint = await page.evaluate(box => {
    const index = document.querySelector(`${box} .item-menu > .index`) as HTMLElement
    const range = document.createRange()
    range.selectNodeContents(index.firstChild!)
    const r = range.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, box)
  const bodyPoint = await page.evaluate(box => {
    const item = document.querySelector(`${box} .item`) as HTMLElement
    const r = item.getBoundingClientRect()
    return [r.left + 20, r.top + Math.min(20, r.height / 2)] as [number, number]
  }, box)
  const dragWithin250 = async (from: [number, number], to: [number, number]) => {
    let last = { ms: 9999, clickedTag: null as string | null, clickedClass: null as string | null }
    for (let attempt = 0; attempt < 5 && !(last.ms < 250); attempt++) {
      await page.evaluate(() => {
        const w = window as any
        w.__dragProbe = { downAt: 0, ms: 9999, clickedTag: null, clickedClass: null }
        const onDown = () => {
          w.__dragProbe.downAt = performance.now()
        }
        const onUp = () => {
          w.__dragProbe.ms = performance.now() - w.__dragProbe.downAt
        }
        const onClick = (e: MouseEvent) => {
          const t = e.target as HTMLElement | null
          w.__dragProbe.clickedTag = t?.tagName ?? null
          w.__dragProbe.clickedClass = t?.className ?? null
        }
        window.addEventListener('mousedown', onDown, { capture: true, once: true })
        window.addEventListener('mouseup', onUp, { capture: true, once: true })
        window.addEventListener('click', onClick, { capture: true, once: true })
        ;(document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true })
      })
      await page.mouse.move(from[0], from[1])
      await page.mouse.down()
      await page.mouse.move(to[0], to[1])
      await page.mouse.up()
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      last = await page.evaluate(() => (window as any).__dragProbe)
    }
    return last
  }

  // (a) Press on mark -> release on adjacent digits: click reaches .button.index, consumed!
  const toDigits = await dragWithin250(markPoint, digitsPoint)
  expect(toDigits.ms < 250, `release on digits within 250ms (${JSON.stringify(toDigits)})`).toBe(true)
  expect(toDigits.clickedClass ?? '', `drag to digits delivers click to .button.index (${JSON.stringify(toDigits)})`).toContain('index')
  expect(await page.evaluate(() => (window as any).__markClicks.length), 'drag from mark to digits does not call mark entry').toBe(1)
  expect(await page.evaluate(() => (window as any)._history_index), 'drag from mark to digits does not select item').toBe(histBefore)
  expect(await page.evaluate(id => (window.__items as any[]).find(it => it.id == id).time, id)).toBe(before.time)
  await expect(page.locator(`#textarea-${id}`)).toHaveCount(0)
  await expect(page.locator('#textarea-mindbox'), 'drag from mark to digits keeps MindBox focus').toBeFocused()

  // (b) Press on mark -> release on item body within 250 ms: does NOT open editor (or preview)
  const toBody = await dragWithin250(markPoint, bodyPoint)
  expect(toBody.ms < 250, `release on item body within 250ms (${JSON.stringify(toBody)})`).toBe(true)
  expect(toBody.clickedClass ?? '', `drag to body delivers click to .container (${JSON.stringify(toBody)})`).toContain('container')
  expect(await page.evaluate(() => (window as any).__markClicks.length), 'drag from mark to body does not call mark entry').toBe(1)
  expect(await page.evaluate(() => (window as any)._history_index), 'drag from mark to body does not select item').toBe(histBefore)
  await expect(page.locator(`#textarea-${id}`), 'drag from mark to body does not open editor').toHaveCount(0)
  await expect(page.locator('#textarea-mindbox'), 'drag from mark to body keeps MindBox focus').toBeFocused()

  // (c) Real click on the digits right afterwards selects the item and does NOT call _handleItemMarkClick
  await page.mouse.click(digitsPoint[0], digitsPoint[1])
  await expect.poll(() => page.evaluate(() => (window as any)._history_index)).toBe(histBefore + 1)
  expect(await page.evaluate(() => (window as any).__markClicks.length)).toBe(1)

  // Now the item IS selected: clicking its mark still does NOT move (change time) or open editor
  await page.evaluate(box => document.querySelector(box)!.scrollIntoView({ block: 'center' }), box)
  const selectedTime = await page.evaluate(id => (window.__items as any[]).find(it => it.id == id).time as number, id)
  const markPointSelected = await page.evaluate(box => {
    const r = document.querySelector(`${box} .item-menu > .index > .item-mark`)!.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, box)
  await page.mouse.click(markPointSelected[0], markPointSelected[1])
  expect(await page.evaluate(() => (window as any).__markClicks.length)).toBe(2)
  expect(await page.evaluate(id => (window.__items as any[]).find(it => it.id == id).time, id)).toBe(selectedTime)
  await expect(page.locator(`#textarea-${id}`)).toHaveCount(0)

  // Open editor on the item: mark renders in .edit-menu with its title, first button keeps 5px
  // left corners, and clicking the mark calls _handleItemMarkClick while keeping focus and draft
  await page.locator(`#item-${id}`).click()
  const textarea = page.locator(`#textarea-${id}`)
  await expect(textarea).toBeVisible()
  await textarea.focus()
  await textarea.fill('unsaved draft text kept across mark click')
  const editMarkInfo = await page.evaluate(box => {
    const menu = document.querySelector(`${box} .edit-menu`) as HTMLElement
    const mark = menu.querySelector(':scope > .item-mark') as HTMLElement | null
    const firstBtn = menu.querySelector(':scope > .button') as HTMLElement
    const cs = getComputedStyle(firstBtn)
    return {
      count: menu.querySelectorAll('.item-mark').length,
      empty: mark ? mark.childNodes.length === 0 : null,
      title: mark?.getAttribute('title') ?? null,
      firstBtnCorners: [cs.borderTopLeftRadius, cs.borderBottomLeftRadius],
    }
  }, box)
  expect(editMarkInfo).toEqual({
    count: 1,
    empty: true,
    title: TITLE,
    firstBtnCorners: ['5px', '5px'],
  })

  // Update title while editing: updates in place; click keeps editor focus and draft
  const TITLE2 = 'codex is watching (2m delay)\nclick to poke'
  await page.evaluate(title => (window as any)._set_item_marks(title), TITLE2)
  expect(await page.evaluate(box => document.querySelector(`${box} .edit-menu > .item-mark`)?.getAttribute('title'), box)).toBe(TITLE2)
  const editPoint = await page.evaluate(box => {
    const r = document.querySelector(`${box} .edit-menu > .item-mark`)!.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, box)
  await page.mouse.click(editPoint[0], editPoint[1])
  expect(await page.evaluate(() => (window as any).__markClicks.at(-1))).toEqual({
    id,
    type: 'click',
    targetClass: 'item-mark',
  })
  await expect(textarea, 'clicking the edit-menu mark keeps editor focus').toBeFocused()
  await expect(textarea, 'clicking the edit-menu mark keeps the unsaved draft').toHaveValue(
    'unsaved draft text kept across mark click',
  )

  // Save/close editor cleanly (no discard prompt) and verify item-authored elements carrying
  // `.item-menu .item-mark` class names keep their own focus (input) and edit-open click (span)
  // rather than being hijacked by class
  await page.locator(`${box} .edit-menu .button`, { hasText: 'save' }).click()
  await expect(textarea).toBeHidden()
  await page.evaluate(() => (window as any)._set_item_marks(null))
  expect(
    await page.evaluate(box => [
      document.querySelector(box)!.classList.contains('item-marked'),
      document.querySelectorAll(`${box} .item-mark`).length,
    ], box),
  ).toEqual([false, 0])

  const authoredId = await page.evaluate(async () => {
    const created = (await (window as any)._create(
      '#e2e_item_mark_authored <div class="item-menu"><input type="text" class="item-mark" value="authored"><span class="item-mark">authored span</span></div>',
    )) as { id: string }
    ;(window._item(created.id, true) as any).select()
    return created.id
  })
  const authoredBox = `.column:not(.hidden) .container.target[data-item-id="${authoredId}"]`
  await expect
    .poll(
      () =>
        page.evaluate(
          b => !(window as any)._editor_change_pending && !!document.querySelector(`${b} .item input.item-mark`),
          authoredBox,
        ),
      { timeout: 15_000 },
    )
    .toBe(true)
  await expect(page.locator('.loading.visible')).toHaveCount(0)
  const clicksBeforeAuthored = await page.evaluate(() => (window as any).__markClicks.length as number)
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
  await expect(page.locator('#textarea-mindbox')).toBeFocused()
  const authoredInputPt = await page.evaluate(async b => {
    const inp = document.querySelector(`${b} .item input.item-mark`) as HTMLElement
    inp.scrollIntoView({ block: 'center' })
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r))))
    const r = inp.getBoundingClientRect()
    const [x, y] = [r.left + r.width / 2, r.top + r.height / 2]
    const hit = document.elementFromPoint(x, y) as HTMLElement | null
    return {
      x,
      y,
      r: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      matchesSelector: !!inp.closest('.item-menu .item-mark'),
      hitIsInput: hit === inp,
      hitOuter: hit?.outerHTML?.slice(0, 120) ?? null,
    }
  }, authoredBox)
  expect(
    [authoredInputPt.matchesSelector, authoredInputPt.hitIsInput],
    `premise: authored input matches .item-menu .item-mark and is hit (${JSON.stringify(authoredInputPt)})`,
  ).toEqual([true, true])
  await page.mouse.click(authoredInputPt.x, authoredInputPt.y)
  expect(
    await page.evaluate(b => document.activeElement === document.querySelector(`${b} .item input.item-mark`), authoredBox),
    'item-authored <div class="item-menu"><input class="item-mark"> takes focus on mouse press',
  ).toBe(true)
  expect(await page.evaluate(() => (window as any).__markClicks.length)).toBe(clicksBeforeAuthored)
  const authoredSpanPt = await page.evaluate(b => {
    const sp = document.querySelector(`${b} .item span.item-mark`) as HTMLElement
    const r = sp.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, authoredBox)
  await page.mouse.click(authoredSpanPt[0], authoredSpanPt[1])
  await expect(page.locator(`#textarea-${authoredId}`), 'clicking item-authored span.item-mark opens editor').toBeVisible()
  expect(await page.evaluate(() => (window as any).__markClicks.length)).toBe(clicksBeforeAuthored)

  expect(errors, 'no pageerror during item-mark checks').toEqual([])
})

test('with the lane emulated finger, a tap on the digits beside a mark is the number click and a tap on the mark calls the mark entry', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  await loadAnonymous(page)
  const errors: string[] = []
  page.on('pageerror', err => errors.push(String(err)))

  const css = loadVaultMarkCss()
  const id = (await firstShown(page))!
  const box = `.column:not(.hidden) .container[data-item-id="${id}"]`
  await page.addStyleTag({ content: css.element() })
  await page.evaluate(id => {
    const app = window as any
    app.__markClicks = []
    app._handleItemMarkClick = (clickedId: string, e: MouseEvent) => {
      app.__markClicks.push({ id: clickedId, targetClass: (e?.target as HTMLElement)?.className ?? null })
    }
    app._set_item_marks({ [id]: 'claude is watching (3s delay)\nclick to poke' })
  }, id)
  await page.evaluate(box => document.querySelector(box)!.scrollIntoView({ block: 'center' }), box)

  // Tap on the digits beside the mark (3 px away): MUST select the item and NOT invoke _handleItemMarkClick
  const histBefore = await page.evaluate(() => (window as any)._history_index as number)
  const digitsPt = await page.evaluate(box => {
    const index = document.querySelector(`${box} .item-menu > .index`) as HTMLElement
    const range = document.createRange()
    range.selectNodeContents(index.firstChild!)
    const r = range.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, box)
  await page.touchscreen.tap(digitsPt[0], digitsPt[1])
  await expect
    .poll(() => page.evaluate(() => [(window as any)._history_index as number, (window as any).__markClicks.length]), {
      message: 'emulated finger tap on the digits selects the item and does not trigger the item mark',
      timeout: 15_000,
    })
    .toEqual([histBefore + 1, 0])

  // Now tap on the mark itself with MindBox focused: calls _handleItemMarkClick, keeps MindBox focus,
  // does not move the already-selected item (time unchanged), and opens no editor
  await expect
    .poll(() => page.evaluate(box => (el => !!el && !el.closest('.super-container.hidden'))(document.querySelector(box)), box))
    .toBe(true)
  await page.evaluate(box => document.querySelector(box)!.scrollIntoView({ block: 'center' }), box)
  const beforeMarkTap = await page.evaluate(id => ({
    time: (window.__items as any[]).find(it => it.id == id).time as number,
    hist: (window as any)._history_index as number,
  }), id)
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
  await expect(page.locator('#textarea-mindbox')).toBeFocused()
  const markPt = await page.evaluate(box => {
    const r = document.querySelector(`${box} .item-menu > .index > .item-mark`)!.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number]
  }, box)
  await page.touchscreen.tap(markPt[0], markPt[1])
  expect(await page.evaluate(() => (window as any).__markClicks)).toEqual([{ id, targetClass: 'item-mark' }])
  expect(await page.evaluate(id => ({
    time: (window.__items as any[]).find(it => it.id == id).time as number,
    hist: (window as any)._history_index as number,
  }), id)).toEqual(beforeMarkTap)
  await expect(page.locator(`#textarea-${id}`)).toHaveCount(0)
  await expect(page.locator('#textarea-mindbox')).toBeFocused()
  expect(errors).toEqual([])
  await context.close()
})

test('the element pairing matches the released pseudo-element pairing pixel by pixel at 1x and 2x across all five states', async ({
  browser,
}) => {
  const css = loadVaultMarkCss()
  const font = readFileSync(resolve('tests/e2e/fixtures/open_sans_600_digits.woff2')).toString('base64')
  const shotsDir = process.env.ITEM_MARK_SHOTS || ''
  const fs = shotsDir ? await import('fs') : null
  if (shotsDir && fs) fs.mkdirSync(shotsDir, { recursive: true })

  // All 3 viewport/scale combinations (27 comparisons across 9 states) run unconditionally in the
  // gate; ITEM_MARK_SHOTS only enables saving the 2x PNG pairs to disk.
  const setups: { tag: string; viewport: { width: number; height: number }; scale: 1 | 2; mobile?: boolean }[] = [
    { tag: 'desktop', viewport: { width: 700, height: 900 }, scale: 1 },
    { tag: 'desktop', viewport: { width: 700, height: 900 }, scale: 2 },
    { tag: 'phone_375', viewport: { width: 375, height: 667 }, scale: 2, mobile: true },
  ]

  for (const cfg of setups) {
    // Open two pages side by side (A: released ::before pairing, B: new .item-mark pairing) and
    // reuse them across all nine states; numberClip temporarily squares and restores the target's
    // upper-right corner so this checks settled appearance after restoring it, not incremental
    // painting during a transition.
    const ctxOpts = {
      viewport: cfg.viewport,
      deviceScaleFactor: cfg.scale,
      ...(cfg.mobile ? { hasTouch: true, isMobile: true } : {}),
    }
    const [ctxA, ctxB] = [await browser.newContext(ctxOpts), await browser.newContext(ctxOpts)]
    const [pageA, pageB] = [await ctxA.newPage(), await ctxB.newPage()]

    const prepare = async (page: Page, mode: 'released' | 'element') => {
      await loadAnonymous(page)
      await page.evaluate(
        async font =>
          void document.fonts.add(await new FontFace('Open Sans', `url(data:font/woff2;base64,${font})`, { weight: '600' }).load()),
        font,
      )
      const label = '#e2e_item_mark_look'
      await page.evaluate(
        text => void (window as any)._create(text),
        `${label} watched look parity check with a first line long enough to approach the menu.\n\`\`\`js_input\n1\n\`\`\``,
      )
      await expect
        .poll(() => page.evaluate(l => window._item(l, true)?.id ?? null, label), { timeout: 15_000 })
        .toBeTruthy()
      const id = (await page.evaluate(l => {
        ;(window as any).MindBox.set('e2e_item_mark_look')
        return window._item(l, true)!.id
      }, label))!
      const box = `.column:not(.hidden) .container[data-item-id="${id}"]`
      await page.addStyleTag({ content: '.running-mark::before { animation: none !important }' })
      if (mode == 'released') {
        await page.addStyleTag({ content: css.released(id) })
      } else {
        await page.addStyleTag({ content: css.element() })
        await page.evaluate(id => (window as any)._set_item_marks({ [id]: 'claude is watching (3s delay)\nclick to poke' }), id)
      }
      await expect
        .poll(() =>
          page.evaluate(box => {
            const idx = document.querySelector(`${box} .item-menu > .index`) as HTMLElement | null
            return idx ? [document.fonts.check(`600 15px 'Open Sans'`), getComputedStyle(idx).fontFamily.split(',')[0]] : null
          }, box),
        )
        .toEqual([true, '"Open Sans"'])
      return { id, box }
    }

    const [a, b] = [await prepare(pageA, 'released'), await prepare(pageB, 'element')]

    const setStates = async (running: boolean, pushable: boolean) => {
      for (const [page, { id, box }] of [[pageA, a], [pageB, b]] as const) {
        await page.evaluate(
          ([id, running, pushable]) => {
            const item = window._item(id, true) as any
            item.running = running
            item.pushable = pushable
          },
          [id, running, pushable] as const,
        )
        await expect
          .poll(() =>
            page.evaluate(
              ([box, running, pushable]) => {
                const el = document.querySelector(box)
                return !!el && el.classList.contains('running') === running && el.classList.contains('pushable') === pushable
              },
              [box, running, pushable] as const,
            ),
          )
          .toBe(true)
      }
    }

    const numberClip = async (page: Page, box: string) =>
      page.evaluate(async box => {
        const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const el = document.querySelector(box) as HTMLElement
        el.scrollIntoView({ block: 'center' })
        // Temporarily square and restore only this target's upper-right corner so both pages
        // settle the corner after its own CSS wins again.
        const style = document.createElement('style')
        style.textContent = `${box} { border-top-right-radius: 0 !important }`
        document.head.appendChild(style)
        try {
          await frames()
        } finally {
          style.remove()
        }
        await frames()
        const menu = el.querySelector('.item-menu') as HTMLElement
        const r = menu.getBoundingClientRect()
        const width = 130
        return { x: Math.floor(r.right) - width, y: Math.floor(r.top) - 2, width, height: Math.ceil(r.height) + 4 }
      }, box)

    const editClip = async (page: Page, box: string) =>
      page.evaluate(async box => {
        const el = document.querySelector(box) as HTMLElement
        el.scrollIntoView({ block: 'center' })
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const menu = el.querySelector('.edit-menu') as HTMLElement
        const r = menu.getBoundingClientRect()
        return { x: Math.floor(r.left) - 4, y: Math.floor(r.top) - 2, width: Math.ceil(r.width) + 8, height: Math.ceil(r.height) + 4 }
      }, box)

    const compareState = async (name: string, clipFn: typeof numberClip) => {
      const [clipA, clipB] = [await clipFn(pageA, a.box), await clipFn(pageB, b.box)]
      expect(clipB, `${cfg.tag} ${name} (${cfg.scale}x): clip geometry unchanged`).toEqual(clipA)
      const [bufA, bufB] = [await pageA.screenshot({ clip: clipA }), await pageB.screenshot({ clip: clipB })]
      if (shotsDir && fs) {
        fs.writeFileSync(resolve(shotsDir, `${cfg.tag}_${name}_released_${cfg.scale}x.png`), bufA)
        fs.writeFileSync(resolve(shotsDir, `${cfg.tag}_${name}_element_${cfg.scale}x.png`), bufB)
      }
      const cmp = await diffPixels(pageA, bufA.toString('base64'), bufB.toString('base64'))
      expect(
        { sameSize: cmp.sameSize, diff: cmp.diff, hasSparkle: cmp.sparkleA > 0 && cmp.sparkleB > 0 },
        `${cfg.tag} ${name} at ${cfg.scale}x: pixel-by-pixel parity (${JSON.stringify(cmp)})`,
      ).toEqual({ sameSize: true, diff: 0, hasSparkle: true })
    }

    // 1. plain (whole pixel and half pixel lower)
    await setStates(false, false)
    await compareState('plain', numberClip)
    const nudges = [
      await pageA.addStyleTag({ content: `.container[data-item-id="${a.id}"] { top: 0.5px }` }),
      await pageB.addStyleTag({ content: `.container[data-item-id="${b.id}"] { top: 0.5px }` }),
    ]
    await compareState('plain_halfpx', numberClip)
    for (const n of nudges) await n.evaluate(el => (el as Element).remove())

    // 2. running
    await setStates(true, false)
    await compareState('running', numberClip)

    // 3. with a state circle (plain + pushable, and running + pushable)
    await setStates(false, true)
    await compareState('pushable', numberClip)
    await setStates(true, true)
    await compareState('running_pushable', numberClip)

    // 4. a number of five digits (:not(.reserved)), plain and running
    const setFiveDigits = async (on: boolean) => {
      for (const [page, { box }] of [[pageA, a], [pageB, b]] as const) {
        await page.evaluate(
          ([box, on]) => {
            const index = document.querySelector(`${box} .item-menu > .index`) as HTMLElement
            if (on) {
              index.dataset.origDigits = index.firstChild!.textContent!
              index.dataset.origVar = index.style.getPropertyValue('--index-digits')
              index.firstChild!.textContent = '12345'
              index.classList.remove('reserved')
              index.style.removeProperty('--index-digits')
            } else if (index.dataset.origDigits) {
              index.firstChild!.textContent = index.dataset.origDigits
              index.classList.add('reserved')
              if (index.dataset.origVar) index.style.setProperty('--index-digits', index.dataset.origVar)
              delete index.dataset.origDigits
              delete index.dataset.origVar
            }
          },
          [box, on] as const,
        )
      }
    }
    await setStates(false, false)
    await setFiveDigits(true)
    await compareState('five_digits', numberClip)
    await setStates(true, false)
    await compareState('five_digits_running', numberClip)
    await setFiveDigits(false)

    // 5. editor (plain, and running + pushable)
    await setStates(false, false)
    for (const [page, { id }] of [[pageA, a], [pageB, b]] as const) {
      await page.locator(`#item-${id}`).click()
      await expect(page.locator(`#textarea-${id}`)).toBeVisible()
    }
    await compareState('editor_plain', editClip)
    await setStates(true, true)
    await compareState('editor_running_pushable', editClip)

    await ctxA.close()
    await ctxB.close()
  }
})
