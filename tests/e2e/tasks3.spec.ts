import { expect, test, type Browser, type Page } from '@playwright/test'
import { existsSync, mkdirSync } from 'fs'
import { resolve } from 'path'
import { encodeInert } from '../../src/inert.js'
import { focusMindbox, mindbox, userSet } from './editor_helpers.js'
import { isolateEmulatorWebChannelPosts } from './emulator_webchannel.js'
import { firestore, install, interceptMindItems, laneProjectId, secretFor, signIn, waitForApp, type TestUser } from './helpers.js'
import { isEmulatorChannel400, isEmulatorWriteTerminate400 } from './lifecycle_helpers.js'
import {
  PHRASE,
  cleanupUsers,
  commands,
  enterPhrase,
  loaded,
  rewriteText,
  savedId,
  serverStore,
  serverText,
  storeDocId,
  writeStore,
} from './tasks_helpers.js'

// third slice of the serial todoer suite (`contract` lane, rows 32-49; shared helpers in
// tasks_helpers.ts; run all three files with `tests/e2e/run.sh 'tests/e2e/tasks(2|3)?\.spec\.ts$'`):
// rendered /vault command link & shared _chat_command, snooze last choice and the four
// SNOOZE_PAIR_USER rows, last-change toggle/feedback/inline diff/part B/part C, do-not-disturb and
// wait button, desktop bar handed-count fit, and keep-place at rest/held touch/edges
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)
test.use({ hasTouch: true }) // preserved from tasks.spec.ts so every moved row runs under the same context defaults

const parseCssRgba = (color: string): [number, number, number, number] => {
  const m = color.match(/^rgba?\(\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)(?:,\s*([0-9.]+))?\s*\)$/)
  if (!m) throw new Error(`unrecognized CSS color format: ${JSON.stringify(color)}`)
  return [+m[1]!, +m[2]!, +m[3]!, m[4] == null ? 1 : +m[4]!]
}
const compositeOver = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => [
  fg[0] * fg[3] + bg[0] * (1 - fg[3]),
  fg[1] * fg[3] + bg[1] * (1 - fg[3]),
  fg[2] * fg[3] + bg[2] * (1 - fg[3]),
]
const relativeLuminance = (rgb: [number, number, number]): number => {
  const lin = (c: number) => {
    const x = c / 255
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
}
const contrastOverStack = (fgCss: string, bgStack: string[]): number => {
  if (!bgStack.length) throw new Error('contrastOverStack requires at least one opaque base background')
  const base = parseCssRgba(bgStack[0]!)
  if (base[3] < 1) throw new Error(`opaque base background required, got: ${JSON.stringify(bgStack[0])}`)
  let bg: [number, number, number] = [base[0], base[1], base[2]]
  for (let i = 1; i < bgStack.length; i++) {
    bg = compositeOver(parseCssRgba(bgStack[i]!), bg)
  }
  const fg = compositeOver(parseCssRgba(fgCss), bg)
  const [l1, l2] = [relativeLuminance(fg), relativeLuminance(bg)].sort((a, b) => b - a)
  return (l1! + 0.05) / (l2! + 0.05)
}

// the inline /vault command-link row's account: #chat/vault installed alone (no #todoer drag)
const VAULT_LINK_USER: TestUser = { uid: 'tasks_vault_link_e2e', displayName: 'Tasks Vault Link', email: 'tasks_vault_link@e2e.test' }
// the shared _chat_command row's account: #chat installed alone with a made-up #chat/stub command
const CHAT_CMD_USER: TestUser = { uid: 'tasks_chat_cmd_e2e', displayName: 'Tasks Chat Cmd', email: 'tasks_chat_cmd@e2e.test' }
// the snooze-last-choice row's own account: #todoer installed alone for immediate s+Enter & reload
const SNOOZE_LAST_USER: TestUser = { uid: 'tasks_snooze_last_e2e', displayName: 'Tasks Snooze Last', email: 'tasks_snooze_last@e2e.test' }
// the snooze count + someday row's own account: #todoer with pinned snoozed widget
const SNOOZE_PAIR_USER: TestUser = { uid: 'tasks_snooze_pair_e2e', displayName: 'Tasks Snooze Pair', email: 'tasks_snooze_pair@e2e.test' }
const SNOOZE_PAIR_SECRET = secretFor(SNOOZE_PAIR_USER, PHRASE)
// the in-place last-change toggle row's own account: #todoer alone (no #pusher)
const LAST_CHANGE_USER: TestUser = { uid: 'tasks_last_change_e2e', displayName: 'Tasks Last Change', email: 'tasks_last_change@e2e.test' }
const LAST_CHANGE_SECRET = secretFor(LAST_CHANGE_USER, PHRASE)
// the last-change feedback row's own account: #todoer + #pusher
const LAST_CHANGE_FEEDBACK_USER: TestUser = { uid: 'tasks_last_change_fb_e2e', displayName: 'Tasks Last Change Feedback', email: 'tasks_last_change_fb@e2e.test' }
const LAST_CHANGE_FEEDBACK_SECRET = secretFor(LAST_CHANGE_FEEDBACK_USER, PHRASE)
// the inline-diff and ticked-box row's own account (uses window._show_last_change directly)
const LAST_CHANGE_INLINE_USER: TestUser = { uid: 'tasks_last_change_idf_e2e', displayName: 'Tasks Last Change Inline', email: 'tasks_last_change_idf@e2e.test' }
// the Part B flicker/cache/prefetch row's own account: #todoer alone (single + linked pair)
const LAST_CHANGE_PARTB_USER: TestUser = { uid: 'tasks_last_change_pb_e2e', displayName: 'Tasks Last Change PartB', email: 'tasks_last_change_pb@e2e.test' }
const LAST_CHANGE_PARTB_SECRET = secretFor(LAST_CHANGE_PARTB_USER, PHRASE)
// the second-sitting row's own account: #todoer + #pusher (no +/-, history button, new item normal drawing)
const LAST_CHANGE_PARTC_USER: TestUser = { uid: 'tasks_last_change_pc_e2e', displayName: 'Tasks Last Change PartC', email: 'tasks_last_change_pc@e2e.test' }
const LAST_CHANGE_PARTC_SECRET = secretFor(LAST_CHANGE_PARTC_USER, PHRASE)
// the do-not-disturb row's own account: #todoer + #agent/vault + #key_buttons across two pages
const DND_USER: TestUser = { uid: 'tasks_dnd_e2e', displayName: 'Tasks DND', email: 'tasks_dnd@e2e.test' }
const DND_SECRET = secretFor(DND_USER, PHRASE)
// the wait button + drop-on-dnd-row row's own account
const WAIT_USER: TestUser = { uid: 'tasks_wait_e2e', displayName: 'Tasks Wait', email: 'tasks_wait@e2e.test' }
const WAIT_SECRET = secretFor(WAIT_USER, PHRASE)
// the bar-rows handed-count fit row's own account: #todoer + #key_buttons + peer window + voice/talk
const BAR_ROWS_USER: TestUser = { uid: 'tasks_bar_rows_e2e', displayName: 'Tasks Bar Rows', email: 'tasks_bar_rows@e2e.test' }
const BAR_ROWS_SECRET = secretFor(BAR_ROWS_USER, PHRASE)
// the keep-place rows' own accounts: at-rest anchoring/compensation, held-touch box hold, and edges
const KEEP_PLACE_REST_USER: TestUser = { uid: 'tasks_kp_rest_e2e', displayName: 'Tasks Keep Place Rest', email: 'tasks_kp_rest@e2e.test' }
const KEEP_PLACE_REST_SECRET = secretFor(KEEP_PLACE_REST_USER, PHRASE)
const KEEP_PLACE_HOLD_USER: TestUser = { uid: 'tasks_kp_hold_e2e', displayName: 'Tasks Keep Place Hold', email: 'tasks_kp_hold@e2e.test' }
const KEEP_PLACE_HOLD_SECRET = secretFor(KEEP_PLACE_HOLD_USER, PHRASE)
const KEEP_PLACE_EDGES_USER: TestUser = { uid: 'tasks_kp_edges_e2e', displayName: 'Tasks Keep Place Edges', email: 'tasks_kp_edges@e2e.test' }
const KEEP_PLACE_EDGES_SECRET = secretFor(KEEP_PLACE_EDGES_USER, PHRASE)

const cleanup = () =>
  cleanupUsers([
    VAULT_LINK_USER,
    CHAT_CMD_USER,
    SNOOZE_LAST_USER,
    SNOOZE_PAIR_USER,
    LAST_CHANGE_USER,
    DND_USER,
    LAST_CHANGE_INLINE_USER,
    WAIT_USER,
    BAR_ROWS_USER,
    KEEP_PLACE_REST_USER,
    KEEP_PLACE_HOLD_USER,
    KEEP_PLACE_EDGES_USER,
  ])

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('clicking a rendered /vault command link while another item is selected navigates to the new chat, and typed /vault applies mindbox_text without debounce', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, VAULT_LINK_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'chat/vault'), '/_install chat/vault').toBeNull()
    await expect
      .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'installed items saved', timeout: 60_000 })
      .toBe(true)
    await page.reload()
    await loaded(page)
    errors.length = 0

    // Create a tall pinned spacer and a separate todo item carrying a rendered `/vault` command link
    // inside an inert block so clicking it dispatches onCommandClick (mindbox=false).
    const todoText = [
      '#e2e_vlink_todo selected todo holding a command link',
      '<!--inert-->',
      'Start a chat with `/vault from link` now.',
      '<!--/inert-->',
    ].join('\n')
    await page.evaluate(text => {
      window._create('#e2e_vlink_pin #_pin\n\n<div style="height:1200px">spacer</div>')
      window._create(text)
    }, todoText)
    await expect
      .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 30_000 })
      .toBe(true)

    // 1. Select the OTHER item (#e2e_vlink_todo), click the rendered `/vault from link` link, and
    // confirm Run: MindBox must switch to #chat/vault/0, target #chat/vault/0, and scroll it into view.
    await userSet(page, '#e2e_vlink_todo')
    const todoId = await page.evaluate(() => window._item('#e2e_vlink_todo', true)!.id)
    const cmdLink = page.locator(`.column:not(.hidden) .container[data-item-id="${todoId}"] .vault-result code.command-link[data-command-link="/vault from link"]`)
    await expect(cmdLink, 'rendered /vault command link is visible').toBeVisible({ timeout: 15_000 })
    await cmdLink.scrollIntoViewIfNeeded()
    await expect.poll(() => page.evaluate(() => document.body.scrollTop), { timeout: 5_000 }).toBeGreaterThan(0)
    await cmdLink.click()
    const modal = page.locator('.modal')
    await expect(modal, 'command confirmation dialog opens').toBeVisible({ timeout: 10_000 })
    await expect(modal.locator('code')).toHaveText('/vault from link')
    await modal.locator('.button.confirm', { hasText: 'Run' }).click()
    await expect(modal).toBeHidden()

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const chat = window._item('#chat/vault/0', true) as { id: string; text: string } | null
            const targetId = document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null
            const chatEl = chat ? (document.getElementById('super-container-' + chat.id) as HTMLElement | null) : null
            const rect = chatEl?.getBoundingClientRect() ?? null
            return {
              created: !!chat,
              hasBody: !!chat?.text.includes('from link'),
              box: (window as any).MindBox.get() as string,
              targetMatchesChat: !!chat && targetId === chat.id,
              inView: !!rect && rect.top >= -5 && rect.top < window.innerHeight - 50,
              boxFocused: document.activeElement?.id === 'textarea-mindbox',
            }
          }),
        { message: 'confirmed /vault command link navigates MindBox, target, and viewport to #chat/vault/0', timeout: 15_000 },
      )
      .toEqual({
        created: true,
        hasBody: true,
        box: '#chat/vault/0',
        targetMatchesChat: true,
        inView: true,
        boxFocused: false,
      })

    // 2. Typed `/vault` via Ctrl+Enter and Shift+Enter still apply mindbox_text on the first frame
    // without MindBox.set debounce (fast standalone witness for command-path pins).
    await userSet(page, '')
    await expect
      .poll(() => page.evaluate(() => (window as any).MindBox.get() === '' && !document.querySelector('#sapper > .loading.visible')), { timeout: 10_000 })
      .toBe(true)
    await focusMindbox(page)
    await page.keyboard.type('/vault')
    await expect(mindbox(page)).toHaveValue('/vault')
    await page.evaluate(() => {
      const w = window as any
      w.__vl_first = null
      const poll = () => {
        const it = w._item('#chat/vault/1', true)
        if (it) {
          w.__vl_first = {
            boxVal: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            debounced: !!w._editor_change_pending,
            targetId: document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null,
            itemId: it.id,
          }
          return
        }
        requestAnimationFrame(poll)
      }
      requestAnimationFrame(poll)
    })
    await page.keyboard.press('Control+Enter')
    await expect
      .poll(() => page.evaluate(() => (window as any).__vl_first), { message: 'Ctrl+Enter /vault sets #chat/vault/1 on first frame with no debounce', timeout: 15_000 })
      .toEqual({
        boxVal: '#chat/vault/1',
        debounced: false,
        targetId: expect.any(String),
        itemId: expect.any(String),
      })
    const ctrlFirst = await page.evaluate(() => (window as any).__vl_first)
    expect(ctrlFirst.targetId, 'Ctrl+Enter /vault targets #chat/vault/1 on first frame').toBe(ctrlFirst.itemId)

    await userSet(page, '')
    await focusMindbox(page)
    await page.keyboard.type('/vault')
    await expect(mindbox(page)).toHaveValue('/vault')
    await page.keyboard.press('Shift+Enter')
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window._item('#chat/vault/2', true) as { id: string } | null
            const ta = document.activeElement as HTMLTextAreaElement | null
            return it && ta?.id === 'textarea-' + it.id
              ? { box: (window as any).MindBox.get(), end: ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length }
              : null
          }),
        { message: 'Shift+Enter /vault focuses #chat/vault/2 editor with caret at end', timeout: 15_000 },
      )
      .toEqual({ box: '#chat/vault/2', end: true })

    expect(errors, 'no console errors or pageerrors in /vault command-link row').toEqual([])
  } finally {
    await context.close()
  }
})

test('shared _chat_command sets mindbox_text on first frame, targets and scrolls to the new chat, opens empty commands in editor by default (two modifiers skip), and still navigates from an inline command link', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, CHAT_CMD_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'chat'), '/_install chat').toBeNull()
    await expect
      .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'installed items saved', timeout: 60_000 })
      .toBe(true)

    // Made-up chat command item calling _chat_command (like the eleven model commands, with no
    // network model agent), plus a tall pinned spacer and a separate item carrying a rendered
    // inline `/stub from link` command link.
    const stubText = [
      '#chat/stub',
      '```js:js_removed',
      'const _on_command_stub = msg => _chat_command(msg)',
      '```',
      '#_listen',
    ].join('\n')
    const todoText = [
      '#e2e_cc_todo selected item holding a command link',
      '<!--inert-->',
      'Start a chat with `/stub from link` now.',
      '<!--/inert-->',
    ].join('\n')
    await page.evaluate(
      ([stub, todo]) => {
        window._create(stub)
        window._create('#e2e_cc_pin #_pin\n\n<div style="height:1200px">spacer</div>')
        window._create(todo)
      },
      [stubText, todoText],
    )
    await expect
      .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 30_000 })
      .toBe(true)
    await page.reload()
    await loaded(page)
    errors.length = 0

    expect(
      await page.evaluate(() => {
        const chat = window._item('#chat', true)
        const stub = window._item('#chat/stub', true)
        return !!chat && !!stub && stub.dependencies.includes(chat.id)
      }),
      'premise: #chat/stub depends on #chat through #_autodep',
    ).toBe(true)

    // 1. Command run from a link inside an item while ANOTHER item (#e2e_cc_todo) is selected:
    // handleCommandReturn drops mindbox_text, so _chat_command_init falls back to MindBox.set and
    // navigates MindBox, target, and scroll to #chat/stub/0.
    await userSet(page, '#e2e_cc_todo')
    const todoId = await page.evaluate(() => window._item('#e2e_cc_todo', true)!.id)
    const cmdLink = page.locator(`.column:not(.hidden) .container[data-item-id="${todoId}"] .vault-result code.command-link[data-command-link="/stub from link"]`)
    await expect(cmdLink, 'rendered /stub command link is visible').toBeVisible({ timeout: 15_000 })
    await cmdLink.scrollIntoViewIfNeeded()
    await expect.poll(() => page.evaluate(() => document.body.scrollTop), { timeout: 5_000 }).toBeGreaterThan(0)
    await cmdLink.click()
    const modal = page.locator('.modal')
    await expect(modal, 'command confirmation dialog opens').toBeVisible({ timeout: 10_000 })
    await expect(modal.locator('code')).toHaveText('/stub from link')
    await modal.locator('.button.confirm', { hasText: 'Run' }).click()
    await expect(modal).toBeHidden()

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const chat = window._item('#chat/stub/0', true) as { id: string; text: string } | null
            const targetId = document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null
            const chatEl = chat ? (document.getElementById('super-container-' + chat.id) as HTMLElement | null) : null
            const rect = chatEl?.getBoundingClientRect() ?? null
            return {
              created: !!chat,
              chats: (window.__items as { label?: string }[]).map(i => i.label ?? '').filter(l => /^#chat\/stub\/\d+$/.test(l)).sort(),
              text: chat?.text ?? null,
              box: (window as any).MindBox.get() as string,
              targetMatchesChat: !!chat && targetId === chat.id,
              inView: !!rect && rect.top >= -5 && rect.top < window.innerHeight - 50,
              boxFocused: document.activeElement?.id === 'textarea-mindbox',
            }
          }),
        { message: 'confirmed /stub command link navigates MindBox, target, and viewport to #chat/stub/0', timeout: 15_000 },
      )
      .toEqual({
        created: true,
        chats: ['#chat/stub/0'],
        text: '#chat/stub/0\n<<user>> from link',
        box: '#chat/stub/0',
        targetMatchesChat: true,
        inView: true,
        boxFocused: false,
      })
    await expect.poll(() => savedId(page, '#chat/stub/0'), { timeout: 30_000 }).toBeTruthy()

    // 2. Typed `/stub hello` (with a message) via Control+Enter: MindBox shows #chat/stub/1 on the
    // first frame with no debounce, the item is created once without opening the editor, MindBox
    // blurs, and the page scrolls to #chat/stub/1.
    await userSet(page, '')
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as any).MindBox.get() === '' &&
              !(window as any).__layoutPending &&
              !(window as any)._editor_change_pending &&
              !document.querySelector('#sapper > .loading.visible'),
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
    await page.evaluate(() => {
      document.body.scrollTop = 0
    })
    await focusMindbox(page)
    await page.keyboard.type('/stub hello')
    await expect(mindbox(page)).toHaveValue('/stub hello')
    await expect.poll(() => page.evaluate(() => !(window as any)._editor_change_pending), { timeout: 5_000 }).toBe(true)
    await page.evaluate(() => {
      const w = window as any
      w.__cc_ctrl_first = null
      const poll = () => {
        const it = w._item('#chat/stub/1', true)
        if (it) {
          w.__cc_ctrl_first = {
            boxVal: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            debounced: !!w._editor_change_pending,
            targetId: document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null,
            itemId: it.id,
          }
          return
        }
        requestAnimationFrame(poll)
      }
      requestAnimationFrame(poll)
    })
    await page.keyboard.press('Control+Enter')
    await expect
      .poll(() => page.evaluate(() => (window as any).__cc_ctrl_first), {
        message: 'Ctrl+Enter /stub hello sets #chat/stub/1 on first frame with no debounce',
        timeout: 15_000,
      })
      .toEqual({
        boxVal: '#chat/stub/1',
        debounced: false,
        targetId: expect.any(String),
        itemId: expect.any(String),
      })
    const ctrlFirst = await page.evaluate(() => (window as any).__cc_ctrl_first)
    expect(ctrlFirst.targetId, 'Ctrl+Enter /stub hello targets #chat/stub/1 on first frame').toBe(ctrlFirst.itemId)

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const chat = window._item('#chat/stub/1', true) as { id: string; text: string; editing: boolean } | null
            const targetId = document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null
            const chatEl = chat ? (document.getElementById('super-container-' + chat.id) as HTMLElement | null) : null
            const rect = chatEl?.getBoundingClientRect() ?? null
            return {
              settled: !(window as any).__layoutPending && !document.querySelector('#sapper > .loading.visible'),
              chats: (window.__items as { label?: string }[]).map(i => i.label ?? '').filter(l => /^#chat\/stub\/\d+$/.test(l)).sort(),
              text: chat?.text ?? null,
              editing: chat?.editing ?? null,
              box: (window as any).MindBox.get() as string,
              boxFocused: document.activeElement?.id === 'textarea-mindbox',
              targetMatchesChat: !!chat && targetId === chat.id,
              scrolledDown: document.body.scrollTop > 0,
              inView: !!rect && rect.top >= -5 && rect.top < window.innerHeight - 50,
            }
          }),
        { message: 'Ctrl+Enter /stub hello settles with #chat/stub/1 created once, blurred box, targeted and scrolled into view', timeout: 15_000 },
      )
      .toEqual({
        settled: true,
        chats: ['#chat/stub/0', '#chat/stub/1'],
        text: '#chat/stub/1\n<<user>> hello',
        editing: false,
        box: '#chat/stub/1',
        boxFocused: false,
        targetMatchesChat: true,
        scrolledDown: true,
        inView: true,
      })
    await expect.poll(() => savedId(page, '#chat/stub/1'), { timeout: 30_000 }).toBeTruthy()

    // 3. Typed `/stub` via Shift+Enter: sets mindbox_text on first frame, creates #chat/stub/2
    // once, opens its editor focused with caret collapsed at the end.
    await userSet(page, '')
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as any).MindBox.get() === '' &&
              !(window as any).__layoutPending &&
              !(window as any)._editor_change_pending &&
              !document.querySelector('#sapper > .loading.visible'),
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
    await focusMindbox(page)
    await page.keyboard.type('/stub')
    await expect(mindbox(page)).toHaveValue('/stub')
    await expect.poll(() => page.evaluate(() => !(window as any)._editor_change_pending), { timeout: 5_000 }).toBe(true)
    await page.evaluate(() => {
      const w = window as any
      w.__cc_shift_first = null
      const poll = () => {
        const it = w._item('#chat/stub/2', true)
        if (it) {
          w.__cc_shift_first = {
            boxVal: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            debounced: !!w._editor_change_pending,
            targetId: document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null,
            itemId: it.id,
          }
          return
        }
        requestAnimationFrame(poll)
      }
      requestAnimationFrame(poll)
    })
    await page.keyboard.press('Shift+Enter')
    await expect
      .poll(() => page.evaluate(() => (window as any).__cc_shift_first), {
        message: 'Shift+Enter /stub sets #chat/stub/2 on first frame with no debounce',
        timeout: 15_000,
      })
      .toEqual({
        boxVal: '#chat/stub/2',
        debounced: false,
        targetId: expect.any(String),
        itemId: expect.any(String),
      })
    const shiftFirst = await page.evaluate(() => (window as any).__cc_shift_first)
    expect(shiftFirst.targetId, 'Shift+Enter /stub targets #chat/stub/2 on first frame').toBe(shiftFirst.itemId)

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window._item('#chat/stub/2', true) as { id: string } | null
            const ta = document.activeElement as HTMLTextAreaElement | null
            return it && ta?.id === 'textarea-' + it.id
              ? {
                  chats: (window.__items as { label?: string }[]).map(i => i.label ?? '').filter(l => /^#chat\/stub\/\d+$/.test(l)).sort(),
                  box: (window as any).MindBox.get(),
                  value: ta.value,
                  end: ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length,
                }
              : null
          }),
        { message: 'Shift+Enter /stub focuses #chat/stub/2 editor with caret at end', timeout: 15_000 },
      )
      .toEqual({
        chats: ['#chat/stub/0', '#chat/stub/1', '#chat/stub/2'],
        box: '#chat/stub/2',
        value: '#chat/stub/2\n<<user>> ',
        end: true,
      })
    await page.keyboard.type('x')
    expect(
      await page.evaluate(() => (document.activeElement as HTMLTextAreaElement | null)?.value ?? null),
      'typed character after Shift+Enter /stub lands at the end',
    ).toBe('#chat/stub/2\n<<user>> x')
    await page.keyboard.press('Backspace') // the draft as it was: Escape then closes it with no question, whether the first write has ended or not
    await page.keyboard.press('Escape')
    await expect.poll(() => savedId(page, '#chat/stub/2'), { timeout: 30_000 }).toBeTruthy()

    // 4a. Empty `/stub` via Cmd+Enter (Meta+Enter, without Shift): handler leaves edit unset, so
    // the app's new-item rule opens #chat/stub/3 in the editor with the caret collapsed at the end
    // by the first frame after editor focus (after the user macro and its space).
    await userSet(page, '')
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as any).MindBox.get() === '' &&
              !(window as any).__layoutPending &&
              !(window as any)._editor_change_pending &&
              !document.querySelector('#sapper > .loading.visible'),
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
    await focusMindbox(page)
    await page.keyboard.type('/stub')
    await expect(mindbox(page)).toHaveValue('/stub')
    await expect.poll(() => page.evaluate(() => !(window as any)._editor_change_pending), { timeout: 5_000 }).toBe(true)
    await page.evaluate(() => {
      const w = window as any
      w.__cc_cmd_caret = null
      const seen = (e: FocusEvent) => {
        const field = e.target as HTMLTextAreaElement | null
        if (field?.tagName != 'TEXTAREA' || field.id == 'textarea-mindbox') return
        document.removeEventListener('focusin', seen, true)
        requestAnimationFrame(() => {
          w.__cc_cmd_caret = [field.id, field.selectionStart, field.selectionEnd, field.value.length]
        })
      }
      document.addEventListener('focusin', seen, true)
    })
    await page.keyboard.press('Meta+Enter')
    const cmdExpected = '#chat/stub/3\n<<user>> '
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window._item('#chat/stub/3', true) as { id: string; editing: boolean } | null
            const ta = document.activeElement as HTMLTextAreaElement | null
            return it && ta?.id === 'textarea-' + it.id
              ? {
                  chats: (window.__items as { label?: string }[]).map(i => i.label ?? '').filter(l => /^#chat\/stub\/\d+$/.test(l)).sort(),
                  editing: !!it.editing,
                  box: (window as any).MindBox.get(),
                  value: ta.value,
                  end: ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length,
                }
              : null
          }),
        { message: 'Cmd+Enter on empty /stub opens #chat/stub/3 editor focused with caret at end', timeout: 15_000 },
      )
      .toEqual({
        chats: ['#chat/stub/0', '#chat/stub/1', '#chat/stub/2', '#chat/stub/3'],
        editing: true,
        box: '#chat/stub/3',
        value: cmdExpected,
        end: true,
      })
    const stub3EditorId = await page.evaluate(() => 'textarea-' + window._item('#chat/stub/3', true)!.id)
    await expect
      .poll(() => page.evaluate(() => (window as any).__cc_cmd_caret), {
        message: 'Cmd+Enter on empty /stub places caret at end by the first frame after editor focus',
        timeout: 10_000,
      })
      .toEqual([stub3EditorId, cmdExpected.length, cmdExpected.length, cmdExpected.length])
    await page.keyboard.type('y')
    expect(
      await page.evaluate(() => (document.activeElement as HTMLTextAreaElement | null)?.value ?? null),
      'typed character after Cmd+Enter /stub lands at the end',
    ).toBe('#chat/stub/3\n<<user>> y')
    await page.keyboard.press('Backspace') // as above: the draft as it was before Escape
    await page.keyboard.press('Escape')
    await expect
      .poll(() => page.evaluate(() => !(window._item('#chat/stub/3', true) as { editing?: boolean } | null)?.editing), {
        message: '#chat/stub/3 editor closes on Escape',
        timeout: 10_000,
      })
      .toBe(true)
    await expect.poll(() => savedId(page, '#chat/stub/3'), { timeout: 30_000 }).toBeTruthy()

    // 4b. Empty `/stub` with two modifiers (Meta+Alt+Enter, avoiding Ctrl+Alt which browsers may
    // block): the app's new-item rule creates #chat/stub/4 without opening the editor.
    await userSet(page, '')
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as any).MindBox.get() === '' &&
              !(window as any).__layoutPending &&
              !(window as any)._editor_change_pending &&
              !document.querySelector('#sapper > .loading.visible'),
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
    await focusMindbox(page)
    await page.keyboard.type('/stub')
    await expect(mindbox(page)).toHaveValue('/stub')
    await expect.poll(() => page.evaluate(() => !(window as any)._editor_change_pending), { timeout: 5_000 }).toBe(true)
    await page.keyboard.press('Meta+Alt+Enter')
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const chat = window._item('#chat/stub/4', true) as { id: string; text: string; editing: boolean } | null
            const targetId = document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null
            const active = document.activeElement
            return {
              settled: !(window as any).__layoutPending && !document.querySelector('#sapper > .loading.visible'),
              chats: (window.__items as { label?: string }[]).map(i => i.label ?? '').filter(l => /^#chat\/stub\/\d+$/.test(l)).sort(),
              text: chat?.text ?? null,
              editing: chat?.editing ?? null,
              box: (window as any).MindBox.get() as string,
              boxFocused: active?.id === 'textarea-mindbox',
              itemEditorActive: active?.tagName === 'TEXTAREA' && active.id.startsWith('textarea-') && active.id !== 'textarea-mindbox',
              targetMatchesChat: !!chat && targetId === chat.id,
            }
          }),
        { message: 'Meta+Alt+Enter on empty /stub creates #chat/stub/4 without opening the editor', timeout: 15_000 },
      )
      .toEqual({
        settled: true,
        chats: ['#chat/stub/0', '#chat/stub/1', '#chat/stub/2', '#chat/stub/3', '#chat/stub/4'],
        text: '#chat/stub/4\n<<user>> ',
        editing: false,
        box: '#chat/stub/4',
        boxFocused: false,
        itemEditorActive: false,
        targetMatchesChat: true,
      })
    await expect.poll(() => savedId(page, '#chat/stub/4'), { timeout: 30_000 }).toBeTruthy()

    expect(errors, 'no console errors or pageerrors in _chat_command row').toEqual([])
  } finally {
    await context.close()
  }
})

// SNOOZE DIALOG LAST CHOICE: choosing a time button via real keys (s, arrows, Enter) remembers it
// on this device so pressing s and immediately Enter on the auto-selected next todo repeats the
// same snooze and advances again, and after a page reload s opens with the same button already lit
test('snooze dialog remembers the last choice across immediate s+Enter and page reload', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', SNOOZE_LAST_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(SNOOZE_LAST_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  const watchPage = (p: Page, tag: string) => {
    p.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
    p.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(`${tag}: ${msg.text()}`)))
    p.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  watchPage(page, 'main')
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, SNOOZE_LAST_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    const saved = () =>
      expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)

    for (const text of ['#sl_one\n#todo first snooze item', '#sl_two\n#todo second snooze item', '#sl_three\n#todo third snooze item']) {
      await page.evaluate(t => void window._create(t), text)
    }
    await saved()

    const mainRowNames = (p: Page = page) =>
      p.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find(
          (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
        )
        return [...(main?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(
          r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
        )
      })
    const boxNow = (p: Page = page) => p.evaluate(() => ((window as any).MindBox.get() as string).trim())
    const selectRow = async (name: string, p: Page = page) => {
      await userSet(p, name)
      await expect.poll(() => boxNow(p), { message: `selected ${name}`, timeout: 5_000 }).toBe(name)
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    }
    const snoozePaintState = (p: Page = page) =>
      p.evaluate(() => {
        const lit = [...document.querySelectorAll('.snooze-modal .lit')].map(el => el.textContent?.trim() || el.tagName.toLowerCase())
        const painted = [...document.querySelectorAll('.snooze-modal .button')]
          .filter(el => getComputedStyle(el).backgroundColor === 'rgb(85, 153, 255)')
          .map(el => el.textContent?.trim() ?? '')
        const notifyChecked = !!(document.querySelector('.snooze-modal .notify input') as HTMLInputElement | null)?.checked
        return { lit, painted, notifyChecked }
      })

    await expect
      .poll(() => mainRowNames().then(r => ['#sl_one', '#sl_two', '#sl_three'].every(n => r.includes(n))), {
        message: 'all three todos listed in main widget',
        timeout: 15_000,
      })
      .toBe(true)
    const initialRows = (await mainRowNames()).filter((n): n is string => !!n)
    expect(initialRows.length, 'at least three todos in main list').toBeGreaterThanOrEqual(3)
    const [first, second, third] = initialRows as [string, string, string]

    // Open a second window on the same account BEFORE the first choice so it stands open beside
    // the first window and is never reloaded after the choice (also opens once while empty so a
    // per-page cached reader would hold nothing)
    const peer = await context.newPage()
    watchPage(peer, 'peer')
    expect(await interceptMindItems(peer), 'mind.items local checkout on peer window').toBe(true)
    await peer.goto(page.url().replace(/[?#].*$/, ''))
    await loaded(peer)
    await expect.poll(() => mainRowNames(peer).then(r => r.includes(third)), { message: `${third} listed in second window`, timeout: 15_000 }).toBe(true)
    const peerSnoozeDlg = peer.locator('.snooze-modal')
    await selectRow(third, peer)
    await peer.keyboard.press('s')
    await expect(peerSnoozeDlg, 's opens snooze dialog in second window before any choice').toBeVisible({ timeout: 5_000 })
    await peer.evaluate(() => (window as any)._update_dom())
    expect(await peerSnoozeDlg.locator('.lit').count(), 'second window opens with nothing lit before any choice').toBe(0)
    await peer.keyboard.press('Escape')
    await expect(peerSnoozeDlg, 'Escape closes initial snooze dialog in second window').toBeHidden({ timeout: 5_000 })
    await page.bringToFront()

    // 1. On the first todo: s, arrows to 1d, Enter -> snoozed for ~1d and the next row is selected
    const snoozeDlg = page.locator('.snooze-modal')
    await selectRow(first)
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze dialog on first todo').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => (window as any)._update_dom())
    expect(await snoozeDlg.locator('.lit').count(), 'fresh device opens with nothing lit').toBe(0)
    await page.keyboard.press('ArrowRight') // wait
    await page.keyboard.press('ArrowRight') // 1h
    await page.keyboard.press('ArrowRight') // 3h
    await page.keyboard.press('ArrowRight') // 6h
    await page.keyboard.press('ArrowRight') // 1d
    expect(await snoozePaintState(), 'five right arrows light and paint 1d').toEqual({
      lit: ['1d'],
      painted: ['1d'],
      notifyChecked: false,
    })
    const beforeFirst = Date.now()
    await page.keyboard.press('Enter')
    await expect(snoozeDlg, 'Enter closes snooze dialog for first todo').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainRowNames().then(r => !r.includes(first)), { message: `${first} left main list`, timeout: 15_000 }).toBe(true)
    const firstSnoozed = await page.evaluate(name => ((window._item(name, true) as any)?._global_store?._todoer?.snoozed ?? 0) as number, first)
    expect(Math.abs(firstSnoozed - (beforeFirst + 24 * 3_600_000)), `${first} snooze time (${firstSnoozed}) is within 1 minute of 1d`).toBeLessThan(60_000)
    await expect.poll(boxNow, { message: `auto-advanced selection to ${second}`, timeout: 10_000 }).toBe(second)

    // 2. On the auto-selected second todo: s followed AT ONCE by Enter (no wait or assertion between)
    const beforeSecond = Date.now()
    await page.keyboard.press('s')
    await page.keyboard.press('Enter')
    await expect(snoozeDlg, 'immediate s+Enter closes snooze dialog for second todo').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainRowNames().then(r => !r.includes(second)), { message: `${second} left main list`, timeout: 15_000 }).toBe(true)
    const secondState = await page.evaluate(name => {
      const it = window._item(name, true) as any
      const todoer = window._item('#todoer', true) as any
      const raw = localStorage.getItem('mindpage_todoer_snooze_last')
      const itemStoreRaw = todoer?.saved_id ? localStorage.getItem('mindpage_item_store_' + todoer.saved_id) : null
      return {
        snoozed: (it?._global_store?._todoer?.snoozed ?? 0) as number,
        editing: !!it?.editing,
        storedChoice: raw ? JSON.parse(raw) : null,
        itemStoreRaw,
        globalHasChoice: 'snooze_last' in (todoer?._global_store ?? {}),
      }
    }, second)
    expect(
      Math.abs(secondState.snoozed - (beforeSecond + 24 * 3_600_000)),
      `${second} snooze time (${secondState.snoozed}) is within 1 minute of 1d`,
    ).toBeLessThan(60_000)
    expect(secondState.editing, 'immediate s+Enter did not open item editor').toBe(false)
    expect(secondState.storedChoice, 'todoer localStorage key holds 1d').toEqual({ label: '1d' })
    expect(secondState.itemStoreRaw, 'todoer item local store is unused').toBeNull()
    expect(secondState.globalHasChoice, 'todoer global store does not hold snooze_last').toBe(false)
    await expect.poll(() => boxNow(), { message: `auto-advanced selection to ${third}`, timeout: 10_000 }).toBe(third)

    // 2b. In the second window (open since before the first choice, never reloaded): s on a todo
    //     shows 1d already lit and painted; Escape closes it and leaves the todo unsnoozed
    await peer.bringToFront()
    await selectRow(third, peer)
    await peer.keyboard.press('s')
    await expect(peerSnoozeDlg, 's opens snooze dialog in second window without reload').toBeVisible({ timeout: 5_000 })
    await expect
      .poll(() => snoozePaintState(peer), { message: 'second window lights and paints 1d with no reload after choice', timeout: 5_000 })
      .toEqual({ lit: ['1d'], painted: ['1d'], notifyChecked: false })
    await peer.keyboard.press('Escape')
    await expect(peerSnoozeDlg, 'Escape closes second window snooze dialog').toBeHidden({ timeout: 5_000 })
    expect(await mainRowNames(peer), `${third} remains unsnoozed in second window after Escape`).toContain(third)
    await peer.close()
    await page.bringToFront()

    // 3. Reload the page: s on the third todo opens with 1d already lit before any other key
    await saved()
    await page.reload()
    await loaded(page)
    await expect.poll(() => mainRowNames().then(r => r.includes(third)), { message: `${third} listed after reload`, timeout: 15_000 }).toBe(true)
    await selectRow(third)
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze dialog after reload').toBeVisible({ timeout: 5_000 })
    await expect
      .poll(snoozePaintState, { message: 'reloaded snooze dialog lights and paints 1d before any other key', timeout: 5_000 })
      .toEqual({ lit: ['1d'], painted: ['1d'], notifyChecked: false })
    await page.keyboard.press('Escape')
    await expect(snoozeDlg, 'Escape closes reloaded snooze dialog').toBeHidden({ timeout: 5_000 })
    expect(await mainRowNames(), `${third} remains unsnoozed after Escape`).toContain(third)
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)

    // 4. At a 360 px viewport the first row's seven buttons stand on one line and inside the window
    await page.evaluate(() => localStorage.removeItem('mindpage_todoer_snooze_last'))
    await page.setViewportSize({ width: 360, height: 800 })
    try {
      await selectRow(third)
      await page.keyboard.press('s')
      await expect(snoozeDlg, 's opens snooze dialog at 360 px viewport').toBeVisible({ timeout: 5_000 })
      await page.evaluate(() => (window as any)._update_dom())
      const narrowRow = await page.evaluate(() => {
        const vw = window.innerWidth
        const btns = [...document.querySelectorAll('.snooze-modal .row:first-child .button')]
        const rects = btns.map(el => {
          const r = el.getBoundingClientRect()
          return {
            label: el.getAttribute('data-label') || el.textContent?.trim() || '',
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          }
        })
        return { vw, rects }
      })
      expect(narrowRow.vw, 'viewport width is 360 px').toBe(360)
      expect(narrowRow.rects.map(r => r.label), 'first row has all eight buttons in order').toEqual(['wait', '1h', '3h', '6h', '1d', '3d', '7d', '28d'])
      const top0 = narrowRow.rects[0].top
      const bot0 = narrowRow.rects[0].bottom
      expect(
        narrowRow.rects.every(r => r.width > 0 && r.height > 0 && Math.abs(r.top - top0) <= 1 && Math.abs(r.bottom - bot0) <= 1),
        `all eight first-row buttons stand on one line at 360 px: ${JSON.stringify(narrowRow.rects)}`,
      ).toBe(true)
      expect(
        narrowRow.rects.every((r, i) => r.left >= 0 && r.right <= narrowRow.vw && (i == 0 || r.left >= narrowRow.rects[i - 1].right)),
        `all eight first-row buttons fit in order inside the ${narrowRow.vw} px window: ${JSON.stringify(narrowRow.rects)}`,
      ).toBe(true)
      await page.keyboard.press('Escape')
      await expect(snoozeDlg, 'Escape closes narrow snooze dialog').toBeHidden({ timeout: 5_000 })
      await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 })
    }

    // 5. From nothing lit: TWO Rights pass wait to light 1h and Enter snoozes for about 60 minutes
    await selectRow(third)
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze dialog with nothing lit').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => (window as any)._update_dom())
    expect(await snoozeDlg.locator('.lit').count(), 'nothing is lit after clearing remembered choice').toBe(0)
    await page.keyboard.press('ArrowRight') // wait
    await page.keyboard.press('ArrowRight') // 1h
    expect(await snoozePaintState(), 'two right arrows from nothing lit light and paint 1h').toEqual({
      lit: ['1h'],
      painted: ['1h'],
      notifyChecked: false,
    })
    const before1h = Date.now()
    await page.keyboard.press('Enter')
    await expect(snoozeDlg, 'Enter on lit 1h closes snooze dialog').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainRowNames().then(r => !r.includes(third)), { message: `${third} left main list after 1h snooze`, timeout: 15_000 }).toBe(true)
    const thirdSnoozed = await page.evaluate(name => {
      const it = window._item(name, true) as any
      const raw = localStorage.getItem('mindpage_todoer_snooze_last')
      return {
        snoozed: (it?._global_store?._todoer?.snoozed ?? 0) as number,
        storedChoice: raw ? JSON.parse(raw) : null,
      }
    }, third)
    expect(Math.abs(thirdSnoozed.snoozed - (before1h + 3_600_000)), `${third} snooze time (${thirdSnoozed.snoozed}) is within 1 minute of 1h`).toBeLessThan(60_000)
    expect(thirdSnoozed.storedChoice, 'localStorage remembers 1h').toEqual({ label: '1h' })

    expect(errors, 'no console errors or pageerrors in snooze-last-choice row').toEqual([])
  } finally {
    await context.close()
  }
})

// SNOOZE COUNT AND "SOMEDAY": the dialog shows "someday" beside the notify box, on its line (a
// device that shows no notification says so in a small note under the box's words); choosing it omits
// notify from saved state and puts the todo at the bottom of the snoozed list labelled "someday";
// a second snooze of another todo shows its count in mark.age while persisted state keeps both
// snooze_count and snooze_first across unsnoozes and re-snoozes
test('snooze dialog offers someday, puts someday rows at the bottom of the snoozed list, and tracks snooze count and first time', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', SNOOZE_PAIR_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(SNOOZE_PAIR_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, SNOOZE_PAIR_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    const saved = () =>
      expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await page.evaluate(() => void window._create('#sp_snz_list #_pin #_menu\n<<todoer_widget({snoozed: true})>>\n#_todoer'))
    for (const text of [
      '#sp_later\n#todo revisit this old idea someday',
      '#sp_dated\n#todo follow up on deployment',
      '#sp_repeat\n#todo pay quarterly tax bill',
    ]) {
      await page.evaluate(t => void window._create(t), text)
    }
    await saved()
    await expect.poll(() => page.locator('.column:not(.hidden) .todoer-widget').count(), { message: 'main, delegated, and snoozed widgets mounted', timeout: 30_000 }).toBe(3)

    const widgetRows = (wantSnoozed: boolean) =>
      page.evaluate(isSnoozed => {
        const w = [...document.querySelectorAll('.column:not(.hidden) .todoer-widget')].find(
          (el: any) => !el.closest('#cache-div, .super-container.hidden') && !!el._snoozed === isSnoozed && !el._delegated,
        )
        return [...(w?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(r => {
          const it = window._item(r.getAttribute('data-id')!, true) as any
          const mark = r.querySelector('.list-item > mark.age:first-child') as HTMLElement | null
          return {
            name: it?.name ?? null,
            markText: mark?.textContent ?? null,
            markTitle: mark?.getAttribute('title') ?? null,
          }
        })
      }, wantSnoozed)
    const mainRowNames = () => widgetRows(false).then(rows => rows.map(r => r.name))
    const snoozedRows = () => widgetRows(true)
    const boxNow = () => page.evaluate(() => ((window as any).MindBox.get() as string).trim())
    const selectRow = async (name: string) => {
      await userSet(page, name)
      await expect.poll(boxNow, { message: `selected ${name}`, timeout: 5_000 }).toBe(name)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    }
    const persistedTodoer = async (name: string) => {
      const id = await savedId(page, name)
      return id ? ((await serverStore(`global_store_${id}`, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET))?._todoer ?? null) : null
    }

    await expect
      .poll(() => mainRowNames().then(r => ['#sp_later', '#sp_dated', '#sp_repeat'].every(n => r.includes(n))), {
        message: 'all three todos listed in main widget',
        timeout: 15_000,
      })
      .toBe(true)

    expect(
      await page.evaluate(() => [(window as any)._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'old Body layout active for snooze dialog someday check',
    ).toEqual(['body', null])

    const snoozeDlg = page.locator('.snooze-modal')
    const somedayBtn = snoozeDlg.locator('.notify .button[data-label="someday"]')
    const somedayGlyph = somedayBtn.locator('.someday-glyph')

    // 1. Open dialog on #sp_later: glyph + "someday" label are both visible; accessible name stays "someday"; even with notify checked, choosing it omits notify
    await selectRow('#sp_later')
    const beforeLater = Date.now()
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze dialog on #sp_later').toBeVisible({ timeout: 5_000 })
    await expect(somedayBtn, 'snooze dialog shows someday button').toBeVisible({ timeout: 5_000 })
    // Custom date-field + snooze-button height parity (wide 1280 px, 390 px, and forced-tall field)
    const measureCustomRow = () =>
      snoozeDlg.evaluate(dlg => {
        const inp = dlg.querySelector('.custom input[type="datetime-local"]') as HTMLElement
        const btn = dlg.querySelector('.custom .button.snooze') as HTMLElement
        const rd = (r: DOMRect) => ({
          top: +(r.top.toFixed(2)),
          height: +(r.height.toFixed(2)),
          bottom: +(r.bottom.toFixed(2)),
        })
        return { vw: window.innerWidth, inp: rd(inp.getBoundingClientRect()), btn: rd(btn.getBoundingClientRect()) }
      })
    const customWide = await measureCustomRow()
    let custom390: { vw: number; inp: { top: number; height: number; bottom: number }; btn: { top: number; height: number; bottom: number } }
    await page.setViewportSize({ width: 390, height: 800 })
    try {
      custom390 = await measureCustomRow()
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 })
    }
    const customTall = await snoozeDlg.evaluate(dlg => {
      const inp = dlg.querySelector('.custom input[type="datetime-local"]') as HTMLElement
      const btn = dlg.querySelector('.custom .button.snooze') as HTMLElement
      const prevHeight = inp.style.height
      try {
        inp.style.height = '54px'
        const rd = (r: DOMRect) => ({
          top: +(r.top.toFixed(2)),
          height: +(r.height.toFixed(2)),
          bottom: +(r.bottom.toFixed(2)),
        })
        return { vw: window.innerWidth, inp: rd(inp.getBoundingClientRect()), btn: rd(btn.getBoundingClientRect()) }
      } finally {
        inp.style.height = prevHeight
      }
    })
    console.log('SNOOZE_CUSTOM_ROW_METRICS', JSON.stringify({ wide: customWide, w390: custom390, tall: customTall }))
    expect(Math.abs(customWide.btn.top - customWide.inp.top), `wide custom button top matches input: ${JSON.stringify(customWide)}`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(customWide.btn.bottom - customWide.inp.bottom), `wide custom button bottom matches input: ${JSON.stringify(customWide)}`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(custom390.btn.top - custom390.inp.top), `390 px custom button top matches input: ${JSON.stringify(custom390)}`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(custom390.btn.bottom - custom390.inp.bottom), `390 px custom button bottom matches input: ${JSON.stringify(custom390)}`).toBeLessThanOrEqual(0.5)
    expect(customTall.inp.height, `forced-tall input grew: ${JSON.stringify(customTall)}`).toBeGreaterThanOrEqual(53.5)
    expect(Math.abs(customTall.btn.top - customTall.inp.top), `taller input custom button top matches input: ${JSON.stringify(customTall)}`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(customTall.btn.bottom - customTall.inp.bottom), `taller input custom button bottom matches input: ${JSON.stringify(customTall)}`).toBeLessThanOrEqual(0.5)
    await expect(somedayBtn, 'someday button accessible name stays word').toHaveAccessibleName('someday')
    await expect(somedayGlyph, 'someday button glyph is visible').toBeVisible()
    await expect(somedayGlyph, 'someday button glyph text is ∞').toHaveText('∞')
    await expect(somedayGlyph, 'someday button glyph is aria-hidden').toHaveAttribute('aria-hidden', 'true')
    const btnCheck = await somedayBtn.evaluate(btn => {
      const sp = btn.querySelector('.someday-glyph') as HTMLElement | null
      const txtNode = [...btn.childNodes].find(n => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim() === 'someday') as Text | undefined
      if (!sp || !txtNode) return null
      const rng = document.createRange()
      rng.selectNodeContents(txtNode)
      const rBtn = btn.getBoundingClientRect()
      const rSp = sp.getBoundingClientRect()
      const rTxt = rng.getBoundingClientRect()
      const hit = (r: DOMRect, el: Element) => {
        const h = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)
        return !!h && (h === el || el.contains(h))
      }
      const ink = (el: Element, ch: string) => {
        const cs = getComputedStyle(el)
        const ctx = document.createElement('canvas').getContext('2d')!
        ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
        const m = ctx.measureText(ch)
        return { h: +(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent).toFixed(2), w: +(m.actualBoundingBoxLeft + m.actualBoundingBoxRight).toFixed(2) }
      }
      const g = ink(sp, '∞'), lx = ink(btn, 'x'), ux = ink(btn, 'X'), dg = ink(btn, '3')
      return {
        glyphVisible: rSp.width > 0 && rSp.height > 0 && hit(rSp, sp),
        labelVisible: rTxt.width > 0 && rTxt.height > 0 && hit(rTxt, btn),
        glyphBeforeLabel: rSp.right < rTxt.left,
        btnH: Math.round(rBtn.height),
        glyphInk: g, xInk: lx, capInk: ux, digitInk: dg,
        sizeOk: g.h >= lx.h && g.h <= ux.h && g.w >= dg.w,
      }
    })
    expect(btnCheck, `someday button glyph & label visibility and ink size: ${JSON.stringify(btnCheck)}`).toMatchObject({
      glyphVisible: true, labelVisible: true, glyphBeforeLabel: true, btnH: 46, sizeOk: true,
    })
    // on the notify box's line
    const lineOf = async (locator: any) => {
      const box = await locator.boundingBox()
      return box ? Math.round(box.y + box.height / 2) : null
    }
    expect(
      Math.abs(((await lineOf(somedayBtn)) ?? -99) - ((await lineOf(snoozeDlg.locator('.notify label'))) ?? 99)),
      'someday stands on the notify box\'s line'
    ).toBeLessThanOrEqual(1)
    // the note under the box's words, by the dialog's own path: a device whose permission prompt is
    // dismissed (asked at the box's check, still not granted) shows its longest note. The note is a
    // second line of the label that starts where the words start (a note wider than the words must
    // not push them off the box), stands under the box's line, and the box with its two lines is
    // centred against someday
    await page.evaluate(() => {
      Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true })
      Notification.requestPermission = async () => 'default'
    })
    await snoozeDlg.locator('.notify input[type=checkbox]').check()
    await expect(snoozeDlg.locator('.notify .hint'), 'a dismissed prompt is told under the box\'s words').toHaveText('(not allowed yet on this device)')
    await expect(snoozeDlg.locator('.notify .hint')).toBeVisible()
    const noteGeo = await snoozeDlg.locator('.notify label').evaluate(label => {
      const words = [...label.childNodes].find(n => n.nodeType == Node.TEXT_NODE && n.textContent?.trim()) as Text
      const range = document.createRange()
      range.selectNodeContents(words)
      const [w, h, box] = [range.getBoundingClientRect(), label.querySelector('.hint')!.getBoundingClientRect(), label.querySelector('input')!.getBoundingClientRect()]
      return { left: Math.abs(h.left - w.left), wider: h.width > w.width, under: h.top >= box.bottom - 1, boxOnWords: Math.abs(box.top + box.height / 2 - (w.top + w.height / 2)) }
    })
    expect(
      [noteGeo.wider, noteGeo.left <= 1, noteGeo.under, noteGeo.boxOnWords <= 1.5, Math.abs(((await lineOf(snoozeDlg.locator('.notify label'))) ?? -99) - ((await lineOf(somedayBtn)) ?? 99)) <= 1],
      'the note (wider than the words) starts where the words start, under the box\'s line; the box stays on the words\' line; the group is centred against someday'
    ).toEqual([true, true, true, true, true])
    // With the longest hint already visible, verify horizontal bounds of checkbox, hint, and someday button at 360 px
    await page.setViewportSize({ width: 360, height: 800 })
    try {
      const notify360 = await snoozeDlg.evaluate(dlg => {
        const modal = (dlg.closest('.modal') ?? dlg) as HTMLElement
        const mCs = getComputedStyle(modal)
        const mRect = modal.getBoundingClientRect()
        const innerLeft = mRect.left + (parseFloat(mCs.paddingLeft) || 0)
        const innerRight = mRect.right - (parseFloat(mCs.paddingRight) || 0)
        const label = dlg.querySelector('.notify label') as HTMLElement
        const box = dlg.querySelector('.notify input[type="checkbox"]') as HTMLElement
        const hint = dlg.querySelector('.notify .hint') as HTMLElement
        const btn = dlg.querySelector('.notify .button[data-label="someday"]') as HTMLElement
        const rd = (r: DOMRect) => ({ left: +(r.left.toFixed(1)), right: +(r.right.toFixed(1)), top: +(r.top.toFixed(1)), bottom: +(r.bottom.toFixed(1)), width: +(r.width.toFixed(1)), height: +(r.height.toFixed(1)) })
        return {
          vw: window.innerWidth,
          modalLeft: +(mRect.left.toFixed(1)),
          modalRight: +(mRect.right.toFixed(1)),
          innerLeft: +(innerLeft.toFixed(1)),
          innerRight: +(innerRight.toFixed(1)),
          innerWidth: +((innerRight - innerLeft).toFixed(1)),
          box: rd(box.getBoundingClientRect()),
          hint: rd(hint.getBoundingClientRect()),
          label: rd(label.getBoundingClientRect()),
          btn: rd(btn.getBoundingClientRect()),
        }
      })
      console.log('SOMEDAY_MODAL_360_METRICS', JSON.stringify(notify360))
      expect(notify360.vw, 'narrow modal check runs at 360 px viewport').toBe(360)
      expect(notify360.box.left, `checkbox fits inside modal padding at 360 px: ${JSON.stringify(notify360)}`).toBeGreaterThanOrEqual(notify360.innerLeft - 0.5)
      expect(notify360.hint.left, `hint fits inside modal padding at 360 px: ${JSON.stringify(notify360)}`).toBeGreaterThanOrEqual(notify360.innerLeft - 0.5)
      expect(notify360.label.left, `label fits inside modal padding at 360 px: ${JSON.stringify(notify360)}`).toBeGreaterThanOrEqual(notify360.innerLeft - 0.5)
      expect(notify360.box.right, `checkbox does not overlap hint at 360 px: ${JSON.stringify(notify360)}`).toBeLessThan(notify360.hint.left)
      expect(notify360.hint.right, `hint does not overlap someday button at 360 px: ${JSON.stringify(notify360)}`).toBeLessThan(notify360.btn.left)
      expect(notify360.btn.right, `someday button fits inside modal padding at 360 px: ${JSON.stringify(notify360)}`).toBeLessThanOrEqual(notify360.innerRight + 0.5)
      expect(
        Math.abs((notify360.btn.top + notify360.btn.bottom) / 2 - (notify360.label.top + notify360.label.bottom) / 2),
        `notify group stays centered on one line at 360 px: ${JSON.stringify(notify360)}`,
      ).toBeLessThanOrEqual(1.5)
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 })
    }
    await somedayGlyph.click()
    await expect(snoozeDlg, 'clicking someday closes snooze dialog').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    const afterLater = Date.now()

    await expect.poll(() => mainRowNames().then(r => !r.includes('#sp_later')), { message: '#sp_later left main list', timeout: 15_000 }).toBe(true)
    await expect.poll(() => snoozedRows().then(r => r.map(x => [x.name, x.markText, x.markTitle])), { message: '#sp_later in snoozed list labelled ∞ with someday title', timeout: 15_000 }).toEqual([
      ['#sp_later', '∞', 'someday'],
    ])
    const laterAge = page.locator('.column:not(.hidden) .todoer-widget .list-item-container', { hasText: 'revisit this old idea someday' }).locator('mark.age')
    await expect(laterAge, '#sp_later someday mark visible').toBeVisible()
    await expect(laterAge.locator('.someday-glyph'), '#sp_later row glyph span visible').toBeVisible()
    await expect(laterAge.locator('.someday-glyph'), '#sp_later row glyph span text is ∞').toHaveText('∞')
    await expect(laterAge, '#sp_later someday mark carries role="img"').toHaveAttribute('role', 'img')
    await expect(laterAge, '#sp_later someday mark accessible name is someday').toHaveAccessibleName('someday')
    let laterFirst = 0
    await expect
      .poll(
        async () => {
          const s = await persistedTodoer('#sp_later')
          if (!s) return null
          laterFirst = s.snooze_first
          return {
            snoozed: s.snoozed,
            someday: s.someday ?? null,
            notify: s.notify ?? null,
            count: s.snooze_count ?? null,
            firstInRange: typeof s.snooze_first == 'number' && s.snooze_first >= beforeLater - 5_000 && s.snooze_first <= afterLater + 5_000,
          }
        },
        { message: '#sp_later saved state persists someday, count 1, first time, and no notify', timeout: 30_000 },
      )
      .toEqual({ snoozed: Number.MAX_SAFE_INTEGER, someday: null, notify: null, count: 1, firstInRange: true })

    // 2. Snooze #sp_dated for 28d (opening lights remembered someday first) and #sp_repeat for 3h:
    //    #sp_later stands at the bottom below even 28d; first snoozes show no count
    await selectRow('#sp_dated')
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze dialog on #sp_dated').toBeVisible({ timeout: 5_000 })
    await expect
      .poll(() => page.evaluate(() => [...document.querySelectorAll('.snooze-modal .lit')].map(el => el.getAttribute('data-label') || el.textContent?.trim() || '')), {
        message: 'remembered someday choice opens lit',
        timeout: 5_000,
      })
      .toEqual(['someday'])
    await snoozeDlg.locator('.button', { hasText: /^28d$/ }).click()
    await expect(snoozeDlg).toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)

    await selectRow('#sp_repeat')
    const beforeRepeat1 = Date.now()
    await page.keyboard.press('s')
    await expect(snoozeDlg).toBeVisible({ timeout: 5_000 })
    await snoozeDlg.locator('.button', { hasText: /^3h$/ }).click()
    await expect(snoozeDlg).toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    const afterRepeat1 = Date.now()

    await expect
      .poll(() => snoozedRows().then(r => r.map(x => [x.name, x.markText])), {
        message: 'snoozed list puts 3h, 28d, then someday at bottom, with no count on 1st snooze',
        timeout: 15_000,
      })
      .toEqual([
        ['#sp_repeat', '3h'],
        ['#sp_dated', '28d'],
        ['#sp_later', '∞'],
      ])
    const rowMetrics = await page.evaluate(() => {
      const w = [...document.querySelectorAll('.column:not(.hidden) .todoer-widget')].find(
        (el: any) => !el.closest('#cache-div, .super-container.hidden') && !!el._snoozed && !el._delegated,
      )
      const rows = [...(w?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])]
      const findByName = (name: string) => rows.find(r => (window._item(r.getAttribute('data-id')!, true) as any)?.name === name) as HTMLElement | undefined
      const dated = findByName('#sp_dated')
      const later = findByName('#sp_later')
      if (!dated || !later) return null
      const dLi = dated.querySelector(':scope > .list-item') as HTMLElement
      const lLi = later.querySelector(':scope > .list-item') as HTMLElement
      const dAge = dLi.querySelector(':scope > mark.age') as HTMLElement
      const lAge = lLi.querySelector(':scope > mark.age') as HTMLElement
      const lSp = lAge.querySelector(':scope > .someday-glyph') as HTMLElement | null
      const dTodo = [...dLi.querySelectorAll('mark:not(.age):not(.waits):not(.score)')].find(m => m.textContent === '#todo') as HTMLElement | null
      const lTodo = [...lLi.querySelectorAll('mark:not(.age):not(.waits):not(.score)')].find(m => m.textContent === '#todo') as HTMLElement | null
      if (!lSp || !dTodo || !lTodo) return null
      const ink = (el: Element, ch: string) => {
        const cs = getComputedStyle(el)
        const ctx = document.createElement('canvas').getContext('2d')!
        ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
        const m = ctx.measureText(ch)
        return { h: +(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent).toFixed(2), w: +(m.actualBoundingBoxLeft + m.actualBoundingBoxRight).toFixed(2) }
      }
      const g = ink(lSp, '∞'), lx = ink(dAge, 'x'), ux = ink(dAge, 'X'), dg = ink(dAge, '3')
      const [rDLi, rLLi, rDAge, rLAge, rDTodo, rLTodo] = [dLi, lLi, dAge, lAge, dTodo, lTodo].map(e => e.getBoundingClientRect())
      return {
        glyphInk: g, xInk: lx, capInk: ux, digitInk: dg,
        sizeOk: g.h >= lx.h && g.h <= ux.h && g.w >= dg.w,
        datedRowH: +rDLi.height.toFixed(2), somedayRowH: +rLLi.height.toFixed(2),
        datedAgeH: +rDAge.height.toFixed(2), somedayAgeH: +rLAge.height.toFixed(2),
        datedAgeTop: +(rDAge.top - rDLi.top).toFixed(2), somedayAgeTop: +(rLAge.top - rLLi.top).toFixed(2),
        datedTodoTop: +(rDTodo.top - rDLi.top).toFixed(2), somedayTodoTop: +(rLTodo.top - rLLi.top).toFixed(2),
      }
    })
    expect(rowMetrics, `someday row ink size and geometry vs dated: ${JSON.stringify(rowMetrics)}`).toMatchObject({ sizeOk: true })
    expect(rowMetrics!.somedayRowH, 'someday row keeps same height as dated row').toBeCloseTo(rowMetrics!.datedRowH, 1)
    expect(rowMetrics!.somedayAgeH, 'someday mark keeps same height as dated mark').toBeCloseTo(rowMetrics!.datedAgeH, 1)
    expect(rowMetrics!.somedayAgeTop, 'someday mark keeps same top offset as dated mark').toBeCloseTo(rowMetrics!.datedAgeTop, 1)
    expect(rowMetrics!.somedayTodoTop, 'someday row #todo baseline matches dated row').toBeCloseTo(rowMetrics!.datedTodoTop, 1)
    console.log('S2_GLYPH_E2E_METRICS', JSON.stringify({ btnCheck, rowMetrics }))
    let repeatFirst = 0
    await expect
      .poll(
        async () => {
          const s = await persistedTodoer('#sp_repeat')
          if (!s) return null
          repeatFirst = s.snooze_first
          return {
            count: s.snooze_count ?? null,
            firstInRange: typeof s.snooze_first == 'number' && s.snooze_first >= beforeRepeat1 - 5_000 && s.snooze_first <= afterRepeat1 + 5_000,
          }
        },
        { message: '#sp_repeat saved state after 1st snooze holds count 1 and first time', timeout: 30_000 },
      )
      .toEqual({ count: 1, firstInRange: true })

    // 3. Bring #sp_repeat back with s and snooze it a second time (6h): row shows "6h ×2" and saved
    //    state holds snooze_count 2 with the original snooze_first unchanged
    await selectRow('#sp_repeat')
    await page.keyboard.press('s')
    await expect.poll(() => mainRowNames().then(r => r.includes('#sp_repeat')), { message: '#sp_repeat unsnoozed back to main list', timeout: 15_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)

    await selectRow('#sp_repeat')
    await page.keyboard.press('s')
    await expect(snoozeDlg).toBeVisible({ timeout: 5_000 })
    await snoozeDlg.locator('.button', { hasText: /^6h$/ }).click()
    await expect(snoozeDlg).toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)

    await expect
      .poll(
        () =>
          snoozedRows().then(r =>
            r.map(x => ({ name: x.name, text: x.markText, hasHistoryTitle: /snoozed 2 times since /.test(x.markTitle ?? '') })),
          ),
        { message: '2nd snooze shows count in mark.age and keeps someday at bottom', timeout: 15_000 },
      )
      .toEqual([
        { name: '#sp_repeat', text: '6h ×2', hasHistoryTitle: true },
        { name: '#sp_dated', text: '28d', hasHistoryTitle: false },
        { name: '#sp_later', text: '∞', hasHistoryTitle: false },
      ])
    await expect
      .poll(
        async () => {
          const s = await persistedTodoer('#sp_repeat')
          return s && { count: s.snooze_count ?? null, firstUnchanged: s.snooze_first === repeatFirst }
        },
        { message: '#sp_repeat saved state holds snooze_count 2 and original snooze_first', timeout: 30_000 },
      )
      .toEqual({ count: 2, firstUnchanged: true })

    // 4. Bring #sp_later back via s: leaves snoozed list, returns to main, clears someday, keeps count & first time
    const snoozedWidget = page.locator('.column:not(.hidden) .todoer-widget').filter({ has: page.locator('.list-item-container', { hasText: 'revisit this old idea someday' }) })
    await snoozedWidget.locator('.list-item-container', { hasText: 'revisit this old idea someday' }).locator('.list-item mark.age').click()
    await expect.poll(boxNow, { message: 'clicking someday row selects #sp_later', timeout: 5_000 }).toBe('#sp_later')
    await page.evaluate(() => (window as any)._update_dom())
    await page.keyboard.press('s')
    await expect.poll(() => mainRowNames().then(r => r.includes('#sp_later')), { message: '#sp_later restored to main list via s', timeout: 15_000 }).toBe(true)
    await expect
      .poll(
        async () => {
          const s = await persistedTodoer('#sp_later')
          return s && { snoozed: s.snoozed, someday: s.someday ?? null, count: s.snooze_count ?? null, firstUnchanged: s.snooze_first === laterFirst }
        },
        { message: '#sp_later unsnooze clears someday and preserves count and first time', timeout: 30_000 },
      )
      .toEqual({ snoozed: 0, someday: null, count: 1, firstUnchanged: true })

    // 5. A group todo's "snooze all" link (a javascript link to the todoer's window function; here past
    //    the 200 characters that a row takes for its own text, so the row has no link): one press sends
    //    the todos that it names to someday, a dated one too (its count goes up), says so in the app's
    //    message box, and leaves the group todo selected; the group todo itself and the todo that it
    //    does not name stay as they are; a second press says that nothing was left
    await page.evaluate(
      () =>
        void window._create(
          '#sp_group #todo two old ideas, kept as a group so that this line alone comes back to the main list while they wait in the snoozed list until one is brought back\n' +
            '- #sp_later an old idea to revisit\n- #sp_dated a deployment to follow up on\n[snooze all](javascript:_snooze_group("sp_group"))',
        ),
    )
    await saved()
    await selectRow('#sp_group')
    const snoozeAll = page.locator('.column:not(.hidden) .item a', { hasText: /^snooze all$/ })
    await expect(snoozeAll, 'group todo shows its snooze all link, in the item alone').toBeVisible({ timeout: 10_000 })
    const said = page.locator('.modal')
    const closeSaid = async () => {
      await page.locator('.background.visible').click({ position: { x: 4, y: 4 } }) // an alert has no buttons: its background closes it
      await expect(said).toBeHidden()
    }
    await snoozeAll.click()
    await expect(said, 'the press says what it did').toBeVisible({ timeout: 10_000 })
    await expect(said).toHaveText('snoozed 2 todos of #sp_group to someday')
    await closeSaid()
    await expect
      .poll(
        async () => {
          const of = async (name: string) => {
            const s = await persistedTodoer(name)
            return [s?.snoozed === Number.MAX_SAFE_INTEGER, s?.snooze_count ?? null]
          }
          return [await of('#sp_later'), await of('#sp_dated'), await of('#sp_repeat'), await of('#sp_group'), await mainRowNames()]
        },
        { message: 'snooze all sends the two named todos to someday and leaves the rest', timeout: 30_000 },
      )
      .toEqual([[true, 2], [true, 2], [false, 2], [false, null], ['#sp_group']])
    expect(await boxNow(), 'the press leaves the group todo selected').toBe('#sp_group')
    await snoozeAll.click()
    await expect(said, 'a second press says that nothing was left').toBeVisible({ timeout: 10_000 })
    await expect(said).toHaveText('nothing to snooze in #sp_group')
    await closeSaid()
    expect(await boxNow(), 'the second press leaves the group todo selected too').toBe('#sp_group')

    expect(errors, 'no console errors or pageerrors in snooze count + someday row').toEqual([])
  } finally {
    await context.close()
  }
})

async function setupSnoozePairTodoer(browser: Browser) {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', SNOOZE_PAIR_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(SNOOZE_PAIR_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  const attachErrorWatch = (p: Page, tag: string) => {
    p.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
    p.on('console', msg => {
      if (msg.type() != 'error') return
      const txt = msg.text()
      const loc = msg.location()?.url ?? ''
      if (/ERR_NAME_NOT_RESOLVED|#template\/example|Failed to preconnect to https:\/\/fonts\.gstatic\.com\//.test(txt)) return
      if (/Failed to load resource: Could not connect to the server/.test(txt) && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/|$)/.test(loc)) return
      errors.push(`${tag}: ${txt}${loc ? ` (${loc})` : ''}`)
    })
    p.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  attachErrorWatch(page, 'p1')
  const saved = (p: Page) =>
    expect
      .poll(() => p.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
      .toBe(true)
  const idOf = (p: Page, lbl: string) => p.evaluate(l => window._item(l, true)?.id ?? null, lbl)
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, SNOOZE_PAIR_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await saved(page)
    await page.reload()
    await loaded(page)
    errors.length = 0
  } catch (err) {
    await context.close()
    throw err
  }
  return { context, page, errors, attachErrorWatch, saved, idOf }
}

function measureTargetGeometry(p: Page, tid: string, bid: string) {
  return p.evaluate(
    ([t, b]) => {
      const sc = document.getElementById('super-container-' + t)!.getBoundingClientRect()
      const cont = document.querySelector(`#super-container-${t} > .container`)!.getBoundingClientRect()
      const below = document.getElementById('super-container-' + b)!.getBoundingClientRect()
      const r = (v: number) => Math.round(v * 10) / 10
      return {
        scHeight: r(sc.height),
        contHeight: r(cont.height),
        belowFromTargetTop: r(below.top - sc.top),
        belowFromContBottom: r(below.top - cont.bottom),
      }
    },
    [tid, bid] as const,
  )
}

// SNOOZED TARGET ITEM MARK & SNOOZED LIST ORANGE (snooze_mark):
// in the old Body layout (default), a targeted snoozed todo shows its time-left mark at upper right
// in dimmed snooze orange via window._set_item_meta (with or without a mounted snoozed list),
// matches the snoozed row's orange time label and tooltip, leaves item height and items below
// unchanged between snoozed and not, ignores clicks without stealing clicks from the item, appears
// and clears live across two windows without reload, and shows nothing for non-snoozed states.
test('targeted snoozed todo shows upper-right orange mark without changing height, syncs across windows, and snoozed list labels use snooze orange', async ({ browser }) => {
  const { context, page, errors, attachErrorWatch, saved, idOf } = await setupSnoozePairTodoer(browser)
  try {

    // Prove old Body layout (default) is active
    expect(
      await page.evaluate(() => [(window as any)._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'old Body layout is active',
    ).toEqual(['body', null])

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await page.evaluate(() => void window._create('#sm_snz_list #_pin #_menu\n<<todoer_widget({snoozed: true})>>\n#_todoer'))
    for (const txt of [
      '#sm_target\n#todo snooze mark height and sync target\nextra line below for stable box height',
      '#sm_below\nitem directly below target',
      '#sm_plain\n#todo [question] main list todo stays unmarked',
      '#sm_someday\n#todo someday snoozed todo',
      '#sm_del\n#todo delegated todo stays blue',
    ]) {
      await page.evaluate(t => void window._create(t), txt)
      await page.waitForTimeout(30)
    }
    await saved(page)
    await expect.poll(() => page.locator('.column:not(.hidden) .todoer-widget').count(), { timeout: 30_000 }).toBe(3)

    const somedaySid = (await savedId(page, '#sm_someday'))!
    const delSid = (await savedId(page, '#sm_del'))!
    const tNow = Date.now()
    await writeStore(
      'e2e-sm-someday',
      `global_store_${somedaySid}`,
      { _todoer: { snoozed: Number.MAX_SAFE_INTEGER, snooze_count: 1, snooze_first: tNow - 60_000 } },
      SNOOZE_PAIR_USER,
      SNOOZE_PAIR_SECRET,
    )
    await writeStore(
      'e2e-sm-del',
      `global_store_${delSid}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 1, updated: tNow - 10 * 60_000 } } },
      SNOOZE_PAIR_USER,
      SNOOZE_PAIR_SECRET,
    )

    const targetId = (await idOf(page, '#sm_target'))!
    const belowId = (await idOf(page, '#sm_below'))!
    const somedayId = (await idOf(page, '#sm_someday'))!
    const delId = (await idOf(page, '#sm_del'))!

    // Target #sm_target with #sm_below beneath it while NOT snoozed
    await userSet(page, `#sm_target id:${belowId}`)
    await expect(page.locator(`#super-container-${targetId}`)).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`#super-container-${belowId}`)).toBeVisible({ timeout: 15_000 })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())

    const meta1 = page.locator(`#super-container-${targetId} > .item-meta`)
    await expect(meta1, 'unsnoozed target has no upper-right mark').toHaveCount(0)

    const measureTarget = measureTargetGeometry
    const geoBefore = await measureTarget(page, targetId, belowId)

    // Open a second window on the same account targeting #sm_target directly by address
    const page2 = await context.newPage()
    attachErrorWatch(page2, 'p2')
    expect(await interceptMindItems(page2), 'mind.items checkout on page2').toBe(true)
    await page2.goto(`/#sm_target`)
    await loaded(page2)
    const targetId2 = (await idOf(page2, '#sm_target'))!
    const meta2 = page2.locator(`#super-container-${targetId2} > .item-meta`)
    await expect(meta2, 'second window shows no mark before snooze').toHaveCount(0)

    // Snooze #sm_target for 3h from page2 -> appears live in page1 (which stays targeted on #sm_target) without reload
    await page2.bringToFront()
    await page2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page2.keyboard.press('s')
    const snoozeDlg2 = page2.locator('.snooze-modal')
    await expect(snoozeDlg2, 's opens snooze dialog on targeted todo in page2').toBeVisible({ timeout: 10_000 })
    await snoozeDlg2.locator('.button', { hasText: /^3h$/ }).click()
    await expect(snoozeDlg2).toBeHidden({ timeout: 10_000 })

    // Re-target #sm_target in page2 (select-next advanced page2 to the next main row after snoozing)
    await userSet(page2, '#sm_target')
    await expect(meta2, 'second window shows upper-right mark live without reload').toBeVisible({ timeout: 15_000 })
    await expect(meta2, 'second window upper-right mark shows coarse time left').toHaveText('3h')

    await page.bringToFront()
    await expect(meta1, 'targeted snoozed todo upper-right mark is visible').toBeVisible({ timeout: 15_000 })
    await expect(meta1, 'targeted snoozed todo upper-right mark shows coarse time left').toHaveText('3h')

    // Computed snooze-orange colour on targeted mark AND on snoozed list row labels (while delegated stays blue)
    const look = await page.evaluate(
      ([tid, did]) => {
        const sc = document.getElementById('super-container-' + tid)!
        const time = sc.querySelector(':scope > .time') as HTMLElement | null
        const meta = sc.querySelector(':scope > .item-meta') as HTMLElement
        const cont = sc.querySelector(':scope > .container') as HTMLElement
        const snzWidget = [...document.querySelectorAll('.column:not(.hidden) .todoer-widget')].find((el: any) => el._snoozed)
        const delWidget = [...document.querySelectorAll('.column:not(.hidden) .todoer-widget')].find((el: any) => el._delegated)
        const snzRowMark = snzWidget?.querySelector(`.list-item-container[data-id="${tid}"] mark.age`) as HTMLElement | null
        const delRowMark = delWidget?.querySelector(`.list-item-container[data-id="${did}"] mark.age`) as HTMLElement | null
        if (!time || !meta || !cont || !snzRowMark || !delRowMark) return null
        const tr = time.getBoundingClientRect()
        const mr = meta.getBoundingClientRect()
        const cr = cont.getBoundingClientRect()
        const ms = getComputedStyle(meta)
        const ss = getComputedStyle(snzRowMark)
        const ds = getComputedStyle(delRowMark)
        return {
          sameRow: Math.abs(mr.top - tr.top) <= 1 && Math.abs(mr.height - tr.height) <= 1,
          flushRight: Math.abs(mr.right - cr.right) <= 1,
          metaWakeClass: meta.classList.contains('wake'),
          metaColor: ms.color,
          rowText: snzRowMark.textContent?.trim() ?? '',
          textMatchesRow: meta.textContent?.trim() === snzRowMark.textContent?.trim(),
          tooltipMatchesRow: meta.getAttribute('title') === snzRowMark.getAttribute('title') && !!meta.getAttribute('title'),
          rowOrange: [ss.color, ss.backgroundColor],
          delBlue: [ds.color, ds.backgroundColor],
        }
      },
      [targetId, delId] as const,
    )
    expect(look, 'targeted snoozed mark sits flush upper-right in dimmed snooze orange matching row text at first render, and snoozed list time label uses snooze orange while delegated stays blue').toEqual({
      sameRow: true,
      flushRight: true,
      metaWakeClass: true,
      metaColor: 'rgba(255, 170, 68, 0.6)',
      rowText: '3h',
      textMatchesRow: true,
      tooltipMatchesRow: true,
      rowOrange: ['rgb(255, 170, 68)', 'rgba(255, 170, 68, 0.15)'],
      delBlue: ['rgb(102, 170, 255)', 'rgba(102, 170, 255, 0.15)'],
    })

    // Height unchanged between not snoozed and snoozed (0 px shift for item and item below)
    const geoSnoozed = await measureTarget(page, targetId, belowId)
    expect(geoSnoozed, 'item height and item below are unchanged when snoozed').toEqual(geoBefore)

    // Clicking the mark does nothing and steals no click from the item below it
    await meta1.click()
    await expect(page.locator(`#super-container-${targetId}`), 'clicking mark does not open editor').not.toHaveClass(/editing/)
    await page.locator(`#super-container-${targetId} > .container > .item`).click()
    await expect(page.locator(`#super-container-${targetId}`), 'clicking item still opens editor').toHaveClass(/editing/, { timeout: 10_000 })
    await expect(meta1, 'mark hides while editing').toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(meta1, 'mark returns when editor closes').toBeVisible({ timeout: 10_000 })

    // Return (unsnooze via s from page2) removes the mark live in BOTH windows without reload;
    // page1 stays targeted on #sm_target id:#sm_below throughout so height is compared in place
    await page2.bringToFront()
    await page2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page2.keyboard.press('s')
    await expect(meta2, 'second window upper-right mark clears at return without reload').toHaveCount(0, { timeout: 15_000 })
    await page.bringToFront()
    await expect(meta1, 'upper-right mark clears at return without reload').toHaveCount(0, { timeout: 15_000 })
    const geoReturned = await measureTarget(page, targetId, belowId)
    expect(geoReturned, 'item height and item below stay unchanged after return').toEqual(geoBefore)

    // Selecting a row in the snoozed list by clicking its mark.age targets it and shows someday mark; main-list question todo shows none
    const somedayMark = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${somedayId}"] > .list-item mark.age`)
    await expect(somedayMark, 'someday snoozed row mark visible at first render').toBeVisible()
    await expect(somedayMark, 'someday snoozed row renders ∞ glyph at first render').toHaveText('∞')
    await expect(somedayMark).toHaveAttribute('title', 'someday')
    await expect(somedayMark).toHaveAttribute('role', 'img')
    await expect(somedayMark).toHaveAccessibleName('someday')
    await somedayMark.click()
    const somedayMeta = page.locator(`#super-container-${somedayId} > .item-meta`)
    await expect(somedayMeta, 'selecting snoozed row shows someday word in status line').toBeVisible({ timeout: 15_000 })
    await expect(somedayMeta, 'someday status line restores word form').toHaveText('someday')
    await expect(somedayMeta).toHaveAttribute('title', 'someday')
    await expect(somedayMark, 'someday snoozed row mark keeps ∞ glyph').toHaveText('∞')
    // let _select_item's MindBox.select_in_target(_update_dom()) finish before switching target to #sm_plain
    await page.evaluate(() => (window as any)._update_dom())
    await userSet(page, '#sm_plain')
    await expect(page.locator('.item-meta'), 'main-list [question] todo shows no upper-right mark').toHaveCount(0, { timeout: 10_000 })

    await page2.close()
    expect(errors, 'no console errors or pageerrors in snooze mark row').toEqual([])
  } finally {
    await context.close()
  }
})

// TIME LABEL WITH UPPER-RIGHT LABEL (label_time, old Body layout):
// Phase 1 (app-only, before installing todoer -> one writer for _set_item_meta): ordinary non-target
// child under #lt_grp (id not in query), pinned item, keeping-pass timeOutOfOrder + layoutSignature
// bit (steady 2h leader, follower 3h -> 1h -> 3h), and fixed/shared view.
// Phase 2 (with todoer): real snooze add, eventual clock-jump refresh, and clear (delegated status,
// band spacing and editing are covered at META_USER above).
test('untimed item shows its time whenever it carries the upper-right label in the reserved band', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', SNOOZE_PAIR_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(SNOOZE_PAIR_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  // the clock jump below can meet the sync client's four-second refresh: a lease stamped inside
  // the jump is ahead of the clock at the next refresh, and the client logs that as an error
  page.on('console', m => void (m.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example|Detected an update time that is in the future/.test(m.text()) && errors.push(m.text())))
  page.on('pageerror', e => void errors.push(`pageerror: ${e.message}`))

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, SNOOZE_PAIR_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    const saved = () =>
      expect.poll(() => page.evaluate(() => window.__items.every(i => i.savedId && !i.saving)), { timeout: 60_000 }).toBe(true)
    const idOf = (lbl: string) => page.evaluate(l => window._item(l, true)?.id ?? null, lbl)
    const scrollerMode = () => page.evaluate(() => [(window as any)._scroller_mode, document.documentElement.getAttribute('data-scroller')])
    expect(await scrollerMode(), 'old Body layout is active').toEqual(['body', null])

    // Phase 1: app-only (before todoer is installed -> single writer for window._set_item_meta)
    for (const t of [
      '#lt_pin #_pin\npinned item never gets a layout timeString',
      '#lt_grp\nparent item heading the time group',
      '#lt_grp/child\nordinary child under the group without its id in the query',
    ]) {
      await page.evaluate(s => void window._create(s), t)
      await page.waitForTimeout(30)
    }
    await saved()
    const [pinId, grpId, childId] = [(await idOf('#lt_pin'))!, (await idOf('#lt_grp'))!, (await idOf('#lt_grp/child'))!]

    // 1) Ordinary non-target (#lt_grp/child, id NOT in query) and pinned item start without label or time
    await focusMindbox(page)
    await mindbox(page).fill('#lt_grp')
    await expect
      .poll(() => page.evaluate(id => !!((window as any).__items as any[]).find(i => i.id === id)?.target, grpId), { timeout: 15_000 })
      .toBe(true)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await expect(page.locator(`#super-container-${grpId} > .time`), 'group leader has layout time label').toBeVisible({ timeout: 15_000 })
    // expand the matching child below #lt_grp without putting its id in the query
    await page.locator('.toggle.show').first().click()
    await expect(page.locator(`#super-container-${childId}`), 'ordinary child under group is visible').toBeVisible({ timeout: 15_000 })
    const itemFacts = () =>
      page.evaluate(([cId, pId]) => {
        const byId = (id: string) => ((window as any).__items as any[]).find(i => i.id === id)
        const c = byId(cId), p = byId(pId)
        return {
          child: c ? { target: !!c.target, pinned: !!c.pinned, timeString: c.timeString } : null,
          pin: p ? { target: !!p.target, pinned: !!p.pinned, timeString: p.timeString, outOfOrder: !!p.timeOutOfOrder } : null,
        }
      }, [childId, pinId] as const)
    expect(await itemFacts(), 'child is an ordinary non-target (!target && !pinned && !timeString) and pin is untimed').toEqual({
      child: { target: false, pinned: false, timeString: '' },
      pin: { target: false, pinned: true, timeString: '', outOfOrder: false },
    })
    await expect(page.locator('.item-meta'), 'no upper-right label before setting metadata').toHaveCount(0)
    await expect(page.locator(`#super-container-${childId} > .time`), 'untimed item without label has no time').toHaveCount(0)
    await expect(page.locator(`#super-container-${pinId} > .time`), 'pinned item without label has no time').toHaveCount(0)

    // 2) Direct _set_item_meta (keyed on label, not target): ordinary non-target child and pin both show .time
    await page.evaluate(
      ([cId, pId]) => (window as any)._set_item_meta({ [cId]: { text: '3h', title: 'non-target', wake: true }, [pId]: { text: '2h', title: 'pinned', wake: true } }),
      [childId, pinId] as const,
    )
    const childTime = page.locator(`#super-container-${childId} > .time`)
    await expect(childTime, 'ordinary non-target child carrying label shows its time').toBeVisible({ timeout: 5_000 })
    await expect(page.locator(`#super-container-${pinId} > .time`), 'pinned item carrying label shows its time').toBeVisible({ timeout: 5_000 })
    expect(await itemFacts(), 'layout timeString stays empty on non-target child and pin, and pin stays in-order').toEqual({
      child: { target: false, pinned: false, timeString: '' },
      pin: { target: false, pinned: true, timeString: '', outOfOrder: false },
    })

    // 3) Order flag + layoutSignature bit: steady 2h leader, labeled follower with empty model timeString;
    //    change ONLY follower age (3h -> 1h -> 3h) across keeping passes and check right after flush
    const keepPassAndRead = (leaderHrs: number | null, followerHrs: number) =>
      page.evaluate(async ([gId, cId, lH, fH]) => {
        const now = Date.now()
        const items = (window as any).__items as any[]
        if (lH !== null) items.find(i => i.id === gId).time = now - (lH * 3_600_000 + 60_000)
        items.find(i => i.id === cId).time = now - (fH * 3_600_000 + 60_000)
        ;(window as any).__layout()
        await (window as any)._update_dom()
        const leaderEl = document.querySelector(`#super-container-${gId} > .time`) as HTMLElement | null
        const followerEl = document.querySelector(`#super-container-${cId} > .time`) as HTMLElement | null
        return {
          leaderText: leaderEl?.textContent?.trim() ?? null,
          followerText: followerEl?.textContent?.trim() ?? null,
          outOfOrder: !!followerEl?.classList.contains('timeOutOfOrder'),
          color: followerEl ? getComputedStyle(followerEl).color : null,
          modelTimeString: items.find(i => i.id === cId)?.timeString ?? null,
        }
      }, [grpId, childId, leaderHrs, followerHrs] as const)

    expect(await keepPassAndRead(2, 3), 'baseline keeping pass: 2h leader, 3h follower shows its own time in order').toEqual({
      leaderText: '2h', followerText: '3h', outOfOrder: false, color: 'rgb(68, 68, 68)', modelTimeString: '',
    })
    expect(await keepPassAndRead(null, 1), 'follower aged to 1h flips only timeOutOfOrder and flushes 1h + out-of-order class immediately').toEqual({
      leaderText: '2h', followerText: '1h', outOfOrder: true, color: 'rgb(170, 170, 170)', modelTimeString: '',
    })
    expect(await keepPassAndRead(null, 3), 'follower aged back to 3h flips only timeOutOfOrder back and flushes 3h + normal class immediately').toEqual({
      leaderText: '2h', followerText: '3h', outOfOrder: false, color: 'rgb(68, 68, 68)', modelTimeString: '',
    })

    await page.evaluate(() => (window as any)._set_item_meta(null))
    await expect(page.locator('.item-meta'), 'clearing metadata removes upper-right labels').toHaveCount(0, { timeout: 5_000 })
    await expect(childTime, 'clearing metadata removes non-target time').toHaveCount(0, { timeout: 5_000 })
    await expect(page.locator(`#super-container-${pinId} > .time`), 'clearing metadata removes pinned time').toHaveCount(0, { timeout: 5_000 })

    // 4) Fixed (shared) page renders neither upper-right label nor added time
    const sharedKey = 'lt_shared_fixed_key'
    await db.collection('items').doc('e2e-lt-shared-doc').set({
      user: SNOOZE_PAIR_USER.uid, time: Date.now(), text: '#lt_shared shared item on fixed page',
      attr: { shared: { keys: [sharedKey], indices: { [sharedKey]: 0 } } },
    })
    const fixedPage = await context.newPage()
    try {
      await fixedPage.goto(`/?shared=${SNOOZE_PAIR_USER.uid}/${sharedKey}`)
      await expect(fixedPage.locator('.column:not(.hidden) .super-container:not(.hidden)')).toHaveCount(1, { timeout: 30_000 })
      const fixedId = await fixedPage.evaluate(() => (window as any).__items[0]?.id ?? null)
      await fixedPage.evaluate(id => (window as any)._set_item_meta({ [id]: { text: '3h', title: 'snoozed', wake: true } }), fixedId!)
      await expect(fixedPage.locator('.super-container > .item-meta'), 'fixed page renders no item-meta').toHaveCount(0)
      await expect(fixedPage.locator('.super-container > .time'), 'fixed page renders no added time').toHaveCount(0)
    } finally {
      await fixedPage.close()
    }

    // Phase 2: install todoer -> real snooze add, eventual clock-jump refresh, and clear
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await page.evaluate(() => void window._create('#lt_grp/snz\n#todo untimed snoozed target\nsecond line for steady box height'))
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0
    expect(await scrollerMode(), 'old Body layout stays active after reload with todoer').toEqual(['body', null])

    const [grpId2, snzId, snzSid] = [(await idOf('#lt_grp'))!, (await idOf('#lt_grp/snz'))!, (await savedId(page, '#lt_grp/snz'))!]
    const snzMeta = page.locator(`#super-container-${snzId} > .item-meta`)
    const snzTime = page.locator(`#super-container-${snzId} > .time`)
    await userSet(page, '#lt_grp/snz')
    await expect(page.locator(`#super-container-${grpId2} > .time`), 'parent context heads the time group').toBeVisible({ timeout: 15_000 })
    await expect(snzMeta, 'unsnoozed target has no upper-right label').toHaveCount(0)
    await expect(snzTime, 'unsnoozed untimed target has no time').toHaveCount(0)

    const tNow = Date.now()
    await writeStore('e2e-lt-snz', `global_store_${snzSid}`, { _todoer: { snoozed: tNow + 3 * 3_600_000, snooze_count: 1, snooze_first: tNow - 60_000 } }, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET)
    await expect(snzMeta, 'untimed snoozed target shows upper-right label').toHaveText('3h', { timeout: 15_000 })
    await expect(snzTime, 'untimed snoozed target shows its time label opposite the upper-right label').toBeVisible()

    const snzCheck = await page.evaluate(([gId, sId]) => {
      const grpTime = document.querySelector(`#super-container-${gId} > .time`) as HTMLElement
      const sc = document.getElementById('super-container-' + sId)!
      const timeEl = sc.querySelector(':scope > .time') as HTMLElement
      const metaEl = sc.querySelector(':scope > .item-meta') as HTMLElement
      const cont = sc.querySelector(':scope > .container') as HTMLElement
      const model = ((window as any).__items as any[]).find(it => it.id === sId)
      const expectedTitle = new Date(model.time).toLocaleString(navigator.language, { weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).replace(/,/g, ' ')
      const [tr, mr, cr] = [timeEl.getBoundingClientRect(), metaEl.getBoundingClientRect(), cont.getBoundingClientRect()]
      return {
        timeText: timeEl.textContent?.trim() ?? '',
        matchesGroupFormatter: (timeEl.textContent?.trim() ?? '') === (grpTime.textContent?.trim() ?? ''),
        tooltipMatches: timeEl.getAttribute('title') === expectedTitle,
        modelTimeString: model.timeString,
        bandHeight: Math.round(cr.top - mr.top),
        sameRow: Math.abs(mr.top - tr.top) <= 1 && Math.abs(mr.height - tr.height) <= 1 && Math.round(tr.height) === 20,
        leftBeforeRight: tr.right < mr.left,
      }
    }, [grpId2, snzId] as const)
    expect(snzCheck, 'untimed snoozed target displays formatted time, tooltip, exact 24 px band, and empty model timeString').toEqual({
      timeText: 'now', matchesGroupFormatter: true, tooltipMatches: true, modelTimeString: '', bandHeight: 24, sameRow: true, leftBeforeRight: true,
    })

    // Clock jump shows eventual refresh of the displayed time without writing layout item.timeString
    try {
      await page.evaluate(() => { const realNow = Date.now; (window as any).__ltRealNow = realNow; Date.now = () => realNow() + 75_000 })
      await expect(snzTime, 'displayed time eventually refreshes after clock jump').toHaveText('1m', { timeout: 5_000 })
      expect(await page.evaluate(id => ((window as any).__items as any[]).find(it => it.id === id).timeString, snzId), 'time refresh leaves layout item.timeString empty').toBe('')
    } finally {
      await page.evaluate(() => { if ((window as any).__ltRealNow) { Date.now = (window as any).__ltRealNow; delete (window as any).__ltRealNow } })
    }

    // Real snooze clear removes both .item-meta and added .time with no ghost timeString
    await writeStore('e2e-lt-snz', `global_store_${snzSid}`, { _todoer: { snoozed: 0, unsnoozed: Date.now() } }, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET)
    await expect(snzMeta, 'unsnoozing removes upper-right label').toHaveCount(0, { timeout: 15_000 })
    await expect(snzTime, 'unsnoozing removes the added time label with no ghost timeString').toHaveCount(0, { timeout: 5_000 })
    expect(await page.evaluate(id => ((window as any).__items as any[]).find(it => it.id === id).timeString, snzId)).toBe('')

    expect(errors, 'no console errors or pageerrors in label_time row').toEqual([])
  } finally {
    await context.close()
  }
})

// SCORED TODOS (scored_todos):
// in the old Body layout (default), points parsed from line 1 (`3p`, `+3p`, `-2p`, `0p`, `03.0p`)
// render as tinted row pills (pastel green/red, untinted zero) while being omitted from row words
// (including mending `#sc_mended #todo -2p forecast` and leaving `item.text` untouched), split
// cleanly across `scored: true` / `scored: false` snoozed widgets (with `0p` scored and live
// movement on edit), target their item when clicking `mark.score` (not searching for `+3`),
// publish on the targeted item's upper-right `.item-meta` (alone or beside years+days `3y9d`
// snooze time using a browser-local date 3y+9d ahead), leave timed-item height and items below
// unchanged, ignore later-line tokens, keep hostile markup strictly inert, and sync live across
// two windows without reload.
test('scored todos show tinted row pills, omit score from row words, split snoozed lists, format years+days, keep height stable, stay hostile-safe, and sync live', async ({ browser }) => {
  const { context, page, errors, attachErrorWatch, saved, idOf } = await setupSnoozePairTodoer(browser)
  try {
    // Prove old Body layout (default) is active
    expect(
      await page.evaluate(() => [(window as any)._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'old Body layout is active',
    ).toEqual(['body', null])

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await page.evaluate(() => void window._create('#sc_snz_list #_pin #_menu\n<<todoer_widget({snoozed: true})>>\n#_todoer'))
    await page.evaluate(
      () => void window._create('#sc_snz_split #_pin #_menu\n<<todoer_widget({snoozed: true, scored: true})>>\n<<todoer_widget({snoozed: true, scored: false})>>\n#_todoer'),
    )
    for (const txt of [
      '#sc_target #todo baseline height and live score target\nextra line below for stable box height',
      '#sc_below\nitem directly below scored target',
      '#sc_pos #todo positive future world state 3p',
      '#sc_neg #todo negative risk -2p',
      '#sc_zero #todo neutral case 0p',
      '#sc_unsc_snz #todo unscored snoozed item',
      '#sc_mended #todo -2p forecast',
      '#sc_quoted #todo revisit scoring rubric\nnotes from earlier discussion\n> "each state could be 3p, +2p, or -1p depending on outcome"',
      '#sc_hostile #todo <b>hi</b> <<opener 03.0p <span data-bad="1">tail</span>',
    ]) {
      await page.evaluate(t => void window._create(t), txt)
      await page.waitForTimeout(30)
    }
    await saved(page)
    await expect.poll(() => page.locator('.column:not(.hidden) .todoer-widget').count(), { timeout: 30_000 }).toBe(5)

    const posSid = (await savedId(page, '#sc_pos'))!
    const negSid = (await savedId(page, '#sc_neg'))!
    const zeroSid = (await savedId(page, '#sc_zero'))!
    const unscSnzSid = (await savedId(page, '#sc_unsc_snz'))!
    // One browser-local date 3 years + 9 days ahead (no calendar expiry)
    const farFuture = await page.evaluate(() => {
      const now = Date.now()
      const d = new Date(now + (3 * 365 + 9) * 86_400_000)
      d.setSeconds(0, 0)
      const pad = (n: number) => String(n).padStart(2, '0')
      const isoLocal = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
      return { now, ms: d.getTime(), isoLocal }
    })
    await writeStore('e2e-sc-pos', `global_store_${posSid}`, { _todoer: { snoozed: farFuture.ms, snooze_count: 1, snooze_first: farFuture.now - 60_000 } }, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET)
    await writeStore('e2e-sc-neg', `global_store_${negSid}`, { _todoer: { snoozed: farFuture.now + 3 * 3_600_000, snooze_count: 1, snooze_first: farFuture.now - 60_000 } }, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET)
    await writeStore('e2e-sc-zero', `global_store_${zeroSid}`, { _todoer: { snoozed: Number.MAX_SAFE_INTEGER, snooze_count: 1, snooze_first: farFuture.now - 60_000 } }, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET)
    await writeStore('e2e-sc-unsc', `global_store_${unscSnzSid}`, { _todoer: { snoozed: farFuture.now + 5 * 3_600_000, snooze_count: 1, snooze_first: farFuture.now - 60_000 } }, SNOOZE_PAIR_USER, SNOOZE_PAIR_SECRET)

    const targetId = (await idOf(page, '#sc_target'))!
    const belowId = (await idOf(page, '#sc_below'))!
    const posId = (await idOf(page, '#sc_pos'))!
    const negId = (await idOf(page, '#sc_neg'))!
    const zeroId = (await idOf(page, '#sc_zero'))!
    const unscSnzId = (await idOf(page, '#sc_unsc_snz'))!
    const mendedId = (await idOf(page, '#sc_mended'))!
    const quotedId = (await idOf(page, '#sc_quoted'))!
    const hostileId = (await idOf(page, '#sc_hostile'))!
    const snzAllHostId = (await idOf(page, '#sc_snz_list'))!
    const snzSplitHostId = (await idOf(page, '#sc_snz_split'))!

    const snzAllWidget = page.locator(`#super-container-${snzAllHostId} .todoer-widget`)
    const snzScoredWidget = page.locator(`#super-container-${snzSplitHostId} .todoer-widget`).nth(0)
    const snzUnscoredWidget = page.locator(`#super-container-${snzSplitHostId} .todoer-widget`).nth(1)
    const rowMark = (id: string, sel: string, root = page.locator('.column:not(.hidden) .todoer-widget')) =>
      root.locator(`.list-item-container[data-id="${id}"] ${sel}`).first()
    const rowIdsOf = (w: typeof snzAllWidget) =>
      w.locator('.list > .list-item-container').evaluateAll(els => els.map(el => el.getAttribute('data-id')))

    // Choice 1 + Choice 2: years+days (`3y9d`) + snoozed `scored: true`/`false` split (`0p` counts as scored)
    await expect(rowMark(posId, 'mark.age', snzAllWidget), 'snoozed 3y+9d row time-left is visible').toBeVisible({ timeout: 15_000 })
    await expect(rowMark(posId, 'mark.age', snzAllWidget), 'snoozed 3y+9d row time-left shows 3y9d').toHaveText('3y9d')
    await expect.poll(() => rowIdsOf(snzAllWidget), { message: 'unfiltered snoozed widget lists all 4 snoozed rows', timeout: 15_000 }).toEqual([negId, unscSnzId, posId, zeroId])
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'scored:true snoozed widget orders scored rows by local day then score (0p included)', timeout: 15_000 }).toEqual([negId, posId, zeroId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'scored:false snoozed widget lists only unscored rows', timeout: 15_000 }).toEqual([unscSnzId])

    await expect(rowMark(posId, 'mark.score', snzScoredWidget), 'positive snoozed row score pill is visible').toBeVisible({ timeout: 15_000 })
    await expect(rowMark(posId, 'mark.score', snzScoredWidget)).toHaveText('+3')
    await expect(rowMark(negId, 'mark.score', snzScoredWidget)).toHaveText('-2')
    await expect(rowMark(zeroId, 'mark.score', snzScoredWidget)).toHaveText('0')
    await expect(rowMark(mendedId, 'mark.score'), 'mended row score pill is -2').toHaveText('-2', { timeout: 15_000 })
    await expect(rowMark(quotedId, 'mark.score'), 'quoted later-line todo has no row score pill').toHaveCount(0)
    await expect(rowMark(hostileId, 'mark.score'), 'hostile first-line 03.0p emits strictly parsed +3').toHaveText('+3', { timeout: 15_000 })

    // Choice 3 + computed colours + inert hostile pill DOM: score omitted from row words, `#sc_mended #todo -2p forecast` keeps `forecast`, `item.text` untouched
    const rowCheck = await page.evaluate(
      ([pid, nid, zid, mid, hid, scoredHost]) => {
        const scoredRoot = document.getElementById('super-container-' + scoredHost)!.querySelectorAll('.todoer-widget')[0]
        const readMark = (root: ParentNode, id: string, sel: string) => {
          const el = root.querySelector(`.list-item-container[data-id="${id}"] ${sel}`) as HTMLElement | null
          if (!el) return null
          const cs = getComputedStyle(el)
          return { color: cs.color, bg: cs.backgroundColor, text: el.textContent, title: el.title, childElems: el.childElementCount }
        }
        const rowWords = (root: ParentNode, id: string) => {
          const item = root.querySelector(`.list-item-container[data-id="${id}"] .list-item`) as HTMLElement | null
          if (!item) return ''
          const clone = item.cloneNode(true) as HTMLElement
          clone.querySelectorAll('mark.age, mark.score, mark.waits').forEach(m => m.remove())
          return (clone.textContent ?? '').replace(/\s+/g, ' ').trim()
        }
        const col = document.querySelector('.column:not(.hidden)')!
        return {
          posAge: readMark(scoredRoot, pid, 'mark.age'),
          posScore: readMark(scoredRoot, pid, 'mark.score'),
          negScore: readMark(scoredRoot, nid, 'mark.score'),
          zeroScore: readMark(scoredRoot, zid, 'mark.score'),
          hostileScore: readMark(col, hid, 'mark.score'),
          words: {
            pos: rowWords(scoredRoot, pid),
            neg: rowWords(scoredRoot, nid),
            zero: rowWords(scoredRoot, zid),
            mended: rowWords(col, mid),
            hostile: rowWords(col, hid),
          },
          rawTexts: {
            pos: (window._item('#sc_pos', true) as any)?.text,
            mended: (window._item('#sc_mended', true) as any)?.text,
          },
        }
      },
      [posId, negId, zeroId, mendedId, hostileId, snzSplitHostId] as const,
    )
    expect(rowCheck.posAge, 'snoozed row age uses snooze orange').toEqual({
      color: 'rgb(255, 170, 68)',
      bg: 'rgba(255, 170, 68, 0.15)',
      text: rowCheck.posAge?.text,
      title: rowCheck.posAge?.title,
      childElems: 0,
    })
    expect(rowCheck.posScore, 'positive pill uses pastel green + score: +3 title').toEqual({
      color: 'rgb(136, 221, 153)',
      bg: 'rgba(136, 221, 153, 0.15)',
      text: '+3',
      title: 'score: +3',
      childElems: 0,
    })
    expect(rowCheck.negScore, 'negative pill uses pastel red + score: -2 title').toEqual({
      color: 'rgb(242, 139, 130)',
      bg: 'rgba(242, 139, 130, 0.15)',
      text: '-2',
      title: 'score: -2',
      childElems: 0,
    })
    expect(rowCheck.zeroScore, 'zero pill uses untinted neutral style + score: 0 title').toEqual({
      color: 'rgb(153, 153, 153)',
      bg: 'rgba(255, 255, 255, 0.07)',
      text: '0',
      title: 'score: 0',
      childElems: 0,
    })
    expect(rowCheck.hostileScore, 'hostile pill emits strictly +3 with 0 child elements').toEqual({
      color: 'rgb(136, 221, 153)',
      bg: 'rgba(136, 221, 153, 0.15)',
      text: '+3',
      title: 'score: +3',
      childElems: 0,
    })
    expect(rowCheck.words.pos, 'positive row words omit 3p').not.toContain('3p')
    expect(rowCheck.words.neg, 'negative row words omit -2p').not.toContain('-2p')
    expect(rowCheck.words.zero, 'zero row words omit 0p').not.toContain('0p')
    expect(rowCheck.words.hostile, 'hostile row words omit 03.0p').not.toContain('03.0p')
    expect(rowCheck.words.mended, '#sc_mended #todo -2p forecast keeps forecast').toContain('forecast')
    expect(rowCheck.words.mended, '#sc_mended #todo -2p forecast omits -2p from words').not.toContain('-2p')
    expect(rowCheck.rawTexts, 'item.text stays untouched').toEqual({
      pos: '#sc_pos #todo positive future world state 3p',
      mended: '#sc_mended #todo -2p forecast',
    })

    // Clicking mark.score targets #sc_pos (not searching for `+3`) and displays `3y9d · +3` in dimmed snooze orange
    await rowMark(posId, 'mark.score', snzScoredWidget).click()
    await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 10_000 }).toBe('#sc_pos')
    const posMeta = page.locator(`#super-container-${posId} > .item-meta`)
    await expect(posMeta, 'targeted snoozed scored item upper-right label is visible').toBeVisible({ timeout: 15_000 })
    await expect(posMeta, 'targeted snoozed 3y+9d scored item combines years+days and +3').toHaveText('3y9d · +3')
    expect(
      await posMeta.evaluate(el => ({ wake: el.classList.contains('wake'), color: getComputedStyle(el).color, childElems: el.childElementCount })),
      'targeted snoozed scored item upper-right label uses dimmed snooze orange',
    ).toEqual({ wake: true, color: 'rgba(255, 170, 68, 0.6)', childElems: 0 })

    await userSet(page, '#sc_hostile')
    const hostileMeta = page.locator(`#super-container-${hostileId} > .item-meta`)
    await expect(hostileMeta, 'hostile first-line targeted item upper-right label is visible').toBeVisible({ timeout: 15_000 })
    await expect(hostileMeta, 'hostile first-line targeted item emits strictly +3').toHaveText('+3')
    expect(
      await hostileMeta.evaluate(el => ({ wake: el.classList.contains('wake'), color: getComputedStyle(el).color, childElems: el.childElementCount })),
      'unsnoozed hostile target upper-right label is inert plain text in default item-meta colour',
    ).toEqual({ wake: false, color: 'rgba(102, 170, 255, 0.6)', childElems: 0 })

    await userSet(page, '#sc_quoted')
    await expect(page.locator(`#super-container-${quotedId} > .item-meta`), 'targeted quoted-body todo has no upper-right label').toHaveCount(0)

    // Timed-item height stability + live two-window sync across unscored -> +3 -> -2 -> snoozed 3y+9d (`3y9d · -2`, moves into scored:true) -> score removed (`3y9d`, moves into scored:false)
    await userSet(page, `#sc_target id:${belowId}`)
    await expect(page.locator(`#super-container-${targetId}`)).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`#super-container-${belowId}`)).toBeVisible({ timeout: 15_000 })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())

    const meta1 = page.locator(`#super-container-${targetId} > .item-meta`)
    await expect(meta1, 'unscored unsnoozed target starts without upper-right label').toHaveCount(0)
    const geoBefore = await measureTargetGeometry(page, targetId, belowId)

    const page2 = await context.newPage()
    attachErrorWatch(page2, 'p2')
    expect(await interceptMindItems(page2), 'mind.items checkout on page2').toBe(true)
    await page2.goto('/#sc_target')
    await loaded(page2)
    const targetId2 = (await idOf(page2, '#sc_target'))!
    const meta2 = page2.locator(`#super-container-${targetId2} > .item-meta`)
    await expect(meta2, 'second window unscored target starts without upper-right label').toHaveCount(0)

    // Edit in page2 to add +3p -> both windows and main row update live without reload, height unchanged
    await page2.evaluate(() => {
      ;(window._item('#sc_target') as any).write('#sc_target #todo baseline height and live score target +3p\nextra line below for stable box height', '')
    })
    await expect(meta2, 'second window upper-right label shows +3 live without reload').toBeVisible({ timeout: 15_000 })
    await expect(meta2).toHaveText('+3')
    await expect(meta1, 'first window upper-right label shows +3 live without reload').toBeVisible({ timeout: 15_000 })
    await expect(meta1).toHaveText('+3')
    await expect(rowMark(targetId, 'mark.score'), 'main row score pill appears live as +3').toHaveText('+3', { timeout: 15_000 })
    expect(await measureTargetGeometry(page, targetId, belowId), 'item height and item below unchanged when score appears').toEqual(geoBefore)

    // Edit in page2 to change +3p -> -2p -> both windows and row update live, height unchanged
    await page2.evaluate(() => {
      ;(window._item('#sc_target') as any).write('#sc_target #todo baseline height and live score target -2p\nextra line below for stable box height', '')
    })
    await expect(meta2, 'second window upper-right label updates to -2 live').toHaveText('-2', { timeout: 15_000 })
    await expect(meta1, 'first window upper-right label updates to -2 live').toHaveText('-2', { timeout: 15_000 })
    await expect(rowMark(targetId, 'mark.score'), 'main row score pill updates live to -2').toHaveText('-2', { timeout: 15_000 })
    expect(await measureTargetGeometry(page, targetId, belowId), 'item height and item below unchanged when score changes').toEqual(geoBefore)

    // Snooze #sc_target to browser-local 3y+9d using the real snooze dialog from page2 (WebKit-safe input dispatch)
    await page2.bringToFront()
    await page2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page2.keyboard.press('s')
    const snoozeDlg = page2.locator('.snooze-modal')
    await expect(snoozeDlg, 'snooze dialog opens for 3y+9d date').toBeVisible({ timeout: 10_000 })
    await page2.evaluate(iso => {
      const inp = document.querySelector('.snooze-modal .custom input') as HTMLInputElement
      inp.focus()
      inp.value = iso
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      inp.dispatchEvent(new Event('change', { bubbles: true }))
    }, farFuture.isoLocal)
    await snoozeDlg.locator('.button.snooze').click()
    await expect(snoozeDlg).toBeHidden({ timeout: 10_000 })

    await page.bringToFront()
    await expect(meta1, 'targeted snoozed 3y+9d scored item combines years+days and -2 live').toHaveText('3y9d · -2', { timeout: 15_000 })
    await expect(rowMark(targetId, 'mark.age', snzScoredWidget), 'snoozed 3y+9d row lands in scored:true widget').toHaveText('3y9d', { timeout: 15_000 })
    await expect(rowMark(targetId, 'mark.score', snzScoredWidget), 'snoozed 3y+9d row keeps -2 pill in scored:true widget').toHaveText('-2', { timeout: 15_000 })
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'same-day -2p snoozed target follows +3p row before someday', timeout: 15_000 }).toEqual([negId, posId, targetId, zeroId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'scored snoozed target stays out of scored:false widget', timeout: 15_000 }).toEqual([unscSnzId])
    expect(await measureTargetGeometry(page, targetId, belowId), 'item height and item below unchanged when snoozed 3y+9d with score').toEqual(geoBefore)

    // Edit in page2 to raise score to 10p while snoozed -> moves ahead of same-day +3p (after earlier-day -2p) and retains selection
    await page2.evaluate(() => {
      ;(window._item('#sc_target') as any).write('#sc_target #todo 10p baseline height and live score target\nextra line below for stable box height', '')
    })
    await expect(meta1, 'raising score to 10p updates upper-right label live').toHaveText('3y9d · +10', { timeout: 15_000 })
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: '10p snoozed target moves ahead of same-day +3p row live', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`), 'reordered target retains selected row mark').toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get()), 'reordered target retains window selection').toBe(`#sc_target id:${belowId}`)

    // Pull mark in old Body layout: edit snoozed #sc_target remotely at fixed 10p against 3p #sc_pos,
    // flipping only the pull (-0.63 -> +0.63 -> removed); wait for the new mark/name BEFORE asserting
    // unchanged order across both scored and mixed copies, retained selection, badge, height, and source
    expect(
      await page.evaluate(() => [(window as any)._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'old Body layout active for pull Body checks',
    ).toEqual(['body', null])

    const checkPullPills = async (
      id: string,
      pullText: string,
      pullLabel: string,
      scoreCls: RegExp,
      scoreText: string,
      scoreLabel: string,
    ) => {
      for (const w of [snzScoredWidget, snzAllWidget]) {
        const row = w.locator(`.list-item-container[data-id="${id}"]`)
        const pills = row.locator('mark.score')
        await expect(pills, 'pull outcome shows two .score marks in both copies').toHaveCount(2, { timeout: 15_000 })
        const pullPill = pills.nth(0)
        const ptsPill = pills.nth(1)
        await expect(pullPill).toHaveClass(/\bpull\b/)
        await expect(pullPill).not.toHaveClass(/\bdecision\b/)
        await expect(pullPill).toBeVisible()
        await expect(pullPill).toHaveText(pullText, { timeout: 15_000 })
        await expect(pullPill).toHaveAttribute('role', 'img')
        await expect(pullPill).toHaveAttribute('title', pullLabel)
        await expect(pullPill).toHaveAccessibleName(pullLabel, { timeout: 15_000 })
        await expect(ptsPill).toHaveClass(scoreCls)
        await expect(ptsPill).not.toHaveClass(/\bpull\b/)
        await expect(ptsPill).toBeVisible()
        await expect(ptsPill).toHaveText(scoreText)
        await expect(ptsPill).toHaveAttribute('role', 'img')
        await expect(ptsPill).toHaveAttribute('title', scoreLabel)
        await expect(ptsPill).toHaveAccessibleName(scoreLabel)
        const rowState = await row.locator('.list-item').evaluate(li => {
          const ag = li.querySelector(':scope > mark.age')?.getBoundingClientRect()
          const pl = li.querySelector(':scope > mark.score.pull')?.getBoundingClientRect()
          const sc = li.querySelector(':scope > mark.score.pull + mark.score')?.getBoundingClientRect()
          return {
            ordered: !!ag && !!pl && !!sc && ag.right < pl.left && pl.right < sc.left,
            words: (li.textContent ?? '').replace(/\s+/g, ' '),
          }
        })
        expect(rowState.ordered, 'marks sit in DOM/visual order age, pull, points').toBe(true)
        expect(rowState.words, 'row words omit score token and pull group').not.toMatch(/\b10p\b|pull:|for:/)
      }
    }

    const pullNegLine = '#sc_target #todo 10p baseline height and live score target (pull:-0.63,for:lease)'
    await page2.evaluate(l => {
      ;(window._item('#sc_target') as any).write(l + '\nextra line below for stable box height', '')
    }, pullNegLine)
    await checkPullPills(targetId, 'Δ -0.63', 'Pull minus 0.63 points away from lease', /\bpos\b/, '+10', 'Score plus 10 points')
    expect(await rowIdsOf(snzScoredWidget), 'negative pull on 10p keeps same-day 10p ahead of 3p').toEqual([negId, targetId, posId, zeroId])
    expect(await rowIdsOf(snzUnscoredWidget), 'scored pull target stays out of scored:false').toEqual([unscSnzId])
    expect(
      (await rowIdsOf(snzAllWidget)).filter(i => i === targetId).length,
      'pull target appears once in mixed snoozed list',
    ).toBe(1)
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`), 'pull add retains selected row').toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get()), 'pull add retains window selection').toBe(`#sc_target id:${belowId}`)
    await expect(meta1, 'pull add keeps snooze countdown and score badge unchanged (no pull mirror)').toHaveText('3y9d · +10')
    expect(await measureTargetGeometry(page, targetId, belowId), 'pull add keeps target height unchanged').toEqual(geoBefore)
    expect(
      await page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0]),
      'raw source keeps pull group intact',
    ).toBe(pullNegLine)
    // Standalone 3p control keeps solo score mark without role/aria-label
    const soloPosPill = snzScoredWidget.locator(`.list-item-container[data-id="${posId}"] mark.score`)
    await expect(soloPosPill).toHaveCount(1)
    await expect(soloPosPill).toHaveText('+3')
    await expect(soloPosPill).toHaveAttribute('title', 'score: +3')
    expect(await soloPosPill.getAttribute('role'), 'standalone points mark keeps no role').toBeNull()

    // Flip only the pull (-0.63 -> +0.63) at fixed 10p
    const pullPosLine = '#sc_target #todo 10p baseline height and live score target (pull:+0.63,for:lease)'
    await page2.evaluate(l => {
      ;(window._item('#sc_target') as any).write(l + '\nextra line below for stable box height', '')
    }, pullPosLine)
    await checkPullPills(targetId, '0.63 lease', 'Pull 0.63 points toward lease', /\bpos\b/, '+10', 'Score plus 10 points')
    expect(await rowIdsOf(snzScoredWidget), 'flipping pull keeps same-day 10p ahead of 3p').toEqual([negId, targetId, posId, zeroId])
    expect(await rowIdsOf(snzUnscoredWidget)).toEqual([unscSnzId])
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    await expect(meta1).toHaveText('3y9d · +10')
    expect(await measureTargetGeometry(page, targetId, belowId), 'flipping pull keeps height unchanged').toEqual(geoBefore)
    expect(await page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0])).toBe(pullPosLine)

    // Remove pull -> drops mark.score.pull, restores solo +10 mark without role/aria-label, order/selection/badge/height unchanged
    const pullRemovedLine = '#sc_target #todo 10p baseline height and live score target'
    await page2.evaluate(l => {
      ;(window._item('#sc_target') as any).write(l + '\nextra line below for stable box height', '')
    }, pullRemovedLine)
    for (const w of [snzScoredWidget, snzAllWidget]) {
      const row = w.locator(`.list-item-container[data-id="${targetId}"]`)
      await expect(row.locator('mark.score.pull'), 'removing pull drops pull mark').toHaveCount(0, { timeout: 15_000 })
      const solo = row.locator('mark.score')
      await expect(solo).toHaveCount(1)
      await expect(solo).toHaveText('+10')
      await expect(solo).toHaveAttribute('title', 'score: +10')
      expect(await solo.getAttribute('role'), 'restored solo points mark drops role').toBeNull()
      expect(await solo.getAttribute('aria-label'), 'restored solo points mark drops aria-label').toBeNull()
    }
    expect(await rowIdsOf(snzScoredWidget), 'removing pull keeps order unchanged').toEqual([negId, targetId, posId, zeroId])
    expect(await rowIdsOf(snzUnscoredWidget)).toEqual([unscSnzId])
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    await expect(meta1).toHaveText('3y9d · +10')
    expect(await measureTargetGeometry(page, targetId, belowId), 'removing pull keeps height unchanged').toEqual(geoBefore)
    expect(await page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0])).toBe(pullRemovedLine)

    // Edit in page2 to remove score while snoozed -> score drops live, row moves from scored:true to scored:false without reload, height unchanged
    await page2.evaluate(() => {
      ;(window._item('#sc_target') as any).write('#sc_target #todo baseline height and live score target\nextra line below for stable box height', '')
    })
    await expect(meta1, 'removing score leaves snooze years+days label alone live').toHaveText('3y9d', { timeout: 15_000 })
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'unscored target leaves scored:true widget live', timeout: 15_000 }).toEqual([negId, posId, zeroId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'unscored target moves into scored:false widget live', timeout: 15_000 }).toEqual([unscSnzId, targetId])
    await expect(rowMark(targetId, 'mark.score', snzUnscoredWidget), 'moved unscored row has no score pill').toHaveCount(0, { timeout: 15_000 })
    expect(await measureTargetGeometry(page, targetId, belowId), 'item height and item below unchanged when score is removed').toEqual(geoBefore)

    const checkStakePills = async (id: string, text: string, label: string, odds?: number) => {
      for (const w of [snzScoredWidget, snzAllWidget]) {
        const pills = w.locator(`.list-item-container[data-id="${id}"] mark.score`)
        await expect(pills).toHaveCount(odds == null ? 1 : 2)
        const decPill = pills.nth(0)
        await expect(decPill).toHaveClass(/\bdecision\b/)
        await expect(decPill).toHaveText(text)
        await expect(decPill).toHaveAttribute('title', label)
        await expect(decPill).toHaveAccessibleName(label)
        if (odds != null) {
          const oddsPill = pills.nth(1)
          const oddsLabel = `${odds} percent chance of coming up`
          await expect(oddsPill).not.toHaveClass(/\bdecision\b/)
          await expect(oddsPill).toHaveText(`${odds}%`)
          await expect(oddsPill).toHaveAttribute('title', oddsLabel)
          await expect(oddsPill).toHaveAccessibleName(oddsLabel)
        }
      }
    }
    // Append `0p #decision` in window two, then remove only `0p`: same-day decision beats +3p, one pill per copy, retained selection & height
    for (const firstLine of [
      '#sc_target #todo baseline height and live score target 0p #decision',
      '#sc_target #todo baseline height and live score target #decision',
    ]) {
      await page2.evaluate(l => {
        ;(window._item('#sc_target') as any).write(l + '\nextra line below for stable box height', '')
      }, firstLine)
      await expect.poll(() => page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0]), { timeout: 15_000 }).toBe(firstLine)
      await expect(page.locator(`#super-container-${targetId} .item > .content mark[title="#decision"]:not(.missing)`)).toBeVisible({ timeout: 15_000 })
      await expect(meta1).toHaveText('3y9d · decision', { timeout: 15_000 })
      await expect(meta1).not.toHaveAttribute('title', /score: 0/)
      await expect.poll(() => rowIdsOf(snzScoredWidget), { timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
      await expect.poll(() => rowIdsOf(snzUnscoredWidget), { timeout: 15_000 }).toEqual([unscSnzId])
      await checkStakePills(targetId, '', 'decision')
      expect(await snzScoredWidget.locator(`.list-item-container[data-id="${targetId}"] .list-item`).textContent()).not.toMatch(/0p|#decision/)
      await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
      expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
      expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)
    }
    // Same-day decision stake reversal via remote edit in page2 (text that fits on one line,
    // retaining the glyph-only control above): measured stake beats bare, higher stake reverses
    // lower stake across both widget copies, zero stake still beats bare, removal restores glyph-only
    const posStakeLine = '#sc_pos #todo positive state (stake:0.34) #decision'
    await page2.evaluate(l => {
      ;(window._item('#sc_pos') as any).write(l, '')
    }, posStakeLine)
    await expect.poll(() => page.evaluate(() => (window._item('#sc_pos', true) as any)?.text), { timeout: 15_000 }).toBe(posStakeLine)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'same-day 0.34 stake #sc_pos beats bare decision #sc_target', timeout: 15_000 }).toEqual([negId, posId, targetId, zeroId])
    await checkStakePills(posId, '0.34', 'Decision stake 0.34 points')
    await checkStakePills(targetId, '', 'decision')
    expect(await snzScoredWidget.locator(`.list-item-container[data-id="${posId}"] .list-item`).textContent()).not.toMatch(/stake|#decision/)
    await expect(meta1).toHaveText('3y9d · decision')
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    const targetHiLine = '#sc_target #todo baseline live target (stake:0.80) #decision'
    await page2.evaluate(l => {
      ;(window._item('#sc_target') as any).write(l + '\nextra line below for stable box height', '')
    }, targetHiLine)
    await expect.poll(() => page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0]), { timeout: 15_000 }).toBe(targetHiLine)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'same-day 0.80 stake #sc_target reverses 0.34 #sc_pos', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await checkStakePills(targetId, '0.80', 'Decision stake 0.80 points')
    await checkStakePills(posId, '0.34', 'Decision stake 0.34 points')
    expect(await snzScoredWidget.locator(`.list-item-container[data-id="${targetId}"] .list-item`).textContent()).not.toMatch(/stake|#decision/)
    await expect(meta1).toHaveText('3y9d · decision')
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    const targetZeroLine = '#sc_target #todo baseline live target (stake:0) #decision'
    const posBareLine = '#sc_pos #todo positive state #decision'
    await page2.evaluate(([tl, pl]) => {
      ;(window._item('#sc_target') as any).write(tl + '\nextra line below for stable box height', '')
      ;(window._item('#sc_pos') as any).write(pl, '')
    }, [targetZeroLine, posBareLine] as const)
    await expect.poll(() => page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0]), { timeout: 15_000 }).toBe(targetZeroLine)
    await expect.poll(() => page.evaluate(() => (window._item('#sc_pos', true) as any)?.text), { timeout: 15_000 }).toBe(posBareLine)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'zero stake 0.00 still beats bare decision', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await checkStakePills(targetId, '0.00', 'Decision stake 0.00 points')
    await checkStakePills(posId, '', 'decision')
    await expect(meta1).toHaveText('3y9d · decision')
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    // Remove stake from #sc_target and restore 0.34 on #sc_pos -> #sc_target returns to glyph-only and falls behind #sc_pos
    const targetBareLine = '#sc_target #todo baseline live target #decision'
    await page2.evaluate(([tl, pl]) => {
      ;(window._item('#sc_target') as any).write(tl + '\nextra line below for stable box height', '')
      ;(window._item('#sc_pos') as any).write(pl, '')
    }, [targetBareLine, posStakeLine] as const)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'removing stake restores bare decision behind 0.34 #sc_pos', timeout: 15_000 }).toEqual([negId, posId, targetId, zeroId])
    await checkStakePills(targetId, '', 'decision')
    await checkStakePills(posId, '0.34', 'Decision stake 0.34 points')
    await expect(meta1).toHaveText('3y9d · decision')
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    // Same-day decision chance (odds) via remote edit in page2 in Body layout:
    // both marks in both widget copies, reversal by odds edit alone, exact product tie
    // (0.30 @ 30% beats 0.10 @ 90% in either direction), explicit 0% (behind positive product,
    // ahead of bare), removal of odds dropping the second mark, retained selection/badge/geometry,
    // and clicking each of the two marks selects the row
    const writeRemoteBoth = async (targetFirst: string, posLine: string) => {
      await page2.evaluate(([tl, pl]) => {
        ;(window._item('#sc_target') as any).write(tl + '\nextra line below for stable box height', '')
        ;(window._item('#sc_pos') as any).write(pl, '')
      }, [targetFirst, posLine] as const)
      await expect.poll(() => page.evaluate(() => (window._item('#sc_target', true) as any)?.text?.split('\n')[0]), { timeout: 15_000 }).toBe(targetFirst)
      await expect.poll(() => page.evaluate(() => (window._item('#sc_pos', true) as any)?.text), { timeout: 15_000 }).toBe(posLine)
    }

    await writeRemoteBoth(
      '#sc_target #todo live target (stake:0.49,odds:14%) #decision',
      '#sc_pos #todo positive state (stake:0.49,odds:80%) #decision',
    )
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'same-day 0.49@80% #sc_pos beats 0.49@14% #sc_target', timeout: 15_000 }).toEqual([negId, posId, targetId, zeroId])
    await checkStakePills(posId, '0.49', 'Decision stake 0.49 points', 80)
    await checkStakePills(targetId, '0.49', 'Decision stake 0.49 points', 14)
    expect(await snzScoredWidget.locator(`.list-item-container[data-id="${targetId}"] .list-item`).textContent()).not.toMatch(/stake|odds|#decision/)
    expect(await snzScoredWidget.locator(`.list-item-container[data-id="${posId}"] .list-item`).textContent()).not.toMatch(/stake|odds|#decision/)
    await expect(meta1).toHaveText('3y9d · decision')
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    // Remote edit of odds alone on #sc_pos (80% -> 10%) reverses order
    const posOddsLow = '#sc_pos #todo positive state (stake:0.49,odds:10%) #decision'
    await page2.evaluate(l => {
      ;(window._item('#sc_pos') as any).write(l, '')
    }, posOddsLow)
    await expect.poll(() => page.evaluate(() => (window._item('#sc_pos', true) as any)?.text), { timeout: 15_000 }).toBe(posOddsLow)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'remote edit of odds alone turns 0.49@14% #sc_target ahead of 0.49@10% #sc_pos', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await checkStakePills(targetId, '0.49', 'Decision stake 0.49 points', 14)
    await checkStakePills(posId, '0.49', 'Decision stake 0.49 points', 10)
    await expect(meta1).toHaveText('3y9d · decision')
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    // Exact product tie (0.30 @ 30% vs 0.10 @ 90%: integer product 900 ties, 0.30 wins by plain stake in both assignments)
    await writeRemoteBoth(
      '#sc_target #todo live target (stake:0.30,odds:30%) #decision',
      '#sc_pos #todo positive state (stake:0.10,odds:90%) #decision',
    )
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'exact product tie: 0.30@30% #sc_target beats 0.10@90% #sc_pos', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await checkStakePills(targetId, '0.30', 'Decision stake 0.30 points', 30)
    await checkStakePills(posId, '0.10', 'Decision stake 0.10 points', 90)
    await writeRemoteBoth(
      '#sc_target #todo live target (stake:0.10,odds:90%) #decision',
      '#sc_pos #todo positive state (stake:0.30,odds:30%) #decision',
    )
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'exact product tie reversed: 0.30@30% #sc_pos beats 0.10@90% #sc_target', timeout: 15_000 }).toEqual([negId, posId, targetId, zeroId])
    await checkStakePills(posId, '0.30', 'Decision stake 0.30 points', 30)
    await checkStakePills(targetId, '0.10', 'Decision stake 0.10 points', 90)
    await expect(meta1).toHaveText('3y9d · decision')
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    // Explicit 0%: loses to positive product, still beats bare decision, shows 0% pill
    await writeRemoteBoth(
      '#sc_target #todo live target (stake:5.00,odds:0%) #decision',
      '#sc_pos #todo positive state (stake:0.10,odds:10%) #decision',
    )
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'explicit 0% 5.00@0% #sc_target loses to 0.10@10% #sc_pos', timeout: 15_000 }).toEqual([negId, posId, targetId, zeroId])
    await checkStakePills(targetId, '5.00', 'Decision stake 5.00 points', 0)
    await checkStakePills(posId, '0.10', 'Decision stake 0.10 points', 10)
    await page2.evaluate(() => {
      ;(window._item('#sc_pos') as any).write('#sc_pos #todo positive state #decision', '')
    })
    await expect.poll(() => page.evaluate(() => (window._item('#sc_pos', true) as any)?.text), { timeout: 15_000 }).toBe('#sc_pos #todo positive state #decision')
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'explicit 0% 5.00@0% #sc_target beats bare decision #sc_pos', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await checkStakePills(targetId, '5.00', 'Decision stake 5.00 points', 0)
    await checkStakePills(posId, '', 'decision')
    await expect(meta1).toHaveText('3y9d · decision')
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    // Remove odds from #sc_target by remote edit while #sc_pos carries (stake:0.49,odds:14%):
    // #sc_target's second mark disappears, implicit 100% beats 14%, badge/selection/geometry hold
    await writeRemoteBoth(
      '#sc_target #todo live target (stake:0.49) #decision',
      '#sc_pos #todo positive state (stake:0.49,odds:14%) #decision',
    )
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'removing odds from #sc_target restores implicit 100% ahead of 0.49@14% #sc_pos', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await checkStakePills(targetId, '0.49', 'Decision stake 0.49 points')
    await checkStakePills(posId, '0.49', 'Decision stake 0.49 points', 14)
    await expect(meta1).toHaveText('3y9d · decision')
    await expect(snzScoredWidget.locator(`.list-item-container.selected[data-id="${targetId}"]`)).toHaveCount(1)
    expect(await page.evaluate(() => (window as any).MindBox.get())).toBe(`#sc_target id:${belowId}`)
    expect(await measureTargetGeometry(page, targetId, belowId)).toEqual(geoBefore)

    const pairColors = await snzScoredWidget.evaluate((w, [pid, nid]) => {
      const containerBg = getComputedStyle(w.closest('.container') ?? w).backgroundColor
      const posBox = w.querySelector(`.list-item-container[data-id="${pid}"]`) as HTMLElement
      const posRow = posBox.querySelector('.list-item') as HTMLElement
      const decEl = posBox.querySelector('mark.score.decision') as HTMLElement
      const oddsEl = posBox.querySelector('mark.score.decision + mark.score') as HTMLElement
      const negEl = w.querySelector(`.list-item-container[data-id="${nid}"] mark.score.neg`) as HTMLElement
      const ageEl = posBox.querySelector('mark.age') as HTMLElement
      const [posBoxCs, posRowCs, decCs, oddsCs, negCs, ageCs] = [posBox, posRow, decEl, oddsEl, negEl, ageEl].map(e => getComputedStyle(e))
      return {
        containerBg, posItemBg: posBoxCs.backgroundColor, posRowBg: posRowCs.backgroundColor,
        decColor: decCs.color, decBg: decCs.backgroundColor,
        oddsColor: oddsCs.color, oddsBg: oddsCs.backgroundColor,
        negColor: negCs.color, negBg: negCs.backgroundColor,
        ageColor: ageCs.color,
      }
    }, [posId, negId] as const)
    const oddsContrastVsRow = contrastOverStack(pairColors.oddsColor, [pairColors.containerBg, pairColors.posItemBg, pairColors.posRowBg, pairColors.oddsBg])
    expect(pairColors, `decision odds and unchanged sibling mark colors: ${JSON.stringify(pairColors)}`).toMatchObject({
      decColor: 'rgb(190, 160, 255)', decBg: 'rgba(190, 160, 255, 0.15)',
      oddsColor: 'rgba(190, 160, 255, 0.8)', oddsBg: 'rgba(0, 0, 0, 0)',
      negColor: 'rgb(242, 139, 130)', negBg: 'rgba(242, 139, 130, 0.15)',
      ageColor: 'rgb(255, 170, 68)',
    })
    expect(oddsContrastVsRow, `decision odds contrast (${oddsContrastVsRow}) >= 4.5: ${JSON.stringify(pairColors)}`).toBeGreaterThanOrEqual(4.5)
    console.log('S2_COLOR_E2E_METRICS', JSON.stringify({ ...pairColors, oddsContrastVsRow }))

    // Click each of the two marks on #sc_pos (stake mark and odds mark) and the mark on #sc_target
    const waitSelectedTarget = async (name: string, id: string) => {
      await expect.poll(() => page.evaluate(() => (window as any).MindBox.get()), { timeout: 10_000 }).toBe(name)
      await expect.poll(
        () => page.evaluate(tid => {
          const t = document.querySelector('.container.target')
          return !!t && t.getAttribute('data-item-id') === tid && !!t.getAttribute('data-selection')
        }, id),
        { timeout: 10_000 },
      ).toBe(true)
    }
    const resetToQuoted = async () => {
      await userSet(page, '#sc_quoted')
      await expect.poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null), { timeout: 10_000 }).toBe(quotedId)
    }
    await resetToQuoted()
    await rowMark(posId, 'mark.score.decision', snzScoredWidget).click()
    await waitSelectedTarget('#sc_pos', posId)
    await resetToQuoted()
    await rowMark(posId, 'mark.score:not(.decision)', snzScoredWidget).click()
    await waitSelectedTarget('#sc_pos', posId)
    await rowMark(targetId, 'mark.score.decision', snzScoredWidget).click()
    await waitSelectedTarget('#sc_target', targetId)

    // Someday question `(ask:V,swing:S)` in Body layout via remote edits on exact Someday `#sc_zero`:
    // ordinary prefix (moves to scored:false), complete zero-value pair (moves first among scored:true,
    // stays once at end of mixed, shows both marks in both copies, real mark clicks select raw source,
    // height stable, time-only target badge), then malformed pair (returns to scored:false)
    expect(
      await page.evaluate(() => [(window as any)._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'old Body layout still active before ask checks',
    ).toEqual(['body', null])

    const writeRemoteZero = async (line: string) => {
      await page2.evaluate(l => {
        ;(window._item('#sc_zero') as any).write(l, '')
      }, line)
      await expect.poll(() => page.evaluate(() => (window._item('#sc_zero', true) as any)?.text), { timeout: 15_000 }).toBe(line)
    }
    const zeroMeta = page.locator(`#super-container-${zeroId} > .item-meta`)
    const zeroPlainPrefix = '#sc_zero Will the permit arrive? #todo'
    const zeroAskPrefix = '#sc_zero Will the permit arrive? #todo (ask:0,swing:1.20)'
    const zeroBadPrefix = '#sc_zero Will the permit arrive? #todo (ask:0.20)'

    await writeRemoteZero(zeroPlainPrefix)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'ordinary prefix #sc_zero leaves scored:true live', timeout: 15_000 }).toEqual([negId, targetId, posId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'ordinary prefix #sc_zero moves into scored:false live', timeout: 15_000 }).toEqual([unscSnzId, zeroId])
    await expect.poll(() => rowIdsOf(snzAllWidget).then(ids => [ids.filter(i => i === zeroId).length, ids[ids.length - 1]]), { message: 'ordinary prefix #sc_zero stays once at end of mixed', timeout: 15_000 }).toEqual([1, zeroId])
    await userSet(page, `#sc_zero id:${belowId}`)
    await expect(page.locator(`#super-container-${zeroId}`)).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`#super-container-${belowId}`)).toBeVisible({ timeout: 15_000 })
    await expect(zeroMeta, 'ordinary Someday #sc_zero target status line shows word someday').toHaveText('someday', { timeout: 15_000 })
    await expect(zeroMeta).toHaveAttribute('title', 'someday')
    const zeroGeoBefore = await measureTargetGeometry(page, zeroId, belowId)

    await writeRemoteZero(zeroAskPrefix)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'Someday zero-value ask #sc_zero moves first among scored:true (above dated rows)', timeout: 15_000 }).toEqual([zeroId, negId, targetId, posId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'Someday zero-value ask #sc_zero leaves scored:false live', timeout: 15_000 }).toEqual([unscSnzId])
    await expect.poll(() => rowIdsOf(snzAllWidget).then(ids => [ids.filter(i => i === zeroId).length, ids[ids.length - 1]]), { message: 'Someday zero-value ask #sc_zero stays once at end of mixed', timeout: 15_000 }).toEqual([1, zeroId])
    for (const w of [snzScoredWidget, snzAllWidget]) {
      const ageMark = w.locator(`.list-item-container[data-id="${zeroId}"] mark.age`)
      await expect(ageMark).toBeVisible()
      await expect(ageMark).toHaveText('∞')
      await expect(ageMark).toHaveAttribute('title', 'someday')
      await expect(ageMark).toHaveAttribute('role', 'img')
      await expect(ageMark).toHaveAccessibleName('someday')
      const pills = w.locator(`.list-item-container[data-id="${zeroId}"] mark.score`)
      await expect(pills, 'ask row renders two .score marks in both copies').toHaveCount(2)
      const askPill = pills.nth(0)
      const swingPill = pills.nth(1)
      await expect(askPill).toHaveClass(/\bask\b/)
      await expect(askPill).toBeVisible()
      await expect(askPill).toHaveText('? 0.00')
      await expect(askPill).toHaveAttribute('title', 'Question, value of knowing 0.00 points')
      await expect(askPill).toHaveAccessibleName('Question, value of knowing 0.00 points')
      await expect(swingPill).toHaveClass(/\bswing\b/)
      await expect(swingPill).toBeVisible()
      await expect(swingPill).toHaveText('1.20')
      await expect(swingPill).toHaveAttribute('title', 'Swing 1.20 points')
      await expect(swingPill).toHaveAccessibleName('Swing 1.20 points')
      const styleAndWords = await w.locator(`.list-item-container[data-id="${zeroId}"] .list-item`).evaluate(row => {
        const containerBg = getComputedStyle((row.closest('.container') ?? row) as HTMLElement).backgroundColor
        const itemContainer = row.closest('.list-item-container') as HTMLElement
        const askEl = row.querySelector('mark.score.ask') as HTMLElement
        const swEl = row.querySelector('mark.score.swing') as HTMLElement
        const [itemCs, rowCs, askCs, swCs] = [itemContainer, row, askEl, swEl].map(e => getComputedStyle(e))
        return {
          rtl: row.classList.contains('rtl'),
          containerBg,
          itemBg: itemCs.backgroundColor,
          rowBg: rowCs.backgroundColor,
          askColor: askCs.color,
          askBg: askCs.backgroundColor,
          swingColor: swCs.color,
          swingBg: swCs.backgroundColor,
          text: (row.textContent ?? '').replace(/\s+/g, ' '),
        }
      })
      const askRowStack = [styleAndWords.containerBg, styleAndWords.itemBg, styleAndWords.rowBg]
      const askContrastVsRow = contrastOverStack(styleAndWords.askColor, askRowStack)
      const askContrastVsPill = contrastOverStack(styleAndWords.askColor, [...askRowStack, styleAndWords.askBg])
      const swingContrastVsRow = contrastOverStack(styleAndWords.swingColor, [...askRowStack, styleAndWords.swingBg])
      expect(styleAndWords.rtl, 'prefix ask row keeps rtl layout').toBe(true)
      expect(styleAndWords.askColor, 'ask mark uses rose foreground').toBe('rgb(240, 140, 190)')
      expect(styleAndWords.askBg, 'ask mark uses tinted rose pill background').toBe('rgba(240, 140, 190, 0.15)')
      expect(askContrastVsRow, `ask mark contrast (${askContrastVsRow}) >= 4.5: ${JSON.stringify(styleAndWords)}`).toBeGreaterThanOrEqual(4.5)
      expect(askContrastVsPill, `ask mark contrast vs own pill (${askContrastVsPill}) >= 4.5: ${JSON.stringify(styleAndWords)}`).toBeGreaterThanOrEqual(4.5)
      expect(styleAndWords.swingColor, 'swing mark pairs with question rose tint').toBe('rgba(240, 140, 190, 0.8)')
      expect(styleAndWords.swingBg, 'swing mark has no filled pill').toBe('rgba(0, 0, 0, 0)')
      expect(swingContrastVsRow, `swing mark contrast (${swingContrastVsRow}) >= 4.5: ${JSON.stringify(styleAndWords)}`).toBeGreaterThanOrEqual(4.5)
      expect(styleAndWords.text).toContain('Will the permit arrive?')
      expect(styleAndWords.text).not.toMatch(/ask:|swing:/)
    }
    await expect(zeroMeta, 'Someday ask target status line stays word someday (no mirror)').toHaveText('someday', { timeout: 15_000 })
    await expect(zeroMeta).toHaveAttribute('title', 'someday')
    expect(await measureTargetGeometry(page, zeroId, belowId), 'Someday ask keeps item height and below item unchanged').toEqual(zeroGeoBefore)

    // Verify computed colours, fork absence on pull, and >= 4.5 contrast on undimmed rows showing
    // positive pull (+10) and negative pull (-2) beside decision (0.49, 14%) and question (? 0.00, 1.20)
    await page2.evaluate(() => {
      ;(window._item('#sc_neg') as any).write('#sc_neg #todo negative risk -2p (pull:-0.63,for:lease)', '')
      ;(window._item('#sc_target') as any).write('#sc_target #todo 10p baseline height and live score target (pull:+0.63,for:lease)\nextra line below for stable box height', '')
    })
    await expect(snzScoredWidget.locator(`.list-item-container[data-id="${negId}"] mark.score.pull`)).toHaveAccessibleName('Pull minus 0.63 points away from lease', { timeout: 15_000 })
    await expect(snzScoredWidget.locator(`.list-item-container[data-id="${targetId}"] mark.score.pull`)).toHaveAccessibleName('Pull 0.63 points toward lease', { timeout: 15_000 })
    const pullColors = await snzScoredWidget.evaluate((w, [tid, nid, pid, zid]) => {
      const containerBg = getComputedStyle(w.closest('.container') ?? w).backgroundColor
      const box = (id: string) => w.querySelector(`.list-item-container[data-id="${id}"]`) as HTMLElement
      const q = (id: string, sel: string) => box(id).querySelector(sel) as HTMLElement
      const posBox = box(tid), negBox = box(nid)
      const posRow = q(tid, '.list-item'), negRow = q(nid, '.list-item')
      const posPull = q(tid, 'mark.score.pull')
      const posPts = q(tid, 'mark.score.pull + mark.score.pos')
      const negPull = q(nid, 'mark.score.pull')
      const negPts = q(nid, 'mark.score.pull + mark.score.neg')
      const decEl = q(pid, 'mark.score.decision')
      const askEl = q(zid, 'mark.score.ask')
      const snoozeBin = w.querySelector('.bin.snooze') as HTMLElement | null
      let dragOverSnooze: Record<string, string | boolean> | null = null
      if (snoozeBin) {
        const wasEmpty = snoozeBin.children.length === 0
        const ph = document.createElement('div')
        try {
          snoozeBin.appendChild(ph)
          posBox.classList.add('sortable-drag')
          negBox.classList.add('sortable-drag')
          dragOverSnooze = {
            wasEmpty,
            posContainer: getComputedStyle(posBox).color,
            posPull: getComputedStyle(posPull).color,
            posPts: getComputedStyle(posPts).color,
            negContainer: getComputedStyle(negBox).color,
            negPull: getComputedStyle(negPull).color,
            negPts: getComputedStyle(negPts).color,
          }
        } finally {
          posBox.classList.remove('sortable-drag')
          negBox.classList.remove('sortable-drag')
          ph.remove()
        }
      }
      const [posBoxCs, posRowCs, negBoxCs, negRowCs, ppCs, pPtsCs, npCs, nPtsCs, decCs, askCs] = [
        posBox, posRow, negBox, negRow, posPull, posPts, negPull, negPts, decEl, askEl,
      ].map(e => getComputedStyle(e))
      return {
        containerBg,
        posItemBg: posBoxCs.backgroundColor, posRowBg: posRowCs.backgroundColor,
        negItemBg: negBoxCs.backgroundColor, negRowBg: negRowCs.backgroundColor,
        pullColor: ppCs.color, pullBg: ppCs.backgroundColor,
        pullBefore: getComputedStyle(posPull, '::before').content,
        decBefore: getComputedStyle(decEl, '::before').content,
        negPullColor: npCs.color, negPullBg: npCs.backgroundColor,
        posPtsColor: pPtsCs.color, posPtsBg: pPtsCs.backgroundColor,
        negPtsColor: nPtsCs.color, negPtsBg: nPtsCs.backgroundColor,
        decColor: decCs.color, askColor: askCs.color,
        dragOverSnooze,
      }
    }, [targetId, negId, posId, zeroId] as const)
    const posRowStack = [pullColors.containerBg, pullColors.posItemBg, pullColors.posRowBg]
    const negRowStack = [pullColors.containerBg, pullColors.negItemBg, pullColors.negRowBg]
    const pullContrastVsRow = contrastOverStack(pullColors.pullColor, posRowStack)
    const pullContrastVsPill = contrastOverStack(pullColors.pullColor, [...posRowStack, pullColors.pullBg])
    const posPtsContrastVsRow = contrastOverStack(pullColors.posPtsColor, [...posRowStack, pullColors.posPtsBg])
    const negPtsContrastVsRow = contrastOverStack(pullColors.negPtsColor, [...negRowStack, pullColors.negPtsBg])
    expect(pullColors.dragOverSnooze, `dragged over snooze bin adopts #fa4 on pull, paired signed points, and container: ${JSON.stringify(pullColors.dragOverSnooze)}`).toEqual({
      wasEmpty: true,
      posContainer: 'rgb(255, 170, 68)',
      posPull: 'rgb(255, 170, 68)',
      posPts: 'rgb(255, 170, 68)',
      negContainer: 'rgb(255, 170, 68)',
      negPull: 'rgb(255, 170, 68)',
      negPts: 'rgb(255, 170, 68)',
    })
    expect(pullColors, `pull/paired-points/decision/ask colors: ${JSON.stringify(pullColors)}`).toMatchObject({
      pullColor: 'rgb(190, 160, 255)', pullBg: 'rgba(190, 160, 255, 0.15)',
      pullBefore: 'none', decBefore: '""',
      negPullColor: 'rgb(190, 160, 255)', negPullBg: 'rgba(190, 160, 255, 0.15)',
      posPtsColor: 'rgba(136, 221, 153, 0.8)', posPtsBg: 'rgba(0, 0, 0, 0)',
      negPtsColor: 'rgba(242, 139, 130, 0.8)', negPtsBg: 'rgba(0, 0, 0, 0)',
      decColor: 'rgb(190, 160, 255)', askColor: 'rgb(240, 140, 190)',
    })
    expect(pullContrastVsRow, `pull contrast vs row (${pullContrastVsRow}): ${JSON.stringify(pullColors)}`).toBeGreaterThanOrEqual(4.5)
    expect(pullContrastVsPill, `pull contrast vs pill (${pullContrastVsPill}): ${JSON.stringify(pullColors)}`).toBeGreaterThanOrEqual(4.5)
    expect(posPtsContrastVsRow, `paired +pts contrast vs row (${posPtsContrastVsRow}): ${JSON.stringify(pullColors)}`).toBeGreaterThanOrEqual(4.5)
    expect(negPtsContrastVsRow, `paired -pts contrast vs row (${negPtsContrastVsRow}): ${JSON.stringify(pullColors)}`).toBeGreaterThanOrEqual(4.5)
    console.log(
      'S2_PULL_COLOR_E2E_METRICS',
      JSON.stringify({ ...pullColors, pullContrastVsRow, pullContrastVsPill, posPtsContrastVsRow, negPtsContrastVsRow }),
    )
    if (process.env.PULL_SCREENSHOT_PATH) {
      await snzScoredWidget.scrollIntoViewIfNeeded()
      await snzScoredWidget.screenshot({ path: process.env.PULL_SCREENSHOT_PATH })
    }
    await page2.evaluate(() => {
      ;(window._item('#sc_neg') as any).write('#sc_neg #todo negative risk -2p', '')
      ;(window._item('#sc_target') as any).write('#sc_target #todo live target (stake:0.49) #decision\nextra line below for stable box height', '')
    })
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'restored decision #sc_target and plain #sc_neg after pull color check', timeout: 15_000 }).toEqual([zeroId, negId, targetId, posId])

    const waitSelectedZeroSource = async () => {
      await waitSelectedTarget('#sc_zero', zeroId)
      const picked = await page.evaluate(() => {
        const sel = document.querySelector('.container.target')?.getAttribute('data-selection') ?? ''
        const [s, e] = sel.split(',').map(Number)
        const raw = (window._item('#sc_zero', true) as any)?.text ?? ''
        return { raw, slice: Number.isFinite(s) && Number.isFinite(e) ? raw.slice(s, e) : null }
      })
      expect(picked, 'clicking ask or swing mark selects raw prefix source while keeping raw pair intact').toEqual({
        raw: zeroAskPrefix,
        slice: zeroPlainPrefix,
      })
    }
    for (const [copy, sel] of [
      [snzScoredWidget, 'mark.score.ask'],
      [snzScoredWidget, 'mark.score.swing'],
      [snzAllWidget, 'mark.score.ask'],
    ] as const) {
      await resetToQuoted()
      await rowMark(zeroId, sel, copy).click()
      await waitSelectedZeroSource()
    }

    // Someday answered question `(hinge:N)` between the live ask and invalid states (suffix text
    // so stripping is observable): moves from first (ask) to after all dated peers (ordinary
    // Someday), stays once at end of mixed, paints one visible `mark.score.hinge` (`Ans 0.69`, then
    // `Ans 0.00`), keeps raw selection and time-only target badge, then leaves scored on invalidation
    const zeroHingeSuffix = '#sc_zero #todo Permit approved (hinge:0.69)'
    const zeroHingeRawLine = '#todo Permit approved (hinge:0.69)'
    const zeroHingeZeroSuffix = '#sc_zero #todo Permit approved (hinge:0)'
    const zeroBadHingeSuffix = '#sc_zero #todo Permit approved (hinge:0.69,turns:yes)'
    const hingeLabel = (v: string) =>
      `Answered. Changing one answer moved the decision gap by up to ${v} points in the scenarios tested, rounded.`
    await writeRemoteZero(zeroHingeSuffix)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'Someday answered #sc_zero moves from first to after all dated peers in scored:true', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'Someday answered #sc_zero stays out of scored:false', timeout: 15_000 }).toEqual([unscSnzId])
    await expect.poll(() => rowIdsOf(snzAllWidget).then(ids => [ids.filter(i => i === zeroId).length, ids[ids.length - 1]]), { message: 'Someday answered #sc_zero stays once at end of mixed', timeout: 15_000 }).toEqual([1, zeroId])
    for (const w of [snzScoredWidget, snzAllWidget]) {
      const ageMark = w.locator(`.list-item-container[data-id="${zeroId}"] mark.age`)
      await expect(ageMark).toBeVisible()
      await expect(ageMark).toHaveText('∞')
      await expect(ageMark).toHaveAttribute('title', 'someday')
      await expect(ageMark).toHaveAttribute('role', 'img')
      await expect(ageMark).toHaveAccessibleName('someday')
      const pills = w.locator(`.list-item-container[data-id="${zeroId}"] mark.score`)
      await expect(pills, 'answered row renders one .score mark in both copies').toHaveCount(1)
      const hingePill = pills.nth(0)
      await expect(hingePill).toHaveClass(/\bhinge\b/)
      await expect(hingePill).toBeVisible()
      await expect(hingePill).toHaveText('Ans 0.69')
      await expect(hingePill).toHaveAttribute('role', 'img')
      await expect(hingePill).toHaveAttribute('title', hingeLabel('0.69'))
      await expect(hingePill).toHaveAccessibleName(hingeLabel('0.69'))
      const boxAndWords = await w.locator(`.list-item-container[data-id="${zeroId}"] .list-item`).evaluate(row => {
        const el = row.querySelector('mark.score.hinge') as HTMLElement
        const rr = row.getBoundingClientRect()
        const hr = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return {
          fits: hr.width > 0 && hr.height > 0 && hr.left >= rr.left - 0.5 && hr.right <= rr.right + 0.5,
          clipped: el.scrollWidth > el.clientWidth + 1,
          ellipsis: cs.textOverflow === 'ellipsis' && cs.overflowX === 'clip',
          text: (row.textContent ?? '').replace(/\s+/g, ' '),
        }
      })
      expect(boxAndWords.fits, `hinge mark box fits inside row: ${JSON.stringify(boxAndWords)}`).toBe(true)
      expect(boxAndWords.clipped, `Ans 0.69 not clipped: ${JSON.stringify(boxAndWords)}`).toBe(false)
      expect(boxAndWords.ellipsis, `hinge mark joins pull 10.1ch clip/ellipsis rule: ${JSON.stringify(boxAndWords)}`).toBe(true)
      expect(boxAndWords.text).toContain('Permit approved')
      expect(boxAndWords.text).not.toMatch(/hinge:/)
    }
    for (const copy of [snzScoredWidget, snzAllWidget]) {
      await resetToQuoted()
      await rowMark(zeroId, 'mark.score.hinge', copy).click()
      await waitSelectedTarget('#sc_zero', zeroId)
      const picked = await page.evaluate(() => {
        const sel = document.querySelector('.container.target')?.getAttribute('data-selection') ?? ''
        const [s, e] = sel.split(',').map(Number)
        const raw = (window._item('#sc_zero', true) as any)?.text ?? ''
        return { raw, slice: Number.isFinite(s) && Number.isFinite(e) ? raw.slice(s, e) : null }
      })
      expect(picked, 'clicking hinge mark selects raw suffix source while keeping raw group intact').toEqual({
        raw: zeroHingeSuffix,
        slice: zeroHingeRawLine,
      })
    }
    await writeRemoteZero(zeroHingeZeroSuffix)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'Someday zero answer #sc_zero stays after dated peers in scored:true', timeout: 15_000 }).toEqual([negId, targetId, posId, zeroId])
    for (const w of [snzScoredWidget, snzAllWidget]) {
      const hingePill = w.locator(`.list-item-container[data-id="${zeroId}"] mark.score.hinge`)
      await expect(hingePill).toBeVisible()
      await expect(hingePill).toHaveText('Ans 0.00')
      await expect(hingePill).toHaveAttribute('title', hingeLabel('0.00'))
      await expect(hingePill).toHaveAccessibleName(hingeLabel('0.00'))
      await expect(w.locator(`.list-item-container[data-id="${zeroId}"] .list-item`)).not.toContainText('hinge:')
    }
    await userSet(page, `#sc_zero id:${belowId}`)
    await expect(page.locator(`#super-container-${zeroId}`)).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`#super-container-${belowId}`)).toBeVisible({ timeout: 15_000 })
    await expect(zeroMeta, 'Someday answered #sc_zero target status line stays word someday (no mirror)').toHaveText('someday', { timeout: 15_000 })
    await expect(zeroMeta).toHaveAttribute('title', 'someday')
    await writeRemoteZero(zeroBadHingeSuffix)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'invalid hinge #sc_zero leaves scored:true live', timeout: 15_000 }).toEqual([negId, targetId, posId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'invalid hinge #sc_zero returns to scored:false live', timeout: 15_000 }).toEqual([unscSnzId, zeroId])
    await expect.poll(() => rowIdsOf(snzAllWidget).then(ids => [ids.filter(i => i === zeroId).length, ids[ids.length - 1]]), { message: 'invalid hinge #sc_zero stays once at end of mixed', timeout: 15_000 }).toEqual([1, zeroId])
    for (const w of [snzUnscoredWidget, snzAllWidget]) {
      await expect(w.locator(`.list-item-container[data-id="${zeroId}"] mark.score`), 'invalid hinge drops score mark').toHaveCount(0)
      await expect(w.locator(`.list-item-container[data-id="${zeroId}"] .list-item`), 'invalid hinge stays literal in suffix row words').toContainText('(hinge:0.69,turns:yes)')
    }
    await writeRemoteZero(zeroBadPrefix)
    await expect.poll(() => rowIdsOf(snzScoredWidget), { message: 'malformed ask #sc_zero leaves scored:true live', timeout: 15_000 }).toEqual([negId, targetId, posId])
    await expect.poll(() => rowIdsOf(snzUnscoredWidget), { message: 'malformed ask #sc_zero returns to scored:false live', timeout: 15_000 }).toEqual([unscSnzId, zeroId])
    await expect.poll(() => rowIdsOf(snzAllWidget).then(ids => [ids.filter(i => i === zeroId).length, ids[ids.length - 1]]), { message: 'malformed ask #sc_zero stays once at end of mixed', timeout: 15_000 }).toEqual([1, zeroId])
    for (const w of [snzUnscoredWidget, snzAllWidget]) {
      await expect(w.locator(`.list-item-container[data-id="${zeroId}"] mark.score`), 'malformed ask drops both score marks').toHaveCount(0)
    }
    await expect(zeroMeta, 'malformed Someday ask target status line stays word someday').toHaveText('someday', { timeout: 15_000 })
    await expect(zeroMeta).toHaveAttribute('title', 'someday')
    expect(await measureTargetGeometry(page, zeroId, belowId), 'malformed Someday ask keeps height unchanged').toEqual(zeroGeoBefore)

    await page2.close()
    expect(errors, 'no console errors or pageerrors in scored todos row').toEqual([])
  } finally {
    await context.close()
  }
})

// IN-PLACE LAST-CHANGE VIEW AND PERSISTENT TOGGLE:
// h and the history button toggle last-change on/off (also without #pusher); the view draws in
// place on the selected item with added lines green, removed lines struck in red, unchanged
// stretches folded, and its own drawing gone; j moves selection and moves the view; an outside
// admin save updates the shown view; opening and closing the editor restores the view; h again
// restores both items; a single-save item says no earlier version is stored; hostile copy+text
// (macro, raw HTML, command link, address) stays strictly inert; zero requests go to GitHub.
test('last-change persistent toggle renders in place across j/k, outside saves, editor open/close, single-save, and hostile text with no GitHub requests', async ({ browser }) => {
  const db = firestore()
  for (const col of ['items', 'history']) {
    const stale = await db.collection(col).where('user', '==', LAST_CHANGE_USER.uid).get()
    for (const doc of stale.docs) await doc.ref.delete()
  }
  await db.collection('users').doc(LAST_CHANGE_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  const blockedNetwork: string[] = []
  let watchNetwork = false
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  page.on('request', req => {
    if (watchNetwork && /github\.com|githubusercontent\.com|evil\.example/i.test(req.url())) {
      blockedNetwork.push(req.url())
    }
  })

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, LAST_CHANGE_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    const saved = () =>
      expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0

    // No GitHub (or evil.example) requests allowed anywhere after install/reload
    watchNetwork = true

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)

    const historyCount = async (itemSavedId: string) =>
      (await db.collection('history').where('user', '==', LAST_CHANGE_USER.uid).where('item', '==', itemSavedId).get()).size

    // Two todo items saved twice each (plus a single-save plain item and a placeholder for hostile text)
    const TWO_V1 = '#lc_two\n#todo Update deployment checklist\n- check emulator rules\n- old staging step\n- verify metrics'
    const TWO_V2 = '#lc_two\n#todo Update deployment checklist\n- check emulator rules\n- new production rollout step\n- verify metrics'
    const TWO_V3 = '#lc_two\n#todo Update deployment checklist\n- check emulator rules\n- agent verified rollout step\n- verify metrics'

    const ONE_V1 = [
      '#lc_one',
      '#todo Ship the in-place last-change view',
      '- Design decisions',
      '    - [ ] Render panel in modal dialog',
      '    - [x] Probe history copy ordering',
      '    - [x] Cap history reads at 20 copies',
      '- Implementation notes',
      '    - Keep existing Firestore index',
      '    - Use server timestamp field `saved_at`',
      '    - Pre-scan code fences before folding',
      '    - Preserve nested list indentation',
      '    - Render inline **Markdown** inertly',
      '    - Skip linkifying bare addresses',
      '- Verification',
      '    - [x] Unit table for diff, fold, and ordering',
      '    - [ ] Capture desktop and phone screenshots',
      '    - [ ] Run three separate browser invocations',
    ].join('\n')
    const ONE_V2 = [
      '#lc_one',
      '#todo Ship the in-place last-change view',
      '- Design decisions',
      '    - [x] Render change view **in place** with persistent toggle',
      '    - [x] Probe history copy ordering',
      '    - [x] Cap history reads at 20 copies',
      '- Implementation notes',
      '    - Keep existing Firestore index',
      '    - Use server timestamp field `saved_at`',
      '    - Pre-scan code fences before folding',
      '    - Preserve nested list indentation',
      '    - Render inline **Markdown** inertly',
      '    - Skip linkifying bare addresses',
      '- Verification',
      '    - [x] Unit table for diff, fold, and ordering',
      '    - [x] Capture **desktop** and **phone** screenshots',
      '    - [x] Verify hostile text stays inert',
      '    - [ ] Run three separate browser invocations',
    ].join('\n')

    const SINGLE_V1 = '#lc_single\nPlain item saved only once.'

    // Create #lc_two first so #lc_one sits above it in the main todo list (j steps #lc_one -> #lc_two)
    await page.evaluate(t => void window._create(t), TWO_V1)
    await saved()
    const twoId = (await savedId(page, '#lc_two'))!
    await expect.poll(() => historyCount(twoId), { message: '#lc_two v1 history written', timeout: 15_000 }).toBe(1)
    await page.evaluate(t => void window._item('#lc_two')!.write(t, ''), TWO_V2)
    await saved()
    await expect.poll(() => historyCount(twoId), { message: '#lc_two v2 history written', timeout: 15_000 }).toBe(2)

    await page.evaluate(t => void window._create(t), ONE_V1)
    await saved()
    const oneId = (await savedId(page, '#lc_one'))!
    await expect.poll(() => historyCount(oneId), { message: '#lc_one v1 history written', timeout: 15_000 }).toBe(1)
    await page.evaluate(t => void window._item('#lc_one')!.write(t, ''), ONE_V2)
    await saved()
    await expect.poll(() => historyCount(oneId), { message: '#lc_one v2 history written', timeout: 15_000 }).toBe(2)

    // Verify app-written history documents carry serverTimestamp `saved_at`
    const oneHistSnap = await db.collection('history').where('user', '==', LAST_CHANGE_USER.uid).where('item', '==', oneId).get()
    expect(
      oneHistSnap.docs.every(d => typeof d.data().saved_at?.toMillis === 'function'),
      'app-written history docs carry server saved_at Timestamp',
    ).toBe(true)

    await page.evaluate(t => void window._create(t), SINGLE_V1)
    await saved()
    const singleId = (await savedId(page, '#lc_single'))!
    await expect.poll(() => historyCount(singleId), { message: '#lc_single history written', timeout: 15_000 }).toBe(1)

    await page.evaluate(t => void window._create(t), '#lc_hostile\nplaceholder text')
    await saved()
    const hostileId = (await savedId(page, '#lc_hostile'))!
    await expect.poll(() => historyCount(hostileId), { message: '#lc_hostile placeholder history written', timeout: 15_000 }).toBe(1)

    const itemSessionId = (name: string) => page.evaluate(n => window._item(n, true)?.id ?? null, name)
    const oneDomId = (await itemSessionId('#lc_one'))!
    const twoDomId = (await itemSessionId('#lc_two'))!
    const singleDomId = (await itemSessionId('#lc_single'))!
    const hostileDomId = (await itemSessionId('#lc_hostile'))!
    const oneBox = page.locator(`#super-container-${oneDomId}`)
    const twoBox = page.locator(`#super-container-${twoDomId}`)
    const singleBox = page.locator(`#super-container-${singleDomId}`)
    const hostileBox = page.locator(`#super-container-${hostileDomId}`)

    const boxNow = () => page.evaluate(() => ((window as any).MindBox.get() as string).trim())
    const selectItem = async (name: string) => {
      await userSet(page, name)
      await expect.poll(boxNow, { message: `selected ${name}`, timeout: 5_000 }).toBe(name)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    }
    const histButton = () => page.locator('.todoer-bin-buttons > button.history')

    await test.step('toggle on without #pusher, render marks, and verify desktop + 375 px phone fit', async () => {
      await selectItem('#lc_one')
      await expect(oneBox.locator('.item > .content'), '#lc_one draws itself before toggle').toBeVisible({ timeout: 5_000 })
      await expect(oneBox.locator('.last-change-view'), 'no change view before h').toHaveCount(0)
      await expect(histButton(), 'history button offered without #pusher').toBeVisible({ timeout: 5_000 })
      await expect
        .poll(() => histButton().evaluate(el => [getComputedStyle(el).color, el.getAttribute('title')]), { timeout: 5_000 })
        .toEqual(['rgb(204, 204, 204)', 'Show last change (h)'])

      await page.keyboard.press('h')
      await expect(oneBox.locator('.last-change-view .lc-body'), '#lc_one shows diff body in place').toBeVisible({ timeout: 10_000 })
      await expect(oneBox.locator('.item > .content'), '#lc_one own drawing is gone while in change view').toHaveCount(0)
      await expect(oneBox.locator('.lc-when'), 'stamped copy header says since <time>').toContainText(/^since /)
      await expect
        .poll(() => histButton().evaluate(el => [getComputedStyle(el).color, el.getAttribute('title')]), { timeout: 5_000 })
        .toEqual(['rgb(102, 255, 255)', 'Showing last change. Hide (h)'])

      const oneAdded = oneBox.locator('.lc-line.lc-added').filter({ hasText: 'Render change view in place with persistent toggle' })
      const oneRemoved = oneBox.locator('.lc-line.lc-removed').filter({ hasText: 'Render panel in modal dialog' })
      await expect(oneAdded, 'added line in #lc_one is visible').toBeVisible()
      await expect(oneRemoved, 'removed line in #lc_one is visible').toBeVisible()
      await expect(oneBox.locator('.lc-fold'), 'unchanged middle stretch is folded').toHaveCount(1)
      const oneMarks = await oneBox.evaluate(root => {
        const added = root.querySelector('.lc-line.lc-added') as HTMLElement
        const removed = root.querySelector('.lc-line.lc-removed') as HTMLElement
        const removedText = removed.querySelector('.lc-text') as HTMLElement
        const headerEl = root.querySelector('.lc-header') as HTMLElement
        const header = headerEl.getBoundingClientRect()
        const menu = root.querySelector('.item-menu')!.getBoundingClientRect()
        const closeBtn = root.querySelector('.lc-close')!.getBoundingClientRect()
        const hs = getComputedStyle(headerEl)
        const as = getComputedStyle(added)
        const rs = getComputedStyle(removed)
        return {
          addedBg: as.backgroundColor,
          addedBorderW: as.borderLeftWidth,
          addedBorderStyle: as.borderLeftStyle,
          removedBg: rs.backgroundColor,
          removedBorderW: rs.borderLeftWidth,
          removedBorderStyle: rs.borderLeftStyle,
          headerBorderW: hs.borderBottomWidth,
          headerBorderStyle: hs.borderBottomStyle,
          removedLine: getComputedStyle(removedText).textDecorationLine,
          closeClearsMenu: closeBtn.right <= menu.left + 1 || closeBtn.top >= menu.bottom - 1,
          headerVisible: header.height > 0,
        }
      })
      expect(oneMarks.addedBg, 'added line carries green tint').toContain('64, 192, 96')
      expect(oneMarks.addedBorderW, 'added line has no left border').toBe('0px')
      expect(oneMarks.addedBorderStyle, 'added line left border style is none').toBe('none')
      expect(oneMarks.removedBg, 'removed line carries red tint').toContain('224, 82, 82')
      expect(oneMarks.removedBorderW, 'removed line has no left border').toBe('0px')
      expect(oneMarks.removedBorderStyle, 'removed line left border style is none').toBe('none')
      expect(oneMarks.headerBorderW, 'header has no bottom border').toBe('0px')
      expect(oneMarks.headerBorderStyle, 'header bottom border style is none').toBe('none')
      expect(oneMarks.removedLine, 'removed line has no strike-through').toBe('none')
      expect(oneMarks.closeClearsMenu, 'header close control does not collide with item-menu at desktop width').toBe(true)

      // 375 px phone fit is ALWAYS asserted; screenshots are saved when LAST_CHANGE_SHOTS_DIR or tmp/shots exists
      const shotsDir = process.env.LAST_CHANGE_SHOTS_DIR || resolve('../../tmp/shots')
      const saveShots = !!process.env.LAST_CHANGE_SHOTS_DIR || existsSync(shotsDir)
      if (saveShots) {
        mkdirSync(shotsDir, { recursive: true })
        await page.evaluate(() => (window as any)._update_dom())
        await page.screenshot({ path: resolve(shotsDir, 'last_change_desktop.png') })
      }
      await page.setViewportSize({ width: 375, height: 812 })
      await page.evaluate(() => (window as any)._update_dom())
      await expect
        .poll(
          () =>
            oneBox.evaluate(root => {
              const item = root.querySelector('.last-change-item') as HTMLElement
              const closeBtn = root.querySelector('.lc-close')!.getBoundingClientRect()
              const menu = root.querySelector('.item-menu')!.getBoundingClientRect()
              return {
                fitsWidth: item.scrollWidth <= item.clientWidth + 1,
                closeClearsMenu: closeBtn.right <= menu.left + 1 || closeBtn.top >= menu.bottom - 1,
              }
            }),
          { message: 'change view fits 375 px phone width without overflow or menu collision', timeout: 5_000 },
        )
        .toEqual({ fitsWidth: true, closeClearsMenu: true })
      if (saveShots) {
        await page.screenshot({ path: resolve(shotsDir, 'last_change_phone.png') })
      }
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate(() => (window as any)._update_dom())
    })

    const showMore = page.locator('.toggle.show').first()

    await test.step('j moves view to #lc_two and restores #lc_one', async () => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await page.keyboard.press('j')
      await expect.poll(boxNow, { message: 'j moved selection to #lc_two', timeout: 5_000 }).toBe('#lc_two')
      await expect(twoBox.locator('.last-change-view .lc-body'), '#lc_two enters change view on j').toBeVisible({ timeout: 10_000 })
      await expect(twoBox.locator('.item > .content'), '#lc_two own drawing is gone while in change view').toHaveCount(0)
      await expect(twoBox.locator('.lc-line.lc-added').filter({ hasText: 'new production rollout step' })).toBeVisible()
      await expect(twoBox.locator('.lc-line.lc-removed').filter({ hasText: 'old staging step' })).toBeVisible()
      if ((await showMore.count()) > 0) await showMore.click()
      await expect(oneBox.locator('.item > .content'), '#lc_one returns to its own drawing on j').toBeVisible({ timeout: 10_000 })
      await expect(oneBox.locator('.last-change-view'), '#lc_one leaves change view on j').toHaveCount(0)
    })

    await test.step('three same-time saves pick v2 -> v3 via saved_at DESC with no approximate note', async () => {
      await page.evaluate(() => void window._create('#lc_log #_log\nkeep-time step one'))
      await saved()
      const logId = (await savedId(page, '#lc_log'))!
      await expect.poll(() => historyCount(logId), { message: '#lc_log v1 history written', timeout: 15_000 }).toBe(1)
      await page.evaluate(() => void (window._item('#lc_log') as any).write('#lc_log #_log\nkeep-time step two', '', { keep_time: true }))
      await saved()
      await expect.poll(() => historyCount(logId), { message: '#lc_log v2 history written', timeout: 15_000 }).toBe(2)
      await page.evaluate(() => void (window._item('#lc_log') as any).write('#lc_log #_log\nkeep-time step three', '', { keep_time: true }))
      await saved()
      await expect.poll(() => historyCount(logId), { message: '#lc_log v3 history written', timeout: 15_000 }).toBe(3)
      const logHistSnap = await db.collection('history').where('user', '==', LAST_CHANGE_USER.uid).where('item', '==', logId).get()
      const logTimes = new Set(logHistSnap.docs.map(d => d.data().time))
      expect(logTimes.size, 'all three #lc_log history copies share the same item time').toBe(1)
      const logDomId = (await itemSessionId('#lc_log'))!
      const logBox = page.locator(`#super-container-${logDomId}`)
      await selectItem('#lc_log')
      await expect(logBox.locator('.last-change-view .lc-body'), '#lc_log enters change view').toBeVisible({ timeout: 15_000 })
      const logLines = await logBox.evaluate(root => ({
        removed: [...root.querySelectorAll('.lc-line.lc-removed .lc-text')].map(el => el.textContent ?? ''),
        added: [...root.querySelectorAll('.lc-line.lc-added .lc-text')].map(el => el.textContent ?? ''),
        uncertain: root.querySelectorAll('.lc-uncertain').length,
      }))
      expect(logLines.removed, 'three same-time saves show step two (not stale step one) as the removed line').toEqual(['keep-time step two'])
      expect(logLines.added, 'three same-time saves show step three as the added line').toEqual(['keep-time step three'])
      expect(logLines.uncertain, 'server-ordered stamped copies carry no approximate note').toBe(0)
    })

    await test.step('outside admin save refreshes view, editor handoff, h/close off, and single-save message', async () => {
      await selectItem('#lc_two')
      await expect(twoBox.locator('.last-change-view .lc-body'), '#lc_two re-enters change view before outside save').toBeVisible({ timeout: 10_000 })
      await rewriteText(twoId, () => TWO_V3, LAST_CHANGE_SECRET)
      await expect(
        twoBox.locator('.lc-line.lc-added').filter({ hasText: 'agent verified rollout step' }),
        'change view refreshes on outside admin save',
      ).toBeVisible({ timeout: 15_000 })
      await expect(
        twoBox.locator('.lc-line.lc-removed').filter({ hasText: 'new production rollout step' }),
        'previous saved text becomes removed line after outside save',
      ).toBeVisible({ timeout: 15_000 })

      await twoBox.locator('.lc-body').click()
      const twoEditor = twoBox.locator('textarea')
      await expect(twoEditor, 'clicking diff body opens the item editor').toBeVisible({ timeout: 5_000 })
      await expect(twoBox.locator('.last-change-view'), 'change view yields to open editor').toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(twoEditor, 'Escape closes the item editor').toHaveCount(0, { timeout: 5_000 })
      await expect(twoBox.locator('.last-change-view .lc-body'), 'change view returns after editor closes').toBeVisible({ timeout: 10_000 })
      await expect(twoBox.locator('.lc-line.lc-added').filter({ hasText: 'agent verified rollout step' })).toBeVisible()

      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view'), 'h off removes all change views').toHaveCount(0, { timeout: 5_000 })
      if ((await showMore.count()) > 0) await showMore.click()
      await expect(oneBox.locator('.item > .content'), '#lc_one draws itself when toggle off').toBeVisible({ timeout: 5_000 })
      await expect(twoBox.locator('.item > .content'), '#lc_two draws itself when toggle off').toBeVisible({ timeout: 5_000 })
      await expect
        .poll(() => histButton().evaluate(el => getComputedStyle(el).color), { timeout: 5_000 })
        .toBe('rgb(204, 204, 204)')

      await page.keyboard.press('h')
      await expect(twoBox.locator('.last-change-view .lc-close')).toBeVisible({ timeout: 10_000 })
      await twoBox.locator('.lc-close').click()
      await expect(twoBox.locator('.last-change-view'), 'header close clears view').toHaveCount(0, { timeout: 5_000 })
      await expect(twoBox.locator('.item > .content'), '#lc_two returns to own drawing after header close').toBeVisible({ timeout: 5_000 })
      await expect
        .poll(() => histButton().evaluate(el => getComputedStyle(el).color), { timeout: 5_000 })
        .toBe('rgb(204, 204, 204)')

      await selectItem('#lc_single')
      await page.keyboard.press('h')
      await expect(singleBox.locator('.last-change-banner .lc-when'), 'single-save item reports new item in header').toHaveText('new item', {
        timeout: 10_000,
      })
      await expect(singleBox.locator('.last-change-view .lc-message'), 'single-save item does not show empty message box').toHaveCount(0)
      await expect(singleBox.locator('.item > .content'), 'single-save item renders its normal drawing under the header').toBeVisible({
        timeout: 5_000,
      })
    })

    await test.step('hostile stored copy and current text stay strictly inert without idle-scan race', async () => {
      // Counter macro lives ONLY in the stored history copy (removed side) so the route's idle macro
      // scanner over current items cannot race it; current-text macro inertness is covered in the pure
      // renderer unit table, while DOM inertness assertions cover BOTH sides here.
      await selectItem('#lc_hostile')
      await expect(hostileBox.locator('.last-change-view'), '#lc_hostile enters change view').toBeVisible({ timeout: 10_000 })
      await page.evaluate(() => {
        const w = window as any
        w.__lc_macro_runs = 0
        w.__lc_script_runs = 0
      })

      const { encryptWithSecret } = await import('../../src/crypto.js')
      const HOSTILE_V1 = [
        '#lc_hostile',
        'old << (window.__lc_macro_runs = (window.__lc_macro_runs || 0) + 1) >>',
        'old <img src="https://evil.example/old.png" onerror="window.__lc_script_runs++"> <b data-hostile="1">old-bold</b>',
        'old `/delete` and https://evil.example/old and [old link](https://evil.example/old2)',
      ].join('\n')
      const HOSTILE_V2 = [
        '#lc_hostile',
        'new <script>window.__lc_script_runs = (window.__lc_script_runs || 0) + 1</script> <a href="https://evil.example/raw">raw</a>',
        'new `/vault hostile` and https://evil.example/new and [new link](https://evil.example/new2)',
      ].join('\n')
      const nowMs = Date.now()
      await db.collection('history').add({
        item: hostileId,
        user: LAST_CHANGE_USER.uid,
        time: nowMs + 1000,
        saved_at: new Date(nowMs + 1000),
        cipher: await encryptWithSecret(JSON.stringify({ time: nowMs + 1000, text: HOSTILE_V1, attr: {} }), LAST_CHANGE_SECRET),
      })
      await rewriteText(hostileId, () => HOSTILE_V2, LAST_CHANGE_SECRET)

      await expect(
        hostileBox.locator('.lc-line.lc-added').filter({ hasText: 'https://evil.example/new' }),
        'hostile added text renders visibly as plain text',
      ).toBeVisible({ timeout: 15_000 })
      await expect(
        hostileBox.locator('.lc-line.lc-removed').filter({ hasText: 'https://evil.example/old2' }),
        'hostile removed text renders visibly as plain text',
      ).toBeVisible({ timeout: 15_000 })

      const hostileAudit = await hostileBox.evaluate(root => {
        const body = root.querySelector('.lc-body')!
        const w = window as any
        return {
          liveNodes: body.querySelectorAll('a, img, svg, script, b, [data-hostile], .command-link, [data-command-link], .tag-link, [data-tag-link], [data-wiki-link]').length,
          macroRuns: w.__lc_macro_runs,
          scriptRuns: w.__lc_script_runs,
          text: body.textContent ?? '',
        }
      })
      expect(hostileAudit.liveNodes, 'diff body contains zero anchors, images, scripts, raw HTML, command links, or tag links').toBe(0)
      expect(hostileAudit.macroRuns, 'hostile macro in stored copy did not execute').toBe(0)
      expect(hostileAudit.scriptRuns, 'hostile markup/script did not execute').toBe(0)
      expect(hostileAudit.text).toContain('<< (window.__lc_macro_runs')
      expect(hostileAudit.text).toContain('<script>')
      expect(hostileAudit.text).toContain('/delete')
      expect(hostileAudit.text).toContain('/vault hostile')
      expect(hostileAudit.text).toContain('https://evil.example/new')

      // Restore benign text on #lc_hostile before switching toggle off so normal view never evaluates hostile text
      await rewriteText(hostileId, () => '#lc_hostile\ncleaned up', LAST_CHANGE_SECRET)
      await expect(hostileBox.locator('.lc-line.lc-added').filter({ hasText: 'cleaned up' })).toBeVisible({ timeout: 15_000 })
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
    })

    expect(blockedNetwork, 'zero network requests made to GitHub or evil.example by the view').toEqual([])
    expect(errors, 'no console errors or pageerrors in last-change row').toEqual([])
  } finally {
    await context.close()
  }
})

// LAST-CHANGE FEEDBACK (PART A):
// - Point 2: escaped macros (`\<<user>>`) and macros draw as plain text (backslash dropped, no
//   inner-bracket inline code style, nothing runs).
// - Point 3: header link reads `history` with inline SVG external-link glyph inheriting the blue
//   link color in both dark and inverted light themes.
// - Point 4: Shift+h opens the exact same history URL with view on or off, while other shifted
//   keys and focused fields stay untouched.
// - Point 5: item's name tag (`mark.label`) draws in the header's first line with its normal
//   green highlighting and shrinks with ellipsis on phone width.
// - Point 6: legacy read by time omits the uncertain note when there is no tie and shows it when
//   a third text ties at the hit's time.
// - Point 7: clicking or pressing Enter/Space on a fold opens and collapses unchanged lines in
//   place without opening the editor, keeping hostile folded lines inert.
// - Point 10: removed lines keep red styling with no strike-through (`textDecorationLine: none`).
test('last-change feedback part A: header name, history glyph and Shift+h, plain macros, clickable folds, uncertain rule, and no strike-through', async ({ browser }) => {
  const db = firestore()
  for (const col of ['items', 'history']) {
    const stale = await db.collection(col).where('user', '==', LAST_CHANGE_FEEDBACK_USER.uid).get()
    for (const doc of stale.docs) await doc.ref.delete()
  }
  await db.collection('users').doc(LAST_CHANGE_FEEDBACK_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  const blockedNetwork: string[] = []
  let watchNetwork = false
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  page.on('request', req => {
    if (watchNetwork && /github\.com|githubusercontent\.com|evil\.example/i.test(req.url())) {
      blockedNetwork.push(req.url())
    }
  })

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, LAST_CHANGE_FEEDBACK_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    const saved = () =>
      expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    await page.reload()
    await loaded(page)

    // Install real #pusher WITHOUT reloading so init_pusher does not run or prompt offline, then
    // write its destination store directly (same pattern as the WAITS_USER row)
    expect(await install(page, 'pusher'), '/_install pusher').toBeNull()
    await expect.poll(() => savedId(page, '#pusher'), { message: '#pusher saved', timeout: 30_000 }).toBeTruthy()
    await saved()
    const pusherId = (await savedId(page, '#pusher'))!
    const pusherStoreDoc = (await storeDocId(`global_store_${pusherId}`, LAST_CHANGE_FEEDBACK_USER, LAST_CHANGE_FEEDBACK_SECRET)) ?? 'e2e-lc-fb-pusher-store'
    await writeStore(
      pusherStoreDoc,
      `global_store_${pusherId}`,
      { dest: 'e2e-owner/e2e-repo' },
      LAST_CHANGE_FEEDBACK_USER,
      LAST_CHANGE_FEEDBACK_SECRET,
    )
    await expect
      .poll(() => page.evaluate(() => (window._item('#pusher', true) as any)?._global_store?.dest ?? null), { message: '#pusher dest synced', timeout: 30_000 })
      .toBe('e2e-owner/e2e-repo')
    errors.length = 0
    watchNetwork = true

    await page.evaluate(() => {
      const w = window as any
      w.__lc_fb_opened = []
      w.__lc_fb_pwn = 0
      window.open = ((url?: string | URL, target?: string, features?: string) => {
        w.__lc_fb_opened.push([String(url ?? ''), target ?? '', features ?? ''])
        return null
      }) as typeof window.open
    })

    const historyCount = async (itemSavedId: string) =>
      (await db.collection('history').where('user', '==', LAST_CHANGE_FEEDBACK_USER.uid).where('item', '==', itemSavedId).get()).size

    // 1. Main item with label, escaped macro, removed line, and a 5-line benign folded stretch
    const FB_V1 = [
      '#lc_fb_one',
      '#todo Review diff view feedback',
      '- old removed step with strike check',
      '- context line 1',
      '- context line 2',
      '- folded safe line A',
      '- folded detail line 1',
      '- folded detail line 2',
      '- folded detail line 3',
      '- folded safe line B',
      '- context line 3',
      '- context line 4',
      '- tail unchanged',
    ].join('\n')
    const FB_V2 = [
      '#lc_fb_one',
      '#todo Review diff view feedback',
      '- added note with \\<<user>> escaped and `inline` code',
      '- context line 1',
      '- context line 2',
      '- folded safe line A',
      '- folded detail line 1',
      '- folded detail line 2',
      '- folded detail line 3',
      '- folded safe line B',
      '- context line 3',
      '- context line 4',
      '- tail edited',
    ].join('\n')

    await page.evaluate(t => void window._create(t), FB_V1)
    await saved()
    const oneId = (await savedId(page, '#lc_fb_one'))!
    await expect.poll(() => historyCount(oneId), { message: '#lc_fb_one v1 history written', timeout: 15_000 }).toBe(1)
    await page.evaluate(t => void window._item('#lc_fb_one')!.write(t, ''), FB_V2)
    await saved()
    await expect.poll(() => historyCount(oneId), { message: '#lc_fb_one v2 history written', timeout: 15_000 }).toBe(2)

    // 1b. Regular item with a markdown horizontal rule (`---`) tagging #lc_fb_one so it renders
    //     beside #lc_fb_one for direct edge-to-edge width comparison against .lc-header and .lc-fold
    await page.evaluate(t => void window._create(t), '#lc_fb_rule\n#lc_fb_one\nabove rule\n\n---\n\nbelow rule')
    await saved()
    const ruleId = (await savedId(page, '#lc_fb_rule'))!
    await expect.poll(() => historyCount(ruleId), { timeout: 15_000 }).toBe(1)

    // 1c. Item whose diff BEGINS with a fold of unchanged leading lines (its dotted top line stands under the header, which has none)
    const LEAD_FOLD_V1 = [
      '#lc_fb_lead_fold',
      '#lc_fb_one',
      '- lead unchanged 1',
      '- lead unchanged 2',
      '- lead unchanged 3',
      '- lead unchanged 4',
      '- lead ctx 1',
      '- lead ctx 2',
      '- old bottom line',
    ].join('\n')
    const LEAD_FOLD_V2 = [
      '#lc_fb_lead_fold',
      '#lc_fb_one',
      '- lead unchanged 1',
      '- lead unchanged 2',
      '- lead unchanged 3',
      '- lead unchanged 4',
      '- lead ctx 1',
      '- lead ctx 2',
      '- new bottom line',
    ].join('\n')
    await page.evaluate(t => void window._create(t), LEAD_FOLD_V1)
    await saved()
    const leadFoldId = (await savedId(page, '#lc_fb_lead_fold'))!
    await expect.poll(() => historyCount(leadFoldId), { timeout: 15_000 }).toBe(1)
    await page.evaluate(t => void window._item('#lc_fb_lead_fold')!.write(t, ''), LEAD_FOLD_V2)
    await saved()
    await expect.poll(() => historyCount(leadFoldId), { timeout: 15_000 }).toBe(2)

    // Placeholder item for hostile folded stretch (populated ONLY while already in change view so
    // the item's own drawing never renders or fetches hostile markup)
    await page.evaluate(t => void window._create(t), '#lc_fb_hostile\nplaceholder')
    await saved()
    const fbHostileId = (await savedId(page, '#lc_fb_hostile'))!
    await expect.poll(() => historyCount(fbHostileId), { timeout: 15_000 }).toBe(1)

    // 2. Long-labeled item for phone-width ellipsis verification
    const LONG_LABEL = '#lc_fb_very_long_project_name/with_nested_segments/that_must_ellipsis_cleanly'
    await page.evaluate(t => void window._create(t), `${LONG_LABEL}\nfirst version`)
    await saved()
    const longId = (await savedId(page, LONG_LABEL))!
    await expect.poll(() => historyCount(longId), { message: 'long-label v1 history written', timeout: 15_000 }).toBe(1)
    await page.evaluate(([lbl, t]) => void window._item(lbl)!.write(t, ''), [LONG_LABEL, `${LONG_LABEL}\nsecond version`])
    await saved()
    await expect.poll(() => historyCount(longId), { message: 'long-label v2 history written', timeout: 15_000 }).toBe(2)

    // 3. Unstamped legacy items (distinct times -> no note; tied third text -> uncertain note)
    const { encryptWithSecret } = await import('../../src/crypto.js')
    await page.evaluate(t => void window._create(t), '#lc_fb_clean_legacy\ncurrent clean legacy')
    await saved()
    const cleanLegId = (await savedId(page, '#lc_fb_clean_legacy'))!
    await expect.poll(() => historyCount(cleanLegId), { timeout: 15_000 }).toBe(1)
    const cleanHist = await db.collection('history').where('user', '==', LAST_CHANGE_FEEDBACK_USER.uid).where('item', '==', cleanLegId).get()
    for (const d of cleanHist.docs) await d.ref.delete()
    const tBase = Date.now() - 60_000
    await db.collection('history').add({
      item: cleanLegId,
      user: LAST_CHANGE_FEEDBACK_USER.uid,
      time: tBase + 2000,
      cipher: await encryptWithSecret(JSON.stringify({ time: tBase + 2000, text: '#lc_fb_clean_legacy\ncurrent clean legacy', attr: {} }), LAST_CHANGE_FEEDBACK_SECRET),
    })
    await db.collection('history').add({
      item: cleanLegId,
      user: LAST_CHANGE_FEEDBACK_USER.uid,
      time: tBase + 1000,
      cipher: await encryptWithSecret(JSON.stringify({ time: tBase + 1000, text: '#lc_fb_clean_legacy\nolder clean legacy', attr: {} }), LAST_CHANGE_FEEDBACK_SECRET),
    })

    await page.evaluate(t => void window._create(t), '#lc_fb_tied_legacy\ncurrent tied legacy')
    await saved()
    const tiedLegId = (await savedId(page, '#lc_fb_tied_legacy'))!
    await expect.poll(() => historyCount(tiedLegId), { timeout: 15_000 }).toBe(1)
    const tiedHist = await db.collection('history').where('user', '==', LAST_CHANGE_FEEDBACK_USER.uid).where('item', '==', tiedLegId).get()
    for (const d of tiedHist.docs) await d.ref.delete()
    await db.collection('history').add({
      item: tiedLegId,
      user: LAST_CHANGE_FEEDBACK_USER.uid,
      time: tBase + 5000,
      cipher: await encryptWithSecret(JSON.stringify({ time: tBase + 5000, text: '#lc_fb_tied_legacy\ncurrent tied legacy', attr: {} }), LAST_CHANGE_FEEDBACK_SECRET),
    })
    await db.collection('history').add({
      item: tiedLegId,
      user: LAST_CHANGE_FEEDBACK_USER.uid,
      time: tBase + 5000,
      cipher: await encryptWithSecret(JSON.stringify({ time: tBase + 5000, text: '#lc_fb_tied_legacy\nolder tie A', attr: {} }), LAST_CHANGE_FEEDBACK_SECRET),
    })
    await db.collection('history').add({
      item: tiedLegId,
      user: LAST_CHANGE_FEEDBACK_USER.uid,
      time: tBase + 5000,
      cipher: await encryptWithSecret(JSON.stringify({ time: tBase + 5000, text: '#lc_fb_tied_legacy\nolder tie B', attr: {} }), LAST_CHANGE_FEEDBACK_SECRET),
    })

    // 4. Nested parent + child item for shortened header name and monospace markup verification
    const NESTED_PARENT = '#lc_fb_proj'
    const NESTED_CHILD = '#lc_fb_proj/sub/item'
    await page.evaluate(t => void window._create(t), `${NESTED_PARENT}\nProject parent`)
    await saved()
    const nestedParentId = (await savedId(page, NESTED_PARENT))!
    await expect.poll(() => historyCount(nestedParentId), { timeout: 15_000 }).toBe(1)
    const NESTED_V1 = [
      NESTED_CHILD,
      '<!-- review marker -->',
      `- old note on ${NESTED_PARENT} and #_lc_fb_proj`,
      '- see [release notes](https://example.test/old) or https://example.test/prev',
      '```js',
      'const count = 1',
      '```',
      "- kept macro <<'ok'>> and \\<<agent('vault')>>",
      '1. old ordered step',
      '- [ ] xoxo old unchecked task',
      '- [x] xoxo old checked task',
      '> old quoted note',
      '***',
      '![old pic](/external-link.svg)',
    ].join('\n')
    const NESTED_V2 = [
      NESTED_CHILD,
      '<!-- review marker -->',
      `- updated note on ${NESTED_PARENT} and #_lc_fb_proj`,
      '- see [release notes](https://example.test/docs) or https://example.test/status',
      '```js',
      'const count = 42',
      '```',
      "- kept macro <<'ok'>> and \\<<agent('vault')>>",
      // Tag #lc_fb_clean_legacy (not #lc_fb_one) so NESTED_V2's background macro expansion never joins
      // #lc_fb_one's matches mid-step and collapses hideIndex before the 375 px <hr> width check
      '1. new ordered step with [[https://example.test/wiki|wiki prose #lc_fb_clean_legacy]] and [[docs/bare_wiki]] and `[[docs/code_wiki|in code]]`',
      '- [ ] xoxo new unchecked task',
      '- [x] xoxo new checked task',
      '- [ ] xoxo wrapped unchecked line carrying enough lower-case words to wrap onto a second line cleanly even inside a wide desktop column with plenty of horizontal room across a full twelve-eighty window width here',
      '- [x] xoxo wrapped checked line carrying enough lower-case words to wrap onto a second line cleanly even inside a wide desktop column with plenty of horizontal room across a full twelve-eighty window width here',
      '> new quoted note',
      '---',
      '![new pic](/external-link.svg)',
    ].join('\n')
    await page.evaluate(t => void window._create(t), NESTED_V1)
    await saved()
    const nestedChildId = (await savedId(page, NESTED_CHILD))!
    await expect.poll(() => historyCount(nestedChildId), { timeout: 15_000 }).toBe(1)
    await page.evaluate(([lbl, t]) => void window._item(lbl)!.write(t, ''), [NESTED_CHILD, NESTED_V2])
    await saved()
    await expect.poll(() => historyCount(nestedChildId), { timeout: 15_000 }).toBe(2)

    const itemSessionId = (name: string) => page.evaluate(n => window._item(n, true)?.id ?? null, name)
    const oneDomId = (await itemSessionId('#lc_fb_one'))!
    const ruleDomId = (await itemSessionId('#lc_fb_rule'))!
    const leadFoldDomId = (await itemSessionId('#lc_fb_lead_fold'))!
    const fbHostileDomId = (await itemSessionId('#lc_fb_hostile'))!
    const longDomId = (await itemSessionId(LONG_LABEL))!
    const cleanLegDomId = (await itemSessionId('#lc_fb_clean_legacy'))!
    const tiedLegDomId = (await itemSessionId('#lc_fb_tied_legacy'))!
    const nestedDomId = (await itemSessionId(NESTED_CHILD))!
    const oneBox = page.locator(`#super-container-${oneDomId}`)
    const ruleBox = page.locator(`#super-container-${ruleDomId}`)
    const leadFoldBox = page.locator(`#super-container-${leadFoldDomId}`)
    const fbHostileBox = page.locator(`#super-container-${fbHostileDomId}`)
    const longBox = page.locator(`#super-container-${longDomId}`)
    const cleanLegBox = page.locator(`#super-container-${cleanLegDomId}`)
    const tiedLegBox = page.locator(`#super-container-${tiedLegDomId}`)
    const nestedBox = page.locator(`#super-container-${nestedDomId}`)
    const boxNow = () => page.evaluate(() => ((window as any).MindBox.get() as string).trim())
    const selectItem = async (name: string) => {
      await userSet(page, name)
      await expect.poll(boxNow, { message: `selected ${name}`, timeout: 5_000 }).toBe(name)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    }
    const expectedOneUrl = `https://github.com/e2e-owner/e2e-repo/commits/master/items/${oneId}.md`
    const shotsDir = process.env.LAST_CHANGE_SHOTS_DIR || resolve('../../tmp/shots')
    const saveShots = !!process.env.LAST_CHANGE_SHOTS_DIR || existsSync(shotsDir)
    const clipCard = async (box: typeof oneBox, file: string) => {
      if (!saveShots) return
      mkdirSync(shotsDir, { recursive: true })
      await box.scrollIntoViewIfNeeded()
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      const rect = await box.boundingBox()
      if (rect && rect.width > 0 && rect.height > 0) {
        await page.screenshot({
          path: resolve(shotsDir, file),
          clip: {
            x: Math.max(0, Math.floor(rect.x)),
            y: Math.max(0, Math.floor(rect.y)),
            width: Math.min(Math.ceil(rect.width), page.viewportSize()!.width - Math.max(0, Math.floor(rect.x))),
            height: Math.min(Math.ceil(rect.height), page.viewportSize()!.height - Math.max(0, Math.floor(rect.y))),
          },
        })
      }
    }

    await test.step('Shift+h works with view off, then h opens view with name tag, history glyph, plain macro, no strike-through', async () => {
      await selectItem('#lc_fb_one')
      await expect(oneBox.locator('.item > .content'), '#lc_fb_one draws itself before toggle').toBeVisible({ timeout: 5_000 })
      await expect(page.locator('.todoer-bin-buttons > button.history'), 'todoer bin buttons wired before Shift+h').toBeVisible({ timeout: 5_000 })

      // Shift+h while view is OFF opens the exact history URL
      await page.keyboard.press('Shift+KeyH')
      await expect
        .poll(() => page.evaluate(() => (window as any).__lc_fb_opened), { timeout: 5_000 })
        .toEqual([[expectedOneUrl, '_blank', 'noopener,noreferrer']])
      await expect(oneBox.locator('.last-change-view'), 'Shift+h does not toggle in-place view').toHaveCount(0)

      // Shift+d does not steal another shifted row key
      await page.keyboard.press('Shift+KeyD')
      expect(await boxNow()).toBe('#lc_fb_one')

      // Toggle last-change view ON
      await page.keyboard.press('h')
      await expect(oneBox.locator('.last-change-view .lc-body'), '#lc_fb_one enters change view').toBeVisible({ timeout: 10_000 })

      // Point 5: header name tag visible with normal green selected styling and horizontal separation
      const headerLabel = oneBox.locator('.lc-header mark.label')
      await expect(headerLabel, 'item name tag is visible in header first line').toBeVisible()
      await expect(headerLabel, 'item name tag shows label without #').toHaveText('lc_fb_one')
      const headerMetrics = await oneBox.evaluate(root => {
        const mark = root.querySelector('.lc-header mark.label') as HTMLElement
        const title = root.querySelector('.lc-header .lc-title') as HTMLElement
        const link = root.querySelector('.lc-header a.lc-github') as HTMLAnchorElement
        const svg = link.querySelector('svg.lc-ext') as SVGSVGElement
        const ms = getComputedStyle(mark)
        const ls = getComputedStyle(link)
        const ss = getComputedStyle(svg)
        const mr = mark.getBoundingClientRect()
        const tr = title.getBoundingClientRect()
        const sr = svg.getBoundingClientRect()
        return {
          classes: [...mark.classList],
          markBg: ms.backgroundColor,
          markWeight: Number(ms.fontWeight),
          gapToTitle: tr.left - mr.right,
          sameRow: Math.abs((mr.top + mr.bottom) / 2 - (tr.top + tr.bottom) / 2) < 6,
          linkText: link.textContent,
          linkHref: link.getAttribute('href'),
          linkColor: ls.color,
          svgColor: ss.color,
          svgFilter: ss.filter,
          svgW: sr.width,
          svgH: sr.height,
        }
      })
      expect(headerMetrics.classes).toEqual(expect.arrayContaining(['label', 'unique', 'selected']))
      expect(headerMetrics.markBg, 'selected header name tag has green background (#9f9)').toBe('rgb(153, 255, 153)')
      expect(headerMetrics.markWeight, 'unique header name tag is bold').toBeGreaterThanOrEqual(700)
      expect(headerMetrics.sameRow, 'name tag stands on the first line with Last change').toBe(true)
      expect(headerMetrics.gapToTitle, 'name tag has visible horizontal space before Last change').toBeGreaterThanOrEqual(12)

      // Point 3 (updated): glyph-only history button sharing the blue link color
      await expect(oneBox.locator('.lc-header a.lc-github'), 'history button is visible').toBeVisible()
      await expect(oneBox.locator('.lc-header a.lc-github svg.lc-ext'), 'external-link glyph is visible inside button').toBeVisible()
      expect(headerMetrics.linkText).toBe('')
      expect(headerMetrics.linkHref).toBe(expectedOneUrl)
      expect(headerMetrics.linkColor).toBe('rgb(119, 153, 238)')
      expect(headerMetrics.svgColor).toBe(headerMetrics.linkColor)
      expect(headerMetrics.svgW).toBeGreaterThan(8)
      expect(headerMetrics.svgH).toBeGreaterThan(8)

      // Point 4: Shift+h while view is ON opens the exact same href and leaves view ON
      await page.keyboard.press('Shift+KeyH')
      await expect
        .poll(() => page.evaluate(() => (window as any).__lc_fb_opened.length), { timeout: 5_000 })
        .toBe(2)
      expect(await page.evaluate(() => (window as any).__lc_fb_opened[1][0])).toBe(headerMetrics.linkHref)
      await expect(oneBox.locator('.last-change-view .lc-body'), 'Shift+h keeps change view open').toBeVisible()

      // Point 2: escaped macro renders as plain `<<user>>` with no lc-html or lc-code around it
      const macroLine = oneBox.locator('.lc-line.lc-added').filter({ hasText: '<<user>>' })
      await expect(macroLine, 'added line with escaped macro is visible as <<user>>').toBeVisible()
      const macroAudit = await macroLine.evaluate(el => ({
        text: el.querySelector('.lc-text')?.textContent ?? '',
        lcHtml: el.querySelectorAll('.lc-html').length,
        codeTexts: [...el.querySelectorAll('.lc-code')].map(c => c.textContent),
      }))
      expect(macroAudit.text).toContain('with <<user>> escaped and inline code')
      expect(macroAudit.text).not.toContain('\\<<user>>')
      expect(macroAudit.lcHtml, 'no lc-html styling around macro brackets').toBe(0)
      expect(macroAudit.codeTexts, 'only real backtick code gets inline-code style').toEqual(['inline'])

      // Point 10: removed line keeps red background and has NO strike-through
      const removedLine = oneBox.locator('.lc-line.lc-removed').filter({ hasText: 'old removed step with strike check' })
      await expect(removedLine, 'removed line is visible').toBeVisible()
      const removedStyle = await removedLine.evaluate(el => ({
        bg: getComputedStyle(el).backgroundColor,
        deco: getComputedStyle(el.querySelector('.lc-text') as HTMLElement).textDecorationLine,
      }))
      expect(removedStyle.bg).toContain('224, 82, 82')
      expect(removedStyle.deco, 'removed line has no strike-through').toBe('none')

      // Full-width separator lines: header rule and fold rules match a regular item's `<hr>` box
      // drawn right beside it in #lc_fb_rule (edge-to-edge across the item's inner width)
      const showMore = page.locator('.toggle.show').first()
      if ((await showMore.count()) > 0) await showMore.click()
      await expect(ruleBox.locator('.item > .content hr'), 'reference <hr> item drawn beside #lc_fb_one').toBeVisible({ timeout: 5_000 })
      const fullWidthDesktop = await page.evaluate(
        ([oid, rid]) => {
          const oneItem = document.querySelector(`#super-container-${oid} .last-change-item`) as HTMLElement
          const header = oneItem.querySelector('.lc-header') as HTMLElement
          const fold = oneItem.querySelector('button.lc-fold') as HTMLElement
          const ruleItem = document.querySelector(`#super-container-${rid} .item`) as HTMLElement
          const hr = ruleItem.querySelector('.content hr') as HTMLElement
          const oneR = oneItem.getBoundingClientRect()
          const hdrR = header.getBoundingClientRect()
          const foldR = fold.getBoundingClientRect()
          const hrR = hr.getBoundingClientRect()
          return {
            headerLeftDiff: Math.abs(hdrR.left - hrR.left),
            headerRightDiff: Math.abs(hdrR.right - hrR.right),
            headerWidthDiff: Math.abs(hdrR.width - hrR.width),
            foldLeftDiff: Math.abs(foldR.left - hrR.left),
            foldRightDiff: Math.abs(foldR.right - hrR.right),
            foldWidthDiff: Math.abs(foldR.width - hrR.width),
            headerMatchesItem: Math.abs(hdrR.width - oneR.width),
            foldMatchesItem: Math.abs(foldR.width - oneR.width),
            noOverflow: oneItem.scrollWidth <= oneItem.clientWidth + 1,
          }
        },
        [oneDomId, ruleDomId],
      )
      expect(fullWidthDesktop.headerLeftDiff, 'header border starts at same left edge as regular <hr>').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.headerRightDiff, 'header border ends at same right edge as regular <hr>').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.headerWidthDiff, 'header border spans same width as regular <hr>').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.foldLeftDiff, 'fold border starts at same left edge as regular <hr>').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.foldRightDiff, 'fold border ends at same right edge as regular <hr>').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.foldWidthDiff, 'fold border spans same width as regular <hr>').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.headerMatchesItem, 'header spans full item inner width').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.foldMatchesItem, 'fold spans full item inner width').toBeLessThanOrEqual(1)
      expect(fullWidthDesktop.noOverflow, 'full-width lines do not cause horizontal overflow').toBe(true)

      await clipCard(oneBox, 'dfe_dark_folded.png')
    })

    await test.step('Point 7: click and keyboard open/collapse fold in place, keeping hostile lines strictly inert', async () => {
      const foldBtn = oneBox.locator('button.lc-fold[data-lc-fold="0"]')
      await expect(foldBtn, 'closed fold button is visible').toBeVisible()
      await expect(foldBtn).toHaveText('5 unchanged lines')
      await expect(foldBtn).toHaveAttribute('aria-expanded', 'false')
      await expect(oneBox.locator('.lc-line').filter({ hasText: 'folded safe line A' })).toHaveCount(0)

      // Click opens the fold in place without opening the editor
      await foldBtn.click()
      await expect(oneBox.locator('textarea'), 'clicking fold does not open editor').toHaveCount(0)
      await expect(foldBtn).toHaveText('Hide 5 unchanged lines')
      await expect(foldBtn).toHaveAttribute('aria-expanded', 'true')
      await expect(oneBox.locator('.lc-line.lc-unfolded').filter({ hasText: 'folded safe line A' }), 'unfolded line A becomes visible').toBeVisible()
      await expect(oneBox.locator('.lc-line.lc-unfolded').filter({ hasText: 'folded detail line 2' }), 'unfolded middle line becomes visible').toBeVisible()

      // Light theme (/_invert) check: inline SVG and blue border stay readable
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 })
        .toContain('invert(1)')
      await expect(oneBox.locator('.lc-header a.lc-github svg.lc-ext')).toBeVisible()
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 })
        .toBe('none')

      // Keyboard toggle: Space collapses, Enter re-opens, click collapses (editor never opens)
      await foldBtn.focus()
      await page.keyboard.press('Space')
      await expect(foldBtn).toHaveAttribute('aria-expanded', 'false')
      await expect(oneBox.locator('.lc-line.lc-unfolded')).toHaveCount(0)
      await expect(oneBox.locator('textarea')).toHaveCount(0)

      await page.keyboard.press('Enter')
      await expect(foldBtn).toHaveAttribute('aria-expanded', 'true')
      await expect(oneBox.locator('.lc-line.lc-unfolded').filter({ hasText: 'folded safe line A' })).toBeVisible()
      await expect(oneBox.locator('textarea')).toHaveCount(0)

      await foldBtn.click()
      await expect(foldBtn).toHaveAttribute('aria-expanded', 'false')
      await expect(oneBox.locator('.lc-line.lc-unfolded')).toHaveCount(0)

      // Full-width check and picture at 375 px phone width (comparing #lc_fb_one directly to #lc_fb_rule's <hr>)
      await page.setViewportSize({ width: 375, height: 812 })
      await page.evaluate(() => (window as any)._update_dom())
      await expect
        .poll(
          () =>
            page.evaluate(
              ([oid, rid]) => {
                const oneItem = document.querySelector(`#super-container-${oid} .last-change-item`) as HTMLElement
                const header = oneItem.querySelector('.lc-header') as HTMLElement
                const fold = oneItem.querySelector('button.lc-fold') as HTMLElement
                const hr = document.querySelector(`#super-container-${rid} .item .content hr`) as HTMLElement
                const hdrR = header.getBoundingClientRect()
                const foldR = fold.getBoundingClientRect()
                const hrR = hr.getBoundingClientRect()
                return (
                  Math.abs(hdrR.left - hrR.left) <= 1 &&
                  Math.abs(hdrR.right - hrR.right) <= 1 &&
                  Math.abs(foldR.left - hrR.left) <= 1 &&
                  Math.abs(foldR.right - hrR.right) <= 1 &&
                  oneItem.scrollWidth <= oneItem.clientWidth + 1
                )
              },
              [oneDomId, ruleDomId],
            ),
          { message: 'header and fold lines match regular <hr> width at 375 px phone width without overflow', timeout: 5_000 },
        )
        .toBe(true)
      await clipCard(oneBox, 'dfe_phone.png')
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate(() => (window as any)._update_dom())

      // Leading fold: body begins with unchanged lines -> strictly ONE line between header and fold
      // (no doubled border), flush below header, both closed and opened
      await selectItem('#lc_fb_lead_fold')
      const leadFoldBtn = leadFoldBox.locator('.lc-body > button.lc-fold:first-child')
      await expect(leadFoldBtn, 'body begins with leading fold button').toBeVisible({ timeout: 10_000 })
      await expect(leadFoldBtn).toHaveText('6 unchanged lines')
      const leadClosedAudit = await leadFoldBox.evaluate(root => {
        const item = root.querySelector('.last-change-item') as HTMLElement
        const header = root.querySelector('.lc-header') as HTMLElement
        const fold = root.querySelector('.lc-body > button.lc-fold:first-child') as HTMLElement
        const hs = getComputedStyle(header)
        const fs = getComputedStyle(fold)
        const hr = header.getBoundingClientRect()
        const fr = fold.getBoundingClientRect()
        const ir = item.getBoundingClientRect()
        return {
          headerBottomBorder: parseFloat(hs.borderBottomWidth),
          headerBottomStyle: hs.borderBottomStyle,
          foldTopBorder: parseFloat(fs.borderTopWidth),
          foldTopStyle: fs.borderTopStyle,
          foldBottomBorder: parseFloat(fs.borderBottomWidth),
          gapBetween: Math.abs(fr.top - hr.bottom),
          foldFullWidth: Math.abs(fr.width - ir.width),
          headerFullWidth: Math.abs(hr.width - ir.width),
        }
      })
      expect(leadClosedAudit.headerBottomBorder, 'header omits bottom border').toBe(0)
      expect(leadClosedAudit.headerBottomStyle, 'header bottom border style is none').toBe('none')
      expect(leadClosedAudit.foldTopBorder, 'first-child fold draws its dotted top line under the header, which has no line').toBe(1)
      expect(leadClosedAudit.foldTopStyle, 'first-child fold top line is dashed').toBe('dashed')
      expect(leadClosedAudit.foldBottomBorder, 'first-child fold keeps its bottom line').toBe(1)
      expect(leadClosedAudit.gapBetween, 'first-child fold sits flush under header line with no gap').toBeLessThanOrEqual(1)
      expect(leadClosedAudit.foldFullWidth, 'leading fold spans full item inner width').toBeLessThanOrEqual(1)
      expect(leadClosedAudit.headerFullWidth, 'leading-fold header spans full item inner width').toBeLessThanOrEqual(1)
      await clipCard(leadFoldBox, 'dfe_lead_fold_closed.png')

      // Opened leading fold keeps its top line, flush hide control, and visible unfolded lines
      await leadFoldBtn.click()
      await expect(leadFoldBtn).toHaveText('Hide 6 unchanged lines')
      await expect(leadFoldBox.locator('.lc-line.lc-unfolded').filter({ hasText: 'lead unchanged 1' })).toBeVisible()
      const leadOpenAudit = await leadFoldBox.evaluate(root => {
        const header = root.querySelector('.lc-header') as HTMLElement
        const fold = root.querySelector('.lc-body > button.lc-fold:first-child') as HTMLElement
        return {
          foldTopBorder: parseFloat(getComputedStyle(fold).borderTopWidth),
          foldBottomBorder: parseFloat(getComputedStyle(fold).borderBottomWidth),
          gapBetween: Math.abs(fold.getBoundingClientRect().top - header.getBoundingClientRect().bottom),
        }
      })
      expect(leadOpenAudit.foldTopBorder, 'opened leading fold keeps its dotted top line').toBe(1)
      expect(leadOpenAudit.foldBottomBorder, 'opened leading fold keeps bottom divider above lines').toBe(1)
      expect(leadOpenAudit.gapBetween, 'opened leading fold stays flush under header line').toBeLessThanOrEqual(1)
      await clipCard(leadFoldBox, 'dfe_lead_fold_open.png')
    })

    await test.step('Point 5 phone ellipsis and Point 6 legacy uncertain rule', async () => {
      await selectItem(LONG_LABEL)
      await expect(longBox.locator('.last-change-view .lc-body'), 'long-label item enters change view').toBeVisible({ timeout: 10_000 })
      await page.setViewportSize({ width: 375, height: 812 })
      await page.evaluate(() => (window as any)._update_dom())
      await expect
        .poll(
          () =>
            longBox.evaluate(root => {
              const item = root.querySelector('.last-change-item') as HTMLElement
              const mark = root.querySelector('.lc-header mark.label') as HTMLElement
              const closeBtn = root.querySelector('.lc-close')!.getBoundingClientRect()
              const menu = root.querySelector('.item-menu')!.getBoundingClientRect()
              return {
                fitsWidth: item.scrollWidth <= item.clientWidth + 1,
                closeClearsMenu: closeBtn.right <= menu.left + 1 || closeBtn.top >= menu.bottom - 1,
                ellipsized: mark.scrollWidth > mark.clientWidth && getComputedStyle(mark).textOverflow === 'ellipsis',
              }
            }),
          { message: 'long name tag truncates with ellipsis at 375 px without overflow or menu collision', timeout: 5_000 },
        )
        .toEqual({ fitsWidth: true, closeClearsMenu: true, ellipsized: true })
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate(() => (window as any)._update_dom())

      // Point 6: distinct-time unstamped legacy copies show NO uncertain note and show dim unknown-time phrase
      await selectItem('#lc_fb_clean_legacy')
      await expect(cleanLegBox.locator('.lc-line.lc-removed').filter({ hasText: 'older clean legacy' })).toBeVisible({ timeout: 10_000 })
      await expect(cleanLegBox.locator('.lc-uncertain'), 'distinct-time legacy hit shows no uncertain note').toHaveCount(0)
      const unknownWhen = cleanLegBox.locator('.lc-header .lc-when.lc-when-unknown')
      await expect(unknownWhen, 'copy without stored time shows unknown-time phrase').toBeVisible()
      await expect(unknownWhen).toHaveText('save time unknown')
      await expect(unknownWhen).toHaveAttribute(
        'title',
        'The save time of the earlier version is unavailable for this comparison.',
      )
      const unknownContrast = await unknownWhen.evaluate(el => {
        const parseRgb = (s: string) => {
          const m = s.match(/[\d.]+/g)
          return m ? m.slice(0, 3).map(Number) : [0, 0, 0]
        }
        const lum = (rgb: number[]) => {
          const lin = rgb.map(v => {
            const c = v / 255
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
        }
        const ratio = (a: number[], b: number[]) => {
          const la = lum(a)
          const lb = lum(b)
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
        }
        const fg = parseRgb(getComputedStyle(el).color)
        const bg = [17, 17, 17]
        return {
          dark: ratio(fg, bg),
          light: ratio(fg.map(c => 255 - c), bg.map(c => 255 - c)),
        }
      })
      expect(unknownContrast.dark, 'unknown-time header meets >= 4.5:1 contrast in dark theme').toBeGreaterThanOrEqual(4.5)
      expect(unknownContrast.light, 'unknown-time header meets >= 4.5:1 contrast in light theme').toBeGreaterThanOrEqual(4.5)

      // Point 6: tied third-text unstamped legacy copies DO show the uncertain note and omit unknown-time phrase
      await selectItem('#lc_fb_tied_legacy')
      await expect(tiedLegBox.locator('.lc-line.lc-added').filter({ hasText: 'current tied legacy' })).toBeVisible({ timeout: 10_000 })
      await expect(tiedLegBox.locator('.lc-uncertain'), 'tied third-text legacy hit shows uncertain note').toBeVisible()
      await expect(tiedLegBox.locator('.lc-header .lc-when'), 'uncertain legacy hit omits unknown-time phrase').toHaveCount(0)

      // Hostile folded stretch: populated ONLY while #lc_fb_hostile is already in change view, then
      // opened by click and verified strictly inert, then restored before turning change view off
      await selectItem('#lc_fb_hostile')
      await expect(fbHostileBox.locator('.last-change-view'), '#lc_fb_hostile enters change view').toBeVisible({ timeout: 10_000 })
      const HOSTILE_FOLD_SHARED = [
        '- ctx 1',
        '- ctx 2',
        '- folded <script>window.__lc_fb_pwn=1</script>',
        '- folded <img src="https://evil.example/fb.png" onerror="window.__lc_fb_pwn=2">',
        '- folded \\<<window.__lc_fb_pwn=3>> and plain <b>tag</b>',
        '- ctx 3',
        '- ctx 4',
      ]
      const HOSTILE_FOLD_V1 = ['#lc_fb_hostile', '- old head', ...HOSTILE_FOLD_SHARED, '- old tail'].join('\n')
      const HOSTILE_FOLD_V2 = ['#lc_fb_hostile', '- new head', ...HOSTILE_FOLD_SHARED, '- new tail'].join('\n')
      const nowH = Date.now()
      await db.collection('history').add({
        item: fbHostileId,
        user: LAST_CHANGE_FEEDBACK_USER.uid,
        time: nowH + 1000,
        saved_at: new Date(nowH + 1000),
        cipher: await encryptWithSecret(JSON.stringify({ time: nowH + 1000, text: HOSTILE_FOLD_V1, attr: {} }), LAST_CHANGE_FEEDBACK_SECRET),
      })
      await rewriteText(fbHostileId, () => HOSTILE_FOLD_V2, LAST_CHANGE_FEEDBACK_SECRET)
      const hostileFoldBtn = fbHostileBox.locator('button.lc-fold[data-lc-fold="0"]')
      await expect(hostileFoldBtn, 'hostile item fold button is visible').toBeVisible({ timeout: 15_000 })
      await expect(fbHostileBox.locator('.lc-body'), 'folded hostile script absent before open').not.toContainText('window.__lc_fb_pwn=1')
      await hostileFoldBtn.click()
      await expect(
        fbHostileBox.locator('.lc-line.lc-unfolded').filter({ hasText: '<script>window.__lc_fb_pwn=1</script>' }),
        'hostile script inside opened fold renders verbatim as text',
      ).toBeVisible()
      await expect(
        fbHostileBox.locator('.lc-line.lc-unfolded').filter({ hasText: '<<window.__lc_fb_pwn=3>> and plain <b>tag</b>' }),
        'escaped macro and inline tag inside opened fold render as plain text',
      ).toBeVisible()
      const foldSafety = await fbHostileBox.evaluate(root => ({
        pwn: (window as any).__lc_fb_pwn,
        liveHostile: root.querySelector('.lc-body')!.querySelectorAll('script, img, a, b, .lc-html').length,
      }))
      expect(foldSafety.pwn, 'hostile folded lines executed nothing').toBe(0)
      expect(foldSafety.liveHostile, 'opened fold body contains zero live HTML/scripts/images/lc-html').toBe(0)
      await rewriteText(fbHostileId, () => '#lc_fb_hostile\ncleaned up', LAST_CHANGE_FEEDBACK_SECRET)
      await expect(fbHostileBox.locator('.lc-line.lc-added').filter({ hasText: 'cleaned up' })).toBeVisible({ timeout: 15_000 })
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
    })

    await test.step('nested selected header name matches item tag, and markup tokens render visible monospace', async () => {
      // With view OFF, read the normal item's own shortened tag text for nested selected item
      await selectItem(NESTED_CHILD)
      const ownLabel = nestedBox.locator('.item > .content mark.label').first()
      await expect(ownLabel, 'normal item tag is visible when change view is off').toBeVisible({ timeout: 5_000 })
      const ownTagText = ((await ownLabel.textContent()) ?? '').trim()
      expect(ownTagText, 'normal nested selected tag is shortened with …/').toBe('…/sub/item')
      await expect(ownLabel).toHaveAttribute('title', NESTED_CHILD)

      // Toggle view ON: header name text must equal the normal item's own tag text, full name in title
      await page.keyboard.press('h')
      await expect(nestedBox.locator('.last-change-view .lc-body'), 'nested item enters change view').toBeVisible({ timeout: 10_000 })
      const hdrLabel = nestedBox.locator('.lc-header mark.label')
      await expect(hdrLabel, 'header name tag is visible').toBeVisible()
      await expect(hdrLabel, 'header name matches normal item shortened tag').toHaveText(ownTagText)
      await expect(hdrLabel, 'header title keeps full label').toHaveAttribute('title', NESTED_CHILD)
      const hdrClasses = await hdrLabel.evaluate(el => [...el.classList])
      expect(hdrClasses).toEqual(expect.arrayContaining(['label', 'unique', 'selected']))

      // Markup tokens in view body are visible and computed as monospace; prose stays non-monospace and inert
      const tagToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: NESTED_PARENT }).first()
      const hiddenTagToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: '#_lc_fb_proj' }).first()
      const commentToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: '<!-- review marker -->' }).first()
      const fenceToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: '```js' }).first()
      const linkAddrToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: '(https://example.test/docs)' }).first()
      const bareUrlToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: 'https://example.test/status' }).first()
      const macroToken = nestedBox.locator('.lc-body .lc-syntax', { hasText: "<<'ok'>>" }).first()
      for (const [desc, loc] of [
        ['tag token', tagToken],
        ['hidden tag token', hiddenTagToken],
        ['comment line', commentToken],
        ['fence line', fenceToken],
        ['link address', linkAddrToken],
        ['bare address', bareUrlToken],
        ['macro token', macroToken],
      ] as const) {
        await expect(loc, `${desc} is visible`).toBeVisible()
        const font = await loc.evaluate(el => getComputedStyle(el).fontFamily)
        expect(font, `${desc} uses monospace font`).toMatch(/monospace/i)
      }

      const bodyAudit = await nestedBox.evaluate(root => {
        const body = root.querySelector('.lc-body') as HTMLElement
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
        let proseNode: Text | null = null
        let node: Node | null
        while ((node = walker.nextNode())) {
          if ((node.nodeValue ?? '').includes('release notes')) {
            proseNode = node as Text
            break
          }
        }
        const proseParent = proseNode?.parentElement ?? null
        const parseRgba = (s: string) => {
          const m = s.match(/[\d.]+/g)
          if (!m) return [0, 0, 0, 1]
          return [Number(m[0]), Number(m[1]), Number(m[2]), m.length >= 4 ? Number(m[3]) : 1]
        }
        const blend = (fg: number[], bg: number[], a: number) => fg.map((c, i) => Math.round(c * a + bg[i] * (1 - a)))
        const lum = (rgb: number[]) => {
          const lin = rgb.map(v => {
            const c = v / 255
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
        }
        const ratio = (a: number[], b: number[]) => {
          const la = lum(a)
          const lb = lum(b)
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
        }
        const remLine = body.querySelector('.lc-line.lc-removed') as HTMLElement | null
        const remSyn = remLine?.querySelector('.lc-syntax') as HTMLElement | null
        let remSyntaxDark = 0
        let remSyntaxLight = 0
        if (remLine && remSyn) {
          const cardBg = [17, 17, 17]
          const lineBgRaw = parseRgba(getComputedStyle(remLine).backgroundColor)
          const lineBg = blend(lineBgRaw.slice(0, 3), cardBg, lineBgRaw[3])
          const synFg = parseRgba(getComputedStyle(remSyn).color).slice(0, 3)
          const synOp = Number(getComputedStyle(remSyn).opacity)
          const comp = blend(synFg, lineBg, synOp)
          remSyntaxDark = ratio(comp, lineBg)
          remSyntaxLight = ratio(comp.map(c => 255 - c), lineBg.map(c => 255 - c))
        }
        return {
          proseFound: !!proseNode,
          proseInSyntax: !!proseParent?.closest('.lc-syntax'),
          proseFont: proseParent ? getComputedStyle(proseParent).fontFamily : '',
          remSyntaxDark,
          remSyntaxLight,
          liveInteractive: body.querySelectorAll('a, mark, img, script').length,
          codeLines: body.querySelectorAll('.lc-code-line').length,
        }
      })
      expect(bodyAudit.proseFound, 'link prose text node "release notes" is present in diff body').toBe(true)
      expect(bodyAudit.proseInSyntax, 'link prose text node is not inside .lc-syntax').toBe(false)
      expect(bodyAudit.proseFont.length, 'prose parent has non-empty computed fontFamily').toBeGreaterThan(0)
      expect(bodyAudit.proseFont, 'prose / link text stays non-monospace').not.toMatch(/monospace/i)
      expect(bodyAudit.remSyntaxDark, 'removed-line syntax meets >= 4.5:1 contrast in dark theme').toBeGreaterThanOrEqual(4.5)
      expect(bodyAudit.remSyntaxLight, 'removed-line syntax meets >= 4.5:1 contrast in light theme').toBeGreaterThanOrEqual(4.5)
      expect(bodyAudit.liveInteractive, 'change body contains zero live links, marks, images, or scripts').toBe(0)
      expect(bodyAudit.codeLines, 'fenced code lines stay lc-code-line').toBeGreaterThanOrEqual(2)

      // Exercise live prefix/context shortening on the SAME mounted header mark (Item.svelte owns live updates)
      await selectItem(`#lc_fb_proj/sub id:${nestedChildId}`)
      await expect(hdrLabel, 'prefix-matching query shortens header name to …/item').toHaveText('…/item', { timeout: 5_000 })
      await expect(hdrLabel).toHaveAttribute('title', NESTED_CHILD)
      expect(await hdrLabel.evaluate(el => el.classList.contains('selected'))).toBe(false)
      await hdrLabel.evaluate(el => {
        ;(el as any).__same_hdr_mark = true
      })

      await selectItem(`id:${nestedChildId}`)
      await expect(hdrLabel, 'non-prefix query restores full display name on same header mark').toHaveText('lc_fb_proj/sub/item', {
        timeout: 5_000,
      })
      expect(
        await hdrLabel.evaluate(el => !!(el as any).__same_hdr_mark),
        'live prefix removal updates the same mounted header mark without remounting',
      ).toBe(true)

      await selectItem(`#lc_fb_proj/sub id:${nestedChildId}`)
      await expect(hdrLabel, 'restoring prefix query shortens same mounted header mark back to …/item').toHaveText('…/item', {
        timeout: 5_000,
      })
      expect(
        await hdrLabel.evaluate(el => !!(el as any).__same_hdr_mark),
        'live prefix restoration updates the same mounted header mark without remounting',
      ).toBe(true)

      await selectItem(NESTED_CHILD)
      await expect(hdrLabel, 're-selecting nested item restores …/sub/item with selected styling').toHaveText('…/sub/item', {
        timeout: 5_000,
      })
      expect(await hdrLabel.evaluate(el => el.classList.contains('selected'))).toBe(true)

      // Round 3 feedback (points 2, 4, 5): no borders, tinted marks visible, double-bracket addresses monospace
      const wikiAddr = nestedBox.locator('.lc-body .lc-syntax', { hasText: '[[https://example.test/wiki|' }).first()
      const wikiBare = nestedBox.locator('.lc-body .lc-syntax', { hasText: '[[docs/bare_wiki]]' }).first()
      const wikiTag = nestedBox.locator('.lc-body .lc-syntax', { hasText: '#lc_fb_clean_legacy' }).first()
      const wikiCode = nestedBox.locator('.lc-body code.lc-code', { hasText: '[[docs/code_wiki|in code]]' }).first()
      for (const [desc, loc] of [
        ['double-bracket address', wikiAddr],
        ['bare double-bracket link', wikiBare],
        ['tag inside double-bracket text', wikiTag],
      ] as const) {
        await expect(loc, `${desc} is visible`).toBeVisible()
        // toHaveCSS, not a style read through a handle: a selection makes the todo list refresh this view, which
        // replaces every node of its body, and a node that has left the page has no computed style (once in a
        // full gate, 2026-12-14)
        await expect(loc, `${desc} uses monospace font`).toHaveCSS('font-family', /monospace/i)
      }
      await expect(wikiCode, 'double-bracket link in inline code stays code').toBeVisible()
      expect(await wikiCode.locator('.lc-syntax').count(), 'inline code holds no lc-syntax').toBe(0)
      const wikiProseFont = await nestedBox.evaluate(root => {
        const body = root.querySelector('.lc-body') as HTMLElement
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
        let n: Node | null
        while ((n = walker.nextNode())) {
          if ((n.nodeValue ?? '').includes('wiki prose')) {
            const p = n.parentElement
            return { inSyntax: !!p?.closest('.lc-syntax'), font: p ? getComputedStyle(p).fontFamily : '' }
          }
        }
        return null
      })
      expect(wikiProseFont, 'double-bracket link prose text node found').not.toBeNull()
      expect(wikiProseFont!.inSyntax, 'double-bracket prose is not inside lc-syntax').toBe(false)
      expect(wikiProseFont!.font, 'double-bracket prose stays non-monospace').not.toMatch(/monospace/i)

      for (const sel of [
        '.lc-line.lc-added .lc-bullet',
        '.lc-line.lc-removed .lc-bullet',
        '.lc-line.lc-added .lc-ol',
        '.lc-line.lc-removed .lc-ol',
        '.lc-line.lc-added .lc-check:not(.checked)',
        '.lc-line.lc-added .lc-check.checked',
        '.lc-line.lc-removed .lc-check:not(.checked)',
        '.lc-line.lc-removed .lc-check.checked',
        '.lc-line.lc-added .lc-quote',
        '.lc-line.lc-removed .lc-quote',
        '.lc-line.lc-added .lc-hr',
        '.lc-line.lc-removed .lc-hr',
        '.lc-line.lc-added .lc-img',
        '.lc-line.lc-removed .lc-img',
      ]) {
        await expect(nestedBox.locator(sel).first(), `${sel} is visible`).toBeVisible()
      }

      const styleAudit = await nestedBox.evaluate(root => {
        const parseColor = (raw: string): [number, number, number, number] => {
          const srgb = raw.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/)
          if (srgb) return [Math.round(+srgb[1] * 255), Math.round(+srgb[2] * 255), Math.round(+srgb[3] * 255), srgb[4] ? +srgb[4] : 1]
          const m = raw.match(/[\d.]+/g)
          return m && m.length >= 3 ? [+m[0], +m[1], +m[2], m.length >= 4 ? +m[3] : 1] : [0, 0, 0, 0]
        }
        const read = (sel: string, prop: 'color' | 'borderTopColor' | 'borderLeftColor' | 'backgroundColor', pseudo?: string) =>
          parseColor(getComputedStyle(root.querySelector(sel) as HTMLElement, pseudo)[prop])
        const hdr = getComputedStyle(root.querySelector('.lc-header') as HTMLElement)
        const addLine = getComputedStyle(root.querySelector('.lc-line.lc-added') as HTMLElement)
        const remLine = getComputedStyle(root.querySelector('.lc-line.lc-removed') as HTMLElement)
        return {
          hdrBottom: [hdr.borderBottomWidth, hdr.borderBottomStyle],
          addLeft: [addLine.borderLeftWidth, addLine.borderLeftStyle],
          remLeft: [remLine.borderLeftWidth, remLine.borderLeftStyle],
          addTickContent: getComputedStyle(root.querySelector('.lc-line.lc-added .lc-check.checked') as HTMLElement, '::after').content,
          remTickContent: getComputedStyle(root.querySelector('.lc-line.lc-removed .lc-check.checked') as HTMLElement, '::after').content,
          keptBullet: read('.lc-line.lc-kept .lc-bullet', 'color'),
          green: [
            ['added bullet', read('.lc-line.lc-added .lc-bullet', 'color')],
            ['added ordered number', read('.lc-line.lc-added .lc-ol', 'color')],
            ['added checked checkbox border', read('.lc-line.lc-added .lc-check.checked', 'borderTopColor')],
            ['added checked checkbox tick ::after', read('.lc-line.lc-added .lc-check.checked', 'color', '::after')],
            ['added unchecked checkbox border', read('.lc-line.lc-added .lc-check:not(.checked)', 'borderTopColor')],
            ['added quote text', read('.lc-line.lc-added .lc-quote', 'color')],
            ['added quote bar', read('.lc-line.lc-added .lc-quote', 'borderLeftColor')],
            ['added rule background', read('.lc-line.lc-added .lc-hr', 'backgroundColor')],
            ['added image label', read('.lc-line.lc-added .lc-img', 'color')],
          ] as Array<[string, [number, number, number, number]]>,
          red: [
            ['removed bullet', read('.lc-line.lc-removed .lc-bullet', 'color')],
            ['removed ordered number', read('.lc-line.lc-removed .lc-ol', 'color')],
            ['removed checked checkbox border', read('.lc-line.lc-removed .lc-check.checked', 'borderTopColor')],
            ['removed checked checkbox tick ::after', read('.lc-line.lc-removed .lc-check.checked', 'color', '::after')],
            ['removed unchecked checkbox border', read('.lc-line.lc-removed .lc-check:not(.checked)', 'borderTopColor')],
            ['removed quote text', read('.lc-line.lc-removed .lc-quote', 'color')],
            ['removed quote bar', read('.lc-line.lc-removed .lc-quote', 'borderLeftColor')],
            ['removed rule background', read('.lc-line.lc-removed .lc-hr', 'backgroundColor')],
            ['removed image label', read('.lc-line.lc-removed .lc-img', 'color')],
          ] as Array<[string, [number, number, number, number]]>,
        }
      })
      expect(styleAudit.hdrBottom, 'header has no bottom border').toEqual(['0px', 'none'])
      expect(styleAudit.addLeft, 'added line has no left border').toEqual(['0px', 'none'])
      expect(styleAudit.remLeft, 'removed line has no left border').toEqual(['0px', 'none'])
      expect(styleAudit.addTickContent, 'added tick ::after rendered').not.toMatch(/^(none|""|)$/)
      expect(styleAudit.remTickContent, 'removed tick ::after rendered').not.toMatch(/^(none|""|)$/)
      for (const [name, rgba] of styleAudit.green) {
        expect(rgba[1] - rgba[0], `${name} is green-dominant over red (${rgba})`).toBeGreaterThanOrEqual(20)
        expect(rgba[1] - rgba[2], `${name} is green-dominant over blue (${rgba})`).toBeGreaterThanOrEqual(15)
        expect(rgba[3], `${name} alpha visible`).toBeGreaterThanOrEqual(0.35)
      }
      for (const [name, rgba] of styleAudit.red) {
        expect(rgba[0] - rgba[1], `${name} is red-dominant over green (${rgba})`).toBeGreaterThanOrEqual(30)
        expect(rgba[0] - rgba[2], `${name} is red-dominant over blue (${rgba})`).toBeGreaterThanOrEqual(30)
        expect(rgba[3], `${name} alpha visible`).toBeGreaterThanOrEqual(0.35)
      }
      expect(Math.abs(styleAudit.keptBullet[0] - styleAudit.keptBullet[1]), 'kept bullet stays neutral').toBeLessThanOrEqual(2)

      // Round 3 feedback (point 3): compare checkbox rectangles across states/widths + one ink measurement
      const readDiffCheckRects = () =>
        nestedBox.evaluate(root =>
          [...root.querySelectorAll('.lc-line.lc-added:has(.lc-check)')].map(el => {
            const box = el.querySelector('.lc-check') as HTMLElement
            const textEl = el.querySelector('.lc-text') as HTMLElement
            const tn = [...textEl.childNodes].find(n => n.nodeType === 3 && (n.nodeValue ?? '').includes('xoxo'))!
            const pos = tn.nodeValue!.indexOf('xoxo')
            const r = document.createRange()
            r.setStart(tn, pos)
            r.setEnd(tn, pos + 4)
            const br = box.getBoundingClientRect()
            const tr = r.getBoundingClientRect()
            return {
              checked: box.classList.contains('checked'),
              wrapped: textEl.getBoundingClientRect().height > 30,
              rel: br.top + br.height / 2 - (tr.top + tr.height / 2),
            }
          }),
        )
      const desktopRects = await readDiffCheckRects()
      expect(desktopRects.length, 'desktop: 4 added checkbox lines').toBe(4)
      expect(desktopRects.some(o => o.wrapped), 'desktop: includes wrapped checkbox lines').toBe(true)
      for (const wrapped of [false, true]) {
        const u = desktopRects.find(o => !o.checked && o.wrapped === wrapped)!
        const c = desktopRects.find(o => o.checked && o.wrapped === wrapped)!
        expect(Math.abs(c.rel - u.rel), `desktop wrap=${wrapped} checked vs unchecked delta`).toBeLessThanOrEqual(0.25)
      }

      // One representative desktop ink check for absolute offset vs inked lower-case xoxo middle
      const repRow = nestedBox.locator('.lc-line.lc-added:has(.lc-check:not(.checked))').first()
      await repRow.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      const repGeom = await repRow.evaluate(el => {
        const box = el.querySelector('.lc-check') as HTMLElement
        const textEl = el.querySelector('.lc-text') as HTMLElement
        const tn = [...textEl.childNodes].find(n => n.nodeType === 3 && (n.nodeValue ?? '').includes('xoxo'))!
        const pos = tn.nodeValue!.indexOf('xoxo')
        const r = document.createRange()
        r.setStart(tn, pos)
        r.setEnd(tn, pos + 4)
        const br = box.getBoundingClientRect()
        const tr = r.getBoundingClientRect()
        return {
          boxMid: br.top + br.height / 2,
          clip: { x: Math.floor(tr.left), y: Math.floor(tr.top), width: Math.ceil(tr.width), height: Math.ceil(tr.height) },
        }
      })
      const repB64 = (await page.screenshot({ clip: repGeom.clip })).toString('base64')
      const repInkMid = await page.evaluate(
        async ({ b64, clip }) => {
          const img = new Image()
          img.src = 'data:image/png;base64,' + b64
          await img.decode()
          const c = document.createElement('canvas')
          c.width = img.width
          c.height = img.height
          const ctx = c.getContext('2d')!
          ctx.drawImage(img, 0, 0)
          const d = ctx.getImageData(0, 0, img.width, img.height).data
          let minG = 255
          let bg = [24, 45, 30]
          for (let k = 0; k < d.length; k += 4) {
            if (d[k + 1] < minG) {
              minG = d[k + 1]
              bg = [d[k], d[k + 1], d[k + 2]]
            }
          }
          const rm = Array.from({ length: img.height }, (_, y) => {
            let m = 0
            for (let x = 0; x < img.width; x++) {
              const k = (y * img.width + x) * 4
              const v = Math.abs(d[k] - bg[0]) + Math.abs(d[k + 1] - bg[1]) + Math.abs(d[k + 2] - bg[2])
              if (v > m) m = v
            }
            return m
          })
          const th = Math.max(40, Math.max(...rm) * 0.25)
          const top = rm.findIndex(v => v >= th)
          let bot = -1
          for (let y = rm.length - 1; y >= 0; y--) {
            if (rm[y] >= th) {
              bot = y
              break
            }
          }
          // image rows to CSS pixels: the screenshot is taller than the clip where the device's pixel scale is not 1
          // (the Safari-engine lane), and equal to it on the regular lane
          return top < 0 ? null : clip.y + ((top + bot + 1) / 2) * (clip.height / img.height)
        },
        { b64: repB64, clip: repGeom.clip },
      )
      expect(repInkMid, 'representative xoxo inked middle').not.toBeNull()
      expect(Math.abs(repGeom.boxMid - repInkMid!), `desktop-1280 representative offset=${(repGeom.boxMid - repInkMid!).toFixed(2)}px within 0.75px`).toBeLessThanOrEqual(0.75)

      await page.setViewportSize({ width: 375, height: 812 })
      await page.evaluate(() => (window as any)._update_dom())
      await expect
        .poll(() => nestedBox.locator('.last-change-view').evaluate(el => getComputedStyle(el).fontSize), { timeout: 5_000 })
        .toBe('14px')
      const phoneRects = await readDiffCheckRects()
      expect(phoneRects.some(o => o.wrapped), 'phone: includes wrapped checkbox lines').toBe(true)
      for (const wrapped of [false, true]) {
        const u = phoneRects.find(o => !o.checked && o.wrapped === wrapped)!
        const c = phoneRects.find(o => o.checked && o.wrapped === wrapped)!
        expect(Math.abs(c.rel - u.rel), `phone wrap=${wrapped} checked vs unchecked delta`).toBeLessThanOrEqual(0.25)
      }
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate(() => (window as any)._update_dom())

      // Round 3 feedback (point 1): header name tag has pointer cursor, inert HTML, and matches item's own tag press
      const hdrMeta = await hdrLabel.evaluate(el => ({
        cursor: getComputedStyle(el).cursor,
        inlineDown: el.getAttribute('onmousedown'),
        inlineClick: el.getAttribute('onclick'),
      }))
      expect(hdrMeta.cursor, 'header name tag uses pointer cursor').toBe('pointer')
      expect(hdrMeta.inlineDown, 'header name tag carries no inline onmousedown attribute').toBeNull()
      expect(hdrMeta.inlineClick, 'header name tag carries no inline onclick attribute').toBeNull()

      const subCenter = async (loc: ReturnType<Page['locator']>, part: string) => {
        await loc.evaluate(el => el.scrollIntoView({ block: 'center' }))
        return await loc.evaluate((el, p) => {
          const tn = el.firstChild
          if (!tn || tn.nodeType !== 3) return null
          const idx = (tn.nodeValue ?? '').indexOf(p)
          if (idx < 0) return null
          const r = document.createRange()
          r.setStart(tn, idx)
          r.setEnd(tn, idx + p.length)
          const rect = r.getBoundingClientRect()
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        }, part)
      }

      // Turn view off: compare desktop diff checkbox offsets against the normal item's own checkboxes, then test own tag press
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
      const normRel = await nestedBox.evaluate(root => {
        const input = root.querySelector('.item > .content input[type="checkbox"]') as HTMLElement
        const li = input.closest('li')!
        const w = document.createTreeWalker(li, NodeFilter.SHOW_TEXT)
        let tn: Node | null
        while ((tn = w.nextNode())) if ((tn.nodeValue ?? '').includes('xoxo')) break
        const pos = tn!.nodeValue!.indexOf('xoxo')
        const r = document.createRange()
        r.setStart(tn!, pos)
        r.setEnd(tn!, pos + 4)
        const br = input.getBoundingClientRect()
        const tr = r.getBoundingClientRect()
        return br.top + br.height / 2 - (tr.top + tr.height / 2)
      })
      for (const o of desktopRects) {
        expect(Math.abs(o.rel - normRel), `desktop chk=${o.checked} wrap=${o.wrapped} matches normal checkbox (16px vs 17px range)`).toBeLessThanOrEqual(1)
      }
      const ownSubPt = (await subCenter(ownLabel, 'sub'))!
      expect(ownSubPt, 'normal tag sub component box').not.toBeNull()
      await page.mouse.click(ownSubPt.x, ownSubPt.y)
      await expect.poll(boxNow, { timeout: 5_000 }).toBe('#lc_fb_proj/sub')
      const expectedPrefixQuery = await boxNow()

      // Now re-select NESTED_CHILD, open change view, and press `sub` on the header mark.label
      await selectItem(NESTED_CHILD)
      await page.keyboard.press('h')
      await expect(hdrLabel).toHaveText('…/sub/item', { timeout: 5_000 })
      const hdrSubPt = (await subCenter(hdrLabel, 'sub'))!
      expect(hdrSubPt, 'header tag sub component box').not.toBeNull()
      await page.mouse.click(hdrSubPt.x, hdrSubPt.y)
      await expect.poll(boxNow, { message: 'header tag prefix click matches own tag', timeout: 5_000 }).toBe(expectedPrefixQuery)
      await expect(nestedBox.locator('textarea'), 'header tag prefix click opens no editor').toHaveCount(0)

      // Pressing the selected final component `item` toggles/clears the query, matching the normal item's own tag
      await selectItem(NESTED_CHILD)
      await expect(hdrLabel).toHaveText('…/sub/item', { timeout: 5_000 })
      const hdrEndPt = (await subCenter(hdrLabel, 'item'))!
      expect(hdrEndPt, 'header tag final component box').not.toBeNull()
      await page.mouse.click(hdrEndPt.x, hdrEndPt.y)
      await expect.poll(boxNow, { message: 'header tag full click clears selected query', timeout: 5_000 }).toBe('')
      await expect(nestedBox.locator('textarea'), 'header tag click opens no editor').toHaveCount(0)

      await selectItem(NESTED_CHILD)
      await expect(nestedBox.locator('.last-change-view')).toBeVisible({ timeout: 5_000 })
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
    })

    expect(blockedNetwork, 'zero network requests made to GitHub or evil.example').toEqual([])
    expect(errors, 'no console errors or pageerrors in Part A feedback row').toEqual([])
  } finally {
    await context.close()
  }
})

test('last-change inline diff: marks changed stretch in one-against-one bullet and collapses ticked box to one line', async ({ browser }) => {
  const db = firestore()
  for (const col of ['items', 'history']) {
    const stale = await db.collection(col).where('user', '==', LAST_CHANGE_INLINE_USER.uid).get()
    for (const doc of stale.docs) await doc.ref.delete()
  }
  await db.collection('users').doc(LAST_CHANGE_INLINE_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

  try {
    // isolate WebChannel POSTs from Chromium's keep-alive pool (see withSwNotifyActionEnv)
    await isolateEmulatorWebChannelPosts(page)
    await signIn(page, LAST_CHANGE_INLINE_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    const saved = async () =>
      await expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 60_000 })
        .toBe(true)
    const histCount = async (itemSavedId: string) =>
      (await db.collection('history').where('user', '==', LAST_CHANGE_INLINE_USER.uid).where('item', '==', itemSavedId).get()).size

    const v1 = [
      '#lc_idf_item',
      'Release checklist',
      '- Fix teh login redirect after sign-out',
      '- Keep session timeout unchanged',
      '- Review the changelog draft',
      '- Share summary with reviewers',
      '- Check **teh** bold heading note',
      '- [ ] Tag the preview build',
      '- Triage #tag1 before merge',
      '- Confirm emulator stays clean',
      '- Run `npm run v1` locally',
      '- [x] Reopen the draft milestone',
      '- See [old guide](https://example.test)',
      '- Hold release notes steady',
      '- Keep plain token here',
    ].join('\n')
    const v2 = [
      '#lc_idf_item',
      'Release checklist',
      '- Fix the login redirect after sign-out',
      '- Keep session timeout unchanged',
      '- Review the changelog draft before Friday',
      '- Share summary with reviewers',
      '- Check **teh** bold heading note',
      '- [x] Tag the preview build',
      '- Triage #tag1 before merge',
      '- Confirm emulator stays clean',
      '- Run `npm run v1` locally',
      '- [ ] Reopen the draft milestone',
      '- See [old guide](https://example.test)',
      '- Hold release notes steady',
      '- Keep plain token here',
    ].join('\n')
    const v3 = [
      '#lc_idf_item',
      'Release checklist',
      '- Fix the login redirect after sign-out',
      '- Keep session timeout unchanged',
      '- Review the changelog draft before Friday #urgent',
      '- Share summary with reviewers',
      '- Check **the** bold heading note',
      '- [x] Tag the preview build',
      '- Triage #tag2 before merge',
      '- Confirm emulator stays clean',
      '- Run `npm run v2` locally',
      '- [ ] Reopen the draft milestone',
      '- See [new guide](https://example.test)',
      '- Hold release notes steady',
      '- Keep `flag` token here',
    ].join('\n')

    await page.evaluate(() => ['#urgent', '#tag1', '#tag2'].forEach(tag => void window._create(tag)))
    await page.evaluate(t => void window._create(t), v1)
    await saved()
    const itemSaved = (await savedId(page, '#lc_idf_item'))!
    await expect.poll(() => histCount(itemSaved), { timeout: 15_000 }).toBe(1)
    await page.evaluate(t => void window._item('#lc_idf_item')!.write(t, ''), v2)
    await saved()
    await expect.poll(() => histCount(itemSaved), { timeout: 15_000 }).toBe(2)

    const domId = await page.evaluate(() => (window._item('#lc_idf_item', true) as any)?.id ?? null)
    expect(domId).not.toBeNull()
    const opened = await page.evaluate(id => (window as any)._show_last_change(id), domId)
    expect(opened).toBe(true)

    const box = page.locator(`#super-container-${domId}`)
    await expect(box.locator('.last-change-view .lc-body')).toBeVisible({ timeout: 10_000 })

    // Fixed typo bullet: two lines, one visible .lc-chg each with distinct background, no border, unchanged height
    const typoRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Fix teh login redirect' })
    const typoAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Fix the login redirect' })
    await expect(typoRem).toHaveCount(1)
    await expect(typoAdd).toHaveCount(1)
    const remChg = typoRem.locator('.lc-chg')
    const addChg = typoAdd.locator('.lc-chg')
    await expect(remChg).toHaveCount(1)
    await expect(addChg).toHaveCount(1)
    await expect(remChg).toHaveText('eh')
    await expect(addChg).toHaveText('he')
    await expect(remChg).toBeVisible()
    await expect(addChg).toBeVisible()

    // Words added at end: span on added line alone
    const tailRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Review the changelog draft' })
    const tailAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Review the changelog draft before Friday' })
    await expect(tailRem.locator('.lc-chg')).toHaveCount(0)
    await expect(tailAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(tailAdd.locator('.lc-chg')).toHaveText(' before Friday')
    await expect(tailAdd.locator('.lc-chg')).toBeVisible()

    // Ticked and unticked boxes each render once as an untinted kept line with only the box marked
    const tickedRow = box.locator('.lc-line').filter({ hasText: 'Tag the preview build' })
    await expect(tickedRow).toHaveCount(1)
    await expect(tickedRow).toHaveClass(/lc-kept/)
    await expect(tickedRow.locator('.lc-sr')).toHaveText('Ticked: ')
    await expect(tickedRow.locator('.lc-check.checked.lc-check-added')).toBeVisible()

    const untickedRow = box.locator('.lc-line').filter({ hasText: 'Reopen the draft milestone' })
    await expect(untickedRow).toHaveCount(1)
    await expect(untickedRow).toHaveClass(/lc-kept/)
    await expect(untickedRow.locator('.lc-sr')).toHaveText('Unticked: ')
    await expect(untickedRow.locator('.lc-check.lc-check-removed:not(.checked)')).toBeVisible()

    const styles = await box.evaluate(root => {
      const remL = [...root.querySelectorAll('.lc-line.lc-removed')].find(e => e.textContent?.includes('Fix teh')) as HTMLElement
      const addL = [...root.querySelectorAll('.lc-line.lc-added')].find(e => e.textContent?.includes('Fix the')) as HTMLElement
      const keptL = [...root.querySelectorAll('.lc-line.lc-kept')].find(e => e.textContent?.includes('Keep session')) as HTMLElement
      const remS = remL.querySelector('.lc-chg') as HTMLElement
      const addS = addL.querySelector('.lc-chg') as HTMLElement
      const tickBox = root.querySelector('.lc-check.lc-check-added') as HTMLElement
      const untickBox = root.querySelector('.lc-check.lc-check-removed') as HTMLElement
      return {
        remLineBg: getComputedStyle(remL).backgroundColor,
        remChgBg: getComputedStyle(remS).backgroundColor,
        remChgBorder: getComputedStyle(remS).borderTopStyle,
        addLineBg: getComputedStyle(addL).backgroundColor,
        addChgBg: getComputedStyle(addS).backgroundColor,
        addChgBorder: getComputedStyle(addS).borderTopStyle,
        keptH: keptL.getBoundingClientRect().height,
        remH: remL.getBoundingClientRect().height,
        addH: addL.getBoundingClientRect().height,
        tickBg: getComputedStyle(tickBox).backgroundColor,
        untickBg: getComputedStyle(untickBox).backgroundColor,
        untickOpacity: getComputedStyle(untickBox).opacity,
      }
    })
    expect(styles.remChgBg).not.toBe(styles.remLineBg)
    expect(styles.addChgBg).not.toBe(styles.addLineBg)
    expect(styles.remChgBg).not.toBe('rgba(0, 0, 0, 0)') // a mark without a tint would differ from its row too
    expect(styles.addChgBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(styles.remChgBorder).toBe('none')
    expect(styles.addChgBorder).toBe('none')
    expect(Math.abs(styles.remH - styles.keptH)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(styles.addH - styles.keptH)).toBeLessThanOrEqual(0.5)
    expect(styles.tickBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(styles.untickBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(styles.untickOpacity).toBe('1')

    const shotsDir = process.env.LAST_CHANGE_SHOTS_DIR || resolve('../../tmp/shots')
    const saveShots = !!process.env.LAST_CHANGE_SHOTS_DIR || existsSync(shotsDir)
    const saveClip = async (file: string) => {
      if (!saveShots) return
      mkdirSync(shotsDir, { recursive: true })
      await box.scrollIntoViewIfNeeded()
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      const rect = await box.boundingBox()
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      const vp = page.viewportSize()!
      const x = Math.max(0, Math.floor(rect.x))
      const y = Math.max(0, Math.floor(rect.y))
      await page.screenshot({
        path: resolve(shotsDir, file),
        clip: { x, y, width: Math.min(Math.ceil(rect.width), vp.width - x), height: Math.min(Math.ceil(rect.height), vp.height - y) },
      })
    }

    await saveClip('idf_after_desktop.png')

    if (saveShots) {
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 }).toContain('invert(1)')
      await saveClip('idf_after_light.png')
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 }).not.toContain('invert(1)')
    }

    await page.setViewportSize({ width: 375, height: 812 })
    await page.evaluate(() => (window as any)._update_dom())
    await expect.poll(() => box.locator('.last-change-view').evaluate(el => getComputedStyle(el).fontSize), { timeout: 5_000 }).toBe('14px')
    const overflow = await box.locator('.last-change-item').evaluate(el => el.scrollWidth - el.clientWidth)
    expect(overflow, 'no horizontal overflow at 375 px phone width').toBeLessThanOrEqual(1)
    await saveClip('idf_after_phone.png')

    // Widened within-line marks (v2 -> v3): added tag, typo inside bold, edited tag, edited code span, edited link label, whole code span
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.evaluate(() => (window as any)._update_dom())
    await page.evaluate(t => void window._item('#lc_idf_item')!.write(t, ''), v3)
    await saved()
    await expect.poll(() => histCount(itemSaved), { timeout: 15_000 }).toBe(3)

    const wmTagRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Review the changelog draft before Friday' })
    const wmTagAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Review the changelog draft before Friday #urgent' })
    const wmLinkAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'See new guide' })
    await expect(wmTagAdd).toHaveCount(1, { timeout: 10_000 })
    await expect(wmLinkAdd).toHaveCount(1, { timeout: 10_000 })
    await saveClip('wm_after_desktop.png')

    await expect(wmTagRem).toHaveCount(1)
    await expect(wmTagRem.locator('.lc-chg')).toHaveCount(0)
    await expect(wmTagAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(wmTagAdd.locator('.lc-chg')).toBeVisible()
    await expect(wmTagAdd.locator('.lc-chg')).toHaveText(' #urgent')
    await expect(wmTagAdd.locator('.lc-chg .lc-syntax')).toHaveCount(1)
    await expect(wmTagAdd.locator('.lc-chg .lc-syntax')).toHaveText('#urgent')

    const wmBoldRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Check teh bold heading note' })
    const wmBoldAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Check the bold heading note' })
    await expect(wmBoldRem.locator('.lc-chg')).toHaveCount(1)
    await expect(wmBoldAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(wmBoldRem.locator('strong .lc-chg')).toHaveText('eh')
    await expect(wmBoldAdd.locator('strong .lc-chg')).toHaveText('he')
    await expect(wmBoldRem.locator('.lc-chg')).toBeVisible()
    await expect(wmBoldAdd.locator('.lc-chg')).toBeVisible()

    const wmTagEditRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Triage #tag1 before merge' })
    const wmTagEditAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Triage #tag2 before merge' })
    await expect(wmTagEditRem.locator('.lc-chg')).toHaveCount(1)
    await expect(wmTagEditAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(wmTagEditRem.locator('.lc-syntax .lc-chg')).toHaveText('1')
    await expect(wmTagEditAdd.locator('.lc-syntax .lc-chg')).toHaveText('2')
    await expect(wmTagEditRem.locator('.lc-chg')).toBeVisible()
    await expect(wmTagEditAdd.locator('.lc-chg')).toBeVisible()

    const wmCodeRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Run npm run v1 locally' })
    const wmCodeAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Run npm run v2 locally' })
    await expect(wmCodeRem.locator('.lc-chg')).toHaveCount(1)
    await expect(wmCodeAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(wmCodeRem.locator('.lc-code .lc-chg')).toHaveText('1')
    await expect(wmCodeAdd.locator('.lc-code .lc-chg')).toHaveText('2')
    await expect(wmCodeRem.locator('.lc-chg')).toBeVisible()
    await expect(wmCodeAdd.locator('.lc-chg')).toBeVisible()

    const wmLinkRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'See old guide' })
    await expect(wmLinkRem.locator('.lc-chg')).toHaveCount(1)
    await expect(wmLinkAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(wmLinkRem.locator('.lc-chg')).toHaveText('old')
    await expect(wmLinkAdd.locator('.lc-chg')).toHaveText('new')
    await expect(wmLinkRem.locator('.lc-chg')).toBeVisible()
    await expect(wmLinkAdd.locator('.lc-chg')).toBeVisible()

    const wmWholeCodeRem = box.locator('.lc-line.lc-removed').filter({ hasText: 'Keep plain token here' })
    const wmWholeCodeAdd = box.locator('.lc-line.lc-added').filter({ hasText: 'Keep flag token here' })
    await expect(wmWholeCodeRem.locator('.lc-chg')).toHaveCount(1)
    await expect(wmWholeCodeAdd.locator('.lc-chg')).toHaveCount(1)
    await expect(wmWholeCodeRem.locator('.lc-chg')).toHaveText('plain')
    await expect(wmWholeCodeAdd.locator('.lc-chg .lc-code')).toHaveText('flag')
    await expect(wmWholeCodeAdd.locator('.lc-chg')).toBeVisible()

    if (saveShots) {
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 }).toContain('invert(1)')
      await saveClip('wm_after_light.png')
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 }).not.toContain('invert(1)')
    }

    await page.setViewportSize({ width: 375, height: 812 })
    await page.evaluate(() => (window as any)._update_dom())
    await expect.poll(() => box.locator('.last-change-view').evaluate(el => getComputedStyle(el).fontSize), { timeout: 5_000 }).toBe('14px')
    const wmOverflow = await box.locator('.last-change-item').evaluate(el => el.scrollWidth - el.clientWidth)
    expect(wmOverflow, 'no horizontal overflow for widened marks at 375 px phone width').toBeLessThanOrEqual(1)
    await saveClip('wm_after_phone.png')

    await page.evaluate(() => (window as any)._show_last_change(null))
    expect(errors, 'no console errors or pageerrors in inline diff row').toEqual([])
  } finally {
    await context.close()
  }
})

// LAST-CHANGE FEEDBACK (PART B):
// - Row switch with the view on never mounts or paints the next item's own drawing in between,
//   both in one window and in a linked pair (Window A list -> Window B item).
// - Background prefetch warms the todo list's rows while the view is on so j/k switches onto a
//   remembered comparison draw immediately with zero Loading frame and zero history reads.
// - On a cache miss (uncached / invalidated item), the Loading frame carrying the item's name tag
//   stands in the same synchronous step (still zero item drawing in between), and settles cleanly.
test('last-change feedback part B: zero flicker on single and linked row switches, prefetch cache hit, and loading frame with name on miss', async ({ browser }) => {
  const db = firestore()
  for (const col of ['items', 'history']) {
    const stale = await db.collection(col).where('user', '==', LAST_CHANGE_PARTB_USER.uid).get()
    for (const doc of stale.docs) await doc.ref.delete()
  }
  await db.collection('users').doc(LAST_CHANGE_PARTB_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

  // Route short Listen/channel POSTs (never GET RID=rpc) to count history queries and optionally gate one item
  let historyQueries = 0
  const savedIds: Record<string, string> = {}
  const seenHistoryReqs = new Map<string, ReturnType<import('@playwright/test').Route['request']>>()
  let gateHistory: Promise<void> | null = null
  let gateSavedId: string | null = null
  const attachRoute = async (p: Page) => {
    await p.route(
      url => url.pathname.includes('Firestore/Listen/channel') && url.searchParams.get('RID') !== 'rpc',
      async route => {
        const req = route.request()
        const post = req.postData() ?? ''
        if (req.method() === 'POST' && /history/.test(post) && /addTarget/.test(post)) {
          historyQueries++
          for (const sid of Object.values(savedIds)) {
            if (post.includes(sid)) seenHistoryReqs.set(sid, req)
          }
          if (gateHistory && (!gateSavedId || post.includes(gateSavedId))) await gateHistory
        }
        await route.continue()
      },
    )
  }

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, LAST_CHANGE_PARTB_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    const saved = async (p: Page = page) =>
      await expect
        .poll(() => p.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0
    await attachRoute(page)

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)

    const histCount = async (itemSavedId: string) =>
      (await db.collection('history').where('user', '==', LAST_CHANGE_PARTB_USER.uid).where('item', '==', itemSavedId).get()).size

    // Create #pb_row_3, #pb_row_2 (legacy unstamped), #pb_row_1 (main list order: 1, 2, 3)
    const rows = [
      ['#pb_row_3', 'v1 three', 'v2 three'],
      ['#pb_row_2', 'v1 legacy two', 'v2 legacy two'],
      ['#pb_row_1', 'v1 one', 'v2 one'],
    ] as const
    for (const [lbl, v1, v2] of rows) {
      await page.evaluate(t => void window._create(t), `${lbl}\n#todo ${lbl}\n- ${v1}`)
      await saved()
      const sid = (await savedId(page, lbl))!
      savedIds[lbl] = sid
      await expect.poll(() => histCount(sid), { timeout: 15_000 }).toBe(1)
      await page.evaluate(([l, t]) => void window._item(l)!.write(t, ''), [lbl, `${lbl}\n#todo ${lbl}\n- ${v2}`])
      await saved()
      await expect.poll(() => histCount(sid), { timeout: 15_000 }).toBe(2)
    }
    // Strip saved_at on #pb_row_2 so it uses the concurrent legacy read path
    const { FieldValue } = await import('firebase-admin/firestore')
    const snap2 = await db.collection('history').where('user', '==', LAST_CHANGE_PARTB_USER.uid).where('item', '==', savedIds['#pb_row_2']).get()
    let idx = 0
    for (const d of snap2.docs) await d.ref.update({ saved_at: FieldValue.delete(), time: Date.now() - 20_000 + idx++ * 1000 })

    const domId = (p: Page, lbl: string) => p.evaluate(l => window._item(l, true)?.id ?? null, lbl)
    const id1 = (await domId(page, '#pb_row_1'))!
    const id2 = (await domId(page, '#pb_row_2'))!
    const id3 = (await domId(page, '#pb_row_3'))!

    const selectAndBlur = async (p: Page, lbl: string) => {
      await userSet(p, lbl)
      await expect.poll(() => p.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe(lbl)
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    }

    const startWatch = async (p: Page, targetDomId: string) => {
      await p.evaluate(tid => {
        const w = window as any
        const events: Array<{ kind: string; isTarget: boolean; hasContent: boolean; hasLastChange: boolean; hasLoading: boolean; hasBody: boolean; labelText: string | null }> = []
        let active = true
        const record = (kind: string) => {
          const box = document.getElementById('super-container-' + tid)
          const container = box?.querySelector('.container')
          events.push({
            kind,
            isTarget: !!container?.classList.contains('target'),
            hasContent: !!box?.querySelector('.item > .content'),
            hasLastChange: !!box?.querySelector('.last-change-view'),
            hasLoading: !!(box?.querySelector('.lc-message')?.textContent ?? '').includes('Loading'),
            hasBody: !!box?.querySelector('.last-change-view .lc-body'),
            labelText: box?.querySelector('.lc-header mark.label')?.textContent ?? null,
          })
        }
        record('start')
        const root = document.querySelector('.items') || document.body
        const mo = new MutationObserver(() => record('mut'))
        mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
        let frames = 0
        const onFrame = () => {
          if (!active) return
          record('raf')
          if (++frames < 40) requestAnimationFrame(onFrame)
        }
        requestAnimationFrame(onFrame)
        w.__pb_e2e_stop = () => {
          active = false
          mo.disconnect()
          record('end')
          return events
        }
      }, targetDomId)
    }
    const stopWatch = (p: Page) =>
      p.evaluate(() => (window as any).__pb_e2e_stop() as Array<{ kind: string; isTarget: boolean; hasContent: boolean; hasLastChange: boolean; hasLoading: boolean; hasBody: boolean; labelText: string | null }>)

    await test.step('one window: background prefetch makes j switch immediate with zero reads, zero Loading, and zero item-drawing flicker', async () => {
      await selectAndBlur(page, '#pb_row_1')
      await expect(page.locator(`#super-container-${id1} .item > .content`)).toBeVisible({ timeout: 5_000 })
      await expect(page.locator('.todoer-bin-buttons > button.history')).toBeVisible({ timeout: 5_000 })

      historyQueries = 0
      await page.keyboard.press('h')
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-added`).filter({ hasText: 'v2 one' })).toBeVisible({ timeout: 10_000 })
      // Wait for background prefetch of the other two list rows (#pb_row_2 and #pb_row_3) to settle
      await expect.poll(() => historyQueries, { message: 'background prefetch ran for list rows', timeout: 10_000 }).toBeGreaterThanOrEqual(4)
      await page.waitForTimeout(300)

      // Switch to prefetched legacy #pb_row_2: zero reads, zero Loading frame, zero item-drawing flicker!
      historyQueries = 0
      await startWatch(page, id2)
      await page.keyboard.press('j')
      await expect(page.locator(`#super-container-${id2} .lc-line.lc-added`).filter({ hasText: 'v2 legacy two' })).toBeVisible({ timeout: 10_000 })
      const ev2 = await stopWatch(page)
      const flickers2 = ev2.filter(e => e.isTarget && e.hasContent && !e.hasLastChange)
      expect(flickers2, 'no item own-drawing appears when switching to prefetched #pb_row_2').toEqual([])
      expect(ev2.some(e => e.hasLoading), 'prefetched row renders immediately with no Loading frame').toBe(false)
      expect(historyQueries, 'prefetched row issues zero server history queries on switch').toBe(0)
    })

    // a newer history copy of a row's item, written behind the page (its time ahead of every copy so far)
    const addCopy = async (name: string, line: string) => {
      const { encryptWithSecret } = await import('../../src/crypto.js')
      const at = Date.now() + 10_000
      await db.collection('history').add({
        item: savedIds[name],
        user: LAST_CHANGE_PARTB_USER.uid,
        time: at,
        saved_at: new Date(at),
        cipher: await encryptWithSecret(JSON.stringify({ time: at, text: `${name}\n#todo ${name}\n${line}`, attr: {} }), LAST_CHANGE_PARTB_SECRET),
      })
    }
    await test.step('off and on for the same item shows remembered view before server answer and triggers a re-read', async () => {
      await page.keyboard.press('k')
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-added`).filter({ hasText: 'v2 one' })).toBeVisible({ timeout: 5_000 })
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })

      seenHistoryReqs.clear()
      let releaseReval!: () => void
      gateSavedId = savedIds['#pb_row_1']
      gateHistory = new Promise<void>(r => { releaseReval = r })
      await startWatch(page, id1)
      await page.keyboard.press('h')

      // Remembered comparison is already visible while the server re-read is held
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-added`).filter({ hasText: 'v2 one' }), 'remembered comparison renders at once after off and on').toBeVisible({ timeout: 5_000 })
      await expect.poll(() => seenHistoryReqs.has(savedIds['#pb_row_1']), { message: 're-read request issued for #pb_row_1', timeout: 5_000 }).toBe(true)
      const revalReq = seenHistoryReqs.get(savedIds['#pb_row_1'])!
      // (a newer copy written while this re-read is held shows once the re-read is applied: the
      // step ends with its own read done, not with the response of its request)
      await addCopy('#pb_row_1', '- v1a held one')
      releaseReval()
      gateHistory = null
      gateSavedId = null
      await revalReq.response()
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-removed`).filter({ hasText: 'v1a held one' }), 'off/on re-read applied').toBeVisible({ timeout: 10_000 })
      await expect.poll(() => seenHistoryReqs.has(savedIds['#pb_row_3']), { message: 'background queue re-reads earlier-sitting #pb_row_3', timeout: 10_000 }).toBe(true)
      const evOffOn = await stopWatch(page)
      expect(evOffOn.some(e => e.hasLoading), 'loading line never shows on off/on cache hit').toBe(false)
    })

    await test.step('back to a query without a target and forward again shows remembered view before server answer and triggers a re-read', async () => {
      // (the todoer hears of a new selection in a timer and tells the view's controller before it
      // redraws its own buttons; a gesture that follows the empty query at once can overtake it, and
      // the controller, still on the same target, then reads nothing. its history button going away
      // shows that the empty selection was taken)
      const historyButton = page.locator('.todoer-bin-buttons > button.history')
      await expect(historyButton, 'a todo is selected before the header click').toHaveCount(1, { timeout: 5_000 })
      const hdrMark = page.locator(`#super-container-${id1} .lc-header mark.label`)
      const mr = (await hdrMark.boundingBox())!
      await page.mouse.click(mr.x + mr.width / 2, mr.y + mr.height / 2)
      await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe('')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
      await expect(historyButton, 'the todoer took the empty selection').toHaveCount(0, { timeout: 5_000 })
      expect(await page.evaluate(() => !!(window as any)._todoer_last_change), 'toggle stays on with no target').toBe(true)

      await addCopy('#pb_row_1', '- v1b settled one')
      const row1 = page.locator('.todoer-widget .list-item').filter({ hasText: 'pb_row_1' }).first()
      await expect(row1).toBeVisible({ timeout: 5_000 })
      const rr = (await row1.boundingBox())!
      await page.mouse.click(rr.x + rr.width - 8, rr.y + rr.height / 2)
      await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe('#pb_row_1')
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-removed`).filter({ hasText: 'v1b settled one' }), 'row click re-read applied before Back').toBeVisible({ timeout: 10_000 })
      await expect(historyButton, 'the todo is selected again before Back').toHaveCount(1, { timeout: 5_000 })

      await page.goBack()
      await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe('')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
      await expect(historyButton, 'the todoer took the empty selection after Back').toHaveCount(0, { timeout: 5_000 })

      seenHistoryReqs.clear()
      let releaseFwd!: () => void
      gateSavedId = savedIds['#pb_row_1']
      gateHistory = new Promise<void>(r => { releaseFwd = r })
      await startWatch(page, id1)
      await page.goForward()
      await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe('#pb_row_1')
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-added`).filter({ hasText: 'v2 one' }), 'remembered comparison renders at once after Back/Forward').toBeVisible({ timeout: 5_000 })
      await expect(page.locator(`#super-container-${id1} .lc-line.lc-removed`).filter({ hasText: 'v1b settled one' }), 'the remembered comparison is the latest one').toBeVisible({ timeout: 5_000 })
      await expect.poll(() => seenHistoryReqs.has(savedIds['#pb_row_1']), { message: 'Forward issues re-read request for #pb_row_1', timeout: 5_000 }).toBe(true)
      const fwdReq = seenHistoryReqs.get(savedIds['#pb_row_1'])!
      releaseFwd()
      gateHistory = null
      gateSavedId = null
      await fwdReq.response()
      const evFwd = await stopWatch(page)
      expect(evFwd.some(e => e.hasLoading), 'loading line never shows on Back/Forward cache hit').toBe(false)

      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await page.keyboard.press('j')
      await expect(page.locator(`#super-container-${id2} .lc-line.lc-added`).filter({ hasText: 'v2 legacy two' })).toBeVisible({ timeout: 10_000 })
    })

    await test.step('one window cache miss: Loading frame carries item name tag in the same step with zero item-drawing flicker', async () => {
      // Turn view OFF, update #pb_row_3 outside the page (drops its cache while off), then hold its history read
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
      await rewriteText(savedIds['#pb_row_3'], () => '#pb_row_3\n#todo #pb_row_3\n- v3 fresh three', LAST_CHANGE_PARTB_SECRET)
      await expect
        .poll(() => page.evaluate(() => window._item('#pb_row_3', true)?.text ?? ''), { timeout: 15_000 })
        .toContain('v3 fresh three')

      // Turn view back ON on #pb_row_2 (fresh read after off/on), while gating #pb_row_3's server read so Loading stays observable
      let releaseGate!: () => void
      gateSavedId = savedIds['#pb_row_3']
      gateHistory = new Promise<void>(r => { releaseGate = r })
      await page.keyboard.press('h')
      await expect(page.locator(`#super-container-${id2} .lc-line.lc-added`).filter({ hasText: 'v2 legacy two' })).toBeVisible({ timeout: 10_000 })

      await startWatch(page, id3)
      await page.keyboard.press('j')
      await expect(page.locator(`#super-container-${id3} .lc-message`).filter({ hasText: 'Loading last change...' }), 'cache-miss switch shows Loading frame').toBeVisible({ timeout: 5_000 })
      await expect(page.locator(`#super-container-${id3} .lc-header mark.label`), 'Loading frame shows item name tag').toHaveText('pb_row_3')
      releaseGate()
      gateHistory = null
      gateSavedId = null
      await expect(page.locator(`#super-container-${id3} .lc-line.lc-added`).filter({ hasText: 'v3 fresh three' }), 'cache-miss switch settles on v3 diff').toBeVisible({ timeout: 10_000 })
      const ev3 = await stopWatch(page)
      const flickers3 = ev3.filter(e => e.isTarget && e.hasContent && !e.hasLastChange)
      expect(flickers3, 'no item own-drawing appears even on a cache-miss switch').toEqual([])
      expect(ev3.some(e => e.hasLoading && e.labelText === 'pb_row_3'), 'Loading frame carried pb_row_3 name tag').toBe(true)
    })

    await test.step('linked pair: Window A row switch moves Window B view without showing the item drawing in between', async () => {
      const pageB = await context.newPage()
      pageB.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
      pageB.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(`B: ${msg.text()}`)))
      pageB.on('pageerror', err => void errors.push(`B pageerror: ${err.message}`))
      try {
        expect(await interceptMindItems(pageB), 'mind.items local checkout required for pageB').toBe(true)
        await pageB.goto(page.url().split('#')[0])
        await loaded(pageB)
        await expect.poll(() => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? 0), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)

        // Link Window A (list) and Window B (item on #pb_row_1) with view ON
        await selectAndBlur(pageB, '#pb_row_1')
        await page.evaluate(() => {
          ;(document.activeElement as HTMLElement | null)?.blur?.()
          ;(window as any).MindBox.set('')
        })
        await page.keyboard.press('w')
        await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('mindpage_todoer_send')), { timeout: 10_000 }).toBe(true)

        const bId1 = (await domId(pageB, '#pb_row_1'))!
        const bId2 = (await domId(pageB, '#pb_row_2'))!
        await expect(pageB.locator(`#super-container-${bId1} .lc-line.lc-added`).filter({ hasText: 'v2 one' }), 'Window B shows #pb_row_1 in change view').toBeVisible({ timeout: 10_000 })

        // Switch row from Window A via j -> observe Window B across the entire switch
        await startWatch(pageB, bId2)
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
        await page.keyboard.press('j')
        await expect(pageB.locator(`#super-container-${bId2} .lc-line.lc-added`).filter({ hasText: 'v2 legacy two' }), 'Window B switches to #pb_row_2 diff').toBeVisible({ timeout: 10_000 })
        const evB = await stopWatch(pageB)
        const flickersB = evB.filter(e => e.isTarget && e.hasContent && !e.hasLastChange)
        expect(flickersB, 'Window B never shows #pb_row_2 own drawing across linked row switch').toEqual([])
      } finally {
        await pageB.close()
      }
    })

    expect(errors, 'no console errors or pageerrors in Part B row').toEqual([])
  } finally {
    await context.close()
  }
})

// LAST-CHANGE FEEDBACK (SECOND SITTING — PART C):
// - Drops the +/- gutter while keeping red/green tint, indent, and visually hidden SR text (no left border).
// - History button matches the close button's exact box directly before it, glyph-only with blue
//   link tint on glyph and border, tooltip/accessible name "History (shift+h)", same URL as Shift+h.
// - Items with no earlier version render their normal interactive drawing (checkbox, link, unique
//   #item-{id}) under the header showing `new item` (exhausted) or `no change in recent copies`
//   (bounded), with zero wrong-drawing frames across diff <-> new item switches and closing leaves
//   the normal item untouched in place.
test('last-change feedback part C: no +/- gutter, icon history button beside close, and normal drawing under new item header', async ({ browser }) => {
  test.setTimeout(180_000)
  const db = firestore()
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  page.on('dialog', d => void (d.type() == 'beforeunload' ? d.accept() : d.dismiss()))
  const errors: string[] = []
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

  let historyQueries = 0
  let gateHistory: Promise<void> | null = null
  let gateSavedId: string | null = null
  const attachRoute = async (p: Page) => {
    await p.route(
      url => url.pathname.includes('Firestore/Listen/channel') && url.searchParams.get('RID') !== 'rpc',
      async route => {
        const post = route.request().postData() ?? ''
        const isHist = post.includes('history') && post.includes('addTarget')
        if (isHist) {
          historyQueries++
          if (gateHistory && (!gateSavedId || post.includes(gateSavedId))) await gateHistory
        }
        await route.continue()
      },
    )
  }

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
      const w = window as any
      w.__lc_pc_opened = []
      window.open = ((url?: string | URL, target?: string, features?: string) => {
        w.__lc_pc_opened.push([String(url ?? ''), target ?? '', features ?? ''])
        return null
      }) as typeof window.open
    })
    await signIn(page, LAST_CHANGE_PARTC_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)

    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    const saved = async () =>
      await expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    await page.reload()
    await loaded(page)
    await expect
      .poll(() => page.evaluate(() => !!window._server_confirmed && typeof (window as any)._snooze_group === 'function'), {
        message: 'welcome pass settled before installing #pusher',
        timeout: 30_000,
      })
      .toBe(true)
    expect(await install(page, 'pusher'), '/_install pusher').toBeNull()
    await saved()
    const pusherId = (await savedId(page, '#pusher'))!
    const pusherStoreDoc = (await storeDocId(`global_store_${pusherId}`, LAST_CHANGE_PARTC_USER, LAST_CHANGE_PARTC_SECRET)) ?? 'e2e-lc-pc-pusher-store'
    await writeStore(
      pusherStoreDoc,
      `global_store_${pusherId}`,
      { dest: 'e2e-owner/e2e-repo' },
      LAST_CHANGE_PARTC_USER,
      LAST_CHANGE_PARTC_SECRET,
    )
    await expect
      .poll(() => page.evaluate(() => (window._item('#pusher', true) as any)?._global_store?.dest ?? null), { message: '#pusher dest synced', timeout: 30_000 })
      .toBe('e2e-owner/e2e-repo')
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    errors.length = 0
    await attachRoute(page)

    const histCount = async (itemSavedId: string) =>
      (await db.collection('history').where('user', '==', LAST_CHANGE_PARTC_USER.uid).where('item', '==', itemSavedId).get()).size

    // Create todo rows in reverse so main list order is: #pc_diff, #pc_new, #pc_bounded
    await page.evaluate(() => void window._create('#pc_bounded\n#todo bounded task\n- [ ] bounded copy task'))
    await saved()
    const boundedSavedId = (await savedId(page, '#pc_bounded'))!
    await expect.poll(() => histCount(boundedSavedId), { timeout: 15_000 }).toBe(1)
    // Duplicate its single history doc 5 more times (6 identical stamped copies -> hits legacy bound)
    const boundedSnap = await db.collection('history').where('user', '==', LAST_CHANGE_PARTC_USER.uid).where('item', '==', boundedSavedId).get()
    const baseData = boundedSnap.docs[0].data()
    const baseMs = Date.now() - 10_000
    for (let i = 1; i <= 5; i++) {
      await db.collection('history').add({ ...baseData, time: baseMs - i * 1000, saved_at: new Date(baseMs - i * 1000) })
    }
    await expect.poll(() => histCount(boundedSavedId), { timeout: 15_000 }).toBe(6)

    await page.evaluate(() =>
      void window._create('#pc_new\n#todo new task\n- [ ] tick me in normal view\n- see [example site](https://example.test/normal-link)'),
    )
    await saved()
    const newSavedId = (await savedId(page, '#pc_new'))!
    await expect.poll(() => histCount(newSavedId), { timeout: 15_000 }).toBe(1)

    await page.evaluate(() => void window._create('#pc_diff\n#todo #pc_diff\n  - old indented step\n- kept context line'))
    await saved()
    const diffSavedId = (await savedId(page, '#pc_diff'))!
    await expect.poll(() => histCount(diffSavedId), { timeout: 15_000 }).toBe(1)
    await page.evaluate(() =>
      void window._item('#pc_diff')!.write('#pc_diff\n#todo #pc_diff\n  - new indented step\n- kept context line', ''),
    )
    await saved()
    await expect.poll(() => histCount(diffSavedId), { timeout: 15_000 }).toBe(2)

    const domId = (lbl: string) => page.evaluate(l => window._item(l, true)?.id ?? null, lbl)
    const diffDomId = (await domId('#pc_diff'))!
    const newDomId = (await domId('#pc_new'))!
    const boundedDomId = (await domId('#pc_bounded'))!
    const diffBox = page.locator(`#super-container-${diffDomId}`)
    const newBox = page.locator(`#super-container-${newDomId}`)
    const boundedBox = page.locator(`#super-container-${boundedDomId}`)
    const expectedDiffUrl = `https://github.com/e2e-owner/e2e-repo/commits/master/items/${diffSavedId}.md`
    const expectedNewUrl = `https://github.com/e2e-owner/e2e-repo/commits/master/items/${newSavedId}.md`

    const selectAndBlur = async (lbl: string) => {
      await userSet(page, lbl)
      await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe(lbl)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    }

    const shotsDir = process.env.LAST_CHANGE_SHOTS_DIR || resolve('../../tmp/shots')
    const saveShots = !!process.env.LAST_CHANGE_SHOTS_DIR || existsSync(shotsDir)
    const clipCard = async (box: ReturnType<Page['locator']>, file: string) => {
      if (!saveShots) return
      mkdirSync(shotsDir, { recursive: true })
      const rect = await box.boundingBox()
      if (rect) {
        await page.screenshot({
          path: resolve(shotsDir, file),
          clip: {
            x: Math.max(0, Math.floor(rect.x)),
            y: Math.max(0, Math.floor(rect.y)),
            width: Math.min(1280, Math.ceil(rect.width)),
            height: Math.min(720, Math.ceil(rect.height)),
          },
        })
      }
    }

    const visibleMatchingLabels = (box: ReturnType<Page['locator']>, expectedTitle: string) =>
      box.evaluate((root, title) => {
        const want = title.toLowerCase()
        const isVis = (el: Element) => {
          const h = el as HTMLElement
          if (typeof h.checkVisibility === 'function') {
            return h.checkVisibility({ opacityProperty: true, visibilityProperty: true })
          }
          return (
            h.getClientRects().length > 0 &&
            getComputedStyle(h).visibility === 'visible' &&
            parseFloat(getComputedStyle(h).opacity) > 0
          )
        }
        const visible = [...root.querySelectorAll('mark.label')].filter(
          el => (el.getAttribute('title') ?? '').toLowerCase() === want && isVis(el),
        )
        return {
          count: visible.length,
          inBanner: visible.filter(el => !!el.closest('.last-change-banner')).length,
          inBody: visible.filter(el => !!el.closest('.item > .content')).length,
          texts: visible.map(el => (el.textContent ?? '').trim()),
        }
      }, expectedTitle)

    const startWatch = async (targetDomId: string, expectedTitle: string) => {
      await page.evaluate(
        ([tid, title]) => {
          const w = window as any
          const want = title.toLowerCase()
          const isVis = (el: Element) => {
            const h = el as HTMLElement
            if (typeof h.checkVisibility === 'function') {
              return h.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            }
            return (
              h.getClientRects().length > 0 &&
              getComputedStyle(h).visibility === 'visible' &&
              parseFloat(getComputedStyle(h).opacity) > 0
            )
          }
          const events: Array<{
            kind: string
            isTarget: boolean
            hasContent: boolean
            hasBanner: boolean
            hasDiffBody: boolean
            hasLoading: boolean
            hasLastChange: boolean
            visibleMatchingLabelCount: number
          }> = []
          let active = true
          const record = (kind: string) => {
            const box = document.getElementById('super-container-' + tid)
            const container = box?.querySelector('.container')
            const visLabels = [...(box?.querySelectorAll('mark.label') ?? [])].filter(
              el => (el.getAttribute('title') ?? '').toLowerCase() === want && isVis(el),
            )
            events.push({
              kind,
              isTarget: !!container?.classList.contains('target'),
              hasContent: !!box?.querySelector('.item > .content'),
              hasBanner: !!box?.querySelector('.last-change-banner'),
              hasDiffBody: !!box?.querySelector('.last-change-view .lc-body'),
              hasLoading: !!(box?.querySelector('.lc-message')?.textContent ?? '').includes('Loading'),
              hasLastChange: !!box?.querySelector('.last-change-view'),
              visibleMatchingLabelCount: visLabels.length,
            })
          }
          record('start')
          const root = document.querySelector('.items') || document.body
          const mo = new MutationObserver(() => record('mut'))
          mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
          let frames = 0
          const onFrame = () => {
            if (!active) return
            record('raf')
            if (++frames < 30) requestAnimationFrame(onFrame)
          }
          requestAnimationFrame(onFrame)
          w.__pc_stop = () => {
            active = false
            mo.disconnect()
            record('end')
            return events
          }
        },
        [targetDomId, expectedTitle] as const,
      )
    }
    const stopWatch = () =>
      page.evaluate(
        () =>
          (window as any).__pc_stop() as Array<{
            kind: string
            isTarget: boolean
            hasContent: boolean
            hasBanner: boolean
            hasDiffBody: boolean
            hasLoading: boolean
            hasLastChange: boolean
            visibleMatchingLabelCount: number
          }>,
      )

    await test.step('no +/- gutter and icon history button matching close button beside it', async () => {
      await selectAndBlur('#pc_diff')
      await expect(page.locator('.todoer-bin-buttons > button.history')).toBeVisible({ timeout: 5_000 })
      historyQueries = 0
      await page.keyboard.press('h')
      await expect(diffBox.locator('.lc-line.lc-added').filter({ hasText: 'new indented step' })).toBeVisible({ timeout: 10_000 })

      const audit = await diffBox.evaluate(root => {
        const gh = root.querySelector('.lc-header a.lc-github') as HTMLAnchorElement
        const close = root.querySelector('.lc-header button.lc-close') as HTMLButtonElement
        const svg = gh.querySelector('svg.lc-ext') as SVGSVGElement
        const ghRect = gh.getBoundingClientRect()
        const clRect = close.getBoundingClientRect()
        const ghStyle = getComputedStyle(gh)
        const svgStyle = getComputedStyle(svg)
        const added = root.querySelector('.lc-line.lc-added') as HTMLElement
        const removed = root.querySelector('.lc-line.lc-removed') as HTMLElement
        const srAdded = added.querySelector('.lc-sr') as HTMLElement | null
        const srRemoved = removed.querySelector('.lc-sr') as HTMLElement | null
        return {
          gutters: root.querySelectorAll('.lc-gutter').length,
          addedIndent: added.style.getPropertyValue('--lc-indent'),
          headerBottomW: getComputedStyle(root.querySelector('.lc-header') as HTMLElement).borderBottomWidth,
          headerBottomStyle: getComputedStyle(root.querySelector('.lc-header') as HTMLElement).borderBottomStyle,
          addedBg: getComputedStyle(added).backgroundColor,
          addedBorderW: getComputedStyle(added).borderLeftWidth,
          addedBorderStyle: getComputedStyle(added).borderLeftStyle,
          removedBg: getComputedStyle(removed).backgroundColor,
          removedBorderW: getComputedStyle(removed).borderLeftWidth,
          removedBorderStyle: getComputedStyle(removed).borderLeftStyle,
          srAddedText: srAdded?.textContent ?? '',
          srRemovedText: srRemoved?.textContent ?? '',
          srAddedW: srAdded ? srAdded.getBoundingClientRect().width : -1,
          ghTag: gh.tagName,
          ghText: gh.textContent?.trim() ?? '',
          ghHref: gh.getAttribute('href'),
          ghTarget: gh.getAttribute('target'),
          ghRel: gh.getAttribute('rel'),
          ghTitle: gh.getAttribute('title'),
          ghAria: gh.getAttribute('aria-label'),
          ghColor: ghStyle.color,
          ghBorder: ghStyle.borderTopColor,
          svgColor: svgStyle.color,
          ghW: ghRect.width,
          ghH: ghRect.height,
          clW: clRect.width,
          clH: clRect.height,
          gapToClose: clRect.left - ghRect.right,
          sameCenterY: Math.abs((ghRect.top + ghRect.bottom) / 2 - (clRect.top + clRect.bottom) / 2),
        }
      })

      expect(audit.gutters, 'no +/- gutter elements rendered').toBe(0)
      expect(audit.addedIndent, 'line indent preserved without gutter').toBe('2')
      expect(audit.headerBottomW).toBe('0px')
      expect(audit.headerBottomStyle).toBe('none')
      expect(audit.addedBg).toContain('64, 192, 96')
      expect(audit.addedBorderW).toBe('0px')
      expect(audit.addedBorderStyle).toBe('none')
      expect(audit.removedBg).toContain('224, 82, 82')
      expect(audit.removedBorderW).toBe('0px')
      expect(audit.removedBorderStyle).toBe('none')
      expect(audit.srAddedText).toBe('Added: ')
      expect(audit.srRemovedText).toBe('Removed: ')
      expect(audit.srAddedW, 'SR marker is visually hidden (<= 1px)').toBeLessThanOrEqual(1)

      expect(audit.ghTag).toBe('A')
      expect(audit.ghText, 'history button has glyph alone and no word').toBe('')
      expect(audit.ghHref).toBe(expectedDiffUrl)
      expect(audit.ghTarget).toBe('_blank')
      expect(audit.ghRel).toBe('noopener noreferrer')
      expect(audit.ghTitle).toBe('History (shift+h)')
      expect(audit.ghAria).toBe('History (shift+h)')
      expect(audit.ghColor, 'glyph uses link blue').toBe('rgb(119, 153, 238)')
      expect(audit.ghBorder, 'border uses link blue').toBe('rgb(119, 153, 238)')
      expect(audit.svgColor).toBe(audit.ghColor)
      expect(Math.abs(audit.ghW - audit.clW), 'history and close buttons have identical width').toBeLessThanOrEqual(0.5)
      expect(Math.abs(audit.ghH - audit.clH), 'history and close buttons have identical height').toBeLessThanOrEqual(0.5)
      expect(audit.gapToClose, 'history button stands directly before close button').toBeGreaterThan(0)
      expect(audit.gapToClose, 'history button sits right beside close button').toBeLessThanOrEqual(8)
      expect(audit.sameCenterY, 'history and close buttons align vertically').toBeLessThanOrEqual(1)

      // Shift+h follows the exact same address as the history button
      await page.keyboard.press('Shift+KeyH')
      await expect.poll(() => page.evaluate(() => (window as any).__lc_pc_opened), { timeout: 5_000 }).toEqual([
        [expectedDiffUrl, '_blank', 'noopener,noreferrer'],
      ])

      // Wait for background prefetch of the remaining rows to settle
      await expect.poll(() => historyQueries, { message: 'background prefetch warmed list rows', timeout: 10_000 }).toBeGreaterThanOrEqual(4)
      await page.waitForTimeout(300)
    })

    await test.step('new item shows normal interactive drawing under header, switches cleanly to/from diff, and bounded shows recent-copies note', async () => {
      // Switch diff (#pc_diff) -> cached new item (#pc_new): check sampled mutations and frames
      await startWatch(newDomId, '#pc_new')
      await page.keyboard.press('j')
      await expect(newBox.locator('.last-change-banner .lc-when'), 'header says new item').toHaveText('new item', { timeout: 10_000 })
      await expect(newBox.locator('.item > .content'), 'normal drawing stands below header').toBeVisible({ timeout: 5_000 })
      const evToNew = await stopWatch()
      expect(
        evToNew.filter(e => e.isTarget && (e.hasDiffBody || e.hasLoading)),
        'sampled mutations/frames switching to prefetched new item show neither diff body nor Loading frame',
      ).toEqual([])
      expect(
        evToNew.filter(e => e.isTarget && e.hasContent && !e.hasBanner),
        'sampled mutations/frames never show new item normal drawing without its banner while target',
      ).toEqual([])
      expect(
        evToNew.filter(e => e.isTarget && e.visibleMatchingLabelCount !== 1),
        'sampled mutations/frames switching to cached new item show exactly one visible matching label',
      ).toEqual([])

      // Banner fallback name tag is suppressed when the plain item body visibly shows its own label
      await expect(newBox.locator('.last-change-banner .lc-header mark.label'), 'banner fallback label is hidden for plain new item').toBeHidden()
      const newOwnLabel = newBox.locator('.item > .content mark.label')
      await expect(newOwnLabel, 'plain new item own label is visible under banner').toBeVisible()
      await expect(newOwnLabel).toHaveAttribute('title', '#pc_new')
      await expect(newOwnLabel).toHaveText('pc_new')
      expect(await visibleMatchingLabels(newBox, '#pc_new'), 'exactly one visible #pc_new label (in body)').toEqual({
        count: 1,
        inBanner: 0,
        inBody: 1,
        texts: ['pc_new'],
      })

      // Verify single #item-{id}, real interactive checkbox + real anchor link, and header controls
      const newAudit = await newBox.evaluate((root, id) => {
        const ids = document.querySelectorAll('#item-' + id)
        const banner = root.querySelector('.last-change-banner') as HTMLElement | null
        const item = root.querySelector('.item') as HTMLElement | null
        const checkbox = item?.querySelector('input[type="checkbox"]') as HTMLInputElement | null
        const link = item?.querySelector('a[href="https://example.test/normal-link"]') as HTMLAnchorElement | null
        const gh = banner?.querySelector('a.lc-github') as HTMLAnchorElement | null
        const bannerMark = banner?.querySelector('.lc-header mark.label') as HTMLElement | null
        const itemMark = item?.querySelector('.content mark.label') as HTMLElement | null
        return {
          idCount: ids.length,
          idOnItem: ids[0] === item,
          bannerHasId: !!banner?.id,
          bannerAboveItem: !!banner && !!item && banner.getBoundingClientRect().bottom <= item.getBoundingClientRect().top + 1,
          hasCheckbox: !!checkbox && !checkbox.disabled,
          hasLink: !!link && link.textContent === 'example site',
          hasMsg: root.querySelectorAll('.lc-message').length,
          hasBody: root.querySelectorAll('.lc-body').length,
          ghHref: gh?.getAttribute('href') ?? null,
          bannerLabelVisible: bannerMark ? bannerMark.checkVisibility() : false,
          itemLabelText: itemMark?.textContent ?? '',
          itemLabelBg: itemMark ? getComputedStyle(itemMark).backgroundColor : '',
        }
      }, newDomId)
      expect(newAudit.idCount, 'element id is not duplicated between banner and normal item').toBe(1)
      expect(newAudit.idOnItem, 'element id stays on the normal .item').toBe(true)
      expect(newAudit.bannerHasId, 'banner does not carry item id').toBe(false)
      expect(newAudit.bannerAboveItem, 'header banner stands above the normal item').toBe(true)
      expect(newAudit.hasCheckbox, 'normal drawing renders a real interactive checkbox').toBe(true)
      expect(newAudit.hasLink, 'normal drawing renders a real clickable link').toBe(true)
      expect(newAudit.hasMsg).toBe(0)
      expect(newAudit.hasBody).toBe(0)
      expect(newAudit.ghHref).toBe(expectedNewUrl)
      expect(newAudit.bannerLabelVisible, 'banner fallback name tag is hidden when body label is visible').toBe(false)
      expect(newAudit.itemLabelText).toBe('pc_new')
      expect(newAudit.itemLabelBg, 'item own label carries normal green highlight').toBe('rgb(153, 255, 153)')

      await clipCard(newBox, 'dfc_new_item_dark.png')
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 })
        .toContain('invert(1)')
      await clipCard(newBox, 'dfc_new_item_light.png')
      await page.evaluate(() => void window._create('/_invert', { command: true }))
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).filter), { timeout: 5_000 })
        .toBe('none')

      // Switch new item (#pc_new) BACK to comparison (#pc_diff): check sampled mutations/frames
      await startWatch(diffDomId, '#pc_diff')
      await page.keyboard.press('k')
      await expect(diffBox.locator('.lc-line.lc-added').filter({ hasText: 'new indented step' })).toBeVisible({ timeout: 10_000 })
      const evBackDiff = await stopWatch()
      expect(
        evBackDiff.filter(e => e.isTarget && e.hasContent && !e.hasDiffBody),
        'switching from new item back to diff shows zero frames of diff item normal drawing',
      ).toEqual([])

      // Step to #pc_bounded (6 identical copies -> bounded): header says `no change in recent copies` above normal item
      await page.keyboard.press('j')
      await expect(newBox.locator('.last-change-banner .lc-when')).toHaveText('new item', { timeout: 5_000 })
      await page.keyboard.press('j')
      await expect(boundedBox.locator('.last-change-banner .lc-when'), 'bounded history says no change in recent copies').toHaveText(
        'no change in recent copies',
        { timeout: 10_000 },
      )
      await expect(boundedBox.locator('.item > .content'), 'bounded item renders normal drawing below header').toBeVisible({ timeout: 5_000 })
      await expect(boundedBox.locator('.last-change-banner .lc-header mark.label'), 'bounded banner fallback label is hidden for plain item').toBeHidden()
      const boundedOwnLabel = boundedBox.locator('.item > .content mark.label')
      await expect(boundedOwnLabel).toBeVisible()
      await expect(boundedOwnLabel).toHaveAttribute('title', '#pc_bounded')
      expect(await visibleMatchingLabels(boundedBox, '#pc_bounded'), 'exactly one visible #pc_bounded label (in body)').toEqual({
        count: 1,
        inBanner: 0,
        inBody: 1,
        texts: ['pc_bounded'],
      })

      // Close on #pc_new leaves the normal .item element untouched (no remount)
      await page.keyboard.press('k')
      await expect(newBox.locator('.last-change-banner .lc-when')).toHaveText('new item', { timeout: 5_000 })
      await page.evaluate(id => {
        ;(document.getElementById('item-' + id) as any).__pc_same_el = true
      }, newDomId)
      await newBox.locator('.last-change-banner .lc-close').click()
      await expect(newBox.locator('.last-change-view'), 'closing banner clears change view').toHaveCount(0, { timeout: 5_000 })
      expect(
        await page.evaluate(id => !!(document.getElementById('item-' + id) as any)?.__pc_same_el, newDomId),
        'closing banner leaves normal item DOM element intact without remounting',
      ).toBe(true)

      // Ticking the live checkbox on #pc_new transitions banner -> Loading -> diff cleanly
      await page.keyboard.press('h')
      await expect(newBox.locator('.last-change-banner .lc-when')).toHaveText('new item', { timeout: 5_000 })
      await startWatch(newDomId, '#pc_new')
      await newBox.locator('.item > .content input[type="checkbox"]').click()
      await saved()
      // Ticking the checkbox mutated the item and saved a second copy -> transitions smoothly into diff view!
      await expect(newBox.locator('.lc-line.lc-kept:has(.lc-check.checked.lc-check-added)').filter({ hasText: 'tick me in normal view' }), 'ticking live checkbox produces diff').toBeVisible({
        timeout: 15_000,
      })
      await expect(newBox.locator('.last-change-banner')).toHaveCount(0)
      await expect(newBox.locator('.lc-header mark.label'), 'diff header shows item name tag').toBeVisible()
      await expect(newBox.locator('.lc-header mark.label')).toHaveAttribute('title', '#pc_new')
      await expect(newBox.locator('.lc-header mark.label')).toHaveText('pc_new')
      const evToDiff = await stopWatch()
      expect(
        evToDiff.filter(e => e.isTarget && e.visibleMatchingLabelCount !== 1),
        'sampled mutations/frames during banner -> diff transition show exactly one visible matching label',
      ).toEqual([])

      // Also verify a cold uncached new item transitions Loading -> new item with zero premature normal flash:
      // close view, rewrite #pc_cold to a fresh single-history state? Instead add #pc_cold2 fresh right now!
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
      await page.evaluate(() => void window._create('#pc_cold2\n#todo cold fresh task\n- [ ] cold fresh task'))
      await saved()
      const cold2SavedId = (await savedId(page, '#pc_cold2'))!
      await expect.poll(() => histCount(cold2SavedId), { timeout: 15_000 }).toBe(1)
      const cold2DomId = (await domId('#pc_cold2'))!
      const cold2Box = page.locator(`#super-container-${cold2DomId}`)

      // Gate #pc_cold2's history read while reopening on #pc_diff and switching to uncached #pc_cold2
      await selectAndBlur('#pc_diff')
      let releaseGate!: () => void
      gateSavedId = cold2SavedId
      gateHistory = new Promise<void>(r => {
        releaseGate = r
      })
      await page.keyboard.press('h')
      await expect(diffBox.locator('.lc-line.lc-added').filter({ hasText: 'new indented step' })).toBeVisible({ timeout: 5_000 })
      await startWatch(cold2DomId, '#pc_cold2')
      // #pc_cold2 was created last so it sits at the top of the main list (k from #pc_diff -> #pc_cold2, or selectAndBlur)
      await page.keyboard.press('k')
      await expect(cold2Box.locator('.lc-message').filter({ hasText: 'Loading last change...' }), 'uncached new item shows Loading while read is pending').toBeVisible({
        timeout: 5_000,
      })
      await expect(cold2Box.locator('.lc-header mark.label'), 'Loading header shows item name tag while normal item is unmounted').toBeVisible()
      await expect(cold2Box.locator('.lc-header mark.label')).toHaveAttribute('title', '#pc_cold2')
      await expect(cold2Box.locator('.lc-header mark.label')).toHaveText('pc_cold2')
      await expect(cold2Box.locator('.item > .content'), 'normal item stays unmounted while read is pending').toHaveCount(0)
      releaseGate()
      gateHistory = null
      gateSavedId = null
      await expect(cold2Box.locator('.last-change-banner .lc-when'), 'uncached new item settles on new item header').toHaveText('new item', {
        timeout: 10_000,
      })
      await expect(cold2Box.locator('.last-change-banner .lc-header mark.label'), 'settled banner suppresses fallback label for plain item').toBeHidden()
      const coldOwnLabel = cold2Box.locator('.item > .content mark.label')
      await expect(coldOwnLabel).toBeVisible()
      await expect(coldOwnLabel).toHaveAttribute('title', '#pc_cold2')
      expect(await visibleMatchingLabels(cold2Box, '#pc_cold2'), 'exactly one visible #pc_cold2 label (in body)').toEqual({
        count: 1,
        inBanner: 0,
        inBody: 1,
        texts: ['pc_cold2'],
      })
      await expect(cold2Box.locator('.item > .content input[type="checkbox"]'), 'normal item mounts with live checkbox once settled').toBeVisible({
        timeout: 5_000,
      })
      const evCold = await stopWatch()
      expect(
        evCold.filter(e => e.isTarget && e.hasContent && !e.hasBanner),
        'sampled mutations/frames switching cold diff -> new item show no bare normal drawing',
      ).toEqual([])
      expect(
        evCold.filter(e => e.isTarget && e.visibleMatchingLabelCount !== 1),
        'sampled mutations/frames during cold Loading -> banner show exactly one visible matching label',
      ).toEqual([])
      expect(evCold.some(e => e.hasLoading), 'cold switch observed Loading frame before settling').toBe(true)
    })

    await test.step('banner keeps visible name tag when body label is hidden, removed, or inside closed details, and follows live toggle', async () => {
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })

      // 1. Hidden-label new item (`<!--hidden-->` around label -> body mark is display:none)
      await page.evaluate(() =>
        void window._create('<!--hidden-->\n#pc_hidden_lbl\n<!--/hidden-->\nVisible hidden-label body'),
      )
      await saved()
      const hiddenSavedId = (await savedId(page, '#pc_hidden_lbl'))!
      await expect.poll(() => histCount(hiddenSavedId), { timeout: 15_000 }).toBe(1)
      const hiddenDomId = (await domId('#pc_hidden_lbl'))!
      const hiddenBox = page.locator(`#super-container-${hiddenDomId}`)

      await selectAndBlur('#pc_hidden_lbl')
      await expect(hiddenBox.locator('.container.target')).toBeVisible({ timeout: 5_000 })
      await expect(page.locator('.todoer-bin-buttons > button.history')).toBeVisible({ timeout: 5_000 })
      await page.keyboard.press('h')
      await expect(hiddenBox.locator('.last-change-banner .lc-when')).toHaveText('new item', { timeout: 10_000 })
      await expect(hiddenBox.locator('.item > .content mark.label'), 'body label inside hidden block is hidden').toBeHidden()
      const hiddenBannerLabel = hiddenBox.locator('.last-change-banner .lc-header mark.label')
      await expect(hiddenBannerLabel, 'banner keeps visible name tag when body label is hidden').toBeVisible()
      await expect(hiddenBannerLabel).toHaveAttribute('title', '#pc_hidden_lbl')
      await expect(hiddenBannerLabel).toHaveText('pc_hidden_lbl')
      expect(await visibleMatchingLabels(hiddenBox, '#pc_hidden_lbl')).toEqual({
        count: 1,
        inBanner: 1,
        inBody: 0,
        texts: ['pc_hidden_lbl'],
      })

      // 2. Removed-label bounded item (`<!--removed-->` around label -> body has zero mark.label, 6 identical copies)
      await page.evaluate(() =>
        void window._create('<!--removed-->\n#pc_bounded_rem\n<!--/removed-->\nVisible bounded removed-label body'),
      )
      await saved()
      const remSavedId = (await savedId(page, '#pc_bounded_rem'))!
      await expect.poll(() => histCount(remSavedId), { timeout: 15_000 }).toBe(1)
      const remSnap = await db.collection('history').where('user', '==', LAST_CHANGE_PARTC_USER.uid).where('item', '==', remSavedId).get()
      const remBaseData = remSnap.docs[0].data()
      const remBaseMs = Date.now() - 10_000
      for (let i = 1; i <= 5; i++) {
        await db.collection('history').add({ ...remBaseData, time: remBaseMs - i * 1000, saved_at: new Date(remBaseMs - i * 1000) })
      }
      await expect.poll(() => histCount(remSavedId), { timeout: 15_000 }).toBe(6)
      const remDomId = (await domId('#pc_bounded_rem'))!
      const remBox = page.locator(`#super-container-${remDomId}`)

      await selectAndBlur('#pc_bounded_rem')
      await expect(remBox.locator('.container.target')).toBeVisible({ timeout: 5_000 })
      await expect(remBox.locator('.last-change-banner .lc-when')).toHaveText('no change in recent copies', { timeout: 10_000 })
      await expect(remBox.locator('.item > .content mark.label'), 'body has no label when removed').toHaveCount(0)
      const remBannerLabel = remBox.locator('.last-change-banner .lc-header mark.label')
      await expect(remBannerLabel, 'bounded banner keeps visible name tag when body label is removed').toBeVisible()
      await expect(remBannerLabel).toHaveAttribute('title', '#pc_bounded_rem')
      await expect(remBannerLabel).toHaveText('pc_bounded_rem')
      expect(await visibleMatchingLabels(remBox, '#pc_bounded_rem')).toEqual({
        count: 1,
        inBanner: 1,
        inBody: 0,
        texts: ['pc_bounded_rem'],
      })

      // 3. `<details>`-wrapped label new item (label visibility toggles live as `<details>` opens/closes)
      await page.evaluate(() =>
        void window._create('<details><summary _clickable>reveal label</summary>\n\n#pc_details_lbl\n</details>\nVisible details body'),
      )
      await saved()
      const detailsSavedId = (await savedId(page, '#pc_details_lbl'))!
      await expect.poll(() => histCount(detailsSavedId), { timeout: 15_000 }).toBe(1)
      const detailsDomId = (await domId('#pc_details_lbl'))!
      const detailsBox = page.locator(`#super-container-${detailsDomId}`)

      await selectAndBlur('#pc_details_lbl')
      await expect(detailsBox.locator('.container.target')).toBeVisible({ timeout: 5_000 })
      await expect(detailsBox.locator('.last-change-banner .lc-when')).toHaveText('new item', { timeout: 10_000 })
      const detailsBannerLabel = detailsBox.locator('.last-change-banner .lc-header mark.label')
      const detailsBodyLabel = detailsBox.locator('.item > .content mark.label')
      await expect(detailsBodyLabel, 'body label inside closed details is hidden').toBeHidden()
      await expect(detailsBannerLabel, 'banner keeps visible name tag while details is closed').toBeVisible()
      await expect(detailsBannerLabel).toHaveAttribute('title', '#pc_details_lbl')
      expect(await visibleMatchingLabels(detailsBox, '#pc_details_lbl')).toEqual({
        count: 1,
        inBanner: 1,
        inBody: 0,
        texts: ['pc_details_lbl'],
      })

      await detailsBox.locator('.item > .content details > summary').click()
      await expect(detailsBodyLabel, 'opening details makes body label visible').toBeVisible({ timeout: 5_000 })
      await expect(detailsBannerLabel, 'opening details suppresses banner fallback label').toBeHidden({ timeout: 5_000 })
      expect(await visibleMatchingLabels(detailsBox, '#pc_details_lbl')).toEqual({
        count: 1,
        inBanner: 0,
        inBody: 1,
        texts: ['pc_details_lbl'],
      })

      await detailsBox.locator('.item > .content details > summary').click()
      await expect(detailsBodyLabel, 'closing details hides body label again').toBeHidden({ timeout: 5_000 })
      await expect(detailsBannerLabel, 'closing details restores banner fallback label').toBeVisible({ timeout: 5_000 })
      expect(await visibleMatchingLabels(detailsBox, '#pc_details_lbl')).toEqual({
        count: 1,
        inBanner: 1,
        inBody: 0,
        texts: ['pc_details_lbl'],
      })

      // 4. Off-screen `.column.hidden` (inherited `visibility: hidden; opacity: 0`): running
      //    `syncBannerLabel()` via a native toggle while the column is hidden must still suppress
      //    the banner fallback so unhiding the column later never shows the label twice.
      await detailsBox.evaluate(root => {
        const col = root.closest('.column') as HTMLElement
        const det = root.querySelector('.item > .content details') as HTMLDetailsElement
        col.classList.add('hidden')
        det.open = true
      })
      await expect
        .poll(() =>
          detailsBox.evaluate(
            root => root.querySelector('.last-change-banner .lc-header mark.label')?.classList.contains('lc-label-suppressed') ?? false,
          ),
        )
        .toBe(true)
      await detailsBox.evaluate(root => {
        ;(root.closest('.column') as HTMLElement).classList.remove('hidden')
      })
      await expect(detailsBodyLabel, 'body label visible after off-screen column returns').toBeVisible({ timeout: 5_000 })
      await expect(detailsBannerLabel, 'banner fallback stays suppressed after off-screen column returns').toBeHidden({ timeout: 5_000 })
      expect(await visibleMatchingLabels(detailsBox, '#pc_details_lbl')).toEqual({
        count: 1,
        inBanner: 0,
        inBody: 1,
        texts: ['pc_details_lbl'],
      })

      // 5. Item-scoped CSS hiding (`#item mark.label { visibility: hidden }`): body label keeps its
      //    layout box, so default checkVisibility() returns true, yet the reader sees no body label;
      //    the banner must keep its fallback name tag visible.
      await page.evaluate(() =>
        void window._create('#note\n<style>#item mark.label { visibility: hidden }</style>\nVisible body'),
      )
      await saved()
      const cssVisSavedId = (await savedId(page, '#note'))!
      await expect.poll(() => histCount(cssVisSavedId), { timeout: 15_000 }).toBe(1)
      const cssVisDomId = (await domId('#note'))!
      const cssVisBox = page.locator(`#super-container-${cssVisDomId}`)

      await selectAndBlur('#note')
      await expect(cssVisBox.locator('.container.target')).toBeVisible({ timeout: 5_000 })
      await expect(cssVisBox.locator('.last-change-banner .lc-when')).toHaveText('new item', { timeout: 10_000 })
      const cssBodyLabel = cssVisBox.locator('.item > .content mark.label')
      await expect(cssBodyLabel, 'CSS-hidden body label remains attached in DOM').toHaveCount(1)
      expect(
        await cssBodyLabel.evaluate(el => getComputedStyle(el).visibility),
        'body label computed visibility is hidden',
      ).toBe('hidden')
      const cssBannerLabel = cssVisBox.locator('.last-change-banner .lc-header mark.label')
      await expect(cssBannerLabel, 'banner keeps visible name tag when item CSS hides body label').toBeVisible()
      await expect(cssBannerLabel).toHaveAttribute('title', '#note')
      await expect(cssBannerLabel).toHaveText('note')
      expect(await visibleMatchingLabels(cssVisBox, '#note')).toEqual({
        count: 1,
        inBanner: 1,
        inBody: 0,
        texts: ['note'],
      })
    })

    await test.step('literal ellipsis parent keeps repeated label text and click handler reltag when sibling and prefix rules compose in Item.svelte', async () => {
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })

      await page.evaluate(() => void window._create('#…\nLiteral ellipsis parent'))
      await saved()
      const ellParentDomId = (await domId('#…'))!
      const ellParentBox = page.locator(`#super-container-${ellParentDomId}`)
      await page.evaluate(() => void window._create('#…/X\n#…/x\nLiteral ellipsis repeated label'))
      await saved()
      const ellChildSavedId = (await savedId(page, '#…/X'))!
      const ellChildDomId = (await domId('#…/X'))!
      const ellChildBox = page.locator(`#super-container-${ellChildDomId}`)

      const readSecondBadge = () =>
        ellChildBox.evaluate(root => {
          const marks = [...root.querySelectorAll('.item > .content mark.label')] as HTMLElement[]
          const second = marks[1]
          let clickArgs: { tag: string; reltag: string } | null = null
          const w = window as any
          const orig = w._handleTagClick
          w._handleTagClick = (_id: string, tag: string, reltag: string, ev: Event) => {
            clickArgs = { tag, reltag }
            ev.preventDefault()
            ev.stopPropagation()
          }
          try {
            second.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
          } finally {
            w._handleTagClick = orig
          }
          return {
            count: marks.length,
            firstText: (marks[0]?.textContent ?? '').trim(),
            secondText: (second?.textContent ?? '').trim(),
            secondTitle: second?.getAttribute('title') ?? '',
            clickArgs,
          }
        })

      // Searching `#…`: prefix rule matches and legitimately returns `#…/x`, overriding sibling `#/x`
      await selectAndBlur('#…')
      await expect(ellParentBox.locator('.container.target')).toBeVisible({ timeout: 5_000 })
      const showMore = page.locator('.column:not(.hidden) .toggle.show').first()
      if (await showMore.isVisible()) await showMore.click()
      await expect(ellChildBox.locator('.item > .content mark.label')).toHaveCount(2, { timeout: 5_000 })
      expect(
        await readSecondBadge(),
        'prefix match on literal ellipsis parent displays …/x and passes #…/x to click handler',
      ).toEqual({
        count: 2,
        firstText: '…/X',
        secondText: '…/x',
        secondTitle: '#…/x',
        clickArgs: { tag: '#…/x', reltag: '#…/x' },
      })

      // Selecting by `id:`: no shortening rule matches, so the sibling rule's `#/x` (`x`) stays intact
      await selectAndBlur(`id:${ellChildSavedId}`)
      await expect(ellChildBox.locator('.container.target')).toBeVisible({ timeout: 5_000 })
      await expect(ellChildBox.locator('.item > .content mark.label').nth(1)).toHaveText('x', { timeout: 5_000 })
      expect(
        await readSecondBadge(),
        'without prefix/selected match sibling rule keeps x and passes #/x to click handler',
      ).toEqual({
        count: 2,
        firstText: '…/X',
        secondText: 'x',
        secondTitle: '#…/x',
        clickArgs: { tag: '#…/x', reltag: '#/x' },
      })
    })
    expect(errors, 'no console errors or pageerrors in Part C row').toEqual([])
  } finally {
    await context.close()
  }
})

test('do-not-disturb mode: toolbar button turns on, holds new waiting row behind orange row across two pages, and clicking orange row turns off with held row on top', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, hasTouch: false })
  const errors: string[] = []
  const pageErrors: string[] = []
  const rowDialogs: string[] = []
  const watch = (p: Page, tag: string) => {
    p.on('dialog', dialog => {
      if (dialog.type() != 'beforeunload') rowDialogs.push(`${tag} ${dialog.type()}: ${dialog.message()}`)
      void dialog.accept()
    })
    p.on(
      'console',
      msg =>
        void (
          msg.type() == 'error' &&
          !/ERR_NAME_NOT_RESOLVED|#template\/example|missing (?:hidden tag: #)?(?:dependencies: )?agent\/vault/.test(msg.text()) &&
          errors.push(`${tag}: ${msg.text()}`)
        ),
    )
    p.on('pageerror', err => void pageErrors.push(`${tag} pageerror: ${err.message}`))
  }
  const allSaved = (p: Page) =>
    expect.poll(() => p.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)
  const mainWidget = (p: Page) => p.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
  const delWidget = (p: Page) => p.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').nth(1)
  const mainRowNames = (p: Page) =>
    p.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const delRowNames = (p: Page) =>
    p.evaluate(() => {
      const del = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !!w._delegated,
      )
      return [...(del?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const guestNames = (p: Page) =>
    p.evaluate(() =>
      [...document.querySelectorAll('.key-buttons-guests > button')]
        .filter(b => !(b as HTMLElement).hidden && getComputedStyle(b).display != 'none')
        .map(b => (b as HTMLElement).dataset.guest ?? ''),
    )
  const dndButtonState = (p: Page) =>
    p.evaluate(() => {
      const btn = document.querySelector('.key-buttons-guests > button[data-guest="dnd"]') as HTMLElement | null
      if (!btn) return null
      return { title: btn.title, color: getComputedStyle(btn).color }
    })
  const dndRowInfo = (p: Page) =>
    p.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      ) as HTMLElement | undefined
      const row = main?.querySelector(':scope > .dnd-row') as HTMLElement | null
      const inner = row?.querySelector(':scope > .list-item') as HTMLElement | null
      const list = main?.querySelector(':scope > .list') as HTMLElement | null
      if (!main || !row || !inner) return null
      const rect = inner.getBoundingClientRect()
      const first = list?.querySelector(':scope > .list-item-container > .list-item')
      return {
        // the room between the banner's border and the first row's, and at its left to the item's edge
        below: first ? Math.round(first.getBoundingClientRect().top - rect.bottom) : null,
        left: Math.round(rect.left - main.closest('.item')!.getBoundingClientRect().left),
        isFirstChild: main.firstElementChild === row,
        outsideList: !!list && !list.contains(row),
        count: row.getAttribute('data-dnd-count'),
        text: inner.textContent?.trim() ?? '',
        color: getComputedStyle(row).color,
        borderColor: getComputedStyle(inner).borderColor,
        backgroundColor: getComputedStyle(inner).backgroundColor,
        right: Math.round(rect.right),
        innerWidth: window.innerWidth,
      }
    })
  const shotsDir = process.env.DND_SHOTS_DIR
  const saveShot = async (p: Page, name: string) => {
    if (!shotsDir) return
    mkdirSync(shotsDir, { recursive: true })
    await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    await p.screenshot({ path: resolve(shotsDir, name) })
  }

  try {
    const a = await context.newPage()
    watch(a, 'A')
    expect(await interceptMindItems(a), 'mind.items local checkout required').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, DND_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(a, 'key_buttons'), '/_install key_buttons').toBeNull()
    await allSaved(a)
    const todoerId = (await savedId(a, '#todoer'))!
    await a.reload()
    await loaded(a)
    errors.length = 0
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted on A', timeout: 30_000 }).toBe(2)
    await allSaved(a)
    await expect
      .poll(async () => {
        const store = await serverStore(`global_store_${todoerId}`, DND_USER, DND_SECRET)
        return [store?.rows_since > 0, !!store?.bells_base, !!store?.items_base]
      }, { message: 'todoer baselines written on server', timeout: 60_000 })
      .toEqual([true, true, true])

    await a.evaluate(() => {
      window._create('#dnd_one\n#todo review the release checklist')
      window._create('#dnd_two\n#todo prepare weekly notes')
      window._create('#dnd_task\n#todo [working] check release deployment')
    })
    await allSaved(a)
    const oneId = (await savedId(a, '#dnd_one'))!
    const twoId = (await savedId(a, '#dnd_two'))!
    const taskId = (await savedId(a, '#dnd_task'))!
    await writeStore(
      'e2e-dnd-task-store',
      `global_store_${taskId}`,
      { _agent: { state: { held: 'agent', reason: 'working', epoch: 1, rev: 1, surfaced: 0, updated: Date.now() } } },
      DND_USER,
      DND_SECRET,
    )
    await expect.poll(() => delRowNames(a), { message: 'delegated task drawn in delegated widget on A', timeout: 30_000 }).toEqual(['#dnd_task'])
    const pinId = (await a.evaluate(() => {
      const container = document.querySelector('.todoer-widget')?.closest('[data-item-id]')
      return window._item('id:' + container?.getAttribute('data-item-id'), true)?.saved_id ?? null
    }))!
    const pinOrder = async () => ((await serverStore(`global_store_${pinId}`, DND_USER, DND_SECRET))?._todoer?.['#todo'] ?? '') as string

    await expect.poll(() => mainRowNames(a), { message: 'standing todos drawn on A', timeout: 30_000 }).toEqual(['#dnd_two', '#dnd_one'])
    await expect.poll(pinOrder, { message: 'standing order persisted on server', timeout: 30_000 }).toBe(`${twoId},${oneId}`)

    // Open a second page B on the same account and verify off state on both
    const b = await context.newPage()
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await expect.poll(() => mainRowNames(b), { message: 'standing todos drawn on B', timeout: 30_000 }).toEqual(['#dnd_two', '#dnd_one'])
    await expect.poll(() => dndButtonState(a), { message: 'toolbar dnd button starts dim off on A', timeout: 10_000 }).toEqual({
      title: 'Do not disturb (z)',
      color: 'rgba(255, 255, 255, 0.25)',
    })
    await expect.poll(() => dndButtonState(b), { message: 'toolbar dnd button starts dim off on B', timeout: 10_000 }).toEqual({
      title: 'Do not disturb (z)',
      color: 'rgba(255, 255, 255, 0.25)',
    })

    // 1. Click toolbar button on A to turn DND on -> orange row visible on A and synced to B
    await a.bringToFront()
    await a.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    await a.locator('.key-buttons-guests > button[data-guest="dnd"]').click({ timeout: 15_000 })
    await expect.poll(() => dndButtonState(a), { message: 'toolbar dnd button turns orange on A', timeout: 10_000 }).toEqual({
      title: 'Do not disturb is on. Turn off (z)',
      color: 'rgb(255, 170, 68)',
    })
    expect(
      (await serverStore(`global_store_${todoerId}`, DND_USER, DND_SECRET))?.dnd,
      'turning DND on writes nothing to todoer global store',
    ).toBeUndefined()
    await expect.poll(() => dndRowInfo(a), { message: 'orange row shown first above .list on A with 0 waiting', timeout: 10_000 }).toMatchObject({
      below: 7,
      left: 7,
      isFirstChild: true,
      outsideList: true,
      count: '0',
      text: 'do not disturb 0 waiting',
      color: 'rgb(255, 170, 68)',
      borderColor: 'rgb(255, 170, 68)',
      backgroundColor: 'rgb(23, 23, 23)',
    })
    await expect(delWidget(a).locator('.dnd-row'), 'delegated widget has no orange row').toHaveCount(0)
    await expect.poll(() => dndRowInfo(b), { message: 'second page B shows orange row too', timeout: 30_000 }).toMatchObject({
      isFirstChild: true,
      outsideList: true,
      count: '0',
      text: 'do not disturb 0 waiting',
    })
    await expect.poll(() => dndButtonState(b), { message: 'toolbar dnd button turns orange on B', timeout: 10_000 }).toEqual({
      title: 'Do not disturb is on. Turn off (z)',
      color: 'rgb(255, 170, 68)',
    })

    // 2. A waiting reply row arrives while DND is on -> held out of .list, orange row shows 1 waiting on both A and B
    const REPLY_CHAT =
      "#dnd_reply/0 #_agent/vault\n<<user>> check the build status\n<<agent('vault/default · run dd11ee22 · 2s')>>\n<!--inert-->\nAll checks are green and ready for review.\n<!--/inert-->"
    await b.evaluate(text => void window._create(text), REPLY_CHAT)
    await allSaved(b)
    await expect.poll(() => a.evaluate(() => !!window._item('#dnd_reply/0', true)?.saved_id), { message: 'reply chat synced to A', timeout: 30_000 }).toBe(true)
    await expect.poll(() => dndRowInfo(a), { message: 'orange row on A shows 1 waiting', timeout: 15_000 }).toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    await expect.poll(() => dndRowInfo(b), { message: 'orange row on B shows 1 waiting', timeout: 15_000 }).toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    expect(await mainRowNames(a), 'held waiting row is not in A main list').toEqual(['#dnd_two', '#dnd_one'])
    expect(await mainRowNames(b), 'held waiting row is not in B main list').toEqual(['#dnd_two', '#dnd_one'])
    expect(await pinOrder(), 'order save excludes orange row and held waiting row').toBe(`${twoId},${oneId}`)

    // 2b. Bridge hands #dnd_task back while DND is on -> held todo is drawn NEITHER in main NOR in
    //     delegated, orange row increments to 2 waiting on both A and B, and selecting #dnd_task off-list
    //     shows its actual main-list buttons (no owner/take-back button)
    await writeStore(
      'e2e-dnd-task-store',
      `global_store_${taskId}`,
      { _agent: { state: { held: 'owner', reason: 'proposal', epoch: 2, rev: 2, surfaced: 1, updated: Date.now() } } },
      DND_USER,
      DND_SECRET,
    )
    await expect.poll(() => dndRowInfo(a), { message: 'orange row on A shows 2 waiting with held todo', timeout: 30_000 }).toMatchObject({
      count: '2',
      text: 'do not disturb 2 waiting',
    })
    await expect.poll(() => dndRowInfo(b), { message: 'orange row on B shows 2 waiting with held todo', timeout: 30_000 }).toMatchObject({
      count: '2',
      text: 'do not disturb 2 waiting',
    })
    expect(await mainRowNames(a), 'held todo is not in A main list').toEqual(['#dnd_two', '#dnd_one'])
    expect(await delRowNames(a), 'held todo is not drawn in A delegated list').toEqual([])
    expect(await mainRowNames(b), 'held todo is not in B main list').toEqual(['#dnd_two', '#dnd_one'])
    expect(await delRowNames(b), 'held todo is not drawn in B delegated list').toEqual([])

    // Off-list selection of held proposal gets actual main-list buttons (no owner/take-back)
    await a.bringToFront()
    await userSet(a, '#dnd_task')
    await expect
      .poll(() => guestNames(a), { message: 'off-list held proposal gets actual main-list buttons without owner', timeout: 10_000 })
      .toEqual(['bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'window', 'up', 'down'])
    await userSet(a, '')
    await expect.poll(() => guestNames(a), { message: 'strip returns to dnd, window, and global up/down after clearing off-list target', timeout: 10_000 }).toEqual([
      'dnd',
      'window',
      'up',
      'down',
    ])

    // Desktop dark-theme shot with DND on and held todo (2 waiting) (when requested)
    await saveShot(a, 'dnd3_on_held_todo.png')

    // Phone width (375 px) check with DND on
    await a.setViewportSize({ width: 375, height: 812 })
    await expect
      .poll(() => dndRowInfo(a).then(info => (info ? [info.count, info.right <= info.innerWidth] : null)), {
        message: 'at 375 px phone width, orange row keeps count 2 and fits inside viewport',
        timeout: 10_000,
      })
      .toEqual(['2', true])
    await expect(a.locator('.key-buttons-guests > button[data-guest="dnd"]'), 'at 375 px, toolbar dnd button stays visible').toBeVisible()
    await a.setViewportSize({ width: 1280, height: 800 })
    await expect(mainWidget(a).locator(':scope > .dnd-row'), 'orange row visible back at desktop width').toBeVisible({ timeout: 10_000 })

    // 2c. A todo that the list HAS HAD comes back from a snooze while DND is on. The saved order is
    //     how the list tells a row it has shown from a new one, and it can keep the id of a todo that
    //     left: a page drops an id only where it had the row at its own last save and sees it gone, so
    //     an order saved by a window that had not seen the todo leave still has it (the owner's held
    //     1,033 ids on 2026-12-06). #dnd_one is snoozed far ahead behind the pages; once BOTH pages have
    //     saved an order without it and owe no save (neither will drop the id again), such an order is
    //     written in place, once; then the snooze's time is moved into the past and the primary page's
    //     sweep is run. The todo is held all the same (3 waiting) on both pages, and the order keeps its id
    await writeStore('e2e-dnd-one-store', `global_store_${oneId}`, { _todoer: { snoozed: Date.now() + 3_600_000 } }, DND_USER, DND_SECRET)
    await expect.poll(() => mainRowNames(a), { message: '#dnd_one, snoozed behind the page, leaves the main list on A', timeout: 30_000 }).toEqual(['#dnd_two'])
    await expect.poll(() => mainRowNames(b), { message: '#dnd_one leaves the main list on B', timeout: 30_000 }).toEqual(['#dnd_two'])
    const pinStoreName = `global_store_${pinId}`
    const pinDoc = (await storeDocId(pinStoreName, DND_USER, DND_SECRET))!
    // (a page that still owes a save of the list's order puts its own order back after the write
    // below and takes no delivery for that store, as page A did in a full gate of this change. so
    // each page must hold the order without #dnd_one, with its own last save of exactly the standing
    // todo, no save of the store queued, and the store settled with no write owed)
    const pinState = (p: Page) =>
      p.evaluate(
        ([one, two, name]) => {
          const container = document.querySelector('.todoer-widget')?.closest('[data-item-id]')
          const pin = window._item('id:' + container?.getAttribute('data-item-id'), true) as any
          const was = pin?.store?._todoer?.was?.['#todo']
          return {
            order: pin?._global_store?._todoer?.['#todo'] ?? null,
            saved: typeof was?.has == 'function' && was.has(two) && !was.has(one),
            settled: !!pin && !pin.pending_task('save_global_store') && (window as any).__hiddenSettled(name) === true,
          }
        },
        [oneId, twoId, pinStoreName],
      )
    const quiet = { order: twoId, saved: true, settled: true }
    await expect
      .poll(async () => [await pinState(a), await pinState(b)], { message: 'both pages hold the order without #dnd_one, saved and settled', timeout: 30_000 })
      .toEqual([quiet, quiet])
    expect(await pinOrder(), 'the saved order is without the snoozed todo').toBe(twoId)
    const staleOrder = `${twoId},${oneId}`
    const pinStore = await serverStore(pinStoreName, DND_USER, DND_SECRET)
    await writeStore(pinDoc, pinStoreName, { ...pinStore, _todoer: { ...pinStore._todoer, '#todo': staleOrder } }, DND_USER, DND_SECRET)
    await expect.poll(async () => (await pinState(a)).order, { message: 'A has the order with the snoozed todo', timeout: 30_000 }).toBe(staleOrder)
    await expect.poll(async () => (await pinState(b)).order, { message: 'B has the order with the snoozed todo', timeout: 30_000 }).toBe(staleOrder)
    const primary = (await a.evaluate(() => (window as any)._primary)) ? a : b
    expect(await primary.evaluate(() => (window as any)._primary), 'one of the two pages is the primary instance (the only one that sweeps)').toBe(true)
    await primary.evaluate(id => void ((window._item('id:' + id, true) as any).global_store._todoer.snoozed = Date.now() - 1000), oneId)
    await primary.evaluate(() => (window._item('#todoer') as any).eval('_on_welcome()'))
    await expect.poll(() => dndRowInfo(a), { message: 'orange row on A shows 3 waiting with the woken todo', timeout: 30_000 }).toMatchObject({
      count: '3',
      text: 'do not disturb 3 waiting',
    })
    await expect.poll(() => dndRowInfo(b), { message: 'orange row on B shows 3 waiting with the woken todo', timeout: 30_000 }).toMatchObject({
      count: '3',
      text: 'do not disturb 3 waiting',
    })
    // (the wake's own record stands, since no list took the todo into its order: a list that draws it clears the marks at its save)
    await expect
      .poll(
        async () => {
          const t = (await serverStore(`global_store_${oneId}`, DND_USER, DND_SECRET))?._todoer
          return t ? { snoozed: t.snoozed, by: t.wake?.by ?? null, matched: typeof t.unsnoozed == 'number' && t.wake?.at === t.unsnoozed } : null
        },
        { message: "the sweep woke #dnd_one: a zero snooze beside its time, and the timer's mark", timeout: 30_000 },
      )
      .toEqual({ snoozed: 0, by: 'timer', matched: true })
    expect(await mainRowNames(a), 'the woken todo is not in A main list').toEqual(['#dnd_two'])
    expect(await mainRowNames(b), 'the woken todo is not in B main list').toEqual(['#dnd_two'])
    expect(await pinOrder(), 'the saved order still has the woken todo').toBe(`${twoId},${oneId}`)

    // 3. Click the orange row on A -> turns DND off across both pages (via storage event) and the
    //    three held rows return at the top ahead of the standing row
    await mainWidget(a).locator(':scope > .dnd-row').click({ timeout: 15_000 })
    await expect(mainWidget(a).locator(':scope > .dnd-row'), 'orange row disappears on A').toHaveCount(0, { timeout: 10_000 })
    await expect
      .poll(
        () =>
          mainRowNames(a).then(rows =>
            rows.length === 4 ? [[...rows.slice(0, 3)].sort(), rows.slice(3)] : rows,
          ),
        { message: 'the three held rows stand at top of A main list above the standing row', timeout: 15_000 },
      )
      .toEqual([['#dnd_one', '#dnd_reply/0', '#dnd_task'], ['#dnd_two']])
    await expect.poll(() => dndButtonState(a), { message: 'toolbar dnd button returns to dim off on A', timeout: 10_000 }).toEqual({
      title: 'Do not disturb (z)',
      color: 'rgba(255, 255, 255, 0.25)',
    })
    await expect(mainWidget(b).locator(':scope > .dnd-row'), 'orange row disappears on B').toHaveCount(0, { timeout: 30_000 })
    await expect
      .poll(
        () =>
          mainRowNames(b).then(rows =>
            rows.length === 4 ? [[...rows.slice(0, 3)].sort(), rows.slice(3)] : rows,
          ),
        { message: 'the three held rows stand at top of B main list above the standing row', timeout: 30_000 },
      )
      .toEqual([['#dnd_one', '#dnd_reply/0', '#dnd_task'], ['#dnd_two']])
    await expect.poll(() => dndButtonState(b), { message: 'toolbar dnd button returns to dim off on B', timeout: 10_000 }).toEqual({
      title: 'Do not disturb (z)',
      color: 'rgba(255, 255, 255, 0.25)',
    })
    expect(
      (await serverStore(`global_store_${todoerId}`, DND_USER, DND_SECRET))?.dnd,
      'turning DND off writes nothing to todoer global store',
    ).toBeUndefined()

    // 4. A todo held for a matched timer wake stays held in the open window after another
    //    device's order save clears `unsnoozed` and `wake` behind the pages, then shows once
    //    the mode is turned off
    const oneStoreName = `global_store_${oneId}`
    const oneState = (p: Page) =>
      p.evaluate(
        ([id, name]) => {
          const it = window._item('id:' + id, true) as any
          const t = it?._global_store?._todoer
          return {
            snoozed: typeof t?.snoozed == 'number' ? (t.snoozed > 0 ? 'future' : t.snoozed) : null,
            hasUnsnoozed: !!t && Object.hasOwn(t, 'unsnoozed'),
            hasWake: !!t && Object.hasOwn(t, 'wake'),
            by: t?.wake?.by ?? null,
            matched: typeof t?.unsnoozed == 'number' && t?.wake?.at === t?.unsnoozed,
            settled: !!it && !it.pending_task('save_global_store') && (window as any).__hiddenSettled(name) === true,
          }
        },
        [oneId, oneStoreName],
      )
    const clearedQuiet = { snoozed: 0, hasUnsnoozed: false, hasWake: false, by: null, matched: false, settled: true }
    await expect
      .poll(async () => [await oneState(a), await oneState(b)], {
        message: 'both pages cleared #dnd_one wake record after release and owe no save',
        timeout: 30_000,
      })
      .toEqual([clearedQuiet, clearedQuiet])
    await a.bringToFront()
    await a.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    await a.locator('.key-buttons-guests > button[data-guest="dnd"]').click({ timeout: 15_000 })
    await expect.poll(() => dndRowInfo(a), { message: 'orange row returns on A with 0 waiting', timeout: 10_000 }).toMatchObject({
      count: '0',
      text: 'do not disturb 0 waiting',
    })
    await expect.poll(() => dndRowInfo(b), { message: 'orange row returns on B with 0 waiting', timeout: 30_000 }).toMatchObject({
      count: '0',
      text: 'do not disturb 0 waiting',
    })
    await primary.evaluate(
      ([id, future]) => {
        const todoer = window._item('#todoer') as any
        todoer.eval(`_snooze(_item(${JSON.stringify('id:' + id)}), { time: ${future}, notify: false })`)
        todoer.eval('_rerender_todoer_widgets()')
      },
      [oneId, Date.now() + 3_600_000] as const,
    )
    await expect
      .poll(async () => [(await mainRowNames(a)).includes('#dnd_one'), (await mainRowNames(b)).includes('#dnd_one')], {
        message: '#dnd_one leaves main list on both pages when snoozed',
        timeout: 30_000,
      })
      .toEqual([false, false])
    await expect
      .poll(async () => [await oneState(a), await oneState(b)], {
        message: 'both pages hold snoozed #dnd_one and owe no save',
        timeout: 30_000,
      })
      .toEqual([
        { snoozed: 'future', hasUnsnoozed: false, hasWake: false, by: null, matched: false, settled: true },
        { snoozed: 'future', hasUnsnoozed: false, hasWake: false, by: null, matched: false, settled: true },
      ])
    await primary.evaluate(id => void ((window._item('id:' + id, true) as any).global_store._todoer.snoozed = Date.now() - 1000), oneId)
    await primary.evaluate(() => (window._item('#todoer') as any).eval('_on_welcome()'))
    await expect.poll(() => dndRowInfo(a), { message: 'orange row on A holds woken #dnd_one (1 waiting)', timeout: 30_000 }).toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    await expect.poll(() => dndRowInfo(b), { message: 'orange row on B holds woken #dnd_one (1 waiting)', timeout: 30_000 }).toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    const wokenQuiet = { snoozed: 0, hasUnsnoozed: true, hasWake: true, by: 'timer', matched: true, settled: true }
    await expect
      .poll(async () => [await oneState(a), await oneState(b)], {
        message: 'both pages hold #dnd_one timer wake and owe no save',
        timeout: 30_000,
      })
      .toEqual([wokenQuiet, wokenQuiet])
    const oneDoc = (await storeDocId(oneStoreName, DND_USER, DND_SECRET))!
    const oneStore = await serverStore(oneStoreName, DND_USER, DND_SECRET)
    expect(oneStore?._todoer?.wake?.by, 'server store carries timer wake before clearing').toBe('timer')
    const clearedTodoer = { ...oneStore._todoer }
    delete clearedTodoer.unsnoozed
    delete clearedTodoer.wake
    await writeStore(oneDoc, oneStoreName, { ...oneStore, _todoer: clearedTodoer }, DND_USER, DND_SECRET)
    await expect
      .poll(async () => [await oneState(a), await oneState(b)], {
        message: 'both pages took the cleared #dnd_one store without unsnoozed or wake',
        timeout: 30_000,
      })
      .toEqual([clearedQuiet, clearedQuiet])
    expect(await dndRowInfo(a), 'orange row on A keeps holding #dnd_one after record is cleared').toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    expect(await dndRowInfo(b), 'orange row on B keeps holding #dnd_one after record is cleared').toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    expect(await mainRowNames(a), '#dnd_one stays out of A main list after record is cleared').not.toContain('#dnd_one')
    expect(await mainRowNames(b), '#dnd_one stays out of B main list after record is cleared').not.toContain('#dnd_one')
    await a.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
    await b.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
    expect(await dndRowInfo(a), 'orange row on A still holds #dnd_one after a subsequent redraw').toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    expect(await dndRowInfo(b), 'orange row on B still holds #dnd_one after a subsequent redraw').toMatchObject({
      count: '1',
      text: 'do not disturb 1 waiting',
    })
    expect(await mainRowNames(a), '#dnd_one stays out of A main list after redraw').not.toContain('#dnd_one')
    expect(await mainRowNames(b), '#dnd_one stays out of B main list after redraw').not.toContain('#dnd_one')
    await mainWidget(a).locator(':scope > .dnd-row').click({ timeout: 15_000 })
    await expect(mainWidget(a).locator(':scope > .dnd-row'), 'orange row disappears on A after step 4 release').toHaveCount(0, { timeout: 10_000 })
    await expect(mainWidget(b).locator(':scope > .dnd-row'), 'orange row disappears on B after step 4 release').toHaveCount(0, { timeout: 30_000 })
    await expect
      .poll(() => mainRowNames(a).then(rows => [...rows].sort()), { message: '#dnd_one shows on A when DND turns off', timeout: 15_000 })
      .toEqual(['#dnd_one', '#dnd_reply/0', '#dnd_task', '#dnd_two'])
    await expect
      .poll(() => mainRowNames(b).then(rows => [...rows].sort()), { message: '#dnd_one shows on B when DND turns off', timeout: 30_000 })
      .toEqual(['#dnd_one', '#dnd_reply/0', '#dnd_task', '#dnd_two'])

    expect(rowDialogs, 'no unexpected dialogs in DND row').toEqual([])
    expect(errors, 'no console errors in DND row').toEqual([])
    expect(pageErrors, 'no pageerrors in DND row').toEqual([])
  } finally {
    await context.close()
  }
})

test('wait button and drag onto do-not-disturb row hold standing todos behind the orange row and return both at the top on release', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', WAIT_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(WAIT_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, hasTouch: false })
  const errors: string[] = []
  const pageErrors: string[] = []
  const rowDialogs: string[] = []
  const page = await context.newPage()
  page.on('dialog', dialog => {
    if (dialog.type() != 'beforeunload') rowDialogs.push(`${dialog.type()}: ${dialog.message()}`)
    void dialog.accept()
  })
  page.on(
    'console',
    msg =>
      void (
        msg.type() == 'error' &&
        !/ERR_NAME_NOT_RESOLVED|#template\/example|missing (?:hidden tag: #)?(?:dependencies: )?agent\/vault/.test(msg.text()) &&
        errors.push(msg.text())
      ),
  )
  page.on('pageerror', err => void pageErrors.push(err.message))
  const shotsDir = resolve('../../tmp/shots')
  const saveShot = async (name: string) => {
    if (!existsSync(shotsDir)) return
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    await page.screenshot({ path: resolve(shotsDir, name) })
  }
  const allSaved = () =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)
  const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
  const delWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').nth(1)
  const delRowNames = () =>
    page.evaluate(() => {
      const del = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && w._delegated,
      )
      return [...(del?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      )
    })
  const mainRowNames = () =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      )
    })
  const dndInfo = () =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      const row = main?.querySelector(':scope > .dnd-row') as HTMLElement | null
      const inner = row?.querySelector(':scope > .list-item') as HTMLElement | null
      if (!row || !inner) return null
      return {
        count: row.getAttribute('data-dnd-count'),
        text: inner.textContent?.trim() ?? '',
        kids: row.children.length,
      }
    })
  const selectRow = async (name: string) => {
    await userSet(page, name)
    await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 5_000 }).toBe(name)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  }

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, WAIT_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await allSaved()
    const todoerId = (await savedId(page, '#todoer'))!
    await page.reload()
    await loaded(page)
    errors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await allSaved()
    await expect
      .poll(
        async () => {
          const store = await serverStore(`global_store_${todoerId}`, WAIT_USER, WAIT_SECRET)
          return [store?.rows_since > 0, !!store?.bells_base, !!store?.items_base]
        },
        { message: 'todoer baselines written on server', timeout: 60_000 },
      )
      .toEqual([true, true, true])
    const REPLY_CHAT =
      "#wb_reply/0 #_agent/vault\n<<user>> check the build status\n<<agent('vault/default · run aa22bb33 · 2s')>>\n<!--inert-->\nReady for review.\n<!--/inert-->"
    await page.evaluate(replyText => {
      window._create('#wb_one\n#todo review quarterly plan')
      window._create('#wb_two\n#todo reply to design note')
      window._create('#wb_three\n#todo check build queue')
      window._create('#wb_del\n#todo delegated follow-up')
      window._create(replyText)
    }, REPLY_CHAT)
    await allSaved()
    const oneId = (await savedId(page, '#wb_one'))!
    const twoId = (await savedId(page, '#wb_two'))!
    const threeId = (await savedId(page, '#wb_three'))!
    const delId = (await savedId(page, '#wb_del'))!
    const replyId = (await savedId(page, '#wb_reply/0'))!
    const delStoreDoc = (await storeDocId(`global_store_${delId}`, WAIT_USER, WAIT_SECRET)) ?? 'e2e-wb-store-del'
    await writeStore(
      delStoreDoc,
      `global_store_${delId}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 0, rev: 1, updated: Date.now(), worktree: null, phase: 'idle', acked: {} } } },
      WAIT_USER,
      WAIT_SECRET,
    )
    await expect.poll(delRowNames, { message: '#wb_del shown in delegated widget', timeout: 30_000 }).toEqual(['#wb_del'])
    const pinId = (await page.evaluate(() => {
      const container = document.querySelector('.todoer-widget')?.closest('[data-item-id]')
      return window._item('id:' + container?.getAttribute('data-item-id'), true)?.saved_id ?? null
    }))!
    const pinOrder = async () => ((await serverStore(`global_store_${pinId}`, WAIT_USER, WAIT_SECRET))?._todoer?.['#todo'] ?? '') as string

    await expect.poll(mainRowNames, { message: 'standing todos and reply row drawn', timeout: 30_000 }).toEqual([
      '#wb_reply/0',
      '#wb_three',
      '#wb_two',
      '#wb_one',
    ])
    await expect.poll(pinOrder, { message: 'standing order persisted', timeout: 30_000 }).toBe(`${replyId},${threeId},${twoId},${oneId}`)

    await selectRow('#wb_one')
    await saveShot('wb_list_before.png')

    // 1. Snooze dialog shows the wait moon button first in row 1 at desktop and 375 px widths
    await page.keyboard.press('s')
    const waitBtn = page.locator('.snooze-modal .row:first-child .button.wait[data-label="wait"][title="wait: behind do not disturb"]')
    await expect(waitBtn, 'wait button visible in snooze dialog').toBeVisible({ timeout: 5_000 })
    await saveShot('wb_dialog_desktop.png')

    await page.setViewportSize({ width: 375, height: 812 })
    await expect(waitBtn, 'wait button visible at 375 px').toBeVisible({ timeout: 5_000 })
    const row375 = await page.evaluate(() => {
      const row = document.querySelector('.snooze-modal .row:first-child') as HTMLElement
      const rr = row.getBoundingClientRect()
      const btns = [...row.querySelectorAll('.button')].map(el => {
        const r = el.getBoundingClientRect()
        return { label: el.getAttribute('data-label') || el.textContent?.trim() || '', left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }
      })
      return { clientW: row.clientWidth, scrollW: row.scrollWidth, rowLeft: rr.left, rowRight: rr.right, vw: window.innerWidth, btns }
    })
    expect(row375.btns.map(b => b.label), 'all eight first-row buttons in order at 375 px').toEqual(['wait', '1h', '3h', '6h', '1d', '3d', '7d', '28d'])
    expect(row375.scrollW, 'first row does not overflow at 375 px').toBeLessThanOrEqual(row375.clientW)
    expect(
      row375.btns.every(b => Math.abs(b.top - row375.btns[0].top) <= 1 && Math.abs(b.bottom - row375.btns[0].bottom) <= 1 && b.left >= row375.rowLeft && b.right <= row375.rowRight),
      `all eight buttons sit on one line inside row at 375 px: ${JSON.stringify(row375)}`,
    ).toBe(true)
    await saveShot('wb_dialog_375.png')

    await page.setViewportSize({ width: 1280, height: 800 })
    await waitBtn.click()
    await expect(page.locator('.snooze-modal'), 'wait button closes snooze dialog').toBeHidden({ timeout: 5_000 })
    await expect.poll(dndInfo, { message: 'wait turns DND on and counts #wb_one', timeout: 15_000 }).toEqual({
      count: '1',
      text: 'do not disturb 1 waiting',
      kids: 1,
    })
    await expect.poll(mainRowNames, { message: '#wb_one left main list', timeout: 15_000 }).toEqual(['#wb_reply/0', '#wb_three', '#wb_two'])
    await expect
      .poll(async () => (await serverStore(`global_store_${oneId}`, WAIT_USER, WAIT_SECRET))?._todoer ?? null, { timeout: 15_000 })
      .toMatchObject({ snoozed: 0, wake: { by: 'wait' } })
    const oneStore = (await serverStore(`global_store_${oneId}`, WAIT_USER, WAIT_SECRET))?._todoer
    expect(oneStore.wake.at, 'wait mark matches unsnoozed').toBe(oneStore.unsnoozed)
    expect(oneStore.snooze_count, 'wait does not raise snooze_count').toBeUndefined()
    expect(oneStore.notify, 'wait omits notify').toBeUndefined()
    await saveShot('wb_list_after.png')

    const readHover = () =>
      page.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find(
          (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
        )
        const row = main?.querySelector(':scope > .dnd-row') as HTMLElement | null
        const inner = row?.querySelector(':scope > .list-item') as HTMLElement | null
        const done = main?.querySelector(':scope > .done.bin') as HTMLElement | null
        const clone = main?.querySelector('.list > .list-item-container.sortable-drag') as HTMLElement | null
        if (!main || !row || !inner) return null
        return {
          dragging: main.classList.contains('dragging'),
          ghost: !!row.querySelector(':scope > .list-item-container'),
          doneKids: done?.children.length ?? 0,
          bg: getComputedStyle(inner).backgroundColor,
          border: getComputedStyle(inner).borderColor,
          outerHeight: Math.round(row.getBoundingClientRect().height),
          cloneColor: clone ? getComputedStyle(clone).color : null,
        }
      })

    // 2a. Detour: todo #wb_two crosses the orange row and is released over empty space below the list -> stays, no wait mark
    const dndBox = (await mainWidget.locator(':scope > .dnd-row > .list-item').boundingBox())!
    const twoBox0 = (await mainWidget.locator('.list > .list-item-container', { hasText: '#wb_two' }).locator(':scope > .list-item').boundingBox())!
    await page.mouse.move(twoBox0.x + 24, twoBox0.y + twoBox0.height / 2)
    await page.mouse.down()
    await page.mouse.move(twoBox0.x + 24, twoBox0.y + twoBox0.height / 2 - 8, { steps: 4 })
    await expect.poll(() => readHover().then(h => h?.dragging), { message: 'drag started for #wb_two detour', timeout: 5_000 }).toBe(true)
    await page.mouse.move(dndBox.x + dndBox.width / 2, dndBox.y + dndBox.height / 2, { steps: 12 })
    await expect.poll(() => readHover().then(h => h?.ghost), { message: '#wb_two placeholder entered orange row', timeout: 5_000 }).toBe(true)
    // move outside the widget to empty space below the list without crossing .list so Sortable keeps e.to === dnd_row
    await page.mouse.move(1220, dndBox.y + dndBox.height / 2, { steps: 8 })
    await page.mouse.move(1220, 620, { steps: 8 })
    await page.mouse.move(dndBox.x + 40, 620, { steps: 8 })
    expect((await readHover())?.ghost, 'placeholder still in orange row at release over empty space').toBe(true)
    await page.mouse.up()
    await expect.poll(() => readHover().then(h => h?.dragging), { timeout: 5_000 }).toBe(false)
    await expect.poll(mainRowNames, { message: '#wb_two stays after off-banner release', timeout: 10_000 }).toEqual([
      '#wb_reply/0',
      '#wb_three',
      '#wb_two',
    ])
    expect(await dndInfo(), 'orange row count unchanged after off-banner release').toEqual({
      count: '1',
      text: 'do not disturb 1 waiting',
      kids: 1,
    })
    expect(
      await page.evaluate(() => (window._item('#wb_two', true) as any)?._global_store?._todoer?.wake ?? null),
      '#wb_two local store has no wake mark after off-banner release',
    ).toBeNull()
    expect(
      (await serverStore(`global_store_${twoId}`, WAIT_USER, WAIT_SECRET))?._todoer?.wake ?? null,
      '#wb_two server store has no wake mark after off-banner release',
    ).toBeNull()

    // 2b. Detour: reply row #wb_reply/0 crosses the done bin and is released over the orange row -> stays, reply not cleared
    const replyBox = (await mainWidget.locator('.list > .list-item-container[data-waits="reply"] > .list-item').boundingBox())!
    await page.mouse.move(replyBox.x + 24, replyBox.y + replyBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(replyBox.x + 34, replyBox.y + replyBox.height / 2, { steps: 4 })
    await expect.poll(() => readHover().then(h => h?.dragging), { message: 'drag started for reply detour', timeout: 5_000 }).toBe(true)
    const doneBox = (await mainWidget.locator(':scope > .done.bin').boundingBox())!
    await page.mouse.move(doneBox.x + doneBox.width / 2, doneBox.y + doneBox.height / 2, { steps: 12 })
    await expect.poll(() => readHover().then(h => h?.doneKids), { message: 'reply placeholder entered done bin', timeout: 5_000 }).toBe(1)
    // move straight up above the bins and left onto the orange row without re-entering .list
    await page.mouse.move(doneBox.x + doneBox.width / 2, dndBox.y + dndBox.height / 2, { steps: 8 })
    await page.mouse.move(dndBox.x + dndBox.width / 2, dndBox.y + dndBox.height / 2, { steps: 10 })
    expect(await readHover().then(h => [h?.doneKids, h?.ghost]), 'done bin stays Sortable target while pointer hovers orange row').toEqual([1, false])
    await page.mouse.up()
    await expect.poll(() => readHover().then(h => h?.dragging), { timeout: 5_000 }).toBe(false)
    await expect.poll(mainRowNames, { message: '#wb_reply/0 stays after release over orange row', timeout: 10_000 }).toEqual([
      '#wb_reply/0',
      '#wb_three',
      '#wb_two',
    ])
    expect((await readHover())?.doneKids, 'done bin empty after refused reply release').toBe(0)
    expect(
      await page.evaluate(() => (window._item('#wb_reply/0', true) as any)?._global_store?._todoer?.cleared ?? null),
      '#wb_reply/0 local store not cleared',
    ).toBeNull()
    expect(
      (await serverStore(`global_store_${replyId}`, WAIT_USER, WAIT_SECRET))?._todoer?.cleared ?? null,
      '#wb_reply/0 server store not cleared',
    ).toBeNull()

    // 2b2. Cross-widget detour: delegated #wb_del crosses its Owner bin and is released on the main widget's orange row -> stays delegated
    const readDelHover = () =>
      page.evaluate(() => {
        const del = [...document.querySelectorAll('.todoer-widget')].find(
          (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && w._delegated,
        )
        const owner = del?.querySelector(':scope > .owner.bin') as HTMLElement | null
        return del ? { dragging: del.classList.contains('dragging'), ownerKids: owner?.children.length ?? 0 } : null
      })
    const delBox = (await delWidget.locator('.list > .list-item-container', { hasText: '#wb_del' }).locator(':scope > .list-item').boundingBox())!
    await page.mouse.move(delBox.x + 24, delBox.y + delBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(delBox.x + 34, delBox.y + delBox.height / 2, { steps: 4 })
    await expect.poll(() => readDelHover().then(h => h?.dragging), { message: 'drag started for #wb_del cross-widget detour', timeout: 5_000 }).toBe(true)
    const ownerBox = (await delWidget.locator(':scope > .owner.bin').boundingBox())!
    const mainDndBox = (await mainWidget.locator(':scope > .dnd-row > .list-item').boundingBox())!
    await page.mouse.move(ownerBox.x + ownerBox.width / 2, ownerBox.y + ownerBox.height / 2, { steps: 12 })
    await expect.poll(() => readDelHover().then(h => h?.ownerKids), { message: '#wb_del placeholder entered Owner bin', timeout: 5_000 }).toBe(1)
    await page.mouse.move(ownerBox.x + ownerBox.width / 2, mainDndBox.y + mainDndBox.height / 2, { steps: 10 })
    await page.mouse.move(mainDndBox.x + mainDndBox.width / 2, mainDndBox.y + mainDndBox.height / 2, { steps: 10 })
    expect(
      [await readDelHover().then(h => h?.ownerKids), await readHover().then(h => h?.ghost)],
      'Owner bin stays Sortable target while pointer hovers main orange banner',
    ).toEqual([1, false])
    await page.mouse.up()
    await expect.poll(() => readDelHover().then(h => h?.dragging), { timeout: 5_000 }).toBe(false)
    await expect.poll(delRowNames, { message: '#wb_del stays in delegated list after cross-widget release', timeout: 10_000 }).toEqual(['#wb_del'])
    await expect.poll(mainRowNames, { message: 'main list unchanged after cross-widget release', timeout: 10_000 }).toEqual([
      '#wb_reply/0',
      '#wb_three',
      '#wb_two',
    ])
    expect((await readDelHover())?.ownerKids, 'Owner bin empty after refused cross-widget release').toBe(0)
    expect(
      await page.evaluate(() => {
        const it = window._item('#wb_del', true) as any
        const pending = (window._item('#todoer', true) as any)?.eval?.('_pending_commands()') ?? {}
        return { held: it?._global_store?._agent?.state?.held ?? null, pending: it ? (pending[it.id] ?? null) : null }
      }),
      '#wb_del local store stays agent-held with no pending take-back command',
    ).toEqual({ held: 'agent', pending: null })
    const delServer = await serverStore(`global_store_${delId}`, WAIT_USER, WAIT_SECRET)
    expect(delServer?._agent?.state?.held ?? null, '#wb_del server store stays agent-held').toBe('agent')
    expect(delServer?._todoer?.wake ?? null, '#wb_del server store has no wake mark').toBeNull()
    expect(await commands(WAIT_USER, WAIT_SECRET), 'no take-back command enqueued on server').toEqual([])

    // 2c. Direct drop: dragging #wb_two onto the orange row lights it up without growing the OUTER .dnd-row height
    const twoBox = (await mainWidget.locator('.list > .list-item-container', { hasText: '#wb_two' }).locator(':scope > .list-item').boundingBox())!
    await page.mouse.move(twoBox.x + 24, twoBox.y + twoBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(twoBox.x + 24, twoBox.y + twoBox.height / 2 - 8, { steps: 4 })
    await expect.poll(() => readHover().then(h => [h?.dragging, h?.ghost]), { message: 'drag started before hovering orange row', timeout: 5_000 }).toEqual([true, false])
    const dndOuterBefore = (await readHover())!.outerHeight
    await page.mouse.move(dndBox.x + dndBox.width / 2, dndBox.y + dndBox.height / 2, { steps: 16 })
    await expect
      .poll(readHover, { message: 'orange row lights up under dragged todo without growing outer row', timeout: 10_000 })
      .toMatchObject({
        ghost: true,
        bg: 'rgba(255, 170, 68, 0.28)',
        border: 'rgb(255, 204, 102)',
        outerHeight: dndOuterBefore,
        cloneColor: 'rgb(255, 170, 68)',
      })
    await saveShot('wb_drag_over.png')
    await page.mouse.up()

    await expect.poll(dndInfo, { message: 'orange row counts #wb_two and keeps only its banner child', timeout: 15_000 }).toEqual({
      count: '2',
      text: 'do not disturb 2 waiting',
      kids: 1,
    })
    await expect.poll(mainRowNames, { message: '#wb_two left main list', timeout: 15_000 }).toEqual(['#wb_reply/0', '#wb_three'])
    await expect.poll(pinOrder, { message: 'order save excludes waited todos and orange row', timeout: 15_000 }).toBe(`${replyId},${threeId}`)

    // 3. Turning DND off brings both back at the top and clears their wake marks on order save
    await mainWidget.locator(':scope > .dnd-row').click({ timeout: 15_000 })
    await expect(mainWidget.locator(':scope > .dnd-row'), 'orange row hidden after release').toHaveCount(0, { timeout: 10_000 })
    await expect.poll(mainRowNames, { message: 'both waited todos return at top above #wb_reply/0 and #wb_three', timeout: 15_000 }).toEqual([
      '#wb_two',
      '#wb_one',
      '#wb_reply/0',
      '#wb_three',
    ])
    await expect.poll(pinOrder, { message: 'released order saved with waited todos on top', timeout: 15_000 }).toBe(`${twoId},${oneId},${replyId},${threeId}`)
    await expect
      .poll(
        async () => [
          (await serverStore(`global_store_${oneId}`, WAIT_USER, WAIT_SECRET))?._todoer?.wake ?? null,
          (await serverStore(`global_store_${twoId}`, WAIT_USER, WAIT_SECRET))?._todoer?.wake ?? null,
        ],
        { message: 'order save clears wait marks', timeout: 15_000 },
      )
      .toEqual([null, null])

    expect(await commands(WAIT_USER, WAIT_SECRET), 'still no task commands after release').toEqual([])
    expect(await delRowNames(), '#wb_del still delegated after release').toEqual(['#wb_del'])

    // 4. Stacked main lists: upper list's only todo into its red bin, released near bottom of lower orange banner, refuses delete
    const topText = 'keep upper #todo #wb_top'
    const { stackId, topId } = await page.evaluate(txt => ({
      stackId: (window._create('#wb_top\n<<todoer_widget({tags: "wb_top"})>>\n<<todoer_widget()>>\n#_todoer') as any).id as string,
      topId: (window._create(txt) as any).id as string,
    }), topText)
    await allSaved()
    const [topSavedId, stackSavedId] = await page.evaluate(
      ([tid, sid]) => [window._item('id:' + tid, true)?.saved_id ?? null, window._item('id:' + sid, true)?.saved_id ?? null],
      [topId, stackId],
    )
    expect(topSavedId && stackSavedId, 'upper todo and stack item saved').toBeTruthy()
    await selectRow('#wb_top')
    await page.evaluate(() => (window._item('#todoer') as any).eval('_dnd_toggle(true)'))
    const stackItem = page.locator(`.column:not(.hidden) .super-container#super-container-${stackId}:not(.hidden)`)
    const upperWidget = stackItem.locator('.todoer-widget').nth(0)
    const lowerWidget = stackItem.locator('.todoer-widget').nth(1)
    await expect(upperWidget.locator(':scope > .dnd-row > .list-item'), 'upper orange banner visible').toBeVisible({ timeout: 15_000 })
    await expect(lowerWidget.locator(':scope > .dnd-row > .list-item'), 'lower orange banner visible').toBeVisible({ timeout: 15_000 })
    const upperRowIds = () =>
      upperWidget.evaluate(w => [...w.querySelectorAll('.list > .list-item-container[data-id]')].map(r => window._item(r.getAttribute('data-id')!, true)?.saved_id ?? null))
    const stackOrder = async () => ((await serverStore(`global_store_${stackSavedId}`, WAIT_USER, WAIT_SECRET))?._todoer?.['#todo,#wb_top'] ?? '') as string
    await expect.poll(upperRowIds, { message: 'upper list holds only its single todo', timeout: 15_000 }).toEqual([topSavedId])
    await expect.poll(stackOrder, { message: 'upper list order persisted', timeout: 30_000 }).toBe(topSavedId)
    await lowerWidget.locator(':scope > .dnd-row > .list-item').scrollIntoViewIfNeeded()
    const readUpperHover = () =>
      upperWidget.evaluate(w => ({
        dragging: w.classList.contains('dragging'),
        cancelKids: w.querySelector(':scope > .cancel.bin')?.children.length ?? 0,
        listNonDragKids: w.querySelectorAll('.list > .list-item-container:not(.sortable-drag)').length,
      }))
    const upperRowBox = (await upperWidget.locator('.list > .list-item-container > .list-item').boundingBox())!
    const upperDndBox = (await upperWidget.locator(':scope > .dnd-row > .list-item').boundingBox())!
    await page.mouse.move(upperRowBox.x + 24, upperRowBox.y + upperRowBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(upperRowBox.x + 34, upperRowBox.y + upperRowBox.height / 2, { steps: 4 })
    await expect.poll(() => readUpperHover().then(h => h.dragging), { message: 'drag started for upper-list todo', timeout: 5_000 }).toBe(true)
    const upperCancelBox = (await upperWidget.locator(':scope > .cancel.bin').boundingBox())!
    await page.mouse.move(upperCancelBox.x + upperCancelBox.width / 2, upperCancelBox.y + upperCancelBox.height / 2, { steps: 12 })
    await expect.poll(readUpperHover, { message: 'upper todo in red bin with source list empty aside from fallback copy', timeout: 5_000 }).toEqual({ dragging: true, cancelKids: 1, listNonDragKids: 0 })
    const lowerDndBox = (await lowerWidget.locator(':scope > .dnd-row > .list-item').boundingBox())!
    expect(lowerDndBox.y, 'lower orange banner sits below upper orange banner').toBeGreaterThan(upperDndBox.y)
    const relX = lowerDndBox.x + 24
    const relY = lowerDndBox.y + lowerDndBox.height - 2
    await page.mouse.move(upperCancelBox.x + upperCancelBox.width / 2, relY, { steps: 10 })
    await page.mouse.move(relX, relY, { steps: 10 })
    const preRelease = await lowerWidget.evaluate((lw, pt) => {
      const banner = lw.querySelector(':scope > .dnd-row > .list-item')
      const hit = document.elementFromPoint(pt.x, pt.y)
      return { inBanner: !!(banner && hit && (hit === banner || banner.contains(hit))), lowerGhost: !!lw.querySelector(':scope > .dnd-row > .list-item-container') }
    }, { x: relX, y: relY })
    expect(preRelease, 'element under release point is inside lower orange banner').toEqual({ inBanner: true, lowerGhost: false })
    expect(await readUpperHover(), 'red bin holds dragged row right before mouse-up').toEqual({ dragging: true, cancelKids: 1, listNonDragKids: 0 })
    await page.mouse.up()
    await expect.poll(() => readUpperHover().then(h => h.dragging), { timeout: 5_000 }).toBe(false)
    await allSaved()
    await expect.poll(upperRowIds, { message: 'upper todo stands in its list again after release', timeout: 10_000 }).toEqual([topSavedId])
    expect((await readUpperHover()).cancelKids, 'red bin empty after refused release').toBe(0)
    expect(
      await page.evaluate(id => { const it = window._item('id:' + id, true) as any; return it ? { text: it.text, wake: it._global_store?._todoer?.wake ?? null } : null }, topSavedId),
      'upper todo still exists locally with no wake mark',
    ).toEqual({ text: topText, wake: null })
    expect((await db.collection('items').doc(topSavedId!).get()).exists, 'upper todo document still exists on server').toBe(true)
    expect(await serverText(topSavedId!, WAIT_SECRET), 'upper todo text unchanged on server').toBe(topText)
    expect((await serverStore(`global_store_${topSavedId}`, WAIT_USER, WAIT_SECRET))?._todoer?.wake ?? null, 'upper todo server store has no wake mark').toBeNull()
    expect(await stackOrder(), 'upper list order store unchanged on server').toBe(topSavedId)

    expect(rowDialogs, 'no unexpected dialogs').toEqual([])
    expect(errors, 'no console errors').toEqual([])
    expect(pageErrors, 'no pageerrors').toEqual([])
  } finally {
    await context.close()
  }
})

test('desktop bar fits by handed count: 8 buttons inline and 12 on two rows at 677 px, 12 inline at 719 px, and linked steps keep scroll bounded', async ({ browser }) => {
  const db = firestore()
  const deleteDocs = async (ids: Iterable<string>) => {
    const list = [...new Set(ids)]
    let failed = 0
    for (let i = 0; i < list.length; i += 400) {
      const slice = list.slice(i, i + 400)
      const batch = db.batch()
      for (const id of slice) batch.delete(db.collection('items').doc(id))
      await batch.commit().catch(() => void (failed += slice.length))
    }
    return failed
  }
  await deleteDocs((await db.collection('items').where('user', '==', BAR_ROWS_USER.uid).get()).docs.map(d => d.id))
  await db.collection('users').doc(BAR_ROWS_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 677, height: 800 }, deviceScaleFactor: 2, hasTouch: false })
  const page = await context.newPage()
  let peer: Page | null = null
  const rowDialogs: string[] = []
  const errors: string[] = []
  const createdIds = new Set<string>()
  let undeleted = 0
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  const watch = (p: Page, tag: string) => {
    p.on('dialog', d => (d.type() == 'beforeunload' ? void d.accept() : (rowDialogs.push(`${tag}: ${d.type()}: ${d.message()}`), void d.dismiss())))
    p.on('console', m => {
      if (m.type() != 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(m.text())) return
      const loc = m.location()
      const err = { text: m.text(), location: loc, argsCount: m.args().length }
      const opts = { emulatorHost, projectId }
      if (!isEmulatorChannel400(err, opts) && !isEmulatorWriteTerminate400(err, opts)) {
        errors.push(loc.url ? `${tag}: ${m.text()} (${loc.url})` : `${tag}: ${m.text()}`)
      }
    })
    p.on('pageerror', err => void errors.push(`${tag}: pageerror: ${err.message}`))
  }
  watch(page, 'p1')

  const allSaved = async () => {
    await expect.poll(() => page.evaluate(() => window.__items.every((i: any) => i.savedId && !i.saving && !i.saveTask && !i.unackedWrites?.length)), { timeout: 60_000 }).toBe(true)
    for (const id of await page.evaluate(() => ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[])) createdIds.add(id)
  }
  const settle = () => page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
  const measureBar = () =>
    page.evaluate(() => {
      const g = document.querySelector('.key-buttons-guests') as HTMLElement | null
      const bg = document.querySelector('.key-buttons-bg') as HTMLElement | null
      const pane = bg?.querySelector('.key-buttons-bg-pane') as HTMLElement | null
      const floor = bg?.querySelector('.key-buttons-bg-floor') as HTMLElement | null
      const nav = document.querySelector('.key-buttons-nav') as HTMLElement | null
      const reload = document.querySelector('[data-key-buttons="reload"]') as HTMLElement | null
      const vis = g ? ([...g.children].filter(el => !(el as HTMLElement).hidden) as HTMLElement[]) : []
      const navBtns = nav ? ([...nav.children].filter(el => !(el as HTMLElement).hidden) as HTMLElement[]) : []
      const rects = [...vis, ...navBtns].map(el => el.getBoundingClientRect())
      const gr = g?.getBoundingClientRect() ?? null
      const nr = nav?.getBoundingClientRect() ?? null
      return {
        cls: g?.className ?? null,
        bgCls: bg?.className ?? null,
        floorShown: !!floor && getComputedStyle(floor).display != 'none',
        reloadHidden: reload?.hidden ?? null,
        hasMax: 'max' in ((window as any)._key_buttons_guests ?? {}),
        visNames: vis.map(el => el.dataset.guest ?? ''),
        sameRow: rects.length > 0 && rects.every(r => Math.round(r.top - rects[0]!.top) === 0),
        allInside: rects.length > 0 && rects.every(r => r.left >= 0 && r.right <= window.innerWidth),
        gapToNav: gr && nr ? Math.round(nr.left - gr.right) : null,
        aboveNav: !!(gr && nr && gr.bottom < nr.top),
        paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : null,
        floorWidth: floor ? Math.round(floor.getBoundingClientRect().width) : null,
      }
    })

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, BAR_ROWS_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'desktop context has fine pointer').toBe(false)
    for (const name of ['todoer', 'key_buttons', 'vault']) expect(await install(page, name), `/_install ${name}`).toBeNull()
    await allSaved()

    await page.addInitScript(() => {
      const w = window as any
      w._voice = () => new Promise(() => {})
      w._voice_talk = () => {}
    })
    await page.reload()
    await loaded(page)
    errors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await expect.poll(() => page.evaluate(() => { const st = (window._item('#todoer') as any)?._global_store; return (st?.rows_since ?? 0) > 0 && !!st?.bells_base }), { timeout: 30_000 }).toBe(true)

    await page.evaluate(t => void window._create(t), `#br_max\n#todo fullest toolbar check\n${encodeInert('agent\nSpoken reply for max.')}`)
    await page.evaluate(t => void window._create(t), `#br_reply/0 #_chat #_agent/vault\n<<user>> hi\n<<agent('vault/default · run ab12cd34 · 1s')>>\n${encodeInert('The reply.')}`)
    await expect.poll(() => savedId(page, '#br_max'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => savedId(page, '#br_reply/0'), { timeout: 30_000 }).toBeTruthy()
    const [maxSavedId, replySavedId] = [(await savedId(page, '#br_max'))!, (await savedId(page, '#br_reply/0'))!]
    const maxStoreDoc = (await storeDocId(`global_store_${maxSavedId}`, BAR_ROWS_USER, BAR_ROWS_SECRET)) ?? 'e2e-bar-rows-store-max'
    createdIds.add(maxStoreDoc)
    await writeStore(maxStoreDoc, `global_store_${maxSavedId}`, { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } }, BAR_ROWS_USER, BAR_ROWS_SECRET)

    const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
    await expect(mainWidget.locator('.list-item-container', { hasText: 'fullest toolbar check' }).locator('mark.waits')).toHaveText('question', { timeout: 30_000 })
    await expect(mainWidget.locator('.list-item-container[data-waits="reply"]')).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(() => page.evaluate(([a, b]) => {
      const id = document.querySelector('.todoer-widget')?.closest('.super-container')?.id?.replace(/^super-container-/, '')
      const ord = ((id ? (window._item(id, true) as any) : null)?._global_store?._todoer?.['#todo'] ?? '').split(',').filter(Boolean)
      return ord.includes(a) && ord.includes(b)
    }, [maxSavedId, replySavedId] as const), { timeout: 15_000 }).toBe(true)

    await page.evaluate(() => { for (let i = 1; i <= 14; i++) window._create(`#br_pad_${i}\n#todo filler row ${i}`) })
    await expect.poll(() => savedId(page, '#br_pad_14'), { timeout: 60_000 }).toBeTruthy()
    await allSaved()
    const mainRowNames = () => page.evaluate(() => [...(document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null))
    await expect.poll(() => mainRowNames().then(r => r.length), { timeout: 20_000 }).toBe(16)

    peer = await context.newPage()
    watch(peer, 'p2')
    expect(await interceptMindItems(peer), 'mind.items local checkout on peer').toBe(true)
    await peer.goto(page.url().replace(/[?#].*$/, ''))
    await loaded(peer)
    await expect.poll(() => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? 0), { timeout: 15_000 }).toBe(1)
    await page.bringToFront()

    // 1. Transition at 677 px (5 px below w_piece(12, split)=682, 7 px above unsplit 670, 115 px above 8 split=562):
    //    8 buttons fit on ONE row, 12 move to TWO rows, and at 719 px 12 return to ONE row
    const expected8 = ['bell', 'history', 'talk', 'voice', 'dnd', 'window', 'up', 'down']
    const expected12 = ['bell', 'history', 'talk', 'voice', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'window', 'up', 'down']
    await userSet(page, '#br_reply/0')
    await expect.poll(() => measureBar().then(m => m.visNames), { timeout: 10_000 }).toEqual(expected8)
    await settle()
    const few677 = await measureBar()
    expect(
      { cls: few677.cls, bgCls: few677.bgCls, floorShown: few677.floorShown, reloadHidden: few677.reloadHidden, hasMax: few677.hasMax, sameRow: few677.sameRow, allInside: few677.allInside, gapToNav: few677.gapToNav, paneWidth: few677.paneWidth },
      '677 px keeps 8 split buttons inline on one row (w_piece(8, split)=562) with reload hidden and no max field',
    ).toEqual({ cls: 'key-buttons-guests', bgCls: 'key-buttons-bg desktop split', floorShown: false, reloadHidden: true, hasMax: false, sameRow: true, allInside: true, gapToNav: 18, paneWidth: 562 })

    await userSet(page, '#br_max')
    await expect.poll(() => measureBar().then(m => m.visNames), { timeout: 10_000 }).toEqual(expected12)
    await settle()
    const full677 = await measureBar()
    expect(
      { cls: full677.cls, bgCls: full677.bgCls, floorShown: full677.floorShown, reloadHidden: full677.reloadHidden, aboveNav: full677.aboveNav, floorWidth: full677.floorWidth },
      '677 px moves 12 split buttons to second row (w_piece(12, split)=682 > 677)',
    ).toEqual({ cls: 'key-buttons-guests floor', bgCls: 'key-buttons-bg desktop floor', floorShown: true, reloadHidden: true, aboveNav: true, floorWidth: 394 })

    await page.setViewportSize({ width: 719, height: 800 })
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: 5_000 }).toBe(719)
    await settle()
    const full719 = await measureBar()
    expect(
      { cls: full719.cls, bgCls: full719.bgCls, floorShown: full719.floorShown, reloadHidden: full719.reloadHidden, sameRow: full719.sameRow, allInside: full719.allInside, paneWidth: full719.paneWidth },
      '719 px keeps 12 split buttons on one row (w_piece(12, split)=682 <= 719) with reload hidden',
    ).toEqual({ cls: 'key-buttons-guests', bgCls: 'key-buttons-bg desktop split', floorShown: false, reloadHidden: true, sameRow: true, allInside: true, paneWidth: 682 })

    // 2. Linked stepping both ways at 677x420: clear of the bar (0 scroll) and near the bar's top edge (bounded scroll)
    await page.setViewportSize({ width: 677, height: 420 })
    await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), { timeout: 5_000 }).toEqual([677, 420])
    await userSet(page, '')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('w')
    await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('mindpage_todoer_send')), { timeout: 5_000 }).toBe(true)

    const rows = await mainRowNames()
    const [idxReply, idxMax] = [rows.indexOf('#br_reply/0'), rows.indexOf('#br_max')]
    expect(Math.abs(idxMax - idxReply), '#br_reply/0 and #br_max are adjacent rows in main list').toBe(1)
    const [toMaxKey, toReplyKey] = idxMax > idxReply ? ['j', 'k'] : ['k', 'j']
    const stepMeasure = () =>
      page.evaluate(() => {
        const row = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget .list-item-container.selected') as HTMLElement | null
        const g = document.querySelector('.key-buttons-guests') as HTMLElement | null
        const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement | null
        const pane = document.querySelector('.key-buttons-bg > .key-buttons-bg-pane') as HTMLElement | null
        const rb = row?.getBoundingClientRect() ?? null
        return {
          name: row ? window._item(row.getAttribute('data-id')!, true)?.name ?? null : null,
          visCount: g ? [...g.children].filter(el => !(el as HTMLElement).hidden).length : 0,
          floorShown: !!floor && getComputedStyle(floor).display != 'none',
          scrollTop: Math.round(document.body.scrollTop * 10) / 10,
          rowTop: rb ? Math.round(rb.top * 10) / 10 : null,
          rowBottom: rb ? Math.round(rb.bottom * 10) / 10 : null,
          stripTop: pane ? Math.round(pane.getBoundingClientRect().top * 10) / 10 : null,
        }
      })
    const runSteps = async (plan: readonly (readonly [string, string, number, boolean])[]) => {
      await settle()
      const out = [await stepMeasure()]
      for (const [key, wantName, wantVisCount, wantFloor] of plan) {
        await page.keyboard.press(key)
        await expect.poll(() => stepMeasure().then(s => [s.name, s.visCount, s.floorShown]), { timeout: 5_000 }).toEqual([wantName, wantVisCount, wantFloor])
        await settle()
        out.push(await stepMeasure())
      }
      return out
    }

    await mainWidget.locator('.list-item-container[data-waits="reply"] .list-item').click()
    await expect.poll(() => stepMeasure().then(s => [s.name, s.visCount, s.floorShown]), { timeout: 5_000 }).toEqual(['#br_reply/0', 8, false])

    await page.evaluate(() => {
      ;(window as any)._todoer_windows?.hold?.()
      const row = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget .list-item-container.selected') as HTMLElement
      document.body.scrollTop = Math.max(0, document.body.scrollTop + row.getBoundingClientRect().top - 120)
    })
    const clearSteps = await runSteps([[toMaxKey, '#br_max', 12, true], [toReplyKey, '#br_reply/0', 8, false], [toMaxKey, '#br_max', 12, true], [toReplyKey, '#br_reply/0', 8, false]])
    expect(clearSteps.map(s => s.scrollTop), 'stepping between 8 and 12 clear of the 2-row bar moves scrollTop by 0').toEqual(Array(5).fill(clearSteps[0]!.scrollTop))
    expect([clearSteps[2]!.rowTop, clearSteps[3]!.rowTop], 'row tops stay unchanged across clear round-trips').toEqual([clearSteps[0]!.rowTop, clearSteps[1]!.rowTop])

    const beforeNearMaxBottom = await page.evaluate(maxId => {
      ;(window as any)._todoer_windows?.hold?.()
      const row = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget .list-item-container[data-id]')].find(
        el => window._item(el.getAttribute('data-id')!, true)?.saved_id === maxId,
      ) as HTMLElement
      document.body.scrollTop = Math.max(0, Math.round(document.body.scrollTop + row.getBoundingClientRect().bottom - 366))
      return Math.round(row.getBoundingClientRect().bottom * 10) / 10
    }, maxSavedId)
    const nearSteps = await runSteps([[toMaxKey, '#br_max', 12, true], [toReplyKey, '#br_reply/0', 8, false], [toMaxKey, '#br_max', 12, true]])
    expect(beforeNearMaxBottom, '#br_max bottom starts between 2-row and 1-row strip tops').toBeGreaterThan(nearSteps[1]!.stripTop!)
    expect(beforeNearMaxBottom, '#br_max bottom starts above 1-row strip top').toBeLessThan(nearSteps[0]!.stripTop!)
    expect(nearSteps[1]!.rowBottom!, '#br_max clears the 2-row bar + 8 px edge').toBeLessThanOrEqual(nearSteps[1]!.stripTop! - 8 + 2)
    const scrollGrowth = nearSteps[1]!.scrollTop - nearSteps[0]!.scrollTop
    const expectedDelta = beforeNearMaxBottom - nearSteps[1]!.stripTop! + 8
    expect(Math.abs(scrollGrowth - expectedDelta), `scroll increase (${scrollGrowth}) matches bar growth + 8 px clearance (${expectedDelta}) within 2 px`).toBeLessThanOrEqual(2)
    expect([nearSteps[2]!.scrollTop, nearSteps[3]!.scrollTop], 'stepping back to 8 and again to clear 12 keeps scroll position').toEqual([nearSteps[1]!.scrollTop, nearSteps[1]!.scrollTop])

    await page.keyboard.press('w')
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('mindpage_todoer_send')), { timeout: 5_000 }).toBeNull()
    expect([rowDialogs, errors], 'no unexpected dialogs or errors on bar-rows row').toEqual([[], []])
  } finally {
    for (const p of [peer, page]) {
      if (!p) continue
      const left = await p.evaluate(() => {
        const all = ((window as any).__items as any[]) ?? []
        const ids = all.map(i => i.savedId).filter(Boolean) as string[]
        for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
        return ids
      }).catch(() => [] as string[])
      for (const id of left) createdIds.add(id)
    }
    const remaining = await db.collection('items').where('user', '==', BAR_ROWS_USER.uid).get().catch(() => null)
    if (remaining) for (const doc of remaining.docs) createdIds.add(doc.id)
    undeleted += await deleteDocs(createdIds)
    await db.collection('users').doc(BAR_ROWS_USER.uid).delete().catch(() => void undeleted++)
    await context.close()
  }
  expect(undeleted, 'all bar-rows item docs and user doc deleted on the server').toBe(0)
})

// ---- Keep reader's place during todoer rebuilds (at rest, held touch, and edges) ----------------
async function setupKeepPlace(page: Page, browserName: string, user: TestUser, secret: string) {
  const errors: string[] = []
  const pageErrors: string[] = []
  const rowDialogs: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  let settling = true
  const isWebKitReloadAbort = (err: Error) =>
    browserName === 'webkit' &&
    settling &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
  page.on('dialog', d => {
    if (d.type() != 'beforeunload') rowDialogs.push(`${d.type()}: ${d.message()}`)
    void (d.type() == 'beforeunload' ? d.accept() : d.dismiss())
  })
  page.on('console', m => {
    if (m.type() != 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example|missing (?:hidden tag: #)?(?:dependencies: )?agent\/vault/.test(m.text())) return
    const loc = m.location()
    const err = { text: m.text(), location: loc, argsCount: m.args().length }
    const opts = { emulatorHost, projectId }
    if (!isEmulatorChannel400(err, opts) && !isEmulatorWriteTerminate400(err, opts)) {
      errors.push(loc.url ? `${m.text()} (${loc.url})` : m.text())
    }
  })
  page.on('pageerror', err => void (!isWebKitReloadAbort(err) && pageErrors.push(err.message)))

  const db = firestore()
  const deleteAccountDocs = async () => {
    let undeleted = 0
    const docs = (await db.collection('items').where('user', '==', user.uid).get().catch(() => null))?.docs ?? []
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch()
      for (const d of docs.slice(i, i + 400)) batch.delete(d.ref)
      await batch.commit().catch(() => { undeleted += docs.slice(i, i + 400).length })
    }
    await db.collection('users').doc(user.uid).delete().catch(() => void undeleted++)
    return undeleted
  }
  await deleteAccountDocs()

  const allSaved = () =>
    expect
      .poll(() => page.evaluate(() => window.__items.every((i: any) => i.savedId && !i.saving && !i.saveTask && !i.unackedWrites?.length)), {
        message: 'all items saved',
        timeout: 60_000,
      })
      .toBe(true)

  // single-column width (minColumnWidth = 700, so 1000 px gives 1 column while keeping bins wide)
  await page.setViewportSize({ width: 1000, height: 600 })
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(sec => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', sec)
    localStorage.setItem('mindpage_kdf', 'off')
  }, secret)
  await signIn(page, user)
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await allSaved()
  try {
    await page.reload()
    await waitForApp(page)
  } finally {
    settling = false
  }
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
  errors.length = 0

  const padText = (label: string, lines: number) =>
    `${label} #_pin\n${Array.from({ length: lines }, (_, i) => `KP_${label.slice(1).toUpperCase()}_LINE_${i + 1} filler body text for scroll room`).join('\n\n')}`
  const mainRowNames = () =>
    page.evaluate(() =>
      [...(document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')?.querySelectorAll('.list > .list-item-container[data-id]:not(.sortable-fallback)') ?? [])].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      ),
    )
  const storeDocs = new Map<string, string>()
  const writeTodoStore = async (label: string, payload: unknown) => {
    const sid = (await savedId(page, label))!
    let docId = storeDocs.get(sid)
    if (!docId) {
      docId = (await storeDocId(`global_store_${sid}`, user, secret)) ?? `e2e-kp-${user.uid}-${label.replace(/[^a-z0-9]/gi, '')}`
      storeDocs.set(sid, docId)
    }
    await writeStore(docId, `global_store_${sid}`, payload, user, secret)
  }
  const dispatchTouch = (type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', markerText: string, activeCount: number) =>
    page.evaluate(
      ({ type, markerText, activeCount }) => {
        const target =
          [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(markerText)) ??
          document.body
        const r = target.getBoundingClientRect()
        const x = Math.max(10, Math.round(r.left + 20))
        const y = Math.max(10, Math.round(r.top + 10))
        let ev: Event
        try {
          const t = new Touch({ identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y + document.body.scrollTop })
          ev = new TouchEvent(type, { bubbles: true, cancelable: true, touches: activeCount ? [t] : [], targetTouches: activeCount ? [t] : [], changedTouches: [t] })
        } catch {
          ev = new Event(type, { bubbles: true, cancelable: true })
          Object.defineProperty(ev, 'touches', { value: activeCount ? [{ identifier: 1, target, clientX: x, clientY: y }] : [] })
        }
        target.dispatchEvent(ev)
      },
      { type, markerText, activeCount },
    )
  const settleRest = async (waitMs = 350) => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.waitForTimeout(waitMs)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const r = (window as any)._todoer_reader
            return !r || (r.touches === 0 && Date.now() - r.moved >= 200)
          }),
        { message: 'reader scroll watch settled at rest', timeout: 5_000 },
      )
      .toBe(true)
  }
  const scrollAndSettle = async (y: number) => {
    await page.evaluate(pos => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      document.body.scrollTop = pos
    }, y)
    await settleRest(350)
  }
  const refSelector = (marker: string) => marker
  const measureAt = (marker: string, widgetSel = '.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') =>
    page.evaluate(
      ({ marker, widgetSel }) => {
        const w = document.querySelector(widgetSel) as HTMLElement | null
        const list = w?.querySelector(':scope > .list') as HTMLElement | null
        const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement | undefined
        const cs = w ? getComputedStyle(w) : null
        return {
          scrollTop: document.body.scrollTop,
          maxScroll: document.body.scrollHeight - document.body.clientHeight,
          cols: document.querySelectorAll('.column:not(.hidden)').length,
          multiCol: !!document.querySelector('.column.multi-column'),
          widgetTop: w ? w.getBoundingClientRect().top : null,
          widgetBottom: w ? w.getBoundingClientRect().bottom : null,
          widgetH: w ? w.getBoundingClientRect().height : null,
          compH: cs ? parseFloat(cs.height) : null,
          overflowX: cs?.overflowX ?? null,
          overflowY: cs?.overflowY ?? null,
          inlineH: w?.style.height ?? null,
          inlineOverflow: w?.style.overflow ?? null,
          heldAttr: w?.hasAttribute('data-height-held') ?? false,
          heldVar: w?.style.getPropertyValue('--todoer-held-height') ?? '',
          heldFlag: !!(w as any)?._heightHeld,
          listH: list ? list.getBoundingClientRect().height : null,
          refTop: ref ? ref.getBoundingClientRect().top : null,
          rowCount: w?.querySelectorAll(':scope > .list > .list-item-container[data-id]').length ?? 0,
        }
      },
      { marker, widgetSel },
    )
  const cleanupAccount = async () => {
    await page
      .evaluate(() => {
        const all = ((window as any).__items as any[]) ?? []
        for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
      })
      .catch(() => {})
    return deleteAccountDocs()
  }
  return { errors, pageErrors, rowDialogs, allSaved, padText, mainRowNames, writeTodoStore, dispatchTouch, settleRest, scrollAndSettle, refSelector, measureAt, cleanupAccount }
}

test('keep place at rest: store-only add and remove wholly above keep downstream line steady without double correction, and folded list moves nothing', async ({
  page,
  browserName,
}) => {
  const kp = await setupKeepPlace(page, browserName, KEEP_PLACE_REST_USER, KEEP_PLACE_REST_SECRET)
  let undeleted = 0
  try {
    // tall pinned fillers created BEFORE the pinned todoer item so todoer ranks first above them
    for (const label of ['#kp_pad1', '#kp_pad2', '#kp_pad3']) {
      await page.evaluate(t => void window._create(t), kp.padText(label, 35))
    }
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    for (const [label, body] of [
      ['#kp_t1', 'first keep-place todo'],
      ['#kp_t2', 'second keep-place todo'],
      ['#kp_t3', 'third keep-place todo'],
      ['#kp_t4', 'fourth keep-place todo'],
    ] as const) {
      await page.evaluate(t => void window._create(t), `${label}\n#todo ${body}`)
    }
    await kp.allSaved()
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { timeout: 15_000 }).toBe(4)

    // start with #kp_t1 snoozed (3 rows visible) so our first store-only change ADDS a row, then REMOVES it
    await kp.writeTodoStore('#kp_t1', { _todoer: { snoozed: Date.now() + 3600_000 } })
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { timeout: 15_000 }).toBe(3)
    await kp.settleRest(400)

    const REF = 'KP_KP_PAD2_LINE_12'
    // position REF comfortably inside the viewport with the widget wholly above and room both ways
    const targetScroll = await page.evaluate(marker => {
      const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement
      return Math.round(document.body.scrollTop + ref.getBoundingClientRect().top - 220)
    }, REF)
    await kp.scrollAndSettle(targetScroll)

    const runRestToggle = async (phase: string, payload: unknown, wantRows: number, wantSign: 1 | -1) => {
      const before = await kp.measureAt(REF)
      expect([before.cols, before.multiCol], `${phase}: single-column view`).toEqual([1, false])
      expect(before.widgetBottom!, `${phase}: widget wholly above viewport`).toBeLessThan(-100)
      expect(before.scrollTop, `${phase}: scroll room above`).toBeGreaterThan(400)
      expect(before.maxScroll - before.scrollTop, `${phase}: scroll room below`).toBeGreaterThan(400)
      expect(before.refTop, `${phase}: downstream reference line visible`).not.toBeNull()

      // install immediate post-rebuild + 6-frame + settled sampler to catch transient double corrections
      await page.evaluate(
        ({ marker, wantRows }) => {
          const w = window as any
          const samples: { stage: string; scrollTop: number; refTop: number; widgetH: number; rows: number }[] = []
          const snap = (stage: string) => {
            const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
            const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement
            samples.push({
              stage,
              scrollTop: document.body.scrollTop,
              refTop: ref.getBoundingClientRect().top,
              widgetH: wg.getBoundingClientRect().height,
              rows: wg.querySelectorAll(':scope > .list > .list-item-container[data-id]').length,
            })
          }
          w.__kpSamples = samples
          w.__kpDone = false
          const prevAfter = w._todoer_after_render
          w.__kpPrevAfter = prevAfter
          let fired = false
          w._todoer_after_render = (wg: HTMLElement | undefined, members: any) => {
            prevAfter?.(wg, members)
            if (fired || !wg) return
            const rows = wg.querySelectorAll(':scope > .list > .list-item-container[data-id]').length
            if (rows !== wantRows) return
            fired = true
            snap('immediate')
            let f = 0
            const nextFrame = () => {
              f++
              snap(`raf_${f}`)
              if (f < 6) requestAnimationFrame(nextFrame)
              else setTimeout(() => { snap('settled'); w.__kpDone = true }, 300)
            }
            requestAnimationFrame(nextFrame)
          }
        },
        { marker: REF, wantRows },
      )

      await kp.writeTodoStore('#kp_t1', payload)
      await expect.poll(() => kp.mainRowNames().then(r => r.length), { message: `${phase}: row count updated`, timeout: 15_000 }).toBe(wantRows)
      await expect.poll(() => page.evaluate(() => !!(window as any).__kpDone), { message: `${phase}: frame samples complete`, timeout: 10_000 }).toBe(true)
      const samples = await page.evaluate(() => {
        const w = window as any
        w._todoer_after_render = w.__kpPrevAfter
        return w.__kpSamples as { stage: string; scrollTop: number; refTop: number; widgetH: number; rows: number }[]
      })
      const dh = samples[0]!.widgetH - before.widgetH!
      expect(dh * wantSign, `${phase}: real widget height change (${dh} px)`).toBeGreaterThanOrEqual(18)
      expect(Math.abs(dh), `${phase}: one-row height change bounded (${dh} px)`).toBeLessThanOrEqual(45)
      for (const s of samples) {
        expect(Math.abs(s.refTop - before.refTop!), `${phase} [${s.stage}]: downstream line moved ${s.refTop - before.refTop!} px`).toBeLessThanOrEqual(1)
        const dScroll = s.scrollTop - before.scrollTop
        expect(Math.abs(dScroll - dh), `${phase} [${s.stage}]: scroll delta ${dScroll} vs height delta ${dh} (catches missing or double correction)`).toBeLessThanOrEqual(1)
      }
    }

    await runRestToggle('add row at rest', { _todoer: { snoozed: 0 } }, 4, 1)
    await runRestToggle('remove row at rest', { _todoer: { snoozed: Date.now() + 3600_000 } }, 3, -1)

    // Folded list (#_pin/dot): mounted under .super-container.hidden with negative bottom -> no scroll, no visible movement
    const pinnedId = await page.evaluate(() => document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')?.closest('.super-container')?.id?.replace(/^super-container-/, '') ?? null)
    expect(pinnedId, 'pinned item id found').toBeTruthy()
    await page.evaluate(id => {
      ;(window._item('id:' + id, true) as any).write('#_pin/dot\n<<todoer_widget()>>\n#_todoer', '', { skip_save: false })
    }, pinnedId!)
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            vis: [...document.querySelectorAll('.todoer-widget')].filter(w => !w.closest('#cache-div, .column.hidden, .super-container.hidden')).length,
            folded: [...document.querySelectorAll('.todoer-widget')].filter(w => !!w.closest('.super-container.hidden') && !w.closest('#cache-div, .column.hidden')).length,
          })),
        { message: 'pinned list folded inside .super-container.hidden', timeout: 15_000 },
      )
      .toEqual({ vis: 0, folded: 1 })
    const foldedTarget = await page.evaluate(marker => {
      const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement
      return Math.round(document.body.scrollTop + ref.getBoundingClientRect().top - 220)
    }, REF)
    await kp.scrollAndSettle(foldedTarget)

    const beforeFolded = await kp.measureAt(REF, '.column:not(.hidden) .super-container.hidden .todoer-widget')
    expect(beforeFolded.widgetBottom!, 'folded widget bottom <= 0').toBeLessThanOrEqual(0)
    expect(beforeFolded.rowCount, 'folded widget starts at 3 rows').toBe(3)
    await kp.writeTodoStore('#kp_t1', { _todoer: { snoozed: 0 } })
    await expect
      .poll(() => kp.measureAt(REF, '.column:not(.hidden) .super-container.hidden .todoer-widget').then(m => m.rowCount), {
        message: 'folded widget rebuilt to 4 rows',
        timeout: 15_000,
      })
      .toBe(4)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 250)))))
    const afterFolded = await kp.measureAt(REF, '.column:not(.hidden) .super-container.hidden .todoer-widget')
    expect(Math.abs(afterFolded.scrollTop - beforeFolded.scrollTop), 'folded list rebuild writes no scroll').toBeLessThanOrEqual(0.5)
    expect(Math.abs(afterFolded.refTop! - beforeFolded.refTop!), 'folded list rebuild moves nothing visible').toBeLessThanOrEqual(0.5)

    expect(kp.rowDialogs, 'no unexpected dialogs').toEqual([])
    expect(kp.errors, 'no console errors').toEqual([])
    expect(kp.pageErrors, 'no page errors').toEqual([])
  } finally {
    undeleted = await kp.cleanupAccount()
  }
  expect(undeleted, 'all keep-place rest docs deleted').toBe(0)
})

test('keep place under held touch: store-only change rebuilds at once while holding height and vertical clip, then releases to post-movement baseline', async ({
  page,
  browserName,
}) => {
  const kp = await setupKeepPlace(page, browserName, KEEP_PLACE_HOLD_USER, KEEP_PLACE_HOLD_SECRET)
  let undeleted = 0
  try {
    for (const label of ['#kp_pad1', '#kp_pad2', '#kp_pad3']) {
      await page.evaluate(t => void window._create(t), kp.padText(label, 35))
    }
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    for (const [label, body] of [
      ['#kp_t1', 'first held-touch todo'],
      ['#kp_t2', 'second held-touch todo'],
      ['#kp_t3', 'third held-touch todo'],
      ['#kp_t4', 'fourth held-touch todo'],
    ] as const) {
      await page.evaluate(t => void window._create(t), `${label}\n#todo ${body}`)
    }
    await kp.allSaved()
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { timeout: 15_000 }).toBe(4)

    await kp.writeTodoStore('#kp_t1', { _todoer: { snoozed: Date.now() + 3600_000 } })
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { timeout: 15_000 }).toBe(3)
    await kp.settleRest(400)

    const REF = 'KP_KP_PAD2_LINE_12'
    const targetScroll = await page.evaluate(marker => {
      const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement
      return Math.round(document.body.scrollTop + ref.getBoundingClientRect().top - 220)
    }, REF)
    await kp.scrollAndSettle(targetScroll)

    const before = await kp.measureAt(REF)
    expect([before.cols, before.multiCol], 'single-column view').toEqual([1, false])
    expect(before.widgetBottom!, 'widget wholly above viewport').toBeLessThan(-100)
    expect(before.scrollTop, 'room above').toBeGreaterThan(400)
    expect(before.maxScroll - before.scrollTop, 'room below').toBeGreaterThan(400)

    // count direct .list insertions on the main widget to confirm exactly one rebuild in all
    await page.evaluate(() => {
      const w = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      ;(window as any).__kpInsertedLists = 0
      const mo = new MutationObserver(muts => {
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if ((n as HTMLElement).classList?.contains('list')) (window as any).__kpInsertedLists++
          }
        }
      })
      mo.observe(w, { childList: true })
      ;(window as any).__kpListObs = mo
    })

    // hold a touch on non-row content outside the widget
    await kp.dispatchTouch('touchstart', REF, 1)
    expect(await page.evaluate(() => (window as any)._todoer_reader?.touches), 'touchstart registered').toBe(1)

    // store-only unsnooze adds 4th row while touch is held
    await kp.writeTodoStore('#kp_t1', { _todoer: { snoozed: 0 } })
    await expect.poll(() => kp.mainRowNames().then(r => r.includes('#kp_t1') && r.length === 4), { message: 'membership current at once under held touch', timeout: 15_000 }).toBe(true)

    const duringHold = await kp.measureAt(REF)
    expect(await page.evaluate(() => (window as any).__kpInsertedLists), 'exactly one .list inserted on rebuild').toBe(1)
    expect(duringHold.heldAttr, 'widget carries data-height-held attribute').toBe(true)
    expect(duringHold.heldFlag, 'widget carries _heightHeld flag').toBe(true)
    expect(Math.abs(parseFloat(duringHold.heldVar) - before.compH!), 'CSS var holds measured height').toBeLessThanOrEqual(0.5)
    expect([duringHold.inlineH, duringHold.inlineOverflow], 'inline height and overflow untouched while held').toEqual(['auto', ''])
    expect(Math.abs(duringHold.compH! - before.compH!), 'outer computed height unchanged while held').toBeLessThanOrEqual(0.5)
    expect(duringHold.listH! - before.compH!, 'inner .list grew while outer box stayed held').toBeGreaterThanOrEqual(18)
    expect([duringHold.overflowX, duringHold.overflowY], 'computed overflow axes match template (visible clip)').toEqual(['visible', 'clip'])
    expect(Math.abs(duringHold.scrollTop - before.scrollTop), 'no scroll write during hold').toBeLessThanOrEqual(0.5)

    // move the body while touch stays held and await its actual scroll event
    await page.evaluate(
      delta =>
        new Promise<void>(resolve => {
          const onScroll = (e: Event) => {
            if (e.target !== document.body) return
            document.removeEventListener('scroll', onScroll, true)
            requestAnimationFrame(() => resolve())
          }
          document.addEventListener('scroll', onScroll, true)
          document.body.scrollTop += delta
        }),
      60,
    )
    const postMove = await kp.measureAt(REF)
    expect(Math.abs(postMove.scrollTop - (before.scrollTop + 60)), 'body moved by 60 px').toBeLessThanOrEqual(1)
    expect(postMove.heldAttr, 'still held after body scroll under touch').toBe(true)
    expect(Math.abs(postMove.compH! - before.compH!), 'outer height still held after movement').toBeLessThanOrEqual(0.5)

    // capture samples right when data-height-held clears and across 6 frames + settled
    await page.evaluate(marker => {
      const w = window as any
      const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      const samples: { stage: string; scrollTop: number; refTop: number; widgetH: number }[] = []
      const snap = (stage: string) => {
        const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement
        samples.push({ stage, scrollTop: document.body.scrollTop, refTop: ref.getBoundingClientRect().top, widgetH: wg.getBoundingClientRect().height })
      }
      w.__kpRelSamples = samples
      w.__kpRelDone = false
      const mo = new MutationObserver(() => {
        if (wg.hasAttribute('data-height-held')) return
        mo.disconnect()
        snap('release_mut')
        let f = 0
        const nextFrame = () => {
          f++
          snap(`raf_${f}`)
          if (f < 6) requestAnimationFrame(nextFrame)
          else setTimeout(() => { snap('settled'); w.__kpRelDone = true }, 300)
        }
        requestAnimationFrame(nextFrame)
      })
      mo.observe(wg, { attributes: true, attributeFilter: ['data-height-held'] })
    }, REF)

    await kp.dispatchTouch('touchend', REF, 0)
    await expect.poll(() => kp.measureAt(REF).then(m => m.heldAttr), { message: 'hold released after quiet', timeout: 5_000 }).toBe(false)
    await expect.poll(() => page.evaluate(() => !!(window as any).__kpRelDone), { message: 'post-release frame samples complete', timeout: 5_000 }).toBe(true)

    const after = await kp.measureAt(REF)
    const relSamples = await page.evaluate(() => {
      ;(window as any).__kpListObs?.disconnect?.()
      return (window as any).__kpRelSamples as { stage: string; scrollTop: number; refTop: number; widgetH: number }[]
    })
    expect(await page.evaluate(() => (window as any).__kpInsertedLists), 'still exactly one .list rebuilt in all').toBe(1)
    expect([after.heldAttr, after.heldVar, after.heldFlag, after.inlineH, after.inlineOverflow], 'hold fully cleared and inline styles intact').toEqual([false, '', false, 'auto', ''])
    expect(await page.evaluate(() => { const r = (window as any)._todoer_reader; return [r?.held?.size ?? -1, r ? r.timer : 'missing'] }), 'reader set empty and timer cleared').toEqual([0, null])
    const dh = after.compH! - before.compH!
    expect(dh, `measured height growth (${dh} px)`).toBeGreaterThanOrEqual(18)
    for (const s of relSamples) {
      expect(Math.abs(s.refTop - postMove.refTop!), `release [${s.stage}]: downstream line moved ${s.refTop - postMove.refTop!} px from post-movement baseline`).toBeLessThanOrEqual(1)
      const dScroll = s.scrollTop - postMove.scrollTop
      expect(Math.abs(dScroll - dh), `release [${s.stage}]: scroll delta ${dScroll} vs measured height ${dh}`).toBeLessThanOrEqual(1)
    }

    expect(kp.rowDialogs, 'no unexpected dialogs').toEqual([])
    expect(kp.errors, 'no console errors').toEqual([])
    expect(kp.pageErrors, 'no page errors').toEqual([])
  } finally {
    undeleted = await kp.cleanupAccount()
  }
  expect(undeleted, 'all keep-place hold docs deleted').toBe(0)
})

test('keep place edges: near-end unchanged rebuild keeps scroll, large release stays steady against route height, return to clipped selection reveals row, and drag on held grown list clears hold with full bins', async ({
  page,
  browserName,
}) => {
  const kp = await setupKeepPlace(page, browserName, KEEP_PLACE_EDGES_USER, KEEP_PLACE_EDGES_SECRET)
  let undeleted = 0
  try {
    for (const label of ['#kp_pad1', '#kp_pad2']) {
      await page.evaluate(t => void window._create(t), kp.padText(label, 35))
    }
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await page.evaluate(() => {
      window._create('#done completed items')
      window._create('#kp_tag keep-place tag')
    })
    for (let i = 1; i <= 20; i++) {
      const n = String(i).padStart(2, '0')
      await page.evaluate(t => void window._create(t), `#kp_e${n}\n#todo #kp_tag edge todo number ${n}`)
    }
    await kp.allSaved()
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { timeout: 20_000 }).toBe(20)
    await kp.settleRest(500)

    const REF = 'KP_KP_PAD1_LINE_20'
    const pinnedId = (await page.evaluate(() =>
      document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')?.closest('.super-container')?.id?.replace(/^super-container-/, '') ?? null,
    ))!

    // (a) Near-end unchanged rebuild (20 tag-bearing rows ~520 px tall, <= 90 px of room below):
    //     hold is applied BEFORE teardown so mid-render mark.innerText layout reads do not clamp scroll
    const maxS = await page.evaluate(() => document.body.scrollHeight - document.body.clientHeight)
    await kp.scrollAndSettle(Math.max(0, Math.round(maxS - 80)))
    const nearBefore = await kp.measureAt(REF)
    expect(nearBefore.widgetBottom!, 'near-end: 20-row widget wholly above viewport').toBeLessThan(-100)
    expect(nearBefore.maxScroll - nearBefore.scrollTop, 'near-end: <= 100 px scroll room below').toBeLessThanOrEqual(100)
    expect(nearBefore.compH!, 'near-end: 20 rows tall (> 400 px)').toBeGreaterThan(400)
    await page.evaluate(() => {
      const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      ;(window as any).__kpNearLists = 0
      const mo = new MutationObserver(muts => {
        for (const m of muts) for (const n of m.addedNodes) if ((n as HTMLElement).classList?.contains('list')) (window as any).__kpNearLists++
      })
      mo.observe(wg, { childList: true })
      ;(window as any).__kpNearObs = mo
    })
    await kp.dispatchTouch('touchstart', 'KP_KP_PAD2_LINE_30', 1)
    await kp.writeTodoStore('#kp_e01', { _todoer: { snoozed: 0, ping: Date.now() } })
    await expect.poll(() => page.evaluate(() => (window as any).__kpNearLists), { message: 'near-end unchanged rebuild ran', timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    const nearHeld = await kp.measureAt(REF)
    expect(nearHeld.heldAttr, 'near-end: hold active during unchanged rebuild').toBe(true)
    expect(Math.abs(nearHeld.scrollTop - nearBefore.scrollTop), `near-end: no scroll clamp loss during rebuild (lost ${nearBefore.scrollTop - nearHeld.scrollTop} px)`).toBeLessThanOrEqual(1)
    await kp.dispatchTouch('touchend', 'KP_KP_PAD2_LINE_30', 0)
    await expect.poll(() => kp.measureAt(REF).then(m => m.heldAttr), { message: 'near-end: hold released', timeout: 5_000 }).toBe(false)
    const nearAfter = await kp.measureAt(REF)
    await page.evaluate(() => (window as any).__kpNearObs?.disconnect?.())
    expect(Math.abs(nearAfter.scrollTop - nearBefore.scrollTop), 'near-end: zero scroll loss after release').toBeLessThanOrEqual(1)

    // (b) Large release (> 300 px) against the route's recorded height:
    //     shrink 20 -> 6 rows (~-364 px) under held touch, release, verify scroll & downstream line
    //     within 1 px and verify route's recorded height converges without a second jump on resize
    const midScroll = await page.evaluate(marker => {
      const ref = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) p')].find(el => el.textContent?.includes(marker)) as HTMLElement
      return Math.round(document.body.scrollTop + ref.getBoundingClientRect().top - 220)
    }, REF)
    await kp.scrollAndSettle(midScroll)
    const bigBefore = await kp.measureAt(REF)
    expect(bigBefore.widgetBottom!, 'large release: widget wholly above').toBeLessThan(-100)
    expect(bigBefore.scrollTop, 'large release: > 600 px room above').toBeGreaterThan(600)

    await kp.dispatchTouch('touchstart', REF, 1)
    const future = Date.now() + 3600_000
    await Promise.all(Array.from({ length: 14 }, (_, i) => kp.writeTodoStore(`#kp_e${String(i + 7).padStart(2, '0')}`, { _todoer: { snoozed: future } })))
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { message: 'large release: shrunk to 6 rows while held', timeout: 20_000 }).toBe(6)
    const bigHeld = await kp.measureAt(REF)
    expect(bigHeld.heldAttr, 'large release: held during 14-row shrink').toBe(true)
    expect(Math.abs(bigHeld.compH! - bigBefore.compH!), 'large release: outer height unchanged while held').toBeLessThanOrEqual(1)
    expect(Math.abs(bigHeld.scrollTop - bigBefore.scrollTop), 'large release: no scroll while held').toBeLessThanOrEqual(1)

    await kp.dispatchTouch('touchend', REF, 0)
    await expect.poll(() => kp.measureAt(REF).then(m => m.heldAttr), { message: 'large release: hold released', timeout: 5_000 }).toBe(false)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300)))))
    const bigAfter = await kp.measureAt(REF)
    const bigDh = bigAfter.compH! - bigBefore.compH!
    expect(bigDh, `large release: height drop exceeds 300 px threshold (${bigDh} px)`).toBeLessThan(-300)
    expect(Math.abs(bigAfter.refTop! - bigBefore.refTop!), 'large release: downstream line steady within 1 px').toBeLessThanOrEqual(1)
    expect(Math.abs((bigAfter.scrollTop - bigBefore.scrollTop) - bigDh), 'large release: scroll delta matches height drop').toBeLessThanOrEqual(1)

    // trigger a route resize report (modeling the next Svelte update after >300 px drift) and verify
    // the route's recorded height & layoutHeight catch up without shifting the downstream line
    await page.evaluate(pid => (window as any)._item_hooks?.[pid]?.resize?.('afterUpdate'), pinnedId)
    await expect
      .poll(
        () =>
          page.evaluate(pid => {
            const it = ((window as any).__items as any[]).find(i => i.id == pid)
            const domH = (document.querySelector(`#super-container-${pid} .container`) as HTMLElement | null)?.offsetHeight ?? 0
            return it && domH > 0 ? Math.max(Math.abs((it.height ?? 0) - domH), Math.abs((it.layoutHeight ?? 0) - domH)) : 9999
          }, pinnedId),
        { message: 'large release: route height & layoutHeight within 4 px of container offsetHeight', timeout: 10_000 },
      )
      .toBeLessThanOrEqual(4)
    const bigSettled = await kp.measureAt(REF)
    expect(Math.abs(bigSettled.refTop! - bigBefore.refTop!), 'large release: downstream line stays within 1 px after >300 px route layout').toBeLessThanOrEqual(1)

    // (c) Return to a clipped selected row (_row_view_top sees rectangles through overflow: visible clip):
    //     grow 6 -> 10 rows while held at 6-row height, jump to the clipped bottom row, then release
    await kp.scrollAndSettle(Math.max(400, bigSettled.scrollTop))
    await kp.dispatchTouch('touchstart', REF, 1)
    await Promise.all(Array.from({ length: 4 }, (_, i) => kp.writeTodoStore(`#kp_e${String(i + 7).padStart(2, '0')}`, { _todoer: { snoozed: 0 } })))
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { message: 'clipped row: grew 6 -> 10 rows while held', timeout: 20_000 }).toBe(10)
    const clipInfo = await page.evaluate(() => {
      const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      const rows = [...wg.querySelectorAll(':scope > .list > .list-item-container[data-id]')] as HTMLElement[]
      const last = rows[rows.length - 1]!
      const name = window._item(last.getAttribute('data-id')!, true)!.name
      const wr = wg.getBoundingClientRect()
      const rr = last.getBoundingClientRect()
      const topBefore = document.body.scrollTop
      const targetTop = (window._item('#todoer') as any).eval(`_row_view_top(_item(${JSON.stringify(name)}), ${topBefore})`) as number
      ;(window._item('#todoer') as any).eval(`_sync_marks(_item(${JSON.stringify(name)})); _move_to_row(_item(${JSON.stringify(name)}))`)
      return {
        name,
        held: wg.hasAttribute('data-height-held'),
        clippedPx: rr.bottom - wr.bottom,
        topBefore,
        targetTop,
        topAfterMove: document.body.scrollTop,
        widgetBottomAfterMove: wg.getBoundingClientRect().bottom,
      }
    })
    expect(clipInfo.held, 'clipped row: still held when returning').toBe(true)
    expect(clipInfo.clippedPx, 'clipped row: last row extends > 50 px past clipped widget bottom').toBeGreaterThan(50)
    expect(clipInfo.targetTop, 'clipped row: _row_view_top computes an upward scroll target through clip').toBeLessThan(clipInfo.topBefore - 100)
    expect(clipInfo.widgetBottomAfterMove, 'clipped row: return brought widget back into view').toBeGreaterThan(0)

    await kp.dispatchTouch('touchend', REF, 0)
    await expect.poll(() => kp.measureAt(REF).then(m => m.heldAttr), { message: 'clipped row: hold released', timeout: 5_000 }).toBe(false)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    const afterClipRelease = await page.evaluate(name => {
      const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      const row = [...wg.querySelectorAll(':scope > .list > .list-item-container[data-id]')].find(
        el => window._item(el.getAttribute('data-id')!, true)?.name === name,
      ) as HTMLElement
      const wr = wg.getBoundingClientRect()
      const rr = row.getBoundingClientRect()
      const hit = document.elementFromPoint(Math.round(rr.left + 40), Math.round((rr.top + rr.bottom) / 2))
      return {
        scrollTop: document.body.scrollTop,
        rowBottom: rr.bottom,
        rowTop: rr.top,
        widgetBottom: wr.bottom,
        innerHeight: window.innerHeight,
        hitInsideRow: !!hit && row.contains(hit),
      }
    }, clipInfo.name)
    expect(Math.abs(afterClipRelease.scrollTop - clipInfo.topAfterMove), 'clipped row: release in view does not jump scroll').toBeLessThanOrEqual(1)
    expect(afterClipRelease.rowBottom, 'clipped row: unclipped inside widget bottom').toBeLessThanOrEqual(afterClipRelease.widgetBottom + 1)
    expect(afterClipRelease.rowTop, 'clipped row: inside viewport top').toBeGreaterThanOrEqual(0)
    expect(afterClipRelease.rowBottom, 'clipped row: inside viewport bottom').toBeLessThanOrEqual(afterClipRelease.innerHeight)
    expect(afterClipRelease.hitInsideRow, 'clipped row: elementFromPoint hits the unclipped row').toBe(true)

    // (d) Drag started on a held, grown list (3 -> 4 rows while held): hold ends on drag start,
    //     all bins are fully visible & hittable down to the grown bottom, and dropping into Done works
    await Promise.all(Array.from({ length: 7 }, (_, i) => kp.writeTodoStore(`#kp_e${String(i + 4).padStart(2, '0')}`, { _todoer: { snoozed: future } })))
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { message: 'drag edge: shrunk to 3 rows', timeout: 20_000 }).toBe(3)
    const headerTop = await page.evaluate(() => (document.querySelector('.header') as HTMLElement)?.offsetTop ?? 0)
    await kp.scrollAndSettle(Math.max(500, bigBefore.scrollTop))
    const dragBeforeGrow = await kp.measureAt(REF)
    expect(dragBeforeGrow.widgetBottom!, 'drag edge: 3-row widget wholly above').toBeLessThan(-100)

    await kp.dispatchTouch('touchstart', REF, 1)
    await kp.writeTodoStore('#kp_e04', { _todoer: { snoozed: 0 } })
    await expect.poll(() => kp.mainRowNames().then(r => r.length), { message: 'drag edge: grew to 4 rows while held', timeout: 15_000 }).toBe(4)
    const dragHeld = await kp.measureAt(REF)
    expect(dragHeld.heldAttr, 'drag edge: grown list is held').toBe(true)
    expect(Math.abs(dragHeld.compH! - dragBeforeGrow.compH!), 'drag edge: outer height held at 3 rows').toBeLessThanOrEqual(1)

    // pan back to the list while the touch is still held (so the hold is STILL active at drag start)
    await page.evaluate(pos => { document.body.scrollTop = pos }, headerTop)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    const beforeDragStart = await kp.measureAt(REF)
    expect(beforeDragStart.heldAttr, 'drag edge: hold still active when user reaches widget').toBe(true)

    const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
    const dragName = (await kp.mainRowNames())[0]!
    const rowBox = (await mainWidget.locator('.list > .list-item-container', { hasText: dragName }).boundingBox())!
    const startX = Math.round(rowBox.x + 25)
    const startY = Math.round(rowBox.y + rowBox.height / 2)
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX + 10, startY, { steps: 2 })
    await expect.poll(() => mainWidget.evaluate(w => w.classList.contains('dragging')), { message: 'drag edge: drag started', timeout: 5_000 }).toBe(true)

    const dragState = await page.evaluate(() => {
      const wg = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget') as HTMLElement
      const list = wg.querySelector(':scope > .list') as HTMLElement
      const wr = wg.getBoundingClientRect()
      const lr = list.getBoundingClientRect()
      const bins = (['agent', 'done', 'snooze', 'cancel'] as const).map(name => {
        const el = wg.querySelector(`:scope > .${name}.bin`) as HTMLElement
        const r = el.getBoundingClientRect()
        const hitBottom = document.elementFromPoint(Math.round((r.left + r.right) / 2), Math.round(r.bottom - 6))
        return {
          name,
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          height: r.height,
          insideWidget: r.top >= wr.top - 1 && r.bottom <= wr.bottom + 1,
          matchesList: r.height >= lr.height - 2,
          bottomHittable: !!hitBottom && (hitBottom === el || el.contains(hitBottom)),
        }
      })
      return {
        scrollTop: document.body.scrollTop,
        heldAttr: wg.hasAttribute('data-height-held'),
        heldVar: wg.style.getPropertyValue('--todoer-held-height'),
        heldFlag: !!(wg as any)._heightHeld,
        inHeldSet: (window as any)._todoer_reader?.held?.has(wg) ?? true,
        widgetH: wr.height,
        listH: lr.height,
        bins,
      }
    })
    expect([dragState.heldAttr, dragState.heldVar, dragState.heldFlag, dragState.inHeldSet], 'drag edge: hold cleared and widget removed from set on drag start').toEqual([false, '', false, false])
    expect(Math.abs(dragState.scrollTop - beforeDragStart.scrollTop), 'drag edge: no scroll write on drag start').toBeLessThanOrEqual(1)
    expect(dragState.widgetH, 'drag edge: widget expanded to full 4-row height').toBeGreaterThanOrEqual(dragState.listH - 1)
    for (const b of dragState.bins) {
      expect([b.insideWidget, b.matchesList, b.bottomHittable], `drag edge: ${b.name} bin fully visible and hittable down to bottom`).toEqual([true, true, true])
    }

    // drop into the lower half of the Done bin (where the 3-row clip would have cut it off)
    const doneBin = dragState.bins.find(b => b.name == 'done')!
    await page.mouse.move(Math.round((doneBin.left + doneBin.right) / 2), Math.round(doneBin.bottom - 10), { steps: 3 })
    await expect.poll(() => mainWidget.locator(':scope > .done.bin > *').count(), { message: 'drag edge: Done bin took dragged row', timeout: 5_000 }).toBe(1)
    await page.mouse.up()
    await expect.poll(() => mainWidget.evaluate(w => w.classList.contains('dragging')), { message: 'drag edge: drag ended', timeout: 5_000 }).toBe(false)
    await expect.poll(() => kp.mainRowNames().then(r => !r.includes(dragName) && r.length === 3), { message: `drag edge: ${dragName} left main list`, timeout: 15_000 }).toBe(true)
    await expect.poll(() => page.evaluate(n => ((window as any).__items as any[]).find(i => i.labelText == n)?.savedText ?? '', dragName), { message: `drag edge: ${dragName} marked #done`, timeout: 15_000 }).toContain('#done')

    await kp.dispatchTouch('touchend', REF, 0)
    await expect.poll(() => page.evaluate(() => (window as any)._todoer_reader?.held?.size ?? -1), { message: 'drag edge: remaining held set cleared after quiet', timeout: 5_000 }).toBe(0)
    expect(kp.rowDialogs, 'no unexpected dialogs').toEqual([])
    expect(kp.errors, 'no console errors').toEqual([])
    expect(kp.pageErrors, 'no page errors').toEqual([])
  } finally {
    undeleted = await kp.cleanupAccount()
  }
  expect(undeleted, 'all keep-place edges docs deleted').toBe(0)
})
