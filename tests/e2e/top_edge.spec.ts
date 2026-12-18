import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'fs'
import { resolve } from 'path'
import { firestore, loadAnonymous, secretFor, signInRecovering, waitForApp, type TestUser } from './helpers.js'

// pictures of the top-edge states, written only where TOP_EDGE_SHOTS names a directory for them
const SHOTS = process.env.TOP_EDGE_SHOTS
const SHOT_PREFIX = process.env.TOP_EDGE_SHOT_PREFIX || ''

// reads the distinct RGB triples of horizontal CSS-pixel bands inside a clipped screenshot
// (handling deviceScaleFactor > 1 via image.width / clip.width)
const bandColors = async (
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
  bands: { x0: number; x1: number; y0: number; y1: number }[],
  saveName?: string,
) => {
  const buf = await page.screenshot({ clip })
  if (SHOTS && saveName) {
    mkdirSync(SHOTS, { recursive: true })
    writeFileSync(resolve(SHOTS, `${SHOT_PREFIX}${saveName}.png`), buf)
  }
  const png = buf.toString('base64')
  return page.evaluate(
    async ([png, clipW, clipH, bands]) => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + png
      await image.decode()
      const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height })
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(image, 0, 0)
      const { data, width } = ctx.getImageData(0, 0, image.width, image.height)
      const sx = image.width / clipW
      const sy = image.height / clipH
      return bands.map(({ x0, x1, y0, y1 }) => {
        const px0 = Math.round(x0 * sx)
        const px1 = Math.round(x1 * sx)
        const py0 = Math.round(y0 * sy)
        const py1 = Math.round(y1 * sy)
        const seen = new Set<string>()
        for (let y = py0; y < py1; y++)
          for (let x = px0; x < px1; x++) {
            const i = 4 * (y * width + x)
            seen.add(`rgb(${data[i]}, ${data[i + 1]}, ${data[i + 2]})`)
          }
        return Array.from(seen).sort()
      })
    },
    [png, clip.width, clip.height, bands] as const,
  )
}

// the top edge on an iPhone (the owner's phone, iOS 27.2.1, the app run from the Home Screen,
// 2026-11-17): the system blurred the top of the page, the tops of the header's buttons and
// picture with it. What is known is the owner's trials with an item's switches: in the last
// one a strip under the header, a strip with the header's controls raised over it and a sticky
// header each took the blur away, and no other form did; in the one before it a 12 px strip
// painted over the header was reported to work too, while covering the tops of the buttons and
// the picture. WHY (WebKit's rule for the edge was read from its source, never run) is not
// verified, and neither is the app's own form of the first, which had not been on the phone
// when this row was written: `.top-edge` in index.svelte, a 12 px strip fixed along the top edge,
// before `.items` in the document and at the page's own layer, on iOS alone. While `.header-container`
// covers the top 12 px it takes the unfocused header's color (`#171717`); once `.header-container`'s
// bottom edge rises above 12 px (observed via `IntersectionObserver` with `rootMargin: '-12px 0px 0px 0px'`),
// it takes the page's own background color (`.items.focused` when focused, `body` via `#sapper` when
// unfocused) so no gray band leaks below the header's bottom border or through gaps between items
// (the owner's report of 2026-12-13; this second state has NOT been seen on a phone). Chromium cannot
// show the blur. What this row holds is the form that was tried, both color states and that the strip
// touches nothing: it is there on iOS and nowhere else; at the top edge, in the header's color; under
// the header at the middle of the top edge, 4 px down (where WebKit's own test looks), and over the
// page's plain flow; the header's buttons and picture are hit at their tops as before; a tap on the
// header's top still focuses the box; the header's console still opens over the items (a sticky header,
// the other form that worked on the phone, would put it under them); scrolled so the header is gone
// and a gap between two tall items lies under the top edge, the strip takes the page's color and the
// gap's top 12 px pixels match the page's own; with the header's bottom border inside the top 12 px
// the strip has already switched; scrolled into an item the strip is still at the top edge under the
// item's own box; scrolled back to the top it has the header's color again; and when unfocused while
// scrolled off the header it inherits `body`'s background. Every stack below is read with no loading
// layer of the app's in it: the row says nothing of the page under that cover
const IPHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
}

test('on iOS a strip in the header\'s color lies under the header at the top edge, and covers nothing', async ({ page, browser }) => {
  // off iOS there is no such element
  await loadAnonymous(page)
  await expect(page.locator('.header')).toHaveCount(1)
  await expect(page.locator('.top-edge'), 'no strip off iOS').toHaveCount(0)
  // at default scale, both the header's first scroll and _scroll_to(y) land body.scrollTop on target
  const scrollCheck = await page.evaluate(() => {
    const headerTop = (document.querySelector('.header') as HTMLElement).offsetTop
    const initialDiff = Math.abs(document.body.scrollTop - headerTop)
    const target = headerTop + 200
    ;(window as unknown as { _scroll_to: (y: number) => void })._scroll_to(target)
    return { initialDiff, targetDiff: Math.abs(document.body.scrollTop - target) }
  })
  expect(scrollCheck.initialDiff, 'header first scroll landed at header.offsetTop').toBeLessThanOrEqual(2)
  expect(scrollCheck.targetDiff, '_scroll_to(y) landed document.body.scrollTop at target').toBeLessThanOrEqual(1)

  // an iPhone as far as the lane plays one. The app's own test for iOS (isIOS in index.svelte)
  // takes EITHER an iPhone's or iPad's `navigator.platform` OR a user agent that names a Mac on
  // a document with touch events (an iPhone's does: `like Mac OS X`); this row gives both
  const context = await browser.newContext(IPHONE)
  await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
  const phone = await context.newPage()
  await loadAnonymous(phone)
  await expect(phone.locator('.top-edge')).toHaveCount(1)
  const rested = () => phone.evaluate(() => Math.abs(document.body.scrollTop - (document.querySelector('.header') as HTMLElement).offsetTop) <= 2)
  await expect.poll(rested, { message: 'at rest the header is at the window\'s top' }).toBe(true)

  // the strip: at the top edge, in the header's color, at the page's own layer, before the items
  const strip = () =>
    phone.evaluate(() => {
      const strip = document.querySelector('.top-edge')!
      const style = getComputedStyle(strip)
      const box = strip.getBoundingClientRect()
      return {
        box: [box.x, box.y, box.width, box.height],
        position: style.position,
        layer: style.zIndex,
        opacity: style.opacity,
        color: style.backgroundColor,
        before: !!(strip.compareDocumentPosition(document.querySelector('.items')!) & Node.DOCUMENT_POSITION_FOLLOWING),
      }
    })
  const there = { box: [0, 0, IPHONE.viewport.width, 12], position: 'fixed', layer: 'auto', opacity: '1', color: 'rgb(23, 23, 23)', before: true }
  expect(await strip()).toEqual(there)
  expect(await phone.evaluate(() => (header => [getComputedStyle(header.querySelector('.header-container')!).backgroundColor, getComputedStyle(header).position, Math.round(header.getBoundingClientRect().top)])(document.querySelector('.header')!)), 'the header: its color is the strip\'s, it is positioned as it was, and it is at the top edge').toEqual(['rgb(23, 23, 23)', 'relative', 0])

  // what lies at a point, the topmost first, all of it. The app's loading layer comes and goes
  // over the whole window: a stack is taken once none is in it, and nothing is dropped from it
  const hit = async (x: number, y: number) => {
    let stack: string[] = []
    const read = () => phone.evaluate(([x, y]) => document.elementsFromPoint(x, y).map(e => [e.tagName.toLowerCase(), ...Array.from(e.classList).filter(name => !name.startsWith('svelte-'))].join('.')), [x, y])
    await expect.poll(async () => (stack = await read()).some(name => name.split('.').includes('loading')), { message: `no loading layer at ${x}, ${y}` }).toBe(false)
    return stack
  }
  const middle = async (selector: string) => (at => at.x + at.width / 2)((await phone.locator(selector).first().boundingBox())!)
  const hasStrip = (entries: string[]) => entries.some(entry => entry.split('.')[0] == 'div' && entry.split('.').includes('top-edge'))
  const stack = await hit(IPHONE.viewport.width / 2, 4)
  const layer = (name: string) => stack.findIndex(entry => entry.startsWith(name))
  expect([layer('div.header-container'), layer('div.top-edge') > layer('div.header-container'), layer('div.items') > layer('div.top-edge')], `under the header, over the page's flow (${stack.join(' < ')})`).toEqual([0, true, true])
  // it covers nothing: the header's buttons and picture are hit at their tops, the strip under them
  const [create, picture] = [await middle('.header .buttons .create'), await middle('.header img.user')]
  const [on_button, on_picture] = [await hit(create, 6), await hit(picture, 9)]
  expect([on_button[0], hasStrip(on_button), on_picture[0].split('.').slice(0, 2).join('.'), hasStrip(on_picture)]).toEqual(['div.button.create', true, 'img.user', true])
  // a tap on the header's top, over the strip, is the header's as before: the box takes the focus
  await phone.touchscreen.tap(IPHONE.viewport.width / 2, 4)
  await expect(phone.locator('#textarea-mindbox')).toBeFocused()
  await phone.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())

  // the header's console opens over the items, as before
  await phone.evaluate(() => Array.from({ length: 10 }, (_, line) => console.warn('top edge row, line ' + line)))
  await phone.locator('.header .console-summary').click()
  await expect(phone.locator('.header .console')).toBeVisible()
  const over = await phone.evaluate(() => {
    // a point of the console, in the window, that an item's box holds too: the first such, going down
    const box = document.querySelector('.header .console')!.getBoundingClientRect()
    const items = Array.from(document.querySelectorAll('.super-container'), item => item.getBoundingClientRect())
    const x = box.x + 30
    for (let y = box.top + 20; y < Math.min(box.bottom, window.innerHeight) - 8; y += 8)
      if (items.some(at => at.top < y && at.bottom > y && at.left < x && at.right > x)) return [true, !!document.elementFromPoint(x, y)?.closest('.console')]
    return [false, false]
  })
  expect(over, 'a point of the console that lies over an item: the console is what is hit').toEqual([true, true])
  await phone.locator('.header .console').click()
  await expect(phone.locator('.header .console')).toBeHidden()

  // the page's own background color: `.items.focused` when focused, else `body`
  const pageInfo = await phone.evaluate(() => {
    const items = document.querySelector('.items')!
    const itemsBg = getComputedStyle(items).backgroundColor
    const bodyBg = getComputedStyle(document.body).backgroundColor
    const transparent = itemsBg == 'rgba(0, 0, 0, 0)' || itemsBg == 'transparent'
    return {
      focused: items.classList.contains('focused'),
      itemsBg,
      bodyBg,
      pageBg: transparent ? bodyBg : itemsBg,
      stripParent: document.querySelector('.top-edge')?.parentElement?.id || document.querySelector('.top-edge')?.parentElement?.tagName,
    }
  })
  const pageBg = pageInfo.pageBg
  expect(pageBg, 'page background differs from header color').not.toBe('rgb(23, 23, 23)')
  expect([pageInfo.focused, pageBg != pageInfo.bodyBg], 'the page starts focused, in a color that is not the body\'s').toEqual([true, true])
  const settleFrames = () =>
    phone.evaluate(
      () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    )

  // scrolled so the header is gone and a gap between two tall items lies first below the
  // top 12 px (the page's own rendered pixels for that gap) and then inside the top 12 px
  // (over the strip): the strip takes the page's background color so the pixels in the gap
  // under the top edge equal the page's own, with no gray band leaking through
  const gapPair = await phone.evaluate(() => {
    const headerBox = document.querySelector('.header-container')!.getBoundingClientRect()
    const containers = Array.from(document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) > .container'))
      .map(el => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 100 && box.left >= 0 && box.right <= window.innerWidth)
    for (let i = 0; i + 1 < containers.length; i++) {
      const a = containers[i].box
      const b = containers[i + 1].box
      if (a.height > 60 && b.height > 60 && b.top - a.bottom >= 6 && a.bottom - headerBox.bottom > 80) {
        const aId = containers[i].el.getAttribute('data-item-id')
        const bId = containers[i + 1].el.getAttribute('data-item-id')
        // place the gap at y = 22..30 first (below the 12 px strip) to read the page's own pixels
        document.body.scrollBy(0, Math.round(a.bottom) - 22)
        return { aId, bId, gapHeight: Math.round(b.top - a.bottom) }
      }
    }
    return null
  })
  expect(gapPair, 'found a gap between two tall items below the header').not.toBeNull()
  await settleFrames()
  const measureGap = () =>
    phone.evaluate(([aId, bId]) => {
      const headerBottom = document.querySelector('.header-container')!.getBoundingClientRect().bottom
      const a = document.querySelector(`.column:not(.hidden) .container[data-item-id="${aId}"]`)!.getBoundingClientRect()
      const bEl = document.querySelector(`.column:not(.hidden) .container[data-item-id="${bId}"]`)!
      const b = bEl.getBoundingClientRect()
      const timeEl = bEl.parentElement?.querySelector('.time')
      const timeRight = timeEl ? Math.ceil(timeEl.getBoundingClientRect().right) : 0
      const x0 = Math.max(40, timeRight + 16)
      const x1 = Math.floor(b.right) - 16
      const y0 = Math.ceil(a.bottom) + 1
      const y1 = Math.floor(b.top) - 1
      const midY = (a.bottom + b.top) / 2
      const stack = document
        .elementsFromPoint((x0 + x1) / 2, midY)
        .map(e => [e.tagName.toLowerCase(), ...Array.from(e.classList).filter(name => !name.startsWith('svelte-'))].join('.'))
      return {
        headerBottom: Math.round(headerBottom),
        prevBottom: Math.round(a.bottom),
        nextTop: Math.round(b.top),
        x0,
        x1,
        y0,
        y1,
        stack,
      }
    }, [gapPair!.aId!, gapPair!.bId!] as const)

  const refPos = await measureGap()
  expect([refPos.y0 >= 14, refPos.y1 > refPos.y0, refPos.x1 - refPos.x0 >= 80], `reference gap lies below 12 px (${JSON.stringify(refPos)})`).toEqual([true, true, true])
  const [gapRefPixels] = await bandColors(
    phone,
    { x: 0, y: 0, width: IPHONE.viewport.width, height: 120 },
    [{ x0: refPos.x0, x1: refPos.x1, y0: refPos.y0, y1: refPos.y1 }],
  )
  expect(gapRefPixels, 'gap pixels below 12 px equal the page background').toEqual([pageBg])

  // now scroll the same gap into the top 12 px (y = 2..10, framed by item A above and item B below)
  await phone.evaluate(aId => {
    const a = document.querySelector(`.column:not(.hidden) .container[data-item-id="${aId}"]`)!.getBoundingClientRect()
    document.body.scrollBy(0, Math.round(a.bottom) - 2)
  }, gapPair!.aId!)
  await settleFrames()
  const gapPos = await measureGap()
  expect(gapPos.headerBottom, 'header has scrolled completely off screen').toBeLessThan(0)
  expect([gapPos.y0 >= 0, gapPos.y1 <= 12, gapPos.y1 > gapPos.y0, hasStrip(gapPos.stack)], `gap sits inside the top 12 px over the strip (${JSON.stringify(gapPos)})`).toEqual([true, true, true, true])
  const [gapTopPixels] = await bandColors(
    phone,
    { x: 0, y: 0, width: IPHONE.viewport.width, height: 120 },
    [{ x0: gapPos.x0, x1: gapPos.x1, y0: gapPos.y0, y1: Math.min(12, gapPos.y1) }],
    'gap',
  )
  const scrolledStrip = await strip()
  if (SHOTS) {
    console.log('TOP_EDGE_DIAG', JSON.stringify({ pageInfo, refPos, gapRefPixels, gapPos, scrolledStrip, gapTopPixels }))
  }
  expect(gapTopPixels, 'top 12 px in the gap match the page background with no gray band').toEqual([pageBg])
  expect(scrolledStrip, 'strip keeps its placement and takes the page background once header leaves').toEqual({ ...there, color: pageBg })

  // when the header's bottom border is inside the top 12 px (0 < bottom < 12), the strip has
  // already switched to the page's color so no gray band leaks below the header's bottom border
  // into `.status`; once the header's bottom edge returns past 12 px, the strip is gray again
  await phone.evaluate(() => {
    const box = document.querySelector('.header-container')!.getBoundingClientRect()
    document.body.scrollBy(0, Math.round(box.bottom - 6))
  })
  await settleFrames()
  const partialBottom = await phone.evaluate(() => Math.round(document.querySelector('.header-container')!.getBoundingClientRect().bottom))
  expect(partialBottom, 'header bottom edge sits inside the top 12 px').toBeGreaterThan(0)
  expect(partialBottom, 'header bottom edge sits inside the top 12 px').toBeLessThan(12)
  expect((await strip()).color, 'strip switches before header bottom rises above 12 px').toBe(pageBg)
  await phone.evaluate(() => {
    const box = document.querySelector('.header-container')!.getBoundingClientRect()
    document.body.scrollBy(0, Math.round(box.bottom - 16))
  })
  await settleFrames()
  expect((await strip()).color, 'strip returns to header color once header covers top 12 px again').toBe('rgb(23, 23, 23)')

  // scrolled into the items: the strip is still at the window's top edge (now in the page's
  // color), and an item lies over it. The first item in the window's width that is tall enough
  // is brought 24 px above the window's top, and what is hit 4 px down at its middle must be
  // of that item's own box (an empty stretch of its column is none), with the strip in the stack
  // under it
  const column = await phone.evaluate(() => {
    const header = document.querySelector('.header') as HTMLElement
    document.body.scrollTop = header.offsetTop
    const item = Array.from(document.querySelectorAll('.super-container'), item => item.getBoundingClientRect()).find(box => box.height > 60 && box.width > 100 && box.left >= 0 && box.right <= window.innerWidth)!
    document.body.scrollBy(0, item.top + 24)
    return item.left + item.width / 2
  })
  await settleFrames()
  await expect.poll(async () => !(await rested()), { message: 'scrolled off the header' }).toBe(true)
  expect(await strip()).toEqual({ ...there, color: pageBg })
  const under = await hit(column, 4)
  const owned = await phone.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.super-container'), [column, 4])
  expect([owned, hasStrip(under.slice(1))], `an item's own box at ${column}, 4, the strip under it (${under.join(' < ')})`).toEqual([true, true])

  // scrolled back to the top: the strip has the header's color again
  await phone.evaluate(() => {
    document.body.scrollTop = (document.querySelector('.header') as HTMLElement).offsetTop
  })
  await settleFrames()
  await expect.poll(rested, { message: 'back at the header' }).toBe(true)
  expect(await strip(), 'back at top: strip has the header color again').toEqual(there)
  if (SHOTS) await bandColors(phone, { x: 0, y: 0, width: IPHONE.viewport.width, height: 120 }, [], 'top')

  // when the window loses focus while scrolled off the header, `.items` drops `.focused` (exposing
  // `body`'s background from static/global.css) and `.top-edge.scrolled` inherits `body`'s color too
  await phone.evaluate(() => {
    const box = document.querySelector('.header-container')!.getBoundingClientRect()
    document.body.scrollBy(0, Math.round(box.bottom) + 100)
  })
  // the scroll's own event is delivered first (the strip's change shows that it was): a scroll event
  // that arrives after the focus is taken away would take the focus back (the page's scroll handler)
  await expect(phone.locator('.top-edge')).toHaveCSS('background-color', pageBg)
  await phone.evaluate(() => {
    localStorage.setItem('mindpage_focus_index', String(Date.now() + 60_000))
    window.dispatchEvent(new Event('storage'))
  })
  await settleFrames()
  const unfocused = await phone.evaluate(() => ({
    focused: document.querySelector('.items')!.classList.contains('focused'),
    stripColor: getComputedStyle(document.querySelector('.top-edge')!).backgroundColor,
    bodyBg: getComputedStyle(document.body).backgroundColor,
  }))
  expect(unfocused, 'unfocused scrolled strip inherits body background').toEqual({
    focused: false,
    stripColor: pageInfo.bodyBg,
    bodyBg: pageInfo.bodyBg,
  })
  await context.close()
})

const runZoomCmd = async (page: Page, cmd: string) => {
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
  await page.locator('#textarea-mindbox').fill(cmd)
  await page.locator('#textarea-mindbox').press('Shift+Enter')
}

test('/_zoom keeps the header at the window top at rest, after scroll-to-top actions, and across live zoom changes', async ({ browser }) => {
  const WIDE_IPHONE = {
    ...IPHONE,
    viewport: { width: 669, height: 951 },
    deviceScaleFactor: 3,
  }
  const checkTop = (page: Page) =>
    page.evaluate(() => {
      const body = document.body
      const header = document.querySelector('.header') as HTMLElement
      const hRect = header.getBoundingClientRect()
      const bRect = body.getBoundingClientRect()
      return {
        zoom: getComputedStyle(document.querySelector('.items')!).zoom,
        scrollTop: body.scrollTop,
        headerOffsetTop: header.offsetTop,
        headerRectTop: hRect.top,
        expectedScrollTop: body.scrollTop + hRect.top - bRect.top,
      }
    })

  // Wide iPhone (669x951 touch) at zoom 0.85 and 1.25: cold start rest, Ctrl+Alt+Up / Down, and padding tap
  for (const z of ['0.85', '1.25']) {
    const context = await browser.newContext(WIDE_IPHONE)
    await context.addInitScript(zoom => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
      if (window === window.top && location.protocol.startsWith('http')) localStorage.setItem('mindpage_zoom', zoom)
    }, z)
    const phone = await context.newPage()
    await loadAnonymous(phone)

    const atStart = await checkTop(phone)
    expect(atStart.zoom, `phone zoom ${z} applied`).toBe(z)
    expect(Math.abs(atStart.headerRectTop), `phone zoom ${z}: header rests at top after start (got ${atStart.headerRectTop})`).toBeLessThanOrEqual(2)
    expect(Math.abs(atStart.scrollTop - atStart.expectedScrollTop), `phone zoom ${z}: scrollTop matches header rect top`).toBeLessThanOrEqual(2)
    expect(Math.abs(atStart.scrollTop - atStart.headerOffsetTop), `phone zoom ${z}: zoomed scroll target differs from local offsetTop`).toBeGreaterThan(50)

    await phone.evaluate(() => document.body.scrollBy(0, 900))
    const scrolledDown = await checkTop(phone)
    expect(scrolledDown.headerRectTop, `phone zoom ${z}: scrolled down`).toBeLessThan(-200)
    await phone.keyboard.press('Control+Alt+ArrowUp')
    await expect
      .poll(async () => Math.abs((await checkTop(phone)).headerRectTop), { message: `phone zoom ${z}: Ctrl+Alt+Up lands header at top` })
      .toBeLessThanOrEqual(2)
    await phone.keyboard.press('Control+Alt+ArrowDown')
    await expect
      .poll(async () => Math.abs((await checkTop(phone)).scrollTop - scrolledDown.scrollTop), {
        message: `phone zoom ${z}: Ctrl+Alt+Down restores scrolled position`,
      })
      .toBeLessThanOrEqual(2)

    // let onPopState's two-frame update_dom() restore finish before programmatic scrollTo(0, 50)
    await phone.evaluate(
      () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r())))),
    )
    await phone.evaluate(() => document.body.scrollTo(0, 50))
    expect((await checkTop(phone)).headerRectTop, `phone zoom ${z}: padding exposed above header`).toBeGreaterThan(200)
    const padBox = (await phone.locator('.column:first-child .column-padding').boundingBox())!
    await phone.touchscreen.tap(padBox.x + padBox.width / 2, Math.max(10, Math.min(padBox.y + padBox.height / 2, 200)))
    await expect
      .poll(async () => Math.abs((await checkTop(phone)).headerRectTop), { message: `phone zoom ${z}: padding tap lands header at top` })
      .toBeLessThanOrEqual(2)

    await context.close()
  }

  // Desktop (1280x720): live /_zoom command keeps header at top and Ctrl+Alt+Up lands at top
  const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const desk = await deskCtx.newPage()
  await loadAnonymous(desk)
  for (const [cmd, expectedZoom] of [
    ['/_zoom 0.85', '0.85'],
    ['/_zoom 1.25', '1.25'],
    ['/_zoom', '1'],
  ] as const) {
    await desk.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
    await desk.locator('#textarea-mindbox').fill(cmd)
    await desk.locator('#textarea-mindbox').press('Shift+Enter')
    await expect.poll(async () => (await checkTop(desk)).zoom, { message: `desktop ${cmd} applied` }).toBe(expectedZoom)
    await expect
      .poll(async () => Math.abs((await checkTop(desk)).headerRectTop), { message: `desktop ${cmd}: header stays at top` })
      .toBeLessThanOrEqual(2)
  }
  await desk.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
  await desk.locator('#textarea-mindbox').fill('/_zoom 0.85')
  await desk.locator('#textarea-mindbox').press('Shift+Enter')
  await expect.poll(async () => (await checkTop(desk)).zoom).toBe('0.85')
  await desk.evaluate(() => document.body.scrollBy(0, 700))
  await desk.keyboard.press('Control+Alt+ArrowUp')
  await expect
    .poll(async () => Math.abs((await checkTop(desk)).headerRectTop), { message: 'desktop zoom 0.85: Ctrl+Alt+Up lands header at top' })
    .toBeLessThanOrEqual(2)
  await deskCtx.close()

  // Short-page floor (unzoomed keeps its 612 px bottom padding; zoomed reaches the header and
  // keeps reaching it once cleared) and multi-column wrap scaling screenHeight by appliedZoom
  const shortUser: TestUser = { uid: 'top_edge_zoom_short_e2e', displayName: 'Zoom Short', email: 'zoomshort@e2e.test' }
  const wrapUser: TestUser = { uid: 'top_edge_zoom_wrap_e2e', displayName: 'Zoom Wrap', email: 'zoomwrap@e2e.test' }
  const db = firestore()
  const seededIds: string[] = []
  try {
    const now = Date.now()
    await db.collection('items').doc('top-edge-zc2-dot').set({
      user: shortUser.uid,
      text: '#_pin/dot #sentinel hidden',
      time: now,
    })
    seededIds.push('top-edge-zc2-dot')
    for (let i = 0; i < 12; i++) {
      const id = `top-edge-zc2-w${i}`
      const h = i == 0 ? 160 : 100
      await db.collection('items').doc(id).set({
        user: wrapUser.uid,
        text: `#_pin #zc2_w${String(i).padStart(2, '0')}\n<div style="height:${h}px">row ${i}</div>`,
        time: now - i * 1000,
      })
      seededIds.push(id)
    }

    // 1. Short page (0 visible items, 0 toggles via #_pin/dot): unzoomed keeps default 612px bottom
    // padding, and zoom 0.85 on desktop (2 columns, border-box) reaches header & clears loading
    const shortSecret = secretFor(shortUser, 'testphrase')
    const shortUnzoomCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    await shortUnzoomCtx.addInitScript(sec => {
      if (window === window.top && location.protocol.startsWith('http')) localStorage.setItem('mindpage_secret', sec)
    }, shortSecret)
    const shortUnzoom = await shortUnzoomCtx.newPage()
    await signInRecovering(shortUnzoom, shortUser)
    await expect(shortUnzoom.locator('#sapper > .loading')).not.toHaveClass(/visible/, { timeout: 5_000 })
    const unzoomShort = await shortUnzoom.evaluate(() => {
      const items = document.querySelector('.items') as HTMLElement
      const header = document.querySelector('.header') as HTMLElement
      const visibleItems = document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden)').length
      return { stylePadBot: items.style.paddingBottom, visibleItems, headerRectTop: header.getBoundingClientRect().top }
    })
    expect(unzoomShort.visibleItems, 'unzoomed short page has 0 visible items').toBe(0)
    expect(unzoomShort.stylePadBot, 'unzoomed short page keeps default bottom padding').toBe('612px')
    expect(Math.abs(unzoomShort.headerRectTop), 'unzoomed short page rests at header').toBeLessThanOrEqual(2)
    await shortUnzoomCtx.close()

    // below 100% and just above it: on a tall window at 1.07 the old target (1836) could be reached
    // and the corrected one (1964.52) could not; then the zoom is cleared on the same page
    for (const [vw, vh, z] of [
      [1280, 720, '0.85'],
      [1920, 2160, '1.07'],
    ] as const) {
      const shortZoomCtx = await browser.newContext({ viewport: { width: vw, height: vh } })
      await shortZoomCtx.addInitScript(
        ([sec, zoom]) => {
          if (window === window.top && location.protocol.startsWith('http')) {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_zoom', zoom)
          }
        },
        [shortSecret, z] as const,
      )
      const shortZoom = await shortZoomCtx.newPage()
      await signInRecovering(shortZoom, shortUser)
      await expect(shortZoom.locator('#sapper > .loading'), `zoom ${z} short page clears loading overlay`).not.toHaveClass(/visible/, {
        timeout: 5_000,
      })
      const zoomShort = await shortZoom.evaluate(() => {
        const body = document.body
        const header = document.querySelector('.header') as HTMLElement
        const hRect = header.getBoundingClientRect()
        const bRect = body.getBoundingClientRect()
        const visibleItems = document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden)').length
        return {
          zoom: getComputedStyle(document.querySelector('.items')!).zoom,
          colCount: document.querySelectorAll('.column:not(.hidden)').length,
          visibleItems,
          maxScroll: body.scrollHeight - body.clientHeight,
          expectedScrollTop: body.scrollTop + hRect.top - bRect.top,
          headerRectTop: hRect.top,
        }
      })
      expect(zoomShort.zoom).toBe(z)
      expect(zoomShort.colCount, `${vw} wide at zoom ${z} uses 2 columns`).toBe(2)
      expect(zoomShort.visibleItems, `zoom ${z}: short page has 0 visible items`).toBe(0)
      expect(zoomShort.maxScroll, `zoom ${z}: short page can scroll to header`).toBeGreaterThanOrEqual(zoomShort.expectedScrollTop - 2)
      expect(Math.abs(zoomShort.headerRectTop), `zoom ${z}: short page rests at header`).toBeLessThanOrEqual(2)
      // clearing the zoom on the same short page: the first column's floor scales back (and at 1280 px
      // the column count drops from 2 to 1), and the page must not be left short of the header (it was
      // clamped up to 229 px below it)
      await runZoomCmd(shortZoom, '/_zoom')
      await expect
        .poll(() => shortZoom.evaluate(() => getComputedStyle(document.querySelector('.items')!).zoom), { message: `zoom ${z} cleared` })
        .toBe('1')
      await expect
        .poll(() => shortZoom.evaluate(() => document.querySelectorAll('.column:not(.hidden)').length), {
          message: `the column count without a zoom at ${vw} px`,
          timeout: 10_000,
        })
        .toBe(vw >= 1400 ? 2 : 1)
      await expect
        .poll(
          () =>
            shortZoom.evaluate(() => {
              const body = document.body
              const top = (document.querySelector('.header') as HTMLElement).getBoundingClientRect().top
              return { reachable: body.scrollHeight - body.clientHeight >= body.scrollTop + top - 2, atRest: Math.abs(top) <= 2 }
            }),
          { message: `after clearing zoom ${z} the short page still reaches the header and rests at it`, timeout: 10_000 },
        )
        .toEqual({ reachable: true, atRest: true })
      await shortZoomCtx.close()
    }

    // 2. Multi-column wrap scales screenHeight by appliedZoom (1800x720, 12 pinned items):
    // col 1 starts at item w2 unzoomed, w3 at 0.85, w1 at 1.25
    const wrapCtx = await browser.newContext({ viewport: { width: 1800, height: 720 } })
    await wrapCtx.addInitScript(sec => {
      if (window === window.top && location.protocol.startsWith('http')) localStorage.setItem('mindpage_secret', sec)
    }, secretFor(wrapUser, 'testphrase'))
    const wrapPage = await wrapCtx.newPage()
    await signInRecovering(wrapPage, wrapUser)
    await expect(wrapPage.locator('#sapper > .loading')).not.toHaveClass(/visible/, { timeout: 10_000 })
    await expect.poll(() => wrapPage.evaluate(() => window.__rendered)).toBe(true)
    const upgradeLater = wrapPage.getByText('Not Now', { exact: true })
    if (await upgradeLater.isVisible().catch(() => false)) await upgradeLater.click()
    const firstCol1Id = () =>
      wrapPage.evaluate(() => document.querySelectorAll('.column:not(.hidden)')[1]?.querySelector('.super-container')?.id ?? null)
    await expect.poll(firstCol1Id, { message: 'unzoomed col 1 starts at w2', timeout: 10_000 }).toBe('super-container-top-edge-zc2-w2')
    await runZoomCmd(wrapPage, '/_zoom 0.85')
    await expect.poll(async () => (await checkTop(wrapPage)).zoom).toBe('0.85')
    await expect
      .poll(firstCol1Id, { message: 'zoom 0.85 wraps later in local height (w3)', timeout: 10_000 })
      .toBe('super-container-top-edge-zc2-w3')
    await runZoomCmd(wrapPage, '/_zoom 1.25')
    await expect.poll(async () => (await checkTop(wrapPage)).zoom).toBe('1.25')
    await expect
      .poll(firstCol1Id, { message: 'zoom 1.25 wraps earlier in local height (w1)', timeout: 10_000 })
      .toBe('super-container-top-edge-zc2-w1')
    await runZoomCmd(wrapPage, '/_zoom')
    await expect.poll(async () => (await checkTop(wrapPage)).zoom).toBe('1')
    await expect
      .poll(firstCol1Id, { message: 'clearing zoom restores unzoomed wrap (w2)', timeout: 10_000 })
      .toBe('super-container-top-edge-zc2-w2')
    await wrapCtx.close()
  } finally {
    await Promise.all(seededIds.map(id => db.collection('items').doc(id).delete()))
  }
})

test('/_zoom validates its argument, shares the factor between layout and style across storage events, and ignores unsupported stored values', async ({
  browser,
}) => {
  const readZoomState = (page: Page) =>
    page.evaluate(() => {
      const items = document.querySelector('.items') as HTMLElement
      const header = document.querySelector('.header') as HTMLElement
      return {
        inlineZoom: items.style.zoom,
        computedZoom: getComputedStyle(items).zoom,
        cols: document.querySelectorAll('.column:not(.hidden)').length,
        stored: localStorage.getItem('mindpage_zoom'),
        headerRectTop: header.getBoundingClientRect().top,
        clientWidth: document.documentElement.clientWidth,
      }
    })

  // Live checks at 1280x720, where 0.85 / 85% give 2 columns while fallback 1 (and parseFloat('85%') == 85) gives 1:
  // (a) 85% gives the same number of columns as 0.85,
  // (d) the command refuses 1e-8% and 0.85% (and CSS-refused forms), leaves storage unchanged, and reload works,
  // (b) a value set from another window (storage event) at a constant width is applied and the layout follows
  const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await deskCtx.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))
  try {
    await loadAnonymous(page)
    expect((await readZoomState(page)).cols, 'unzoomed at 1280 px uses 1 column').toBe(1)

    // (a) 0.85 -> 2 cols, 1.25 -> 1 col, 85% -> back to 2 cols (matching 0.85 at 1280 px)
    await runZoomCmd(page, '/_zoom 0.85')
    await expect.poll(async () => (await readZoomState(page)).computedZoom, { message: '0.85 applied' }).toBe('0.85')
    await expect.poll(async () => (await readZoomState(page)).cols, { message: '0.85 at 1280 px uses 2 columns' }).toBe(2)
    const atDecimal = await readZoomState(page)

    await runZoomCmd(page, '/_zoom 1.25')
    await expect.poll(async () => (await readZoomState(page)).computedZoom, { message: '1.25 applied' }).toBe('1.25')
    await expect.poll(async () => (await readZoomState(page)).cols, { message: '1.25 at 1280 px uses 1 column' }).toBe(1)

    await runZoomCmd(page, '/_zoom 85%')
    await expect.poll(async () => (await readZoomState(page)).inlineZoom, { message: '85% inline zoom applied' }).toBe('85%')
    await expect.poll(async () => (await readZoomState(page)).computedZoom, { message: '85% computed zoom applied' }).toBe('0.85')
    await expect
      .poll(async () => (await readZoomState(page)).cols, {
        message: '85% at 1280 px gives the same column count as 0.85 (width / 0.85, not width / 85 or fallback 1)',
        timeout: 10_000,
      })
      .toBe(atDecimal.cols)
    const atPercent = await readZoomState(page)
    expect(Math.abs(atPercent.headerRectTop), `85%: header rests at top (got ${atPercent.headerRectTop})`).toBeLessThanOrEqual(2)

    // (d) invalid / out-of-range arguments are refused with one line, leave stored value intact, and reload works
    for (const bad of ['1e-8%', '0.85%', '2.', '85.%', '1.e2', 'calc(85%)']) {
      await runZoomCmd(page, `/_zoom ${bad}`)
      const modal = page.locator('.background.visible .modal')
      await expect(modal, `/_zoom ${bad} shows refusal alert`).toBeVisible({ timeout: 5_000 })
      const line = modal.locator('p')
      await expect(line, `/_zoom ${bad} alert has one paragraph`).toHaveCount(1)
      const text = (await line.innerText()).trim()
      expect(text, `/_zoom ${bad} explains what it accepts`).toContain('0.25')
      expect(text, `/_zoom ${bad} explains percentage bounds`).toContain('25%')
      expect(text, `/_zoom ${bad} alert is a single line`).not.toContain('\n')
      await page.keyboard.press('Escape')
      await expect(modal, `/_zoom ${bad} alert dismissed`).toBeHidden({ timeout: 5_000 })
      const afterBad = await readZoomState(page)
      expect(
        { stored: afterBad.stored, computedZoom: afterBad.computedZoom, cols: afterBad.cols },
        `/_zoom ${bad} leaves stored zoom and layout unchanged`,
      ).toEqual({ stored: '85%', computedZoom: '0.85', cols: 2 })
    }
    await page.reload()
    await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
    await waitForApp(page)
    expect(pageErrors, 'no page errors before or after reload').toEqual([])
    const afterReload = await readZoomState(page)
    expect(
      { stored: afterReload.stored, inlineZoom: afterReload.inlineZoom, computedZoom: afterReload.computedZoom, cols: afterReload.cols },
      'reload works cleanly with preserved 85% zoom',
    ).toEqual({ stored: '85%', inlineZoom: '85%', computedZoom: '0.85', cols: 2 })

    // (b) a value set from another window (storage event) at a constant width is applied and the layout follows
    const widthBefore = afterReload.clientWidth
    const other = await deskCtx.newPage()
    await other.goto('/server_id')
    // 85% (2 cols) -> 1.25 (1 col) at constant width via storage event
    await other.evaluate(() => localStorage.setItem('mindpage_zoom', '1.25'))
    await expect
      .poll(
        async () => {
          const s = await readZoomState(page)
          return { inlineZoom: s.inlineZoom, computedZoom: s.computedZoom, cols: s.cols, clientWidth: s.clientWidth }
        },
        { message: 'storage event 1.25 applied and layout drops to 1 column at constant width', timeout: 10_000 },
      )
      .toEqual({ inlineZoom: '1.25', computedZoom: '1.25', cols: 1, clientWidth: widthBefore })

    // 1.25 (1 col) -> 85% (2 cols) at constant width via storage event
    await other.evaluate(() => localStorage.setItem('mindpage_zoom', '85%'))
    await expect
      .poll(
        async () => {
          const s = await readZoomState(page)
          return { inlineZoom: s.inlineZoom, computedZoom: s.computedZoom, cols: s.cols, clientWidth: s.clientWidth }
        },
        { message: 'storage event 85% applied and layout returns to 2 columns at constant width', timeout: 10_000 },
      )
      .toEqual({ inlineZoom: '85%', computedZoom: '0.85', cols: 2, clientWidth: widthBefore })

    // 85% -> 0.85 (same factor & document width, different CSS text): re-applies independently of width
    await other.evaluate(() => localStorage.setItem('mindpage_zoom', '0.85'))
    await expect
      .poll(async () => (await readZoomState(page)).inlineZoom, {
        message: 'storage event 0.85 re-applies style independently of documentWidth',
        timeout: 10_000,
      })
      .toBe('0.85')

    // unsupported value from another window clears inline zoom, falls back to 1 column at 1280 px, and leaves storage alone
    await other.evaluate(() => localStorage.setItem('mindpage_zoom', 'calc(85%)'))
    await expect
      .poll(
        async () => {
          const s = await readZoomState(page)
          return { inlineZoom: s.inlineZoom, computedZoom: s.computedZoom, stored: s.stored, cols: s.cols }
        },
        { message: 'storage event calc(85%) clears inline zoom, drops to 1 column, and leaves storage alone', timeout: 10_000 },
      )
      .toEqual({ inlineZoom: '', computedZoom: '1', stored: 'calc(85%)', cols: 1 })
    await other.close()
  } finally {
    await deskCtx.close()
  }

  // (c) nonempty startup settings resolving to 1 (`calc(85%)` unsupported, `100%` supported) at
  // 1600x720 with 0 visible items: unsupported CSS is cleared while supported CSS applies, storage
  // stays intact, layout uses 2 columns, and the first column's floor still clears loading and lands
  // the header at the top
  const invalidUser: TestUser = { uid: 'top_edge_zoom_invalid_e2e', displayName: 'Zoom Invalid', email: 'zoominvalid@e2e.test' }
  const db = firestore()
  const docId = 'top-edge-zval-dot'
  await db.collection('items').doc(docId).set({
    user: invalidUser.uid,
    text: '#_pin/dot #sentinel hidden',
    time: Date.now(),
  })
  const invalidSecret = secretFor(invalidUser, 'testphrase')
  try {
    for (const [storedZoom, expectedInline] of [
      ['calc(85%)', ''],
      ['100%', '100%'],
    ] as const) {
      const coldCtx = await browser.newContext({ viewport: { width: 1600, height: 720 } })
      try {
        await coldCtx.addInitScript(
          ([sec, z]) => {
            if (window === window.top && location.protocol.startsWith('http')) {
              localStorage.setItem('mindpage_secret', sec)
              localStorage.setItem('mindpage_kdf', 'off')
              localStorage.setItem('mindpage_zoom', z)
            }
          },
          [invalidSecret, storedZoom] as const,
        )
        const coldPage = await coldCtx.newPage()
        await signInRecovering(coldPage, invalidUser)
        await expect(coldPage.locator('#sapper > .loading'), `cold start with ${storedZoom} clears loading overlay`).not.toHaveClass(/visible/, {
          timeout: 5_000,
        })
        const cold = await coldPage.evaluate(() => {
          const body = document.body
          const items = document.querySelector('.items') as HTMLElement
          const header = document.querySelector('.header') as HTMLElement
          const hRect = header.getBoundingClientRect()
          const bRect = body.getBoundingClientRect()
          return {
            inlineZoom: items.style.zoom,
            computedZoom: getComputedStyle(items).zoom,
            cols: document.querySelectorAll('.column:not(.hidden)').length,
            stored: localStorage.getItem('mindpage_zoom'),
            visibleItems: document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden)').length,
            maxScroll: body.scrollHeight - body.clientHeight,
            expectedScrollTop: body.scrollTop + hRect.top - bRect.top,
            headerRectTop: hRect.top,
          }
        })
        expect(cold.inlineZoom, `${storedZoom} cold start inline zoom`).toBe(expectedInline)
        expect(cold.computedZoom, `${storedZoom} cold start uses computed zoom 1`).toBe('1')
        expect(cold.cols, `${storedZoom} at 1600 px uses 2 columns`).toBe(2)
        expect(cold.stored, `${storedZoom} cold start leaves localStorage untouched`).toBe(storedZoom)
        expect(cold.visibleItems, `${storedZoom}: short fixture has 0 visible items`).toBe(0)
        expect(
          cold.maxScroll,
          `${storedZoom} short page at 1600x720 can reach header (maxScroll=${cold.maxScroll}, expected=${cold.expectedScrollTop})`,
        ).toBeGreaterThanOrEqual(cold.expectedScrollTop - 2)
        expect(
          Math.abs(cold.headerRectTop),
          `${storedZoom} short page at 1600x720 rests at header (headerRectTop=${cold.headerRectTop})`,
        ).toBeLessThanOrEqual(2)
      } finally {
        await coldCtx.close()
      }
    }
  } finally {
    await db.collection('items').doc(docId).delete()
  }
})
