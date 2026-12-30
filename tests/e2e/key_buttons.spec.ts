import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { mkdirSync } from 'fs'
import { resolve } from 'path'
import { SCROLLER_PREF_KEY } from '../../src/scroller_trial.js'
import {
  ADMIN,
  FAKE_GITHUB_TOKEN,
  firestore,
  install,
  interceptMindItems,
  loadAdmin,
  loadUser,
  secretFor,
  waitForApp,
  waitWritesSettled,
} from './helpers.js'

// pictures of the strip states, written only where KEY_BUTTONS_SHOTS names a directory for them
const SHOTS = process.env.KEY_BUTTONS_SHOTS
const shot = async (page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), ...(clip ? { clip } : {}) })
}

// the #key_buttons item (mind.items key_buttons.js; the vault's todo of 2026-11-17): the keys
// that navigate items as buttons on the page, for a device without a keyboard. The item sends
// the key (keyboard events dispatched on the page) and copies nothing of the app's navigation,
// so this row is where a press is seen to do what the key does: every walk below is made once
// with the real keys and once with a finger's taps on the buttons, and the two must agree.
// phases: (a) on a desktop, an install after the page's welcome draws the row hidden, and a
// desktop never shows it; (b) a phone shows it: seven round buttons along the window's bottom
// edge, left of the sparkle's place, each one hit by a tap at its centre, none over the header;
// (c) the arrows: Down to the highest numbered child, Right and Left through the siblings (and around),
// Up to the parent; (d) the create button is Shift+Enter: from the window a child of the named
// item with its editor focused, and in that focused editor the editor's own save, which waits
// for the modifier's release; (e) the scroll buttons are Ctrl+Alt+Up and Ctrl+Alt+Down: to the
// top with a history entry, and back to the position; (f) the on-screen keyboard (SIMULATED: a
// desktop lane has none) comes up under an editor whose caret is low in the window: the main
// row hides and a short row shows just above the keyboard, placed from the visual viewport,
// and nothing scrolls (the caret's scroll is switched off); its Tab and Shift+Tab indent and
// outdent a bulleted line as the real keys do and leave the editor its focus, Shift+Space is
// not intercepted and types a space with no indent, and its Shift+Enter saves the item; with no
// field focused there is no keyboard, whatever the view says; where the window's own height
// follows the keyboard, the view against the tallest seen still reads it; a tap is asked again
// whom it is for: the focus gone from the MindBox and the row still showing, Done sends
// nothing; and the keyboard of a field that is no editor of the app (an input embedded in an
// item, and a textarea of an item's own markup in a box of class `editor`) hides the main row
// and the reload button and is offered no row: the field keeps its focus and what was typed,
// the MindBox its contents, and no item is made; (g) the reload
// button, hidden on the desktop page (no reload button on a device with a keyboard) and at the lower
// left on a phone (the sparkle's mirror; no sparkle is drawn in this
// lane), clear of the main row, hidden while the
// keyboard is up; a tap reloads the page at once while nothing would be lost; with text typed
// into an item's editor it asks first, in the app's dialog: cancelled, the page and the typed
// text stay, and confirmed, the page reloads once with no question of the browser's on top; on
// an app without a reload of its own (the released one) the item asks before EVERY reload, the
// one after its owner kept a draft included (the item's close button, then Cancel: an open edit
// like any other since 2026-11-24, before that a state that read as clean through an item's
// handles), and a clean page's; with a save that is not finished (a write held
// at the network, a second save waiting behind it, the item's texts all agreeing) the app asks
// as well: cancelled, the page stays until the waiting write has gone out; (h) more than one period
// of the task after the install the desktop page has a live controller, and the item's deletion
// removes the rows and the button at its task's next look
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

// a phone, as far as a desktop lane can play one: a narrow touch window whose primary pointer
// is coarse (Chromium's touch emulation)
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const ROOT = '#e2e_keys'
const NAV = '#e2e_nav' // small tree for the navigation-arrow lights, desktop strip and backdrop row
const LIST = '#e2e_keys_list' // an item with a bulleted line, for the Tab
const FIELD = '#e2e_keys_field' // an item with a field of its own, which is no editor of the app
const QUESTION = 'Reload and discard unsaved changes?' // the app's, where something would be lost
const ASKS = 'Reload and discard any unsaved changes?' // the item's own, on an app without a reload of its own
const WRITES = /Firestore\/Write\/channel/ // the requests of the Firestore client's writes (its Listen stream is another)
const TEXT = `${LIST}\n- one\n- two`
const BAR = '[data-key-buttons="bar"]'
const ABOVE = '[data-key-buttons="keyboard"]'
const RELOAD = '[data-key-buttons="reload"]'
const RESET = '[data-key-buttons="reset"]'
const NAV_STRIP = '[data-key-buttons="nav-strip"]'
const NAV_V = '[data-key-buttons="nav-vertical"]'
const NAV_H = '[data-key-buttons="nav-horizontal"]'
const BACKDROP = '[data-key-buttons="backdrop"]'
const KEYBOARD_PX = 336 // what the simulated keyboard takes of the window's height
// the two rows' keys, in the rows' order, named here outright: a key of the item's table that
// is changed is then a walk, a save or a row below that fails, and nothing here reads how the
// item's code is spelled
const NAMES = ['top', 'back', 'create', 'left', 'up', 'down', 'right']
const STRIP_NAMES = ['top', 'back', 'left', 'up', 'down', 'right', 'create']
const STRIP_KEYS: [string, string][] = [
  ['top', 'Ctrl+Alt+Up'],
  ['back', 'Ctrl+Alt+Down'],
  ['left', 'Left'],
  ['up', 'Up'],
  ['down', 'Down'],
  ['right', 'Right'],
  ['create', 'Shift+Enter'],
]
const ABOVE_NAMES = ['slash', 'underscore', 'hash', 'backtick', 'percent', 'outdent', 'indent', 'done']
const ABOVE_MINDBOX_NAMES = ['slash', 'underscore', 'hash', 'backtick', 'percent', 'outdent', 'indent', 'clear', 'done']
// expected contiguous hit widths for the keyboard row: each button absorbs half of each adjacent gap
const aboveWidths = (names: readonly string[], spaced: boolean, look: Look) =>
  names.map((n, i) => {
    const pl = i === 0 ? 0 : spaced && n === 'outdent' ? look.group / 2 : look.gap / 2
    const pr = i === names.length - 1 ? 0 : spaced && names[i + 1] === 'outdent' ? look.group / 2 : look.gap / 2
    return pl + look.size + pr
  })
// the #vault item's sparkle: 14 px from the right edge, 10 px from the bottom, 24 px wide and
// high (the reload button is its mirror at the left). The numbers are its rule's in vault.md;
// the items' own table (mind.items tests/key_buttons_test.js) holds the button's to that rule
const SPARKLE = [14, 10, 24, 24]
// the item's table of the look (sizes, places, a color), read from the installed item on the
// page: a number changed there is what (b) expects, with none repeated here
type Look = {
  size: number
  gap: number
  group: number
  right: number
  bottom: number
  color: string
  valid: string
  dim: number
  above: number
  edge: number
  reload: { size: number; left: number; bottom: number; icon: number }
  backdrop: { fill: string; blur: string; border: string; shadow: string; shadow_blur: number; merge: number }
}
const KEYS: Record<string, string> = { top: 'Control+Alt+ArrowUp', back: 'Control+Alt+ArrowDown', create: 'Shift+Enter', left: 'ArrowLeft', up: 'ArrowUp', down: 'ArrowDown', right: 'ArrowRight' }

const query = (page: Page) => page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value)
const scrollTop = (page: Page) => page.evaluate(() => document.body.scrollTop)
const headerTop = (page: Page) => page.evaluate(() => (document.querySelector('.header') as HTMLElement).offsetTop)
const entries = (page: Page) => page.evaluate(() => [(window as any)._history.length, (window as any)._history_index] as const)
const blur = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
// the two ways of pressing: the real key, and a finger's tap at the centre of the key's button
const key = (page: Page) => (name: string) => page.keyboard.press(KEYS[name])
const tap = (page: Page, row = BAR) => async (name: string) => {
  const box = (await page.locator(`${row} > button[data-key="${name}"]`).boundingBox())!
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
}
// the on-screen keyboard, SIMULATED: `up`, the visual viewport is made to report a height shorter
// than the window's by the keyboard's, as a phone's does while its keyboard is up (the window's
// own height stays), and its resize is announced; `follows`, the window's own height reports
// the short height too (a window that is resized with the keyboard); `down`, both report their own
const keyboard = (page: Page, state: 'up' | 'follows' | 'down') =>
  page.evaluate(([state, px]) => {
    const view = window.visualViewport!
    const kept = ((window as any).__kept ??= { tall: window.innerHeight, inner: Object.getOwnPropertyDescriptor(window, 'innerHeight') })
    const short = () => kept.tall - (px as number)
    if (state == 'down') delete (view as any).height
    else Object.defineProperty(view, 'height', { configurable: true, get: short })
    if (state == 'follows') Object.defineProperty(window, 'innerHeight', { configurable: true, get: short })
    else if (kept.inner) Object.defineProperty(window, 'innerHeight', kept.inner)
    else delete (window as any).innerHeight
    if (state == 'down') delete (window as any).__kept
    view.dispatchEvent(new Event('resize'))
    return [view.height, window.innerHeight]
  }, [state, KEYBOARD_PX] as const)
// a row's place and visible buttons: each button's box, and whether a finger at its centre hits it
const rowLook = (page: Page, row: string) =>
  page.evaluate(row => {
    const bar = document.querySelector(row)!
    const box = bar.getBoundingClientRect()
    const visible = Array.from(bar.children).filter(button => !(button as HTMLElement).hidden)
    return {
      names: visible.map(button => (button as HTMLElement).dataset.key),
      buttons: visible.map(button => {
        const box = button.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return [box.width, box.height, hit === button || button.contains(hit)]
      }),
      right: box.right,
      bottom: box.bottom,
    }
  }, row)
type Press = (name: string) => Promise<void>

// the box names an item, as a tag click leaves it: the query applied and the item shown as the target
const name = async (page: Page, label: string) => {
  await page.evaluate(label => (window as any).MindBox.set(label, { scroll: true }), label)
  await shown(page, label)
  await blur(page)
}
const shown = (page: Page, label: string) =>
  expect
    .poll(async () => [(await query(page)).trim(), await page.evaluate(() => (document.querySelector('.container.target mark.label') as HTMLElement | null)?.title ?? null)], { message: `${label} named and shown` })
    .toEqual([label, label])

// (c) the walk through the tree: from the root Down, Right, Right, Left, Up; what the box names after each
const walk = async (page: Page, press: Press) => {
  await name(page, ROOT)
  const seen: string[] = []
  for (const step of ['down', 'right', 'right', 'left', 'up']) {
    const before = await query(page)
    await press(step)
    await expect.poll(() => query(page), { message: `${step} from ${before}` }).not.toBe(before)
    seen.push((await query(page)).trim())
    await shown(page, seen[seen.length - 1])
  }
  return seen
}

// (d) the create key from the window, then again in the editor it opened: the child's label, whether
// its editor took the focus, and the child as saved by the second press
const reply = async (page: Page, press: Press, parent: string) => {
  await name(page, parent)
  await press('create')
  const child = `${parent}/0`
  await expect.poll(() => query(page), { message: `a child of ${parent}` }).toBe(`${child} `)
  const id = await page.evaluate(label => window._item(label, true)!.id, child)
  await expect(page.locator(`#textarea-${id}`), 'the new item is edited, with the focus').toBeFocused()
  await page.keyboard.type('a reply')
  await press('create') // in the focused editor: its save, once the modifier is released
  const saved = () => page.evaluate(label => [(window._item(label, true) as any).editing, window._item(label, true)!.text] as const, child)
  await expect.poll(saved, { message: `${child} saved by the key in its editor` }).toEqual([false, `${child} a reply`])
  return child
}

// (e) the two scrolls from a scrolled page: to the top with a history entry, and back to the position
const scrolls = async (page: Page, press: Press) => {
  await blur(page)
  const top = await headerTop(page)
  await expect
    .poll(async () => {
      await page.evaluate(y => document.body.scrollTo(0, y), top + 600)
      await page.waitForTimeout(150)
      return scrollTop(page)
    }, { message: 'the body scrolled below the header' })
    .toBeGreaterThan(top + 300)
  const position = await scrollTop(page)
  const [, index] = await entries(page)
  await press('top')
  await expect.poll(async () => Math.abs((await scrollTop(page)) - top) <= 2, { message: 'at the top' }).toBe(true)
  // one entry pushed after the current one, the last now (an entry ahead of it, left by an earlier Back, is dropped)
  expect(await entries(page), 'the scroll to the top pushed one entry').toEqual([index + 2, index + 1])
  await press('back')
  await expect.poll(async () => Math.abs((await scrollTop(page)) - position) <= 2, { message: 'back at the position' }).toBe(true)
  await page.waitForTimeout(300) // whatever the restore scheduled
  expect([Math.abs((await scrollTop(page)) - position) <= 2, await entries(page)], 'still there, one entry back').toEqual([true, [index + 2, index]])
}

test('the key buttons show on a phone, and a tap on one does what its key does', async ({ page, browser }) => {
  // (a) a desktop: the install draws the row through the item's own change hook, and hides it
  await loadAdmin(page)
  expect(await install(page, 'key_buttons')).toBeNull()
  const installed = Date.now()
  await expect(page.locator(BAR)).toHaveCount(1)
  await expect(page.locator(BAR), 'a desktop does not show the buttons').toBeHidden()
  await expect(page.locator(ABOVE), 'nor the row above a keyboard').toBeHidden()
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(false)
  // (typed: an untyped <input> in an item is the app's image upload; the textarea in a box of
  // class `editor` is a widget of the item's own, built as the app's editors are)
  await page.evaluate(([root, list, field]) => [`${root} a fixture`, `${root}/1 a fixture`, `${root}/2 a fixture`, list, `${field} a fixture\n\n<input type="text" id="e2e_keys_field">\n\n<div class="editor"><textarea id="widget-notes"></textarea></div>`].forEach(text => void window._create(text)), [ROOT, TEXT, FIELD])
  await expect.poll(() => page.evaluate(labels => labels.every(label => !!window._item(label, true)?.saved_id), [ROOT, `${ROOT}/1`, `${ROOT}/2`, LIST, FIELD]), { timeout: 30_000 }).toBe(true)

  // (b) a phone, the same account: the row is drawn at the page's welcome, and shown
  const context = await browser.newContext(PHONE)
  const phone = await context.newPage()
  await loadAdmin(phone)
  const bar = phone.locator(BAR)
  const above = phone.locator(ABOVE)
  await expect(bar).toBeVisible()
  await expect(above, 'no keyboard is up').toBeHidden()
  const LOOK: Look = await phone.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK'))
  const look = await phone.evaluate(([selector, color]) => {
    const bar = document.querySelector(selector)!
    const header = document.querySelector('.header')!.getBoundingClientRect()
    const row = bar.getBoundingClientRect()
    // the look's color as the browser computes one
    const probe = document.body.appendChild(Object.assign(document.createElement('span'), { style: `color: ${color}` }))
    const colored = getComputedStyle(probe).color
    probe.remove()
    return {
      names: Array.from(bar.children, button => (button as HTMLElement).dataset.key),
      // each button: a circle of its size whose centre is its own, so nothing of the page covers it
      buttons: Array.from(bar.children, button => {
        const box = button.getBoundingClientRect()
        const style = getComputedStyle(button)
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return [box.width, box.height, style.borderRadius, style.color == colored, hit === button || button.contains(hit)]
      }),
      right: innerWidth - row.right,
      bottom: innerHeight - row.bottom,
      left: row.left >= 0,
      clear: header.bottom < row.top, // the MindBox, its buttons and the status line are far above
      labelled: Array.from(bar.children).every(button => !!button.getAttribute('aria-label') && !!button.querySelector('svg')),
    }
  }, [BAR, LOOK.color])
  expect(look).toEqual({ names: NAMES, buttons: NAMES.map(() => [LOOK.size, LOOK.size, '50%', true, true]), right: LOOK.right, bottom: LOOK.bottom, left: true, clear: true, labelled: true })

  // (c) the arrows, by the keys and by the buttons (Down enters highest numbered child /2; Right wraps through /1, /2; Left steps to /1; Up returns)
  const steps = [`${ROOT}/2`, `${ROOT}/1`, `${ROOT}/2`, `${ROOT}/1`, ROOT]
  expect(await walk(phone, key(phone)), 'the keys').toEqual(steps)
  expect(await walk(phone, tap(phone)), 'the buttons').toEqual(steps)

  // (d) the create key, from the window and in the editor it opens
  expect(await reply(phone, key(phone), `${ROOT}/1`)).toBe(`${ROOT}/1/0`)
  expect(await reply(phone, tap(phone), `${ROOT}/2`)).toBe(`${ROOT}/2/0`)

  // (e) the scrolls
  await name(phone, ROOT)
  await scrolls(phone, key(phone))
  await scrolls(phone, tap(phone))

  // (f) an editor of an item with a bulleted line, opened by the window's Enter on the named item
  await name(phone, LIST)
  await phone.keyboard.press('Enter')
  const id = await phone.evaluate(label => window._item(label, true)!.id, LIST)
  const editor = phone.locator(`#textarea-${id}`)
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue(TEXT)
  await phone.evaluate(id => (textarea => textarea.setSelectionRange(textarea.value.length, textarea.value.length))(document.getElementById('textarea-' + id) as HTMLTextAreaElement), id)
  // what the real keys do there: Tab indents the caret's line, Shift+Tab takes the indent back
  const INDENTED = `${LIST}\n- one\n  - two`
  await phone.keyboard.press('Tab')
  await expect(editor).toHaveValue(INDENTED)
  await phone.keyboard.press('Shift+Tab')
  await expect(editor).toHaveValue(TEXT)
  // the editor low in the window, its last line where the keyboard will be
  const editorBottom = () => phone.evaluate(id => document.getElementById('textarea-' + id)!.getBoundingClientRect().bottom, id)
  await phone.evaluate(id => document.body.scrollBy(0, document.getElementById('textarea-' + id)!.getBoundingClientRect().bottom - (window.innerHeight - 44)), id)
  await expect.poll(async () => Math.abs((await editorBottom()) - (PHONE.viewport.height - 44)) <= 1, { message: 'the editor near the window\'s bottom' }).toBe(true)
  // the keyboard comes up: the main row hides, and the keyboard's row shows just above the
  // keyboard, from the visual viewport; nothing scrolls, though the caret's line is under the
  // keyboard (the caret's scroll is switched off in the item's table)
  const view = PHONE.viewport.height - KEYBOARD_PX
  expect(await keyboard(phone, 'up')).toEqual([view, PHONE.viewport.height])
  await expect(bar, 'hidden while the keyboard is up').toBeHidden()
  await expect(above).toBeVisible()
  await expect(phone.locator(RELOAD), 'the reload button too').toBeHidden()
  expect(await rowLook(phone, ABOVE)).toEqual({ names: ABOVE_NAMES, buttons: aboveWidths(ABOVE_NAMES, true, LOOK).map(w => [w, LOOK.size, true]), right: PHONE.viewport.width - LOOK.edge, bottom: view - LOOK.above })
  await phone.waitForTimeout(500) // past every wait of the item's
  // (the editor's place in the window is the witness: off iOS the app resizes its padding with the
  // view and corrects the scroll by as much, so the scroll position changes while nothing moves)
  expect(Math.abs((await editorBottom()) - (PHONE.viewport.height - 44)) <= 2, 'the keyboard moved nothing: the editor\'s last line is where it was, under the keyboard').toBe(true)
  await expect(editor, 'the editor keeps the focus').toBeFocused()
  // its Tab and Shift+Tab are the keys', and the editor keeps its focus (and so its keyboard)
  const press = tap(phone, ABOVE)
  await press('indent')
  await expect(editor).toHaveValue(INDENTED)
  await expect(editor, 'a tap on the row takes no focus').toBeFocused()
  await press('outdent')
  await expect(editor).toHaveValue(TEXT)
  await expect(editor).toBeFocused()
  // Shift+Space on a touch device is not intercepted: the editor gets Space (not Tab), and its
  // value gains a space and no indent
  await editor.evaluate(el => {
    const seen: [string, boolean][] = []
    const onKey = (e: Event) => seen.push([(e as KeyboardEvent).code, e.defaultPrevented])
    el.addEventListener('keydown', onKey)
    ;(window as any).__shift_space_probe = { seen, stop: () => el.removeEventListener('keydown', onKey) }
  })
  await phone.keyboard.press('Shift+Space')
  const shiftSpaceKeys = await phone.evaluate(() => {
    const probe = (window as any).__shift_space_probe as { seen: [string, boolean][]; stop: () => void }
    probe.stop()
    delete (window as any).__shift_space_probe
    return probe.seen.filter(([code]) => code == 'Space' || code == 'Tab')
  })
  expect(shiftSpaceKeys, 'Shift+Space reaches the editor unprevented as Space, with no Tab sent in its place').toEqual([['Space', false]])
  await expect(editor, 'Shift+Space in an editor on a touch device types a space and no indent').toHaveValue(`${TEXT} `)
  await phone.keyboard.press('Backspace')
  await expect(editor).toHaveValue(TEXT)
  await press('indent')
  await expect(editor).toHaveValue(INDENTED)
  // its Shift+Enter is the editor's own: the item saved as typed, the editor closed
  await press('done')
  await expect.poll(() => phone.evaluate(label => [(window._item(label, true) as any).editing, window._item(label, true)!.text] as const, LIST), { message: 'saved by the row\'s Shift+Enter' }).toEqual([false, INDENTED])
  // no field has the focus now: no keyboard is read, though the view is still short, and the main row is back
  await expect(bar, 'the main row with nothing focused').toBeVisible()
  await expect(above).toBeHidden()
  expect(await keyboard(phone, 'down')).toEqual([PHONE.viewport.height, PHONE.viewport.height])
  // a window whose own height follows the keyboard (what the owner's phone may have done once):
  // the window's signal reads nothing, the view against the tallest seen reads the keyboard
  await phone.locator('.header .backdrop').first().click()
  await expect(phone.locator('#textarea-mindbox')).toBeFocused()
  expect(await keyboard(phone, 'follows')).toEqual([view, view])
  await expect(above, 'the keyboard\'s row by the view alone').toBeVisible()
  await expect(bar).toBeHidden()
  expect((await rowLook(phone, ABOVE)).bottom).toBe(view - LOOK.above)
  // a tap is asked again whom it is for. the focus gone from the box and the row still showing
  // (the item looks again 150 ms after a focus leaves), Done sends nothing: the window's own
  // Shift+Enter would make a child of the item the MindBox names
  const count = () => phone.evaluate(() => (window as any)._items().length as number)
  const items = await count()
  const left = await phone.evaluate(done => {
    const button = document.querySelector(done) as HTMLElement
    ;(document.activeElement as HTMLElement).blur()
    const state = [document.activeElement === document.body, !button.parentElement!.hidden]
    button.click()
    return state
  }, `${ABOVE} > button[data-key="done"]`)
  expect(left, 'the focus gone, the row still showing at the click').toEqual([true, true])
  await phone.waitForTimeout(400) // past the item's look, and whatever a sent key would have started
  expect([await count(), (await query(phone)).trim()], 'nothing sent: no item made, the MindBox as it was').toEqual([items, LIST])
  await expect(bar, 'the item\'s look after the focus left: no keyboard, the main row').toBeVisible()
  expect(await keyboard(phone, 'down')).toEqual([PHONE.viewport.height, PHONE.viewport.height])
  await expect(above, 'hidden once the keyboard is down').toBeHidden()
  await expect(bar, 'shown again').toBeVisible()
  await blur(phone)
  // a field that is no editor of the app: an input embedded in an item, and a textarea of the
  // item's own markup in a box of class `editor` (a widget built as the app's editors are, which
  // the app names neither `textarea-mindbox` nor after an item being edited). Its keyboard hides
  // the main row and the reload button, as any keyboard does, and no row is offered above it:
  // the row's keys are the app's editors', and a Shift+Enter sent from this field would reach
  // the window and make an item of what the MindBox names. Nothing of the hidden row answers a
  // click either. The field keeps its focus and the letters typed, the MindBox its contents,
  // and no item is made
  await name(phone, FIELD)
  for (const [selector, what] of [['#e2e_keys_field', 'an input'], ['#widget-notes', 'a textarea in a box of class editor']]) {
    const field = phone.locator(selector)
    await field.focus()
    await expect(field).toBeFocused()
    expect(await keyboard(phone, 'up')).toEqual([view, PHONE.viewport.height])
    await expect(bar, `the main row hides for any keyboard (${what})`).toBeHidden()
    await expect(phone.locator(RELOAD), 'and so does the reload button').toBeHidden()
    await expect(above, `no row above the keyboard of a field that is no editor of the app (${what})`).toBeHidden()
    await phone.keyboard.type('typed')
    await phone.evaluate(done => (document.querySelector(done) as HTMLElement).click(), `${ABOVE} > button[data-key="done"]`)
    await phone.waitForTimeout(400) // past every wait of the item's, and whatever a sent key would have started
    await expect(above, `still no row (${what})`).toBeHidden()
    await expect(field, `the field keeps the focus (${what})`).toBeFocused()
    await expect(field, `and the letters typed (${what})`).toHaveValue('typed')
    expect([(await query(phone)).trim(), await count()], 'the MindBox as it was, and no item made').toEqual([FIELD, items])
    expect(await keyboard(phone, 'down')).toEqual([PHONE.viewport.height, PHONE.viewport.height])
    await expect(bar, 'the main row again, the keyboard down').toBeVisible()
    await blur(phone)
  }
  // (g) the reload button: hidden on a desktop (no reload button on a device with a keyboard), and
  // the row's size (32 px) at the lower left on a phone, centred on the sparkle's mirror point
  const reloadBox = (target: Page) => target.evaluate(selector => (box => [box.x, window.innerHeight - box.bottom, box.width, box.height])(document.querySelector(selector)!.getBoundingClientRect()), RELOAD)
  await expect(page.locator(RELOAD), 'no reload button on a device with a keyboard').toBeHidden()
  const desktopReload = await page.evaluate(selector => {
    const btn = document.querySelector(selector) as HTMLButtonElement | null
    const box = btn?.getBoundingClientRect()
    btn?.focus()
    return { hidden: btn?.hidden ?? null, size: box ? [box.width, box.height] : null, focused: document.activeElement === btn }
  }, RELOAD)
  expect(desktopReload, 'desktop reload button is hidden, zero-sized and cannot take focus').toEqual({ hidden: true, size: [0, 0], focused: false })
  await expect(phone.locator(RELOAD)).toBeVisible()
  const touchGrow = (LOOK.size - SPARKLE[2]) / 2
  expect(await reloadBox(phone), 'touch reload button matches row size (32 px), centred on desktop corner point').toEqual([SPARKLE[0] - touchGrow, SPARKLE[1] - touchGrow, LOOK.size, LOOK.size])
  expect(await phone.evaluate(selector => getComputedStyle(document.querySelector(selector)!).color, RELOAD), 'full white on a touch device (no hover, matching the row\'s buttons)').toBe('rgb(255, 255, 255)')
  const [row, button] = [(await bar.boundingBox())!, (await phone.locator(RELOAD).boundingBox())!]
  expect(row.x - (button.x + button.width), 'clear of the main row at this width').toBeGreaterThanOrEqual(LOOK.gap)
  // a tap reloads the page, through the app's own reload (window._reload): at once while nothing
  // is unsaved, one tap and no question
  const seen: string[] = [] // the browser's own dialogs: none is expected (one that comes is accepted, and told below)
  phone.on('dialog', dialog => {
    seen.push(dialog.type())
    void dialog.accept()
  })
  let loads = 0
  phone.on('load', () => loads++)
  const started = () => phone.evaluate(() => window._init_time)
  const reload = async () => {
    const box = (await phone.locator(RELOAD).boundingBox())!
    await phone.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
  }
  const reloaded = async (since: number) => {
    await expect.poll(() => phone.evaluate(since => window._init_time > since && window._readonly === false, since).catch(() => false), { message: 'the page loaded again', timeout: 90_000 }).toBe(true)
    await waitForApp(phone)
  }
  const unsaved = () => phone.evaluate(() => ((window as any).__items as { text: string; savedText: string; editing: boolean; saving: boolean }[]).some(item => item.text != item.savedText || item.editing || item.saving))
  await expect.poll(unsaved, { message: 'nothing unsaved' }).toBe(false)
  expect(await phone.evaluate(() => typeof (window as any)._reload), 'the app has a reload of its own').toBe('function')
  let since = await started()
  await reload()
  await reloaded(since)
  expect([loads, seen], 'one reload by the one tap, and nothing asked').toEqual([1, []])
  await expect(bar, 'the rows drawn again at the page\'s welcome').toBeVisible()
  // an open edit: text typed into a saved item's editor, then the keyboard dismissed (the button
  // hides under a keyboard)
  await name(phone, LIST)
  await phone.keyboard.press('Enter')
  await expect(editor).toBeFocused()
  expect(await keyboard(phone, 'up')).toEqual([view, PHONE.viewport.height])
  await expect(phone.locator(RELOAD), 'no reload button under a keyboard').toBeHidden()
  await phone.keyboard.type(' typed and not saved')
  const typed = await editor.inputValue()
  expect(typed, 'the editor holds text its item does not').not.toBe(INDENTED)
  await blur(phone)
  expect(await keyboard(phone, 'down')).toEqual([PHONE.viewport.height, PHONE.viewport.height])
  await expect(phone.locator(RELOAD)).toBeVisible()
  const edit = () => phone.evaluate(([label, id]) => [(window._item(label, true) as any).editing, window._item(label, true)!.text, (document.getElementById('textarea-' + id) as HTMLTextAreaElement | null)?.value] as const, [LIST, id] as const)
  const modal = phone.locator('.modal')
  since = await started()
  // Reload asks first, in the app's dialog; cancelled, nothing is reloaded and the typed text is there
  await reload()
  await expect(modal, 'Reload asks first, in the app\'s dialog').toContainText(QUESTION)
  await expect(modal.locator('.unsaved-items li'), 'and names what would be lost: the item with the typed text').toHaveText([`${LIST} (being edited)`])
  await modal.locator('.button.cancel').click()
  await expect(modal).toBeHidden()
  await phone.waitForTimeout(500) // a reload would have started by now
  expect([await started(), await edit(), loads, seen], 'cancelled: the page and the typed text stay').toEqual([since, [true, INDENTED, typed], 1, []])
  // on an app that predates its own reload (the released one) the item asks before EVERY reload,
  // in the app's dialog and in words of its own: it cannot know there what would be lost. The
  // open edit first
  await phone.evaluate(() => {
    ;(window as any).__app_reload = (window as any)._reload
    delete (window as any)._reload
  })
  await reload()
  await expect(modal, 'on an app without a reload of its own the item asks').toContainText(ASKS)
  await modal.locator('.button.cancel').click()
  await expect(modal).toBeHidden()
  await phone.waitForTimeout(500)
  expect([await started(), await edit(), loads, seen], 'cancelled on an app without a reload of its own: the page and the typed text stay').toEqual([since, [true, INDENTED, typed], 1, []])
  // then the draft its owner has just KEPT: the item's close button, and Cancel in the app's
  // question about the discard. Asking copies nothing (since 2026-11-24; before, the app had copied
  // the draft into the item's text by then, which read as clean through an item's handles): the
  // item's text is the saved one and its editor holds the draft, as in any open edit, nothing is
  // being saved, and a reload loses the draft. The keyboard dismissed, Reload asks all the same
  await phone.locator(`[data-item-id="${id}"] .edit-menu .button.cancel`).click()
  await expect(modal, 'the app asks about the discard').toContainText('Discard unsaved changes to')
  await modal.locator('.button.cancel').click()
  await expect(modal).toBeHidden()
  await blur(phone)
  const record = () => phone.evaluate(id => ((item: any) => [!!item.saving, item.savedText])(((window as any).__items as any[]).find(item => item.id == id)), id)
  expect([await edit(), await record()], 'the draft kept: in its editor alone, the item\'s text and the saved text the old one, nothing being saved').toEqual([[true, INDENTED, typed], [false, INDENTED]])
  await reload()
  await expect(modal, 'the item asks before a reload that would lose the draft its owner kept').toContainText(ASKS)
  await modal.locator('.button.cancel').click()
  await expect(modal).toBeHidden()
  await phone.waitForTimeout(500)
  expect([await started(), await edit(), loads, seen], 'cancelled: the page and the kept draft stay').toEqual([since, [true, INDENTED, typed], 1, []])
  await phone.evaluate(() => void ((window as any)._reload = (window as any).__app_reload))
  // confirmed: the page reloads once, with no question of the browser's on top of the app's, and
  // the edit is gone with the page
  await reload()
  await expect(modal, 'Reload asks again').toContainText(QUESTION)
  await modal.locator('.button.confirm').click()
  await reloaded(since)
  expect([loads, seen], 'one reload, and no second question').toEqual([2, []])
  expect(await phone.evaluate(label => [(window._item(label, true) as any).editing, window._item(label, true)!.text] as const, LIST), 'the item as it was saved').toEqual([false, INDENTED])
  await expect(bar).toBeVisible()
  // a save that is not finished. The item's text is saved as B while its write is held at the
  // network; then the text is put back to A and saved again, which waits behind the first write
  // in the page alone. The item's three texts all say A now and nothing reads as unsaved, yet a
  // reload here would leave B at the server: Reload asks, and cancelled, the page stays until
  // the write for A has gone out
  let release = () => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  await phone.route(WRITES, async route => {
    if (route.request().method() == 'POST') await gate
    await route.continue()
  })
  await name(phone, LIST)
  await phone.keyboard.press('Enter')
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue(INDENTED)
  await phone.evaluate(id => (textarea => textarea.setSelectionRange(textarea.value.length, textarea.value.length))(document.getElementById('textarea-' + id) as HTMLTextAreaElement), id)
  const [A, B] = [INDENTED, INDENTED + 'B']
  const saves = () => phone.evaluate(id => ((item: any) => ({ text: item.text, saved: item.savedText, editor: item.editorText, saving: !!item.saving, out: (item.unackedWrites ?? []).map((write: any) => write.text), waiting: !!item.saveTask }))(((window as any).__items as any[]).find(item => item.id == id)), id)
  await phone.keyboard.type('B')
  await phone.keyboard.press('Control+s')
  await expect.poll(saves, { message: 'B saved: its write is out, and held' }).toEqual({ text: B, saved: A, editor: B, saving: true, out: [B], waiting: true })
  await phone.keyboard.press('Backspace')
  await expect(editor).toHaveValue(A)
  await phone.keyboard.press('Control+s')
  await expect.poll(saves, { message: 'A saved again: all three texts say A, the write for B is still out, the save of A waits behind it' }).toEqual({ text: A, saved: A, editor: A, saving: true, out: [B], waiting: true })
  await blur(phone)
  since = await started()
  await reload()
  await expect(modal, 'Reload asks while a save is not finished').toContainText(QUESTION)
  await expect(modal.locator('.unsaved-items li'), 'and names the item whose save is not finished').toHaveText([`${LIST} (being saved)`])
  await modal.locator('.button.cancel').click()
  await expect(modal).toBeHidden()
  await phone.waitForTimeout(500)
  expect([await started(), loads, seen], 'cancelled: the page stays').toEqual([since, 2, []])
  // the browser's own box in this state: ask BEFORE dirtying any second item, proving the queued
  // A-behind-B save triggers beforeunload on its own even though all three texts say A; then also
  // check the kept-page list with a second dirty item alongside it
  const askUnload = () =>
    phone.evaluate(() => {
      const event = document.createEvent('BeforeUnloadEvent')
      event.initEvent('beforeunload', false, true)
      window.dispatchEvent(event)
      return event.returnValue
    })
  expect(await askUnload(), 'the queued A-behind-B save asks for the box on its own').toBe('Discard unsaved changes?')
  await expect(modal.locator('.unsaved-items'), 'the kept page lists the queued save alone').toBeVisible({ timeout: 10_000 })
  expect(await modal.locator('.unsaved-items li').allTextContents(), 'only the queued save is listed').toEqual([`${LIST} (being saved)`])
  await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
  await expect(modal).toBeHidden()
  await phone.evaluate(root => void ((window.__items as any[]).find(item => item.labelText == root).text += ' (changed)'), ROOT)
  expect(await askUnload(), 'the box is asked for with both items').toBe('Discard unsaved changes?')
  await expect(modal.locator('.unsaved-items'), 'the kept page lists what the box was about').toBeVisible({ timeout: 10_000 })
  expect((await modal.locator('.unsaved-items li').allTextContents()).sort(), 'the unsaved text, and the save that is not finished').toEqual([`${ROOT} (not saved)`, `${LIST} (being saved)`].sort())
  await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
  await expect(modal).toBeHidden()
  await phone.evaluate(root => void ((item: any) => (item.text = item.savedText))((window.__items as any[]).find(item => item.labelText == root)), ROOT)
  // the write let go: B goes out, then A, and the page has nothing left to save
  release()
  await expect.poll(saves, { message: 'both writes acknowledged', timeout: 30_000 }).toEqual({ text: A, saved: A, editor: A, saving: false, out: [], waiting: false })
  await phone.unroute(WRITES)
  const stored = await phone.evaluate(label => window._item(label, true)!.saved_id as string, LIST)
  const sent = async () => (await firestore().collection('history').where('item', '==', stored).get()).docs.map(entry => entry.data()).sort((a, b) => a.time - b.time).slice(-2).map(entry => entry.text)
  await expect.poll(sent, { message: 'the server was sent B, then A', timeout: 30_000 }).toEqual([B, A])
  expect((await firestore().collection('items').doc(stored).get()).data()?.text, 'and it holds A').toBe(A)
  // the editor closed, with nothing to discard: the page is clean again
  await phone.locator(`[data-item-id="${id}"] .edit-menu .button.cancel`).click()
  await expect.poll(unsaved, { message: 'nothing unsaved, nothing edited' }).toBe(false)
  await expect(bar).toBeVisible()
  // and on an app without a reload of its own this clean page is asked about too: every time
  await phone.evaluate(() => {
    ;(window as any).__app_reload = (window as any)._reload
    delete (window as any)._reload
  })
  await reload()
  await expect(modal, 'on an app without a reload of its own a clean page is asked about too').toContainText(ASKS)
  await modal.locator('.button.cancel').click()
  await expect(modal).toBeHidden()
  await phone.waitForTimeout(500)
  expect([await started(), loads, seen], 'cancelled: the clean page stays').toEqual([since, 2, []])
  await phone.evaluate(() => void ((window as any)._reload = (window as any).__app_reload))

  // (h) the task's look at the LIVE item retires nothing (it retires a controller whose code is
  // no longer the item's, by the item's hash as the app gives it then): more than one period of
  // the task after the install, the desktop page has a controller that is not disposed, and its
  // button is drawn. (That it is the very controller drawn at the install is not asserted.)
  const period = await page.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_TICK_MS') as number)
  await expect.poll(() => Date.now() - installed, { message: 'a period of the task since the install', timeout: period + 30_000 }).toBeGreaterThan(period + 2_000)
  expect(await page.evaluate(() => (window as any)._key_buttons?.disposed), 'the page has a live controller after a period of the task').toBe(false)
  await expect(page.locator(NAV_STRIP), 'and its desktop strip is drawn').toBeVisible()
  await expect(page.locator(RELOAD), 'and reload stays hidden on desktop').toBeHidden()
  // the item deleted: its rows and its button go at its task's next look, in this tab and in the other
  await phone.evaluate(() => window._item('#key_buttons', true)!.delete(false))
  await expect(bar).toHaveCount(0, { timeout: 30_000 })
  await expect(above).toHaveCount(0)
  await expect(phone.locator(RELOAD)).toHaveCount(0)
  await expect(page.locator(`${BAR}, ${ABOVE}, ${RELOAD}`)).toHaveCount(0, { timeout: 30_000 })
  await context.close()
})

// navigation-arrow lights (green when valid, dim when not), always-shown desktop strip at the
// lower right (three groups beside the sparkle, no reload button), tooltips, strip clicks and editing
// guard, live updates on box and item changes, frosted-glass backdrop (one rounded right piece on
// wide desktop, full strip below 480 px and on a phone, pointer-events pass-through), and phone parity
test('navigation arrows light green or dim live, stay in place on desktop with frosted backdrop, and match on a phone', async ({ page, browser }) => {
  await loadAdmin(page)
  if (await page.evaluate(() => !!window._item('#key_buttons', true))) {
    // warm emulator: update #key_buttons from the local mind.items checkout so a rerun never tests
    // an older copy of the item
    let out: string | null | undefined
    const result = page
      .evaluate(
        text =>
          Promise.resolve(window._create(text, { command: true, return_alerts: true })).then(out =>
            typeof out == 'string' ? out : null
          ),
        '/_update key_buttons'
      )
      .then(r => (out = r))
    const settledOr = (button: string) => async () =>
      out !== undefined || (await page.locator('.modal').getByText(button, { exact: true }).isVisible())
    await expect.poll(settledOr('OK'), { message: '/_update key_buttons', timeout: 120_000 }).toBe(true)
    if (out === undefined) {
      await page.locator('.modal').getByText('OK', { exact: true }).click()
      await expect.poll(settledOr('Skip'), { message: '/_update key_buttons after OK', timeout: 30_000 }).toBe(true)
      if (out === undefined) await page.locator('.modal').getByText('Skip', { exact: true }).click()
      await result
    }
    expect(out ?? null, '/_update key_buttons on warm emulator succeeded').toBeNull()
  } else {
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
  }
  await waitWritesSettled(page, '#key_buttons')
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (window as any)._key_buttons?.disposed === false &&
            (window as any)._key_buttons?.code === (window._item('#key_buttons', true) as any)?.deephash
        ),
      { message: '#key_buttons controller reconciled to current item code', timeout: 10_000 }
    )
    .toBe(true)
  const navRoot = `${NAV}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  const editRoot = `${navRoot}_edit`
  const tree = [navRoot, `${navRoot}/a`, `${navRoot}/a/0`, `${navRoot}/b`, editRoot]
  await page.evaluate(labels => labels.forEach(label => void window._create(`${label} a nav fixture`)), tree)
  await expect
    .poll(() => page.evaluate(labels => labels.every(l => !!window._item(l, true)?.saved_id), ['#key_buttons', ...tree]), { message: 'nav fixtures and #key_buttons saved', timeout: 30_000 })
    .toBe(true)

  const LOOK: Look = await page.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK'))
  await expect(page.locator(NAV_STRIP), 'desktop nav strip visible').toBeVisible()
  await expect(page.locator(NAV_V), 'no old vertical desktop group on the page').toHaveCount(0)
  await expect(page.locator(NAV_H), 'no old horizontal desktop group on the page').toHaveCount(0)
  await expect(page.locator(RELOAD), 'no reload button on desktop').toBeHidden()

  // read icon state purely from computed styles (svg stroke colour + opacity), never class names
  const arrowLooks = (target: Page, selectors: string[]) =>
    target.evaluate(
      ([sels, validColor, baseColor, dimOpacity]) => {
        const rgb = (c: string) => {
          const s = document.body.appendChild(Object.assign(document.createElement('span'), { style: `color: ${c}` }))
          const out = getComputedStyle(s).color
          s.remove()
          return out
        }
        const [green, white] = [rgb(validColor), rgb(baseColor)]
        const out: Record<string, string> = {}
        for (const sel of sels) {
          for (const btn of Array.from(document.querySelectorAll(`${sel} > button[data-key]`))) {
            const key = (btn as HTMLElement).dataset.key!
            if (!['left', 'up', 'down', 'right'].includes(key)) continue
            const s = getComputedStyle(btn.querySelector('svg')!)
            const op = Number(s.opacity)
            out[key] =
              s.stroke == green && op == 1
                ? 'green'
                : s.stroke == white && Math.abs(op - dimOpacity) < 0.01
                  ? 'dim'
                  : `${s.stroke}@${s.opacity}`
          }
        }
        return out
      },
      [selectors, LOOK.valid, LOOK.color, LOOK.dim] as const
    )

  const nonArrowLooks = (target: Page, rowSel: string) =>
    target.evaluate(
      ([sel, baseColor]) => {
        const probe = document.body.appendChild(Object.assign(document.createElement('span'), { style: `color: ${baseColor}` }))
        const white = getComputedStyle(probe).color
        probe.remove()
        return ['top', 'back', 'create'].map(k => {
          const s = getComputedStyle(document.querySelector(`${sel} > button[data-key="${k}"] > svg`)!)
          return [k, s.stroke == white, Number(s.opacity)]
        })
      },
      [rowSel, LOOK.color] as const
    )

  // positions and gaps of the seven-button desktop strip beside the sparkle (no reload button)
  const desktopLayout = () =>
    page.evaluate(
      ([reloadSel, stripSel, sparkleSize]) => {
        const reload = document.querySelector(reloadSel) as HTMLElement | null
        const btns = Array.from(document.querySelectorAll(`${stripSel} > button`)) as HTMLElement[]
        const boxes = btns.map(b => b.getBoundingClientRect())
        const last = boxes[boxes.length - 1]!
        const gaps: number[] = []
        for (let i = 1; i < boxes.length; i++) gaps.push(Math.round(boxes[i].x - (boxes[i - 1].x + boxes[i - 1].width)))
        return {
          names: btns.map(b => b.dataset.key ?? ''),
          sameRowAndSize: boxes.every(
            box =>
              box.width > 0 &&
              box.height > 0 &&
              Math.round(box.y - boxes[0].y) === 0 &&
              Math.round(box.width) === sparkleSize &&
              Math.round(box.height) === sparkleSize
          ),
          stripRight: Math.round(window.innerWidth - last.right),
          stripBottom: Math.round(window.innerHeight - last.bottom),
          reloadHidden: reload?.hidden === true,
          gaps,
        }
      },
      [RELOAD, NAV_STRIP, SPARKLE[2]] as const
    )

  const expectedStripRight = SPARKLE[0] + SPARKLE[2] + LOOK.group
  const expectedGaps = [LOOK.gap, LOOK.group, LOOK.gap, LOOK.gap, LOOK.gap, LOOK.group]
  const expectDesktopLayout = async (stage: string) => {
    const layout = await desktopLayout()
    expect(layout.names, `desktop strip has seven buttons in order top, back, left, up, down, right, create (${stage})`).toEqual(STRIP_NAMES)
    expect(
      [layout.stripRight, layout.stripBottom, layout.reloadHidden],
      `desktop strip ends a group gap left of the sparkle with reload hidden (${stage})`
    ).toEqual([expectedStripRight, SPARKLE[1], true])
    expect(layout.sameRowAndSize, `desktop strip buttons share one row and circle size with sparkle (${stage})`).toBe(true)
    expect(
      layout.gaps,
      `desktop strip gaps: button gap inside groups, group gap between groups (${stage})`
    ).toEqual(expectedGaps)
  }

  const clickDesktop = async (btn: string) => {
    const box = (await page.locator(`${NAV_STRIP} > button[data-key="${btn}"]`).boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  const expectDesktop = (expected: Record<string, string>, msg: string) =>
    expect.poll(() => arrowLooks(page, [NAV_STRIP]), { message: msg, timeout: 3_000 }).toEqual(expected)

  // tooltips on the desktop strip: every button names its key, and back says "Scroll back down (Ctrl+Alt+Down)"
  const stripTitles = await page.evaluate(sel => {
    const out: Record<string, string> = {}
    for (const btn of Array.from(document.querySelectorAll(`${sel} > button[data-key]`)) as HTMLElement[]) {
      out[btn.dataset.key!] = btn.title
    }
    return out
  }, NAV_STRIP)
  expect(stripTitles.back, 'back button tooltip is Scroll back down (Ctrl+Alt+Down)').toBe('Scroll back down (Ctrl+Alt+Down)')
  expect(
    STRIP_NAMES.map(k => [k, /\(([^)]+)\)$/.exec(stripTitles[k] ?? '')?.[1] ?? '']),
    'each desktop strip button tooltip names its key'
  ).toEqual(STRIP_KEYS)

  // 1a & 1b. Desktop strip layout fixed + computed green/dim across empty, parent, child, grandchild
  await page.evaluate(() => (window as any).MindBox.set(''))
  await expectDesktop({ left: 'dim', up: 'dim', down: 'dim', right: 'dim' }, 'empty box dims all four desktop arrows')
  await expectDesktopLayout('empty box')
  expect(await nonArrowLooks(page, NAV_STRIP), 'non-arrow buttons in desktop strip never dim when box is empty').toEqual([
    ['top', true, 1],
    ['back', true, 1],
    ['create', true, 1],
  ])

  await name(page, navRoot)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'parent lights down green and dims the rest')
  await expectDesktopLayout('parent')

  await name(page, `${navRoot}/a`)
  await expectDesktop({ left: 'green', up: 'green', down: 'green', right: 'green' }, 'child with sibling and grandchild lights all four green')
  await expectDesktopLayout('child')
  expect(await nonArrowLooks(page, NAV_STRIP), 'non-arrow buttons in desktop strip never turn green on child').toEqual([
    ['top', true, 1],
    ['back', true, 1],
    ['create', true, 1],
  ])

  await name(page, `${navRoot}/a/0`)
  await expectDesktop({ left: 'dim', up: 'green', down: 'dim', right: 'dim' }, 'lone grandchild lights up green and dims the rest')
  await expectDesktopLayout('grandchild')

  // 1c. Clicking a green arrow moves as its key does; clicking a dim arrow still sends its key
  // (both a no-op case and a case where the app moves despite the dim light: Up on root clears box)
  await name(page, navRoot)
  await page.keyboard.press('ArrowDown')
  await shown(page, `${navRoot}/a`)
  await name(page, navRoot)
  await clickDesktop('down')
  await shown(page, `${navRoot}/a`)
  await clickDesktop('right')
  await shown(page, `${navRoot}/b`)
  await clickDesktop('left')
  await shown(page, `${navRoot}/a`)
  // the same with the MindBox genuinely FOCUSED (clicked via its backdrop, as a user does: an unfocused
  // editor's textarea is visibility: hidden, so locator.focus() bypasses Editor.svelte's visibility wrapper
  // and leaves document.activeElement on body) and its caret inside the name: there Editor.svelte stops
  // propagation on Left and Right, so a click's key must dispatch on document.body, not on the box
  await page.locator('.header .backdrop').first().click()
  await expect(page.locator('#textarea-mindbox'), 'MindBox textarea holds focus before desktop Right click').toBeFocused()
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).setSelectionRange(1, 1))
  await clickDesktop('right')
  await expect.poll(async () => (await query(page)).trim(), { message: 'clicking green Right with the MindBox focused moves to the next sibling', timeout: 5_000 }).toBe(`${navRoot}/b`)
  await name(page, `${navRoot}/a`)
  await clickDesktop('down')
  await shown(page, `${navRoot}/a/0`)
  // dim no-op: Right on lone grandchild sends ArrowRight to window while box stays on grandchild
  await page.evaluate(() => {
    ;(window as any).__nav_keys = []
    ;(window as any).__nav_onkey = (e: KeyboardEvent) => (window as any).__nav_keys.push(e.code)
    window.addEventListener('keydown', (window as any).__nav_onkey)
  })
  await clickDesktop('right')
  const dimNoop = await page.evaluate(() => {
    window.removeEventListener('keydown', (window as any).__nav_onkey)
    return (window as any).__nav_keys as string[]
  })
  expect(dimNoop, 'clicking dim Right still dispatches ArrowRight').toEqual(['ArrowRight'])
  expect((await query(page)).trim(), 'box stays on grandchild after dim Right').toBe(`${navRoot}/a/0`)
  // green Up back to child, then to root; then dim Up on root clears the box (app moves despite dim)
  await clickDesktop('up')
  await shown(page, `${navRoot}/a`)
  await clickDesktop('up')
  await shown(page, navRoot)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'root has up dim before clicking it')
  await clickDesktop('up')
  await expect.poll(async () => (await query(page)).trim(), { message: 'clicking dim Up on root clears the box', timeout: 3_000 }).toBe('')
  await expectDesktop({ left: 'dim', up: 'dim', down: 'dim', right: 'dim' }, 'clearing box via dim Up dims all four')

  // 1c-dim. While any item is open for editing, the five guarded desktop strip buttons (the four
  // arrows and create) dim to LOOK.dim while top and back stay at full opacity; closing the editor
  // restores the arrows to the named target and create back to full opacity
  const childAId = await page.evaluate(label => window._item(label, true)!.id, `${navRoot}/a`)
  await name(page, `${navRoot}/a`)
  await expectDesktop({ left: 'green', up: 'green', down: 'green', right: 'green' }, 'child lights all four desktop arrows green before editing')
  await expect
    .poll(() => nonArrowLooks(page, NAV_STRIP), { message: 'top, back and create are bright before editing', timeout: 3_000 })
    .toEqual([
      ['top', true, 1],
      ['back', true, 1],
      ['create', true, 1],
    ])
  if (SHOTS) {
    await page.mouse.move(10, 10)
    await shot(page, 'strip_idle', (await page.locator(NAV_STRIP).boundingBox())!)
  }
  await page.keyboard.press('Enter')
  await expect(page.locator(`#textarea-${childAId}`), 'child item editor opens and takes focus for dim check').toBeFocused()
  await expectDesktop({ left: 'dim', up: 'dim', down: 'dim', right: 'dim' }, 'while an item editor is open, all four desktop arrows dim')
  await expect
    .poll(() => nonArrowLooks(page, NAV_STRIP), { message: 'while an item editor is open, desktop create dims while top and back stay bright', timeout: 3_000 })
    .toEqual([
      ['top', true, 1],
      ['back', true, 1],
      ['create', true, expect.closeTo(LOOK.dim, 2)],
    ])
  if (SHOTS) await shot(page, 'strip_editing', (await page.locator(NAV_STRIP).boundingBox())!)
  await page.keyboard.press('Escape')
  await expect
    .poll(() => page.evaluate(id => (window._item(id, true) as any).editing, childAId), { message: 'child item editor closes on Escape', timeout: 3_000 })
    .toBe(false)
  await expectDesktop({ left: 'green', up: 'green', down: 'green', right: 'green' }, 'closing the item editor restores desktop arrows to the named target')
  await expect
    .poll(() => nonArrowLooks(page, NAV_STRIP), { message: 'closing the item editor restores desktop create to full opacity while top and back stay bright', timeout: 3_000 })
    .toEqual([
      ['top', true, 1],
      ['back', true, 1],
      ['create', true, 1],
    ])

  // 1c-edit. While ANY item is open for editing (including while a save of it is in flight, where
  // the route's ArrowUp cancellation asks no question and would discard newer typing), a real click
  // on a desktop arrow sends nothing and keeps the editor open with focus and the newer text; once
  // the editor closes, a click on Up works again as before. Naming the lone root `editRoot` ensures
  // Up is dim, no parent context exists, and no `.toggle.hide` intercepts ArrowUp ahead of the
  // window handler's `editingItems` cancellation path
  const editId = await page.evaluate(label => window._item(label, true)!.id, editRoot)
  const editOrig = await page.evaluate(label => window._item(label, true)!.text, editRoot)
  const editTextB = `${editOrig} B`
  const editTextC = `${editTextB} C`
  const editTextarea = page.locator(`#textarea-${editId}`)
  const editSaves = () =>
    page.evaluate(
      id =>
        ((it: any) => ({
          editing: !!it.editing,
          text: it.text,
          saved: it.savedText,
          saving: !!it.saving,
          out: (it.unackedWrites ?? []).map((w: any) => w.text),
        }))(((window as any).__items as any[]).find(it => it.id == id)),
      editId
    )
  let releaseEdit = () => {}
  const editGate = new Promise<void>(resolve => (releaseEdit = resolve))
  await page.route(WRITES, async route => {
    if (route.request().method() == 'POST') await editGate
    await route.continue()
  })
  try {
    await name(page, editRoot)
    await expectDesktop({ left: 'dim', up: 'dim', down: 'dim', right: 'dim' }, 'lone root dims all four arrows before opening its editor')
    await page.keyboard.press('Enter')
    await expect(editTextarea, 'item editor opens and takes focus before dim Up click').toBeFocused()
    await page.evaluate(id => {
      const ta = document.getElementById('textarea-' + id) as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }, editId)
    await page.keyboard.type(' B')
    await page.keyboard.press('Control+s')
    await expect
      .poll(editSaves, { message: 'save of B is in flight and held at the network', timeout: 10_000 })
      .toEqual({ editing: true, text: editTextB, saved: editOrig, saving: true, out: [editTextB] })
    // collapse any session hide toggle so ArrowUp goes straight to the window handler's editingItems
    // cancellation path (index.svelte:12091) rather than being absorbed by a hide toggle
    for (let i = 0; i < 5 && (await page.locator('.toggle.hide').count()) > 0; i++) await page.locator('.toggle.hide').first().click()
    expect(await page.locator('.toggle.hide').count(), 'no hide toggle present before clicking dim Up while editing').toBe(0)
    await page.locator(`#super-container-${editId} .editor .backdrop`).first().click()
    await expect(editTextarea, 'item editor regains focus via its backdrop after collapsing hide toggle').toBeFocused()
    await page.evaluate(id => {
      const ta = document.getElementById('textarea-' + id) as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }, editId)
    await page.keyboard.type(' C')
    await expect(editTextarea, 'editor holds newer text C while save of B is still in flight').toHaveValue(editTextC)
    await page.evaluate(() => {
      ;(window as any).__edit_keys = []
      ;(window as any).__edit_onkey = (e: KeyboardEvent) => (window as any).__edit_keys.push(e.code)
      window.addEventListener('keydown', (window as any).__edit_onkey)
    })
    const EDIT_GUARDED = ['left', 'up', 'down', 'right', 'create']
    let editKeys: string[] = []
    try {
      for (const btn of EDIT_GUARDED) await clickDesktop(btn)
    } finally {
      editKeys = await page.evaluate(() => {
        window.removeEventListener('keydown', (window as any).__edit_onkey)
        const out = (window as any).__edit_keys as string[]
        delete (window as any).__edit_keys
        delete (window as any).__edit_onkey
        return out
      })
    }
    expect(
      editKeys,
      'clicking none of the five guarded desktop strip buttons (arrows and create) dispatches any key while an item is open for editing'
    ).toEqual([])
    // clicking top and back while a save is in flight also leaves the editor open with focus and newer text C
    await clickDesktop('top')
    await clickDesktop('back')
    expect(
      await page.evaluate(id => (window._item(id, true) as any).editing, editId),
      'clicking all seven strip buttons while an item editor is open with a save in flight keeps the editor open'
    ).toBe(true)
    await expect(editTextarea, 'clicking all seven strip buttons while an item editor is open keeps the newer typed text').toHaveValue(editTextC)
    await expect(editTextarea, 'clicking all seven strip buttons while an item editor is open keeps focus in the editor').toBeFocused()
    await expect(page.locator('.modal'), 'clicking all seven strip buttons while an item editor is open shows no dialog').toBeHidden()
  } finally {
    releaseEdit()
    await page.unroute(WRITES)
  }
  await expect
    .poll(() => editSaves().then(s => [s.saving, s.out.length]), { message: 'held write of B settles after release', timeout: 30_000 })
    .toEqual([false, 0])
  await expect(editTextarea, 'editor still holds focus before saving and closing').toBeFocused()
  await page.keyboard.press('Shift+Enter')
  await expect
    .poll(() => editSaves().then(s => [s.editing, s.saving, s.text]), { message: 'editor saves newer text C and closes cleanly', timeout: 30_000 })
    .toEqual([false, false, editTextC])
  await name(page, navRoot)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'root has up dim after editor closes')
  await clickDesktop('up')
  await expect.poll(async () => (await query(page)).trim(), { message: 'with no item open for editing, clicking dim Up on root still clears the box', timeout: 3_000 }).toBe('')

  // 1c-strip. Clicking top, back and create on the desktop strip each act as their key does:
  // top and back scroll to the top and back down with the history entry (unfocused, with an item's
  // editor focused, and with the MindBox focused — leaving focus, caret and text as the keys do),
  // and create opens a new child item under the named item with its editor focused
  await expect
    .poll(
      () => page.evaluate(() => document.body.scrollHeight - (document.querySelector('.header') as HTMLElement).offsetTop - window.innerHeight),
      { message: 'full list is tall enough to test desktop top and back clicks', timeout: 5_000 }
    )
    .toBeGreaterThan(400)
  await scrolls(page, clickDesktop)

  const scrollsFocused = async (
    press: Press,
    taId: string,
    expectedText: string,
    caret: number,
    label: string,
    itemId?: string
  ) => {
    const readField = () =>
      page.evaluate(
        ([id, eid]) => {
          const ta = document.getElementById(id) as HTMLTextAreaElement | null
          const active = document.activeElement?.id ?? ''
          const editing = eid ? !!(window._item(eid, true) as any)?.editing : null
          return {
            active,
            caret: ta ? ([ta.selectionStart, ta.selectionEnd] as const) : null,
            text: ta?.value ?? null,
            editing,
          }
        },
        [taId, itemId ?? ''] as const
      )
    await page.evaluate(
      ([id, pos]) => {
        const ta = document.getElementById(id) as HTMLTextAreaElement
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(pos, pos)
      },
      [taId, caret] as const
    )
    const expectedField = { active: taId, caret: [caret, caret] as const, text: expectedText, editing: itemId ? true : null }
    expect(await readField(), `${label}: focused with caret and text before scrolling`).toEqual(expectedField)
    const top = await headerTop(page)
    await expect
      .poll(
        async () => {
          await page.evaluate(y => document.body.scrollTo(0, y), top + 600)
          await page.waitForTimeout(150)
          return scrollTop(page)
        },
        { message: `${label}: body scrolled below header` }
      )
      .toBeGreaterThan(top + 300)
    await page.waitForTimeout(300) // let scroll listener settle on current entry
    const position = await scrollTop(page)
    const [, index] = await entries(page)
    await press('top')
    await expect
      .poll(async () => Math.abs((await scrollTop(page)) - top) <= 2, { message: `${label}: top scrolls to header`, timeout: 10_000 })
      .toBe(true)
    expect(await entries(page), `${label}: top pushes one history entry`).toEqual([index + 2, index + 1])
    expect(await readField(), `${label}: top keeps focus, caret, text and open editor`).toEqual(expectedField)
    await press('back')
    await expect
      .poll(async () => Math.abs((await scrollTop(page)) - position) <= 2, { message: `${label}: back returns to saved scroll position`, timeout: 10_000 })
      .toBe(true)
    await page.waitForTimeout(300) // whatever the restore scheduled
    expect([Math.abs((await scrollTop(page)) - position) <= 2, await entries(page)], `${label}: back stays at position, one entry back`).toEqual([
      true,
      [index + 2, index],
    ])
    expect(await readField(), `${label}: back keeps focus, caret, text and open editor`).toEqual(expectedField)
  }

  // item editor focused on the tall full list (unsaved draft, caret in the middle): real keys and
  // real mouse clicks on top/back both scroll with history and leave focus, caret, draft and editor untouched
  await page.evaluate(id => {
    const c = document.querySelector(`#super-container-${id} .container`) as HTMLElement
    c.dispatchEvent(new Event('mousedown'))
    c.dispatchEvent(new Event('click'))
  }, editId)
  await expect(editTextarea, 'item editor opens on the full list').toBeFocused()
  await page.evaluate(id => {
    const ta = document.getElementById('textarea-' + id) as HTMLTextAreaElement
    ta.setSelectionRange(ta.value.length, ta.value.length)
  }, editId)
  await page.keyboard.type(' draft')
  const editDraft = `${editTextC} draft`
  await expect(editTextarea, 'item editor holds unsaved draft').toHaveValue(editDraft)
  await expect
    .poll(() => nonArrowLooks(page, NAV_STRIP), { message: 'with empty box and an item editor open, desktop create dims while top and back stay bright', timeout: 3_000 })
    .toEqual([
      ['top', true, 1],
      ['back', true, 1],
      ['create', true, expect.closeTo(LOOK.dim, 2)],
    ])
  await scrollsFocused(key(page), `textarea-${editId}`, editDraft, 5, 'item editor (real keys)', editId)
  await scrollsFocused(clickDesktop, `textarea-${editId}`, editDraft, 5, 'item editor (mouse click)', editId)
  await page.locator(`[data-item-id="${editId}"] .edit-menu .button.cancel`).click()
  await expect(page.locator('.modal'), 'cancelling unsaved draft asks to discard').toBeVisible()
  await page.locator('.modal .button.confirm').click()
  await expect(page.locator('.modal'), 'discard modal closes').toBeHidden()
  await expect
    .poll(() => page.evaluate(id => (window._item(id, true) as any).editing, editId), { message: 'draft editor closes cleanly' })
    .toBe(false)
  await expect
    .poll(() => nonArrowLooks(page, NAV_STRIP), { message: 'discarding the draft via modal on empty box restores desktop create to full opacity', timeout: 3_000 })
    .toEqual([
      ['top', true, 1],
      ['back', true, 1],
      ['create', true, 1],
    ])

  // MindBox focused on a tall matching list (caret inside query text): real keys and real mouse
  // clicks on top/back both scroll with history and leave focus, caret and query untouched
  await page.evaluate(() => (window as any).MindBox.set('the'))
  await expect
    .poll(
      async () => [
        await query(page),
        await page.evaluate(() => document.body.scrollHeight - (document.querySelector('.header') as HTMLElement).offsetTop - window.innerHeight),
      ],
      { message: 'MindBox query "the" applied with tall scrollable list', timeout: 5_000 }
    )
    .toEqual(['the', expect.any(Number)])
  await expect
    .poll(
      () => page.evaluate(() => document.body.scrollHeight - (document.querySelector('.header') as HTMLElement).offsetTop - window.innerHeight),
      { message: 'MindBox query "the" list is tall enough to scroll', timeout: 5_000 }
    )
    .toBeGreaterThan(400)
  await page.locator('.header .backdrop').first().click()
  await expect(page.locator('#textarea-mindbox'), 'MindBox takes focus via its backdrop').toBeFocused()
  await scrollsFocused(key(page), 'textarea-mindbox', 'the', 1, 'MindBox (real keys)')
  await scrollsFocused(clickDesktop, 'textarea-mindbox', 'the', 1, 'MindBox (mouse click)')
  await blur(page)

  await name(page, editRoot)
  await clickDesktop('create')
  const createdChild = `${editRoot}/0`
  await expect
    .poll(() => query(page), { message: 'clicking desktop create opens a new child under the named item', timeout: 5_000 })
    .toBe(`${createdChild} `)
  const createdId = await page.evaluate(label => window._item(label, true)!.id, createdChild)
  await expect(page.locator(`#textarea-${createdId}`), 'clicking desktop create opens and focuses the new child editor').toBeFocused()
  await page.keyboard.press('Shift+Enter')
  await expect
    .poll(() => page.evaluate(label => (window._item(label, true) as any)?.editing, createdChild), { message: 'new child created by desktop create saves and closes cleanly', timeout: 30_000 })
    .toBe(false)

  // 1d. Live item create/delete in this page updates down on the named leaf with no other action
  await name(page, `${navRoot}/a/0`)
  await expectDesktop({ left: 'dim', up: 'green', down: 'dim', right: 'dim' }, 'leaf starts with down dim')
  const leafChild = `${navRoot}/a/0/0`
  await page.evaluate(label => void window._create(`${label} live child`), leafChild)
  await expectDesktop({ left: 'dim', up: 'green', down: 'green', right: 'dim' }, 'creating a child under the named leaf turns down green live')
  await page.evaluate(label => window._item(label, true)!.delete(false), leafChild)
  await expectDesktop({ left: 'dim', up: 'green', down: 'dim', right: 'dim' }, 'deleting that child turns down dim again live')

  // 1d-missing. The owner's own reference to a child that does not exist is a MISSING tag, whether
  // written relative (#/later) or in full: Down is green (the key goes to its name, where
  // Shift+Enter makes the child) before the child exists, with it, and after its deletion. Until
  // 2026-11-28 a relative one was dangling by its form alone and dimmed Down; the dangling form is
  // now only an agent's reply's (the #key_buttons item's table has that case, and the app's row
  // of it is in bridge.spec.ts)
  const relRoot = `${navRoot}_d`
  const absRoot = `${navRoot}_abs`
  await page.evaluate(
    ([d, a]) => {
      void window._create(`${d} #/later`)
      void window._create(`${a} ${a}/later`)
    },
    [relRoot, absRoot] as const
  )
  await expect
    .poll(() => page.evaluate(labels => labels.every(l => !!window._item(l, true)?.saved_id), [relRoot, absRoot]), { message: 'relative and absolute fixtures saved', timeout: 30_000 })
    .toBe(true)
  await name(page, relRoot)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'a parent whose only child tag is the relative #/later, naming no item, lights down: a missing tag')
  const relChild = `${relRoot}/later`
  await page.evaluate(label => void window._create(`${label} child appears`), relChild)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'creating the referenced child #/later keeps down green')
  await expect
    .poll(() => page.evaluate(l => !!window._item(l, true)?.saved_id, relChild), { message: 'referenced child saved before deletion', timeout: 30_000 })
    .toBe(true)
  await page.evaluate(label => window._item(label, true)!.delete(false), relChild)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'deleting the child while the parent keeps #/later keeps down green: a missing tag again')
  await name(page, absRoot)
  await expectDesktop({ left: 'dim', up: 'dim', down: 'green', right: 'dim' }, 'parent carrying absolute tag to missing child keeps down green')

  // 1e. Live item create/delete FROM OUTSIDE this page (a second page of the same account, also
  // reused below as the phone context) turns down green then dim again on page with no action there
  await name(page, `${navRoot}/a/0`)
  const context = await browser.newContext(PHONE)
  const phone = await context.newPage()
  await loadAdmin(phone)
  await expect(phone.locator(BAR), 'phone main row visible').toBeVisible()
  const remoteChild = `${navRoot}/a/0/remote`
  await phone.evaluate(label => void window._create(`${label} remote child`), remoteChild)
  await expect
    .poll(() => phone.evaluate(l => !!window._item(l, true)?.saved_id, remoteChild), { message: 'remote child saved from second page', timeout: 15_000 })
    .toBe(true)
  await expectDesktop({ left: 'dim', up: 'green', down: 'green', right: 'dim' }, 'creating a child from a second page turns down green live')
  await phone.evaluate(label => window._item(label, true)!.delete(false), remoteChild)
  await expectDesktop({ left: 'dim', up: 'green', down: 'dim', right: 'dim' }, 'deleting that child from a second page turns down dim again live')

  // 1f. Raised frosted-glass background on desktop: one piece at the lower right reaching the
  // window's right edge (4 px blur, 9% white free-edge border, 12 px full-black shadow with
  // stdDeviation 6, one 12 px top-left corner, unused .key-buttons-bg-right always hidden),
  // press rejection on bare glass between groups, old lower-left open to clicks, stand-in sparkle
  // admitted by rect and target on that same piece, pointer-events pass-through, and full strip < 480 px
  const readBackdrop = (target: Page) =>
    target.evaluate(sel => {
      const bg = document.querySelector(sel) as HTMLElement
      const pane = bg.querySelector('.key-buttons-bg-pane') as HTMLElement
      const frame = bg.querySelector('.key-buttons-bg-frame') as HTMLElement
      const right = bg.querySelector('.key-buttons-bg-right') as HTMLElement
      const blur = (s: CSSStyleDeclaration) => (s.backdropFilter && s.backdropFilter != 'none' ? s.backdropFilter : (s as any).webkitBackdropFilter)
      const clip = (s: CSSStyleDeclaration) => (s.clipPath && s.clipPath != 'none' ? s.clipPath : (s as any).webkitClipPath)
      const readSvg = (cls: string) => {
        const svg = frame.querySelector(`.key-buttons-bg-svg.${cls}`) as SVGSVGElement
        const s = getComputedStyle(svg)
        const paths = Array.from(svg.querySelectorAll(':scope > path'))
        return {
          display: s.display,
          width: s.width,
          height: s.height,
          pointerEvents: s.pointerEvents,
          stdDev: svg.querySelector('feGaussianBlur')?.getAttribute('stdDeviation') ?? null,
          shadowFill: paths[0]?.getAttribute('fill') ?? null,
          borderStroke: paths[1]?.getAttribute('stroke') ?? null,
          borderWidth: paths[1]?.getAttribute('stroke-width') ?? null,
          borderArcs: (paths[1]?.getAttribute('d')?.match(/A 11\.5 11\.5/g) ?? []).length,
        }
      }
      const ps = getComputedStyle(pane)
      const pr = pane.getBoundingClientRect()
      const fs = getComputedStyle(frame)
      const rs = getComputedStyle(right)
      return {
        hidden: bg.hidden,
        display: getComputedStyle(bg).display,
        pane: {
          width: ps.width,
          height: ps.height,
          rightEdge: Math.round(window.innerWidth - pr.right),
          bottomEdge: Math.round(window.innerHeight - pr.bottom),
          blur: blur(ps),
          clip: clip(ps),
          clipArcs: (clip(ps).match(/A 12 12|a 12 12|12,\s*12/gi) ?? []).length,
          borderTopWidth: ps.borderTopWidth,
          borderTopColor: ps.borderTopColor,
          radiusTR: ps.borderTopRightRadius,
          radiusTL: ps.borderTopLeftRadius,
          boxShadow: ps.boxShadow,
          pointerEvents: ps.pointerEvents,
        },
        frame: {
          display: fs.display,
          pointerEvents: fs.pointerEvents,
          split: readSvg('split'),
          strip: readSvg('strip'),
        },
        right: {
          display: rs.display,
        },
      }
    }, BACKDROP)

  const hRow = LOOK.reload.size + 2 * LOOK.reload.bottom
  const stripH = `${hRow}px`
  const pieceW = 2 * LOOK.reload.left + 8 * LOOK.reload.size + 4 * LOOK.gap + 3 * LOOK.group
  const expectedBlur = 'blur(4px)'
  const expectedBorder = 'rgba(255, 255, 255, 0.09)'
  const expectedShadowCss = 'rgb(0, 0, 0) 0px 0px 12px 0px'

  const wideBg = await readBackdrop(page)
  expect(
    {
      hidden: wideBg.hidden,
      pane: [
        wideBg.pane.width,
        wideBg.pane.height,
        wideBg.pane.rightEdge,
        wideBg.pane.bottomEdge,
        wideBg.pane.blur,
        wideBg.pane.clipArcs,
        wideBg.pane.pointerEvents,
      ],
      frameDisplay: wideBg.frame.display,
      splitSvg: [
        wideBg.frame.split.display,
        wideBg.frame.split.pointerEvents,
        wideBg.frame.split.stdDev,
        wideBg.frame.split.shadowFill,
        wideBg.frame.split.borderStroke,
        wideBg.frame.split.borderWidth,
        wideBg.frame.split.borderArcs,
      ],
      stripSvgDisplay: wideBg.frame.strip.display,
      rightDisplay: wideBg.right.display,
    },
    'wide desktop shows one right frosted piece reaching the window right edge with 4 px blur, one 12 px top-left corner, 9% edge and 12 px black shadow (stdDeviation 6), and keeps .key-buttons-bg-right hidden'
  ).toEqual({
    hidden: false,
    pane: [`${pieceW}px`, stripH, 0, 0, expectedBlur, 1, 'none'],
    frameDisplay: 'block',
    splitSvg: ['block', 'none', '6', 'rgba(0, 0, 0, 1)', expectedBorder, '1', 1],
    stripSvgDisplay: 'none',
    rightDisplay: 'none',
  })

  // glass click rejection on desktop: clicking on bare glass between two groups (back and left)
  // reaches nothing of the page and leaves MindBox text and focus unchanged (unfocused and focused);
  // the old lower-left place and points outside the right piece reach the page; wheeling over the
  // glass still scrolls document.body
  const [backBtnBox, leftBtnBox] = [
    (await page.locator(`${NAV_STRIP} > button[data-key="back"]`).boundingBox())!,
    (await page.locator(`${NAV_STRIP} > button[data-key="left"]`).boundingBox())!,
  ]
  const [gapX, gapY] = [(backBtnBox.x + backBtnBox.width + leftBtnBox.x) / 2, backBtnBox.y + backBtnBox.height / 2]
  const watchTarget = (target: Page, x: number, y: number) =>
    target.evaluate(
      ([px, py]) => {
        const el = document.elementFromPoint(px, py) as HTMLElement | null
        const seen = { mousedown: 0, click: 0 }
        const onDown = () => {
          seen.mousedown++
        }
        const onClick = () => {
          seen.click++
        }
        el?.addEventListener('mousedown', onDown)
        el?.addEventListener('click', onClick)
        ;(window as any).__glass_watch = () => {
          el?.removeEventListener('mousedown', onDown)
          el?.removeEventListener('click', onClick)
          return { underPage: !!el && !el.closest('[data-key-buttons], .vault-sparkle'), ...seen }
        }
      },
      [x, y] as const
    )
  const readWatch = (target: Page) => target.evaluate(() => (window as any).__glass_watch() as { underPage: boolean; mousedown: number; click: number })

  // unfocused MindBox: click on bare glass between two groups (back and left) delivers no mousedown/click to page
  await blur(page)
  const textBeforeUnfocused = (await query(page)).trim()
  await watchTarget(page, gapX, gapY)
  await page.mouse.click(gapX, gapY)
  expect(await readWatch(page), 'click on bare frosted glass between two strip groups (box unfocused) delivers no mousedown or click to page').toEqual({ underPage: true, mousedown: 0, click: 0 })
  expect(
    [(await query(page)).trim(), await page.evaluate(() => document.activeElement?.id ?? '')],
    'unfocused MindBox text and focus stay unchanged after glass click'
  ).toEqual([textBeforeUnfocused, ''])

  // focused MindBox: click on bare glass between two groups keeps MindBox focused and delivers no mousedown/click to page
  await page.locator('.header .backdrop').first().click()
  await expect(page.locator('#textarea-mindbox'), 'MindBox focused before desktop glass click').toBeFocused()
  await watchTarget(page, gapX, gapY)
  await page.mouse.click(gapX, gapY)
  expect(await readWatch(page), 'click on bare frosted glass between two strip groups (box focused) delivers no mousedown or click to page').toEqual({ underPage: true, mousedown: 0, click: 0 })
  await expect(page.locator('#textarea-mindbox'), 'MindBox keeps focus after glass click').toBeFocused()
  expect((await query(page)).trim(), 'MindBox text unchanged after glass click').toBe(textBeforeUnfocused)
  await blur(page)

  // the three presses outside the glass go to a cover of the test's own, laid over the page and
  // under the buttons and their glass: the seeded items at those points are live (timers, a frame,
  // links). In one full gate the press at the old lower-left place opened one of them for editing
  // and the page scrolled by 434 px between the watch of the point left of the piece and its press
  // (the kept trace, as the code reviewer read it), so the element watched got nothing
  await page.evaluate(() => {
    const cover = document.createElement('div')
    cover.id = 'e2e-page-cover'
    cover.style.cssText = `position:fixed;inset:0;z-index:${Number(getComputedStyle(document.querySelector('.key-buttons-bg')!).zIndex) - 1}`
    document.body.append(cover)
  })
  const coverAt = (x: number, y: number) => page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.id ?? '', [x, y] as const)

  // old lower-left place takes a click as any page point does (no glass there now)
  const origSize = page.viewportSize()!
  const [oldLeftX, oldLeftY] = [LOOK.reload.left + LOOK.reload.size / 2, origSize.height - LOOK.reload.bottom - LOOK.reload.size / 2]
  expect(await coverAt(oldLeftX, oldLeftY), 'the cover is the page at the old lower-left place').toBe('e2e-page-cover')
  await watchTarget(page, oldLeftX, oldLeftY)
  await page.mouse.click(oldLeftX, oldLeftY)
  expect(await readWatch(page), 'click at old lower-left place reaches the page underneath (no glass there now)').toEqual({ underPage: true, mousedown: 1, click: 1 })

  // clicks just outside the right piece (above the row and left of the piece) reach the page
  const outsideY = origSize.height - hRow - 4
  expect(await coverAt(gapX, outsideY), 'the cover is the page above the row').toBe('e2e-page-cover')
  await watchTarget(page, gapX, outsideY)
  await page.mouse.click(gapX, outsideY)
  expect(await readWatch(page), 'click just outside the glass above the row reaches the page underneath').toEqual({ underPage: true, mousedown: 1, click: 1 })
  const outsideLeftX = origSize.width - pieceW - 6
  expect(await coverAt(outsideLeftX, gapY), 'the cover is the page left of the piece').toBe('e2e-page-cover')
  await watchTarget(page, outsideLeftX, gapY)
  await page.mouse.click(outsideLeftX, gapY)
  expect(await readWatch(page), 'click just left of the right glass piece reaches the page underneath').toEqual({ underPage: true, mousedown: 1, click: 1 })
  await page.evaluate(() => document.getElementById('e2e-page-cover')!.remove())

  // press-start rejection across the 44 px desktop row's top edge at gapX: a link laid across that
  // edge gets neither mousedown nor click when a press starts on glass 43 px above bottom and
  // releases on the link 45 px above bottom; a press starting above the glass delivers its
  // mousedown; and an ordinary click afterwards is delivered once
  const edgeLinkLeft = Math.round(gapX - 16)
  await page.evaluate(leftPx => {
    const link = document.createElement('a')
    link.id = 'e2e-glass-edge-link'
    link.href = '#e2e-glass-edge'
    link.textContent = 'edge'
    link.style.cssText = `position:fixed;left:${leftPx}px;bottom:30px;width:32px;height:30px;z-index:50;display:block`
    const counts = { mousedown: 0, click: 0 }
    link.addEventListener('mousedown', () => counts.mousedown++)
    link.addEventListener('click', e => {
      e.preventDefault()
      counts.click++
    })
    document.body.appendChild(link)
    ;(window as any).__edge_counts = () => ({ ...counts })
    ;(window as any).__edge_reset = () => {
      counts.mousedown = 0
      counts.click = 0
    }
  }, edgeLinkLeft)
  try {
    const insideEdgeY = origSize.height - (hRow - 1) // 43 px above bottom (on glass)
    const outsideEdgeY = origSize.height - (hRow + 1) // 45 px above bottom (above glass)
    await blur(page)
    await page.mouse.move(gapX, insideEdgeY)
    await page.mouse.down()
    await page.mouse.move(gapX, outsideEdgeY)
    await page.mouse.up()
    expect(
      await page.evaluate(() => (window as any).__edge_counts()),
      'press on desktop glass 43 px above bottom released on link 45 px above bottom delivers no mousedown or click'
    ).toEqual({ mousedown: 0, click: 0 })

    // immediately after the rejected glass press, before any further mouse press, Shift+ArrowDown
    // toggles show-more twice in a row via the route's code-dispatched Event('click') on .toggle.show
    const hide0 = await page.evaluate(() => window.__hideIndex)
    expect(
      await page.evaluate(() => !!document.querySelector('.toggle.show')),
      'show-more toggle present immediately after rejected glass press'
    ).toBe(true)
    await page.keyboard.press('Shift+ArrowDown')
    await expect
      .poll(() => page.evaluate(() => window.__hideIndex), {
        message: 'first Shift+ArrowDown after rejected glass press advances show-more toggle',
        timeout: 3_000,
      })
      .toBeGreaterThan(hide0)
    await page.evaluate(() => (window as any)._update_dom())
    const hide1 = await page.evaluate(() => window.__hideIndex)
    expect(
      await page.evaluate(() => !!document.querySelector('.toggle.show')),
      'second show-more toggle present after first Shift+ArrowDown'
    ).toBe(true)
    await page.keyboard.press('Shift+ArrowDown')
    await expect
      .poll(() => page.evaluate(() => window.__hideIndex), {
        message: 'second Shift+ArrowDown after rejected glass press advances show-more toggle again',
        timeout: 3_000,
      })
      .toBeGreaterThan(hide1)

    await page.evaluate(() => (window as any).__edge_reset())
    await page.mouse.move(gapX, outsideEdgeY)
    await page.mouse.down()
    await page.mouse.move(gapX, insideEdgeY)
    await page.mouse.up()
    expect(
      await page.evaluate(() => (window as any).__edge_counts()),
      'press starting on link above glass at 45 px above bottom delivers mousedown and click'
    ).toEqual({ mousedown: 1, click: 1 })

    await page.evaluate(() => (window as any).__edge_reset())
    await page.mouse.click(gapX, outsideEdgeY)
    expect(
      await page.evaluate(() => (window as any).__edge_counts()),
      'ordinary click on link above glass after edge-crossing presses is delivered once'
    ).toEqual({ mousedown: 1, click: 1 })
  } finally {
    await page.evaluate(() => {
      document.getElementById('e2e-glass-edge-link')?.remove()
      delete (window as any).__edge_counts
      delete (window as any).__edge_reset
    })
  }

  // wheel with pointer over the right glass piece scrolls document.body (clear filter so the full
  // seeded list gives ample scroll range below headerTop, where the app never auto-scrolls away)
  await page.evaluate(() => (window as any).MindBox.set(''))
  await expect
    .poll(() => page.evaluate(() => document.body.scrollHeight - (document.querySelector('.header') as HTMLElement).offsetTop - window.innerHeight), { timeout: 5_000 })
    .toBeGreaterThan(400)
  const desktopTop = await headerTop(page)
  await page.evaluate(y => {
    document.body.scrollTop = y
  }, desktopTop)
  await page.mouse.move(gapX, gapY)
  await page.mouse.wheel(0, 200)
  await expect.poll(() => scrollTop(page), { message: 'wheel with pointer over desktop frosted glass scrolls the page', timeout: 3_000 }).toBeGreaterThan(desktopTop + 50)
  await page.evaluate(y => {
    document.body.scrollTop = y
  }, desktopTop)

  // #vault sparkle overlays on that same right glass piece (vault.md: .vault-sparkle fixed right
  // 14/bottom 10, 24x24, z-index 90; .vault-sparkle-backdrop fixed inset 0, z-index 89;
  // .vault-sparkle-menu fixed right 14/bottom 42, z-index 90, direct children of body): .key-buttons-bg-right
  // stays hidden; the stand-in sparkle stands on the one right piece and is admitted by its
  // rectangle AND its target, while bare glass beside it and a corner of its square box outside its
  // circle reject clicks; backdrop and menu are admitted by target
  const clickOverlay = async (sel: string, x: number, y: number) => {
    await page.evaluate(
      ([s, px, py]) => {
        const el = document.querySelector(s) as HTMLElement
        const seen = { hit: !!el && el.contains(document.elementFromPoint(px, py)), mousedown: 0, click: 0 }
        const onDown = (e: MouseEvent) => {
          e.stopPropagation()
          seen.mousedown++
        }
        const onClick = (e: MouseEvent) => {
          e.stopPropagation()
          seen.click++
        }
        el.addEventListener('mousedown', onDown)
        el.addEventListener('click', onClick)
        ;(window as any).__overlay_watch = () => {
          el.removeEventListener('mousedown', onDown)
          el.removeEventListener('click', onClick)
          return seen
        }
      },
      [sel, x, y] as const
    )
    await page.mouse.click(x, y)
    return page.evaluate(() => (window as any).__overlay_watch() as { hit: boolean; mousedown: number; click: number })
  }

  await page.evaluate(([sRight, sBottom, sW, sH]) => {
    const sparkle = document.createElement('button')
    sparkle.type = 'button'
    sparkle.className = 'vault-sparkle'
    sparkle.style.cssText = `position:fixed;right:${sRight}px;bottom:${sBottom}px;z-index:90;display:flex;align-items:center;justify-content:center;width:${sW}px;height:${sH}px;margin:0;padding:0;border:0;border-radius:50%`
    sparkle.innerHTML = '<svg viewBox="0 0 16 16" style="display:block;width:16px;height:16px"><rect width="16" height="16"/></svg>'
    document.body.appendChild(sparkle)
  }, SPARKLE)
  try {
    expect((await readBackdrop(page)).right.display, '.key-buttons-bg-right stays hidden even when .vault-sparkle is visible').toBe('none')
    // A WINDOW BESIDE THE ONE WITH THE FOCUS SHOWS NO BAR (the owner, 2026-11-28: "the rest of the
    // bar is also not useful unless window is focused"): there the strip, the reload button, the
    // frosted piece and the sparkle that stands in it have NO BOX (another item measures the strip
    // to keep a row clear of it), the sparkle has no pulse, and a press where the bar's glass was
    // is the PAGE's: one mousedown, one click (a first cut only made the bar invisible, and its
    // glass went on taking presses that showed nothing: the code review of 2026-11-28). With the
    // focus back all of it shows again, and the glass takes its presses again. WHEN THE BAR GOES:
    // only where another window of the app says that it got the focus (the switch between two
    // windows side by side), at once. A window that loses the focus to anything else keeps its
    // bar (the owner's choice, 2026-11-28, of the bar that went at the blur and "flickers into
    // view (looks like it goes show->hide->show->hide->show) when switching back to workspace with
    // app windows": a recording in their two windows showed that the page of a window on a
    // workspace that is away runs on, and that what it draws there is first seen at the return;
    // "it is totally fine to keep the toolbar on"). So a loss of the focus moves nothing, a
    // second and more on either, and the glass goes on taking its presses. The one other case:
    // the app says the window is not in use while the system's focus is with it (a phone's or a
    // tablet's windows side by side). (The stand-in is as
    // the vault item's
    // sparkle for this: displayed by a rule of a stylesheet, not by its own style attribute, and
    // pulsing as while an agent answers; the presses go to a cover of the test's own, under the
    // bar, as the presses outside the glass above do)
    const awayLook = () =>
      page.evaluate(
        ([strip, reload, backdrop]) => ({
          away: document.documentElement.classList.contains('key-buttons-away'),
          focused: (window as any)._focused,
          boxes: [strip, reload, `${backdrop} > .key-buttons-bg-pane`, 'body > .vault-sparkle'].map(selector => (box => box.width > 0 && box.height > 0)(document.querySelector(selector)!.getBoundingClientRect())),
          pulse: getComputedStyle(document.querySelector('body > .vault-sparkle > svg')!).animationName,
        }),
        [NAV_STRIP, RELOAD, BACKDROP] as const
      )
    const leave = (gone: boolean) =>
      page.evaluate(gone => {
        if (gone) Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true })
        else delete (document as unknown as { hasFocus?: unknown }).hasFocus
        window.dispatchEvent(new Event(gone ? 'blur' : 'focus'))
      }, gone)
    const gapPress = async () => {
      await watchTarget(page, gapX, gapY)
      await page.mouse.click(gapX, gapY)
      return readWatch(page)
    }
    // another window of the app says that it got the focus
    const sibling = () =>
      page.evaluate(() => {
        const channel = new BroadcastChannel('mindpage_key_buttons_focus')
        channel.postMessage({ focus: true })
        channel.close()
      })
    // what this window says on that channel when it gets the focus (null: nothing within a second)
    const saidAtFocus = () =>
      page.evaluate(
        () =>
          new Promise<unknown>(done => {
            const channel = new BroadcastChannel('mindpage_key_buttons_focus')
            const end = (heard: unknown) => (channel.close(), done(heard))
            channel.onmessage = e => end(e.data)
            setTimeout(() => end(null), 1000)
            delete (document as unknown as { hasFocus?: unknown }).hasFocus
            window.dispatchEvent(new Event('focus'))
          })
      )
    await page.evaluate(() => {
      const style = Object.assign(document.createElement('style'), { id: 'e2e-away-pulse', textContent: '.vault-sparkle { display: flex } @keyframes vault-sparkle-pulse { 50% { opacity: 0.3 } } .vault-sparkle.answering > svg { animation: vault-sparkle-pulse 1s steps(6) infinite }' })
      document.head.appendChild(style)
      const sparkle = document.querySelector('body > .vault-sparkle') as HTMLElement
      sparkle.style.display = ''
      sparkle.classList.add('answering')
      const cover = document.createElement('div')
      cover.id = 'e2e-away-cover'
      cover.style.cssText = `position:fixed;inset:0;z-index:${Number(getComputedStyle(document.querySelector('.key-buttons-bg')!).zIndex) - 1}`
      document.body.append(cover)
    })
    const SHOWN = { away: false, focused: true, boxes: [true, false, true, true], pulse: 'vault-sparkle-pulse' }
    expect(await awayLook(), 'with the focus the bar and the sparkle have their boxes, and the sparkle pulses').toEqual(SHOWN)
    expect(await gapPress(), 'with the focus a press in the glass between two groups is the glass\'s').toEqual({ underPage: true, mousedown: 0, click: 0 })
    const AWAY = { away: true, focused: false, boxes: [false, false, false, false], pulse: 'none' }
    await leave(true)
    await page.waitForTimeout(1300)
    expect(await awayLook(), 'the focus lost to anything else, 1.3 s on: the bar is still there').toEqual({ ...SHOWN, focused: false })
    expect(await gapPress(), 'and its glass takes a press as it shows').toEqual({ underPage: true, mousedown: 0, click: 0 })
    // a phone or a tablet: windows side by side all keep the system's focus, and the app alone says
    // which is in use. Here: the app was told of the loss above, and now the system's focus reads
    // as kept (no word of another window has come so far)
    await page.evaluate(() => delete (document as unknown as { hasFocus?: unknown }).hasFocus)
    await expect.poll(awayLook, { message: 'the app says the window is not in use while the system\'s focus is with it: no piece of the bar has a box, nor the sparkle, which has no pulse' }).toEqual(AWAY)
    await leave(false)
    await expect.poll(awayLook, { message: 'and it shows again once the app says otherwise' }).toEqual(SHOWN)
    await leave(true)
    await sibling()
    await expect.poll(awayLook, { message: 'another window of the app got the focus: the bar goes' }).toEqual(AWAY)
    expect(await gapPress(), 'there a press where the glass was is the page\'s: one mousedown, one click').toEqual({ underPage: true, mousedown: 1, click: 1 })
    expect(await saidAtFocus(), 'a window that gets the focus says so to the app\'s other windows').toEqual({ focus: true })
    await expect.poll(awayLook, { message: 'with the focus back all of it shows again' }).toEqual(SHOWN)
    expect(await gapPress(), 'and the glass takes its presses again').toEqual({ underPage: true, mousedown: 0, click: 0 })
    await sibling()
    await leave(true)
    await expect.poll(awayLook, { message: 'the other window\'s word and this window\'s loss, one right after the other: the bar goes' }).toEqual(AWAY)
    await leave(false)
    await expect.poll(awayLook, { message: 'and with the focus back it shows again' }).toEqual(SHOWN)
    await page.evaluate(() => {
      document.getElementById('e2e-away-pulse')!.remove()
      document.getElementById('e2e-away-cover')!.remove()
      const sparkle = document.querySelector('body > .vault-sparkle') as HTMLElement
      sparkle.style.display = 'flex'
      sparkle.classList.remove('answering')
    })
    const [sparkleBox, paneBox, createBoxNow] = [
      (await page.locator('body > .vault-sparkle').boundingBox())!,
      (await page.locator(`${BACKDROP} > .key-buttons-bg-pane`).boundingBox())!,
      (await page.locator(`${NAV_STRIP} > button[data-key="create"]`).boundingBox())!,
    ]
    expect(
      sparkleBox.x >= paneBox.x &&
        sparkleBox.x + sparkleBox.width <= paneBox.x + paneBox.width &&
        sparkleBox.y >= paneBox.y &&
        sparkleBox.y + sparkleBox.height <= paneBox.y + paneBox.height,
      'stand-in .vault-sparkle stands on the one right frosted piece'
    ).toBe(true)
    const [sparkleX, sparkleY] = [sparkleBox.x + sparkleBox.width / 2, sparkleBox.y + sparkleBox.height / 2]
    expect(
      await clickOverlay('body > .vault-sparkle', sparkleX, sparkleY),
      'click at centre of stand-in .vault-sparkle over right frosted piece reaches it'
    ).toEqual({ hit: true, mousedown: 1, click: 1 })

    // corner of .vault-sparkle's square bounding box outside its border-radius: 50% circle hits the page underneath:
    // coordinates are inside sparkle's rect, target is not sparkle -> rejected as glass
    const [sparkleCornerX, sparkleCornerY] = [sparkleBox.x + 1, sparkleBox.y + 1]
    await watchTarget(page, sparkleCornerX, sparkleCornerY)
    await page.mouse.click(sparkleCornerX, sparkleCornerY)
    expect(
      await readWatch(page),
      'click inside stand-in .vault-sparkle bounding rect whose target is the page is rejected as glass'
    ).toEqual({ underPage: true, mousedown: 0, click: 0 })

    const [rightGlassX, rightGlassY] = [(createBoxNow.x + createBoxNow.width + sparkleBox.x) / 2, sparkleY]
    await watchTarget(page, rightGlassX, rightGlassY)
    await page.mouse.click(rightGlassX, rightGlassY)
    expect(
      await readWatch(page),
      'click on bare glass of right frosted piece between create and .vault-sparkle delivers no mousedown or click to page'
    ).toEqual({ underPage: true, mousedown: 0, click: 0 })

    await page.evaluate(() => {
      const backdrop = document.createElement('div')
      backdrop.className = 'vault-sparkle-backdrop'
      backdrop.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:89'
      const menu = document.createElement('div')
      menu.className = 'vault-sparkle-menu'
      menu.setAttribute('role', 'menu')
      menu.style.cssText =
        'position:fixed;right:14px;bottom:42px;z-index:90;box-sizing:border-box;padding:4px;border:1px solid #444;border-radius:6px;background:#1b1b1b'
      const item = document.createElement('button')
      item.type = 'button'
      item.setAttribute('role', 'menuitem')
      item.textContent = 'Stop Watching'
      item.style.cssText = 'display:block;width:100%;margin:0;padding:6px 12px;border:0;font:14px/1.2 sans-serif;text-align:left;white-space:nowrap'
      menu.append(item)
      document.body.append(backdrop, menu)
    })
    expect(
      await clickOverlay('body > .vault-sparkle-backdrop', gapX, gapY),
      'click on stand-in .vault-sparkle-backdrop over frosted glass reaches it'
    ).toEqual({ hit: true, mousedown: 1, click: 1 })
    const menuBox = (await page.locator('body > .vault-sparkle-menu').boundingBox())!
    const [menuX, menuY] = [menuBox.x + menuBox.width - 20, menuBox.y + menuBox.height - 1]
    expect(
      {
        inGlass: origSize.height - menuY <= hRow && origSize.width - menuX <= pieceW,
        ...(await clickOverlay('body > .vault-sparkle-menu', menuX, menuY)),
      },
      'click on stand-in .vault-sparkle-menu overlapping the top of the right frosted piece reaches it'
    ).toEqual({ inGlass: true, hit: true, mousedown: 1, click: 1 })
  } finally {
    await page.evaluate(() => {
      document.querySelectorAll('body > .vault-sparkle, body > .vault-sparkle-backdrop, body > .vault-sparkle-menu').forEach(el => el.remove())
    })
  }

  // narrow desktop (< 480 px): becomes one full-width unrounded strip (0 arcs, strip SVG shown, split SVG and bg-right hidden)
  await page.setViewportSize({ width: LOOK.backdrop.merge - 40, height: origSize.height })
  await expect
    .poll(async () => {
      const bg = await readBackdrop(page)
      return [
        bg.pane.width,
        bg.pane.height,
        bg.pane.clipArcs,
        bg.frame.strip.display,
        bg.frame.split.display,
        bg.frame.strip.stdDev,
        bg.frame.strip.borderStroke,
        bg.frame.strip.borderArcs,
        bg.right.display,
      ]
    }, { message: 'below 480 px desktop backdrop becomes one full-width strip', timeout: 3_000 })
    .toEqual([`${LOOK.backdrop.merge - 40}px`, stripH, 0, 'block', 'none', '6', expectedBorder, 0, 'none'])

  // a very narrow window on a device with a keyboard: the gaps between the groups shrink, so that
  // no control of the strip is cut off (review 3 of the thread nav_arrows: at 320 px the first
  // button began 6 px left of the window, at 300 px it was out of reach)
  for (const narrowWidth of [280, 260]) {
    await page.setViewportSize({ width: narrowWidth, height: origSize.height })
    await expect
      .poll(
        () =>
          page.evaluate(
            ([strip, reload]) => {
              const buttons = [...document.querySelectorAll(`${strip} > button`)] as HTMLElement[]
              const top = document.querySelector(`${strip} > button[data-key="top"]`) as HTMLElement
              const box = top.getBoundingClientRect()
              return {
                width: window.innerWidth,
                count: buttons.length,
                reloadHidden: (document.querySelector(reload) as HTMLElement | null)?.hidden === true,
                inside: buttons.every(b => b.getBoundingClientRect().left >= 0 && b.getBoundingClientRect().right <= window.innerWidth),
                topHit: top.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
              }
            },
            [NAV_STRIP, RELOAD] as const
          ),
        { message: `at ${narrowWidth} px every control of the strip is inside the window and the top button takes a press at its centre`, timeout: 3_000 }
      )
      .toEqual({ width: narrowWidth, count: 7, reloadHidden: true, inside: true, topHit: true })
  }
  await page.setViewportSize(origSize)

  // 2. Phone context: row arrows green/dim by the same rule, non-arrows never dim, full-width unrounded
  // strip shows with the main row and hides when the simulated on-screen keyboard replaces it
  await name(phone, `${navRoot}/b`)
  await expect
    .poll(() => arrowLooks(phone, [BAR]), { message: `phone arrows match rule: left, up, right green and down dim on ${navRoot}/b`, timeout: 3_000 })
    .toEqual({ left: 'green', up: 'green', down: 'dim', right: 'green' })
  const nonArrowStates = await phone.evaluate(
    ([barSel, baseColor]) => {
      const probe = document.body.appendChild(Object.assign(document.createElement('span'), { style: `color: ${baseColor}` }))
      const white = getComputedStyle(probe).color
      probe.remove()
      return ['top', 'back', 'create'].map(k => {
        const s = getComputedStyle(document.querySelector(`${barSel} > button[data-key="${k}"] > svg`)!)
        return [k, s.stroke == white, Number(s.opacity)]
      })
    },
    [BAR, LOOK.color] as const
  )
  expect(nonArrowStates, 'non-arrow buttons on phone never dim or turn green').toEqual([
    ['top', true, 1],
    ['back', true, 1],
    ['create', true, 1],
  ])
  const phoneBg = await readBackdrop(phone)
  expect(
    [
      phoneBg.hidden,
      phoneBg.pane.width,
      phoneBg.pane.height,
      phoneBg.pane.radiusTR,
      phoneBg.pane.radiusTL,
      phoneBg.pane.blur,
      phoneBg.pane.borderTopWidth,
      phoneBg.pane.borderTopColor,
      phoneBg.pane.boxShadow,
      phoneBg.pane.pointerEvents,
      phoneBg.frame.display,
      phoneBg.right.display,
    ],
    'phone shows full-width unrounded two-floor frosted strip (reset tab on second floor) with 4 px blur, SVG frame and no right piece'
  ).toEqual([false, `${PHONE.viewport.width}px`, `${2 * (LOOK.size + 2 * LOOK.bottom)}px`, '0px', '0px', expectedBlur, '0px', expectedBorder, 'none', 'none', 'block', 'none'])

  // phone strip rejects a real tap at the midpoint of the 6 px gap between Left and Up even when
  // Chromium touch-adjusts the target onto a neighbouring button: zero keys dispatched and query
  // unchanged; a real tap at Left's centre then dispatches ArrowLeft and moves to the sibling
  const [phoneLeftBox, phoneUpBox] = [
    (await phone.locator(`${BAR} > button[data-key="left"]`).boundingBox())!,
    (await phone.locator(`${BAR} > button[data-key="up"]`).boundingBox())!,
  ]
  const [phoneGapX, phoneGapY] = [(phoneLeftBox.x + phoneLeftBox.width + phoneUpBox.x) / 2, phoneLeftBox.y + phoneLeftBox.height / 2]
  await phone.evaluate(() => {
    ;(window as any).__phone_keys = []
    ;(window as any).__phone_onkey = (e: KeyboardEvent) => (window as any).__phone_keys.push(e.code)
    window.addEventListener('keydown', (window as any).__phone_onkey)
  })
  try {
    await phone.touchscreen.tap(phoneGapX, phoneGapY)
    expect(
      await phone.evaluate(() => (window as any).__phone_keys as string[]),
      'tap at midpoint of 6 px gap between Left and Up on phone dispatches no key'
    ).toEqual([])
    expect((await query(phone)).trim(), 'tap at midpoint of 6 px gap between Left and Up on phone leaves query unchanged').toBe(`${navRoot}/b`)

    await phone.touchscreen.tap(phoneLeftBox.x + phoneLeftBox.width / 2, phoneLeftBox.y + phoneLeftBox.height / 2)
    await expect
      .poll(() => phone.evaluate(() => (window as any).__phone_keys as string[]), { message: 'tap at centre of phone Left button dispatches ArrowLeft', timeout: 3_000 })
      .toEqual(['ArrowLeft'])
    await expect
      .poll(async () => (await query(phone)).trim(), { message: 'tap at centre of phone Left button moves to previous sibling', timeout: 3_000 })
      .toBe(`${navRoot}/a`)
  } finally {
    await phone.evaluate(() => {
      window.removeEventListener('keydown', (window as any).__phone_onkey)
      delete (window as any).__phone_keys
      delete (window as any).__phone_onkey
    })
  }

  // phone strip beside a stand-in .vault-sparkle (24 px box at right: 14px; bottom: 10px, z-index 90):
  // a real touchscreen tap 1 px left of the sparkle's box on its centre line delivers no click to
  // the stand-in and nothing of the page gets one; a tap at its centre delivers exactly one click
  await phone.evaluate(([sRight, sBottom, sW, sH]) => {
    const sparkle = document.createElement('button')
    sparkle.type = 'button'
    sparkle.className = 'vault-sparkle'
    sparkle.style.cssText = `position:fixed;right:${sRight}px;bottom:${sBottom}px;z-index:90;display:flex;align-items:center;justify-content:center;width:${sW}px;height:${sH}px;margin:0;padding:0;border:0;border-radius:50%;cursor:pointer;touch-action:manipulation`
    sparkle.innerHTML = '<svg viewBox="0 0 16 16" style="display:block;width:16px;height:16px"><rect width="16" height="16"/></svg>'
    document.body.appendChild(sparkle)
  }, SPARKLE)
  try {
    const sparkleBox = (await phone.locator('body > .vault-sparkle').boundingBox())!
    const [sparkleGapX, sparkleCenterY] = [sparkleBox.x - 1, sparkleBox.y + sparkleBox.height / 2]
    const sparkleCenterX = sparkleBox.x + sparkleBox.width / 2
    await phone.evaluate(() => {
      const sparkle = document.querySelector('body > .vault-sparkle') as HTMLElement
      const counts = { sparkle: 0, page: 0 }
      const keys: string[] = []
      const targets: { type: string; tag: string; cls: string; onSparkle: boolean; x: number | null; y: number | null }[] = []
      const onSparkleClick = (e: MouseEvent) => {
        e.stopPropagation()
        counts.sparkle++
      }
      const onPageClick = () => {
        counts.page++
      }
      const onKey = (e: KeyboardEvent) => {
        keys.push(e.code)
      }
      const onCapture = (e: Event) => {
        const el = e.target instanceof Element ? e.target : null
        const t = (e as TouchEvent).touches?.[0] ?? (e as TouchEvent).changedTouches?.[0] ?? (e as MouseEvent)
        targets.push({
          type: e.type,
          tag: el?.tagName?.toLowerCase() ?? String(e.target),
          cls: typeof el?.className == 'string' ? el.className : el?.getAttribute?.('class') ?? '',
          onSparkle: !!el?.closest?.('.vault-sparkle'),
          x: typeof t?.clientX == 'number' ? Math.round(t.clientX * 10) / 10 : null,
          y: typeof t?.clientY == 'number' ? Math.round(t.clientY * 10) / 10 : null,
        })
      }
      sparkle.addEventListener('click', onSparkleClick)
      document.addEventListener('click', onPageClick)
      window.addEventListener('keydown', onKey)
      for (const ev of ['pointerdown', 'touchstart', 'mousedown', 'click']) window.addEventListener(ev, onCapture, true)
      ;(window as any).__sparkle_gap = {
        counts: () => ({ ...counts, keys: keys.slice() }),
        targets: () => targets.slice(),
        reset: () => {
          counts.sparkle = 0
          counts.page = 0
          keys.length = 0
          targets.length = 0
        },
        cleanup: () => {
          sparkle.removeEventListener('click', onSparkleClick)
          document.removeEventListener('click', onPageClick)
          window.removeEventListener('keydown', onKey)
          for (const ev of ['pointerdown', 'touchstart', 'mousedown', 'click']) window.removeEventListener(ev, onCapture, true)
        },
      }
    })
    try {
      await phone.touchscreen.tap(sparkleGapX, sparkleCenterY)
      const gapTargets = await phone.evaluate(() => (window as any).__sparkle_gap.targets())
      const gapCounts = await phone.evaluate(() => (window as any).__sparkle_gap.counts())
      console.log(`phone sparkle-gap tap (${sparkleGapX}, ${sparkleCenterY}) targets: ${JSON.stringify(gapTargets)}`)
      expect(
        gapCounts,
        'phone tap 1 px left of stand-in .vault-sparkle delivers no click to stand-in or page'
      ).toEqual({ sparkle: 0, page: 0, keys: [] })

      await phone.evaluate(() => (window as any).__sparkle_gap.reset())
      await phone.touchscreen.tap(sparkleCenterX, sparkleCenterY)
      expect(
        await phone.evaluate(() => (window as any).__sparkle_gap.counts()),
        'phone tap at centre of stand-in .vault-sparkle delivers exactly one click to stand-in'
      ).toEqual({ sparkle: 1, page: 0, keys: [] })
    } finally {
      await phone.evaluate(() => {
        ;(window as any).__sparkle_gap?.cleanup?.()
        delete (window as any).__sparkle_gap
      })
    }
  } finally {
    await phone.evaluate(() => {
      document.querySelector('body > .vault-sparkle')?.remove()
    })
  }

  // open glass between reload and main row still rejects taps to the page, while a finger drag
  // starting at that same point still scrolls document.body natively
  const [phoneReloadBox, phoneTopBox] = [
    (await phone.locator(RELOAD).boundingBox())!,
    (await phone.locator(`${BAR} > button[data-key="top"]`).boundingBox())!,
  ]
  const [phoneStripX, phoneStripY] = [(phoneReloadBox.x + phoneReloadBox.width + phoneTopBox.x) / 2, phoneTopBox.y + phoneTopBox.height / 2]
  await watchTarget(phone, phoneStripX, phoneStripY)
  await phone.touchscreen.tap(phoneStripX, phoneStripY)
  expect(await readWatch(phone), 'tap on phone frosted strip between buttons delivers no mousedown or click to page').toEqual({ underPage: true, mousedown: 0, click: 0 })

  await phone.evaluate(() => (window as any).MindBox.set(''))
  await expect
    .poll(() => phone.evaluate(() => document.body.scrollHeight - (document.querySelector('.header') as HTMLElement).offsetTop - window.innerHeight), { timeout: 5_000 })
    .toBeGreaterThan(400)
  const phoneTop = await headerTop(phone)
  await phone.evaluate(y => {
    document.body.scrollTop = y
  }, phoneTop)
  const cdp = await context.newCDPSession(phone)
  try {
    await cdp.send('Input.synthesizeScrollGesture', { x: phoneStripX, y: phoneStripY, yDistance: -300, gestureSourceType: 'touch' })
  } finally {
    await cdp.detach()
  }
  await expect.poll(() => scrollTop(phone), { message: 'finger drag starting on phone frosted strip scrolls the page', timeout: 3_000 }).toBeGreaterThan(phoneTop + 50)
  await phone.evaluate(y => {
    document.body.scrollTop = y
  }, phoneTop)

  // on-screen keyboard up hides the phone strip along with the main row; down brings both back
  // (.key-buttons-bg is a zero-height container whose child .key-buttons-bg-pane paints the strip)
  await phone.locator('.header .backdrop').first().click()
  await expect(phone.locator('#textarea-mindbox')).toBeFocused()
  await keyboard(phone, 'up')
  await expect(phone.locator(BAR), 'phone main row hides when keyboard is up').toBeHidden()
  await expect(phone.locator(ABOVE), 'keyboard row replaces main row').toBeVisible()
  await expect
    .poll(async () => {
      const bg = await readBackdrop(phone)
      return [bg.hidden, bg.display]
    }, { message: 'phone frosted strip hides when keyboard is up', timeout: 3_000 })
    .toEqual([true, 'none'])
  await keyboard(phone, 'down')
  await blur(phone)
  await expect(phone.locator(BAR), 'phone main row returns when keyboard closes').toBeVisible()
  await expect
    .poll(async () => {
      const bg = await readBackdrop(phone)
      return [bg.hidden, bg.display, bg.pane.height]
    }, { message: 'phone frosted strip returns with main row', timeout: 3_000 })
    .toEqual([false, 'block', `${2 * (LOOK.size + 2 * LOOK.bottom)}px`])
  await context.close()
})

// guest action buttons handed to #key_buttons (2026-11-24): wide desktop inline at the strip's
// left end a group gap away, narrow desktop second row above the left edge, phone touch second
// row (32 px buttons lined up with the 32 px reload button, hidden while a keyboard is up),
// busy highlight while an async press runs, glass rejection on the guest extension and floor,
// and console diagnostics for slow work, dropped taps, and page stalls (long animation frames
// and Event Timing fallback)
test('guest action buttons stand inline when wide, move to a second row when narrow or on a phone, stay lit while busy, hide under a keyboard, and log slow or dropped taps', async ({ page, browser }) => {
  await loadAdmin(page)
  if (!(await page.evaluate(() => !!window._item('#key_buttons', true)))) {
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    await waitWritesSettled(page, '#key_buttons')
  }
  await expect
    .poll(() => page.evaluate(() => (window as any)._key_buttons?.disposed === false), { message: '#key_buttons live', timeout: 10_000 })
    .toBe(true)
  const GUESTS = '[data-key-buttons="guests"]'
  const LOOK: Look = await page.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK'))
  const origSize = page.viewportSize()!
  const warns: string[] = []
  const errors: string[] = []
  page.on('console', msg => {
    if (msg.type() == 'warning') warns.push(msg.text())
    else if (msg.type() == 'error' && /key buttons:/i.test(msg.text())) errors.push(msg.text())
  })
  page.on('pageerror', err => void errors.push(err.message))

  const handOver = async (target: Page) => {
    await target.evaluate(() => {
      ;(window as any).__guest_calls = []
      ;(window as any).__guest_resolve = null
      ;(window as any)._key_buttons_guests = {
        buttons: [
          {
            name: 'busy',
            title: 'Busy action',
            icon: 'M3 8h10',
            color: '#6f6',
            press: () => {
              ;(window as any).__guest_calls.push('busy')
              return new Promise<void>(r => ((window as any).__guest_resolve = r))
            },
          },
          {
            name: 'slow',
            title: 'Slow action',
            icon: 'M3 8h10',
            color: '#fa4',
            press: () => {
              ;(window as any).__guest_calls.push('slow')
              return new Promise<void>(r => setTimeout(r, 1050))
            },
          },
          {
            name: 'plain',
            title: 'Plain action',
            icon: 'M3 8h10',
            color: '#fff',
            press: () => void (window as any).__guest_calls.push('plain'),
          },
          {
            name: 'fill',
            title: 'Filled action',
            icon: 'M8 1l7 7-7 7-7-7z',
            fill: true,
            color: '#ff6',
            press: () => void (window as any).__guest_calls.push('fill'),
          },
          {
            name: 'five',
            title: 'Fifth action',
            icon: 'M3 8h10',
            color: '#6af',
            press: () => void (window as any).__guest_calls.push('five'),
          },
          {
            name: 'six',
            title: 'Sixth action',
            icon: 'M3 8h10',
            color: '#f66',
            press: () => void (window as any).__guest_calls.push('six'),
          },
        ],
        taken: () => void (window as any).__guest_calls.push('taken'),
      }
      ;(window as any)._key_buttons.guest()
    })
  }

  try {
    // 1. Wide desktop (1280 px): inline at the strip's left end a group gap (18 px) away, split glass widened
    await page.setViewportSize({ width: 1280, height: origSize.height })
    await handOver(page)
    await expect(page.locator(GUESTS), 'guest group visible on wide desktop').toBeVisible()
    const wide = await page.evaluate(
      ([guestsSel, stripSel, bgSel]) => {
        const g = document.querySelector(guestsSel) as HTMLElement
        const strip = document.querySelector(stripSel) as HTMLElement
        const bg = document.querySelector(bgSel) as HTMLElement
        const pane = bg.querySelector('.key-buttons-bg-pane') as HTMLElement
        const floor = bg.querySelector('.key-buttons-bg-floor') as HTMLElement
        const btns = [...g.children] as HTMLElement[]
        const last = btns[btns.length - 1].getBoundingClientRect()
        const firstNav = strip.children[0].getBoundingClientRect()
        return {
          cls: g.className,
          bgCls: bg.className,
          floorDisplay: getComputedStyle(floor).display,
          paneW: Math.round(pane.getBoundingClientRect().width),
          gapToStrip: Math.round(firstNav.left - last.right),
          sizes: btns.map(b => [Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]),
          sameRow: btns.every(b => Math.round(b.getBoundingClientRect().top - firstNav.top) === 0),
          calls: (window as any).__guest_calls,
        }
      },
      [GUESTS, NAV_STRIP, BACKDROP] as const
    )
    const expectedW = await page.evaluate(() => (window._item('#key_buttons', true) as any).eval('key_buttons_backdrop_geom(KEY_BUTTONS_LOOK, 6).w_piece') as number)
    expect(wide, 'wide desktop places guests inline, group gap from strip, widening split glass with no floor').toEqual({
      cls: 'key-buttons-guests',
      bgCls: 'key-buttons-bg desktop split',
      floorDisplay: 'none',
      paneW: expectedW,
      gapToStrip: LOOK.group,
      sizes: Array(6).fill([24, 24]),
      sameRow: true,
      calls: ['taken'],
    })

    // busy highlight: button lights to LOOK.pressed (#555 = rgb(85, 85, 85)) while pending (even
    // after the pointer leaves it), and returns to idle #222 (rgb(34, 34, 34)) once settled
    const busyBtn = page.locator(`${GUESTS} > button[data-guest="busy"]`)
    await busyBtn.click()
    await page.mouse.move(0, 0)
    await expect
      .poll(() => busyBtn.evaluate(el => [el.classList.contains('busy'), getComputedStyle(el).backgroundColor]), { message: 'busy button stays lit while promise is pending', timeout: 3_000 })
      .toEqual([true, 'rgb(85, 85, 85)'])
    await page.evaluate(() => (window as any).__guest_resolve?.())
    await expect
      .poll(() => busyBtn.evaluate(el => [el.classList.contains('busy'), getComputedStyle(el).backgroundColor]), { message: 'busy highlight clears when promise settles', timeout: 3_000 })
      .toEqual([false, 'rgb(34, 34, 34)'])

    // slow work (>= 1000 ms) logs diagnostic warning to console
    warns.length = 0
    await page.locator(`${GUESTS} > button[data-guest="slow"]`).click()
    await expect
      .poll(() => warns.find(w => w.includes('the tap on "slow"')) ?? null, { message: 'slow guest work logs timing line', timeout: 5_000 })
      .toMatch(/key buttons: the tap on "slow" reached the page \d+ ms after the finger left; its work took \d+ ms/)

    // bare glass in the 18 px group gap between guests and strip rejects clicks to the page
    const [lastGuestBox, firstNavBox] = [
      (await page.locator(`${GUESTS} > button`).last().boundingBox())!,
      (await page.locator(`${NAV_STRIP} > button`).first().boundingBox())!,
    ]
    const [gapX, gapY] = [(lastGuestBox.x + lastGuestBox.width + firstNavBox.x) / 2, firstNavBox.y + firstNavBox.height / 2]
    await page.evaluate(() => {
      ;(window as any).__gap_clicks = 0
      ;(window as any).__gap_fn = () => (window as any).__gap_clicks++
      document.addEventListener('click', (window as any).__gap_fn)
    })
    await page.mouse.click(gapX, gapY)
    expect(await page.evaluate(() => (window as any).__gap_clicks), 'bare glass in group gap between guests and strip blocks page clicks').toBe(0)
    await page.evaluate(() => {
      document.removeEventListener('click', (window as any).__gap_fn)
      delete (window as any).__gap_clicks
      delete (window as any).__gap_fn
    })

    // 2a. Mid-narrow desktop (485 px, >= merge 480 and < w_piece 490): guests move to the second floor
    //     and the bottom strip's glass and border reach the window's right edge (drawn to w_piece 490)
    const readFloorStrip = () =>
      page.evaluate(
        ([guestsSel, bgSel]) => {
          const g = document.querySelector(guestsSel) as HTMLElement
          const bg = document.querySelector(bgSel) as HTMLElement
          const pane = bg.querySelector('.key-buttons-bg-pane') as HTMLElement
          const floor = bg.querySelector('.key-buttons-bg-floor') as HTMLElement
          const floorSvg = bg.querySelector('.key-buttons-bg-svg.floor') as SVGSVGElement | null
          const border = floorSvg?.querySelector('path[fill="none"]') as SVGPathElement | null
          const gr = g.getBoundingClientRect()
          const fr = floor.getBoundingClientRect()
          const first = g.children[0].getBoundingClientRect()
          const hit = document.elementFromPoint(first.left + first.width / 2, first.top + first.height / 2)
          const clipPath = getComputedStyle(pane).clipPath
          const borderD = border?.getAttribute('d') ?? ''
          const maxH = (s: string) => {
            const hits = [...s.matchAll(/\bH\s*([0-9.]+)/g)].map(m => Number(m[1]))
            return hits.length ? Math.max(...hits) : NaN
          }
          const clipW = maxH(clipPath)
          const borderW = maxH(borderD)
          return {
            innerWidth: window.innerWidth,
            bgCls: bg.className,
            left: Math.round(gr.left),
            bottom: Math.round(window.innerHeight - gr.bottom),
            floorDisplay: getComputedStyle(floor).display,
            floorRect: [Math.round(fr.left), Math.round(window.innerHeight - fr.bottom), Math.round(fr.width), Math.round(fr.height)],
            paneW: Math.round(pane.getBoundingClientRect().width),
            clipW,
            borderW,
            hitFirst: g.children[0].contains(hit),
          }
        },
        [GUESTS, BACKDROP] as const
      )
    const rowH = LOOK.reload.size + 2 * LOOK.reload.bottom
    const expectedFloorW = 2 * LOOK.reload.left + 6 * LOOK.reload.size + 5 * LOOK.gap

    await page.setViewportSize({ width: 485, height: origSize.height })
    await expect
      .poll(() => page.evaluate(sel => document.querySelector(sel)?.className ?? '', GUESTS), { message: '485 px desktop moves guests to floor', timeout: 3_000 })
      .toBe('key-buttons-guests floor')
    const mid = await readFloorStrip()
    expect(
      { bgCls: mid.bgCls, left: mid.left, bottom: mid.bottom, floorDisplay: mid.floorDisplay, floorRect: mid.floorRect, paneW: mid.paneW, hitFirst: mid.hitFirst },
      '485 px desktop second row sits above the bottom strip at left 14 px with matching glass floor',
    ).toEqual({
      bgCls: 'key-buttons-bg desktop floor',
      left: LOOK.reload.left,
      bottom: rowH + LOOK.reload.bottom,
      floorDisplay: 'block',
      floorRect: [0, rowH, expectedFloorW, rowH],
      paneW: 485,
      hitFirst: true,
    })
    expect(mid.clipW, '485 px strip computed clip-path reaches the window right edge').toBeGreaterThanOrEqual(mid.innerWidth)
    expect(mid.borderW, '485 px strip border SVG path reaches the window right edge').toBeGreaterThanOrEqual(mid.innerWidth)
    expect([mid.clipW, mid.borderW], '485 px strip glass and border draw to w_piece (490)').toEqual([expectedW, expectedW])
    await shot(page, 'bb2_strip_485', { x: 0, y: origSize.height - 140, width: 485, height: 140 })

    // 2b. Narrow desktop (430 px, below merge 480): stays on second row at left edge above the bottom strip
    await page.setViewportSize({ width: 430, height: origSize.height })
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 3_000 }).toBe(430)
    const narrow = await readFloorStrip()
    expect(
      { bgCls: narrow.bgCls, left: narrow.left, bottom: narrow.bottom, floorDisplay: narrow.floorDisplay, floorRect: narrow.floorRect, paneW: narrow.paneW, hitFirst: narrow.hitFirst },
      'narrow desktop second row sits above the bottom bar at left 14 px with matching glass floor',
    ).toEqual({
      bgCls: 'key-buttons-bg desktop floor',
      left: LOOK.reload.left,
      bottom: rowH + LOOK.reload.bottom,
      floorDisplay: 'block',
      floorRect: [0, rowH, expectedFloorW, rowH],
      paneW: 430,
      hitFirst: true,
    })
    expect(narrow.clipW, '430 px strip computed clip-path reaches the window right edge').toBeGreaterThanOrEqual(narrow.innerWidth)
    expect(narrow.borderW, '430 px strip border SVG path reaches the window right edge').toBeGreaterThanOrEqual(narrow.innerWidth)
    await shot(page, 'bb2_strip_430', { x: 0, y: origSize.height - 140, width: 430, height: 140 })

    // 2c. Owner's 719 px desktop window with the largest 12-button split group (12 split -> w_piece 682 <= 719):
    //     keeps ONE row (no second floor), no reload button, and every button including the leftmost inside the window
    await page.setViewportSize({ width: 719, height: origSize.height })
    await page.evaluate(() => {
      const mk = (name: string, fixed = false) => ({
        name,
        title: name,
        icon: 'M3 8h10',
        ...(fixed ? { fixed: true } : {}),
        press: () => {},
      })
      ;(window as any)._key_buttons_guests = {
        buttons: ['bell', 'history', 'talk', 'voice', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'window'].map(n => mk(n)).concat([mk('up', true), mk('down', true)]),
      }
      ;(window as any)._key_buttons.guest()
    })
    await expect
      .poll(() => page.evaluate(sel => document.querySelector(sel)?.className ?? '', GUESTS), { message: '719 px desktop keeps 12-button split group on one row', timeout: 3_000 })
      .toBe('key-buttons-guests')
    await expect(page.locator(RELOAD), '719 px desktop hides reload button').toBeHidden()
    const desk719 = await page.evaluate(
      ([guestsSel, stripSel, bgSel, reloadSel]) => {
        const g = document.querySelector(guestsSel) as HTMLElement
        const s = document.querySelector(stripSel) as HTMLElement
        const bg = document.querySelector(bgSel) as HTMLElement
        const pane = bg.querySelector('.key-buttons-bg-pane') as HTMLElement
        const floor = bg.querySelector('.key-buttons-bg-floor') as HTMLElement
        const reload = document.querySelector(reloadSel) as HTMLElement
        const gBtns = [...g.children] as HTMLElement[]
        const sBtns = [...s.children] as HTMLElement[]
        const all = [...gBtns, ...sBtns].map(b => b.getBoundingClientRect())
        const leftMost = gBtns[0]!
        const leftBox = leftMost.getBoundingClientRect()
        const topBtn = sBtns[0]!
        const topBox = topBtn.getBoundingClientRect()
        const hitLeft = document.elementFromPoint(leftBox.left + leftBox.width / 2, leftBox.top + leftBox.height / 2)
        return {
          innerWidth: window.innerWidth,
          cls: g.className,
          bgCls: bg.className,
          floorDisplay: getComputedStyle(floor).display,
          reloadHidden: reload.hidden,
          paneW: Math.round(pane.getBoundingClientRect().width),
          counts: [gBtns.length, sBtns.length],
          sameRow: all.every(r => Math.round(r.top - all[0].top) === 0),
          allInside: all.every(r => r.left >= 0 && r.right <= window.innerWidth),
          leftmostX: Math.round(leftBox.left),
          stripLeftX: Math.round(topBox.left),
          hitLeft: leftMost.contains(hitLeft),
        }
      },
      [GUESTS, NAV_STRIP, BACKDROP, RELOAD] as const
    )
    expect(desk719, '719 px desktop with 12 split buttons stays one row (pane 682 px), hides reload, and keeps leftmost button clickable inside the window').toEqual({
      innerWidth: 719,
      cls: 'key-buttons-guests',
      bgCls: 'key-buttons-bg desktop split',
      floorDisplay: 'none',
      reloadHidden: true,
      paneW: 682,
      counts: [12, 7],
      sameRow: true,
      allInside: true,
      leftmostX: 51,
      stripLeftX: 435,
      hitLeft: true,
    })

    // 3. Phone touch page: 32 px reload + 32 px second-row guests lined up with reload, hidden under keyboard, real tap works
    const phoneCtx = await browser.newContext(PHONE)
    const phone = await phoneCtx.newPage()
    const phoneWarns: string[] = []
    phone.on('console', msg => {
      if (msg.type() == 'error' && /key buttons:/i.test(msg.text())) errors.push(`phone: ${msg.text()}`)
      if (msg.type() == 'warning' && /key buttons:/i.test(msg.text())) phoneWarns.push(msg.text())
    })
    try {
      await loadAdmin(phone)
      await expect(phone.locator(BAR)).toBeVisible()
      // attach after initial anonymous-seed render (whose sandboxed iframe throws a localStorage SecurityError)
      phone.on('pageerror', err => void errors.push(`phone: ${err.message}`))
      await handOver(phone)
      await expect(phone.locator(GUESTS)).toBeVisible()
      const phoneGeom = await phone.evaluate(
        ([guestsSel, reloadSel, bgSel]) => {
          const g = document.querySelector(guestsSel) as HTMLElement
          const r = document.querySelector(reloadSel)!.getBoundingClientRect()
          const gr = g.getBoundingClientRect()
          const floor = document.querySelector(`${bgSel} > .key-buttons-bg-floor`)!.getBoundingClientRect()
          const btns = [...g.children] as HTMLElement[]
          return {
            cls: g.className,
            reload: [Math.round(r.left), Math.round(window.innerHeight - r.bottom), Math.round(r.width), Math.round(r.height)],
            guestsLeft: Math.round(gr.left),
            guestsBottom: Math.round(window.innerHeight - gr.bottom),
            btnSizes: btns.map(b => [Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]),
            floorRect: [Math.round(floor.left), Math.round(window.innerHeight - floor.bottom), Math.round(floor.width), Math.round(floor.height)],
          }
        },
        [GUESTS, RELOAD, BACKDROP] as const
      )
      const touchGrow = (LOOK.size - SPARKLE[2]) / 2
      const touchLeft = LOOK.reload.left - touchGrow
      const phoneRowH = LOOK.size + 2 * LOOK.bottom
      expect(phoneGeom, 'phone touch reload is 32 px at 10/6 and second-row guests sit past the reset button + spacer at 32 px').toEqual({
        cls: 'key-buttons-guests floor touch spaced',
        reload: [touchLeft, LOOK.reload.bottom - touchGrow, LOOK.size, LOOK.size],
        guestsLeft: touchLeft + LOOK.size + LOOK.group,
        guestsBottom: LOOK.size + 3 * LOOK.bottom,
        btnSizes: Array(6).fill([LOOK.size, LOOK.size]),
        floorRect: [0, phoneRowH, 2 * touchLeft + 7 * LOOK.size + 6 * LOOK.gap + (LOOK.group - LOOK.gap), phoneRowH],
      })
      // tap in the 6 px gap between two guest buttons on phone delivers zero press calls and logs
      // one dropped-tap warning where the browser adjusts the click onto a neighboring button;
      // tap on 'plain' button's centre invokes its press
      const [g0Box, g1Box, plainBox] = [
        (await phone.locator(`${GUESTS} > button[data-guest="busy"]`).boundingBox())!,
        (await phone.locator(`${GUESTS} > button[data-guest="slow"]`).boundingBox())!,
        (await phone.locator(`${GUESTS} > button[data-guest="plain"]`).boundingBox())!,
      ]
      const warnsBeforeGap = phoneWarns.length
      await phone.touchscreen.tap((g0Box.x + g0Box.width + g1Box.x) / 2, g0Box.y + g0Box.height / 2)
      expect(await phone.evaluate(() => (window as any).__guest_calls), 'tap in gap between guest buttons invokes no press').toEqual(['taken'])
      await expect
        .poll(() => phoneWarns.slice(warnsBeforeGap).filter(warn => /was not taken/.test(warn)), { message: 'adjusted tap in gap between guest buttons logs dropped-tap warning (a slow page\'s own line is not counted)', timeout: 3_000 })
        .toEqual([expect.stringMatching(/^key buttons: a tap on "(busy|slow)" was not taken: it began on the glass beside the button$/)])
      await phone.touchscreen.tap(plainBox.x + plainBox.width / 2, plainBox.y + plainBox.height / 2)
      await expect.poll(() => phone.evaluate(() => (window as any).__guest_calls), { message: 'tap on guest button centre invokes its press', timeout: 3_000 }).toEqual(['taken', 'plain'])
      // on-screen keyboard up hides guest buttons alongside the main bar; down restores both
      await phone.locator('.header .backdrop').first().click()
      await expect(phone.locator('#textarea-mindbox')).toBeFocused()
      await keyboard(phone, 'up')
      await expect(phone.locator(GUESTS), 'guest buttons hide while on-screen keyboard is up').toBeHidden()
      await expect(phone.locator(BAR)).toBeHidden()
      await keyboard(phone, 'down')
      await blur(phone)
      await expect(phone.locator(GUESTS), 'guest buttons return when keyboard closes').toBeVisible()
    } finally {
      await phoneCtx.close()
    }

    // 4. Page-stall console warning (~1.5 s synchronous click handler):
    //    (a) Chromium long-animation-frame path names safe BUTTON.onclick (no function, file or place)
    //    (b) Fresh page with long-animation-frame hidden from PerformanceObserver.supportedEntryTypes
    //        uses Event Timing and names safe click on BUTTON with >=1000 ms handling time
    //    Neither path leaks the sentinel id, class, handler function name, or button text.
    const stallSentinel = 'sentinel-payroll-9f4c'
    const addStallButton = async (target: Page) => {
      await target.evaluate(sentinel => {
        const b = document.createElement('button')
        b.id = sentinel
        b.className = `cls-${sentinel}`
        b.textContent = `secret item text ${sentinel}`
        b.style.cssText = 'position:fixed;left:8px;top:8px;z-index:9999;padding:8px 12px'
        b.addEventListener('click', function e2eStallClickSentinel() {
          const until = performance.now() + 1500
          while (performance.now() < until) {}
        })
        document.body.appendChild(b)
      }, stallSentinel)
    }
    const loafPattern =
      /^key buttons: the page did not respond for \d+ ms, until .+; the browser names \d+ long frames?: .*\b[1-9]\d{3,} ms event-listener BUTTON\.onclick(?=[;,]|$)/
    const eventPattern =
      /^key buttons: the page did not respond for \d+ ms, until .+; the browser names \d+ slow events?: .*\b[1-9]\d{3,} ms click on BUTTON \(waited \d+ ms, handled for [1-9]\d{3,} ms\)/
    const leakPattern = new RegExp(`${stallSentinel}|e2eStallClickSentinel|secret item text`, 'i')
    await page.setViewportSize(origSize)
    await page.waitForTimeout(350)
    const warnsBeforeStall = warns.length
    await addStallButton(page)
    try {
      await page.locator(`#${stallSentinel}`).click()
      await expect
        .poll(() => warns.slice(warnsBeforeStall).find(w => loafPattern.test(w)) ?? null, {
          message: 'page stall logs long-animation-frame warning naming safe BUTTON.onclick with >=1000 ms handler time',
          timeout: 5_000,
        })
        .not.toBeNull()
      const loafLine = warns.slice(warnsBeforeStall).find(w => loafPattern.test(w))!
      console.log(`stall (long-animation-frame): ${loafLine}`)
      expect(loafLine, 'long-frame path does not emit slow-event text').not.toMatch(/slow event/)
      for (const w of warns.slice(warnsBeforeStall)) {
        expect(w, 'long-frame warnings leak no sentinel id, class, handler name, or button text').not.toMatch(leakPattern)
      }
    } finally {
      await page.evaluate(id => document.getElementById(id)?.remove(), stallSentinel)
    }

    const eventCtx = await browser.newContext()
    const eventPage = await eventCtx.newPage()
    const eventWarns: string[] = []
    await eventPage.addInitScript(() => {
      if (typeof PerformanceObserver != 'function') return
      const kept = (PerformanceObserver.supportedEntryTypes ?? []).filter(t => t !== 'long-animation-frame')
      Object.defineProperty(PerformanceObserver, 'supportedEntryTypes', { configurable: true, get: () => kept })
    })
    eventPage.on('console', msg => {
      if (msg.type() == 'warning') eventWarns.push(msg.text())
      else if (msg.type() == 'error' && /key buttons:/i.test(msg.text())) errors.push(`event: ${msg.text()}`)
    })
    try {
      await loadAdmin(eventPage)
      await expect
        .poll(() => eventPage.evaluate(() => (window as any)._key_buttons?.disposed === false), { message: '#key_buttons live on event-fallback page', timeout: 10_000 })
        .toBe(true)
      eventPage.on('pageerror', err => void errors.push(`event: ${err.message}`))
      expect(
        await eventPage.evaluate(() => [
          PerformanceObserver.supportedEntryTypes.includes('long-animation-frame'),
          PerformanceObserver.supportedEntryTypes.includes('event'),
        ]),
        'init script hides long-animation-frame while keeping event'
      ).toEqual([false, true])
      await eventPage.waitForTimeout(350)
      const eventWarnsBefore = eventWarns.length
      await addStallButton(eventPage)
      await eventPage.locator(`#${stallSentinel}`).click()
      await expect
        .poll(() => eventWarns.slice(eventWarnsBefore).find(w => eventPattern.test(w)) ?? null, {
          message: 'event fallback logs slow-event warning naming safe click on BUTTON with >=1000 ms handler time',
          timeout: 5_000,
        })
        .not.toBeNull()
      const eventLine = eventWarns.slice(eventWarnsBefore).find(w => eventPattern.test(w))!
      console.log(`stall (event): ${eventLine}`)
      expect(eventLine, 'event path does not emit long-frame text').not.toMatch(/long frame/)
      for (const w of eventWarns.slice(eventWarnsBefore)) {
        expect(w, 'event warnings leak no sentinel id, class, handler name, or button text').not.toMatch(leakPattern)
      }
    } finally {
      await eventCtx.close()
    }
    expect(errors, 'no console errors or pageerrors during guest bar row').toEqual([])
  } finally {
    await page.setViewportSize(origSize)
    await page.evaluate(() => {
      ;(window as any)._key_buttons_guests = { buttons: [] }
      ;(window as any)._key_buttons?.guest?.()
      delete (window as any)._key_buttons_guests
      delete (window as any).__guest_calls
      delete (window as any).__guest_resolve
    })
  }
})

test('pill registry draws a dynamic-width pill in the full-width strip, follows width and second-floor guests, takes no focus, and hides on wide desktop or keyboard', async ({
  page,
  browser,
}) => {
  const createdIds: string[] = []
  let cleanupRefusals = 0
  await loadAdmin(page)
  const origSize = page.viewportSize()!
  try {
    if (!(await page.evaluate(() => !!window._item('#key_buttons', true)))) {
      expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
      await waitWritesSettled(page, '#key_buttons')
      const saved = await page.evaluate(() => window._item('#key_buttons', true)?.saved_id ?? null)
      expect(saved, '#key_buttons installed by this row has a saved_id').toBeTruthy()
      createdIds.push(saved!)
    }
    await expect
      .poll(() => page.evaluate(() => (window as any)._key_buttons?.disposed === false), {
        message: '#key_buttons live',
        timeout: 10_000,
      })
      .toBe(true)

    const PILL = '[data-key-buttons="pill"]'
    const PILL_LABEL = '.key-buttons-pill-label'
    const GUESTS = '[data-key-buttons="guests"]'
    const errors: string[] = []
    page.on('pageerror', err => void errors.push(`desktop: ${err.message}`))

    const registerPill = async (target: Page) => {
      await target.evaluate(() => {
        ;(window as any).__pill_changes = []
        ;(window as any).__pill_presses = 0
        const reg = {
          name: 'voice',
          icon: 'M8 2.2a2.1 2.1 0 0 1 2.1 2.1v3.4a2.1 2.1 0 1 1-4.2 0V4.3A2.1 2.1 0 0 1 8 2.2zM4.4 7.7a3.6 3.6 0 0 0 7.2 0M8 11.3v2.5M6 13.8h4',
          box: 16,
          label: 'Voice',
          title: 'Open voice chat',
          on: false,
          press: () => {
            ;(window as any).__pill_presses++
            reg.on = !reg.on
            reg.title = reg.on ? 'Close voice chat' : 'Open voice chat'
            ;(window as any)._key_buttons?.pill?.()
          },
          change: (info: { drawn: boolean; height: number; glass?: { fill: string; blur: string } }) => {
            ;(window as any).__pill_changes.push({ drawn: info.drawn, height: info.height, fill: info.glass?.fill ?? null })
          },
        }
        ;(window as any)._key_buttons_pill = reg
        ;(window as any)._key_buttons.pill()
      })
    }

    // 1. Wide desktop (1280 px, fine pointer, desktop-split): pill stays hidden and reports drawn: false
    await page.setViewportSize({ width: 1280, height: origSize.height })
    await registerPill(page)
    await expect(page.locator(PILL)).toBeHidden()
    expect(await page.evaluate(() => (window as any).__pill_changes.at(-1))).toMatchObject({ drawn: false, height: 0 })

    // 1b. A very narrow window of the same device (320 px, the full strip): the group gaps are the compact
    // ones there, so the pill keeps its place left of the strip and takes a press (the code review of
    // 2026-12-16: with the wide gaps it had no room between 298 and 323 px)
    await page.setViewportSize({ width: 320, height: origSize.height })
    await expect(page.locator(PILL)).toBeVisible()
    const narrowPill = await page.evaluate(() => {
      const pill = document.querySelector('[data-key-buttons="pill"]')!.getBoundingClientRect()
      const first = document.querySelector('.key-buttons-nav > button')!.getBoundingClientRect()
      return { pillRight: Math.round(pill.right), navLeft: Math.round(first.left) }
    })
    expect(narrowPill, 'at 320 px the pill ends before the first button of the strip').toEqual({ pillRight: 66, navLeft: 72 })
    await page.locator(PILL).click()
    expect(await page.evaluate(() => (window as any).__pill_presses), 'one press reaches the pill').toBe(1)

    // 2. Phone context at 420x912 under coarse pointer
    const phoneCtx = await browser.newContext({
      viewport: { width: 420, height: 912 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    })
    const phone = await phoneCtx.newPage()
    try {
      await loadAdmin(phone)
      await expect(phone.locator(BAR)).toBeVisible()
      phone.on('pageerror', err => void errors.push(`phone: ${err.message}`))
      await registerPill(phone)

      const pill = phone.locator(PILL)
      const label = phone.locator(PILL_LABEL)
      await expect(pill).toBeVisible()
      await expect(label).toBeHidden() // 60 px < icon+gap+label+pad

      const box420 = await phone.evaluate(() => {
        const r = (sel: string) => document.querySelector(sel)!.getBoundingClientRect()
        const rel = r('[data-key-buttons="reload"]')
        const p = r('[data-key-buttons="pill"]')
        const b = r('[data-key-buttons="bar"]')
        return {
          relRight: Math.round(rel.right),
          pillLeft: Math.round(p.left),
          pillRight: Math.round(p.right),
          pillW: Math.round(p.width),
          pillH: Math.round(p.height),
          barLeft: Math.round(b.left),
          lastChange: (window as any).__pill_changes.at(-1),
        }
      })
      expect(box420).toEqual({
        relRight: 42,
        pillLeft: 48,
        pillRight: 108,
        pillW: 60,
        pillH: 32,
        barLeft: 114,
        lastChange: { drawn: true, height: 88, fill: 'rgba(17, 17, 17, 0.65)' },
      })

      // Bare glass tap in the 6 px gap between reload and pill does not fire press; real tap fires press, lights .on, takes no focus
      await phone.touchscreen.tap(45, 890)
      expect(await phone.evaluate(() => (window as any).__pill_presses)).toBe(0)
      await phone.touchscreen.tap(78, 890)
      await expect(pill).toHaveAttribute('aria-pressed', 'true')
      const afterTap = await phone.evaluate(() => {
        const p = document.querySelector('[data-key-buttons="pill"]') as HTMLButtonElement
        return {
          presses: (window as any).__pill_presses,
          hasOn: p.classList.contains('on'),
          bg: getComputedStyle(p).backgroundColor,
          focusedPill: document.activeElement === p,
        }
      })
      expect(afterTap).toEqual({ presses: 1, hasOn: true, bg: 'rgb(85, 85, 85)', focusedPill: false })

      // Second-floor guests keep reported toolbar height at 88 (reset button already occupies the second floor)
      await phone.evaluate(() => {
        ;(window as any)._key_buttons_guests = {
          buttons: [
            { name: 'a', title: 'A', icon: 'M3 8h10', press: () => {} },
            { name: 'b', title: 'B', icon: 'M3 8h10', press: () => {} },
          ],
        }
        ;(window as any)._key_buttons.guest()
      })
      await expect(phone.locator(GUESTS)).toBeVisible()
      expect(await phone.evaluate(() => (window as any).__pill_changes.at(-1))).toMatchObject({ drawn: true, height: 88 })
      await phone.evaluate(() => {
        ;(window as any)._key_buttons_guests = { buttons: [] }
        ;(window as any)._key_buttons.guest()
        delete (window as any)._key_buttons_guests
      })
      expect(await phone.evaluate(() => (window as any).__pill_changes.at(-1))).toMatchObject({ drawn: true, height: 88 })

      // Widths 390 (round 32), 430 (70, labeled), 844 (410 inline, labeled), 320 (hidden, drawn:false)
      await phone.setViewportSize({ width: 390, height: 844 })
      await expect
        .poll(() => phone.evaluate(() => Math.round(document.querySelector('[data-key-buttons="pill"]')!.getBoundingClientRect().width)))
        .toBe(32)
      await expect(pill).toBeVisible()
      await expect(label).toBeHidden()

      await phone.setViewportSize({ width: 430, height: 912 })
      await expect
        .poll(() => phone.evaluate(() => Math.round(document.querySelector('[data-key-buttons="pill"]')!.getBoundingClientRect().width)))
        .toBe(70)
      await expect(pill).toBeVisible()
      await expect(label).toBeVisible()
      const at430 = await phone.evaluate(() => {
        const p = document.querySelector('[data-key-buttons="pill"]') as HTMLElement
        return { w: Math.round(p.getBoundingClientRect().width), fits: p.scrollWidth <= p.clientWidth }
      })
      expect(at430).toEqual({ w: 70, fits: true })

      await phone.setViewportSize({ width: 844, height: 390 })
      await expect
        .poll(() => phone.evaluate(() => Math.round(document.querySelector('[data-key-buttons="pill"]')!.getBoundingClientRect().width)))
        .toBe(410)
      await expect(pill).toBeVisible()
      await expect(label).toBeVisible()

      await phone.setViewportSize({ width: 320, height: 568 })
      await expect(pill).toBeHidden()
      await expect
        .poll(() => phone.evaluate(() => (window as any).__pill_changes.at(-1)))
        .toMatchObject({ drawn: false, height: 0 })

      // Back to 420 -> drawn again; on-screen keyboard hides pill and notifies drawn:false
      await phone.setViewportSize({ width: 420, height: 912 })
      await expect(pill).toBeVisible()
      await phone.locator('.header .backdrop').first().click()
      await expect(phone.locator('#textarea-mindbox')).toBeFocused()
      await keyboard(phone, 'up')
      await expect(pill).toBeHidden()
      expect(await phone.evaluate(() => (window as any).__pill_changes.at(-1))).toMatchObject({ drawn: false, height: 0 })
      await keyboard(phone, 'down')
      await blur(phone)
      await expect(pill).toBeVisible()
      expect(await phone.evaluate(() => (window as any).__pill_changes.at(-1))).toMatchObject({ drawn: true, height: 88 })

      // Withdrawal hides pill and notifies drawn:false
      await phone.evaluate(() => {
        delete (window as any)._key_buttons_pill
        ;(window as any)._key_buttons.pill()
      })
      await expect(pill).toBeHidden()
      expect(await phone.evaluate(() => (window as any).__pill_changes.at(-1))).toMatchObject({ drawn: false, height: 0 })
    } finally {
      await phoneCtx.close()
    }
    expect(errors).toEqual([])
  } finally {
    await page.setViewportSize(origSize).catch(() => {})
    await page
      .evaluate(ids => {
        delete (window as any)._key_buttons_pill
        ;(window as any)._key_buttons?.pill?.()
        delete (window as any).__pill_changes
        delete (window as any).__pill_presses
        if (ids.length) {
          ;(window as any)._key_buttons?.dispose?.()
          window._item('#key_buttons', true)?.delete(false)
        }
      }, createdIds)
      .catch(() => {})
    for (const id of createdIds) {
      try {
        await firestore().collection('items').doc(id).delete()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server cleanup deletes every item installed by this row').toBe(0)
})

test('seamless lower toolbar at 420x912 draws one outline with inward curve, widens second floor and drops top border while pill is on, and rejects glass taps on widened floor', async ({
  page,
  browser,
}) => {
  const createdIds: string[] = []
  let cleanupRefusals = 0
  await loadAdmin(page)
  try {
    if (!(await page.evaluate(() => !!window._item('#key_buttons', true)))) {
      expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
      await waitWritesSettled(page, '#key_buttons')
      const saved = await page.evaluate(() => window._item('#key_buttons', true)?.saved_id ?? null)
      expect(saved, '#key_buttons installed by this row has a saved_id').toBeTruthy()
      createdIds.push(saved!)
    }
    await expect
      .poll(() => page.evaluate(() => (window as any)._key_buttons?.disposed === false), {
        message: '#key_buttons live',
        timeout: 10_000,
      })
      .toBe(true)

    const PILL = '[data-key-buttons="pill"]'
    const GUESTS = '[data-key-buttons="guests"]'
    const errors: string[] = []
    page.on('pageerror', err => void errors.push(`desktop: ${err.message}`))

    const phoneCtx = await browser.newContext({
      viewport: { width: 420, height: 912 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    })
    const phone = await phoneCtx.newPage()
    try {
      await loadAdmin(phone)
      await expect(phone.locator(BAR)).toBeVisible()
      await expect(phone.locator(RELOAD)).toBeVisible()
      phone.on('pageerror', err => void errors.push(`phone: ${err.message}`))

      // Register a pill whose press toggles `on` in place (same registration object)
      await phone.evaluate(() => {
        const reg = {
          name: 'voice',
          icon: 'M8 2.2a2.1 2.1 0 0 1 2.1 2.1v3.4a2.1 2.1 0 1 1-4.2 0V4.3A2.1 2.1 0 0 1 8 2.2zM4.4 7.7a3.6 3.6 0 0 0 7.2 0M8 11.3v2.5M6 13.8h4',
          box: 16,
          label: 'Voice',
          title: 'Open voice chat',
          on: false,
          press: () => {
            reg.on = !reg.on
            reg.title = reg.on ? 'Close voice chat' : 'Open voice chat'
            ;(window as any)._key_buttons?.pill?.()
          },
          change: () => {},
        }
        ;(window as any)._key_buttons_pill = reg
        ;(window as any)._key_buttons.pill()
      })
      const pill = phone.locator(PILL)
      const guests = phone.locator(GUESTS)
      await expect(pill).toBeVisible()

      const readBar = () =>
        phone.evaluate(() => {
          const bg = document.querySelector('[data-key-buttons="backdrop"]') as HTMLElement
          const pane = bg.querySelector('.key-buttons-bg-pane') as HTMLElement
          const floor = bg.querySelector('.key-buttons-bg-floor') as HTMLElement
          const frame = bg.querySelector('.key-buttons-bg-frame') as HTMLElement
          const ps = getComputedStyle(pane)
          const fs = getComputedStyle(floor)
          const frs = getComputedStyle(frame)
          const pr = pane.getBoundingClientRect()
          const fr = floor.getBoundingClientRect()
          const svgs = [...frame.querySelectorAll('.key-buttons-bg-svg')] as SVGSVGElement[]
          const visibleBorders =
            frs.display == 'none'
              ? []
              : svgs
                  .filter(svg => getComputedStyle(svg).display != 'none')
                  .map(svg => ({
                    cls: svg.getAttribute('class') ?? '',
                    d: svg.querySelector('path[fill="none"]')?.getAttribute('d') ?? '',
                    strokeWidth: svg.querySelector('path[fill="none"]')?.getAttribute('stroke-width') ?? '',
                  }))
          // Every element belonging to the bar background with a non-zero CSS top border
          const topBordered = [...bg.querySelectorAll('*'), bg]
            .filter(el => {
              const s = getComputedStyle(el)
              return s.display != 'none' && parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle != 'none'
            })
            .map(el => el.className)
          return {
            vw: window.innerWidth,
            bgCls: bg.className,
            paneRect: [Math.round(pr.left), Math.round(pr.top), Math.round(pr.width), Math.round(pr.height)],
            paneBorderTopWidth: ps.borderTopWidth,
            paneShadow: ps.boxShadow,
            paneClip: ps.clipPath,
            floorDisplay: fs.display,
            floorRect: [Math.round(fr.left), Math.round(fr.top), Math.round(fr.width), Math.round(fr.height)],
            floorBorderTopWidth: fs.borderTopWidth,
            floorBorderRightWidth: fs.borderRightWidth,
            frameDisplay: frs.display,
            visibleBorders,
            topBordered,
          }
        })

      // (d) 0 guests on phone, pill off: 52 px second-floor tab for the reset button, unified 88 px pane
      const stateD = await readBar()
      expect(stateD).toMatchObject({
        vw: 420,
        bgCls: 'key-buttons-bg floor',
        paneRect: [0, 824, 420, 88],
        paneBorderTopWidth: '0px',
        paneShadow: 'none',
        paneClip: 'path("M 0 0 H 40 A 12 12 0 0 1 52 12 V 32 A 12 12 0 0 0 64 44 H 420 V 88 H 0 Z")',
        floorDisplay: 'block',
        floorRect: [0, 824, 52, 44],
        frameDisplay: 'block',
        visibleBorders: [
          {
            cls: 'key-buttons-bg-svg floor',
            d: 'M 0 36.5 H 40 A 11.5 11.5 0 0 1 51.5 48 V 68 A 12.5 12.5 0 0 0 64 80.5 H 420',
            strokeWidth: '1',
          },
        ],
        topBordered: [],
      })

      // (c) 0 guests on phone, pill on: tap pill -> full-width 88 px pane, no top border and no outer shadow
      const pillBox = (await pill.boundingBox())!
      await phone.touchscreen.tap(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2)
      await expect(pill).toHaveAttribute('aria-pressed', 'true')
      const stateC = await readBar()
      expect(stateC).toMatchObject({
        bgCls: 'key-buttons-bg floor pill-on',
        paneRect: [0, 824, 420, 88],
        paneBorderTopWidth: '0px',
        paneShadow: 'none',
        paneClip: 'none',
        frameDisplay: 'none',
        visibleBorders: [],
        topBordered: [],
      })

      // Return pill to off and hand over 4 guest buttons -> second floor piece of 216 px (reset + spacer + 4 guests)
      await phone.touchscreen.tap(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2)
      await expect(pill).toHaveAttribute('aria-pressed', 'false')
      await phone.evaluate(() => {
        ;(window as any)._key_buttons_guests = {
          buttons: [
            { name: 'a', title: 'Action A', icon: 'M3 8h10', press: () => {} },
            { name: 'b', title: 'Action B', icon: 'M8 3v10', press: () => {} },
            { name: 'c', title: 'Action C', icon: 'M4 4l8 8', press: () => {} },
            { name: 'd', title: 'Action D', icon: 'M12 4l-8 8', press: () => {} },
          ],
        }
        ;(window as any)._key_buttons.guest()
      })
      await expect(guests).toBeVisible()

      // Cover under the bar (z-index 80 < backdrop 87) to observe whether taps right of the second-floor piece reach the page
      await phone.evaluate(() => {
        const cover = document.createElement('div')
        cover.dataset.sbCover = '1'
        cover.style.cssText = 'position:fixed;inset:0;z-index:80;background:transparent'
        ;(window as any).__sb_cover_clicks = 0
        cover.addEventListener('click', () => {
          ;(window as any).__sb_cover_clicks++
        })
        document.body.appendChild(cover)
      })
      const guestBoxesOff = await phone.evaluate(() =>
        [...document.querySelectorAll('[data-key-buttons="guests"] > button')].map(el => {
          const r = el.getBoundingClientRect()
          return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
        })
      )

      // (a) 2 floors, pill off: piece is narrower than window (216 < 420), one unified 88 px pane with inward curve,
      //     no top border on first floor under the piece, and tap right of the piece (300, 846) reaches the page
      const stateA = await readBar()
      expect(stateA.floorRect[2], 'second-floor piece is narrower than window while pill is off').toBeLessThan(stateA.vw)
      expect(stateA).toMatchObject({
        vw: 420,
        bgCls: 'key-buttons-bg floor',
        paneRect: [0, 824, 420, 88],
        paneBorderTopWidth: '0px',
        paneShadow: 'none',
        paneClip: 'path("M 0 0 H 204 A 12 12 0 0 1 216 12 V 32 A 12 12 0 0 0 228 44 H 420 V 88 H 0 Z")',
        floorDisplay: 'block',
        floorRect: [0, 824, 216, 44],
        floorBorderTopWidth: '0px',
        floorBorderRightWidth: '0px',
        frameDisplay: 'block',
        visibleBorders: [
          {
            cls: 'key-buttons-bg-svg floor',
            d: 'M 0 36.5 H 204 A 11.5 11.5 0 0 1 215.5 48 V 68 A 12.5 12.5 0 0 0 228 80.5 H 420',
            strokeWidth: '1',
          },
        ],
        topBordered: [],
      })
      await phone.touchscreen.tap(300, 846)
      expect(await phone.evaluate(() => (window as any).__sb_cover_clicks), 'tap right of second-floor piece reaches page while pill is off').toBe(1)

      // (b) 2 floors, pill on: tap pill -> piece box spans the window (420 px), pane unclips to full 420x88,
      //     no element of the bar has a top border (nor any visible SVG border), guest buttons stay put,
      //     and a tap right of the piece on the second floor (300, 846) is rejected as glass
      await phone.touchscreen.tap(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2)
      await expect(pill).toHaveAttribute('aria-pressed', 'true')
      await expect(guests).toBeVisible()
      const stateB = await readBar()
      expect(stateB.floorRect[2], 'second-floor piece spans the window while pill is on').toBe(stateB.vw)
      expect(stateB).toMatchObject({
        vw: 420,
        bgCls: 'key-buttons-bg floor pill-on',
        paneRect: [0, 824, 420, 88],
        paneBorderTopWidth: '0px',
        paneShadow: 'none',
        paneClip: 'none',
        floorDisplay: 'block',
        floorRect: [0, 824, 420, 44],
        floorBorderTopWidth: '0px',
        floorBorderRightWidth: '0px',
        frameDisplay: 'none',
        visibleBorders: [],
        topBordered: [],
      })
      const guestBoxesOn = await phone.evaluate(() =>
        [...document.querySelectorAll('[data-key-buttons="guests"] > button')].map(el => {
          const r = el.getBoundingClientRect()
          return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
        })
      )
      expect(guestBoxesOn, 'second-floor buttons keep their exact positions while pill is on').toEqual(guestBoxesOff)
      await phone.touchscreen.tap(300, 846)
      expect(await phone.evaluate(() => (window as any).__sb_cover_clicks), 'tap right of second-floor buttons is rejected by widened glass while pill is on').toBe(1)

      // Toggling pill back off narrows the piece to 216 px, restores the stepped outline, and opens (300, 846) again
      await phone.touchscreen.tap(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2)
      await expect(pill).toHaveAttribute('aria-pressed', 'false')
      const stateBackOff = await readBar()
      expect(stateBackOff.floorRect).toEqual([0, 824, 216, 44])
      expect(stateBackOff.visibleBorders.length).toBe(1)
      await phone.touchscreen.tap(300, 846)
      expect(await phone.evaluate(() => (window as any).__sb_cover_clicks), 'tap right of second-floor piece reaches page again once pill turns off').toBe(2)

      // Expanding to 6 guest buttons shifts the stepped outline's turn from 216 px to 292 px
      await phone.evaluate(() => {
        ;(window as any)._key_buttons_guests = {
          buttons: ['a', 'b', 'c', 'd', 'e', 'f'].map(n => ({ name: n, title: n, icon: 'M3 8h10', press: () => {} })),
        }
        ;(window as any)._key_buttons.guest()
      })
      const stateA6 = await readBar()
      expect(stateA6.floorRect).toEqual([0, 824, 292, 44])
      expect(stateA6.visibleBorders).toEqual([
        {
          cls: 'key-buttons-bg-svg floor',
          d: 'M 0 36.5 H 280 A 11.5 11.5 0 0 1 291.5 48 V 68 A 12.5 12.5 0 0 0 304 80.5 H 420',
          strokeWidth: '1',
        },
      ])
    } finally {
      await phoneCtx.close()
    }
    expect(errors).toEqual([])
  } finally {
    await page
      .evaluate(ids => {
        delete (window as any)._key_buttons_pill
        ;(window as any)._key_buttons?.pill?.()
        ;(window as any)._key_buttons_guests = { buttons: [] }
        ;(window as any)._key_buttons?.guest?.()
        delete (window as any)._key_buttons_guests
        if (ids.length) {
          ;(window as any)._key_buttons?.dispose?.()
          window._item('#key_buttons', true)?.delete(false)
        }
      }, createdIds)
      .catch(() => {})
    for (const id of createdIds) {
      try {
        await firestore().collection('items').doc(id).delete()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server cleanup deletes every item installed by this row').toBe(0)
})

test('phone second-row reset button clears the query and scrolls to the top in one tap, and keeps a spacer only where it fits', async ({
  page,
  browser,
}) => {
  const createdIds: string[] = []
  let installedKeyButtons = false
  let cleanupRefusals = 0
  const resetLabel = '#e2e_reset'
  await loadAdmin(page)
  try {
    if (!(await page.evaluate(() => !!window._item('#key_buttons', true)))) {
      expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
      await waitWritesSettled(page, '#key_buttons')
      const saved = await page.evaluate(() => window._item('#key_buttons', true)?.saved_id ?? null)
      expect(saved, '#key_buttons installed by this row has a saved_id').toBeTruthy()
      createdIds.push(saved!)
      installedKeyButtons = true
    }
    await expect
      .poll(() => page.evaluate(() => (window as any)._key_buttons?.disposed === false), {
        message: '#key_buttons live',
        timeout: 10_000,
      })
      .toBe(true)

    // Desktop (keyboard device) never shows the phone clear-and-top button
    await expect(page.locator(RESET), 'desktop does not show the phone reset button').toBeHidden()

    // Create one tall fixture item so the page is scrollable even when that item alone matches the query
    const bodyLines = Array.from({ length: 40 }, (_, i) => `- line ${i + 1}`).join('\n')
    await page.evaluate(
      ([label, lines]) => void window._create(`${label} a reset fixture\n\n${lines}`),
      [resetLabel, bodyLines]
    )
    await expect
      .poll(() => page.evaluate(label => window._item(label, true)?.saved_id ?? null, resetLabel), {
        message: 'reset fixture item saved',
        timeout: 30_000,
      })
      .toBeTruthy()
    const fixtureId = await page.evaluate(label => window._item(label, true)!.saved_id!, resetLabel)
    createdIds.push(fixtureId)

    const errors: string[] = []
    page.on('pageerror', err => void errors.push(`desktop: ${err.message}`))

    const phoneCtx = await browser.newContext(PHONE)
    const phone = await phoneCtx.newPage()
    try {
      await loadAdmin(phone)
      await expect(phone.locator(BAR)).toBeVisible()
      const reset = phone.locator(RESET)
      await expect(reset, 'phone shows the second-row reset button').toBeVisible()
      phone.on('pageerror', err => void errors.push(`phone: ${err.message}`))

      // Assert the old layout (Body mode, page layout off) explicitly
      expect(
        await phone.evaluate(() => [
          (window as any)._scroller_mode ?? null,
          document.documentElement.dataset.scroller ?? null,
        ]),
        'phone reset row runs in Body mode (page layout off)'
      ).toEqual(['body', null])

      const applied = () => phone.evaluate(() => (window as any)._mindboxApplied)
      // Set MindBox without `{ scroll: true }` so Core's 100 ms delayed target scroll cannot race
      // the manual scroll positions below (page_lift_review_feedback_23).
      const nameNoScroll = async (label: string) => {
        await phone.evaluate(l => (window as any).MindBox.set(l), label)
        await shown(phone, label)
        await blur(phone)
      }
      const waitSettled = async (label: string) => {
        await expect
          .poll(
            () =>
              phone.evaluate(() => {
                const w = window as any
                return (
                  !w._history_update_pending &&
                  !w._popstate_scroll_pending &&
                  !w._editor_change_pending &&
                  !w._mindboxDebounced
                )
              }),
            { message: `${label}: history/editor settled`, timeout: 5_000 }
          )
          .toBe(true)
        await phone.evaluate(async () => {
          for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(r))
        })
      }

      const LOOK: Look = await phone.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK'))
      const touchGrow = (LOOK.size - SPARKLE[2]) / 2
      const touchLeft = LOOK.reload.left - touchGrow

      // Place, size, round shape, distinct icon from `top`, and hit-testing at centre
      const btnLook = await phone.evaluate(
        ([resetSel, barSel]) => {
          const btn = document.querySelector(resetSel) as HTMLElement
          const topBtn = document.querySelector(`${barSel} > button[data-key="top"]`) as HTMLElement
          const box = btn.getBoundingClientRect()
          const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
          return {
            left: Math.round(box.left),
            bottom: Math.round(window.innerHeight - box.bottom),
            width: Math.round(box.width),
            height: Math.round(box.height),
            radius: getComputedStyle(btn).borderRadius,
            hit: hit === btn || btn.contains(hit),
            labelled: !!btn.getAttribute('aria-label') && !!btn.title,
            distinctIcon:
              (btn.querySelector('svg path')?.getAttribute('d') ?? '') !==
              (topBtn.querySelector('svg path')?.getAttribute('d') ?? ''),
          }
        },
        [RESET, BAR] as const
      )
      expect(btnLook, 'reset button sits at second row far left with distinct icon').toEqual({
        left: touchLeft,
        bottom: LOOK.size + 3 * LOOK.bottom,
        width: LOOK.size,
        height: LOOK.size,
        radius: '50%',
        hit: true,
        labelled: true,
        distinctIcon: true,
      })

      // Name the fixture item in the box (unfocused, no delayed scroll) and scroll well below the header
      await nameNoScroll(resetLabel)
      await waitSettled('after naming resetLabel')
      expect(await applied(), 'exact _mindboxApplied before below-header reset tap').toBe(resetLabel)
      const top = await headerTop(phone)
      await expect
        .poll(
          async () => {
            await phone.evaluate(y => document.body.scrollTo(0, y), top + 600)
            return scrollTop(phone)
          },
          { message: 'phone page scrolled below the header' }
        )
        .toBeGreaterThan(top + 300)
      await waitSettled('scrolled below header')
      const [lenBefore, idxBefore] = await entries(phone)
      const beforePos = await scrollTop(phone)
      expect(beforePos, 'reading position stays below header immediately before reset tap').toBeGreaterThan(top + 300)

      // One tap on the reset button clears the box, scrolls to the top, and adds ONE history entry
      // without focusing MindBox; one Back returns to the applied query and reading offset
      const resetBox = (await reset.boundingBox())!
      await phone.touchscreen.tap(resetBox.x + resetBox.width / 2, resetBox.y + resetBox.height / 2)
      await expect
        .poll(() => query(phone), { message: 'reset tap clears the MindBox', timeout: 5_000 })
        .toBe('')
      await expect
        .poll(async () => Math.abs((await scrollTop(phone)) - top) <= 2, {
          message: 'reset tap scrolls the page to its top',
          timeout: 5_000,
        })
        .toBe(true)
      await expect
        .poll(() => entries(phone), { message: 'reset tap adds exactly one history step', timeout: 5_000 })
        .toEqual([lenBefore + 1, idxBefore + 1])
      await waitSettled('after below-header reset tap')
      expect(
        [
          await query(phone),
          await applied(),
          Math.abs((await scrollTop(phone)) - top) <= 2,
          await phone.evaluate(() => document.activeElement?.id === 'textarea-mindbox'),
          await entries(phone),
        ],
        'settled state: box & exact _mindboxApplied empty, page at top, MindBox unfocused, +1 history step'
      ).toEqual(['', '', true, false, [lenBefore + 1, idxBefore + 1]])

      // One Back returns to the query and live scrolled offset; one Forward returns to empty at top
      await phone.evaluate(() => history.back())
      await expect
        .poll(() => entries(phone), { message: 'Back returns to previous history step', timeout: 5_000 })
        .toEqual([lenBefore + 1, idxBefore])
      await waitSettled('after Back from reset tap')
      expect(
        [
          await query(phone),
          await applied(),
          Math.abs((await scrollTop(phone)) - beforePos) <= 2,
        ],
        'Back restores exact query, exact _mindboxApplied, and live scroll offset'
      ).toEqual([resetLabel, resetLabel, true])
      await phone.evaluate(() => history.forward())
      await expect
        .poll(() => entries(phone), { message: 'Forward returns to reset entry', timeout: 5_000 })
        .toEqual([lenBefore + 1, idxBefore + 1])
      await waitSettled('after Forward to reset entry')
      expect(
        [await query(phone), await applied(), Math.abs((await scrollTop(phone)) - top) <= 2],
        'Forward returns to empty query and exact _mindboxApplied at top'
      ).toEqual(['', '', true])

      // Already at the top with a query in the box (unfocused): one tap clears without toggling focus
      await nameNoScroll(resetLabel)
      await waitSettled('after naming resetLabel at top')
      expect(Math.abs((await scrollTop(phone)) - top) <= 2, 'premise: at top before clear-at-top reset tap').toBe(true)
      const resetBoxAtTop = (await reset.boundingBox())!
      await phone.touchscreen.tap(resetBoxAtTop.x + resetBoxAtTop.width / 2, resetBoxAtTop.y + resetBoxAtTop.height / 2)
      await expect.poll(() => query(phone), { message: 'at-top reset tap clears the MindBox', timeout: 5_000 }).toBe('')
      await waitSettled('after at-top reset tap')
      expect(
        [
          await query(phone),
          await applied(),
          Math.abs((await scrollTop(phone)) - top) <= 2,
          await phone.evaluate(() => document.activeElement?.id === 'textarea-mindbox'),
        ],
        'settled clear-at-top state: box & _mindboxApplied empty, page at top, MindBox stays unfocused'
      ).toEqual(['', '', true, false])

      // Scrolled ABOVE the header: one tap on reset clears the box and scrolls DOWN to the header
      await nameNoScroll(resetLabel)
      await waitSettled('after naming resetLabel above header')
      expect(await applied(), 'exact _mindboxApplied before above-header reset tap').toBe(resetLabel)
      const aboveTarget = Math.max(0, Math.round(top / 2))
      await expect
        .poll(
          async () => {
            await phone.evaluate(y => document.body.scrollTo(0, y), aboveTarget)
            return scrollTop(phone)
          },
          { message: 'phone page scrolled above the header' }
        )
        .toBeLessThan(top - 100)
      await waitSettled('scrolled above header')
      const abovePos = await scrollTop(phone)
      expect(abovePos, 'phone page positioned above the header before reset tap').toBeLessThan(top - 2)
      const resetBoxAbove = (await reset.boundingBox())!
      await phone.touchscreen.tap(resetBoxAbove.x + resetBoxAbove.width / 2, resetBoxAbove.y + resetBoxAbove.height / 2)
      await expect
        .poll(() => query(phone), { message: 'reset tap from above clears the MindBox', timeout: 5_000 })
        .toBe('')
      await expect
        .poll(async () => Math.abs((await scrollTop(phone)) - top) <= 2, {
          message: 'reset tap from above scrolls the page down to its top',
          timeout: 5_000,
        })
        .toBe(true)
      await waitSettled('after above-header reset tap')
      expect(
        [
          await query(phone),
          await applied(),
          Math.abs((await scrollTop(phone)) - top) <= 2,
          await phone.evaluate(() => document.activeElement?.id === 'textarea-mindbox'),
        ],
        'settled above-header state: box & exact _mindboxApplied empty, page at top, MindBox unfocused'
      ).toEqual(['', '', true, false])

      // Focused MindBox with keyboard down: one tap still clears the query (unlike Escape), keeps focus, and scrolls to top
      await nameNoScroll(resetLabel)
      await waitSettled('after naming resetLabel for focused box')
      expect(await applied(), 'exact _mindboxApplied before focused-box reset tap').toBe(resetLabel)
      await expect
        .poll(
          async () => {
            await phone.evaluate(y => document.body.scrollTo(0, y), top + 600)
            return scrollTop(phone)
          },
          { message: 'phone page scrolled below the header before focused-box reset tap' }
        )
        .toBeGreaterThan(top + 300)
      await waitSettled('scrolled below header before focused-box reset tap')
      await phone.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
      await expect(phone.locator('#textarea-mindbox'), 'MindBox focused with keyboard down').toBeFocused()
      await expect(reset, 'reset button stays visible with MindBox focused and keyboard down').toBeVisible()
      expect(await scrollTop(phone), 'focused-box reading position stays below header immediately before reset tap').toBeGreaterThan(
        top + 300
      )
      const resetBoxFocused = (await reset.boundingBox())!
      await phone.touchscreen.tap(resetBoxFocused.x + resetBoxFocused.width / 2, resetBoxFocused.y + resetBoxFocused.height / 2)
      await expect
        .poll(() => query(phone), { message: 'focused-box reset tap clears the MindBox', timeout: 5_000 })
        .toBe('')
      await expect
        .poll(async () => Math.abs((await scrollTop(phone)) - top) <= 2, {
          message: 'focused-box reset tap scrolls the page to its top',
          timeout: 5_000,
        })
        .toBe(true)
      await waitSettled('after focused-box reset tap')
      expect(
        [
          await query(phone),
          await applied(),
          Math.abs((await scrollTop(phone)) - top) <= 2,
          await phone.evaluate(() => document.activeElement?.id === 'textarea-mindbox'),
        ],
        'settled focused-box state: query and exact _mindboxApplied empty, page at top, MindBox focus kept'
      ).toEqual(['', '', true, true])
      await blur(phone)

      // Open item editor with a save of older text B held and a newer draft C (keyboard dismissed so
      // the toolbar shows): one tap on reset clears the query and scrolls to the top while keeping
      // the item editor open with draft C intact and showing no discard prompt
      const editId = await phone.evaluate(label => window._item(label, true)!.id, resetLabel)
      const editOrig = await phone.evaluate(label => window._item(label, true)!.text, resetLabel)
      const editTextB = `${editOrig} B`
      const editTextC = `${editTextB} C`
      const editTextarea = phone.locator(`#textarea-${editId}`)
      const editSaves = () =>
        phone.evaluate(
          id =>
            ((it: any) => ({
              editing: !!it.editing,
              text: it.text,
              saved: it.savedText,
              saving: !!it.saving,
              out: (it.unackedWrites ?? []).map((w: any) => w.text),
            }))(((window as any).__items as any[]).find(it => it.id == id)),
          editId
        )
      let releaseEdit = () => {}
      const editGate = new Promise<void>(resolve => (releaseEdit = resolve))
      await phone.route(WRITES, async route => {
        if (route.request().method() == 'POST') await editGate
        await route.continue()
      })
      try {
        await nameNoScroll(resetLabel)
        await phone.keyboard.press('Enter')
        await expect(editTextarea, 'item editor opens and takes focus').toBeFocused()
        await phone.evaluate(id => {
          const ta = document.getElementById('textarea-' + id) as HTMLTextAreaElement
          ta.setSelectionRange(ta.value.length, ta.value.length)
        }, editId)
        await phone.keyboard.type(' B')
        await phone.keyboard.press('Control+s')
        await expect
          .poll(editSaves, { message: 'save of B is in flight and held at the network', timeout: 10_000 })
          .toEqual({ editing: true, text: editTextB, saved: editOrig, saving: true, out: [editTextB] })
        await phone.evaluate(id => {
          const ta = document.getElementById('textarea-' + id) as HTMLTextAreaElement
          ta.setSelectionRange(ta.value.length, ta.value.length)
        }, editId)
        await phone.keyboard.type(' C')
        await expect(editTextarea, 'editor holds newer draft C while save of B is still in flight').toHaveValue(editTextC)
        await blur(phone)
        await expect(reset, 'reset button visible with editor open and keyboard dismissed').toBeVisible()
        await waitSettled('before open-editor reset tap')
        expect(await applied(), 'exact _mindboxApplied before open-editor reset tap').toBe(resetLabel)
        await expect
          .poll(
            async () => {
              await phone.evaluate(y => document.body.scrollTo(0, y), top + 600)
              return scrollTop(phone)
            },
            { message: 'phone page scrolled below the header with open item editor' }
          )
          .toBeGreaterThan(top + 300)
        await waitSettled('scrolled below header with open item editor')
        expect(await scrollTop(phone), 'open-editor reading position stays below header immediately before reset tap').toBeGreaterThan(
          top + 300
        )
        const resetBoxEdit = (await reset.boundingBox())!
        await phone.touchscreen.tap(resetBoxEdit.x + resetBoxEdit.width / 2, resetBoxEdit.y + resetBoxEdit.height / 2)
        await expect
          .poll(() => query(phone), { message: 'reset tap with open editor clears the MindBox', timeout: 5_000 })
          .toBe('')
        await expect
          .poll(async () => Math.abs((await scrollTop(phone)) - top) <= 2, {
            message: 'reset tap with open editor scrolls the page to its top',
            timeout: 5_000,
          })
          .toBe(true)
        await waitSettled('after open-editor reset tap')
        expect(
          [
            await query(phone),
            await applied(),
            Math.abs((await scrollTop(phone)) - top) <= 2,
            await phone.evaluate(id => (window._item(id, true) as any).editing, editId),
          ],
          'settled open-editor state: box empty, exact _mindboxApplied empty, page at top, editor still open'
        ).toEqual(['', '', true, true])
        await expect(editTextarea, 'newer draft C stays intact in the open editor').toHaveValue(editTextC)
        await expect(phone.locator('.modal'), 'no discard prompt shown by reset tap').toBeHidden()
      } finally {
        releaseEdit()
        await phone.unroute(WRITES)
      }
      await expect
        .poll(editSaves, { message: 'held save of B finishes cleanly after release', timeout: 30_000 })
        .toEqual({ editing: true, text: editTextB, saved: editTextB, saving: false, out: [] })
      await phone.locator(`[data-item-id="${editId}"] .edit-menu .button.cancel`).click()
      const discardModal = phone.locator('.modal')
      await expect(discardModal, 'closing draft C asks before discarding').toContainText('Discard unsaved changes to')
      await discardModal.locator('.button.confirm').click()
      await expect(discardModal).toBeHidden()
      await expect
        .poll(() => phone.evaluate(id => (window._item(id, true) as any).editing, editId), { timeout: 5_000 })
        .toBe(false)

      // Spacer rule on the phone second row: 8 split guests need 380 px with spacer and 368 px without
      const GUESTS = '[data-key-buttons="guests"]'
      await phone.evaluate(() => {
        const mk = (name: string, fixed = false) => ({
          name,
          title: name,
          icon: 'M3 8h10',
          ...(fixed ? { fixed: true } : {}),
          press: () => {},
        })
        ;(window as any)._key_buttons_guests = {
          buttons: [
            mk('bell'),
            mk('history'),
            mk('agent'),
            mk('done'),
            mk('snooze'),
            mk('cancel'),
            mk('up', true),
            mk('down', true),
          ],
        }
        ;(window as any)._key_buttons.guest()
      })
      const readGap = () =>
        phone.evaluate(
          ([resetSel, guestsSel]) => {
            const r = document.querySelector(resetSel)!.getBoundingClientRect()
            const g = document.querySelector(guestsSel) as HTMLElement
            const gr = g.getBoundingClientRect()
            return {
              cls: g.className,
              gap: Math.round(gr.left - r.right),
              visibleGuests: [...g.children].filter(c => !(c as HTMLElement).hidden).length,
            }
          },
          [RESET, GUESTS] as const
        )
      // At 390 px: 380 <= 390 -> group spacer (18 px) shown
      await expect.poll(readGap, { message: '390 px keeps 18 px spacer after reset', timeout: 3_000 }).toEqual({
        cls: 'key-buttons-guests floor touch spaced',
        gap: LOOK.group,
        visibleGuests: 8,
      })
      // At 375 px: 368 <= 375 < 380 -> spacer dropped to 6 px while all 8 guests stay visible
      await phone.setViewportSize({ width: 375, height: 844 })
      await expect.poll(readGap, { message: '375 px drops spacer to 6 px while keeping all 8 guests', timeout: 3_000 }).toEqual({
        cls: 'key-buttons-guests floor touch beside',
        gap: LOOK.gap,
        visibleGuests: 8,
      })
      await phone.setViewportSize(PHONE.viewport)
      await phone.evaluate(() => {
        ;(window as any)._key_buttons_guests = { buttons: [] }
        ;(window as any)._key_buttons.guest()
        delete (window as any)._key_buttons_guests
      })
      await expect(phone.locator(GUESTS)).toBeHidden()
      await expect(reset).toBeVisible()

      // On-screen keyboard up hides the reset button; closing the keyboard restores it
      await phone.locator('.header .backdrop').first().click()
      await expect(phone.locator('#textarea-mindbox')).toBeFocused()
      await keyboard(phone, 'up')
      await expect(reset, 'keyboard up hides reset button').toBeHidden()
      await keyboard(phone, 'down')
      await blur(phone)
      await expect(reset, 'keyboard down restores reset button').toBeVisible()
    } finally {
      await phoneCtx.close()
    }
    expect(errors).toEqual([])
  } finally {
    await page
      .evaluate(
        ([label, disposeKeyButtons]) => {
          delete (window as any)._key_buttons_guests
          window._item(label, true)?.delete(false)
          if (disposeKeyButtons) {
            ;(window as any)._key_buttons?.dispose?.()
            window._item('#key_buttons', true)?.delete(false)
          }
        },
        [resetLabel, installedKeyButtons] as const
      )
      .catch(() => {})
    for (const id of createdIds) {
      try {
        await firestore().collection('items').doc(id).delete()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server cleanup deletes every item created by this row').toBe(0)
})

test.describe('wide touch single-row bar', () => {
  // Seven rows sharing one booted touch page; each restores clean state in finally.
  const PILL = '[data-key-buttons="pill"]'
  const PILL_LABEL = '.key-buttons-pill-label'
  const GUESTS = '[data-key-buttons="guests"]'
  const WIDE_A = '#e2e_wide_a'
  const WIDE_B = '#e2e_wide_b'
  const WIDE_LONG = '#e2e_wide_voice_long_project_path/sub/7/0/2'

  type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number }
  type BarSnap = {
    vw: number
    vh: number
    kb: { bg_mode: string | null; guest_floor: number; pill_height: number; pill_on: boolean }
    cls: { bg: string[]; reset: string[]; guests: string[]; pill: string[] }
    reload: Box | null
    pill: Box | null
    pillLabel: Box | null
    pillFits: boolean
    reset: Box | null
    sparkle: Box | null
    guests: { name: string; box: Box }[]
    keys: { name: string; box: Box }[]
    bgPane: Box | null
    bgFloor: Box | null
    panel: Box | null
    sheet: Box | null
    sheetTrim: string
  }

  let setupCtx: BrowserContext
  let setupPage: Page
  let phoneCtx: BrowserContext
  let phone: Page
  let LOOK: Look
  let floorRow = 44
  let createdIds: string[] = []
  let beforeIds: Set<string> | undefined
  let installed = new Set<string>()
  let pageErrors: string[] = []

  const readBar = (): Promise<BarSnap> =>
    phone.evaluate(
      ([barSel, reloadSel, resetSel, guestsSel, pillSel, labelSel, bgSel]) => {
        const q = (s: string) => document.querySelector(s) as HTMLElement | null
        const box = (el: Element | null): Box | null => {
          if (!el) return null
          const h = el as HTMLElement
          const r = h.getBoundingClientRect()
          if (h.hidden || getComputedStyle(h).display === 'none' || r.width === 0 || r.height === 0) return null
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
        const cls = (el: HTMLElement | null) => (el?.className ?? '').split(/\s+/).filter(Boolean)
        const collect = (parent: HTMLElement | null, key: 'guest' | 'key') =>
          parent
            ? [...parent.children]
                .map(b => ({ name: (b as HTMLElement).dataset[key] ?? '', box: box(b) }))
                .filter((x): x is { name: string; box: Box } => x.box !== null)
            : []
        const kb = (window as any)._key_buttons
        const [bg, reset, guestsEl, pillEl, barEl] = [q(bgSel), q(resetSel), q(guestsSel), q(pillSel), q(barSel)]
        return {
          vw: window.innerWidth,
          vh: window.innerHeight,
          kb: { bg_mode: kb?.bg_mode ?? null, guest_floor: kb?.guest_floor ?? 0, pill_height: kb?.pill_height ?? 0, pill_on: !!kb?.pill_on },
          cls: { bg: cls(bg), reset: cls(reset), guests: cls(guestsEl), pill: cls(pillEl) },
          reload: box(q(reloadSel)),
          pill: box(pillEl),
          pillLabel: box(q(labelSel)),
          pillFits: pillEl ? pillEl.scrollWidth <= pillEl.clientWidth : false,
          reset: box(reset),
          sparkle: box(q('body > .vault-sparkle')),
          guests: collect(guestsEl, 'guest'),
          keys: collect(barEl, 'key'),
          bgPane: box(q('.key-buttons-bg-pane')),
          bgFloor: box(q('.key-buttons-bg-floor')),
          panel: box(q('.talker-panel')),
          sheet: box(q('.talker-sheet')),
          sheetTrim: getComputedStyle(document.documentElement).getPropertyValue('--key-buttons-sheet-trim').trim(),
        }
      },
      [BAR, RELOAD, RESET, GUESTS, PILL, PILL_LABEL, BACKDROP] as const
    )

  const guestNames = (s: BarSnap) => s.guests.map(g => g.name).sort()

  const checkBar = async (check: (s: BarSnap) => void): Promise<BarSnap> => {
    let last!: BarSnap
    await expect(async () => {
      last = await readBar()
      check(last)
    }).toPass({ timeout: 5_000, intervals: [50, 100, 200] })
    return last
  }

  const resizeCheck = async (width: number, height: number, check: (s: BarSnap) => void = () => {}): Promise<BarSnap> => {
    await phone.setViewportSize({ width, height })
    return checkBar(s => {
      expect([s.vw, s.vh], `viewport ${width}x${height}`).toEqual([width, height])
      check(s)
    })
  }

  const clearBox = async (expectedGuests?: number) => {
    await blur(phone)
    await phone.evaluate(() => void (window as any).MindBox.set(''))
    await expect.poll(() => query(phone), { message: 'MindBox cleared', timeout: 5_000 }).toBe('')
    await blur(phone)
    if (expectedGuests != null) await checkBar(s => expect(s.guests.length, 'guest count restored after clear').toBe(expectedGuests))
  }

  const tapCenter = async (sel: string) => {
    const b = (await phone.locator(sel).boundingBox())!
    await phone.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2)
  }

  const closePanelIfOpen = async () => {
    const isOpen = await phone.evaluate(() => !!(window as any)._talker?.state?.open)
    if (!isOpen) return
    const isFolded = await phone.evaluate(() => !!(window as any)._talker?.folded)
    if (isFolded) {
      await tapCenter(PILL)
      await expect(phone.locator('.talker-panel')).toBeVisible({ timeout: 5_000 })
    }
    const closeBtn = phone.locator('.talker-close')
    if (await closeBtn.isVisible()) {
      await tapCenter('.talker-close')
    } else {
      await phone.evaluate(() => {
        const t = (window as any)._talker
        if (!t) return
        t.state = { ...t.state, open: false, phase: 'idle', draft: '', quote: '', status: '', readStage: '', readHint: '' }
        t.sync?.()
      })
    }
    await checkBar(s => {
      expect([s.panel, s.sheet, s.kb.pill_on], 'voice panel closed').toEqual([null, null, false])
    })
    await expect.poll(() => phone.evaluate(() => !!(window as any)._talker?.state?.open), { timeout: 5_000 }).toBe(false)
  }

  // Pins rules (one row, thumb size, reload alone at lower-left, pill between reload and rest,
  // zero overlaps including sparkle, inside viewport), never hard-coded coordinates or reset/guest order.
  const assertOneRow = (snap: BarSnap, ctx: string, expectedGuests?: string[]) => {
    expect(snap.kb.bg_mode, `${ctx}: mobile backdrop mode`).toBe('mobile')
    expect(snap.kb.pill_height, `${ctx}: reported bar height is one floor`).toBe(floorRow)
    expect(snap.bgPane, `${ctx}: glass pane visible`).not.toBeNull()
    expect(Math.round(snap.bgPane!.height), `${ctx}: glass pane is one floor tall`).toBe(floorRow)
    expect(snap.bgFloor, `${ctx}: no second-floor glass`).toBeNull()
    expect(snap.cls.bg, `${ctx}: backdrop has no floor class`).not.toContain('floor')
    expect(snap.cls.guests, `${ctx}: guests has no floor class`).not.toContain('floor')
    expect(snap.cls.reset, `${ctx}: reset carries inline class`).toContain('inline')

    expect(snap.reload, `${ctx}: reload visible`).not.toBeNull()
    expect(snap.pill, `${ctx}: pill visible`).not.toBeNull()
    expect(snap.reset, `${ctx}: reset visible`).not.toBeNull()
    expect(snap.sparkle, `${ctx}: sparkle visible`).not.toBeNull()
    if (expectedGuests) expect(guestNames(snap), `${ctx}: all baseline guests survive`).toEqual(expectedGuests)
    expect(snap.guests.length, `${ctx}: todoer guests visible`).toBeGreaterThanOrEqual(2)
    expect(snap.keys.length, `${ctx}: all 7 keys visible`).toBe(NAMES.length)

    const [reload, pill, reset, sparkle] = [snap.reload!, snap.pill!, snap.reset!, snap.sparkle!]
    const all: { label: string; box: Box; isPill?: boolean }[] = [
      { label: 'reload', box: reload },
      { label: 'pill', box: pill, isPill: true },
      { label: 'reset', box: reset },
      ...snap.guests.map(g => ({ label: `guest:${g.name}`, box: g.box })),
      ...snap.keys.map(k => ({ label: `key:${k.name}`, box: k.box })),
      { label: 'sparkle', box: sparkle },
    ]

    expect(reload.left, `${ctx}: reload at lower-left corner`).toBeLessThanOrEqual(20)
    expect(Math.round(snap.vh - reload.bottom), `${ctx}: reload on bottom row`).toBe(LOOK.bottom)
    for (const c of all) {
      expect(Math.abs(c.box.top - reload.top), `${ctx}: ${c.label} shares top with row`).toBeLessThanOrEqual(1)
      expect(Math.abs(c.box.bottom - reload.bottom), `${ctx}: ${c.label} shares bottom with row`).toBeLessThanOrEqual(1)
      expect(Math.round(c.box.height), `${ctx}: ${c.label} thumb height`).toBe(LOOK.size)
      if (!c.isPill) expect(Math.round(c.box.width), `${ctx}: ${c.label} thumb width`).toBe(LOOK.size)
      else expect(Math.round(c.box.width), `${ctx}: pill at least one button wide`).toBeGreaterThanOrEqual(LOOK.size)
      expect(c.box.left >= 0 && c.box.right <= snap.vw && c.box.top >= 0 && c.box.bottom <= snap.vh, `${ctx}: ${c.label} inside viewport`).toBe(true)
    }

    const keysLeft = Math.min(...snap.keys.map(k => k.box.left))
    for (const rightSide of [reset, ...snap.guests.map(g => g.box)]) {
      expect(rightSide.left, `${ctx}: reset/guest right of pill`).toBeGreaterThan(pill.right)
      expect(rightSide.right, `${ctx}: reset/guest left of 7 keys`).toBeLessThan(keysLeft)
    }

    const sorted = [...all].sort((a, b) => a.box.left - b.box.left)
    expect(sorted[0].label, `${ctx}: reload is leftmost`).toBe('reload')
    expect(sorted[1].label, `${ctx}: pill is immediately after reload`).toBe('pill')
    expect(sorted[sorted.length - 1].label, `${ctx}: sparkle is rightmost`).toBe('sparkle')
    for (let i = 0; i < sorted.length - 1; i++) {
      expect(sorted[i].box.right, `${ctx}: ${sorted[i].label} does not overlap ${sorted[i + 1].label}`).toBeLessThanOrEqual(sorted[i + 1].box.left)
    }
  }

  const assertTwoFloors = (snap: BarSnap, ctx: string, expectedGuests?: string[]) => {
    expect(snap.kb.bg_mode, `${ctx}: mobile backdrop mode`).toBe('mobile')
    expect(snap.kb.pill_height, `${ctx}: reported bar height is two floors`).toBe(2 * floorRow)
    expect(snap.bgPane, `${ctx}: glass pane visible`).not.toBeNull()
    expect(Math.round(snap.bgPane!.height), `${ctx}: glass pane is two floors tall`).toBe(2 * floorRow)
    expect(snap.bgFloor, `${ctx}: second-floor glass visible`).not.toBeNull()
    expect(snap.cls.bg, `${ctx}: backdrop has floor class`).toContain('floor')
    expect(snap.cls.reset, `${ctx}: reset has no stale inline class`).not.toContain('inline')
    expect(snap.cls.guests, `${ctx}: guests has floor class`).toContain('floor')
    expect([snap.reset, snap.pill, snap.reload, snap.sparkle].every(Boolean), `${ctx}: core controls visible`).toBe(true)
    if (expectedGuests) expect(guestNames(snap), `${ctx}: all baseline guests survive on floor 2`).toEqual(expectedGuests)
    expect(snap.guests.length, `${ctx}: guests visible on floor 2`).toBeGreaterThanOrEqual(2)
    expect(Math.round(snap.vh - snap.reset!.bottom), `${ctx}: reset on floor 2`).toBe(LOOK.size + 3 * LOOK.bottom)
    for (const g of snap.guests) expect(Math.round(snap.vh - g.box.bottom), `${ctx}: guest ${g.name} on floor 2`).toBe(LOOK.size + 3 * LOOK.bottom)
    expect(Math.round(snap.vh - snap.pill!.bottom), `${ctx}: pill on floor 1`).toBe(LOOK.bottom)
    expect(snap.pill!.left, `${ctx}: pill right of reload`).toBeGreaterThan(snap.reload!.right)
    expect(snap.pill!.right, `${ctx}: pill left of 7 keys`).toBeLessThan(Math.min(...snap.keys.map(k => k.box.left)))
    expect(Math.max(...snap.keys.map(k => k.box.right)), `${ctx}: 7 keys do not overlap sparkle`).toBeLessThanOrEqual(snap.sparkle!.left)
  }

  const assertDocked = (snap: BarSnap, expectedBarH: number, ctx: string) => {
    expect(snap.panel, `${ctx}: docked panel visible`).not.toBeNull()
    expect(snap.sheet, `${ctx}: unified sheet visible`).not.toBeNull()
    expect(Math.abs(snap.panel!.bottom - (snap.vh - expectedBarH)), `${ctx}: panel bottom meets bar top`).toBeLessThanOrEqual(1)
    expect(Math.abs(snap.sheet!.top - snap.panel!.top), `${ctx}: sheet top meets panel top`).toBeLessThanOrEqual(1)
    expect(Math.abs(snap.sheet!.bottom - snap.vh), `${ctx}: sheet reaches viewport bottom`).toBeLessThanOrEqual(1)
    expect(snap.sheetTrim, `${ctx}: bar yields glass to sheet`).toBe('0px')
  }

  test.beforeAll(async ({ browser }) => {
    createdIds = []
    beforeIds = undefined
    pageErrors = []
    installed = new Set()

    setupCtx = await browser.newContext()
    setupPage = await setupCtx.newPage()
    await loadAdmin(setupPage)
    beforeIds = new Set(await setupPage.evaluate(() => window.__items.map(i => i.savedId).filter((id): id is string => !!id)))

    for (const item of ['key_buttons', 'todoer', 'talker'] as const) {
      if (!(await setupPage.evaluate(t => !!window._item(`#${t}`, true), item))) {
        expect(await install(setupPage, item), `/_install ${item}`).toBeNull()
        await waitWritesSettled(setupPage, `#${item}`)
        installed.add(item)
      }
    }
    await expect.poll(() => setupPage.evaluate(() => window.__items.every(i => i.savedId && !i.saving)), { timeout: 60_000 }).toBe(true)

    await setupPage.reload({ timeout: 60_000 })
    await waitForApp(setupPage)
    await setupPage.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => setupPage.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)

    const tallLines = Array.from({ length: 40 }, (_, i) => `- wide line ${i + 1}`).join('\n')
    await setupPage.evaluate(
      ([a, b, longName, lines]) => {
        window._create(`${a}\n#todo First wide touch fixture\n\n${lines}`, { command: false, edit: false, save: true })
        window._create(`${b}\n#todo Second wide touch fixture`, { command: false, edit: false, save: true })
        window._create(`${longName}\nLong destination fixture for wide voice row`, { command: false, edit: false, save: true })
      },
      [WIDE_A, WIDE_B, WIDE_LONG, tallLines] as const
    )
    await expect.poll(() => setupPage.evaluate(() => window.__items.every(i => i.savedId && !i.saving)), { timeout: 60_000 }).toBe(true)
    createdIds = await setupPage.evaluate(
      existing => window.__items.map(i => i.savedId).filter((id): id is string => !!id && !existing.includes(id)),
      [...beforeIds]
    )

    phoneCtx = await browser.newContext({ ...PHONE, viewport: { width: 910, height: 420 } })
    phone = await phoneCtx.newPage()
    phone.on('pageerror', err => void pageErrors.push(err.message))
    await loadAdmin(phone)
    expect(await phone.evaluate(() => window._scroller_mode), 'fresh touch context uses body layout').toBe('body')
    await expect.poll(() => phone.evaluate(() => (window as any)._key_buttons?.disposed === false), { timeout: 15_000 }).toBe(true)
    await expect(phone.locator('.todoer-widget').first()).toBeVisible({ timeout: 15_000 })
    await expect(phone.locator(PILL)).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => phone.locator(`${GUESTS} > button`).count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    LOOK = await phone.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK'))
    floorRow = LOOK.size + 2 * LOOK.bottom

    // Touch-sized .vault-sparkle stand-in (vault.md @media (pointer: coarse): centred on SPARKLE at LOOK.size)
    const touchGrow = (LOOK.size - SPARKLE[2]) / 2
    await phone.evaluate(
      ([r, b, s]) => {
        const el = document.createElement('button')
        el.type = 'button'
        el.className = 'vault-sparkle'
        el.style.cssText = `position:fixed;right:${r}px;bottom:${b}px;z-index:90;display:flex;align-items:center;justify-content:center;width:${s}px;height:${s}px;margin:0;padding:0;border:0;border-radius:50%;cursor:pointer;touch-action:manipulation`
        document.body.appendChild(el)
      },
      [SPARKLE[0] - touchGrow, SPARKLE[1] - touchGrow, LOOK.size] as const
    )
  })

  test.afterAll(async () => {
    let cleanupRefusals = 0
    try {
      await phoneCtx?.close()
      if (beforeIds !== undefined && setupPage && !setupPage.isClosed()) {
        const extraIds = await setupPage
          .evaluate(
            existing => window.__items.map(i => i.savedId).filter((id): id is string => !!id && !existing.includes(id)),
            [...beforeIds]
          )
          .catch(() => [] as string[])
        for (const id of extraIds) if (!createdIds.includes(id)) createdIds.push(id)
        await setupPage
          .evaluate(
            ([ids, dropKb, dropTalker, dropTodoer]) => {
              if (dropTalker) (window as any)._talker?.dispose?.()
              if (dropKb) (window as any)._key_buttons?.dispose?.()
              if (dropTodoer) delete (window as any)._key_buttons_guests
              for (const id of ids) window._item(id, true)?.delete(false)
            },
            [createdIds, installed.has('key_buttons'), installed.has('talker'), installed.has('todoer')] as const
          )
          .catch(() => {})
      }
    } finally {
      await setupCtx?.close()
    }
    if (beforeIds !== undefined) {
      for (const id of createdIds) {
        try {
          await firestore().collection('items').doc(id).delete()
        } catch {
          cleanupRefusals++
        }
      }
      expect(cleanupRefusals, 'server cleanup deletes every item created by wide touch rows').toBe(0)
    }
  })

  // Row 1: 910x420 single row + exact fit round pill + 1 px below two floors (old rows 1 + 2)
  test('wide touch (1): 910x420 stands in one row with stretched pill and sparkle clearance, exact fit shrinks pill round, and 1 px below restores two floors', async () => {
    try {
      await closePanelIfOpen()
      await clearBox()
      const wide = await resizeCheck(910, 420, s => {
        assertOneRow(s, '910x420 small guests')
        expect(s.pill!.width, 'pill stretches wider than one button').toBeGreaterThan(LOOK.size)
        expect(s.pillFits, 'pill label fits without clipping').toBe(true)
      })
      await expect(phone.locator(PILL_LABEL), 'pill label visible').toBeVisible()

      const baseGuests = guestNames(wide)
      const exactFitW = wide.vw - (Math.round(wide.pill!.width) - LOOK.size)

      await resizeCheck(exactFitW, 420, s => {
        assertOneRow(s, `exact fit ${exactFitW}x420`, baseGuests)
        expect(Math.round(s.pill!.width), 'at exact fit width pill shrinks to one button').toBe(LOOK.size)
        expect(Math.round(s.pill!.height), 'pill stays thumb height (round)').toBe(LOOK.size)
      })
      await expect(phone.locator(PILL_LABEL), 'round pill hides label').toBeHidden()

      await resizeCheck(exactFitW - 1, 420, s => {
        assertTwoFloors(s, `1 px below fit (${exactFitW - 1}x420)`, baseGuests)
        expect(s.pill!.width, 'on two floors pill stretches again on floor 1').toBeGreaterThan(LOOK.size)
      })
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await resizeCheck(910, 420)
    }
  })

  // Row 2: selected todo at 910x420 + tablet 1024x768 + crossing fit limit without reload (old rows 4 + 5 + 9)
  test('wide touch (2): todo selection stays one row at 910x420 and tablet 1024x768, and crossing the fit limit flips cleanly without reload', async () => {
    let smallCount: number | undefined
    try {
      await closePanelIfOpen()
      await clearBox()
      const small910 = await resizeCheck(910, 420, s => {
        expect(s.pill, 'pill visible at 910x420').not.toBeNull()
        expect(s.guests.length, 'small guests visible at 910x420').toBeGreaterThanOrEqual(2)
      })
      const smallGuests = guestNames(small910)
      smallCount = smallGuests.length
      const smallPillW = small910.pill!.width

      await name(phone, WIDE_A)
      const large910 = await checkBar(s => {
        expect(s.guests.length, 'larger todo guest set at 910x420').toBeGreaterThan(smallGuests.length)
        expect(guestNames(s), 'baseline guests survive selection').toEqual(expect.arrayContaining(smallGuests))
        assertOneRow(s, '910x420 todo selected')
        expect(s.pill!.width, 'pill shortens for larger guest set').toBeLessThan(smallPillW)
      })
      const largeGuests = guestNames(large910)

      await resizeCheck(1024, 768, s => {
        assertOneRow(s, 'tablet 1024x768 large guests', largeGuests)
        expect(s.pill!.width, 'tablet pill stretches wider than 910').toBeGreaterThan(large910.pill!.width)
      })
      await expect(phone.locator(PILL_LABEL), 'tablet pill label visible').toBeVisible()

      const fitSmall = 910 - (Math.round(smallPillW) - LOOK.size)
      const fitLarge = 910 - (Math.round(large910.pill!.width) - LOOK.size)
      expect(fitLarge, 'larger guest set needs wider window').toBeGreaterThan(fitSmall + 10)
      const midW = Math.floor((fitSmall + fitLarge) / 2)

      await clearBox(smallGuests.length)
      const midSmall = await resizeCheck(midW, 420, s => {
        assertOneRow(s, `midW=${midW} small guest set`, smallGuests)
        expect(s.pill!.width, 'midW pill narrower than 910').toBeLessThan(smallPillW)
      })

      await name(phone, WIDE_A)
      await checkBar(s => {
        expect(s.guests.length, `midW=${midW} large guest set loaded`).toBe(largeGuests.length)
        assertTwoFloors(s, `midW=${midW} large guest set`, largeGuests)
      })

      await clearBox(smallGuests.length)
      await checkBar(s => {
        assertOneRow(s, `midW=${midW} back to small guest set`, smallGuests)
        expect([Math.round(s.pill!.left), Math.round(s.pill!.width)], 'pill box restored').toEqual([
          Math.round(midSmall.pill!.left),
          Math.round(midSmall.pill!.width),
        ])
      })
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await clearBox(smallCount)
      await resizeCheck(910, 420)
    }
  })

  // Row 3: voice panel docking across 1/2 floors + presses in one row + glass blocking/pass-through (old rows 3 + 7)
  test('wide touch (3): voice panel docks seamlessly across 1 and 2 floors, single-row taps act on pill/guest/reset, bare glass blocks, and lower-left above row passes through', async () => {
    try {
      await closePanelIfOpen()
      await clearBox()
      const before = await resizeCheck(910, 420, s => assertOneRow(s, 'before opening panel'))
      const baseGuests = guestNames(before)
      const exactFitW = before.vw - (Math.round(before.pill!.width) - LOOK.size)

      // (a) Open docked panel on 1-row bar, resize across boundary while open, then close
      await tapCenter(PILL)
      await checkBar(s => {
        expect(s.kb.pill_on, 'pill lit while panel open').toBe(true)
        assertOneRow(s, 'panel open at 910x420', baseGuests)
        assertDocked(s, floorRow, 'panel open 1-row')
      })
      await resizeCheck(exactFitW - 1, 420, s => {
        expect(s.kb.pill_on, 'pill lit on 2-floor panel').toBe(true)
        assertTwoFloors(s, 'panel open 1 px below fit', baseGuests)
        assertDocked(s, 2 * floorRow, 'panel open 2-floor')
      })
      await resizeCheck(910, 420, s => {
        expect(s.kb.pill_on, 'pill lit back at 910x420').toBe(true)
        assertOneRow(s, 'panel open back at 910x420', baseGuests)
        assertDocked(s, floorRow, 'panel open back 1-row')
      })
      await tapCenter(PILL)
      await checkBar(s => {
        expect([s.panel, s.sheet, s.kb.pill_on], 'panel folded cleanly').toEqual([null, null, false])
        assertOneRow(s, 'after folding panel', baseGuests)
        expect(Math.round(s.pill!.width), 'pill width restored after fold').toBe(Math.round(before.pill!.width))
      })
      expect(await phone.evaluate(() => [(window as any)._talker?.state?.open, (window as any)._talker?.folded]), 'fold keeps session open').toEqual([true, true])
      await tapCenter(PILL)
      await checkBar(s => {
        expect(s.kb.pill_on, 'pill restores panel').toBe(true)
        assertDocked(s, floorRow, 'restored docked panel')
      })
      await tapCenter('.talker-close')
      await checkBar(s => {
        expect([s.panel, s.sheet, s.kb.pill_on], 'explicit Close closes cleanly').toEqual([null, null, false])
        assertOneRow(s, 'after closing panel', baseGuests)
      })
      await expect(phone.locator(PILL_LABEL), 'pill label still visible').toBeVisible()

      // (b) Guest button (down) selects a listed todo
      await tapCenter(`${GUESTS} > button[data-guest="down"]`)
      await expect.poll(() => query(phone), { message: 'guest down selects a todo', timeout: 5_000 }).not.toBe('')
      await expect(phone.locator('.container.target').first(), 'selected todo target visible').toBeVisible({ timeout: 5_000 })

      // (c) Inline reset clears query and scrolls back to header top
      await name(phone, WIDE_A)
      const top = await headerTop(phone)
      await expect
        .poll(async () => {
          await phone.evaluate(y => document.body.scrollTo(0, y), top + 500)
          return scrollTop(phone)
        })
        .toBeGreaterThan(top + 250)
      await tapCenter(RESET)
      await expect.poll(() => query(phone), { message: 'inline reset clears MindBox', timeout: 5_000 }).toBe('')
      await expect.poll(async () => Math.abs((await scrollTop(phone)) - top) <= 2, { message: 'inline reset scrolls to top', timeout: 5_000 }).toBe(true)

      // (d) Bare glass tap between reload and pill is blocked; tap at lower-left above row reaches page beneath
      const fresh = await checkBar(s => assertOneRow(s, '910x420 before glass taps', baseGuests))
      const gapX = Math.round((fresh.reload!.right + fresh.pill!.left) / 2)
      const gapY = Math.round((fresh.reload!.top + fresh.reload!.bottom) / 2)
      const aboveX = Math.round((fresh.reload!.left + fresh.reload!.right) / 2)
      const aboveY = Math.round(fresh.vh - floorRow - LOOK.size / 2 - LOOK.bottom)
      await phone.evaluate(() => {
        ;(window as any).__wb2b_under_clicks = 0
        const btn = Object.assign(document.createElement('button'), { id: 'wb2b-under-probe', type: 'button' })
        btn.style.cssText = 'position:fixed;left:0;bottom:0;width:220px;height:110px;z-index:1;margin:0;padding:0;border:0;background:transparent'
        btn.addEventListener('click', () => void (window as any).__wb2b_under_clicks++)
        document.body.appendChild(btn)
      })
      try {
        expect(await phone.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id ?? null, [aboveX, aboveY] as const), 'above row hits page').toBe('wb2b-under-probe')
        await phone.touchscreen.tap(gapX, gapY)
        await phone.touchscreen.tap(aboveX, aboveY)
        await expect.poll(() => phone.evaluate(() => (window as any).__wb2b_under_clicks), { timeout: 3_000 }).toBe(1)
        await expect(phone.locator('.talker-panel'), 'bare glass tap did not open panel').toBeHidden()
      } finally {
        await phone.evaluate(() => {
          document.getElementById('wb2b-under-probe')?.remove()
          delete (window as any).__wb2b_under_clicks
        })
      }
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await closePanelIfOpen()
      await clearBox()
      await resizeCheck(910, 420)
    }
  })

  // Row 4: phone rotated 390x844 -> 844x390 -> 390x844 without reload (old row 6)
  test('wide touch (4): rotating phone 390x844 -> 844x390 -> 390x844 flips two floors -> one row -> identical two floors', async () => {
    const rb = (b: Box | null) => (b ? [Math.round(b.left), Math.round(b.right), Math.round(b.top), Math.round(b.bottom)] : null)
    const stateOf = (s: BarSnap) => ({
      cls: s.cls,
      pill_height: s.kb.pill_height,
      guest_floor: s.kb.guest_floor,
      reload: rb(s.reload),
      pill: rb(s.pill),
      pillLabelVisible: s.pillLabel !== null,
      reset: rb(s.reset),
      guests: s.guests.map(g => [g.name, rb(g.box)]),
      keys: s.keys.map(k => [k.name, rb(k.box)]),
    })
    try {
      await closePanelIfOpen()
      await clearBox()
      const upright1 = await resizeCheck(390, 844, s => {
        assertTwoFloors(s, 'upright 390x844 first')
        expect(Math.round(s.pill!.width), 'upright 390 pill is round').toBe(LOOK.size)
      })
      const baseGuests = guestNames(upright1)

      await resizeCheck(844, 390, s => {
        assertOneRow(s, 'sideways 844x390', baseGuests)
        expect(s.pill!.width, 'sideways 844 pill stretches').toBeGreaterThan(LOOK.size)
      })
      await expect(phone.locator(PILL_LABEL), 'sideways 844 pill label visible').toBeVisible()

      await resizeCheck(390, 844, s => {
        assertTwoFloors(s, 'upright 390x844 restored', baseGuests)
        expect(stateOf(s), 'upright state restored identically after rotation').toEqual(stateOf(upright1))
      })
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await resizeCheck(910, 420)
    }
  })

  // Row 5: keyboard up and down on wide touch window (old row 8)
  test('wide touch (5): on-screen keyboard up on wide touch hides the one row and shows keyboard row; closing restores one row', async () => {
    try {
      await closePanelIfOpen()
      await clearBox()
      const before = await resizeCheck(910, 420, s => assertOneRow(s, '910x420 before keyboard'))
      const baseGuests = guestNames(before)

      await phone.evaluate(() => void delete (window as any).__kept)
      await phone.locator('.header .backdrop').first().click()
      await expect(phone.locator('#textarea-mindbox')).toBeFocused()
      const [viewH] = await keyboard(phone, 'up')

      for (const sel of [BAR, RELOAD, RESET, GUESTS, PILL, BACKDROP]) {
        await expect(phone.locator(sel), `${sel} hidden while keyboard is up`).toBeHidden()
      }
      await expect(phone.locator(ABOVE), 'keyboard row shown above keyboard').toBeVisible()
      const kbdLook = await rowLook(phone, ABOVE)
      expect(kbdLook.names, 'wide touch MindBox keyboard row shows Clear and Create pair').toEqual(ABOVE_MINDBOX_NAMES)
      expect(Math.round(kbdLook.bottom), 'keyboard row sits above simulated keyboard').toBe(viewH - LOOK.above)
      expect(Math.round(910 - kbdLook.right), 'keyboard row right edge unchanged').toBe(LOOK.edge)

      await keyboard(phone, 'down')
      await blur(phone)
      await expect(phone.locator(ABOVE), 'keyboard row hidden once keyboard closes').toBeHidden()
      await checkBar(s => assertOneRow(s, '910x420 after keyboard closes', baseGuests))
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await keyboard(phone, 'down').catch(() => {})
      await blur(phone).catch(() => {})
      await phone.evaluate(() => void delete (window as any).__kept)
    }
  })

  // Row 6: wide docked 46 px voice row across cutoffs (651/652/669/760/867/951/390), every action set with long content, real hit boxes, no clipping, and folded 44/88 toolbar
  test('wide touch (6): wide docked voice row fits in 46 px across cutoffs and every action set with 46 px hit targets and no clipping, and folded pill tracks 44/88 bars and marks', async () => {
    type BtnBox = {
      kind: string
      id: string
      cls: string[]
      aria: string | null
      pressed: string | null
      box: Box
      face: Box | null
      lblVisible: boolean
      icVisible: boolean
    }
    type PanelSnap = {
      vw: number
      vh: number
      cls: string[]
      panel: Box | null
      sheet: Box | null
      head: Box | null
      phase: { text: string; box: Box | null; cls: string[]; scrollW: number; clientW: number }
      target: { text: string; box: Box | null; cls: string[]; title: string | null; scrollW: number; clientW: number }
      status: {
        hidden: boolean
        box: Box | null
        cls: string[]
        aria: string | null
        l2Text: string
        l2BodyCls: string[]
        chevBox: Box | null
        quoteBox: Box | null
      }
      buttons: BtnBox[]
      switches: Record<string, Box>
      pill: {
        cls: string[]
        mark: string | null
        aria: string | null
        pressed: string | null
        hasRec: boolean
        hasWaitPath: boolean
        hasDraft: boolean
        hasCue: boolean
      }
    }
    const readPanel = (): Promise<PanelSnap> =>
      phone.evaluate(() => {
        const box = (el: Element | null): Box | null => {
          if (!el) return null
          const h = el as HTMLElement
          const r = h.getBoundingClientRect()
          if (h.hidden || getComputedStyle(h).display === 'none' || r.width === 0 || r.height === 0) return null
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
        const cls = (el: Element | null) => ((el as HTMLElement | null)?.className ?? '').split(/\s+/).filter(Boolean)
        const panel = document.querySelector('.talker-panel') as HTMLElement | null
        const sheet = document.querySelector('.talker-sheet') as HTMLElement | null
        const head = panel?.querySelector('.talker-head') as HTMLElement | null
        const phase = panel?.querySelector('.talker-phase') as HTMLElement | null
        const target = panel?.querySelector('.talker-target') as HTMLElement | null
        const status = panel?.querySelector('.talker-status') as HTMLElement | null
        const l2Body = status?.querySelector('.talker-l2-body') as HTMLElement | null
        const chev = status?.querySelector('.talker-chev') as HTMLElement | null
        const l2Quote = status?.querySelector('.talker-l2-quote') as HTMLElement | null
        const btns: BtnBox[] = []
        const switches: Record<string, Box> = {}
        if (panel && !panel.hidden) {
          for (const b of panel.querySelectorAll('button')) {
            const bb = box(b)
            if (!bb) continue
            const faceEl = b.querySelector('.talker-face')
            const lblEl = b.querySelector('.talker-lbl')
            const icEl = b.querySelector('.talker-ic')
            const sw = (b as HTMLElement).dataset.talkerSwitch
            const act = (b as HTMLElement).dataset.talkerAction
            const place = (b as HTMLElement).dataset.talkerPlace
            const id = sw || act || (place === 'options' ? 'keys' : place === 'head' ? 'close' : '')
            if (sw) switches[sw] = bb
            btns.push({
              kind: sw ? 'switch' : place === 'head' ? 'close' : place === 'options' ? 'keys' : 'action',
              id,
              cls: cls(b),
              aria: b.getAttribute('aria-label'),
              pressed: b.getAttribute('aria-pressed'),
              box: bb,
              face: box(faceEl),
              lblVisible: !!box(lblEl),
              icVisible: !!box(icEl),
            })
          }
        }
        const pill = document.querySelector('[data-key-buttons="pill"]') as HTMLElement | null
        return {
          vw: window.innerWidth,
          vh: window.innerHeight,
          cls: cls(panel),
          panel: box(panel),
          sheet: box(sheet),
          head: box(head),
          phase: {
            text: phase?.textContent ?? '',
            box: box(phase),
            cls: cls(phase),
            scrollW: phase?.scrollWidth ?? 0,
            clientW: phase?.clientWidth ?? 0,
          },
          target: {
            text: target?.textContent ?? '',
            box: box(target),
            cls: cls(target),
            title: target?.getAttribute('title') ?? null,
            scrollW: target?.scrollWidth ?? 0,
            clientW: target?.clientWidth ?? 0,
          },
          status: {
            hidden: status ? !!status.hidden : true,
            box: box(status),
            cls: cls(status),
            aria: status?.getAttribute('aria-label') ?? null,
            l2Text: l2Body?.textContent ?? '',
            l2BodyCls: cls(l2Body),
            chevBox: box(chev),
            quoteBox: box(l2Quote),
          },
          buttons: btns,
          switches,
          pill: {
            cls: cls(pill),
            mark: pill?.dataset.mark ?? null,
            aria: pill?.getAttribute('aria-label') ?? null,
            pressed: pill?.getAttribute('aria-pressed') ?? null,
            hasRec: !!pill?.querySelector('.key-buttons-pill-rec'),
            hasWaitPath: !!pill?.classList.contains('fill') && !!pill?.querySelector('svg path'),
            hasDraft: !!pill?.querySelector('.key-buttons-pill-draft'),
            hasCue: !!pill?.querySelector('.key-buttons-pill-cue'),
          },
        }
      })

    const assertWideRow = (
      p: PanelSnap,
      ctx: string,
      expectedBarH: number,
      order: 'ordinary' | 'waiting' = 'ordinary'
    ) => {
      expect(p.cls, `${ctx}: has docked & wide`).toEqual(expect.arrayContaining(['docked', 'wide']))
      if (order === 'waiting') expect(p.cls, `${ctx}: has waiting class`).toContain('waiting')
      else expect(p.cls, `${ctx}: has no waiting class`).not.toContain('waiting')
      expect(p.panel, `${ctx}: panel visible`).not.toBeNull()
      expect(p.sheet, `${ctx}: sheet visible`).not.toBeNull()
      expect(Math.round(p.panel!.height), `${ctx}: one row of 46 px`).toBe(46)
      expect(Math.abs(p.panel!.bottom - (p.vh - expectedBarH)), `${ctx}: panel sits on bar`).toBeLessThanOrEqual(1)
      expect(Math.abs(p.sheet!.top - p.panel!.top), `${ctx}: sheet top meets panel top`).toBeLessThanOrEqual(1)
      expect(Math.abs(p.sheet!.bottom - p.vh), `${ctx}: sheet reaches bottom`).toBeLessThanOrEqual(1)
      expect(p.target.box, `${ctx}: destination visible`).not.toBeNull()
      expect(p.target.box!.left >= 0 && p.target.box!.right <= p.vw, `${ctx}: destination inside viewport`).toBe(true)
      const sorted = [...p.buttons].sort((a, b) => a.box.left - b.box.left)
      for (const b of sorted) {
        expect(Math.round(b.box.height), `${ctx}: ${b.id} hit height is 46 px`).toBeGreaterThanOrEqual(46)
        expect(b.face, `${ctx}: ${b.id} face visible`).not.toBeNull()
        expect(Math.round(b.face!.height), `${ctx}: ${b.id} face height is 32 px`).toBe(32)
        expect(b.box.left >= 0 && b.box.right <= p.vw + 0.5, `${ctx}: ${b.id} inside viewport`).toBe(true)
        expect(b.box.top >= p.panel!.top - 1 && b.box.bottom <= p.panel!.bottom + 1, `${ctx}: ${b.id} inside row`).toBe(true)
        expect(b.aria && b.aria.length > 0, `${ctx}: ${b.id} has aria-label`).toBe(true)
        if (b.kind === 'switch') expect(['true', 'false'], `${ctx}: ${b.id} has aria-pressed`).toContain(b.pressed)
      }
      for (let i = 0; i < sorted.length - 1; i++) {
        expect(sorted[i].box.right, `${ctx}: ${sorted[i].id} does not overlap ${sorted[i + 1].id}`).toBeLessThanOrEqual(sorted[i + 1].box.left + 0.5)
      }
      // Ordinary order: actions left of destination left of right group; waiting order: both context lines left of Stop left of right group
      const actionBoxes = sorted.filter(b => b.kind === 'action').map(b => b.box)
      const actionMin = Math.min(...actionBoxes.map(b => b.left))
      const actionMax = Math.max(...actionBoxes.map(b => b.right))
      const rightMin = Math.min(...sorted.filter(b => b.kind !== 'action').map(b => b.box.left))
      if (order === 'waiting') {
        expect(p.phase.box, `${ctx}: Waiting word visible`).not.toBeNull()
        expect(p.phase.box!.left, `${ctx}: phase inside panel`).toBeGreaterThanOrEqual(p.panel!.left - 0.5)
        expect(p.phase.box!.right, `${ctx}: phase left of destination`).toBeLessThanOrEqual(p.target.box!.left + 0.5)
        expect(p.target.box!.right, `${ctx}: destination left of Stop waiting`).toBeLessThanOrEqual(actionMin + 0.5)
        if (!p.status.hidden) {
          expect(p.status.box, `${ctx}: status visible`).not.toBeNull()
          expect(p.status.box!.left, `${ctx}: status inside panel`).toBeGreaterThanOrEqual(p.panel!.left - 0.5)
          expect(p.status.box!.right, `${ctx}: status left of Stop waiting`).toBeLessThanOrEqual(actionMin + 0.5)
          expect(p.status.box!.top, `${ctx}: status below line 1`).toBeGreaterThanOrEqual(p.target.box!.bottom - 1)
        }
        expect(actionMax, `${ctx}: Stop waiting left of right group`).toBeLessThanOrEqual(rightMin + 0.5)
      } else {
        expect(p.target.box!.left, `${ctx}: destination right of actions`).toBeGreaterThanOrEqual(actionMax - 0.5)
        expect(p.target.box!.right, `${ctx}: destination left of right group`).toBeLessThanOrEqual(rightMin + 0.5)
      }
    }

    try {
      await closePanelIfOpen()
      await clearBox()
      await name(phone, WIDE_LONG)
      // the bar has to be laid out for 669 before the pill's center is tapped: a tap on the stale,
      // wider pill landed on a guest button once in a while (the row's failures of 2026-12-18 and 19)
      await resizeCheck(669, 420, s => assertOneRow(s, 'before pill'))
      await tapCenter(PILL)
      await checkBar(s => expect(s.kb.pill_on, 'pill lit: the panel opened before the resizes').toBe(true))

      // 1. Resize across cutoff: 651 -> 652 -> 669 -> 760 -> 867 -> 951 -> 390
      await phone.setViewportSize({ width: 651, height: 420 })
      await expect(async () => {
        const p = await readPanel()
        expect(p.vw).toBe(651)
        expect(p.cls, '651 is narrow docked').not.toContain('wide')
        expect(p.panel!.height, 'narrow panel taller than 46').toBeGreaterThan(46)
        expect(Math.abs(p.sheet!.top - p.panel!.top), '651 sheet meets panel top').toBeLessThanOrEqual(1)
      }).toPass({ timeout: 5_000 })

      const idleSwitchesByW: Record<number, Record<string, Box>> = {}
      const assertSwitchesMatch = (sw: Record<string, Box>, ref: Record<string, Box>, ctx: string) => {
        for (const k of Object.keys(ref)) {
          expect(sw[k], `${ctx}: switch ${k} present`).toBeDefined()
          expect(Math.abs(sw[k].left - ref[k].left), `${ctx}: switch ${k} left unchanged`).toBeLessThanOrEqual(1)
          expect(Math.abs(sw[k].right - ref[k].right), `${ctx}: switch ${k} right unchanged`).toBeLessThanOrEqual(1)
        }
      }
      for (const [w, expectWords] of [
        [652, false],
        [669, false],
        [760, true],
        [867, true],
        [951, true],
      ] as const) {
        await phone.setViewportSize({ width: w, height: 420 })
        await expect(async () => {
          const b = await readBar()
          const p = await readPanel()
          expect(p.vw).toBe(w)
          assertWideRow(p, `idle@${w}`, b.kb.pill_height)
          const mediaBtn = p.buttons.find(x => x.id === 'media')!
          const pocketBtn = p.buttons.find(x => x.id === 'pocket')!
          if (expectWords) {
            expect(p.cls, `${w}: wide-words class`).toContain('wide-words')
            expect([mediaBtn.lblVisible, pocketBtn.lblVisible], `${w}: Media & Pocket as words`).toEqual([true, true])
          } else {
            expect(p.cls, `${w}: no wide-words class`).not.toContain('wide-words')
            expect([mediaBtn.lblVisible, pocketBtn.lblVisible], `${w}: Media & Pocket as icons`).toEqual([false, false])
            expect([Math.round(mediaBtn.face!.width), Math.round(pocketBtn.face!.width)], `${w}: Media & Pocket 32 px circles`).toEqual([32, 32])
          }
          idleSwitchesByW[w] = p.switches
        }).toPass({ timeout: 5_000 })
      }

      await phone.setViewportSize({ width: 390, height: 844 })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect(p.vw).toBe(390)
        expect(p.cls, '390 returns to narrow docked').not.toContain('wide')
        expect(p.panel!.height, '390 narrow panel > 46').toBeGreaterThan(46)
        expect(b.kb.pill_height, '390 two-floor bar').toBe(2 * floorRow)
        expect(Math.abs(p.sheet!.top - p.panel!.top), '390 sheet meets panel top').toBeLessThanOrEqual(1)
      }).toPass({ timeout: 5_000 })

      // 2. Every action set at the tight cutoff (652x420) with long content & switch stability
      await phone.setViewportSize({ width: 652, height: 420 })
      const longThread = await phone.evaluate(longName => {
        const it = window._item(longName, true)
        return it ? { id: it.id, saved_id: it.saved_id, label: it.name, name: it.name } : null
      }, WIDE_LONG)
      expect(longThread, 'WIDE_LONG resolved').not.toBeNull()

      const setState = async (patch: Record<string, unknown>) => {
        await phone.evaluate(p => {
          const t = (window as any)._talker
          t.state = { ...t.state, ...p }
          t.sync()
        }, patch)
      }

      // (a) Idle full (with Talk, Play, Tell, New, Keys, Close)
      await phone.evaluate(() => {
        ;(window as any).__vr6_orig_ready = (window as any)._voice_ready
        ;(window as any)._voice_ready = () => true
      })
      await setState({ open: true, phase: 'idle', thread: longThread, newChat: false, draft: '', quote: '', status: '' })
      let baseSwitches!: Record<string, Box>
      let tellWithPlayBox!: Box
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect(p.vw).toBe(652)
        assertWideRow(p, 'idle-full@652', b.kb.pill_height)
        const talk = p.buttons.find(x => x.id === 'talk')!
        const play = p.buttons.find(x => x.id === 'play')!
        const tell = p.buttons.find(x => x.id === 'tell_me')!
        const keys = p.buttons.find(x => x.id === 'keys')!
        const sounds = p.buttons.find(x => x.id === 'sounds')!
        expect(Math.round(talk.face!.width), 'Talk main >= 96').toBeGreaterThanOrEqual(96)
        expect(Math.round(play.face!.width), 'Play 32 px icon').toBe(32)
        expect(p.buttons.filter(x => x.kind === 'action').length, 'Talk + Play + Tell + New shown').toBe(4)
        expect(keys.box.right, 'Keys sits at inner/left edge before Sounds').toBeLessThan(sounds.box.left)
        expect(
          p.buttons.filter(x => x.kind === 'switch').map(x => [x.id, x.aria]),
          'switches keep exact product names at 652 icon faces'
        ).toEqual([
          ['sounds', 'Sounds'],
          ['earbuds', 'Earbuds'],
          ['media', 'Media'],
          ['pocket', 'Pocket'],
        ])
        baseSwitches = p.switches
        tellWithPlayBox = tell.box
      }).toPass({ timeout: 5_000 })

      const assertSwitchesUnmoved = (sw: Record<string, Box>, ctx: string) => {
        for (const k of Object.keys(baseSwitches)) {
          expect(sw[k], `${ctx}: switch ${k} present`).toBeDefined()
          expect(Math.abs(sw[k].left - baseSwitches[k].left), `${ctx}: switch ${k} left unchanged`).toBeLessThanOrEqual(1)
          expect(Math.abs(sw[k].right - baseSwitches[k].right), `${ctx}: switch ${k} right unchanged`).toBeLessThanOrEqual(1)
        }
      }

      // (b) Listening (long text -> fade-left; short text -> no fade; no Close -> switches stay put)
      await setState({
        open: true,
        phase: 'listening',
        thread: longThread,
        micReady: true,
        finalizing: false,
        finalText: 'here is a very long spoken sentence that should definitely overflow the middle zone at six hundred fifty two pixels ',
        interimText: 'still talking',
        status: 'Listening...',
      })
      let stopAndSendBox!: Box
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'listening-long@652', b.kb.pill_height)
        assertSwitchesUnmoved(p.switches, 'listening@652')
        expect(p.phase.text, 'live capture says Listening').toBe('Listening')
        expect(p.status.l2BodyCls, 'long listening fades left (tail)').toContain('fade-left')
        expect(p.status.chevBox, 'listening shows chevron').not.toBeNull()
        stopAndSendBox = p.buttons.find(x => x.id === 'send')!.box
      }).toPass({ timeout: 5_000 })

      await setState({ finalText: 'short', interimText: '' })
      await expect(async () => {
        const p = await readPanel()
        expect(p.status.l2BodyCls, 'short listening does NOT fade').not.toContain('fade-left')
        expect(p.status.l2BodyCls, 'short listening does NOT fade right').not.toContain('fade-right')
      }).toPass({ timeout: 5_000 })

      // Finishing (empty): never says Listening or Speak now...; aria-label exposes status beside disclosure
      await setState({ finalizing: true, finalText: '', interimText: '', status: 'Finishing...' })
      await expect(async () => {
        const p = await readPanel()
        expect(p.phase.text, 'empty finalizing says Finishing').toBe('Finishing')
        expect(p.status.l2Text, 'empty finalizing suppresses Speak now...').toBe('Finishing...')
        expect(p.status.aria, 'wide status aria-label exposes detail alongside disclosure').toBe('Finishing. Show full message')
      }).toPass({ timeout: 5_000 })

      // (c) Waiting (context left, Stop waiting middle-right; both Stop waiting & capped live label clear of all 4 send boxes)
      const WAIT_LONG_SINGLE = '#e2e_wide_single_segment_long_destination_name'
      const WAIT_LONG_STATUS =
        'Waiting for the agent to finish checking every test file in the repository and writing the full report...'
      let stopWaitBox!: Box
      let waitTargetBox!: Box
      await setState({
        open: true,
        phase: 'waiting',
        finalizing: false,
        chatId: longThread!.id,
        chatName: WAIT_LONG_SINGLE,
        finalText: '',
        interimText: '',
        status: WAIT_LONG_STATUS,
      })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'waiting@652', b.kb.pill_height, 'waiting')
        assertSwitchesUnmoved(p.switches, 'waiting@652')
        const stopWait = p.buttons.find(x => x.id === 'cancel')!
        expect(stopWait.aria, 'waiting button says Stop waiting').toBe('Stop waiting')
        expect(stopWait.cls, 'Stop waiting drops old after-send class').not.toContain('after-send')
        expect(p.phase.text, 'waiting state word').toBe('Waiting')
        expect(p.phase.scrollW, 'Waiting word unclipped at 652').toBeLessThanOrEqual(p.phase.clientW)
        expect(p.target.cls, 'waiting live label is tappable').toContain('tappable')
        expect(p.target.title, 'waiting live label keeps full title').toBe('Go to ' + WAIT_LONG_SINGLE)
        expect(p.target.scrollW, 'long single-segment label overflows cleanly within cap at 652').toBeGreaterThan(p.target.clientW)
        expect(p.target.box!.width, 'waiting label capped at col1 - 200 at 652').toBeLessThanOrEqual(p.head!.width - 200 + 1)
        expect(stopWait.box.left, 'Stop waiting sits clear of Stop and send').toBeGreaterThan(stopAndSendBox.right)
        expect(stopWait.box.left, 'Stop waiting sits clear of Tell with Play').toBeGreaterThan(tellWithPlayBox.right)
        expect(p.target.box!.left, 'waiting live label sits clear of Stop and send').toBeGreaterThan(stopAndSendBox.right)
        expect(p.target.box!.left, 'waiting live label sits clear of Tell with Play').toBeGreaterThan(tellWithPlayBox.right)
        expect(p.status.l2BodyCls, 'overflowing waiting status fades right at 652').toContain('fade-right')
        stopWaitBox = stopWait.box
        waitTargetBox = p.target.box!
      }).toPass({ timeout: 5_000 })

      // (d) Reading paused live (densest row: Resume + Back + Next + Stop + Talk + Close)
      await setState({
        open: true,
        phase: 'reading',
        readStage: 'paused',
        readTarget: WIDE_LONG,
        readLive: true,
        readHint: 'paused at the second paragraph explaining all the voice panel controls and layout decisions',
        status: 'Paused.',
      })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'reading-paused@652', b.kb.pill_height)
        assertSwitchesUnmoved(p.switches, 'reading-paused@652')
        expect(p.buttons.filter(x => x.kind === 'action').length, 'all 5 reading actions shown').toBe(5)
        expect(p.status.chevBox, 'paused reading shows chevron').not.toBeNull()
        expect(p.status.l2BodyCls, 'long reading detail fades right').toContain('fade-right')
      }).toPass({ timeout: 5_000 })

      // (e) Draft (long text -> fade-right; short -> no fade; Send blue by .send not .primary; Discard apart)
      await setState({
        open: true,
        phase: 'idle',
        thread: longThread,
        newChat: false,
        draft: 'can you also check the second list on the smaller window and tell me everything you find there right away',
        quote: 'quoted context',
        status: 'Recording stopped. Send what was heard, or discard it.',
        readStage: '',
        readLive: false,
        readHint: '',
      })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'draft-long@652', b.kb.pill_height)
        assertSwitchesUnmoved(p.switches, 'draft@652')
        const send = p.buttons.find(x => x.id === 'send_draft')!
        const asNew = p.buttons.find(x => x.id === 'send_draft_new')!
        const discard = p.buttons.find(x => x.id === 'discard_draft')!
        expect(send.cls, 'draft Send has .send').toContain('send')
        expect(send.cls, 'draft Send NEVER has .primary').not.toContain('primary')
        expect(discard.box.left - asNew.box.right, 'Discard apart from As new').toBeGreaterThanOrEqual(14)
        expect(stopWaitBox.left, 'Stop waiting clears draft Send').toBeGreaterThan(send.box.right)
        expect(stopWaitBox.left, 'Stop waiting clears draft As new').toBeGreaterThan(asNew.box.right)
        expect(waitTargetBox.left, 'waiting live label clears draft Send').toBeGreaterThan(send.box.right)
        expect(waitTargetBox.left, 'waiting live label clears draft As new').toBeGreaterThan(asNew.box.right)
        expect(p.status.l2BodyCls, 'long draft fades right').toContain('fade-right')
      }).toPass({ timeout: 5_000 })

      await setState({ draft: 'short' })
      await expect(async () => {
        const p = await readPanel()
        expect(p.status.l2BodyCls, 'short draft does NOT fade').not.toContain('fade-right')
      }).toPass({ timeout: 5_000 })

      // 2b. Waiting width sweep (651/652, 669x951, 759/760, 951x669), 669 fit/overflow/review/label-tap, and waiting fold/resize/restore
      await setState({
        open: true,
        phase: 'waiting',
        finalizing: false,
        draft: '',
        quote: '',
        chatId: longThread!.id,
        chatName: WAIT_LONG_SINGLE,
        status: WAIT_LONG_STATUS,
      })

      await phone.setViewportSize({ width: 651, height: 420 })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect(p.vw).toBe(651)
        expect(p.cls, 'wait@651 falls back to narrow docked').not.toContain('wide')
        expect(p.cls, 'wait@651 drops waiting wide class').not.toContain('waiting')
        expect(p.panel!.height, 'wait@651 narrow panel > 46').toBeGreaterThan(46)
        expect(Math.abs(p.panel!.bottom - (p.vh - b.kb.pill_height)), 'wait@651 docked on bar').toBeLessThanOrEqual(1)
        expect(Math.abs(p.sheet!.top - p.panel!.top), 'wait@651 sheet meets panel top').toBeLessThanOrEqual(1)
      }).toPass({ timeout: 5_000 })

      await phone.setViewportSize({ width: 652, height: 420 })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect(p.vw).toBe(652)
        assertWideRow(p, 'wait-sweep@652', b.kb.pill_height, 'waiting')
        assertSwitchesMatch(p.switches, idleSwitchesByW[652], 'wait-sweep@652')
        expect(p.cls, 'wait@652 icons only').not.toContain('wide-words')
        expect(p.phase.scrollW, 'Waiting unclipped at 652').toBeLessThanOrEqual(p.phase.clientW)
      }).toPass({ timeout: 5_000 })

      // 669x951: long single-component label + overflowing status, review open/close, representative fit + fade removal, deliberate label tap
      await phone.setViewportSize({ width: 669, height: 951 })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect([p.vw, p.vh]).toEqual([669, 951])
        assertWideRow(p, 'wait-long@669x951', b.kb.pill_height, 'waiting')
        assertSwitchesMatch(p.switches, idleSwitchesByW[669], 'wait-long@669x951')
        const mediaBtn = p.buttons.find(x => x.id === 'media')!
        const pocketBtn = p.buttons.find(x => x.id === 'pocket')!
        expect(p.cls, 'wait@669 icons only').not.toContain('wide-words')
        expect([mediaBtn.lblVisible, pocketBtn.lblVisible], 'wait@669 Media & Pocket icons').toEqual([false, false])
        expect(p.phase.text, 'wait@669 state word').toBe('Waiting')
        expect(p.phase.scrollW, 'wait@669 Waiting unclipped').toBeLessThanOrEqual(p.phase.clientW)
        expect(p.target.scrollW, 'wait@669 long single-component label overflows bounded cap').toBeGreaterThan(p.target.clientW)
        expect(p.target.box!.width, 'wait@669 label respects col1 - 200 cap').toBeLessThanOrEqual(p.head!.width - 200 + 1)
        expect(p.target.title, 'wait@669 full label title preserved').toBe('Go to ' + WAIT_LONG_SINGLE)
        expect(p.status.l2BodyCls, 'wait@669 overflowing status fades right').toContain('fade-right')
      }).toPass({ timeout: 5_000 })

      // Open review for full status above the row, then close it
      await tapCenter('.talker-status')
      await expect(async () => {
        const b = await readBar()
        const rev = await phone.evaluate(() => {
          const panel = document.querySelector('.talker-panel') as HTMLElement
          const tx = panel.querySelector('.talker-transcript') as HTMLElement
          const head = panel.querySelector('.talker-head') as HTMLElement
          const status = panel.querySelector('.talker-status') as HTMLElement
          return {
            open: panel.classList.contains('review-open'),
            txHidden: tx.hidden,
            txText: tx.textContent ?? '',
            txRect: tx.getBoundingClientRect(),
            headRect: head.getBoundingClientRect(),
            panelRect: panel.getBoundingClientRect(),
            expanded: status.getAttribute('aria-expanded'),
          }
        })
        expect([rev.open, rev.txHidden, rev.expanded], 'wait@669 review opened').toEqual([true, false, 'true'])
        expect(rev.txText, 'wait@669 review shows full status').toBe(WAIT_LONG_STATUS)
        expect(rev.txRect.bottom, 'wait@669 review spans above row').toBeLessThanOrEqual(rev.headRect.top + 1)
        expect(rev.txRect.width, 'wait@669 review spans full panel width').toBeGreaterThanOrEqual(rev.panelRect.width - 26)
        assertDocked(b, b.kb.pill_height, 'wait@669 sheet covers open review')
      }).toPass({ timeout: 5_000 })

      await tapCenter('.talker-status')
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect(p.cls, 'wait@669 review closed').not.toContain('review-open')
        assertWideRow(p, 'wait-closed@669x951', b.kb.pill_height, 'waiting')
      }).toPass({ timeout: 5_000 })

      // Representative label and agent status fit at 669; right fade removed on fit
      await setState({ chatId: longThread!.id, chatName: '#chat/vault/99', status: 'vault/default is reading the note...' })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'wait-fit@669x951', b.kb.pill_height, 'waiting')
        expect(p.phase.scrollW, 'wait-fit@669 Waiting fits').toBeLessThanOrEqual(p.phase.clientW)
        expect(p.target.text, 'wait-fit@669 representative label text').toBe('#chat/vault/99')
        expect(p.target.scrollW, 'wait-fit@669 representative label fits without clipping').toBeLessThanOrEqual(p.target.clientW)
        expect(p.status.l2Text, 'wait-fit@669 representative status text').toBe('vault/default is reading the note...')
        expect(p.status.l2BodyCls, 'wait-fit@669 right fade removed when status fits').not.toContain('fade-right')
      }).toPass({ timeout: 5_000 })

      // Deliberate label tap during waiting navigates via real fixture ID + _voice_talk_goto spy, keeping waiting & closed review
      await clearBox()
      await checkBar(s => {
        expect([s.vw, s.vh], 'wait@669 before deliberate label tap').toEqual([669, 951])
        expect(s.kb.pill_height, 'wait@669 1-row bar before label tap').toBe(floorRow)
        assertDocked(s, floorRow, 'wait@669 panel docked before label tap')
      })
      await phone.evaluate(() => {
        const w = window as any
        w.__vr6_orig_goto = w._voice_talk_goto
        w.__vr6_goto_calls = [] as unknown[][]
        w._voice_talk_goto = (ref: unknown, opts?: unknown) => {
          w.__vr6_goto_calls.push([ref, opts])
          return typeof w.__vr6_orig_goto == 'function' ? w.__vr6_orig_goto(ref, opts) : false
        }
      })
      await tapCenter('.talker-target')
      await expect.poll(() => query(phone), { message: 'wait@669 deliberate label tap navigates to WIDE_LONG', timeout: 5_000 }).toBe(WIDE_LONG)
      expect(
        await phone.evaluate(() => [
          (window as any).__vr6_goto_calls,
          (window as any)._talker.state.phase,
          document.querySelector('.talker-panel')!.classList.contains('review-open'),
        ]),
        'deliberate label tap invoked _voice_talk_goto with real fixture ID without disturbing waiting or opening review'
      ).toEqual([[[longThread!.id, undefined]], 'waiting', false])
      await phone.evaluate(() => {
        const w = window as any
        if ('__vr6_orig_goto' in w) {
          w._voice_talk_goto = w.__vr6_orig_goto
          delete w.__vr6_orig_goto
        }
        delete w.__vr6_goto_calls
      })

      // Restore long single-segment label for 759/760/951x669 sweep
      await setState({ chatId: longThread!.id, chatName: WAIT_LONG_SINGLE, status: WAIT_LONG_STATUS })
      for (const [w, h, expectWords] of [
        [759, 420, false],
        [760, 420, true],
        [951, 669, true],
      ] as const) {
        await phone.setViewportSize({ width: w, height: h })
        await expect(async () => {
          const b = await readBar()
          const p = await readPanel()
          expect([p.vw, p.vh]).toEqual([w, h])
          assertWideRow(p, `wait-sweep@${w}x${h}`, b.kb.pill_height, 'waiting')
          if (idleSwitchesByW[w]) assertSwitchesMatch(p.switches, idleSwitchesByW[w], `wait-sweep@${w}x${h}`)
          const mediaBtn = p.buttons.find(x => x.id === 'media')!
          const pocketBtn = p.buttons.find(x => x.id === 'pocket')!
          if (expectWords) {
            expect(p.cls, `wait@${w}: wide-words class`).toContain('wide-words')
            expect([mediaBtn.lblVisible, pocketBtn.lblVisible], `wait@${w}: Media & Pocket words`).toEqual([true, true])
          } else {
            expect(p.cls, `wait@${w}: no wide-words class`).not.toContain('wide-words')
            expect([mediaBtn.lblVisible, pocketBtn.lblVisible], `wait@${w}: Media & Pocket icons`).toEqual([false, false])
            expect([Math.round(mediaBtn.face!.width), Math.round(pocketBtn.face!.width)], `wait@${w}: 32 px circles`).toEqual([32, 32])
          }
          expect(p.phase.scrollW, `wait@${w}: Waiting unclipped`).toBeLessThanOrEqual(p.phase.clientW)
          expect(p.target.box!.width, `wait@${w}: label capped at col1 - 200`).toBeLessThanOrEqual(p.head!.width - 200 + 1)
        }).toPass({ timeout: 5_000 })
      }

      // Fold, resize (narrow & back to wide), and restore during waiting; then ordinary order on idle
      await checkBar(s => assertOneRow(s, '951x669 bar laid out before wait fold'))
      await tapCenter(PILL)
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect([b.panel, b.sheet, b.kb.pill_on], 'folded during waiting').toEqual([null, null, false])
        expect([p.pill.mark, p.pill.hasWaitPath], 'folded waiting mark').toEqual(['wait', true])
      }).toPass({ timeout: 5_000 })

      await resizeCheck(651, 420, s => assertOneRow(s, '651x420 bar laid out before narrow wait restore'))
      await tapCenter(PILL)
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect(p.cls, 'restored narrow waiting drops wide').not.toContain('wide')
        expect(p.cls, 'restored narrow waiting drops waiting').not.toContain('waiting')
        expect(p.panel!.height, 'restored narrow waiting > 46').toBeGreaterThan(46)
        assertDocked(b, b.kb.pill_height, 'restored narrow waiting docked')
      }).toPass({ timeout: 5_000 })

      await tapCenter(PILL)
      await resizeCheck(669, 951, s => assertOneRow(s, '669x951 bar laid out before wide wait restore'))
      await tapCenter(PILL)
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'wait-restored@669x951', b.kb.pill_height, 'waiting')
        assertSwitchesMatch(p.switches, idleSwitchesByW[669], 'wait-restored@669x951')
      }).toPass({ timeout: 5_000 })

      await setState({ phase: 'idle', status: '' })
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        assertWideRow(p, 'idle-after-wait@669x951', b.kb.pill_height, 'ordinary')
        assertSwitchesMatch(p.switches, idleSwitchesByW[669], 'idle-after-wait@669x951')
      }).toPass({ timeout: 5_000 })

      // 3. Folded with toolbar at 44 px and 88 px + marks (live rec vs starting/finishing, wait, read, draft)
      await setState({ open: true, phase: 'listening', micReady: true, finalizing: false, draft: '', quote: '', status: 'Listening...' })
      await resizeCheck(669, 420)
      await tapCenter(PILL) // fold while live listening
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect([b.panel, b.sheet, b.kb.pill_on, b.kb.pill_height], 'folded on 44 px bar').toEqual([null, null, false, floorRow])
        expect(p.pill.cls, 'folded live capture has active blue tint').toContain('active')
        expect([p.pill.mark, p.pill.hasRec], 'folded live capture shows red rec dot').toEqual(['rec', true])
        expect(p.pill.aria, 'folded live capture aria-label names state and action').toBe('Listening, show voice controls')
      }).toPass({ timeout: 5_000 })

      // Select WIDE_A at 669 -> 7 guests push toolbar to 2 floors (88 px) while STILL folded
      await name(phone, WIDE_A)
      await expect(async () => {
        const b = await readBar()
        const p = await readPanel()
        expect([b.panel, b.sheet, b.kb.pill_on, b.kb.pill_height], 'folded on 88 px bar').toEqual([null, null, false, 2 * floorRow])
        expect(b.bgFloor, '88 px second-floor glass stays compact while folded').not.toBeNull()
        expect(b.bgFloor!.width, 'folded floor glass is NOT full viewport width').toBeLessThan(669 - 20)
        expect([p.pill.cls.includes('active'), p.pill.mark, p.pill.hasRec], 'tint & rec mark survive 44->88').toEqual([true, 'rec', true])
      }).toPass({ timeout: 5_000 })

      // Starting (!micReady) and finalizing (finalizing: true) while folded -> active WITHOUT red rec dot!
      await setState({ phase: 'listening', micReady: false, finalizing: false })
      await expect(async () => {
        const p = await readPanel()
        expect([p.pill.cls.includes('active'), p.pill.mark, p.pill.hasRec], 'starting has NO red rec mark').toEqual([true, null, false])
      }).toPass({ timeout: 5_000 })

      await setState({ phase: 'listening', micReady: true, finalizing: true })
      await expect(async () => {
        const p = await readPanel()
        expect([p.pill.cls.includes('active'), p.pill.mark, p.pill.hasRec], 'finishing has NO red rec mark').toEqual([true, null, false])
      }).toPass({ timeout: 5_000 })

      // Waiting -> filled 3-dot path; reading -> speaker; draft -> amber mark WITHOUT blue
      await setState({ phase: 'waiting', micReady: false, finalizing: false })
      await expect(async () => {
        const p = await readPanel()
        expect([p.pill.cls.includes('active'), p.pill.mark, p.pill.hasWaitPath], 'waiting shows filled 3-dot path + blue').toEqual([true, 'wait', true])
      }).toPass({ timeout: 5_000 })

      await setState({ phase: 'reading', readStage: 'playing' })
      await expect(async () => {
        const p = await readPanel()
        expect([p.pill.cls.includes('active'), p.pill.mark], 'reading shows speaker + blue').toEqual([true, 'read'])
      }).toPass({ timeout: 5_000 })

      await setState({ phase: 'idle', readStage: '', draft: 'kept folded draft', quote: '' })
      await expect(async () => {
        const p = await readPanel()
        expect([p.pill.cls.includes('active'), p.pill.mark, p.pill.hasDraft], 'draft shows amber mark WITHOUT blue').toEqual([false, 'draft', true])
      }).toPass({ timeout: 5_000 })

      // Restore via real tap on pill, then Close
      await tapCenter(PILL)
      await checkBar(s => {
        expect(s.kb.pill_on, 'pill restored panel').toBe(true)
        assertDocked(s, 2 * floorRow, 'restored on 88 px bar')
      })
      await tapCenter('.talker-close')
      await checkBar(s => expect([s.panel, s.sheet, s.kb.pill_on]).toEqual([null, null, false]))
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await phone.evaluate(() => {
        const w = window as any
        if ('__vr6_orig_ready' in w) {
          w._voice_ready = w.__vr6_orig_ready
          delete w.__vr6_orig_ready
        }
        if ('__vr6_orig_goto' in w) {
          w._voice_talk_goto = w.__vr6_orig_goto
          delete w.__vr6_orig_goto
        }
        delete w.__vr6_goto_calls
      })
      await closePanelIfOpen()
      await clearBox()
      await resizeCheck(910, 420)
    }
  })

  // Row 7: quoted draft through refused Send -> independent target & review taps at 669 and 652 -> As new sends once into Stop waiting with fixed switches
  test('wide touch (7): quoted draft through refused Send keeps disclosure & quote at 669 and 652, separates destination and review taps, and As new sends once into Stop waiting without shifting switches', async () => {
    try {
      await closePanelIfOpen()
      await clearBox()
      await resizeCheck(669, 420)
      await name(phone, WIDE_LONG)
      await tapCenter(PILL)
      await expect(phone.locator('.talker-panel')).toBeVisible({ timeout: 5_000 })
      const longBar = await checkBar(s => {
        expect(s.vw, '669 WIDE_LONG baseline viewport').toBe(669)
        expect(s.kb.pill_height, '669 WIDE_LONG 1-row bar').toBe(floorRow)
        assertDocked(s, floorRow, '669 WIDE_LONG panel docked')
      })
      const longGuests = guestNames(longBar)

      // Pin a quoted draft to WIDE_LONG with a stale saved_id so real Send refuses with item-changed instruction,
      // and install a window._create spy for the final As new send (returning WIDE_B so waiting poll stays live cleanly).
      const draftWords =
        'first sentence of the kept draft checking both lists carefully, followed by many extra sentences so the scrollable review box overflows its max height cleanly across both 669 and 652 pixel viewports. ' +
        'Second sentence describing the layout review on the wide phone bar, checking target truncation, disclosure chevron alignment, and button spacing. ' +
        'Third sentence confirming that scrolling down inside the review box resets back to the very beginning on the next open without sending anything. ' +
        'Fourth sentence adding enough length that scrollHeight clearly exceeds clientHeight on a wide 669 px row with four or more wrapped lines.'
      const draftQuote = 'quoted passage from the long destination item'
      await phone.evaluate(
        ([longName, wideBName, words, quote]) => {
          const it = window._item(longName, true)!
          const bIt = window._item(wideBName, true)!
          const t = (window as any)._talker
          ;(window as any).__vr7_orig_create = window._create
          ;(window as any).__vr7_creates = [] as string[]
          window._create = (async (text: string) => {
            ;(window as any).__vr7_creates.push(text)
            return {
              id: bIt.id,
              saved_id: bIt.saved_id,
              label: '#e2e_wide_very_long_single_segment_created_chat_label',
              name: '#e2e_wide_very_long_single_segment_created_chat_label',
              text,
            }
          }) as typeof window._create
          t.state = {
            ...t.state,
            open: true,
            phase: 'idle',
            thread: { id: it.id, saved_id: 'stale-saved-id', label: it.name, name: it.name },
            newChat: false,
            draft: words,
            quote,
            status: 'Recording stopped. Send what was heard, or discard it.',
          }
          t.sync()
        },
        [WIDE_LONG, WIDE_B, draftWords, draftQuote] as const
      )

      // Tap Send -> refused by real _talker_create_chat (saved_id mismatch) -> Item changed instruction, muted Send
      await tapCenter('[data-talker-action="send_draft"]')
      await expect
        .poll(() => phone.evaluate(() => (window as any)._talker.state.status), { timeout: 5_000 })
        .toBe('This item changed. Send as new, or discard.')

      // Verify at BOTH 669 and 652: instruction layout, muted Send, independent target tap, independent review tap
      let todoGuests: string[] | null = null
      for (const w of [669, 652]) {
        await phone.setViewportSize({ width: w, height: 420 })
        await checkBar(s => {
          expect(s.vw, `${w}: viewport settled on WIDE_LONG`).toBe(w)
          expect(guestNames(s), `${w}: WIDE_LONG guest set`).toEqual(longGuests)
          expect(s.kb.pill_height, `${w}: WIDE_LONG 1-row bar`).toBe(floorRow)
          assertDocked(s, floorRow, `${w}: WIDE_LONG panel docked`)
        })
        await expect(async () => {
          const snap = await phone.evaluate(() => {
            const panel = document.querySelector('.talker-panel') as HTMLElement
            const phase = panel.querySelector('.talker-phase') as HTMLElement
            const target = panel.querySelector('.talker-target') as HTMLElement
            const status = panel.querySelector('.talker-status') as HTMLElement
            const chev = status.querySelector('.talker-chev') as HTMLElement | null
            const l2q = status.querySelector('.talker-l2-quote') as HTMLElement | null
            const send = panel.querySelector('[data-talker-action="send_draft"]') as HTMLElement
            const sendFace = send.querySelector('.talker-face') as HTMLElement
            return {
              vw: window.innerWidth,
              panelH: Math.round(panel.getBoundingClientRect().height),
              phaseText: phase.textContent,
              targetText: target.textContent,
              targetW: target.getBoundingClientRect().width,
              statusText: status.querySelector('.talker-l2-text')?.textContent ?? '',
              chevVis: !!chev && chev.getBoundingClientRect().width > 0,
              quoteVis: !!l2q && !l2q.hidden && l2q.getBoundingClientRect().width > 0,
              sendCls: send.className,
              sendBg: getComputedStyle(sendFace).backgroundColor,
            }
          })
          expect(snap.vw).toBe(w)
          expect(snap.panelH, `${w}: 46 px row`).toBe(46)
          expect(snap.phaseText, `${w}: Item changed. on line 1`).toBe('Item changed.')
          expect(snap.targetText, `${w}: recognizable suffix`).toBe('…/sub/7/0/2')
          expect(snap.targetW, `${w}: target visible`).toBeGreaterThan(30)
          expect(snap.statusText, `${w}: instruction on line 2`).toBe('Send as new, or discard.')
          expect([snap.chevVis, snap.quoteVis], `${w}: chevron & quote visible`).toEqual([true, true])
          expect(snap.sendCls, `${w}: Send has .send.muted not .primary`).toContain('send')
          expect(snap.sendCls, `${w}: Send has .muted`).toContain('muted')
          expect(snap.sendCls, `${w}: Send NOT .primary`).not.toContain('primary')
          expect(snap.sendBg, `${w}: Send toned down from solid #2b7de9`).not.toBe('rgb(43, 125, 233)')
        }).toPass({ timeout: 5_000 })

        // Independent tap 1: destination tap navigates to WIDE_LONG, does NOT open review, sends nothing.
        // Wait for WIDE_A's todo guest set and 2-floor dock height (88 px) before reading .talker-target's box.
        await phone.evaluate(a => void (window as any).MindBox.set(a), WIDE_A)
        await expect.poll(() => query(phone), { timeout: 5_000 }).toBe(WIDE_A)
        const wideABar = await checkBar(s => {
          expect(s.vw, `${w}: viewport before target tap`).toBe(w)
          if (todoGuests) expect(guestNames(s), `${w}: WIDE_A expected todo guest set`).toEqual(todoGuests)
          else {
            expect(s.guests.length, `${w}: WIDE_A todo guests loaded`).toBeGreaterThan(longGuests.length)
            expect(guestNames(s), `${w}: WIDE_A keeps baseline guests`).toEqual(expect.arrayContaining(longGuests))
          }
          expect(s.kb.pill_height, `${w}: WIDE_A 2-floor bar height`).toBe(2 * floorRow)
          assertDocked(s, 2 * floorRow, `${w}: panel docked to 88 px bar before target tap`)
        })
        if (!todoGuests) todoGuests = guestNames(wideABar)
        await tapCenter('.talker-target')
        await expect.poll(() => query(phone), { message: `${w}: target tap navigates to WIDE_LONG`, timeout: 5_000 }).toBe(WIDE_LONG)
        await checkBar(s => {
          expect(s.vw, `${w}: viewport before review tap`).toBe(w)
          expect(guestNames(s), `${w}: WIDE_LONG guest set restored before review tap`).toEqual(longGuests)
          expect(s.kb.pill_height, `${w}: WIDE_LONG 1-row bar height before review tap`).toBe(floorRow)
          assertDocked(s, floorRow, `${w}: panel docked to 44 px bar before review tap`)
        })
        expect(
          await phone.evaluate(() => [
            document.querySelector('.talker-panel')!.classList.contains('review-open'),
            (window as any).__vr7_creates.length,
          ]),
          `${w}: target tap neither opens review nor sends`
        ).toEqual([false, 0])

        // Independent tap 2: message area tap opens overflowing review above row from beginning, sends nothing, sheet covers it
        await tapCenter('.talker-status')
        await expect(async () => {
          const b = await readBar()
          const rev = await phone.evaluate(() => {
            const panel = document.querySelector('.talker-panel') as HTMLElement
            const tx = panel.querySelector('.talker-transcript') as HTMLElement
            const note = tx.querySelector('.talker-review-note') as HTMLElement | null
            return {
              open: panel.classList.contains('review-open'),
              txHidden: tx.hidden,
              scrollTop: tx.scrollTop,
              overflows: tx.scrollHeight > tx.clientHeight + 4,
              noteText: note?.textContent ?? '',
              txText: tx.textContent ?? '',
              creates: (window as any).__vr7_creates.length,
            }
          })
          expect([rev.open, rev.txHidden, rev.scrollTop, rev.overflows, rev.creates], `${w}: overflowing review open at top, zero sends`).toEqual([true, false, 0, true, 0])
          expect(rev.noteText, `${w}: full instruction in review`).toBe('This item changed. Send as new, or discard.')
          expect(rev.txText, `${w}: full quote in review`).toContain(draftQuote)
          expect(rev.txText, `${w}: full draft in review`).toContain(draftWords)
          expect(b.kb.pill_height, `${w}: open review on 1-row bar`).toBe(floorRow)
          assertDocked(b, floorRow, `${w}: sheet covers open review`)
        }).toPass({ timeout: 5_000 })

        // Scroll down inside the open review box, close it, reopen it, and confirm scrollTop resets to 0
        const scrolledTo = await phone.evaluate(() => {
          const tx = document.querySelector('.talker-panel .talker-transcript') as HTMLElement
          tx.scrollTop = 60
          return tx.scrollTop
        })
        expect(scrolledTo, `${w}: review box actually scrolled`).toBeGreaterThan(0)
        await tapCenter('.talker-status')
        await expect
          .poll(() => phone.evaluate(() => Math.round(document.querySelector('.talker-panel')!.getBoundingClientRect().height)), { timeout: 5_000 })
          .toBe(46)
        await tapCenter('.talker-status')
        await expect
          .poll(() => phone.evaluate(() => {
            const p = document.querySelector('.talker-panel') as HTMLElement
            const tx = p.querySelector('.talker-transcript') as HTMLElement
            return p.classList.contains('review-open') ? tx.scrollTop : -1
          }), { timeout: 5_000 })
          .toBe(0)
        // Close review back to 46 px row
        await tapCenter('.talker-status')
        await expect
          .poll(() => phone.evaluate(() => Math.round(document.querySelector('.talker-panel')!.getBoundingClientRect().height)), { timeout: 5_000 })
          .toBe(46)
      }

      // Send-to-wait transition at 669: record Send, As new & switch boxes, tap As new -> sends once, switches stay put, Stop waiting clear of BOTH Send and As new
      await phone.setViewportSize({ width: 669, height: 420 })
      await checkBar(s => {
        expect(s.vw, '669 viewport before As new').toBe(669)
        expect(guestNames(s), '669 WIDE_LONG guest set before As new').toEqual(longGuests)
        expect(s.kb.pill_height, '669 1-row bar before As new').toBe(floorRow)
        assertDocked(s, floorRow, '669 panel docked before As new')
      })
      const beforeSend = await phone.evaluate(() => {
        const panel = document.querySelector('.talker-panel') as HTMLElement
        const r = (el: Element) => {
          const b = el.getBoundingClientRect()
          return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }
        }
        const switches: Record<string, Box> = {}
        for (const el of panel.querySelectorAll('[data-talker-switch]')) {
          switches[(el as HTMLElement).dataset.talkerSwitch!] = r(el)
        }
        return {
          send: r(panel.querySelector('[data-talker-action="send_draft"]')!),
          asNew: r(panel.querySelector('[data-talker-action="send_draft_new"]')!),
          switches,
        }
      })

      // Save a point inside the upper half of As new, away from the 23 px line seam
      const repeatTap = {
        x: beforeSend.asNew.left + beforeSend.asNew.width / 2,
        y: beforeSend.asNew.top + beforeSend.asNew.height * 0.25,
      }
      expect(repeatTap.y, 'repeat point sits inside upper half of As new, away from line seam').toBeLessThan(
        beforeSend.asNew.top + 18
      )
      await phone.evaluate(() => {
        const w = window as any
        w.__vr7_orig_goto = w._voice_talk_goto
        w.__vr7_gotos = [] as unknown[][]
        w._voice_talk_goto = (ref: unknown, opts?: unknown) => {
          w.__vr7_gotos.push([ref, opts])
          return typeof w.__vr7_orig_goto == 'function' ? w.__vr7_orig_goto(ref, opts) : false
        }
      })

      await phone.touchscreen.tap(repeatTap.x, repeatTap.y)
      await expect
        .poll(
          () =>
            phone.evaluate(() => {
              const t = (window as any)._talker
              return (
                t?.state?.phase === 'waiting' &&
                !!t?.state?.chatId &&
                !!document.querySelector('.talker-panel [data-talker-action="cancel"]')
              )
            }),
          { message: 'waiting installed after As new tap', timeout: 5_000 }
        )
        .toBe(true)

      const queryBeforeRepeat = await query(phone)
      // Witness an immediate repeat tap at the exact same coordinates in waiting (no sleep, no retry)
      await phone.evaluate(() => {
        const w = window as any
        w.__vr7_wait_touches = [] as { phase: string; hitCancel: boolean; hitTarget: boolean }[]
        w.__vr7_touch_handler = (e: TouchEvent) => {
          const el = e.target as Element | null
          w.__vr7_wait_touches.push({
            phase: w._talker?.state?.phase ?? '',
            hitCancel: !!el?.closest?.('[data-talker-action="cancel"]'),
            hitTarget: !!el?.closest?.('.talker-target'),
          })
        }
        document.addEventListener('touchstart', w.__vr7_touch_handler, true)
      })
      await phone.touchscreen.tap(repeatTap.x, repeatTap.y)
      const repeatWitness = await phone.evaluate(() => {
        const w = window as any
        if (w.__vr7_touch_handler) {
          document.removeEventListener('touchstart', w.__vr7_touch_handler, true)
          delete w.__vr7_touch_handler
        }
        return {
          touches: w.__vr7_wait_touches.slice(),
          creates: w.__vr7_creates.slice(),
          phase: w._talker.state.phase,
          gotos: w.__vr7_gotos.slice(),
          reviewOpen: document.querySelector('.talker-panel')?.classList.contains('review-open') ?? false,
        }
      })
      expect(repeatWitness.touches, 'second touch witnessed in waiting without hitting Stop or live label').toEqual([
        { phase: 'waiting', hitCancel: false, hitTarget: false },
      ])
      expect(repeatWitness.creates, 'As new sent kept quote & words once').toEqual([`/vault [voice] "${draftQuote}" ${draftWords}`])
      expect(repeatWitness.phase, 'repeat tap kept waiting').toBe('waiting')
      expect(repeatWitness.gotos, 'repeat tap did not call _voice_talk_goto').toEqual([])
      expect(await query(phone), 'repeat tap did not navigate from created chat').toBe(queryBeforeRepeat)

      // Close any disclosure opened by the repeat tap before the 46 px assertion
      if (repeatWitness.reviewOpen) {
        await tapCenter('.talker-status')
        await expect
          .poll(() => phone.evaluate(() => document.querySelector('.talker-panel')?.classList.contains('review-open') ?? false), {
            timeout: 5_000,
          })
          .toBe(false)
      }

      await expect(async () => {
        const b = await readBar()
        const after = await phone.evaluate(() => {
          const panel = document.querySelector('.talker-panel') as HTMLElement
          const r = (el: Element) => {
            const bx = el.getBoundingClientRect()
            return { left: bx.left, right: bx.right, top: bx.top, bottom: bx.bottom, width: bx.width, height: bx.height }
          }
          const switches: Record<string, Box> = {}
          for (const el of panel.querySelectorAll('[data-talker-switch]')) {
            switches[(el as HTMLElement).dataset.talkerSwitch!] = r(el)
          }
          const swBtn = panel.querySelector('[data-talker-action="cancel"]') as HTMLElement | null
          const tgt = panel.querySelector('.talker-target') as HTMLElement | null
          const st = panel.querySelector('.talker-status') as HTMLElement | null
          return {
            phase: (window as any)._talker.state.phase,
            hasWaitingClass: panel.classList.contains('waiting'),
            creates: (window as any).__vr7_creates.slice(),
            stopWaitLabel: swBtn?.getAttribute('aria-label') ?? null,
            stopWaitBox: swBtn ? r(swBtn) : null,
            targetBox: tgt ? r(tgt) : null,
            statusBox: st ? r(st) : null,
            panelH: Math.round(panel.getBoundingClientRect().height),
            switches,
          }
        })
        expect(after.phase, 'still waiting').toBe('waiting')
        expect(after.hasWaitingClass, 'wide waiting panel carries waiting class').toBe(true)
        expect(after.creates, 'As new sent kept quote & words once').toEqual([`/vault [voice] "${draftQuote}" ${draftWords}`])
        expect(after.stopWaitLabel, 'waiting button reads Stop waiting').toBe('Stop waiting')
        expect(after.stopWaitBox, 'Stop waiting visible').not.toBeNull()
        expect(after.targetBox, 'waiting live label visible').not.toBeNull()
        expect(after.statusBox, 'waiting status visible').not.toBeNull()
        expect(after.stopWaitBox!.left, 'Stop waiting sits clear of where Send was').toBeGreaterThan(beforeSend.send.right)
        expect(after.stopWaitBox!.left, 'Stop waiting sits clear of where As new was').toBeGreaterThan(beforeSend.asNew.right)
        expect(after.targetBox!.left, 'waiting live label sits clear of where Send was').toBeGreaterThan(beforeSend.send.right)
        expect(after.targetBox!.left, 'waiting live label sits clear of where As new was').toBeGreaterThan(beforeSend.asNew.right)
        expect(after.targetBox!.right, 'waiting live label sits left of Stop waiting').toBeLessThanOrEqual(after.stopWaitBox!.left + 0.5)
        expect(after.statusBox!.right, 'waiting status sits left of Stop waiting').toBeLessThanOrEqual(after.stopWaitBox!.left + 0.5)
        expect(after.panelH, 'waiting stays 46 px row').toBe(46)
        for (const k of Object.keys(beforeSend.switches)) {
          expect(Math.abs(after.switches[k].left - beforeSend.switches[k].left), `switch ${k} left unchanged on Send->wait`).toBeLessThanOrEqual(1)
          expect(Math.abs(after.switches[k].right - beforeSend.switches[k].right), `switch ${k} right unchanged on Send->wait`).toBeLessThanOrEqual(1)
        }
        assertDocked(b, b.kb.pill_height, 'waiting sheet docked')
      }).toPass({ timeout: 5_000 })

      await tapCenter('[data-talker-action="cancel"]')
      await expect
        .poll(
          () =>
            phone.evaluate(() => [
              (window as any)._talker.state.phase,
              document.querySelector('.talker-panel')?.classList.contains('waiting') ?? false,
            ]),
          { timeout: 5_000 }
        )
        .toEqual(['idle', false])
      await tapCenter('.talker-close')
      await checkBar(s => expect([s.panel, s.sheet, s.kb.pill_on]).toEqual([null, null, false]))
      expect(pageErrors, 'no page errors').toEqual([])
    } finally {
      await phone.evaluate(() => {
        const w = window as any
        if (w.__vr7_touch_handler) {
          document.removeEventListener('touchstart', w.__vr7_touch_handler, true)
          delete w.__vr7_touch_handler
        }
        if ('__vr7_orig_goto' in w) {
          w._voice_talk_goto = w.__vr7_orig_goto
          delete w.__vr7_orig_goto
        }
        if (w.__vr7_orig_create) {
          window._create = w.__vr7_orig_create
          delete w.__vr7_orig_create
        }
        delete w.__vr7_creates
        delete w.__vr7_gotos
        delete w.__vr7_wait_touches
      })
      await closePanelIfOpen()
      await clearBox()
      await resizeCheck(910, 420)
    }
  })

  // Row 8: 669x951 upright touch sweep across focus/viewport/event orders with real #key_buttons, #talker, and #vault sparkle
  test('wide touch (8): at 669x951 touch, on-screen keyboard hides fallback voice launcher, folded panel, and sparkle across focus/viewport orders', async ({ browser }) => {
    let phone669Ctx: BrowserContext | null = null
    const extraInstalled: string[] = []
    try {
      for (const item of ['status', 'vault'] as const) {
        if (!(await setupPage.evaluate(t => !!window._item(`#${t}`, true), item))) {
          expect(await install(setupPage, item), `/_install ${item}`).toBeNull()
          await waitWritesSettled(setupPage, `#${item}`)
          const saved = await setupPage.evaluate(t => window._item(`#${t}`, true)?.saved_id ?? null, item)
          expect(saved, `#${item} installed by row 8 has a saved_id`).toBeTruthy()
          if (!createdIds.includes(saved!)) createdIds.push(saved!)
          extraInstalled.push(item)
        }
      }
      await expect.poll(() => setupPage.evaluate(() => window.__items.every(i => i.savedId && !i.saving)), { timeout: 60_000 }).toBe(true)

      phone669Ctx = await browser.newContext({ ...PHONE, viewport: { width: 669, height: 951 } })
      const p669 = await phone669Ctx.newPage()
      const p669Errors: string[] = []
      p669.on('pageerror', err => void p669Errors.push(err.message))
      await loadAdmin(p669)
      await expect.poll(() => p669.evaluate(() => (window as any)._key_buttons?.disposed === false), { timeout: 15_000 }).toBe(true)
      await expect.poll(() => p669.evaluate(() => (window as any)._talker?.disposed === false), { timeout: 15_000 }).toBe(true)
      await expect.poll(() => p669.evaluate(() => (window as any)._vault_sparkle?.disposed === false), { timeout: 15_000 }).toBe(true)

      // Seed fresh watcher state so the real #vault sparkle renders at 669x951, and reconcile #key_buttons
      // after #talker (same DOM order as after /_update key_buttons or a talker-first welcome)
      await p669.evaluate(() => {
        const st = window._item('#status', true) as any
        const vt = window._item('#vault', true) as any
        st._global_store._status = { hosts: { 'e2e-host': { publisher: 'bridge', updated: Date.now() } } }
        vt._global_store._bridge = {
          host: 'e2e-host',
          watcher: { name: 'claude-fable-5-2-max', took: '2026-12-18T00:00:00.000Z', state: 'watching', follows: [] },
        }
        ;(window as any)._vault_sparkle.show()
        ;(window as any)._key_buttons.dispose()
        ;(window._item('#key_buttons', true) as any).eval('key_buttons_reconcile()')
      })

      await expect(p669.locator('.vault-sparkle'), 'real sparkle visible at 669x951 before keyboard').toBeVisible()
      await expect(p669.locator(PILL), 'toolbar voice pill visible at 669x951 before keyboard').toBeVisible()
      await expect(p669.locator('.talker-launcher'), 'fallback voice launcher hidden while pill is drawn').toBeHidden()

      // 1. Real layout-viewport follows-keyboard resize (669x951 -> 669x615) BEFORE any viewport overrides:
      // real CSS `position: fixed; bottom: 6px` moves with the shortened viewport so an unhidden sparkle
      // paints directly on top of the tick mark (`z: 90 > 88`), while fallback launcher renders at `bottom: 88px`
      const preViolations: string[] = []
      await p669.setViewportSize({ width: 669, height: 951 - KEYBOARD_PX })
      await p669.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus())
      await expect(p669.locator(ABOVE), 'keyboard row shown on real 669x615 follows resize').toBeVisible()
      const realFollows = await p669.evaluate(() => {
        const keysEl = document.querySelector('[data-key-buttons="keyboard"]') as HTMLElement
        const doneEl = keysEl.querySelector('button[data-key="done"]') as HTMLElement
        const launcherEl = document.querySelector('.talker-launcher') as HTMLElement
        const sparkleEl = document.querySelector('.vault-sparkle') as HTMLElement
        const doneR = doneEl.getBoundingClientRect()
        const stack = document.elementsFromPoint(doneR.left + doneR.width / 2, doneR.top + doneR.height / 2)
        const doneIdx = stack.findIndex(n => n === doneEl || doneEl.contains(n))
        const sparkleIdx = stack.findIndex(n => n === sparkleEl || sparkleEl.contains(n))
        const launcherR = launcherEl.hidden ? null : launcherEl.getBoundingClientRect()
        const sparkleR = sparkleEl.hidden ? null : sparkleEl.getBoundingClientRect()
        return {
          keysHidden: keysEl.hidden,
          launcherHidden: launcherEl.hidden,
          sparkleHidden: sparkleEl.hidden,
          doneBox: [Math.round(doneR.left), Math.round(doneR.top), Math.round(doneR.right), Math.round(doneR.bottom)],
          launcherBox: launcherR ? [Math.round(launcherR.left), Math.round(launcherR.top), Math.round(launcherR.right), Math.round(launcherR.bottom)] : null,
          sparkleBox: sparkleR ? [Math.round(sparkleR.left), Math.round(sparkleR.top), Math.round(sparkleR.right), Math.round(sparkleR.bottom)] : null,
          doneTopmost: doneIdx === 0,
          sparkleAboveDone: sparkleIdx >= 0 && (doneIdx < 0 || sparkleIdx < doneIdx),
        }
      })
      if (!realFollows.launcherHidden) preViolations.push(`realFollows615: launcher visible at ${JSON.stringify(realFollows.launcherBox)}`)
      if (!realFollows.sparkleHidden) {
        preViolations.push(
          `realFollows615: sparkle visible at ${JSON.stringify(realFollows.sparkleBox)} over done ${JSON.stringify(realFollows.doneBox)} sparkleAboveDone=${realFollows.sparkleAboveDone}`
        )
      }
      if (realFollows.keysHidden || !realFollows.doneTopmost) {
        preViolations.push(`realFollows615: done not topmost (keysHidden=${realFollows.keysHidden}, doneTopmost=${realFollows.doneTopmost})`)
      }
      await p669.setViewportSize({ width: 669, height: 951 })
      await blur(p669)
      await p669.waitForTimeout(200)

      // 2. Open WIDE_B item editor so the generated sweep exercises both MindBox and an item editor
      await name(p669, WIDE_B)
      await p669.keyboard.press('Enter')
      const itemId = await p669.evaluate(label => window._item(label, true)!.id, WIDE_B)
      await expect(p669.locator(`#textarea-${itemId}`), 'item editor open for sweep').toBeFocused()
      await blur(p669)
      await p669.waitForTimeout(200)

      type SweepCase = {
        target: 'mindbox' | 'editor'
        mode: 'up_off0' | 'up_off250' | 'follows_off0' | 'follows_off38' | 'scale105_off366'
        order:
          | 'focus_then_vvResize'
          | 'vvResize_then_focus'
          | 'shrink_then_focus_noVVResize'
          | 'focus_then_shrink_vvScroll'
          | 'focus_then_shrink_winResize'
          | 'up_then_follows_winResize_vaultShow'
          | 'switch_editor_within_150ms'
        folded: boolean
      }
      const cases: SweepCase[] = []
      const targets: SweepCase['target'][] = ['mindbox', 'editor']
      const modes: SweepCase['mode'][] = ['up_off0', 'up_off250', 'follows_off0', 'follows_off38', 'scale105_off366']
      const orders: SweepCase['order'][] = [
        'focus_then_vvResize',
        'vvResize_then_focus',
        'shrink_then_focus_noVVResize',
        'focus_then_shrink_vvScroll',
        'focus_then_shrink_winResize',
        'up_then_follows_winResize_vaultShow',
        'switch_editor_within_150ms',
      ]
      for (const target of targets) {
        for (const mode of modes) {
          for (const order of orders) {
            cases.push({ target, mode, order, folded: false })
          }
        }
      }
      for (const mode of ['up_off250', 'follows_off0'] as const) {
        cases.push({ target: 'mindbox', mode, order: 'focus_then_vvResize', folded: true })
      }

      const sweep = await p669.evaluate(
        async ({ cases, itemId, kbdPx }) => {
          const view = window.visualViewport!
          const origInner = Object.getOwnPropertyDescriptor(window, 'innerHeight')!
          const origTall = window.innerHeight
          const origW = view.width
          const setVp = (innerH: number, vvH: number, offTop: number, scale: number) => {
            Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => innerH })
            Object.defineProperty(view, 'width', { configurable: true, get: () => origW / scale })
            Object.defineProperty(view, 'height', { configurable: true, get: () => vvH })
            Object.defineProperty(view, 'offsetTop', { configurable: true, get: () => offTop })
            Object.defineProperty(view, 'scale', { configurable: true, get: () => scale })
          }
          const resetVp = () => {
            Object.defineProperty(window, 'innerHeight', origInner)
            delete (view as any).width
            delete (view as any).height
            delete (view as any).offsetTop
            delete (view as any).scale
            view.dispatchEvent(new Event('resize'))
            window.dispatchEvent(new Event('resize'))
          }
          const modeSpec = (m: SweepCase['mode']) => {
            if (m === 'up_off0') return { innerH: origTall, vvH: origTall - kbdPx, offTop: 0, scale: 1 }
            if (m === 'up_off250') return { innerH: origTall, vvH: origTall - kbdPx, offTop: 250, scale: 1 }
            if (m === 'follows_off0') return { innerH: origTall - kbdPx, vvH: origTall - kbdPx, offTop: 0, scale: 1 }
            if (m === 'follows_off38') return { innerH: origTall - kbdPx, vvH: origTall - kbdPx, offTop: 38, scale: 1 }
            return { innerH: origTall, vvH: 585, offTop: 366, scale: 1.05 }
          }
          const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
          const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
          const mindbox = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          const editor = document.getElementById(`textarea-${itemId}`) as HTMLTextAreaElement

          const violations: string[] = []
          let checked = 0
          let foldedSupported = false
          try {
            const assertReset = (label: string) => {
              const keysEl = document.querySelector('[data-key-buttons="keyboard"]') as HTMLElement
              const pillEl = document.querySelector('[data-key-buttons="pill"]') as HTMLElement
              const sparkleEl = document.querySelector('.vault-sparkle') as HTMLElement
              const launcherEl = document.querySelector('.talker-launcher') as HTMLElement
              if (!keysEl.hidden || pillEl.hidden || sparkleEl.hidden || !launcherEl.hidden) {
                violations.push(
                  `${label}: reset state wrong (keys=${keysEl.hidden} pill=${pillEl.hidden} sparkle=${sparkleEl.hidden} launcher=${launcherEl.hidden})`
                )
              }
            }
            for (const c of cases) {
              ;(document.activeElement as HTMLElement | null)?.blur?.()
              resetVp()
              assertReset(`before ${c.target}/${c.mode}/${c.order}`)

              let wasFolded = false
              if (c.folded) {
                const t = (window as any)._talker
                const pillReg = (window as any)._key_buttons_pill
                if (!t.state.open) pillReg.press()
                if (!t.folded) pillReg.press()
                wasFolded = !!t.folded
                if (wasFolded) foldedSupported = true
                else continue
              }

              const el1 = c.target === 'mindbox' ? mindbox : editor
              const el2 = c.target === 'mindbox' ? editor : mindbox
              const sp = modeSpec(c.mode)

              if (c.order === 'focus_then_vvResize') {
                el1.focus()
                setVp(sp.innerH, sp.vvH, sp.offTop, sp.scale)
                view.dispatchEvent(new Event('resize'))
              } else if (c.order === 'vvResize_then_focus') {
                setVp(sp.innerH, sp.vvH, sp.offTop, sp.scale)
                view.dispatchEvent(new Event('resize'))
                el1.focus()
              } else if (c.order === 'shrink_then_focus_noVVResize') {
                setVp(sp.innerH, sp.vvH, sp.offTop, sp.scale)
                el1.focus()
              } else if (c.order === 'focus_then_shrink_vvScroll') {
                el1.focus()
                setVp(sp.innerH, sp.vvH, sp.offTop, sp.scale)
                view.dispatchEvent(new Event('scroll'))
              } else if (c.order === 'focus_then_shrink_winResize') {
                el1.focus()
                setVp(sp.innerH, sp.vvH, sp.offTop, sp.scale)
                window.dispatchEvent(new Event('resize'))
              } else if (c.order === 'up_then_follows_winResize_vaultShow') {
                el1.focus()
                setVp(origTall, sp.vvH, sp.offTop, sp.scale)
                view.dispatchEvent(new Event('resize'))
                setVp(sp.vvH, sp.vvH, sp.offTop, sp.scale)
                window.dispatchEvent(new Event('resize'))
                ;(window as any)._vault_sparkle.show()
              } else if (c.order === 'switch_editor_within_150ms') {
                el1.focus()
                setVp(sp.innerH, sp.vvH, sp.offTop, sp.scale)
                view.dispatchEvent(new Event('resize'))
                el1.blur()
                await wait(50)
                ;(window as any)._vault_sparkle.show()
                el2.focus()
              }

              checked++
              const keysEl = document.querySelector('[data-key-buttons="keyboard"]') as HTMLElement
              const doneEl = keysEl.querySelector('button[data-key="done"]') as HTMLElement
              const pillEl = document.querySelector('[data-key-buttons="pill"]') as HTMLElement
              const launcherEl = document.querySelector('.talker-launcher') as HTMLElement
              const panelEl = document.querySelector('.talker-panel') as HTMLElement
              const sparkleEl = document.querySelector('.vault-sparkle') as HTMLElement

              const tag = `${c.target}/${c.mode}/${c.order}${wasFolded ? '/folded' : ''}`
              const intended = c.order === 'switch_editor_within_150ms' ? el2 : el1
              if (document.activeElement !== intended) {
                violations.push(`${tag}: intended editor did not take focus`)
              }
              if (keysEl.hidden) {
                violations.push(`${tag}: keyboard row hidden`)
                continue
              }
              const doneR = doneEl.getBoundingClientRect()
              if (!pillEl.hidden) violations.push(`${tag}: toolbar pill visible with tick`)
              if (!launcherEl.hidden) {
                const lR = launcherEl.getBoundingClientRect()
                const stack = document.elementsFromPoint(doneR.left + doneR.width / 2, doneR.top + doneR.height / 2)
                const doneIdx = stack.findIndex(n => n === doneEl || doneEl.contains(n))
                const lIdx = stack.findIndex(n => n === launcherEl || launcherEl.contains(n))
                const behind = overlaps(lR, doneR) && doneIdx >= 0 && lIdx > doneIdx
                violations.push(
                  `${tag}: launcher visible (box=${Math.round(lR.left)},${Math.round(lR.top)}..${Math.round(lR.right)},${Math.round(lR.bottom)} done=${Math.round(doneR.left)},${Math.round(doneR.top)}..${Math.round(doneR.right)},${Math.round(doneR.bottom)} overlaps=${overlaps(lR, doneR)} behindTick=${behind})`
                )
              }
              if (wasFolded && (!panelEl.hidden || !(window as any)._talker.folded)) {
                violations.push(`${tag}: folded voice panel unfolded (hidden=${panelEl.hidden}, folded=${(window as any)._talker.folded})`)
              }
              if (!sparkleEl.hidden) {
                const sR = sparkleEl.getBoundingClientRect()
                const stack = document.elementsFromPoint(doneR.left + doneR.width / 2, doneR.top + doneR.height / 2)
                const doneIdx = stack.findIndex(n => n === doneEl || doneEl.contains(n))
                const sIdx = stack.findIndex(n => n === sparkleEl || sparkleEl.contains(n))
                const aboveZ = overlaps(sR, doneR) && sIdx >= 0 && (doneIdx < 0 || sIdx < doneIdx)
                const aboveY = sR.top < doneR.top
                violations.push(
                  `${tag}: sparkle visible (box=${Math.round(sR.left)},${Math.round(sR.top)}..${Math.round(sR.right)},${Math.round(sR.bottom)} done=${Math.round(doneR.left)},${Math.round(doneR.top)}..${Math.round(doneR.right)},${Math.round(doneR.bottom)} aboveZ=${aboveZ} aboveY=${aboveY})`
                )
              }

              if (wasFolded) {
                ;(document.activeElement as HTMLElement | null)?.blur?.()
                resetVp()
                assertReset(`after ${tag}`)
                const t = (window as any)._talker
                if (!t.folded) violations.push(`${tag}: folded flag lost after keyboard closed`)
                if (t.state.open) {
                  ;(window as any)._key_buttons_pill.press()
                  ;(document.querySelector('.talker-close') as HTMLButtonElement | null)?.click()
                }
              }
            }
          } finally {
            ;(document.activeElement as HTMLElement | null)?.blur?.()
            resetVp()
          }
          return { checked, foldedSupported, violations }
        },
        { cases, itemId, kbdPx: KEYBOARD_PX }
      )

      await p669.waitForTimeout(200)
      const allViolations = [...preViolations, ...sweep.violations]
      expect(sweep.checked, 'every generated case ran').toBeGreaterThanOrEqual(72)
      expect(sweep.foldedSupported, 'folded voice panel sweep cases ran').toBe(true)
      expect(allViolations, `no voice launcher, unfolded panel, or sparkle visible with keyboard row (${allViolations.length} violations)`).toEqual([])

      await expect(p669.locator(ABOVE), 'keyboard row hidden after sweep').toBeHidden()
      await expect(p669.locator(PILL), 'toolbar voice pill restored after keyboard closes').toBeVisible()
      await expect(p669.locator('.vault-sparkle'), 'sparkle restored after keyboard closes').toBeVisible()
      await expect(p669.locator('.talker-launcher'), 'fallback voice launcher stays hidden after keyboard closes').toBeHidden()
      expect(p669Errors, 'no page errors in 669x951 sweep').toEqual([])
    } finally {
      await phone669Ctx?.close().catch(() => {})
      if (extraInstalled.length > 0 && setupPage && !setupPage.isClosed()) {
        await setupPage
          .evaluate(names => {
            if (names.includes('vault')) (window as any)._vault_sparkle?.dispose?.()
            for (const name of names) window._item(`#${name}`, true)?.delete(false)
          }, extraInstalled)
          .catch(() => {})
        await expect.poll(() => setupPage.evaluate(() => window.__items.every(i => !i.saving)), { timeout: 30_000 }).toBe(true).catch(() => {})
      }
    }
  })
})

test('keyboard row inserts characters, matches typing in box and editor, undoes, and adapts across widths', async ({
  browser,
  browserName,
}) => {
  const PHONE_UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1'
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const pageErrors: string[] = []
  let reloading = false
  const isWebKitReloadAbort = (err: Error) =>
    browserName === 'webkit' &&
    reloading &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)

  const uniq = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  const tagSuffix = `e2e_kb_tag_${uniq}`
  const tagFixture = `#${tagSuffix}`
  const editFixture = `#e2e_kb_edit_${uniq}`
  const editInitial = `${editFixture}\nhello world`

  let phoneCtx: BrowserContext | null = null
  let phone: Page | null = null
  let beforeIds: Set<string> | undefined
  let hadKeyButtons = false
  const createdIds: string[] = []

  try {
    phoneCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      userAgent: PHONE_UA,
    })
    await phoneCtx.addInitScript(() => {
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
    phone = await phoneCtx.newPage()
    phone.on('pageerror', err => {
      if (!isWebKitReloadAbort(err)) pageErrors.push(err.message)
    })

    // Publisher account at `/` enables haptic root checks and the final Page reload.
    expect(await interceptMindItems(phone), 'mind.items local checkout required').toBe(true)
    await phoneCtx.addInitScript(
      ([tok, sec]) => {
        localStorage.setItem('mindpage_github_token', tok)
        localStorage.setItem('mindpage_secret', sec)
        localStorage.setItem('mindpage_kdf', 'off')
      },
      [FAKE_GITHUB_TOKEN, secretFor(ADMIN, 'kb-row-secret')] as const,
    )
    reloading = true
    try {
      await loadUser(phone, ADMIN)
      await waitForApp(phone)
    } finally {
      reloading = false
    }
    beforeIds = new Set(await phone.evaluate(() => window.__items.map(i => i.savedId).filter((id): id is string => !!id)))
    hadKeyButtons = await phone.evaluate(() => !!window._item('#key_buttons', true))

    if (hadKeyButtons) {
      // warm emulator: always update #key_buttons from the local mind.items checkout so a rerun
      // never exercises an older release even when its controller hash matches the old item
      let out: string | null | undefined
      const result = phone
        .evaluate(
          text =>
            Promise.resolve(window._create(text, { command: true, return_alerts: true })).then(out =>
              typeof out == 'string' ? out : null
            ),
          '/_update key_buttons'
        )
        .then(r => (out = r))
      const settledOr = (button: string) => async () =>
        out !== undefined || (await phone!.locator('.modal').getByText(button, { exact: true }).isVisible())
      await expect.poll(settledOr('OK'), { message: '/_update key_buttons', timeout: 120_000 }).toBe(true)
      if (out === undefined) {
        await phone.locator('.modal').getByText('OK', { exact: true }).click()
        await expect.poll(settledOr('Skip'), { message: '/_update key_buttons after OK', timeout: 30_000 }).toBe(true)
        if (out === undefined) await phone.locator('.modal').getByText('Skip', { exact: true }).click()
        await result
      }
      expect(out ?? null, '/_update key_buttons succeeded').toBeNull()
    } else {
      expect(await install(phone, 'util/core'), '/_install util/core').toBeNull()
      expect(await install(phone, 'key_buttons'), '/_install key_buttons').toBeNull()
    }
    // allow up to 60 s right after sign-in in case WebKit hits a cold emulator Write/channel backoff
    await expect
      .poll(
        () =>
          phone!.evaluate(() =>
            (window.__items as any[]).every(raw => !!raw.savedId && !raw.saving && !raw.saveTask && !(raw.unackedWrites?.length ?? 0))
          ),
        { message: '#key_buttons writes settled', timeout: 60_000 }
      )
      .toBe(true)
    if (!hadKeyButtons) {
      reloading = true
      try {
        await phone.reload()
        await waitForApp(phone)
      } finally {
        reloading = false
      }
    }
    await expect
      .poll(
        () =>
          phone!.evaluate(
            () =>
              (window as any)._key_buttons?.disposed === false &&
              (window as any)._key_buttons?.code === (window._item('#key_buttons', true) as any)?.deephash
          ),
        { message: '#key_buttons controller reconciled to current item code', timeout: 15_000 }
      )
      .toBe(true)

    await phone.evaluate(
      ([t1, t2]) => {
        void window._create(t1)
        void window._create(t2)
      },
      [`${tagFixture} keyboard row tag fixture`, editInitial] as const
    )
    await waitWritesSettled(phone, tagFixture)
    await waitWritesSettled(phone, editFixture)
    for (const id of await phone.evaluate(
      existing => window.__items.map(i => i.savedId).filter((id): id is string => !!id && !existing.includes(id)),
      [...beforeIds]
    )) {
      if (!createdIds.includes(id)) createdIds.push(id)
    }

    expect(await phone.evaluate(() => matchMedia('(pointer: coarse)').matches), 'coarse pointer').toBe(true)
    await expect(phone.locator(BAR)).toBeVisible()
    const LOOK: Look = await phone.evaluate(() => (window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK'))
    const above = phone.locator(ABOVE)
    const press = tap(phone, ABOVE)
    const box = phone.locator('#textarea-mindbox')
    const modal = phone.locator('.modal')

    const focusBoxWithKeyboard = async () => {
      await phone!.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus())
      await expect(box).toBeFocused()
      await keyboard(phone!, 'up')
      await expect(above).toBeVisible()
    }
    const setCaret = (selector: string, start: number, end = start) =>
      phone!.evaluate(
        ([sel, s, e]) => {
          const el = document.querySelector(sel) as HTMLTextAreaElement
          el.setSelectionRange(s, e)
        },
        [selector, start, end] as const
      )
    const getCaret = (selector: string) =>
      phone!.evaluate(sel => {
        const el = document.querySelector(sel) as HTMLTextAreaElement
        return [el.selectionStart, el.selectionEnd] as [number, number]
      }, selector)
    const boxSnapshot = () =>
      phone!.evaluate(() => {
        const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const marks = Array.from(document.querySelectorAll('.header .backdrop mark'), m => m.textContent)
        const matching = document.querySelector('.header .status .counts .matching')?.textContent?.trim() ?? null
        const target = (document.querySelector('.container.target mark.label') as HTMLElement | null)?.title ?? null
        return {
          value: el.value,
          applied: (window as any)._mindboxApplied ?? null,
          marks,
          matching,
          target,
        }
      })

    // ---- Phase 1: MindBox — hash & slash live behavior vs typing, all 5 character keys, undo
    await focusBoxWithKeyboard()

    // 1a. Typed `#tag`: record what MindBox does on input (backdrop <mark>, search ranking, matching count, applied query)
    await phone.keyboard.type(tagFixture)
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied), { message: 'typed #tag applied' }).toBe(tagFixture)
    const typedHash = await boxSnapshot()
    expect(typedHash.marks, 'typed #tag highlighted in backdrop').toContain(tagFixture)
    expect(typedHash.matching, 'typed #tag shows matching item count').toMatch(/1 matching item/)
    expect(typedHash.target, 'typed #tag targets fixture item').toBe(tagFixture)

    // Clear and repeat using the keyboard row's `#` button
    await phone.evaluate(() => (window as any).MindBox.set(''))
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied)).toBe('')
    await focusBoxWithKeyboard()
    await press('hash')
    await expect(box, 'MindBox keeps focus after tapping #').toBeFocused()
    await expect(box).toHaveValue('#')
    expect(await getCaret('#textarea-mindbox')).toEqual([1, 1])
    await phone.keyboard.type(tagSuffix)
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied), { message: 'tapped #tag applied' }).toBe(tagFixture)
    const tappedHash = await boxSnapshot()
    expect(tappedHash, 'tapped # produces identical MindBox backdrop, search and target state as typing #').toEqual(typedHash)

    // 1b. Typed `/` vs tapped `/` (leading slash disables search and enters command mode)
    await setCaret('#textarea-mindbox', 0, tagFixture.length)
    await phone.keyboard.type('/')
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied), { message: 'typed / applied' }).toBe('/')
    const typedSlash = await boxSnapshot()
    expect(typedSlash.matching, 'typed / disables search matching').toBeNull()
    expect(typedSlash.target, 'typed / clears search target').toBeNull()

    // Restore active search match, select all, and tap `/` to verify selection replacement + search disable
    await phone.evaluate(q => (window as any).MindBox.set(q), tagFixture)
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied)).toBe(tagFixture)
    await focusBoxWithKeyboard()
    await setCaret('#textarea-mindbox', 0, tagFixture.length)
    await press('slash')
    await expect(box, 'MindBox keeps focus after tapping /').toBeFocused()
    await expect(box).toHaveValue('/')
    expect(await getCaret('#textarea-mindbox')).toEqual([1, 1])
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied), { message: 'tapped / applied' }).toBe('/')
    const tappedSlash = await boxSnapshot()
    expect(tappedSlash, 'tapped / produces identical MindBox command-mode state as typing /').toEqual(typedSlash)

    // Compose `/_times` using tapped `_` + typed `times` + tapped `done` to confirm built-in command execution
    await press('underscore')
    await expect(box, 'MindBox keeps focus after tapping _').toBeFocused()
    await expect(box).toHaveValue('/_')
    await phone.keyboard.type('times')
    await press('done')
    await expect(modal, '/_times command ran from tapped / and _').toBeVisible()
    await expect(modal).toContainText('/_times: no item selected')
    await phone.keyboard.press('Escape')
    await expect(modal).toBeHidden()

    // 1c. Every new character button inserts at the caret in MindBox, keeps focus, and one undo takes a character back
    await phone.evaluate(() => (window as any).MindBox.set('ab'))
    await focusBoxWithKeyboard()
    await setCaret('#textarea-mindbox', 1, 1)
    const chars: [string, string][] = [
      ['slash', '/'],
      ['underscore', '_'],
      ['hash', '#'],
      ['backtick', '`'],
      ['percent', '%'],
    ]
    let expectedVal = 'ab'
    let caretPos = 1
    for (const [keyName, ch] of chars) {
      await press(keyName)
      expectedVal = expectedVal.slice(0, caretPos) + ch + expectedVal.slice(caretPos)
      caretPos += 1
      await expect(box, `MindBox keeps focus after tapping ${keyName}`).toBeFocused()
      await expect(box, `MindBox inserted ${ch} at caret`).toHaveValue(expectedVal)
      expect(await getCaret('#textarea-mindbox'), `MindBox caret advanced after ${keyName}`).toEqual([caretPos, caretPos])
    }
    // Single isolated character insertion + one undo takes that character back (in both Chromium and WebKit)
    await phone.evaluate(() => (window as any).MindBox.set('hello'))
    await focusBoxWithKeyboard()
    await setCaret('#textarea-mindbox', 5, 5)
    await press('percent')
    await expect(box).toHaveValue('hello%')
    await expect(box).toBeFocused()
    await phone.keyboard.press('ControlOrMeta+z')
    await expect(box, 'one undo takes back the inserted character in MindBox').toHaveValue('hello')
    await expect(box, 'MindBox keeps focus after undo').toBeFocused()

    await phone.evaluate(() => (window as any).MindBox.set(''))
    await blur(phone)
    await keyboard(phone, 'down')
    await expect(above).toBeHidden()

    // ---- Phase 2: Item editor — all 5 character keys at caret & over selection, immediate input/draft check, backdrop, undo
    await name(phone, editFixture)
    await phone.keyboard.press('Enter')
    const editId = await phone.evaluate(label => window._item(label, true)!.id, editFixture)
    const edSel = `#textarea-${editId}`
    const ed = phone.locator(edSel)
    await expect(ed).toBeFocused()
    await expect(ed).toHaveValue(editInitial)
    await keyboard(phone, 'up')
    await expect(above).toBeVisible()

    // One undo in item editor right after opening (a clean undo boundary in both Chromium and
    // WebKit; WebKit coalesces multiple back-to-back typing edits within one open edit session)
    await setCaret(edSel, editFixture.length + 1, editFixture.length + 1)
    await press('slash')
    await expect(ed).toHaveValue(`${editFixture}\n/hello world`)
    await expect(ed).toBeFocused()
    await phone.keyboard.press('ControlOrMeta+z')
    await expect(ed, 'one undo takes back the inserted character in item editor').toHaveValue(editInitial)
    await expect(ed, 'item editor keeps focus after undo').toBeFocused()

    // Tap each character at the middle of line 2 (`hello| world`)
    let edVal = editInitial
    let edPos = editFixture.length + 1 + 5
    await setCaret(edSel, edPos, edPos)
    for (const [keyName, ch] of chars) {
      await press(keyName)
      edVal = edVal.slice(0, edPos) + ch + edVal.slice(edPos)
      edPos += 1
      await expect(ed, `item editor keeps focus after tapping ${keyName}`).toBeFocused()
      await expect(ed, `item editor inserted ${ch} at caret`).toHaveValue(edVal)
      expect(await getCaret(edSel), `item editor caret advanced after ${keyName}`).toEqual([edPos, edPos])
    }

    // Selection replacement: immediately after the first backtick replaces `/_#`% world`, before
    // any subsequent typing, verify exactly one `input` event, exact value, caret and live draft
    const selStart = edVal.indexOf('/_#`% world')
    const expectedAfterTick = edVal.slice(0, selStart) + '`' + edVal.slice(selStart + '/_#`% world'.length)
    await setCaret(edSel, selStart, selStart + '/_#`% world'.length)
    await phone.evaluate(sel => {
      const el = document.querySelector(sel) as HTMLTextAreaElement
      ;(window as any).__kbInputCount = 0
      const onInput = () => {
        ;(window as any).__kbInputCount++
      }
      ;(window as any).__kbOnInput = onInput
      el.addEventListener('input', onInput)
    }, edSel)
    await press('backtick')
    const afterFirstTick = await phone.evaluate(
      ([sel, id]) => {
        const el = document.querySelector(sel) as HTMLTextAreaElement
        el.removeEventListener('input', (window as any).__kbOnInput)
        delete (window as any).__kbOnInput
        const count = (window as any).__kbInputCount as number
        delete (window as any).__kbInputCount
        const draft = ((window as any).__items as any[]).find(it => it.id == id)?.editorText ?? null
        return {
          count,
          value: el.value,
          caret: [el.selectionStart, el.selectionEnd] as [number, number],
          draft,
        }
      },
      [edSel, editId] as const
    )
    expect(afterFirstTick.count, 'first backtick selection replacement fires exactly one input event').toBe(1)
    expect(afterFirstTick.value, 'first backtick replaces selection with exact value').toBe(expectedAfterTick)
    expect(afterFirstTick.caret, 'caret advances to selection start + 1 right after backtick').toEqual([selStart + 1, selStart + 1])
    expect(afterFirstTick.draft, 'live item.editorText draft updates right after backtick').toBe(expectedAfterTick)

    // Finish inline code + tag to verify backdrop rendering
    await phone.keyboard.type('ok')
    await press('backtick')
    await phone.keyboard.type(' ')
    await press('hash')
    await phone.keyboard.type('note')
    const edBackdrop = await phone.evaluate(id => {
      const container = document.querySelector(`[data-item-id="${id}"]`)!
      const code = Array.from(container.querySelectorAll('.backdrop span.code'), s => s.textContent)
      const marks = Array.from(container.querySelectorAll('.backdrop mark'), m => m.textContent)
      const draft = ((window as any).__items as any[]).find(it => it.id == id)?.editorText ?? null
      return { code, marks, draft }
    }, editId)
    expect(edBackdrop.code, 'backtick buttons highlight inline code in item backdrop').toContain('`ok`')
    expect(edBackdrop.marks, 'hash button highlights tag in item backdrop').toContain('#note')
    expect(edBackdrop.draft, 'item draft tracks inserted characters').toBe(await ed.inputValue())

    // Close dirty item editor via real keyboard Escape + Discard modal
    await phone.keyboard.press('Escape')
    await expect(modal, 'discard confirmation opens for unsaved edits').toContainText('Discard unsaved changes')
    await modal.locator('.button.confirm', { hasText: /^Discard$/ }).click()
    await expect(modal).toBeHidden()
    await expect.poll(() => phone!.evaluate(label => (window._item(label, true) as any).editing, editFixture)).toBe(false)
    expect(await phone.evaluate(label => window._item(label, true)!.text, editFixture)).toBe(editInitial)
    await keyboard(phone, 'down')

    // ---- Phase 3: MindBox layout across widths (320 seven packed 272, 334 seven spaced 284,
    //      375 eight spaced 322, 390 nine packed 348, 402 nine spaced 360) + 12 px bar-swallowed
    //      action gap + visible Clear/Create icons, labels & tints + screenshots (Body layout)
    const MB_SEVEN = ['slash', 'underscore', 'hash', 'outdent', 'indent', 'clear', 'done']
    const MB_EIGHT = ['slash', 'underscore', 'hash', 'backtick', 'outdent', 'indent', 'clear', 'done']
    const WIDTHS = [
      { width: 320, height: 844, names: MB_SEVEN, spaced: false, barWidth: 272 },
      { width: 334, height: 951, names: MB_SEVEN, spaced: true, barWidth: 284 },
      { width: 375, height: 844, names: MB_EIGHT, spaced: true, barWidth: 322 },
      { width: 390, height: 844, names: ABOVE_MINDBOX_NAMES, spaced: false, barWidth: 348 },
      { width: 402, height: 874, names: ABOVE_MINDBOX_NAMES, spaced: true, barWidth: 360 },
    ]
    const parseRgba = (s: string) => {
      const m = s.match(/^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/)
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null
    }
    const EXPECTED_CHARS: Record<string, string> = {
      slash: '/',
      underscore: '_',
      hash: '#',
      backtick: '`',
      percent: '%',
    }
    await phone.evaluate(() => (window as any).MindBox.set('/_update '))
    for (const { width, height, names, spaced, barWidth } of WIDTHS) {
      await keyboard(phone, 'down')
      await phone.setViewportSize({ width, height })
      await expect.poll(() => phone!.evaluate(() => window.visualViewport?.width)).toBe(width)
      await phone.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus())
      await expect(box).toBeFocused()
      const [viewH] = await keyboard(phone, 'up')
      await expect(above).toBeVisible()
      await expect.poll(async () => (await rowLook(phone!, ABOVE)).names, { message: `visible keys at ${width}px` }).toEqual(names)
      await expect(phone.locator(`${ABOVE} > button[data-key="clear"]`), `Clear button visible at ${width}px`).toBeVisible()
      await expect(phone.locator(`${ABOVE} > button[data-key="clear"] > svg`), `Clear icon visible at ${width}px`).toBeVisible()
      await expect(phone.locator(`${ABOVE} > button[data-key="done"]`), `Create button visible at ${width}px`).toBeVisible()
      await expect(phone.locator(`${ABOVE} > button[data-key="done"] > svg`), `Create icon visible at ${width}px`).toBeVisible()

      const geom = await phone.evaluate(
        ([sel, vw, vh]) => {
          const bar = document.querySelector<HTMLElement>(sel)!
          const barRect = bar.getBoundingClientRect()
          const barStyle = getComputedStyle(bar)
          const barBackdrop =
            barStyle.backdropFilter && barStyle.backdropFilter !== 'none'
              ? barStyle.backdropFilter
              : ((barStyle as unknown as { webkitBackdropFilter?: string }).webkitBackdropFilter ?? '')
          const visible = Array.from(bar.children).filter(el => !(el as HTMLElement).hidden) as HTMLElement[]
          const btns = visible.map(b => {
            const r = b.getBoundingClientRect()
            const bs = getComputedStyle(b)
            const pl = parseFloat(bs.paddingLeft) || 0
            const pr = parseFloat(bs.paddingRight) || 0
            const contentLeft = Math.round(r.left + pl)
            const contentRight = Math.round(r.right - pr)
            const contentWidth = Math.round(r.width - pl - pr)
            const glyph = b.querySelector('svg, .key-buttons-char') as HTMLElement | null
            const gr = glyph?.getBoundingClientRect() ?? null
            const hit = document.elementFromPoint(r.left + pl + contentWidth / 2, r.top + r.height / 2)
            const cornerHit = document.elementFromPoint(r.left + pl + 2, r.top + 2)
            return {
              name: b.dataset.key!,
              ariaLabel: b.getAttribute('aria-label'),
              title: b.title,
              svgPath: b.querySelector('svg path')?.getAttribute('d') ?? null,
              left: Math.round(r.left),
              top: Math.round(r.top),
              right: Math.round(r.right),
              bottom: Math.round(r.bottom),
              width: Math.round(r.width),
              height: Math.round(r.height),
              contentLeft,
              contentRight,
              contentWidth,
              contentCenterX: +(r.left + pl + contentWidth / 2).toFixed(1),
              glyphCenterX: gr ? +(gr.left + gr.width / 2).toFixed(1) : null,
              inside: r.left >= -0.01 && r.right <= vw + 0.01 && r.top >= -0.01 && r.bottom <= vh + 0.01,
              hitSelf: hit === b || b.contains(hit),
              hitCornerSelf: cornerHit === b || b.contains(cornerHit),
              hasSvg: !!b.querySelector('svg'),
              charText: b.querySelector('.key-buttons-char')?.textContent ?? null,
              color: bs.color,
              bg: bs.backgroundColor,
              shadow: bs.boxShadow,
              touchAction: bs.touchAction,
            }
          })
          // scan the horizontal midline every 2 px: typing/indent & Clear/Create must be contiguous,
          // and ONLY the 12 px bar-swallowed margin between indent and clear hits the bar itself
          const indentBox = btns.find(b => b.name === 'indent')!
          const clearBox = btns.find(b => b.name === 'clear')!
          const midY = barRect.top + barRect.height / 2
          const unexpectedMissX: number[] = []
          let gapHitsBar = 0
          for (let x = Math.ceil(barRect.left + 1); x <= Math.floor(barRect.right - 1); x += 2) {
            const h = document.elementFromPoint(x, midY)
            const inActionGap = x >= indentBox.right && x < clearBox.left
            if (inActionGap) {
              if (h === bar) gapHitsBar++
              else unexpectedMissX.push(x)
            } else if (!h || !visible.some(b => h === b || b.contains(h))) {
              unexpectedMissX.push(x)
            }
          }
          const overlaps: [string, string][] = []
          for (let i = 0; i < btns.length; i++) {
            for (let j = i + 1; j < btns.length; j++) {
              const a = btns[i]!
              const b = btns[j]!
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
                overlaps.push([a.name, b.name])
              }
            }
          }
          return {
            barClass: bar.className,
            barBox: {
              left: Math.round(barRect.left),
              right: Math.round(barRect.right),
              width: Math.round(barRect.width),
              height: Math.round(barRect.height),
            },
            barLook: {
              bg: barStyle.backgroundColor,
              radii: [
                barStyle.borderTopLeftRadius,
                barStyle.borderTopRightRadius,
                barStyle.borderBottomRightRadius,
                barStyle.borderBottomLeftRadius,
              ],
              backdrop: barBackdrop,
              shadow: barStyle.boxShadow,
              pointerEvents: barStyle.pointerEvents,
              touchAction: barStyle.touchAction,
              userSelect: barStyle.userSelect,
            },
            unexpectedMissX,
            gapHitsBar,
            btns,
            overlaps,
          }
        },
        [ABOVE, width, viewH] as const
      )
      const barRgba = parseRgba(geom.barLook.bg)
      expect(barRgba, `keyboard bar computed background at ${width}px (${geom.barLook.bg})`).not.toBeNull()
      expect(barRgba!.slice(0, 3), `keyboard bar white glass RGB at ${width}px`).toEqual([255, 255, 255])
      expect(Math.abs(barRgba![3]! - 0.25) <= 0.01, `keyboard bar translucent alpha at ${width}px (${geom.barLook.bg})`).toBe(true)
      expect(geom.barLook.radii, `keyboard bar capsule radius at ${width}px`).toEqual(['16px', '16px', '16px', '16px'])
      expect(geom.barLook.backdrop, `keyboard bar blur filter at ${width}px`).toMatch(/blur\(4px\)/)
      expect(geom.barLook.backdrop, `keyboard bar saturate filter at ${width}px`).toMatch(/saturate\((1\.5|150%)\)/)
      expect(geom.barLook.shadow, `keyboard bar rim shadow at ${width}px`).not.toBe('none')
      expect(geom.barLook.pointerEvents, `keyboard bar captures surface presses at ${width}px`).toBe('auto')
      expect(geom.barLook.touchAction, `keyboard bar blocks scroll gestures at ${width}px`).toBe('none')
      expect(geom.barLook.userSelect, `keyboard bar blocks selection at ${width}px`).toBe('none')
      expect(geom.overlaps, `no overlaps at ${width}px`).toEqual([])
      expect(geom.unexpectedMissX, `typing/indent & pair contiguous, only 12 px action margin hits bar at ${width}px`).toEqual([])
      expect(geom.gapHitsBar, `12 px action margin hits bar surface at ${width}px`).toBeGreaterThanOrEqual(4)
      expect(geom.barClass.split(/\s+/).includes('spaced'), `spaced class at ${width}px`).toBe(spaced)
      expect(geom.barBox.width, `MindBox bar width at ${width}px`).toBe(barWidth)
      const expectedWidths = aboveWidths(names, spaced, LOOK)
      expect(geom.btns[0]!.left, `first button flush with bar left at ${width}px`).toBe(geom.barBox.left)
      expect(geom.btns[geom.btns.length - 1]!.right, `last button flush with bar right at ${width}px`).toBe(geom.barBox.right)
      expect(geom.barBox.right, `bar right margin at ${width}px`).toBe(width - LOOK.edge)
      for (let i = 0; i < geom.btns.length; i++) {
        const b = geom.btns[i]!
        expect([b.width, b.height, b.contentWidth, b.inside, b.hitSelf], `${b.name} box at ${width}px`).toEqual([
          expectedWidths[i],
          LOOK.size,
          LOOK.size,
          true,
          true,
        ])
        if (i > 0) {
          const expectedGap = b.name === 'clear' ? LOOK.group - LOOK.gap : 0
          expect(b.left - geom.btns[i - 1]!.right, `edge gap between ${geom.btns[i - 1]!.name} and ${b.name} at ${width}px`).toBe(expectedGap)
        }
        if (i > 0 && i < geom.btns.length - 1) {
          expect(b.hitCornerSelf, `${b.name} former circular corner hits button at ${width}px`).toBe(true)
        }
        expect(Math.abs(b.glyphCenterX! - b.contentCenterX) <= 1, `${b.name} glyph stays centred on its 32px slot at ${width}px`).toBe(true)
        expect(b.left, `${b.name} left margin at ${width}px`).toBeGreaterThanOrEqual(LOOK.edge)
        expect(b.right, `${b.name} right margin at ${width}px`).toBeLessThanOrEqual(width - LOOK.edge)
        expect(Math.abs(b.bottom - (viewH - LOOK.above)) <= 1, `${b.name} sits above keyboard at ${width}px`).toBe(true)
        const expectedColor =
          b.name === 'clear' ? 'rgb(255, 187, 187)' : b.name === 'done' ? 'rgb(153, 255, 153)' : 'rgb(255, 255, 255)'
        expect(b.color, `${b.name} sign colour at ${width}px`).toBe(expectedColor)
        expect(b.bg, `${b.name} transparent button background at ${width}px`).toBe('rgba(0, 0, 0, 0)')
        expect(b.shadow, `${b.name} no per-button shadow at ${width}px`).toBe('none')
        expect(b.touchAction, `${b.name} blocks scroll gestures at ${width}px`).toBe('none')
        if (b.name in EXPECTED_CHARS) {
          expect([b.hasSvg, b.charText], `${b.name} drawn as exact text glyph at ${width}px`).toEqual([false, EXPECTED_CHARS[b.name]])
        } else {
          expect([b.hasSvg, b.charText], `${b.name} drawn as svg icon at ${width}px`).toEqual([true, null])
        }
      }
      // MindBox controls keep their exact right-aligned glyph slots, labels, icons & separation at every width
      const byName = new Map(geom.btns.map(b => [b.name, b]))
      const expectedTop = Math.round(viewH - LOOK.above - LOOK.size)
      const lastChar = names[names.length - 5]!
      expect(byName.get('outdent')!.contentLeft, `outdent fixed glyph slot left at ${width}px`).toBe(width - LOOK.edge - 158)
      expect(byName.get('indent')!.contentLeft, `indent fixed glyph slot left at ${width}px`).toBe(width - LOOK.edge - 120)
      expect(byName.get('clear')!.contentLeft, `clear fixed glyph slot left at ${width}px`).toBe(width - LOOK.edge - 70)
      expect(byName.get('done')!.contentLeft, `create fixed glyph slot left at ${width}px`).toBe(width - LOOK.edge - 32)
      expect(byName.get('outdent')!.contentLeft - byName.get(lastChar)!.contentRight, `group glyph gap at ${width}px`).toBe(spaced ? LOOK.group : LOOK.gap)
      expect(byName.get('clear')!.contentLeft - byName.get('indent')!.contentRight, `action glyph gap at ${width}px`).toBe(LOOK.group)
      expect(byName.get('done')!.contentLeft - byName.get('clear')!.contentRight, `pair inner gap at ${width}px`).toBe(LOOK.gap)
      expect(byName.get('clear')!.ariaLabel, `Clear label at ${width}px`).toBe('Clear the box')
      expect(byName.get('clear')!.svgPath, `Clear cross icon at ${width}px`).toBe('M4.5 4.5l7 7M11.5 4.5l-7 7')
      expect(byName.get('done')!.ariaLabel, `Create label at ${width}px`).toBe('Create from the box (Shift+Enter)')
      expect(byName.get('done')!.svgPath, `Create plus icon at ${width}px`).toBe('M8 3.5v9M3.5 8h9')
      for (const k of ['outdent', 'indent', 'clear', 'done']) {
        expect(Math.abs(byName.get(k)!.top - expectedTop) <= 1, `${k} fixed top at ${width}px`).toBe(true)
      }

      const clipH = Math.min(100, viewH)
      await shot(phone, `keyboard_row_${browserName}_${width}`, { x: 0, y: Math.max(0, viewH - clipH), width, height: clipH })
      if (width === 390) {
        await shot(phone, `s4_pair_body_${browserName}`, { x: 0, y: Math.max(0, viewH - clipH), width, height: clipH })
      }
    }

    // ---- Phase 4: Trusted taps in former gaps & former circular corner send keys and keep focus (at 402x874)
    await phone.evaluate(() => (window as any).MindBox.set(''))
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied)).toBe('')
    await focusBoxWithKeyboard()
    const pts = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
      const slot = (key: string) => {
        const b = bar.querySelector<HTMLElement>(`button[data-key="${key}"]`)!
        const r = b.getBoundingClientRect()
        const cs = getComputedStyle(b)
        const pl = parseFloat(cs.paddingLeft) || 0
        const pr = parseFloat(cs.paddingRight) || 0
        return { left: r.left + pl, right: r.right - pr, top: r.top, bottom: r.bottom }
      }
      const slash = slot('slash')
      const hash = slot('hash')
      const percent = slot('percent')
      const midY = (slash.top + slash.bottom) / 2
      return {
        former6pxGap: { x: slash.right + 2, y: midY },
        former18pxGap: { x: percent.right + 8, y: midY },
        formerCorner: { x: hash.left + 2, y: hash.top + 2 },
      }
    }, ABOVE)
    // Former 6 px gap (+2 px right of slash glyph) sends slash and keeps MindBox focused
    await phone.touchscreen.tap(pts.former6pxGap.x, pts.former6pxGap.y)
    await expect(box, 'trusted tap in former 6 px gap inserts slash').toHaveValue('/')
    await expect(box, 'MindBox keeps focus after tap in former 6 px gap').toBeFocused()
    // Former 18 px group gap (+8 px right of percent glyph) sends percent and keeps MindBox focused
    await phone.touchscreen.tap(pts.former18pxGap.x, pts.former18pxGap.y)
    await expect(box, 'trusted tap in former 18 px group gap inserts percent').toHaveValue('/%')
    await expect(box, 'MindBox keeps focus after tap in former 18 px group gap').toBeFocused()
    // Former circular corner (+2,+2 inside hash 32x32 glyph square) sends hash and keeps MindBox focused
    await phone.touchscreen.tap(pts.formerCorner.x, pts.formerCorner.y)
    await expect(box, 'trusted tap at former circular corner inserts hash').toHaveValue('/%#')
    await expect(box, 'MindBox keeps focus after tap at former circular corner').toBeFocused()
    // Direct press on the bar itself is prevented and stopped without blurring MindBox
    const barSurface = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
      let leaked = false
      const onWin = () => {
        leaked = true
      }
      window.addEventListener('mousedown', onWin)
      window.addEventListener('click', onWin)
      const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      const cl = new MouseEvent('click', { bubbles: true, cancelable: true })
      bar.dispatchEvent(md)
      bar.dispatchEvent(cl)
      window.removeEventListener('mousedown', onWin)
      window.removeEventListener('click', onWin)
      return { mdPrevented: md.defaultPrevented, clPrevented: cl.defaultPrevented, leaked }
    }, ABOVE)
    expect(barSurface, 'keyboard bar absorbs direct presses without leaking to window').toEqual({
      mdPrevented: true,
      clPrevented: true,
      leaked: false,
    })
    await expect(box, 'MindBox keeps focus after direct bar press').toBeFocused()
    await expect(box, 'direct bar press inserts no text').toHaveValue('/%#')

    // Trusted tap on the 12 px separator gap does nothing; fresh typing + trusted Clear empties box
    // while keeping focus and native undo; trusted Clear on an empty box is a no-op (Body layout)
    const pairPts = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
      const indent = bar.querySelector<HTMLElement>('button[data-key="indent"]')!.getBoundingClientRect()
      const clear = bar.querySelector<HTMLElement>('button[data-key="clear"]')!.getBoundingClientRect()
      const midY = (clear.top + clear.bottom) / 2
      const gapX = (indent.right + clear.left) / 2
      return {
        gap: { x: gapX, y: midY },
        gapHitIsBar: document.elementFromPoint(gapX, midY) === bar,
        clear: { x: clear.left + clear.width / 2, y: midY },
      }
    }, ABOVE)
    const takePhoneHaptics = () =>
      phone!.evaluate(() => ((window as unknown as { __haptics?: unknown[] }).__haptics ?? []).splice(0))
    expect(await phone.evaluate(() => (window as any)._scroller_mode ?? null), 'Body mode active for keyboard bar haptics').toBe('body')
    expect(pairPts.gapHitIsBar, '12 px action gap midpoint hits keyboard bar surface').toBe(true)
    await takePhoneHaptics()
    await phone.touchscreen.tap(pairPts.gap.x, pairPts.gap.y)
    await expect(box, 'trusted tap on 12 px action gap keeps focus').toBeFocused()
    await expect(box, 'trusted tap on 12 px action gap changes nothing').toHaveValue('/%#')
    expect(await takePhoneHaptics(), 'Body mode: trusted tap on 12 px keyboard bar gap emits zero haptics').toEqual([])
    await phone.keyboard.type(' draft')
    await expect(box, 'fresh typing appended before Clear tap').toHaveValue('/%# draft')
    expect(await takePhoneHaptics(), 'Body mode: hardware keyboard typing emits zero haptics').toEqual([])
    await expect(phone.locator(`${ABOVE} > button[data-key="clear"]`), 'Clear button visible before trusted tap').toBeVisible()
    await phone.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      const undos: string[] = []
      const onIn = (e: Event) => {
        if ((e as InputEvent).inputType === 'historyUndo') undos.push(ta.value)
      }
      ta.addEventListener('input', onIn)
      ;(window as any).__kb_undo_probe = { undos, stop: () => ta.removeEventListener('input', onIn) }
    })
    await takePhoneHaptics()
    await phone.touchscreen.tap(pairPts.clear.x, pairPts.clear.y)
    await expect(box, 'trusted Clear tap empties MindBox after fresh typing').toHaveValue('')
    if (browserName === 'chromium') {
      expect(await takePhoneHaptics(), 'Body mode: trusted Clear tap emits one light').toEqual(['light'])
    }
    await expect(box, 'MindBox keeps focus after trusted Clear tap').toBeFocused()
    await phone.keyboard.press('ControlOrMeta+z')
    const freshUndos = await phone.evaluate(() => {
      const p = (window as any).__kb_undo_probe as { undos: string[]; stop: () => void }
      p.stop()
      delete (window as any).__kb_undo_probe
      return p.undos
    })
    // Chromium restores '/%# draft' in one step; macOS WebKit NSUndoManager groups fresh typing
    // with the immediately following forwardDelete so one Cmd+Z fires historyUndo -> '/%# draft'
    // then immediately pops the typing step back to ''. Both record native forwardDelete undo.
    expect(freshUndos[0], 'native forwardDelete undo step restored freshly typed text').toBe('/%# draft')
    if (browserName !== 'webkit') {
      await expect(box, 'native undo leaves freshly typed text in MindBox').toHaveValue('/%# draft')
    }
    await expect(box, 'MindBox keeps focus after undo of Clear').toBeFocused()
    // Committed query in focused MindBox: trusted Clear tap + native Cmd+Z restores final value in BOTH engines
    await phone.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.blur()
      ta.value = '/%# keep'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await focusBoxWithKeyboard()
    await phone.touchscreen.tap(pairPts.clear.x, pairPts.clear.y)
    await expect(box, 'trusted Clear tap empties committed query').toHaveValue('')
    await expect(box, 'MindBox keeps focus after clearing committed query').toBeFocused()
    await phone.keyboard.press('ControlOrMeta+z')
    await expect(box, 'native undo restores committed query after trusted Clear tap').toHaveValue('/%# keep')
    await expect(box, 'MindBox keeps focus after committed undo').toBeFocused()
    await phone.touchscreen.tap(pairPts.clear.x, pairPts.clear.y)
    await expect(box, 'second trusted Clear tap empties MindBox again').toHaveValue('')
    await phone.touchscreen.tap(pairPts.clear.x, pairPts.clear.y)
    await expect(box, 'trusted Clear tap on empty MindBox is a no-op').toHaveValue('')
    await expect(box, 'MindBox stays focused after empty Clear no-op').toBeFocused()

    // ---- Phase 5: Trusted Done tap over actionable content (item editor save & MindBox submit)
    //      mirrors item Save (empty: dim & inert; saving with text: dim & usable; else bright),
    //      saves/submits once, leaks no mouse/click underneath, and leaves focus as intended
    expect(
      await phone.evaluate(() => [
        (window as any)._scroller_mode ?? null,
        document.documentElement.dataset.scroller ?? null,
      ]),
      'Phase 5 runs in Body mode (page layout off)'
    ).toEqual(['body', null])
    const doneEditSaved = `${editInitial} done_ok`
    await phone.evaluate(() => (window as any).MindBox.set(''))
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied)).toBe('')
    await phone.locator(`[data-item-id="${editId}"]`).click()
    const ed5 = phone.locator(`#textarea-${editId}`)
    await expect(ed5, 'item editor opens for Done test').toBeVisible()
    await expect(ed5).toBeFocused()
    await keyboard(phone, 'up')
    await expect(above).toBeVisible()
    await expect(phone.locator(`${ABOVE} > button[data-key="clear"]`), 'Clear button hidden in item editor').toBeHidden()
    await expect(phone.locator(`${ABOVE} > button[data-key="done"]`), 'Body layout: editor Done visible').toBeVisible()
    await expect(phone.locator(`${ABOVE} > button[data-key="done"] > svg`), 'Body layout: editor Done tick visible').toBeVisible()
    const itemDoneLook = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
      const br = bar.getBoundingClientRect()
      const vis = Array.from(bar.children).filter(el => !(el as HTMLElement).hidden).map(el => (el as HTMLElement).dataset.key)
      const ind = bar.querySelector<HTMLElement>('button[data-key="indent"]')!.getBoundingClientRect()
      const dn = bar.querySelector<HTMLElement>('button[data-key="done"]')!
      const dr = dn.getBoundingClientRect()
      const midY = (dr.top + dr.bottom) / 2
      const gapX = (ind.right + dr.left) / 2
      return {
        vis,
        ariaLabel: dn.getAttribute('aria-label'),
        svgPath: dn.querySelector('svg path')?.getAttribute('d') ?? null,
        color: getComputedStyle(dn).color,
        gapPx: Math.round(dr.left - ind.right),
        gapHitIsBar: document.elementFromPoint(gapX, midY) === bar,
        gapPt: { x: gapX, y: midY },
        barBox: { top: Math.round(br.top), width: Math.round(br.width) },
      }
    }, ABOVE)
    expect(
      {
        vis: itemDoneLook.vis,
        ariaLabel: itemDoneLook.ariaLabel,
        svgPath: itemDoneLook.svgPath,
        color: itemDoneLook.color,
        gapPx: itemDoneLook.gapPx,
        gapHitIsBar: itemDoneLook.gapHitIsBar,
        barWidth: itemDoneLook.barBox.width,
      },
      'Body layout: item editor Done keeps 8 keys, tick icon, Done label, Create green, and 12 px bar-swallowed gap',
    ).toEqual({
      vis: ABOVE_NAMES,
      ariaLabel: 'Done: save the item, or create from the box (Shift+Enter)',
      svgPath: 'M3 8.5l3.5 3.5L13 4.5',
      color: 'rgb(153, 255, 153)',
      gapPx: 12,
      gapHitIsBar: true,
      barWidth: 322,
    })
    await shot(phone, `s6_editor_done_body_${browserName}`, {
      x: 0,
      y: Math.max(0, itemDoneLook.barBox.top - 120),
      width: 402,
      height: 170,
    })
    // Trusted tap in the 12 px gap before editor Done does nothing and keeps focus/editor open
    await takePhoneHaptics()
    await phone.touchscreen.tap(itemDoneLook.gapPt.x, itemDoneLook.gapPt.y)
    await expect(ed5, 'Body layout: trusted tap in editor Done gap keeps focus').toBeFocused()
    expect(await takePhoneHaptics(), 'Body mode: trusted tap in editor Done gap emits zero haptics').toEqual([])
    await expect(ed5, 'Body layout: trusted tap in editor Done gap changes nothing').toHaveValue(editInitial)

    const donePt = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
      const btn = bar.querySelector<HTMLElement>('button[data-key="done"]')!
      const r = btn.getBoundingClientRect()
      const pt = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      const barZ = parseInt(getComputedStyle(bar).zIndex || '100', 10) || 100
      ;(window as any).__kb_under_cleanup?.()
      document.getElementById('__kb_under_done')?.remove()
      const under = document.createElement('button')
      under.id = '__kb_under_done'
      under.type = 'button'
      under.textContent = 'under'
      Object.assign(under.style, {
        position: 'fixed',
        left: `${Math.floor(r.left - 8)}px`,
        top: `${Math.floor(r.top - 8)}px`,
        width: `${Math.ceil(r.width + 16)}px`,
        height: `${Math.ceil(r.height + 16)}px`,
        zIndex: String(Math.max(1, barZ - 1)),
        opacity: '0.01',
      })
      // Reuse one counter object across empty, saving, save & submit taps, reset in place between taps
      const hits = {
        mousedown: 0,
        mouseup: 0,
        click: 0,
        focus: 0,
        shiftEnter: 0,
        exposedAtKeydown: null as string | null,
      }
      const state = { x: pt.x, y: pt.y }
      ;(window as any).__kb_under_hits = hits
      ;(window as any).__kb_under_pt = state
      under.addEventListener('mousedown', () => hits.mousedown++)
      under.addEventListener('mouseup', () => hits.mouseup++)
      under.addEventListener('click', () => hits.click++)
      under.addEventListener('focus', () => hits.focus++)
      // Count Shift+Enter dispatches and expose the target underneath immediately when Done fires
      // (modeling immediate row departure before touchend / compatibility mouse events)
      const onShiftEnter = (e: KeyboardEvent) => {
        if (e.key === 'Enter' && e.shiftKey) {
          hits.shiftEnter++
          bar.hidden = true
          hits.exposedAtKeydown = (document.elementFromPoint(state.x, state.y) as HTMLElement | null)?.id ?? null
        }
      }
      window.addEventListener('keydown', onShiftEnter, true)
      ;(window as any).__kb_under_cleanup = () => {
        window.removeEventListener('keydown', onShiftEnter, true)
      }
      document.body.appendChild(under)
      const top = document.elementFromPoint(pt.x, pt.y)
      return { ...pt, coveredByDone: !!top && (top === btn || btn.contains(top)) }
    }, ABOVE)
    expect(donePt.coveredByDone, 'Done button covers underlying target before empty/save taps').toBe(true)

    const lookDim = await phone.evaluate(() => String((window._item('#key_buttons', true) as any).eval('KEY_BUTTONS_LOOK').dim))
    const lookPair = () =>
      phone!.evaluate(
        ([id, sel]) => {
          const saveBtn = document.querySelector<HTMLElement>(`[data-item-id="${id}"] .edit-menu .button.save`)!
          const container = saveBtn.closest<HTMLElement>('.container')!
          const dn = document.querySelector<HTMLElement>(`${sel} > button[data-key="done"]`)!
          const svg = dn.querySelector<SVGElement>('svg')!
          return {
            menuSaveable: container.classList.contains('saveable'),
            menuSaving: container.classList.contains('saving'),
            menuBg: getComputedStyle(saveBtn).backgroundColor,
            menuCursor: getComputedStyle(saveBtn).cursor,
            doneDim: dn.classList.contains('dim'),
            doneAriaDisabled: dn.getAttribute('aria-disabled'),
            doneColor: getComputedStyle(dn).color,
            doneSvgOpacity: getComputedStyle(svg).opacity,
          }
        },
        [editId, ABOVE] as const
      )
    const setDraft = async (val: string) => {
      await phone!.evaluate(
        ([id, v]) => {
          const el = document.querySelector<HTMLTextAreaElement>(`#textarea-${id}`)!
          el.focus()
          el.setSelectionRange(0, el.value.length)
          if (v) document.execCommand('insertText', false, v)
          else document.execCommand('delete')
        },
        [editId, val] as const
      )
      await expect(ed5).toHaveValue(val)
    }
    const dialogs: string[] = []
    const onDialog = (d: { message: () => string; dismiss: () => Promise<void> }) => {
      dialogs.push(d.message())
      void d.dismiss()
    }
    phone.on('dialog', onDialog)
    let releasePending = () => {}
    let routeInstalled = false
    try {
      const brightPair = {
        menuSaveable: true,
        menuSaving: false,
        menuBg: 'rgb(119, 170, 119)',
        menuCursor: 'pointer',
        doneDim: false,
        doneAriaDisabled: null,
        doneColor: 'rgb(153, 255, 153)',
        doneSvgOpacity: '1',
      }
      const emptyPair = {
        menuSaveable: false,
        menuSaving: false,
        menuBg: 'rgb(68, 68, 68)',
        menuCursor: 'not-allowed',
        doneDim: true,
        doneAriaDisabled: 'true',
        doneColor: 'rgb(153, 255, 153)',
        doneSvgOpacity: lookDim,
      }
      expect(await lookPair(), 'non-empty idle draft: both menu Save and key bar Done are bright').toEqual(brightPair)

      const tapEmptyAndVerify = async (draft: string, label: string, expectedItemText: string, expectedPair: typeof emptyPair) => {
        await setDraft(draft)
        await expect.poll(lookPair, { message: `${label}: menu Save and key bar Done both dimmed & inert`, timeout: 5_000 }).toEqual(expectedPair)
        await phone!.touchscreen.tap(donePt.x, donePt.y)
        await phone!.waitForTimeout(250)
        const state = await phone!.evaluate(
          id => {
            const hits = (window as any).__kb_under_hits
            const it = (window.__items as any[]).find(i => i.id == id)
            const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement | null
            return {
              hits: { mousedown: hits.mousedown, mouseup: hits.mouseup, click: hits.click, focus: hits.focus },
              shiftEnter: hits.shiftEnter,
              modalVisible: !!(window as any)._modal_visible?.(),
              editing: !!it?.editing,
              itemText: it?.text ?? null,
              draft: ta?.value ?? null,
              activeId: (document.activeElement as HTMLElement | null)?.id ?? null,
            }
          },
          editId
        )
        expect(state, `${label}: empty Done tap sends zero Shift+Enters, leaks nothing, keeps item/draft/focus`).toEqual({
          hits: { mousedown: 0, mouseup: 0, click: 0, focus: 0 },
          shiftEnter: 0,
          modalVisible: false,
          editing: true,
          itemText: expectedItemText,
          draft,
          activeId: `textarea-${editId}`,
        })
        expect(dialogs, `${label}: zero native dialogs`).toEqual([])
        await expect(above, `${label}: keyboard row stays visible`).toBeVisible()
      }

      // Empty draft and whitespace + U+200B draft: dim & inert, matching the edit menu's Save button
      await tapEmptyAndVerify('', 'empty draft', editInitial, emptyPair)
      await tapEmptyAndVerify(' \u200B\n ', 'whitespace + U+200B draft', editInitial, emptyPair)

      // Refill restores full brightness on both menu Save and key bar Done
      await setDraft(editInitial)
      await expect.poll(lookPair, { message: 'refilled draft brightens both menu Save and key bar Done', timeout: 5_000 }).toEqual(brightPair)

      // Real pending-state coverage (held-write pattern): saving with text dims Done without aria-disabled
      // and keeps it usable; empty while saving is dim & inert; save completion restores brightness via tick
      const editSaves = () =>
        phone!.evaluate(
          id =>
            ((it: any) => ({
              editing: !!it.editing,
              text: it.text,
              saved: it.savedText,
              saving: !!it.saving,
              out: (it.unackedWrites ?? []).map((w: any) => w.text),
            }))(((window as any).__items as any[]).find(it => it.id == id)),
          editId
        )
      const editSaving1 = `${editInitial} saving_1`
      const editSaving2 = `${editInitial} saving_2`
      let pendingGate = new Promise<void>(resolve => (releasePending = resolve))
      await phone.route(WRITES, async route => {
        if (route.request().method() == 'POST') await pendingGate
        await route.continue()
      })
      routeInstalled = true
      await setDraft(editSaving1)
      await phone.keyboard.press('Control+s')
      await expect
        .poll(editSaves, { message: 'held save of saving_1 is in flight', timeout: 10_000 })
        .toEqual({ editing: true, text: editSaving1, saved: editInitial, saving: true, out: [editSaving1] })
      const savingNonemptyPair = {
        menuSaveable: true,
        menuSaving: true,
        menuBg: 'rgb(68, 68, 68)',
        menuCursor: 'not-allowed',
        doneDim: true,
        doneAriaDisabled: null,
        doneColor: 'rgb(153, 255, 153)',
        doneSvgOpacity: lookDim,
      }
      await expect
        .poll(lookPair, { message: 'saving with non-empty text dims both Save and Done without aria-disabled', timeout: 5_000 })
        .toEqual(savingNonemptyPair)

      // Empty while saving: still dim & inert (aria-disabled='true', zero Shift+Enters)
      await tapEmptyAndVerify('', 'empty while saving', editSaving1, { ...savingNonemptyPair, menuSaveable: false, doneAriaDisabled: 'true' })

      // Refill while saving: dimmed without aria-disabled; releasing held write brightens Done via 200 ms tick
      await setDraft(editSaving2)
      await expect
        .poll(lookPair, { message: 'refill while saving stays dim without aria-disabled', timeout: 5_000 })
        .toEqual(savingNonemptyPair)
      releasePending()
      await phone.unroute(WRITES)
      routeInstalled = false
      await expect
        .poll(editSaves, { message: 'held save of saving_1 settles after release', timeout: 30_000 })
        .toEqual({ editing: true, text: editSaving1, saved: editSaving1, saving: false, out: [] })
      await expect
        .poll(lookPair, { message: 'save completion brightens menu Save and key bar Done via tick', timeout: 5_000 })
        .toEqual(brightPair)

      // Hold a second write and verify a dimmed non-empty saving Done tap STILL saves & closes once
      pendingGate = new Promise<void>(resolve => (releasePending = resolve))
      await phone.route(WRITES, async route => {
        if (route.request().method() == 'POST') await pendingGate
        await route.continue()
      })
      routeInstalled = true
      await phone.keyboard.press('Control+s')
      await expect
        .poll(editSaves, { message: 'held save of saving_2 is in flight', timeout: 10_000 })
        .toEqual({ editing: true, text: editSaving2, saved: editSaving1, saving: true, out: [editSaving2] })
      await expect
        .poll(lookPair, { message: 'Done dims again while saving_2 is in flight', timeout: 5_000 })
        .toEqual(savingNonemptyPair)
      await setDraft(doneEditSaved)
      await expect
        .poll(lookPair, { message: 'draft done_ok while saving_2 is in flight stays dim and usable', timeout: 5_000 })
        .toEqual(savingNonemptyPair)

      // Trusted Done tap while saving with non-empty text saves item editor once and leaks no mouse/click underneath
      await phone.touchscreen.tap(donePt.x, donePt.y)
      await expect.poll(() => phone!.evaluate(label => (window._item(label, true) as any)?.editing, editFixture)).toBe(false)
      await expect.poll(() => phone!.evaluate(label => window._item(label, true)?.text, editFixture)).toBe(doneEditSaved)
      await expect(above, 'keyboard row hides after Done save').toBeHidden()
      releasePending()
      await phone.unroute(WRITES)
      routeInstalled = false
      await waitWritesSettled(phone, editFixture)
      await phone.waitForTimeout(250)
      const afterEditDone = await phone.evaluate(pt => {
        const hits = (window as any).__kb_under_hits
        return {
          hits: { mousedown: hits.mousedown, mouseup: hits.mouseup, click: hits.click, focus: hits.focus },
          shiftEnter: hits.shiftEnter,
          exposedAtKeydown: hits.exposedAtKeydown,
          exposedAfter: (document.elementFromPoint(pt.x, pt.y) as HTMLElement | null)?.id ?? null,
          editingCount: (window.__items as any[]).filter(i => i.editing).length,
          activeId: (document.activeElement as HTMLElement | null)?.id ?? null,
        }
      }, donePt)
      expect(afterEditDone.shiftEnter, 'Done save dispatches Shift+Enter exactly once').toBe(1)
      expect(afterEditDone.exposedAtKeydown, 'underlying button is exposed at tap point when row leaves on save').toBe('__kb_under_done')
      expect(afterEditDone.exposedAfter, 'underlying button remains exposed at tap point after save').toBe('__kb_under_done')
      expect(afterEditDone.hits, 'Done save leaks no mouse/click/focus to actionable target underneath').toEqual({
        mousedown: 0,
        mouseup: 0,
        click: 0,
        focus: 0,
      })
      expect(afterEditDone.editingCount, 'no item underneath opened for editing').toBe(0)
      expect(afterEditDone.activeId, 'focus did not move onto target underneath').not.toBe('__kb_under_done')
      expect(dialogs, 'zero native dialogs across Phase 5 editor checks').toEqual([])
    } finally {
      releasePending()
      if (routeInstalled) await phone.unroute(WRITES).catch(() => {})
      phone.off('dialog', onDialog)
    }

    // Trusted Done tap in MindBox submits once, leaks no mouse/click underneath, and keeps MindBox clean
    const submitTag = `${tagFixture}_done_submit`
    await focusBoxWithKeyboard()
    // Empty MindBox keeps Create/Done bright and enabled (not dimmed or aria-disabled)
    await expect(box).toHaveValue('')
    expect(
      await phone.evaluate(sel => {
        const dn = document.querySelector<HTMLElement>(`${sel} > button[data-key="done"]`)!
        const svg = dn.querySelector<SVGElement>('svg')!
        return {
          dim: dn.classList.contains('dim'),
          ariaDisabled: dn.getAttribute('aria-disabled'),
          svgOpacity: getComputedStyle(svg).opacity,
        }
      }, ABOVE),
      'empty MindBox keeps Create/Done bright and enabled'
    ).toEqual({ dim: false, ariaDisabled: null, svgOpacity: '1' })

    const verifyMindBoxClear = async (mode: 'body' | 'page') => {
      const dlgs: string[] = []
      const onDlg = (d: { message: () => string; dismiss: () => Promise<void> }) => {
        dlgs.push(d.message())
        void d.dismiss()
      }
      phone!.on('dialog', onDlg)
      try {
        expect(
          await phone!.evaluate(() => [(window as any)._scroller_mode ?? null, document.documentElement.dataset.scroller ?? null])
        ).toEqual(mode === 'page' ? ['page', 'page'] : ['body', null])
        const clearLook = () =>
          phone!.evaluate(sel => {
            const c = document.querySelector<HTMLElement>(`${sel} > button[data-key="clear"]`)!
            return [c.classList.contains('dim'), c.getAttribute('aria-disabled'), getComputedStyle(c).color, getComputedStyle(c.querySelector('svg')!).opacity]
          }, ABOVE)
        const dim = [true, 'true', 'rgb(255, 187, 187)', lookDim]
        const bright = [false, null, 'rgb(255, 187, 187)', '1']

        await expect(box).toHaveValue('')
        await expect.poll(clearLook, { timeout: 5_000 }).toEqual(dim)
        const pt = await phone!.evaluate(sel => {
          const r = document.querySelector<HTMLElement>(`${sel} > button[data-key="clear"]`)!.getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        }, ABOVE)
        await takePhoneHaptics()
        await phone!.touchscreen.tap(pt.x, pt.y)
        await expect(box).toHaveValue('')
        await expect(box).toBeFocused()
        expect(dlgs).toEqual([])
        expect(await takePhoneHaptics()).toEqual([])
        expect(await clearLook()).toEqual(dim)

        await phone!.evaluate(() => {
          const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          el.focus()
          document.execCommand('insertText', false, 'x')
        })
        await expect(box).toHaveValue('x')
        await expect.poll(clearLook, { timeout: 5_000 }).toEqual(bright)
        await takePhoneHaptics()
        await phone!.touchscreen.tap(pt.x, pt.y)
        await expect(box).toHaveValue('')
        await expect(box).toBeFocused()
        expect(dlgs).toEqual([])
        if (browserName === 'chromium') expect(await takePhoneHaptics()).toEqual(['light'])
        await expect.poll(clearLook, { timeout: 5_000 }).toEqual(dim)
      } finally {
        phone!.off('dialog', onDlg)
      }
    }
    await verifyMindBoxClear('body')

    await phone.evaluate(val => {
      const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      el.focus()
      el.setSelectionRange(0, el.value.length)
      document.execCommand('insertText', false, val)
    }, submitTag)
    await expect(box).toHaveValue(submitTag)
    const donePtBox = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
      const btn = bar.querySelector<HTMLElement>('button[data-key="done"]')!
      const r = btn.getBoundingClientRect()
      const pt = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      const under = document.getElementById('__kb_under_done')!
      Object.assign(under.style, {
        left: `${Math.floor(r.left - 8)}px`,
        top: `${Math.floor(r.top - 8)}px`,
        width: `${Math.ceil(r.width + 16)}px`,
        height: `${Math.ceil(r.height + 16)}px`,
      })
      const hits = (window as any).__kb_under_hits
      hits.mousedown = 0
      hits.mouseup = 0
      hits.click = 0
      hits.focus = 0
      hits.shiftEnter = 0
      hits.exposedAtKeydown = null
      const state = (window as any).__kb_under_pt
      state.x = pt.x
      state.y = pt.y
      const top = document.elementFromPoint(pt.x, pt.y)
      return { ...pt, coveredByDone: !!top && (top === btn || btn.contains(top)) }
    }, ABOVE)
    await expect(phone.locator(`${ABOVE} > button[data-key="done"]`), 'MindBox Create button visible before trusted tap').toBeVisible()
    await expect(phone.locator(`${ABOVE} > button[data-key="done"] > svg`), 'MindBox Create icon visible before trusted tap').toBeVisible()
    const boxCreateLook = await phone.evaluate(sel => {
      const dn = document.querySelector<HTMLElement>(`${sel} > button[data-key="done"]`)!
      return {
        ariaLabel: dn.getAttribute('aria-label'),
        svgPath: dn.querySelector('svg path')?.getAttribute('d') ?? null,
        color: getComputedStyle(dn).color,
      }
    }, ABOVE)
    expect(boxCreateLook, 'MindBox Create shows plus icon, Create label and green tint').toEqual({
      ariaLabel: 'Create from the box (Shift+Enter)',
      svgPath: 'M8 3.5v9M3.5 8h9',
      color: 'rgb(153, 255, 153)',
    })
    expect(donePtBox.coveredByDone, 'Done button covers underlying target before submit tap').toBe(true)
    await phone.touchscreen.tap(donePtBox.x, donePtBox.y)
    await expect
      .poll(() => phone!.evaluate(t => (window.__items as any[]).filter(i => i.text == t).length, submitTag))
      .toBe(1)
    await waitWritesSettled(phone, submitTag)
    await phone.waitForTimeout(250)
    await keyboard(phone, 'down')
    await expect(above, 'keyboard row hidden when keyboard leaves after MindBox Done').toBeHidden()
    // Read activeId and exposed target BEFORE removing __kb_under_done
    const afterBoxDone = await phone.evaluate(
      ([t, pt]) => {
        const hits = (window as any).__kb_under_hits
        const created = (window.__items as any[]).filter(i => i.text == t)
        const snapshot = {
          hits: { mousedown: hits.mousedown, mouseup: hits.mouseup, click: hits.click, focus: hits.focus },
          shiftEnter: hits.shiftEnter,
          exposedAtKeydown: hits.exposedAtKeydown,
          exposedAfter: (document.elementFromPoint(pt.x, pt.y) as HTMLElement | null)?.id ?? null,
          createdCount: created.length,
          createdId: created[0]?.id ?? null,
          editingTexts: (window.__items as any[]).filter(i => i.editing).map(i => i.text),
          activeId: (document.activeElement as HTMLElement | null)?.id ?? null,
        }
        ;(window as any).__kb_under_cleanup?.()
        delete (window as any).__kb_under_cleanup
        delete (window as any).__kb_under_hits
        delete (window as any).__kb_under_pt
        document.getElementById('__kb_under_done')?.remove()
        return snapshot
      },
      [submitTag, donePtBox] as const
    )
    expect(afterBoxDone.createdCount, 'MindBox Done submits exactly once').toBe(1)
    expect(afterBoxDone.shiftEnter, 'MindBox Done dispatches Shift+Enter exactly once').toBe(1)
    expect(afterBoxDone.exposedAtKeydown, 'underlying button is exposed at tap point when row leaves on submit').toBe('__kb_under_done')
    expect(afterBoxDone.exposedAfter, 'underlying button remains exposed at tap point after submit').toBe('__kb_under_done')
    expect(afterBoxDone.hits, 'MindBox Done leaks no mouse/click/focus to actionable target underneath').toEqual({
      mousedown: 0,
      mouseup: 0,
      click: 0,
      focus: 0,
    })
    expect(itemDoneLook.color, 'Body layout: editor Done green equals MindBox Create green').toBe(boxCreateLook.color)
    expect(afterBoxDone.editingTexts, 'only the newly created item is editing (no item underneath opened)').toEqual([submitTag])
    expect(afterBoxDone.activeId, 'focus stayed on the newly created item editor, not underneath').toBe(`textarea-${afterBoxDone.createdId}`)

    // Rejected frosted-glass press over an underlying link stays silent ([]); off-glass link ticks (['light'])
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await expect(phone.locator(BAR), 'Body layout: main bar visible after keyboard leaves').toBeVisible()
    await expect(phone.locator('.key-buttons-bg:not([hidden]) .key-buttons-bg-pane'), 'Body layout: frosted backdrop visible').toBeVisible()
    expect(await phone.evaluate(() => (window as any)._scroller_mode ?? null), 'Body mode active for rejected-glass link check').toBe('body')
    const glassPts = await phone.evaluate(sel => {
      const bar = document.querySelector<HTMLElement>(sel)!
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
      const under = mk('__kb_glass_under', gapX - 24, gapY - 16, 1)
      const off = mk('__kb_glass_off', 40, 200, 50)
      const counts = { under: 0, off: 0 }
      ;(window as any).__kb_glass_counts = counts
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
    }, BAR)
    try {
      expect([glassPts.underHit, glassPts.offHit], 'Body layout: hit test reaches link behind frosted bar and off-glass link').toEqual([true, true])
      await takePhoneHaptics()
      await phone.touchscreen.tap(glassPts.gapX, glassPts.gapY)
      expect(await takePhoneHaptics(), 'Body layout: rejected frosted-glass tap over link emits zero haptics').toEqual([])
      expect(await phone.evaluate(() => (window as any).__kb_glass_counts.under), 'Body layout: rejected glass tap blocks link click').toBe(0)
      await takePhoneHaptics()
      await phone.touchscreen.tap(glassPts.offX, glassPts.offY)
      expect(await phone.evaluate(() => (window as any).__kb_glass_counts.off), 'Body layout: off-glass link click runs').toBe(1)
      if (browserName === 'chromium') {
        expect(await takePhoneHaptics(), 'Body layout: off-glass link tap emits one light').toEqual(['light'])
      }
    } finally {
      await phone.evaluate(() => {
        document.getElementById('__kb_glass_under')?.remove()
        document.getElementById('__kb_glass_off')?.remove()
        delete (window as any).__kb_glass_counts
      })
    }

    await phone.evaluate(
      k => localStorage.setItem(k, JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null })),
      SCROLLER_PREF_KEY
    )
    reloading = true
    try {
      await phone.reload()
      await waitForApp(phone)
    } finally {
      reloading = false
    }
    await expect
      .poll(() => phone!.evaluate(() => (window as any)._key_buttons?.disposed === false && document.documentElement.dataset.scroller === 'page'))
      .toBe(true)
    await phone.evaluate(() => (window as any).MindBox.set(''))
    await expect.poll(() => phone!.evaluate(() => (window as any)._mindboxApplied)).toBe('')
    await focusBoxWithKeyboard()
    await verifyMindBoxClear('page')
    await keyboard(phone, 'down')

    // Page-layout editor Done checks are folded into `toolbar_look.spec.ts` ('Page mode toolbar lift')
    // right after Create hands focus to the new note's editor (avoiding a second login/install/reload).
    expect(pageErrors, 'zero page errors').toEqual([])
  } finally {
    let cleanupRefusals = 0
    try {
      if (beforeIds !== undefined && phone && !phone.isClosed()) {
        const extraIds = await phone
          .evaluate(
            existing => window.__items.map(i => i.savedId).filter((id): id is string => !!id && !existing.includes(id)),
            [...beforeIds]
          )
          .catch(() => [] as string[])
        for (const id of extraIds) if (!createdIds.includes(id)) createdIds.push(id)
        await phone
          .evaluate(
            ([ids, dropKb]) => {
              if (dropKb) (window as any)._key_buttons?.dispose?.()
              for (const id of ids) window._item(id, true)?.delete(false)
            },
            [createdIds, !hadKeyButtons] as const
          )
          .catch(() => {})
      }
    } finally {
      await phoneCtx?.close().catch(() => {})
    }
    if (beforeIds !== undefined) {
      for (const id of createdIds) {
        try {
          await firestore().collection('items').doc(id).delete()
        } catch {
          cleanupRefusals++
        }
      }
      expect(cleanupRefusals, 'server cleanup deletes every item created by keyboard row').toBe(0)
    }
  }
})
