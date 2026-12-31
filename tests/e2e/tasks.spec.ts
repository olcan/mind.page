import { chromium, expect, test, type BrowserContext, type Dialog, type Page, type TestInfo, type Worker } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { resolve } from 'path'
import { OFFLINE_BROWSER_ARGS } from '../../src/e2e_lanes.js'
import { encodeInert } from '../../src/inert.js'
import { asUser, focusMindbox, mindbox, restoreDone, userSet } from './editor_helpers.js'
import { isolateEmulatorWebChannelPosts } from './emulator_webchannel.js'
import { customToken, firestore, install, interceptMindItems, laneProjectId, loadAnonymous, secretFor, signIn, waitForApp, type TestUser } from './helpers.js'
import { isEmulatorChannel400 } from './lifecycle_helpers.js'
import {
  PHRASE,
  TASKS_SHOTS,
  at,
  cleanupUsers,
  commands as commandsFor,
  enterPhrase,
  header,
  loaded,
  read,
  recorded,
  rewriteText as rewriteTextFor,
  savedId,
  serverStore as serverStoreFor,
  serverText as serverTextFor,
  storeDocId as storeDocIdFor,
  taskShot,
  top,
  writeStore as writeStoreFor,
} from './tasks_helpers.js'

// the task-agents todoer suite, split across three serial specs (all three:
// `tests/e2e/run.sh 'tests/e2e/tasks(2|3)?\.spec\.ts$'`; shared helpers in tasks_helpers.ts):
//   - tasks.spec.ts (`tasks` lane, rows 1-20): delegation & transport fixture recording
//     (vault design notes/design/mind_task_agents.md, 2.2-2.4, 6), selected delegated status line,
//     bin drag/layout/release/height, launch/reload/sign-out history, Option-run hold on the
//     anonymous notebook, waiting replies/bells/order, service-worker notifications, desktop and
//     phone touch bin buttons (sharing BIN_USER), and completing the last row by key
//   - tasks2.spec.ts (`admin` lane, rows 21-31): voice/talk controls, shortcuts menu, and
//     multi-window linking & Shift+click / Shift+j/k navigation
//   - tasks3.spec.ts (`contract` lane, rows 32-49): /vault link & _chat_command, snooze dialog &
//     pair rows, last-change views, do-not-disturb & wait, desktop bar fit, and keep-place
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)
test.use({ hasTouch: true }) // phase (c4) sends real touch input (CDP); nothing else in the lane depends on touch

const USER: TestUser = { uid: 'tasks_e2e', displayName: 'Tasks Test', email: 'tasks@e2e.test' }
const SECRET = secretFor(USER, PHRASE)
const TASK = '#e2e_task'
// the agent's inert answer (the production shape, vault design 2.1) under the owner's line, with an
// owner amendment inside it: the raw bytes the bridge must receive and the app must never lose
const ANSWER = '<!--inert-->\nagent: no; the reversion needs an older cache. (owner: check the snapshot too)\n<!--/inert-->'
const TASK_TEXT = `${TASK}\n#todo fix the cache\nreverts on a returning device\n${ANSWER}`
// the row's snippet runs from the tag into the following lines (200 characters), hidden tags dropped
const SNIPPET = 'fix the cache reverts on a returning device'
// the recording of the produced documents as the vault's transport fixture is EXPLICIT
// (RECORD_FIXTURES=1); every other run checks that the committed fixture still decodes
const RECORD = process.env.RECORD_FIXTURES === '1'
const OTHER = '#e2e_other'
const OTHER_TEXT = `${OTHER}\n#todo write the release note`
// a NAMED todo's row starts with its label (the todoer, 2026-09-26: the unique label the row's
// click targets, which a snippet from the #todo tag on never shows), then the snippet
const OTHER_ROW = `${OTHER} #todo write the release note`
const FIXTURE = resolve('tests/e2e/fixtures/task_command.json')
// the launch row's own account (the last row): the todoer over a page that holds what its flow needs
// and nothing else, so its launches re-rank and scroll for the row's reasons alone
const LAUNCH_USER: TestUser = { uid: 'tasks_launch_e2e', displayName: 'Tasks Launch', email: 'tasks_launch@e2e.test' }
const LAUNCH_SECRET = secretFor(LAUNCH_USER, PHRASE)
// the reload row's own account (the row after it), of the same make
const RELOAD_USER: TestUser = { uid: 'tasks_reload_e2e', displayName: 'Tasks Reload', email: 'tasks_reload@e2e.test' }
const RELOAD_SECRET = secretFor(RELOAD_USER, PHRASE)
// the sign-out row's account: no todoer, two items
const SWITCH_USER: TestUser = { uid: 'tasks_switch_e2e', displayName: 'Tasks Switch', email: 'tasks_switch@e2e.test' }
// the waiting-rows and bells row's own account: #todoer installed from mind.items, both widgets
const WAITS_USER: TestUser = { uid: 'tasks_waits_e2e', displayName: 'Tasks Waits', email: 'tasks_waits@e2e.test' }
const WAITS_SECRET = secretFor(WAITS_USER, PHRASE)
// the departed-row order row's own account: #todoer installed from mind.items, two windows
const ORDER_USER: TestUser = { uid: 'tasks_order_e2e', displayName: 'Tasks Order', email: 'tasks_order@e2e.test' }
const ORDER_SECRET = secretFor(ORDER_USER, PHRASE)
// the service-worker notifications row's own account: real notification permission + active SW
const NOTIFY_SW_USER: TestUser = { uid: 'tasks_notify_sw_e2e', displayName: 'Tasks Notify SW', email: 'tasks_notify_sw@e2e.test' }
const NOTIFY_SW_SECRET = secretFor(NOTIFY_SW_USER, PHRASE)
// the service-worker notification 'Talk about this' button row's own account
const NOTIFY_TALK_USER: TestUser = { uid: 'tasks_notify_talk_e2e', displayName: 'Tasks Notify Talk', email: 'tasks_notify_talk@e2e.test' }
const NOTIFY_TALK_SECRET = secretFor(NOTIFY_TALK_USER, PHRASE)
const NOTIFY_DONE_USER: TestUser = { uid: 'tasks_notify_done_e2e', displayName: 'Tasks Notify Done', email: 'tasks_notify_done@e2e.test' }
const NOTIFY_DONE_SECRET = secretFor(NOTIFY_DONE_USER, PHRASE)
const NOTIFY_BELL_USER: TestUser = { uid: 'tasks_notify_bell_e2e', displayName: 'Tasks Notify Bell', email: 'tasks_notify_bell@e2e.test' }
const NOTIFY_BELL_SECRET = secretFor(NOTIFY_BELL_USER, PHRASE)
const NOTIFY_SNOOZE_USER: TestUser = { uid: 'tasks_notify_snooze_e2e', displayName: 'Tasks Notify Snooze', email: 'tasks_notify_snooze@e2e.test' }
const NOTIFY_SNOOZE_SECRET = secretFor(NOTIFY_SNOOZE_USER, PHRASE)
// the bin-buttons, j/k row shortcuts, select-next, touch corner-size, and selected-row-border rows' account
const BIN_USER: TestUser = { uid: 'tasks_bin_e2e', displayName: 'Tasks Bin Buttons', email: 'tasks_bin@e2e.test' }
const BIN_SECRET = secretFor(BIN_USER, PHRASE)
// the empty-list clear-and-scroll row's own account: #todoer installed from mind.items
const EMPTY_LIST_USER: TestUser = { uid: 'tasks_empty_list_e2e', displayName: 'Tasks Empty List', email: 'tasks_empty_list@e2e.test' }
// the right-side grab / sleeping-bins row's own account
const BIN_GRAB_USER: TestUser = { uid: 'tasks_bin_grab_e2e', displayName: 'Tasks Bin Grab', email: 'tasks_bin_grab@e2e.test' }
const BIN_GRAB_SECRET = secretFor(BIN_GRAB_USER, PHRASE)
// the Part 2 easier-bins layout row's own account
const BIN_LAYOUT_USER: TestUser = { uid: 'tasks_bin_layout_e2e', displayName: 'Tasks Bin Layout', email: 'tasks_bin_layout@e2e.test' }
const BIN_LAYOUT_SECRET = secretFor(BIN_LAYOUT_USER, PHRASE)
// the bin release-point row's own account: fast return across agent bin and quick dip cancel outside bins
const BIN_RELEASE_USER: TestUser = { uid: 'tasks_bin_release_e2e', displayName: 'Tasks Bin Release', email: 'tasks_bin_release@e2e.test' }
const BIN_RELEASE_SECRET = secretFor(BIN_RELEASE_USER, PHRASE)
// the held-bin-height row's own account: straight drag of last row across all bins, zooms, and 1-row list
const BIN_HEIGHT_USER: TestUser = { uid: 'tasks_bin_height_e2e', displayName: 'Tasks Bin Height', email: 'tasks_bin_height@e2e.test' }
const BIN_HEIGHT_SECRET = secretFor(BIN_HEIGHT_USER, PHRASE)
// the selected delegated item-meta header line row's own account
const META_USER: TestUser = { uid: 'tasks_item_meta_e2e', displayName: 'Tasks Item Meta', email: 'tasks_item_meta@e2e.test' }
const META_SECRET = secretFor(META_USER, PHRASE)

const cleanup = () =>
  cleanupUsers([
    USER,
    LAUNCH_USER,
    RELOAD_USER,
    SWITCH_USER,
    WAITS_USER,
    ORDER_USER,
    NOTIFY_SW_USER,
    NOTIFY_TALK_USER,
    NOTIFY_DONE_USER,
    NOTIFY_BELL_USER,
    NOTIFY_SNOOZE_USER,
    BIN_USER,
    BIN_GRAB_USER,
    BIN_LAYOUT_USER,
    BIN_RELEASE_USER,
    BIN_HEIGHT_USER,
    META_USER,
  ])

const commands = (user = USER, secret = SECRET) => commandsFor(user, secret)
const writeStore = (id: string, name: string, item: unknown, user = USER, secret = SECRET) =>
  writeStoreFor(id, name, item, user, secret)
const serverText = (id: string, secret = SECRET) => serverTextFor(id, secret)
const storeDocId = (name: string, user = USER, secret = SECRET) => storeDocIdFor(name, user, secret)
const serverStore = (name: string, user = USER, secret = SECRET) => serverStoreFor(name, user, secret)
const rewriteText = (id: string, edit: (text: string) => string, secret = SECRET) => rewriteTextFor(id, edit, secret)

const command = (page: Page, text: string) =>
  page.evaluate(text => Promise.resolve(window._create(text, { command: true, return_alerts: true })).then(out => (typeof out == 'string' ? out : null)), text)

// a command typed into the mindbox and entered, as the owner does it: a handled /delegate or
// /takeback leaves the box EMPTY (their null return left the command in it; the owner,
// 2026-11-16). command() cannot see that: it normalizes every non-string result to null and
// neither enters the command into the box nor checks the box's value
async function entered(page: Page, text: string) {
  await focusMindbox(page)
  await mindbox(page).fill(text)
  await page.keyboard.press('Shift+Enter') // done once the modifier is released (Editor.svelte)
  await expect(mindbox(page)).toHaveValue('', { timeout: 30_000 })
}

// a refused gesture: the todoer reports it in the browser's alert (item code keeps the native
// dialogs; the harness dismisses them and keeps their messages) and the command handler returns
// the command text, which the app puts back in the box
const dialogs: string[] = []
async function refused(page: Page, text: string, message: RegExp) {
  const before = dialogs.length
  expect(await command(page, text)).toBeNull() // a string return goes to the editor, not the caller
  await expect.poll(() => page.evaluate(() => (window as any).MindBox.get()), { timeout: 10_000 }).toBe(text)
  await expect.poll(() => dialogs.length, { timeout: 10_000 }).toBeGreaterThan(before)
  expect(dialogs[dialogs.length - 1]).toMatch(message)
}

// the widgets' rows: the main list (the first widget) and the delegated list (the second), as
// [snippet text, pending kind or null, age or null] tuples in list order
type Row = [string, string | null, string | null]
async function lists(page: Page): Promise<{ main: Row[]; delegated: Row[] }> {
  return page.evaluate(() => {
    const widgets = [...document.querySelectorAll('.todoer-widget')]
    const rows = (widget: Element | undefined): Row[] =>
      [...(widget?.querySelectorAll('.list > .list-item-container') ?? [])].map(c => [
        (c.querySelector('.list-item')?.textContent ?? '').replace(/‎/g, '').replace(/\s+/g, ' ').trim(),
        c.getAttribute('data-pending'),
        c.querySelector('mark.age')?.textContent ?? null,
      ])
    return { main: rows(widgets[0]), delegated: rows(widgets[1]) }
  })
}

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('a delegation enqueues one command document, marks the item, and moves it through the overlay', async ({ page }) => {
  page.on('dialog', dialog => {
    dialogs.push(dialog.message())
    void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
  })
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
  const token = await customToken(USER)
  await page.goto('/')
  await page.waitForFunction(() => !!window.firebase?.auth?.signInWithCustomToken, null, { timeout: 30_000 })
  await page.evaluate(token => {
    sessionStorage.setItem('mindpage_signin_pending', '1')
    document.cookie = '__session=signin_pending;max-age=600'
    void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), token)
  }, token)
  await expect
    .poll(() => page.evaluate(() => window._init_time > 0 && window._readonly === false).catch(() => false), { timeout: 90_000 })
    .toBe(true)
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await expect
    .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 60_000 })
    .toBe(true)
  await page.reload()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

  // the pinned item with both widgets, then two todos
  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
  await page.evaluate(text => void window._create(text), TASK_TEXT)
  await page.evaluate(text => void window._create(text), OTHER_TEXT)
  await expect.poll(() => savedId(page, TASK), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => savedId(page, OTHER), { timeout: 30_000 }).toBeTruthy()
  const taskId = (await savedId(page, TASK))!
  await expect.poll(async () => (await lists(page)).main.map(r => r[0]).sort()).toEqual([OTHER_ROW, `${TASK} #todo ${SNIPPET}`]) // sorted: the labels lead the texts
  expect((await lists(page)).delegated).toEqual([])
  // the capture is the RAW text the server holds (the answer region included), not the app's
  // grammar-view read, whose inert regions are tokens
  await expect.poll(() => serverText(taskId), { timeout: 30_000 }).toBe(TASK_TEXT)
  const captured = TASK_TEXT
  expect(await read(page, TASK), 'the grammar view carries a token, not the region').not.toContain('agent:')

  // (a) the delegation
  expect(await command(page, `/delegate ${TASK}`)).toBeNull()
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(1)
  const [delegate] = await commands()
  expect(delegate.wrapper.name).toBe('task_command_' + delegate.wrapper.item.id)
  expect(delegate.wrapper.item).toEqual({
    task: taskId,
    id: delegate.wrapper.item.id,
    kind: 'delegate',
    epoch: 0,
    at: delegate.wrapper.item.at,
    body: captured, // the body BEFORE the marker and the route tag
  })
  expect(delegate.raw.hidden).toBe(true)
  expect(delegate.raw.text).toBeNull()
  expect(delegate.raw.user).toBe(USER.uid)
  // the transport fixture for the vault (tests/test_mindpage_tasks.py delivers both documents
  // through the real ingress): the command and the target item as the server holds them
  const itemDoc = (await firestore().collection('items').doc(taskId).get()).data()!
  const fixture = { user: USER.uid, secret: SECRET, doc: delegate.doc, data: delegate.raw, item: taskId, item_data: itemDoc, body: captured }
  if (RECORD) {
    mkdirSync(resolve('tests/e2e/fixtures'), { recursive: true })
    writeFileSync(FIXTURE, JSON.stringify(fixture, null, 2) + '\n')
  } else {
    expect(existsSync(FIXTURE), 'the recorded fixture exists (RECORD_FIXTURES=1 records it)').toBe(true)
    const recorded = JSON.parse(readFileSync(FIXTURE, 'utf8'))
    const { decryptWithSecret } = await import('../../src/crypto.js')
    const wrapper = JSON.parse(JSON.parse(await decryptWithSecret(recorded.data.cipher, recorded.secret)).text)
    expect([wrapper.name, wrapper.item.kind, wrapper.item.body]).toEqual([`task_command_${wrapper.item.id}`, 'delegate', recorded.body])
    expect(recorded.body, 'the recorded capture is the current one (RECORD_FIXTURES=1 re-records after a task text change)').toBe(captured)
  }
  // the presentation edits over the grammar view of the raw text: the marker after the tag
  // (suffix mode) and the route tag, once; the answer region survives byte for byte
  await expect.poll(() => serverText(taskId), { timeout: 30_000 }).toBe(`${TASK}\n#todo [delegated] fix the cache\nreverts on a returning device\n${ANSWER}\n#_agent/vault\n`)
  // the overlay: the item leaves the main list and shows delegated, pending, with no age yet
  await expect.poll(async () => await lists(page), { timeout: 30_000 }).toEqual({
    main: [[OTHER_ROW, null, null]],
    delegated: [[`? ${TASK} #todo [delegated] ${SNIPPET}`, 'delegate', '?']],
  })

  // (b) the bridge acknowledges: the projection written behind the app settles the overlay
  const STORE = 'e2e-task-store'
  const state = { held: 'agent', reason: 'delegated', epoch: 0, rev: 1, updated: Date.now(), worktree: null, phase: 'idle', acked: { [delegate.wrapper.item.id]: 'consumed' } }
  await writeStore(STORE, `global_store_${taskId}`, { _agent: { state } })
  await expect.poll(async () => await lists(page), { timeout: 30_000 }).toEqual({
    main: [[OTHER_ROW, null, null]],
    delegated: [[`<1m ${TASK} #todo [delegated] ${SNIPPET}`, null, '<1m']],
  })
  // the age keeps its full status line first in the tooltip and is not a tag (no search on click)
  const age = page.locator('.todoer-widget').nth(1).locator('mark.age')
  expect(await age.getAttribute('title')).toBe(`<1m\n${new Date(state.updated).toLocaleString()}`)
  await age.click()
  expect(await page.evaluate(() => (window as any).MindBox.get())).not.toContain('<1m')

  // (b3) the row keeps the bare age when the projection carries stats (vault design 9.6), while
  // the tooltip begins with the full status line followed by the first delegation's time and
  // `stats.agents`; a projection without stats shows the age alone in both (above)
  const since = Date.now() - 3_600_000
  await writeStore(STORE, `global_store_${taskId}`, { _agent: { state: { ...state, rev: 2, stats: { turns: 1, workers: 2, active: 0, cost: 1.5, since, agents: [['worker', 'claude-fable-5-2', 2, 1.4, 0, 0]] } } } })
  await expect
    .poll(() => age.getAttribute('title'), { timeout: 30_000 })
    .toBe(`<1m · 2w · $1.50\n${new Date(state.updated).toLocaleString()}\ndelegated ${new Date(since).toLocaleString()}\nworker · claude-fable-5-2 ×2 · $1.40`)
  expect(await lists(page)).toEqual({
    main: [[OTHER_ROW, null, null]],
    delegated: [[`<1m ${TASK} #todo [delegated] ${SNIPPET}`, null, '<1m']],
  })

  // (c) a hand-back: the bridge's marker and its _log block on the text (the block is the last
  // content, the route tag stays at the bottom), the projection and the one-shot unsnooze
  // an INFO line is faded (the app's console-info span); an unprefixed line (a STATUS one,
  // design 9.4) is left bare: the bright one
  const LOG = '```_log\n17:40 proposal drafted; gates next\nINFO: 17:41 handed back: question\nINFO: 17:41 turn 1 end 2m $0.42 · total 1 turn 0w $0.42\n```'
  await rewriteText(taskId, text => text.replace('[delegated]', '[question]').replace(/\n#_agent\/vault\n$/, `\n\n${LOG}\n#_agent/vault\n`))
  await expect.poll(() => serverText(taskId), { timeout: 30_000 }).toContain(`${ANSWER}\n\n${LOG}\n#_agent/vault\n`)
  // the rendered item ends with the log block (its level-highlighted lines do not defeat the
  // tail cleanup) and no empty paragraph holds the hidden tag under it
  await page.evaluate(name => void (location.hash = name), TASK) // show the item alone
  const content = () => page.evaluate(name => window._item(name, true)?.elem?.querySelector('.content')?.innerHTML ?? null, TASK)
  const tail = async () => (await content())?.slice(-700) ?? null // the assertion shows the tail on failure
  await expect.poll(tail, { timeout: 30_000 }).toMatch(/17:40 proposal drafted; gates next\n<span class="console-info">INFO: 17:41 handed back: question<\/span>\n<span class="console-info">INFO: 17:41 turn 1 end 2m \$0\.42 · total 1 turn 0w \$0\.42<\/span>\n?<\/code><\/pre>\s*$/)
  // and the two renderings differ in color: the INFO span faded, the bare line the block's own
  const colors = await page.evaluate(name => {
    const code = window._item(name, true)!.elem!.querySelector('code._log') as HTMLElement
    return [getComputedStyle(code.querySelector('.console-info')!).color, getComputedStyle(code).color]
  }, TASK)
  expect(colors[0], 'an INFO line is faded, an unprefixed one is not').not.toBe(colors[1])
  expect(await content()).not.toMatch(/<p>(?:\s|<mark class="[^"]*hidden[^"]*"[^>]*>[^<]*<\/mark>)*<\/p>\s*(?:<mark|<pre|$)/)
  await page.evaluate(() => void (location.hash = '')) // back to the pinned lists
  await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
  await writeStore(STORE, `global_store_${taskId}`, {
    _agent: { state: { ...state, held: 'owner', reason: 'question', epoch: 1, rev: 2, updated: Date.now() } },
    _todoer: { unsnoozed: Date.now() },
  })
  // the widget's own save (clearing the one-shot unsnooze) carries the bridge's projection as
  // delivered, never this tab's older copy: no revert for the bridge to repair
  await expect.poll(async () => (await serverStore(`global_store_${taskId}`))?._todoer?.unsnoozed ?? null, { timeout: 30_000 }).toBeNull()
  expect((await serverStore(`global_store_${taskId}`))._agent.state.rev, 'the projection survives the widget\'s save').toBe(2)
  await expect.poll(async () => await lists(page), { timeout: 30_000 }).toEqual({
    main: [
      [`${TASK} #todo [question] ${SNIPPET}`, null, null], // the snippet drops the _log block
      [OTHER_ROW, null, null],
    ],
    delegated: [],
  })

  // (c2) the saved list order and another writer (2026-09-12): a tab holding part of the items
  // (a stale device mid-sync) or an older build wrote the main list's order; this tab re-sorts
  // to it and does NOT write it back (a delivery-caused render reproduces the delivered string);
  // a local change (a resurfacing) writes the order with the unknown id kept in place; a store
  // stamped by a NEWER build makes this build stop writing orders and ask for a reload
  const otherId = (await savedId(page, OTHER))!
  const pinId = await page.evaluate(() => {
    const container = document.querySelector('.todoer-widget')?.closest('[data-item-id]')
    return window._item('id:' + container?.getAttribute('data-item-id'), true)?.saved_id ?? null
  })
  expect(pinId, 'the pinned item is saved').toBeTruthy()
  const PIN = `global_store_${pinId}`
  await expect.poll(() => storeDocId(PIN), { timeout: 30_000 }).toBeTruthy() // the widget saved its order
  const pinDoc = (await storeDocId(PIN))!
  const pinStore = await serverStore(PIN)
  const stale = `zzz-unknown,${otherId},${taskId}`
  await writeStore(pinDoc, PIN, { ...pinStore, _todoer: { ...pinStore._todoer, '#todo': stale } })
  await expect.poll(async () => (await lists(page)).main.map(r => r[0]), { timeout: 30_000 }).toEqual([
    OTHER_ROW,
    `${TASK} #todo [question] ${SNIPPET}`,
  ])
  await page.waitForTimeout(2500) // the delivered order stands (a stable final string, not a write count)
  expect((await serverStore(PIN))._todoer['#todo'], 'the delivered order stands, the unknown id kept').toBe(stale)
  // a local change: the bridge's resurfacing floats the task, and the widget saves the new order
  await writeStore(STORE, `global_store_${taskId}`, {
    _agent: { state: { ...state, held: 'owner', reason: 'question', epoch: 1, rev: 3, updated: Date.now() } },
    _todoer: { unsnoozed: Date.now() },
  })
  await expect.poll(async () => (await serverStore(PIN))._todoer['#todo'], { timeout: 30_000 }).toBe(`zzz-unknown,${taskId},${otherId}`)
  expect((await serverStore(PIN))._todoer.version, 'the writer stamps its build').toBe(1)
  // a newer build wrote the store: this build stops writing orders and asks for a reload once
  const newer = `${otherId},${taskId}`
  await writeStore(pinDoc, PIN, { ...(await serverStore(PIN)), _todoer: { ...(await serverStore(PIN))._todoer, '#todo': newer, version: 99 } })
  await expect.poll(async () => (await lists(page)).main.map(r => r[0])[0], { timeout: 30_000 }).toBe(OTHER_ROW)
  await writeStore(STORE, `global_store_${taskId}`, {
    _agent: { state: { ...state, held: 'owner', reason: 'question', epoch: 1, rev: 4, updated: Date.now() } },
    _todoer: { unsnoozed: Date.now() },
  })
  await expect.poll(() => dialogs.some(d => /reload to keep your todo order/.test(d)), { timeout: 30_000 }).toBe(true) // at least one notice; the exact count is a backfill
  await page.waitForTimeout(2500)
  expect((await serverStore(PIN))._todoer['#todo'], 'the newer build\'s order stands').toBe(newer)
  // back to this build's stamp and the order the later phases expect (the task first)
  await writeStore(pinDoc, PIN, { ...(await serverStore(PIN)), _todoer: { ...(await serverStore(PIN))._todoer, '#todo': `${taskId},${otherId}`, version: 1 } })
  await expect.poll(async () => (await lists(page)).main.map(r => r[0])[0], { timeout: 30_000 }).toBe(`${TASK} #todo [question] ${SNIPPET}`)
  // ... and the tab's OWN copy of the store carries the stamp back: a delivery is not copied
  // onto the item while the tab owes a save for that store, and a copy left at the newer stamp
  // refuses every later order save silently (the notice shows once), which could explain a
  // reorder below that never persisted (seen once, 2026-09-25; the copy's state at that failure
  // was not captured). a timeout here is a failure to investigate, never to retry around
  await expect
    .poll(() => page.evaluate(id => (window._item('id:' + id, true) as any)?._global_store?._todoer?.version, pinId), { timeout: 30_000 })
    .toBe(1)

  // (c3) the context menu on a row after a touch press is prevented (the suppression the todoer
  // adds; whether the delayed touch drag then starts on the owner's laptop is their trial); a
  // mouse or keyboard menu is not. The listener contract only: synthetic events, no gesture,
  // no Sortable press
  const rowMenu = (press: string | null, menu: Record<string, unknown>) =>
    page.evaluate(([press, menu]) => {
      const row = document.querySelector('.todoer-widget .list > .list-item-container') as HTMLElement
      if (press == 'keyboard') row.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }))
      else if (press) row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: press }))
      const event = 'pointerType' in menu ? new PointerEvent('contextmenu', { bubbles: true, cancelable: true, ...menu }) : new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      row.dispatchEvent(event)
      return event.defaultPrevented
    }, [press, menu] as [string | null, Record<string, unknown>])
  expect(await rowMenu('touch', {}), 'a touch press, a menu without a pointer type: prevented').toBe(true)
  expect(await rowMenu('mouse', {}), 'a mouse press: not prevented').toBe(false)
  expect(await rowMenu('touch', { pointerType: '' }), 'a keyboard menu (an empty pointer type) after a touch press: not prevented').toBe(false)
  expect(await rowMenu(null, { pointerType: 'touch' }), 'the menu event\'s own touch type: prevented').toBe(true)
  expect(await rowMenu('touch', { pointerType: 'mouse' }), 'the menu event\'s own mouse type wins over the press: not prevented').toBe(false)

  // (c4) a quick sideways touch grabs its row without the drag delay (the list's touch-action and
  // the todoer's _grab_on_sideways_touch): real touch input through CDP. The first row, pressed
  // and moved 12 px sideways, is chosen at once (the in-page clock: under the 250 ms delay),
  // then dragged on below the second row and released, which reorders the list (the saved order
  // flips); a touch moved down is never chosen (a scroll). A widget re-render during the press
  // (a store change landing) replaces the list under the touch, and a starved renderer can let
  // the delay end first, so the press is retried until it is conclusive; the order is put back
  // for the later phases
  const cdp = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', points: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
  const mainList = page.locator('.todoer-widget').first().locator('.list')
  const rowBox = async (text: string) => (await mainList.locator('> .list-item-container', { hasText: text }).boundingBox())!
  // the in-page clock: the press and the first move stamped by DOCUMENT-level capturing
  // pointer listeners (ahead of every listener on the list: Sortable's bubbling pointerdown
  // arms its timer later, and the todoer's capturing pointermove grabs later; a class observer
  // runs as a microtask right after the listener that changed the class, so a stamp taken by a
  // listener behind the todoer's would follow the choose), the choose by that class observer on
  // the list; the grab is conclusive only when the press and the move were observed on the
  // current list, the move came under the delay, and the row was chosen by the move (not before
  // it, as the delay path would have it)
  type Clock = { pressed: number; moved: number; chosen: number }
  const probe = () =>
    page.evaluate(() => {
      const w = window as any
      const list = document.querySelector('.todoer-widget .list') as HTMLElement
      const t: Clock = { pressed: 0, moved: 0, chosen: 0 }
      w.__touch = t
      w.__touchOff?.()
      const onDown = (e: PointerEvent) => e.pointerType == 'touch' && list.contains(e.target as Node) && (t.pressed = performance.now())
      const onMove = (e: PointerEvent) => e.pointerType == 'touch' && !t.moved && list.contains(e.target as Node) && (t.moved = performance.now())
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('pointermove', onMove, true)
      w.__touchOff = () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('pointermove', onMove, true)
      }
      new MutationObserver(() => {
        if (!t.chosen && list.querySelector('.sortable-chosen')) t.chosen = performance.now()
      }).observe(list, { subtree: true, attributes: true, attributeFilter: ['class'] })
    })
  const probed = () => page.evaluate(() => (window as any).__touch as Clock)
  const grab = async (text: string) => {
    let grabbed: Clock | null = null
    for (let attempt = 0; attempt < 5 && !grabbed; attempt++) {
      await probe()
      const box = await rowBox(text)
      const y = box.y + box.height / 2
      await touch('touchStart', [{ x: box.x + 40, y }])
      await touch('touchMove', [{ x: box.x + 52, y }]) // 12 px sideways
      const t = await probed()
      if (t.pressed && t.moved && t.moved - t.pressed < 250 && t.chosen > t.moved) grabbed = t
      else {
        await touch('touchCancel', []) // no tap, no click on the row
        await page.waitForTimeout(1000)
      }
    }
    expect(grabbed, `the ${text} row was chosen by the sideways move, under the delay`).not.toBeNull()
  }
  // the grabbed row dragged to a point in six moves (Sortable's fallback drag follows the touch)
  // and released, with a render of EVERY widget injected at the second move (2026-09-25): a
  // store delivery does this under the full gate's load, and Sortable keeps the drag's state in
  // variables shared by all its instances, so the delegated widget's re-render, which destroys
  // its Sortables, ended the main list's drag without its events: the ghost row stayed in the
  // list, unchoose never came and the widget kept its dragging class for good (the row's one
  // failure in every full gate). the todoer now defers every widget's render while any widget
  // drags and runs them at the release; the first move started the drag, so by the second the
  // dragging widget and both widgets' pending renders are observable
  type Point = { x: number; y: number }
  const dragTo = async (from: Point, to: Point | (() => Promise<Point>), { inject = true } = {}) => {
    // the first move past Sortable's fallback tolerance starts the drag, which changes the
    // widget's layout (the bins show, the list narrows): a target inside a bin is resolved then
    await touch('touchMove', [{ x: from.x + 8, y: from.y }])
    await page.waitForTimeout(60)
    const target = typeof to == 'function' ? await to() : to
    for (let step = 1; step <= 6; step++) {
      await touch('touchMove', [{ x: from.x + ((target.x - from.x) * step) / 6, y: from.y + ((target.y - from.y) * step) / 6 }])
      await page.waitForTimeout(60)
      if (step == 2 && inject) {
        await page.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
        expect(
          await page.evaluate(() => ({
            dragging: document.querySelectorAll('.todoer-widget.dragging').length,
            pending: [...document.querySelectorAll('.todoer-widget')].filter(w => (w as any)._renderPendingDragging).length,
          })),
          'the injected render found the drag on and deferred both widgets'
        ).toEqual({ dragging: 1, pending: 2 })
      }
    }
    await page.waitForTimeout(300) // the swap's animation
    await touch('touchEnd', [])
  }
  // the widget is a block while no row is dragged: it spans its item's text area whatever the
  // placeholder beside the item's number takes of it (a flex row is a formatting context of its own,
  // which the placeholder narrowed over the widget's whole height). A row beside the placeholder gives
  // way to it with everything it paints: its border when selected, its border and background when
  // chosen for a drag (a row's own box does not give way, so its .list-item paints them), here with
  // the room a watched item's mark adds to the placeholder (the vault item's 18 px margin). The text
  // of a long first row ends 5 px before the placeholder: that row's border and the 4 px of room at
  // a row's right, which this one row cannot make up for (its box ends at the placeholder; known
  // and told to the owner, 2026-11-28). What a later row paints ends 4 px beyond the area's edge,
  // each row's by its sign: the room again, which its width limit allows for, so that its text still
  // runs to the edge (a row is also shifted 3 px to the left). And the number stays tappable where a long first row's own box lies under it, also while
  // that row shows a pending command (its overlay is on the .list-item: on the row's own box it made
  // a stacking context above the number's button). Every row is made long for the measure, by a
  // filler that is removed
  expect(
    await page.evaluate(() => {
      const widget = document.querySelector('.todoer-widget')!
      const content = widget.closest('.item')!
      const style = getComputedStyle(content)
      const area = content.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth)
      const spacer = content.querySelector('[id^="menu-"]') as HTMLElement
      const rows = [...widget.querySelectorAll('.list > .list-item-container')]
      const fillers = rows.map(row => row.querySelector('.list-item')!.appendChild(Object.assign(document.createElement('span'), { textContent: ' filler'.repeat(80) })))
      spacer.style.marginLeft = '18px'
      const edge = spacer.getBoundingClientRect().left - 18 // the placeholder's margin edge: what stands beside it ends here
      // the boxes of the first row that paint a border or a background in a state, by their right ends
      const painted = (state: string) => {
        rows[0].classList.add(state)
        const boxes = [rows[0], rows[0].querySelector('.list-item')!].filter(box => {
          const style = getComputedStyle(box)
          return (parseFloat(style.borderTopWidth) > 0 && style.borderTopColor != 'rgba(0, 0, 0, 0)') || style.backgroundColor != 'rgba(0, 0, 0, 0)'
        })
        const ends = boxes.map(box => Math.round((box.getBoundingClientRect().right - edge) * 100) / 100)
        rows[0].classList.remove(state)
        return ends
      }
      // what a tap gets at a point inside both the first row's own box and the number's button, while
      // the row is pending
      const tapped = () => {
        const number = content.closest('.super-container')!.querySelector('.item-menu .index')!
        const [button, row] = [number.getBoundingClientRect(), rows[0].getBoundingClientRect()]
        const [left, right] = [Math.max(button.left, row.left), Math.min(button.right, row.right)]
        const [top, bottom] = [Math.max(button.top, row.top), Math.min(button.bottom, row.bottom)]
        if (left >= right || top >= bottom) return 'the row does not reach under the number'
        const pending = rows[0].getAttribute('data-pending')
        rows[0].setAttribute('data-pending', 'take_back')
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
        if (pending === null) rows[0].removeAttribute('data-pending')
        else rows[0].setAttribute('data-pending', pending)
        return hit && number.contains(hit) ? 'the number' : `${hit?.tagName}.${hit?.className}`
      }
      // where the first row's text may run to, from the placeholder's margin edge: its box's own border stands between
      const first = rows[0].querySelector('.list-item')!
      const firstStyle = getComputedStyle(first)
      const result = {
        // the premise: more than one row, the first one beside the placeholder, which takes of the text area
        premise: [rows.length > 1, rows[0].getBoundingClientRect().top < spacer.getBoundingClientRect().bottom, edge < area],
        widget: Math.round(widget.getBoundingClientRect().right - area),
        selected: painted('selected'),
        chosen: painted('sortable-chosen'),
        firstText: Math.round((first.getBoundingClientRect().right - parseFloat(firstStyle.borderRightWidth) - parseFloat(firstStyle.paddingRight) - edge) * 100) / 100,
        later: [...new Set(rows.slice(1).map(row => Math.round(row.querySelector('.list-item')!.getBoundingClientRect().right - area)))],
        tapped: tapped(),
      }
      spacer.style.marginLeft = ''
      fillers.forEach(filler => filler.remove())
      return result
    }),
    "the widget spans the text area; what a selected or chosen first row paints ends at the placeholder, and its text 5 px before it (its border and the room); what each later row paints ends 4 px beyond the edge (the room); a tap on the number over a pending first row gets the number"
  ).toEqual({ premise: [true, true, true], widget: 0, selected: [0], chosen: [0], firstText: -5, later: [4], tapped: 'the number' })
  await grab(SNIPPET)
  {
    // dragged on below the second row, released: the list reorders
    const first = await rowBox(SNIPPET)
    const second = await rowBox('write the release note')
    await dragTo({ x: first.x + 52, y: first.y + first.height / 2 }, { x: first.x + 52, y: second.y + second.height })
  }
  await expect.poll(async () => (await lists(page)).main.map(r => r[0]), { timeout: 30_000 }).toEqual([OTHER_ROW, `${TASK} #todo [question] ${SNIPPET}`])
  // the drag ended whole: no ghost or chosen row left behind (Sortable's plain hidden clone
  // would be a third row in the list assertion above), no widget still dragging, the deferred
  // renders run at the release
  await expect
    .poll(
      () =>
        page.evaluate(() => ({
          leftovers: document.querySelectorAll('.todoer-widget .sortable-fallback, .todoer-widget .sortable-ghost, .todoer-widget .sortable-chosen').length,
          dragging: document.querySelectorAll('.todoer-widget.dragging').length,
        })),
      { timeout: 10_000 }
    )
    .toEqual({ leftovers: 0, dragging: 0 })
  await expect.poll(async () => (await serverStore(PIN))._todoer['#todo'], { timeout: 30_000 }).toBe(`${otherId},${taskId}`)
  // a drop INTO A BIN with a render deferred carries no order hint (review 0): the row is outside
  // the list at the release, and a cancelled snooze restores it, so a hint recorded then (the
  // list without it) would put it first at the rebuild and persist that; the order stands
  await grab(SNIPPET)
  {
    const row = await rowBox(SNIPPET)
    await dragTo({ x: row.x + 52, y: row.y + row.height / 2 }, async () => {
      const bin = (await page.locator('.todoer-widget').first().locator('.snooze.bin').boundingBox())!
      return { x: bin.x + bin.width / 2, y: bin.y + bin.height / 2 }
    })
  }
  await expect(page.locator('.snooze-modal')).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('Escape') // no snooze time: the row is restored
  await expect(page.locator('.snooze-modal')).toBeHidden({ timeout: 10_000 })
  await expect.poll(async () => (await lists(page)).main.map(r => r[0]), { timeout: 30_000 }).toEqual([OTHER_ROW, `${TASK} #todo [question] ${SNIPPET}`])
  await page.waitForTimeout(2500) // a stable final string, not a write count (as in (c2))
  expect((await serverStore(PIN))._todoer['#todo'], 'the order stands after the cancelled bin drop').toBe(`${otherId},${taskId}`)
  // a drag while the save must WAIT (an unconfirmed corpus here; a dead stream or a resume hold
  // alike) keeps its order through the renders meanwhile (2026-09-26: the order hint stays until
  // a save persists it) and is persisted once the wait ends; the flag is the app's own window
  // property, put back afterwards
  await page.evaluate(() => void (window._server_confirmed = false))
  await grab(SNIPPET)
  {
    const first = await rowBox(SNIPPET) // the second row now: dragged back above the first
    const other = await rowBox('write the release note')
    await dragTo({ x: first.x + 52, y: first.y + first.height / 2 }, { x: first.x + 52, y: other.y }, { inject: false }) // no render during this drag: the hint is recorded regardless
  }
  await expect.poll(async () => (await lists(page)).main.map(r => r[0]), { timeout: 30_000 }).toEqual([`${TASK} #todo [question] ${SNIPPET}`, OTHER_ROW])
  // two renders before any save: the hint outlives the first (a hint consumed by one render lost the drag at the next)
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
    await page.waitForTimeout(1200)
  }
  expect((await lists(page)).main.map(r => r[0]), 'the drag survives the renders while its save waits').toEqual([`${TASK} #todo [question] ${SNIPPET}`, OTHER_ROW])
  expect((await serverStore(PIN))._todoer['#todo'], 'nothing written while the save waits').toBe(`${otherId},${taskId}`)
  await page.evaluate(() => void (window._server_confirmed = true))
  await expect.poll(async () => (await serverStore(PIN))._todoer['#todo'], { timeout: 30_000 }).toBe(`${taskId},${otherId}`)
  // a plain PRESS AND RELEASE on a row without a move (a click, minus the row's own click handler:
  // Sortable's pointerdown on the list and its mouseup on the document, the listener contract as
  // in (c3)) fires unchoose without a drag and saves nothing, and records no order hint (review
  // 0): a hint recorded then outlived the click, and the next remote reorder's render applied it
  // and persisted it over the newer order
  await page.evaluate(text => {
    const row = [...document.querySelectorAll('.todoer-widget .list > .list-item-container')].find(r => r.textContent!.includes(text)) as HTMLElement
    const box = row.getBoundingClientRect()
    const at = { clientX: box.left + 40, clientY: box.top + box.height / 2 }
    row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true, ...at }))
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, ...at }))
  }, SNIPPET)
  await page.waitForTimeout(500)
  await writeStore(pinDoc, PIN, { ...(await serverStore(PIN)), _todoer: { ...(await serverStore(PIN))._todoer, '#todo': `${otherId},${taskId}` } })
  await expect.poll(async () => (await lists(page)).main.map(r => r[0]), { timeout: 30_000 }).toEqual([OTHER_ROW, `${TASK} #todo [question] ${SNIPPET}`])
  await page.waitForTimeout(2500)
  expect((await serverStore(PIN))._todoer['#todo'], 'the remote reorder stands after a click without a drag').toBe(`${otherId},${taskId}`)
  // a touch moved down (past the tap slop) is a scroll: never chosen, the delay notwithstanding
  await probe()
  {
    const box = await rowBox('write the release note')
    await touch('touchStart', [{ x: box.x + 40, y: box.y + box.height / 2 }])
    await touch('touchMove', [{ x: box.x + 41, y: box.y + box.height / 2 + 24 }])
    await page.waitForTimeout(400) // past the delay
    const t = await probed()
    expect([t.pressed > 0, t.moved > 0, t.chosen], 'a downward move (observed on the list) grabs nothing').toEqual([true, true, 0])
    await touch('touchEnd', [])
  }
  // the order the later phases expect (the task first)
  await writeStore(pinDoc, PIN, { ...(await serverStore(PIN)), _todoer: { ...(await serverStore(PIN))._todoer, '#todo': `${taskId},${otherId}` } })
  await expect.poll(async () => (await lists(page)).main.map(r => r[0])[0], { timeout: 30_000 }).toBe(`${TASK} #todo [question] ${SNIPPET}`)

  // (d) a re-delegation under the current epoch, then a take-back that overlays at once and
  // refuses a further delegate until acknowledged; both typed into the box, which each clears
  await entered(page, `/delegate ${TASK}`)
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(2)
  const again = (await commands())[1]
  expect([again.wrapper.item.kind, again.wrapper.item.epoch]).toEqual(['delegate', 1])
  expect(again.wrapper.item.body).toContain('#todo [question] fix the cache') // the capture, before the new marker
  expect(again.wrapper.item.body).toContain(ANSWER) // raw, region included
  await expect.poll(() => serverText(taskId), { timeout: 30_000 }).toContain('#todo [delegated] fix the cache')
  const afterAgain = (await serverText(taskId))!
  expect(afterAgain.match(/#_agent\/vault/g)?.length).toBe(1) // the route tag once
  expect(afterAgain).toContain(ANSWER)
  await expect.poll(async () => (await lists(page)).delegated.map(r => r[1]), { timeout: 30_000 }).toEqual(['delegate'])
  await entered(page, `/takeback ${TASK}`)
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(3)
  const takeback = (await commands())[2]
  expect(takeback.wrapper.item).toEqual({ task: taskId, id: takeback.wrapper.item.id, kind: 'takeback', epoch: 1, at: takeback.wrapper.item.at })
  await expect.poll(async () => await lists(page), { timeout: 30_000 }).toEqual({
    main: [
      [`${TASK} #todo [delegated] ${SNIPPET}`, 'takeback', null],
      [OTHER_ROW, null, null],
    ],
    delegated: [],
  })
  await refused(page, `/delegate ${TASK}`, /take-back .* pending/)
  expect((await commands()).length).toBe(3)

  // (e) the size gate: a body over the agreed app-side bound (the bridge writer's stored-size
  // cap) is refused here, nothing written
  await page.evaluate(text => void window._create(text), `#e2e_huge\n#todo a huge one\n${'x'.repeat(300_000)}`)
  await expect.poll(() => savedId(page, '#e2e_huge'), { timeout: 60_000 }).toBeTruthy()
  await refused(page, '/delegate #e2e_huge', /too large/)
  expect((await commands()).length).toBe(3)
  expect(await read(page, '#e2e_huge')).not.toContain('[delegated]')

  // (g) the transport claim (design 3.1): a server-created command document survives a LATER
  // queued whole-store save of its task (a stale or offline tab's save is a different
  // document), and a delegation enqueued offline reaches the server as its own document when
  // the device reconnects. The kept command is phase (a)'s, as the server holds it now
  const keptDoc = await firestore().collection('items').doc(delegate.doc).get()
  const kept = { id: delegate.doc, cipher: keptDoc.data()!.cipher as string, wrapper: delegate.wrapper }
  const third = '#e2e_offline'
  await page.evaluate(text => void window._create(text), `${third}\n#todo an offline one`)
  await expect.poll(() => savedId(page, third), { timeout: 30_000 }).toBeTruthy()
  const thirdId = (await savedId(page, third))!
  await page.context().setOffline(true)
  // the kept command's task gets an unrelated store field, queued offline: a sentinel no
  // gesture clears (the whole-store save carries the app's copy of the projection along)
  const SENTINEL = 'offline store save ' + Date.now()
  await page.evaluate(([name, sentinel]) => {
    const item = window._item(name)! as any
    item.global_store._e2e = { sentinel }
  }, [TASK, SENTINEL] as const)
  // an offline delegation of another todo: the overlay begins at the enqueue
  expect(await command(page, `/delegate ${third}`)).toBeNull()
  await expect.poll(async () => (await lists(page)).delegated.map(r => r[1]), { timeout: 30_000 }).toContain('delegate')
  expect((await commands()).length, 'nothing reached the server while offline').toBe(3)
  expect(await serverStore(`global_store_${taskId}`), 'the store save is still queued').not.toHaveProperty('_e2e')
  await page.context().setOffline(false)
  // the barrier: the server's decrypted hidden store carries the sentinel
  await expect.poll(async () => (await serverStore(`global_store_${taskId}`))?._e2e?.sentinel ?? null, { timeout: 60_000 }).toBe(SENTINEL)
  // the kept command document: the same document, the same ciphertext, the same payload
  const keptAfter = await firestore().collection('items').doc(kept.id).get()
  expect(keptAfter.exists, 'the command document survives the later store save').toBe(true)
  expect(keptAfter.data()!.cipher).toBe(kept.cipher)
  expect((await commands()).find(c => c.doc == kept.id)?.wrapper).toEqual(kept.wrapper)
  // the offline delegation landed as its own document
  await expect.poll(async () => (await commands()).length, { timeout: 60_000 }).toBe(4)
  const offline = (await commands())[3]
  expect([offline.wrapper.item.kind, offline.wrapper.item.task]).toEqual(['delegate', thirdId])
  await expect.poll(() => serverText(thirdId), { timeout: 30_000 }).toContain('[delegated]')

  // (f) the drag gesture: the other todo to the main widget's agent bin. A widget re-render
  // (a store or item change landing during the press) replaces the list under the pointer, so
  // the press is retried until the widget enters its dragging state
  const widget = page.locator('.todoer-widget').first()
  let dragging = false
  for (let attempt = 0; attempt < 5 && !dragging; attempt++) {
    const row = widget.locator('.list-item-container', { hasText: 'write the release note' })
    const box = (await row.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(400) // the widget's drag delay
    await page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2 + 5, { steps: 5 })
    dragging = /dragging/.test((await widget.getAttribute('class')) ?? '')
    if (!dragging) {
      await page.mouse.up()
      await page.waitForTimeout(1000)
    }
  }
  expect(dragging, 'the widget entered its dragging state').toBe(true)
  const bin = (await widget.locator('.bin.agent').boundingBox())!
  await page.mouse.move(bin.x + bin.width / 2, bin.y + bin.height / 2, { steps: 20 })
  await page.mouse.up()
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(5)
  const dragged = (await commands())[4]
  expect([dragged.wrapper.item.kind, dragged.wrapper.item.task]).toEqual(['delegate', await savedId(page, OTHER)])
  await expect.poll(async () => (await lists(page)).delegated.map(r => r[1]), { timeout: 30_000 }).toEqual(['delegate', 'delegate'])

  // (i) the plain-text form (vault design 2.2): `/delegate <text>` creates the todo as /todo
  // does and delegates it once its save names it (the command's task is the new item's saved
  // id, the capture its created text), the command consumed (no retry offered: a retry would
  // create a second todo); the created item's id is a reference, a re-delegation as in (d)
  expect(await command(page, '/delegate check the backups')).toBeNull()
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(6)
  const plain = (await commands())[5]
  const plainId = plain.wrapper.item.task as string
  expect(plain.wrapper.item).toEqual({ task: plainId, id: plain.wrapper.item.id, kind: 'delegate', epoch: 0, at: plain.wrapper.item.at, body: '#todo check the backups' })
  expect([taskId, thirdId, await savedId(page, OTHER)], 'a new item').not.toContain(plainId)
  await expect.poll(() => serverText(plainId), { timeout: 30_000 }).toBe('#todo [delegated] check the backups\n#_agent/vault\n')
  await expect.poll(async () => (await lists(page)).delegated, { timeout: 30_000 }).toContainEqual(['? #todo [delegated] check the backups', 'delegate', '?'])
  await expect.poll(() => page.evaluate(() => (window as any).MindBox.get()), { timeout: 10_000 }).toBe('')
  expect(await command(page, `/delegate ${plainId}`)).toBeNull()
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(7)
  expect((await commands())[6].wrapper.item.task).toBe(plainId)
  const rows = await lists(page)
  expect([...rows.main, ...rows.delegated].filter(r => r[0].includes(plainId)), 'no todo made of the id').toEqual([])

  // (h) a TASK item that runs looks as any running item does (2026-11-18, the owner: the running
  // border and the dimming go for "running" items, "including chat/agent running items"): the
  // circle left of its number, no overlay and no blue border. Until then a task item (its store
  // carries the bridge's `_agent.state`, vault design 9.6) had the blue border without the
  // overlay and every other item both. The other todo, with no `_agent.state`, is the comparison
  const setRunning = (name: string, running: boolean) =>
    page.evaluate(([name, running]) => void ((window._item(name as string, true) as any).running = running), [name, running] as const)
  const BLUE = 'rgb(68, 170, 255)' // #4af, the circle's and the border's that went
  const marked = (name: string) =>
    page.evaluate(([name, blue]) => {
      const elem = window._item(name, true)!.elem!
      const container = elem.querySelector('.container') as HTMLElement
      const mark = elem.querySelector('.item-menu > .index > .running-mark') // the circle's element, there while the item runs
      return {
        running: container.classList.contains('running'),
        circle: !!mark && getComputedStyle(mark, '::before').borderTopColor == blue,
        overlay: getComputedStyle(elem.querySelector('.loading')!).visibility,
        border: getComputedStyle(container).borderTopColor == blue,
      }
    }, [name, BLUE])
  const taskStore = await serverStore(`global_store_${taskId}`)
  expect([!!taskStore._agent?.state, !!(await serverStore(`global_store_${otherId}`))?._agent?.state], 'the premise: a task item and one that is none').toEqual([true, false])
  for (const name of [TASK, OTHER]) {
    await page.evaluate(name => void (location.hash = name), name)
    await expect.poll(() => page.evaluate(name => !!window._item(name, true)?.elem, name), { timeout: 30_000 }).toBe(true)
    await setRunning(name, true)
    await expect.poll(() => marked(name), { timeout: 15_000 }).toEqual({ running: true, circle: true, overlay: 'hidden', border: false })
    await setRunning(name, false)
    await expect.poll(() => marked(name), { timeout: 15_000 }).toEqual({ running: false, circle: false, overlay: 'hidden', border: false })
  }

  // (j) projects (the vault's notes/design/mind_project_agent.md 2.4, 2.7, 4): a PROJECT asking
  // sits in the MAIN list while agent-held (its work continues); the owner answers through the
  // main widget's delegate (a command document, the overlay to the delegated list) and takes it
  // back with /takeback (the overlay to the main list); a bound CHILD (its projection carries
  // `parent`) sits in the delegated list when owner-held under the project's standing /land
  // (2.9: without it a proposal is the owner's and sits in the main list), marked ↳ with its
  // parent in the tooltip, and the owner accepts its proposal by an unchanged re-delegation (the command
  // document carries the capture as the server holds it); a take-back on the child overlays it
  // into the main list at once
  await page.evaluate(name => void (location.hash = ''), '')
  const childId = (await savedId(page, OTHER))!
  // the bridge's projections acknowledge every command the earlier phases left pending (the
  // take-back of (d), the drag of (f)), so the overlay yields to the projection's placement
  const ackedFor = async (id: string) => Object.fromEntries((await commands()).filter(c => c.wrapper.item.task == id).map(c => [c.wrapper.item.id, 'consumed']))
  const asking = { held: 'agent', reason: 'question', epoch: 3, rev: 9, updated: Date.now(), worktree: null, phase: 'idle', acked: await ackedFor(taskId), project: true, stats: { turns: 4, workers: 2, active: 1, cost: 3.5, since: 1, unknown: 0, sub: 0, children: 1 } }
  await writeStore(STORE, `global_store_${taskId}`, { ...taskStore, _agent: { state: asking } })
  const childState = { held: 'owner', reason: 'proposal', epoch: 1, rev: 2, updated: Date.now(), worktree: null, phase: 'idle', acked: await ackedFor(childId), parent: taskId }
  await writeStore('e2e-child-store', `global_store_${childId}`, { _agent: { state: childState } })
  // the rows' texts (the delegated widget prefixes its age mark; the other todo carries the
  // marker phase (f) wrote): a row is matched by its text's end and its pending mark
  const PROJECT_ROW = `${TASK} #todo [delegated] ${SNIPPET}`
  const CHILD_ROW = `↳ ${OTHER} #todo [delegated] write the release note` // the prefix, then the label
  const has = (rows: Row[], text: string, pending: string | null) => rows.filter(r => r[0].endsWith(text) && r[1] == pending).length == 1 // exactly one row
  await expect.poll(async () => has((await lists(page)).main, PROJECT_ROW, null), { timeout: 30_000 }).toBe(true)
  // the vault's project design 2.9 (the owner, 2026-09-30): a child's PROPOSAL on a project
  // without a standing /land is the owner's to accept, so it sits in the MAIN list beside its
  // parent; under the project's standing /land (`standing_land` on the parent's projection)
  // the parent lands it, and the child stays in the delegated list
  await expect.poll(async () => has((await lists(page)).main, CHILD_ROW, null), { timeout: 30_000 }).toBe(true)
  await writeStore(STORE, `global_store_${taskId}`, { ...taskStore, _agent: { state: { ...asking, rev: 10, standing_land: true } } })
  await expect.poll(async () => has((await lists(page)).delegated, CHILD_ROW, null), { timeout: 30_000 }).toBe(true)
  const placed = await lists(page) // the other todos of the lane sit where they sat
  expect(placed.main.some(r => r[0].endsWith(CHILD_ROW))).toBe(false)
  expect(placed.delegated.some(r => r[0].endsWith(PROJECT_ROW))).toBe(false)
  const childRow = page.locator('.todoer-widget').nth(1).locator('.list > .list-item-container', { hasText: 'write the release note' })
  expect(await childRow.getAttribute('title')).toMatch(/^child of .*fix the cache/)
  const before = (await commands()).length
  expect(await command(page, `/delegate ${TASK}`)).toBeNull() // the answer: the overlay to delegated
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(before + 1)
  await expect.poll(async () => has((await lists(page)).delegated, PROJECT_ROW, 'delegate'), { timeout: 30_000 }).toBe(true)
  expect(await command(page, `/takeback ${TASK}`)).toBeNull() // reclaimed: the overlay to main
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(before + 2)
  await expect.poll(async () => has((await lists(page)).main, PROJECT_ROW, 'takeback'), { timeout: 30_000 }).toBe(true)
  // the child: an unchanged re-delegation is its acceptance (the capture as the server holds it)
  const childText = (await serverText(childId))!
  const known = new Set((await commands()).map(c => c.wrapper.item.id)) // the commands so far
  expect(await command(page, `/delegate ${OTHER}`)).toBeNull()
  await expect.poll(async () => (await commands()).length, { timeout: 30_000 }).toBe(before + 3)
  const accept = (await commands()).find(c => !known.has(c.wrapper.item.id))! // the new one
  expect([accept.wrapper.item.task, accept.wrapper.item.kind]).toEqual([childId, 'delegate'])
  expect([accept.wrapper.item.epoch, accept.wrapper.item.body]).toEqual([1, childText])
  await expect.poll(async () => has((await lists(page)).delegated, CHILD_ROW, 'delegate'), { timeout: 30_000 }).toBe(true)
  expect(await command(page, `/takeback ${OTHER}`)).toBeNull() // the owner reclaims the child
  await expect.poll(async () => has((await lists(page)).main, CHILD_ROW, 'takeback'), { timeout: 30_000 }).toBe(true)
  expect(has((await lists(page)).main, PROJECT_ROW, 'takeback')).toBe(true)

  // (k) a row's click targets its item by NAME (the app's: the unique label when it has one,
  // else the id reference), since the app lists a target's children and navigates them under
  // its label only; the re-render its search causes marks the clicked row selected. The click
  // lands at the row's right end, past its text (a mark carries its own tag click)
  const mainRow = (text: string) => page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: text })
  const clickRow = async (text: string) => {
    const row = mainRow(text).locator('.list-item')
    const box = (await row.boundingBox())!
    await row.click({ position: { x: box.width - 8, y: box.height / 2 } })
  }
  const boxText = () => page.evaluate(() => (window as any).MindBox.get().trim())
  const selectedRow = () => page.evaluate(() => document.querySelector('.todoer-widget .list-item-container.selected')?.getAttribute('data-id') ?? null)
  await clickRow('write the release note')
  await expect.poll(boxText, { timeout: 10_000 }).toBe(OTHER) // the unique label
  await expect.poll(selectedRow, { timeout: 10_000 }).toBe(await page.evaluate(name => window._item(name, true)!.id, OTHER))
  // the todo's line is marked in the selected item for the edit that may follow (the row's class above comes
  // from the query alone and says nothing of the mark): the target is the item, the range its own line's
  await expect
    .poll(
      () =>
        page.evaluate(name => {
          const item = window._item(name, true)!
          const line = item.text.split('\n').find(line => line.includes('write the release note'))!
          const target = document.querySelector('.container.target')
          return target?.getAttribute('data-item-id') == item.id && target.getAttribute('data-selection') == `${item.text.indexOf(line)},${item.text.indexOf(line) + line.length}`
        }, OTHER),
      { message: "the todo's line is marked in the selected item", timeout: 10_000 },
    )
    .toBe(true)
  // two todos sharing the label #todo have no unique label: the id reference
  for (const text of ['#todo twin one', '#todo twin two']) await page.evaluate(text => void window._create(text), text)
  await expect(mainRow('twin one')).toHaveCount(1)
  await expect(mainRow('twin two')).toHaveCount(1)
  // unnamed, their rows start with the snippet itself (the labeled rows above start with the label)
  expect((await lists(page)).main.map(r => r[0]).filter(t => t.includes('twin')).sort()).toEqual(['#todo twin one', '#todo twin two'])
  const twinId = (await mainRow('twin one').getAttribute('data-id'))!
  // selected by the SAVED id, the one an address resolves after a reload (the row's own id is the tab's)
  await expect.poll(() => page.evaluate(id => (window._item(id, true)!.saved_id as unknown as string | null) ?? null, twinId), { timeout: 30_000 }).toBeTruthy()
  const twinSaved = await page.evaluate(id => window._item(id, true)!.saved_id as unknown as string, twinId)
  expect(twinSaved, "the tab's own id of an item created in it is not its saved id").not.toBe(twinId)
  await clickRow('twin one')
  await expect.poll(boxText, { timeout: 10_000 }).toBe('id:' + twinSaved)
  await expect.poll(selectedRow, { timeout: 10_000 }).toBe(twinId)
  const targetInBand = () =>
    page.evaluate(() => {
      const scroller = ((window as any)._scroller?.() as HTMLElement | null) ?? document.body
      const sup = document.querySelector('.column:not(.hidden) .super-container.target') as HTMLElement | null
      const vh = visualViewport?.height ?? window.innerHeight
      return !!sup && sup.offsetTop >= scroller.scrollTop && sup.offsetTop <= scroller.scrollTop + vh - 200
    })
  const twinMark = () =>
    page.evaluate(id => {
      const target = document.querySelector('.container.target')
      return target?.getAttribute('data-item-id') == id ? target.getAttribute('data-selection') : null
    }, twinId)
  // isolate click two: await click one's delayed mark and scroll (plus DOM settlement) before clearing
  // the mark and positioning scrollTop for click two
  await expect
    .poll(twinMark, { message: "first click's line mark settled before positioning click two", timeout: 10_000 })
    .toBe(`0,${'#todo twin one'.length}`)
  await expect
    .poll(targetInBand, { message: "first click's scroll settled before positioning click two", timeout: 10_000 })
    .toBe(true)
  await page.evaluate(() => (window as any)._update_dom?.())
  // the row of the todo already selected selects it (never opens the editor), scrolling it back into view
  // when out of view, marking its line for a later tap on the item itself, and leaving the box & history as
  // they are (2026-12-21: consistent with notifications)
  const shownEntry = await page.evaluate(() => history.state.index as number)
  const scrollSetup = await page.evaluate(id => {
    const scroller = ((window as any)._scroller?.() as HTMLElement | null) ?? document.body
    const row = document.querySelector(`.todoer-widget .list > .list-item-container[data-id="${id}"] .list-item`) as HTMLElement | null
    const sup = document.querySelector('.column:not(.hidden) .super-container.target') as HTMLElement | null
    const target = document.querySelector('.container.target') as HTMLElement | null
    if (!row || !sup || !target) return null
    target.removeAttribute('data-selection')
    const vh = visualViewport?.height ?? window.innerHeight
    const rowTop = row.getBoundingClientRect().top + scroller.scrollTop
    const targetTop = sup.offsetTop
    // place scroll so the row sits in the viewport while the target sits below the scroll band
    const desired = Math.max(0, Math.min(Math.floor(rowTop - 16), Math.floor(targetTop - (vh - 200) - 60)))
    scroller.scrollTop = desired
    const rr = row.getBoundingClientRect()
    return {
      beforeTop: Math.round(scroller.scrollTop),
      targetTop: Math.round(targetTop),
      outOfBand: targetTop < scroller.scrollTop || targetTop > scroller.scrollTop + vh - 200,
      rowInView: rr.top >= 0 && rr.bottom <= vh,
      clearedMark: target.getAttribute('data-selection') === null,
      clickX: rr.left + rr.width - 8,
      clickY: rr.top + rr.height / 2,
    }
  }, twinId)
  expect(scrollSetup, 'setup placed already-selected row in view and target out of scroll band').toMatchObject({
    outOfBand: true,
    rowInView: true,
    clearedMark: true,
  })
  await page.mouse.click(scrollSetup!.clickX, scrollSetup!.clickY)
  await expect
    .poll(targetInBand, { message: 'clicking the already-selected todo row scrolls its out-of-view target into view', timeout: 10_000 })
    .toBe(true)
  await expect
    .poll(twinMark, { message: "the already-selected row click still marks the todo's line for a later edit", timeout: 10_000 })
    .toBe(`0,${'#todo twin one'.length}`)
  await page.evaluate(() => (window as any)._update_dom?.())
  const editing = () =>
    page.evaluate(() => {
      const box = document.activeElement as HTMLTextAreaElement
      return box?.tagName == 'TEXTAREA' && box.id != 'textarea-mindbox' ? { value: box.value, start: box.selectionStart, end: box.selectionEnd } : null
    })
  expect(await editing(), 'clicking the already-selected row does not focus an item editor').toBeNull()
  expect(await page.locator('.container.editing').count(), 'clicking the already-selected row opens no editor').toBe(0)
  expect(await page.evaluate(id => (window._item(id, true) as any).editing as boolean, twinId), 'item is not editing').toBe(false)
  expect(await boxText(), 'the box still holds the saved id').toBe('id:' + twinSaved)
  expect(await page.evaluate(() => history.state.index as number), 'no duplicate history entry added').toBe(shownEntry)
  // the same row clicked while ANOTHER name sits typed in the box and not yet applied (inside the box's
  // debounce): the row's click supersedes the pending name for its own todo without opening an editor, so
  // the pending name must not take the target over once its debounce elapses. The typed input and the row's
  // click come in one call, the click after the page has rendered the typed text, as a real click after a
  // real key always does (delivered before that DOM update, the click's select can leave the textarea
  // showing the typed name), and well inside the debounce
  const turn = await page.evaluate(
    async ([id, other]) => {
      const w = window as any
      const box = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      box.focus({ preventScroll: true })
      box.value = other
      box.dispatchEvent(new Event('input'))
      const typed = w._editor_change_pending as boolean
      await new Promise(resolve => setTimeout(resolve))
      const pending = w._editor_change_pending as boolean
      ;(document.querySelector(`.todoer-widget .list > .list-item-container[data-id="${id}"] .list-item`) as HTMLElement).click()
      return { typed, pending, still: w._editor_change_pending as boolean }
    },
    [twinId, OTHER],
  )
  expect(turn, "the other name was still pending at the click, and the row's click superseded it for its own todo").toEqual({ typed: true, pending: true, still: false })
  // past the debounce's time, the pending name has had its turn: nothing took the target over and no editor opened
  await page.waitForTimeout(700)
  expect(
    [
      await boxText(),
      await editing(),
      await page.locator('.container.editing').count(),
      await page.evaluate(() => history.state.index as number),
    ],
    'the box and entry stay with the clicked todo and no editor opens',
  ).toEqual(['id:' + twinSaved, null, 0, shownEntry])

  // (l) the child-customization hook (the vault's notes/design/mind_task_chat.md, section 3):
  // the todoer's _init (an #_init item, run at load) defines window._customize_child, and the
  // app calls it after it allocates a child's label (Ctrl+Enter on a unique label): a child of
  // a #todo becomes a TASK CHAT, its label retained, the route tag and #_autodep beside it and
  // the first user turn on the next line, the caret collapsed at the end so the first typed
  // character extends the turn; the tag applies to the chat's DESCENDANTS (2026-09-27): the
  // chat itself does not depend on the todo, while a child of it depends on it by label prefix
  // and continues it with no hidden tag; since the owner's word of 2026-12-17, any other
  // uniquely named parent (neither #vault/#vault/... nor carrying/under #_autodep, with a unique
  // #chat root) also gets the standalone chat header, while an excluded parent keeps its plain
  // child (the caret collapsed after the space)
  expect(await page.evaluate(() => typeof (window as any)._customize_child)).toBe('function')
  const editorState = () =>
    page.evaluate(() => {
      const box = document.activeElement as HTMLTextAreaElement
      return box?.tagName == 'TEXTAREA' ? { value: box.value, start: box.selectionStart, end: box.selectionEnd } : null
    })
  const createChild = async (parent: string) => {
    await userSet(page, parent, { scroll: true })
    await page.waitForTimeout(500)
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
    await page.keyboard.press('Control+Enter')
    await expect.poll(async () => (await editorState())?.value?.startsWith(parent + '/') ?? false, { timeout: 10_000 }).toBe(true)
    return (await editorState())!
  }
  // the chat lineage the hook reads is the app's own: the #chat root (autodep, so its
  // label-prefixed items depend on it) and the #chat/vault route item, as an account has them
  for (const text of ['#chat #_autodep\nconfig', '#chat/vault #_agent/vault\ncommand item']) await page.evaluate(text => void window._create(text), text)
  await expect.poll(() => savedId(page, '#chat/vault'), { timeout: 30_000 }).toBeTruthy()
  const CHATTY = '#e2e_chatty'
  await page.evaluate(text => void window._create(text), `${CHATTY}\n#todo chat about me`)
  await expect.poll(() => savedId(page, CHATTY), { timeout: 30_000 }).toBeTruthy()
  const chat = await createChild(CHATTY)
  const CHAT_TEXT = `${CHATTY}/0 #_chat/vault #_autodep\n<<user>> `
  expect(chat).toEqual({ value: CHAT_TEXT, start: CHAT_TEXT.length, end: CHAT_TEXT.length })
  await page.keyboard.type('how is it going?')
  expect((await editorState())!.value, 'the first typed character extends the turn').toBe(CHAT_TEXT + 'how is it going?')
  await page.keyboard.press('Control+Enter') // done: saved as the task's chat (no bridge in this lane: it stays pending)
  await expect.poll(() => savedId(page, `${CHATTY}/0`), { timeout: 30_000 }).toBeTruthy()
  const box = () => page.evaluate(() => (window as any).MindBox.get())
  await expect.poll(box, { message: 'the box navigates to the new chat (its label, then a space)' }).toBe(`${CHATTY}/0 `)
  // the carrier adopts no parent: the chat's dependencies are the route item's closure, never
  // the todo (the ids as this tab holds them: an item created here keeps its temporary id
  // until the tab reloads, so the comparison is by the tab's own item handles)
  const idOf = (name: string) => page.evaluate(n => (window._item(n, true) as any)?.id ?? null, name)
  const chatDeps = await page.evaluate(name => (window._item(name, true) as any)?.dependencies ?? null, `${CHATTY}/0`)
  expect(chatDeps, 'the chat depends on the route item').toContain(await idOf('#chat/vault'))
  expect(chatDeps, 'the chat does not depend on the todo').not.toContain(await idOf(CHATTY))
  const continued = await createChild(`${CHATTY}/0`)
  const CONTINUED = `${CHATTY}/0/0\n<<user>> `
  const shapes = await page.evaluate(name => {
    const p = window._item(name, true) as any
    return JSON.stringify({ tags: p?.tags, hidden: p?.tags_hidden, label: p?.label, text: p?.text, deps: p?.dependencies })
  }, `${CHATTY}/0`)
  expect(continued, shapes).toEqual({ value: CONTINUED, start: CONTINUED.length, end: CONTINUED.length })
  // saved: the box navigates to the continuation too, although its label is followed by a
  // newline, not a space (the owner, 2026-09-27: the box was cleared, and the child's ancestry
  // with it)
  await page.keyboard.type('deeper')
  await page.keyboard.press('Control+Enter')
  await expect.poll(() => savedId(page, `${CHATTY}/0/0`), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(box, { message: 'the box navigates to the continuation' }).toBe(`${CHATTY}/0/0 `)
  // a renamed node (parent tags, 2026-09-28: `#p/plan-b #_p/0/0` sits under #p/0/0 in the tree)
  // continues with the turn alone too: the hook's ancestor walk reaches the carrier through the
  // tag parent, and the app makes the child adopt the renamed node
  await page.evaluate(text => void window._create(text), `${CHATTY}/plan-b #_${CHATTY.slice(1)}/0/0\n<<user>> plan b`)
  await expect.poll(() => savedId(page, `${CHATTY}/plan-b`), { timeout: 30_000 }).toBeTruthy()
  const renamed = await createChild(`${CHATTY}/plan-b`)
  const RENAMED = `${CHATTY}/plan-b/0\n<<user>> `
  expect(renamed).toEqual({ value: RENAMED, start: RENAMED.length, end: RENAMED.length })
  await page.keyboard.type('under the rename')
  await page.keyboard.press('Control+Enter')
  await expect.poll(() => savedId(page, `${CHATTY}/plan-b/0`), { timeout: 30_000 }).toBeTruthy()
  const renamedDeps = await page.evaluate(name => (window._item(name, true) as any)?.dependencies ?? null, `${CHATTY}/plan-b/0`)
  expect(renamedDeps.slice(-3), 'the chain through the renamed node').toEqual([await idOf(`${CHATTY}/0`), await idOf(`${CHATTY}/0/0`), await idOf(`${CHATTY}/plan-b`)])
  // owner's word of 2026-12-17: a child made under a named plain item is a standalone vault chat;
  // excluded items (#_autodep carrier, #vault/...) keep a plain child with caret after the space
  const PLAIN = '#e2e_plain'
  await page.evaluate(text => void window._create(text), `${PLAIN}\nnot a todo, not a chat`)
  await expect.poll(() => savedId(page, PLAIN), { timeout: 30_000 }).toBeTruthy()
  const plainChild = await createChild(PLAIN)
  const PLAIN_CHILD = `${PLAIN}/0 #_chat/vault #_autodep\n<<user>> `
  expect(plainChild, 'named plain item: standalone vault chat header, caret at end').toEqual({
    value: PLAIN_CHILD,
    start: PLAIN_CHILD.length,
    end: PLAIN_CHILD.length,
  })
  await page.keyboard.press('Escape')
  const EXCL_AD = '#e2e_excl_ad'
  await page.evaluate(text => void window._create(text), `${EXCL_AD} #_autodep\nautodep carrier`)
  await expect.poll(() => savedId(page, EXCL_AD), { timeout: 30_000 }).toBeTruthy()
  const exclAdChild = await createChild(EXCL_AD)
  const EXCL_AD_CHILD = `${EXCL_AD}/0 `
  expect(exclAdChild, 'autodep parent keeps plain child with caret after space').toEqual({
    value: EXCL_AD_CHILD,
    start: EXCL_AD_CHILD.length,
    end: EXCL_AD_CHILD.length,
  })
  await page.keyboard.press('Escape')
  const EXCL_VAULT = '#vault/e2e_excl'
  await page.evaluate(text => void window._create(text), `${EXCL_VAULT}\nunder vault`)
  await expect.poll(() => savedId(page, EXCL_VAULT), { timeout: 30_000 }).toBeTruthy()
  const exclVaultChild = await createChild(EXCL_VAULT)
  const EXCL_VAULT_CHILD = `${EXCL_VAULT}/0 `
  expect(exclVaultChild, '#vault/... parent keeps plain child with caret after space').toEqual({
    value: EXCL_VAULT_CHILD,
    start: EXCL_VAULT_CHILD.length,
    end: EXCL_VAULT_CHILD.length,
  })
  await page.keyboard.press('Escape')
  // an item BENEATH the task chat by label prefix alone (no tag, no user turn): the chat carries
  // #_autodep, so the app makes the chat its first dependency (a descendant adopts its parent)
  // and it is a chat item by the dependency rule; its child continues it with no hidden tag
  // (the real dependency behavior the hook reads)
  const UNDER = `${CHATTY}/0/plain`
  await page.evaluate(text => void window._create(text), `${UNDER}\nnotes under the chat`)
  await expect.poll(() => savedId(page, UNDER), { timeout: 30_000 }).toBeTruthy()
  const underDeps = await page.evaluate(name => (window._item(name, true) as any)?.dependencies ?? null, UNDER)
  expect(underDeps, 'the descendant depends on the chat').toContain(await idOf(`${CHATTY}/0`))
  const underChild = await createChild(UNDER)
  const UNDER_CHILD = `${UNDER}/0\n<<user>> `
  expect(underChild, 'a chat by dependency: continued').toEqual({ value: UNDER_CHILD, start: UNDER_CHILD.length, end: UNDER_CHILD.length })
  await page.keyboard.press('Escape')
  // a chat made BEFORE the tag (no #_autodep): its child needs the explicit parent tag
  const LEGACY = '#e2e_legacy'
  await page.evaluate(text => void window._create(text), `${LEGACY}\n#todo an older todo`)
  await expect.poll(() => savedId(page, LEGACY), { timeout: 30_000 }).toBeTruthy()
  await page.evaluate(text => void window._create(text), `${LEGACY}/0 #_chat/vault\n<<user>> made before the tag`)
  await expect.poll(() => savedId(page, `${LEGACY}/0`), { timeout: 30_000 }).toBeTruthy()
  const legacyChild = await createChild(`${LEGACY}/0`)
  const LEGACY_CHILD = `${LEGACY}/0/0 #_${LEGACY.slice(1)}/0\n<<user>> `
  expect(legacyChild, 'no autodep ancestor: the parent named').toEqual({ value: LEGACY_CHILD, start: LEGACY_CHILD.length, end: LEGACY_CHILD.length })
  await page.keyboard.press('Escape')
  // a first vault chat that the owner also tags as a todo (2026-12-07: "shift+enter is behaving differently
  // on `105` because it is also a todo item"): directly under #chat/vault with no other chat parent, a
  // line-start turn, no hidden tag to another todo/done item, an unambiguous route, and no other retained
  // task binding, its child continues it with the turn alone
  const BOTH = '#chat/vault/7'
  await page.evaluate(text => void window._create(text), `${BOTH} #_agent/vault\n<<user>> #todo keep this chat in the list`)
  await expect.poll(() => savedId(page, BOTH), { timeout: 30_000 }).toBeTruthy()
  const bothChild = await createChild(BOTH)
  const BOTH_CHILD = `${BOTH}/0\n<<user>> `
  expect(bothChild, 'a chat that is also a todo: continued').toEqual({ value: BOTH_CHILD, start: BOTH_CHILD.length, end: BOTH_CHILD.length })
  await page.keyboard.press('Escape')
  // a filed todo without a turn under an untagged vault chat adopts the chat by autodep, yet stays a task chat
  const PLAIN_CHAT = '#chat/vault/8'
  const ERRAND = `${PLAIN_CHAT}/errand`
  await page.evaluate(text => void window._create(text), `${PLAIN_CHAT} #_agent/vault\n<<user>> plain chat`)
  await expect.poll(() => savedId(page, PLAIN_CHAT), { timeout: 30_000 }).toBeTruthy()
  await page.evaluate(text => void window._create(text), `${ERRAND}\n#todo book the room`)
  await expect.poll(() => savedId(page, ERRAND), { timeout: 30_000 }).toBeTruthy()
  const errandDeps = await page.evaluate(name => (window._item(name, true) as any)?.dependencies ?? null, ERRAND)
  expect(errandDeps, 'the filed todo adopts the chat by autodep').toContain(await idOf(PLAIN_CHAT))
  const errandChild = await createChild(ERRAND)
  const ERRAND_CHILD = `${ERRAND}/0 #_chat/vault #_autodep\n<<user>> `
  expect(errandChild, 'a filed todo without a turn under a chat: a task chat').toEqual({
    value: ERRAND_CHILD,
    start: ERRAND_CHILD.length,
    end: ERRAND_CHILD.length,
  })
  await page.keyboard.press('Escape')
  // a todo that mentions a chat by a visible tag: visible tags make no dependency, so its dependencies
  // hold no chat (empty here because #agent/vault is not installed; with stock agent items, only the
  // agent chain)
  const MADE = '#e2e_made'
  await page.evaluate(text => void window._create(text), `${MADE} #todo made from a chat ${BOTH}\n#_agent/vault`)
  await expect.poll(() => savedId(page, MADE), { timeout: 30_000 }).toBeTruthy()
  const madeDeps = await page.evaluate(name => (window._item(name, true) as any)?.dependencies ?? null, MADE)
  expect(madeDeps, 'a visible chat mention produces no dependency').toEqual([])
  const madeChild = await createChild(MADE)
  const MADE_CHILD = `${MADE}/0 #_chat/vault #_autodep\n<<user>> `
  expect(madeChild, 'a todo that mentions a chat: a task chat, as before').toEqual({ value: MADE_CHILD, start: MADE_CHILD.length, end: MADE_CHILD.length })
  await page.keyboard.press('Escape')
  // an UNNAMED todo, which its row selects by id as in (k) (the owner, 2026-11-16: a chat under such a
  // todo): the create key first asks for the todo's name, the next free `<n>` offered (index.svelte,
  // onEditorDone; the dialog's own rows are in editor2.spec.ts); accepted, the label stands before the
  // #todo tag, as the owner writes it by hand, and the child is the task chat a named todo gets from the hook
  await userSet(page, 'id:' + twinId, { scroll: true })
  await page.waitForTimeout(500)
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
  await page.keyboard.press('Shift+Enter')
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve))) // an answer by that key would have landed (the Modal answers from a timer)
  await expect(page.locator('#modal-input')).toHaveValue('0', { timeout: 10_000 })
  await expect(page.locator('#modal-input')).toBeFocused()
  await page.keyboard.press('Enter')
  const THREAD = '#0/0 #_chat/vault #_autodep\n<<user>> '
  await expect.poll(editorState, { timeout: 10_000 }).toEqual({ value: THREAD, start: THREAD.length, end: THREAD.length })
  expect(await read(page, '#0')).toBe('#0 #todo twin one')
  await page.keyboard.press('Escape')
  // with text selected on the page, the quote is seeded only into the open editor draft after the
  // hook's turn marker (caret collapsed after it): the first acknowledged document holds the turn
  // marker alone, and after saving the stored turn holds the marker, quote and typed text
  await userSet(page, CHATTY, { scroll: true })
  await expect.poll(() => page.evaluate(n => !!window._item(n, true)?.elem?.querySelector('.content'), CHATTY), { timeout: 15_000 }).toBe(true)
  // the selection and the key in ONE turn of the page (the key dispatched where a real press with no focus
  // arrives, on the body): the list is rebuilt once more some tens of ms after the box's change, and a real
  // press, 3 to 35 ms after the selection, once came after that rebuild and found the selection gone with its
  // text node (a full gate of 2026-11-24: the chat opened without the quote)
  const selectedForChat = await asUser(
    page,
    n => {
      const root = window._item(n, true)!.elem!
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const val = walker.currentNode.nodeValue ?? ''
        const at = val.indexOf('chat about me')
        if (at < 0) continue
        ;(document.activeElement as HTMLElement | null)?.blur()
        window.getSelection()!.setBaseAndExtent(walker.currentNode, at, walker.currentNode, at + 'chat about me'.length)
        const selected = [window.getSelection()!.type, window.getSelection()!.isCollapsed, window.getSelection()!.toString()]
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
        return selected
      }
      return null
    },
    CHATTY,
  )
  expect(selectedForChat, 'premise: todo text was selected when Shift+Enter created the task chat').toEqual(['Range', false, 'chat about me'])
  const QUOTED_CHAT_SCAFFOLD = `${CHATTY}/1 #_chat/vault #_autodep\n<<user>> `
  const QUOTED_CHAT = `${QUOTED_CHAT_SCAFFOLD}"chat about me" `
  await expect.poll(editorState, { timeout: 10_000 }).toEqual({ value: QUOTED_CHAT, start: QUOTED_CHAT.length, end: QUOTED_CHAT.length })
  let chatSavedId = ''
  await expect
    .poll(
      async () => {
        const st = await page.evaluate(label => {
          const it = (window.__items as any[]).find(i => i.labelText == label)
          return it ? { savedId: (it.savedId ?? '') as string, saving: !!it.saving, editing: !!it.editing } : null
        }, `${CHATTY}/1`)
        if (st?.savedId && !st.saving) chatSavedId = st.savedId
        return !!st?.savedId && !st.saving && st.editing
      },
      { message: 'chat child initial create write acknowledged while editor is open', timeout: 30_000 }
    )
    .toBe(true)
  expect(await serverText(chatSavedId), 'first acknowledged document holds the turn marker scaffold alone').toBe(QUOTED_CHAT_SCAFFOLD)
  await page.keyboard.type('?')
  expect((await editorState())!.value, 'typing follows the quote after the hook text').toBe(QUOTED_CHAT + '?')
  await page.keyboard.press('Shift+Enter')
  await expect.poll(editorState, { timeout: 10_000 }).toBeNull()
  await expect.poll(() => serverText(chatSavedId), { timeout: 30_000 }).toBe(QUOTED_CHAT + '?')
  await expect
    .poll(() => page.evaluate(label => !(window.__items as any[]).find(i => i.labelText == label)?.saving, `${CHATTY}/1`), { timeout: 30_000 })
    .toBe(true)

  // CHAT CHILDREN (vault design mind_chat_children): under the INSTALLED chat template a chat's
  // reply tags its children with `#/name` and the children bind to the chat by autodep; the
  // stub #chat root above is replaced by the real template first (one #chat label)
  await firestore().collection('items').doc((await savedId(page, '#chat'))!).delete()
  await expect.poll(() => savedId(page, '#chat'), { timeout: 30_000 }).toBeNull()
  expect(await install(page, 'chat'), '/_install chat').toBeNull()
  await expect.poll(() => savedId(page, '#chat'), { timeout: 60_000 }).toBeTruthy()
  const CC = '#e2e_cc'
  const inert = (body: string) => `<!--inert-->\n${body}\n<!--/inert-->`
  await page.evaluate(text => void window._create(text), `${CC}\n#todo structure me`)
  // the chat depends on the template root directly (#_chat): the lane's #chat/vault stub carries
  // #_agent/vault, which the lane has not, and a macro-evaluating read refuses an item with a
  // missing dependency, transitive ones included
  await page.evaluate(text => void window._create(text), `${CC}/0 #_chat #_autodep\n<<user>> what now?\n<<agent('vault/default · run ab12cd34 · 1s')>>\n${inert('Two parts: #/alpha and #/beta.')}`)
  await page.evaluate(text => void window._create(text), `${CC}/0/alpha\n<<agent('vault/default · created in run ab12cd34')>>\n${inert('Alpha body')}`)
  for (const name of [CC, `${CC}/0`, `${CC}/0/alpha`]) await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
  // an item is shown before its element is read: after a _create the page holds only the item
  // created last, so another item's element is absent until a re-render happens to include it,
  // which the reads below raced (issues/The Delegation Row Reads A Null Elem.md)
  const shown = async (name: string) => {
    await userSet(page, name, { scroll: true })
    await expect.poll(() => page.evaluate(n => !!window._item(n, true)?.elem, name), { timeout: 30_000 }).toBe(true)
  }
  await shown(`${CC}/0`)
  const ccMarks = () =>
    page.evaluate(
      // the element can be absent at a tick right after the creations (issues/The Delegation Row Reads A Null Elem.md, 2026-10-05): the poll waits for it instead of failing on the throw
      n => [...(window._item(n, true)?.elem?.querySelectorAll('.vault-result mark[data-tag]') ?? [])].map(m => ({ tag: m.getAttribute('data-tag'), missing: m.classList.contains('missing'), dangling: m.classList.contains('dangling') })),
      `${CC}/0`
    )
  await expect.poll(ccMarks, { timeout: 15_000 }).toEqual([
    { tag: '#e2e_cc/0/alpha', missing: false, dangling: false },
    { tag: '#e2e_cc/0/beta', missing: false, dangling: true }, // a child not yet created: dangling, not missing (2026-10-03)
  ])
  // the delimiters expanded under the template (the message headers, not error spans), with the
  // boundary reset before the reply's header leaving no text behind
  const headers = await page.evaluate(n => {
    const e = window._item(n, true)!.elem!
    return { user: !!e.querySelector('.message.user'), agent: !!e.querySelector('.message.agent'), errors: e.querySelectorAll('.macro-error').length, text: (e.querySelector('.content') as HTMLElement | null)?.innerText ?? '' }
  }, `${CC}/0`)
  expect(headers).toMatchObject({ user: true, agent: true, errors: 0 })
  expect(headers.text).not.toMatch(/\?> \]\]>|<\/noscript>/)
  // the EXPANDED state carries the child tags (review 2): the chat's delimiters evaluate under the
  // installed template, a macro-evaluating read builds `item.expanded` from the expanded text (the
  // raw bodies and boundaries travel into that pass: item.inertBodies, item.childTagMarkers), and
  // its visible tags, the ones search prefers, hold them; the state lives on the app's own item
  // record (window.__items), not the handle
  const expanded = await page.evaluate(n => {
    const item = window._item(n, true) as any
    const record = () => (window as any).__items.find((i: any) => i.label == n)
    return Promise.resolve(item.read('', { eval_macros: true })).then(() => [...(record()?.expanded?.item?.tagsVisible ?? [])].sort())
  }, `${CC}/0`)
  expect(expanded, 'the expanded pass indexed the child tags').toEqual(['#e2e_cc/0', '#e2e_cc/0/alpha', '#e2e_cc/0/beta'])
  // the child depends on the chat (adopted through the chat's #_autodep), the chat not on the child
  const depsOf = (name: string) => page.evaluate(n => (window._item(n, true) as any)?.dependencies ?? null, name)
  expect(await depsOf(`${CC}/0/alpha`), 'the child adopts the chat').toContain(await idOf(`${CC}/0`))
  expect(await depsOf(`${CC}/0`), 'the chat gains no edge from its reply').not.toContain(await idOf(`${CC}/0/alpha`))
  // the child renders its agent message under the template: the body in its frame, the
  // attribution shown (no publisher footer: a run id and duration it does not have)
  await shown(`${CC}/0/alpha`)
  const alphaShape = await page.evaluate(n => {
    const e = window._item(n, true)!.elem!
    return { body: e.querySelector('.vault-result')?.textContent ?? '', attribution: e.textContent?.includes('created in run ab12cd34') ?? false }
  }, `${CC}/0/alpha`)
  expect(alphaShape.body).toContain('Alpha body')
  expect(alphaShape.attribution, 'the attribution is displayed').toBe(true)
  // a mark click in the chat navigates to the child
  await shown(`${CC}/0`)
  const ccElem = await page.evaluate(n => window._item(n, true)!.elem!.id, `${CC}/0`)
  await page.locator(`[id="${ccElem}"] .vault-result mark[data-tag="#e2e_cc/0/alpha"]`).click()
  await expect.poll(box).toBe(`${CC}/0/alpha `)

  // DESKTOP NOTIFICATIONS (vault design mind_task_agents 2.7, 2026-10-03): a projection change
  // into a state waiting on the owner, in the main list, shows one notification from the device's
  // elected window (this one: the election claimed in localStorage); its click targets the item as
  // the row's click does. The browser's Notification is replaced by a recorder (headless Chromium
  // shows nothing; the permission and the ask are the recorder's), installed before /notify on
  const NOTIFY = '#e2e_notify'
  await page.evaluate(text => void window._create(text), `${NOTIFY}\n#todo answer the agent\nsome context`)
  await expect.poll(() => savedId(page, NOTIFY), { timeout: 30_000 }).toBeTruthy()
  const notifyId = (await savedId(page, NOTIFY))!
  await page.evaluate(() => {
    const shown: any[] = ((window as any).__notified = [])
    class Recorder {
      static permission = 'default'
      static async requestPermission() {
        Recorder.permission = 'granted'
        return 'granted'
      }
      closed = false
      onclick: (() => void) | null = null
      constructor(public title: string, public options: any) {
        shown.push(this)
      }
      close() {
        this.closed = true
      }
    }
    ;(window as any).Notification = Recorder
  })
  expect(await command(page, '/notify on')).toBeNull()
  await expect.poll(() => dialogs[dialogs.length - 1], { timeout: 10_000 }).toBe('notifications: on for question, blocked, proposal, budget, done, reply, item; this device: granted')
  const NOTIFY_STORE = 'e2e-notify-store'
  const notifyState = (reason: string, epoch: number, rev: number, more: Record<string, unknown> = {}) => ({ _agent: { state: { held: 'owner', reason, epoch, rev, updated: Date.now(), worktree: null, phase: 'idle', acked: {}, ...more } } })
  const notified = () => page.evaluate(() => ((window as any).__notified as any[]).map(n => ({ title: n.title, tag: n.options.tag, body: n.options.body, requireInteraction: n.options.requireInteraction, closed: n.closed })))
  // the hand-back of a question (the bridge's projection write behind the app)
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('question', 1, 1))
  await expect.poll(notified, { timeout: 30_000 }).toEqual([{ title: '[question] answer the agent some context', tag: `todoer:${notifyId}`, body: NOTIFY, requireInteraction: true, closed: false }])
  expect(await page.evaluate(() => [JSON.parse(localStorage.getItem('mindpage_todoer_notifier')!).id, (window._item('#todoer') as any).store.notifier_id]), 'this window holds the election').toEqual([await page.evaluate(() => (window._item('#todoer') as any).store.notifier_id), expect.any(String)])
  // a stats refresh of the same state and a reason not enabled (`taken`, the owner's own take-back)
  // notify nothing; a blocked hand-back under a new epoch does: each write awaited on the item's
  // store before the next
  const applied = (rev: number) => expect.poll(() => page.evaluate(id => (window._item('id:' + id, true) as any)?._global_store?._agent?.state?.rev, notifyId), { timeout: 30_000 }).toBe(rev)
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('question', 1, 2, { stats: { workers: 1, cost: 0.5 } }))
  await applied(2)
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('taken', 2, 3))
  await applied(3)
  expect((await notified()).map(n => n.title), 'a stats refresh and a taken hand-back notify nothing').toEqual(['[question] answer the agent some context'])
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('blocked', 3, 4))
  await expect.poll(async () => (await notified()).map(n => n.title), { timeout: 30_000 }).toEqual(['[question] answer the agent some context', '[blocked] answer the agent some context'])
  // the minute scan (review 0, B1): a delivery the app announces to no hook (this tab owed a save
  // for that store) leaves the record the tab last saw behind the applied state; the scan,
  // run here directly (the task's minute is not waited for), notices it over the real items
  await page.evaluate(id => void ((window._item('#todoer') as any).store.notify_seen[window._item('id:' + id, true)!.id] = 'owner:taken:2:|main'), notifyId)
  expect(await page.evaluate(() => (window._item('#todoer') as any).eval('_scan_notify()'))).toBeGreaterThanOrEqual(1)
  await expect.poll(async () => (await notified()).map(n => n.title), { timeout: 10_000 }).toEqual(['[question] answer the agent some context', '[blocked] answer the agent some context', '[blocked] answer the agent some context'])
  // the click: the notification closed, the item targeted by its name (its todo line selected)
  await userSet(page, '')
  await page.evaluate(() => void (window as any).__notified.at(-1).onclick())
  await expect.poll(box, { timeout: 10_000 }).toMatch(new RegExp(`^${NOTIFY} ?$`))
  expect((await notified()).at(-1)!.closed, 'the clicked notification is closed').toBe(true)
  // off: a hand-back notifies nothing; on again: the next one does (the one skipped stays skipped)
  expect(await command(page, '/notify off')).toBeNull()
  await expect.poll(() => dialogs[dialogs.length - 1], { timeout: 10_000 }).toBe('notifications: off')
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('question', 4, 5))
  await applied(5)
  expect(await command(page, '/notify on')).toBeNull()
  await expect.poll(() => dialogs[dialogs.length - 1], { timeout: 10_000 }).toBe('notifications: on for question, blocked, proposal, budget, done, reply, item; this device: granted')
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('proposal', 5, 6))
  await expect.poll(async () => (await notified()).map(n => n.title), { timeout: 30_000 }).toEqual(['[question] answer the agent some context', '[blocked] answer the agent some context', '[blocked] answer the agent some context', '[proposal] answer the agent some context'])
  // a project's repeated check-in (2026-10-03, round 3): the bridge counts the resurfacings it
  // publishes (`surfaced`), so a second question under the same epoch and reason notifies again
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('question', 5, 7, { held: 'agent', project: true, surfaced: 1 }))
  await expect.poll(async () => (await notified()).length, { timeout: 30_000 }).toBe(5)
  await writeStore(NOTIFY_STORE, `global_store_${notifyId}`, notifyState('question', 5, 8, { held: 'agent', project: true, surfaced: 2 }))
  await expect.poll(async () => (await notified()).map(n => n.title).slice(-2), { timeout: 30_000 }).toEqual(['[question] answer the agent some context', '[question] answer the agent some context'])
  // A BRIDGE REPLY on a task chat (the owner's ask of 2026-10-04): the chat of phase (l) gains a
  // reply through the bridge's text write (the publisher footer and the inert body); the
  // notification carries the chat's label and the reply's first line, its click targets the chat
  const chatId = (await savedId(page, `${CHATTY}/0`))!
  const repliesBefore = (await notified()).length
  await rewriteText(chatId, text => `${text.replace(/\s*$/, '')}\n<<agent('vault/default · run ab12cd34 · 2s')>>\n<!--inert-->\nHere is the answer you asked for.\nmore below\n<!--/inert-->`)
  await expect.poll(async () => (await notified()).length, { timeout: 30_000 }).toBe(repliesBefore + 1)
  expect((await notified()).at(-1)).toMatchObject({ title: `[reply] ${CHATTY}/0`, body: 'Here is the answer you asked for.', tag: `todoer:${chatId}`, requireInteraction: true, closed: false })
  await userSet(page, '')
  await page.evaluate(() => void (window as any).__notified.at(-1).onclick())
  await expect.poll(box, { timeout: 10_000 }).toMatch(new RegExp(`^${CHATTY}/0 ?$`))
  // AN AGENT ITEM WRITE STAMP (vault design mind_item_edit section 9): an entry in `#todoer`'s
  // own store matching a non-todo item's hash gives one alert with its title and visible body
  // (HTML comment skipped); delivering the same entry again gives none
  const STAMPED = '#e2e_stamped'
  await page.evaluate(text => void window._create(text), `${STAMPED}\n<!-- internal -->\nUpdated by the watcher.\nMore.`)
  await expect.poll(() => savedId(page, STAMPED), { timeout: 30_000 }).toBeTruthy()
  const stampedId = (await savedId(page, STAMPED))!
  const stampedHash = await page.evaluate(name => String((window._item(name, true) as any).hash), STAMPED)
  const todoerId = (await savedId(page, '#todoer'))!
  const todoerStoreName = `global_store_${todoerId}`
  await expect
    .poll(async () => !!(await serverStore(todoerStoreName))?.notify?.reasons?.includes('item'), { timeout: 30_000 })
    .toBe(true)
  await expect
    .poll(() => page.evaluate(() => !(window._item('#todoer', true) as any)?.saving_global_store), { timeout: 30_000 })
    .toBe(true)
  const todoerDoc = (await storeDocId(todoerStoreName))!
  const todoerStore = await serverStore(todoerStoreName)
  const stampAt = Date.now()
  const stampsBefore = (await notified()).length
  await writeStore(todoerDoc, todoerStoreName, {
    ...todoerStore,
    _agent: { ...todoerStore?._agent, wrote: { [stampedId]: { by: 'watcher', at: stampAt, hash: stampedHash } } },
  })
  await expect.poll(async () => (await notified()).length, { timeout: 30_000 }).toBe(stampsBefore + 1)
  expect((await notified()).at(-1)).toMatchObject({
    title: `[item] ${STAMPED}`,
    body: 'Updated by the watcher.',
    tag: `todoer:${stampedId}`,
    requireInteraction: true,
    closed: false,
  })
  await writeStore(todoerDoc, todoerStoreName, {
    ...todoerStore,
    _agent: { ...todoerStore?._agent, wrote: { [stampedId]: { by: 'watcher', at: stampAt, hash: stampedHash } } },
    _e2e_touch: 1,
  })
  await expect
    .poll(() => page.evaluate(() => (window._item('#todoer', true) as any)?._global_store?._e2e_touch), { timeout: 30_000 })
    .toBe(1)
  expect((await notified()).length, 'the same entry delivered again notifies nothing').toBe(stampsBefore + 1)
  // THE SNOOZE DIALOG'S BOX (2026-10-21): the drop on the snooze bin opens the dialog with its
  // "notify on unsnooze" box unchecked (no hint: this device's permission is granted); checked,
  // a duration's click writes the flag beside the snooze time on the todo's own store; the time
  // moved into the past, the todoer's own sweep (its welcome task run again, the notifier's
  // baseline taken first) unsnoozes it and the notifier shows `[unsnoozed]` with the row's text,
  // kept on screen, its click targeting the todo
  await page.evaluate(() => {
    ;(window as any).MindBox.set('')
    document.body.scrollTop = 0
  })
  await mainList.locator('> .list-item-container', { hasText: 'answer the agent' }).scrollIntoViewIfNeeded() // the widget sits below the fold by now
  await grab('answer the agent')
  // a render landing on the chosen row before the drag's first move is deferred like one during
  // the drag (2026-10-28): the pinned item's re-render after the query change above destroyed the
  // list's Sortable about 160 ms after the grab, which released the press without events, and the
  // drag then found nothing (the lane's failure in most full gates since 2026-10-23); the row stays
  // chosen on its list, both widgets' renders pending, run at the release
  await page.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
  const pressFacts = () =>
    page.evaluate(() => ({
      chosen: document.querySelectorAll('.todoer-widget .list .sortable-chosen').length,
      dragging: document.querySelectorAll('.todoer-widget.dragging').length,
      pending: [...document.querySelectorAll('.todoer-widget')].filter(w => (w as any)._renderPendingDragging).length,
    }))
  expect(await pressFacts(), 'the render injected on the chosen row found the press and deferred both widgets').toEqual({ chosen: 1, dragging: 0, pending: 2 })
  {
    const row = await rowBox('answer the agent')
    await dragTo(
      { x: row.x + 52, y: row.y + row.height / 2 },
      async () => {
        const bin = (await page.locator('.todoer-widget').first().locator('.snooze.bin').boundingBox())!
        return { x: bin.x + bin.width / 2, y: bin.y + bin.height / 2 }
      },
      { inject: false }
    )
  }
  const snoozeDialog = page.locator('.snooze-modal')
  await expect(snoozeDialog).toBeVisible({ timeout: 10_000 })
  // the deferred renders' marks cleared at the release; that the renders RAN is the todoer node table's
  // row (tests/todoer_test.js: _run_deferred_renders schedules each), since here another render rebuilds
  // both widgets' lists before the dialog's answer anyway (a list-identity witness passed with the
  // scheduled render removed, lane_races round 2)
  await expect.poll(pressFacts, { timeout: 10_000 }).toEqual({ chosen: 0, dragging: 0, pending: 0 })
  const notifyBox = snoozeDialog.locator('.notify input[type=checkbox]')
  await expect(notifyBox).toBeVisible()
  await expect(notifyBox).not.toBeChecked()
  await expect(snoozeDialog.locator('.notify label')).toHaveText('notify on unsnooze')
  await expect(snoozeDialog.locator('.notify .hint')).toBeHidden()
  await notifyBox.check()
  await snoozeDialog.locator('.button', { hasText: /^3h$/ }).click()
  await expect(snoozeDialog).toBeHidden({ timeout: 10_000 })
  const snoozeStore = async () => (await serverStore(`global_store_${notifyId}`))?._todoer ?? null
  await expect.poll(async () => { const t = await snoozeStore(); return t && { later: t.snoozed > Date.now() + 2 * 3_600_000, notify: t.notify ?? null } }, { timeout: 30_000 }).toEqual({ later: true, notify: true })
  await expect.poll(async () => (await lists(page)).main.some(r => r[0].includes('answer the agent')), { timeout: 30_000 }).toBe(false)
  const beforeSweep = (await notified()).length // counted first: the page's own minute sweep may unsnooze it before ours (either notifies once)
  // the snooze's time moved into the past (this tab's write: its hook records the new time)
  await page.evaluate(id => void ((window._item('id:' + id, true) as any).global_store._todoer.snoozed = Date.now() - 1000), notifyId)
  await expect.poll(async () => ((await snoozeStore())?.snoozed ?? 0) < Date.now(), { timeout: 30_000 }).toBe(true)
  expect(await page.evaluate(() => (window as any)._primary), 'this tab is the primary instance (the only one that sweeps)').toBe(true)
  await page.evaluate(() => (window._item('#todoer') as any).eval('_on_welcome()'))
  await expect.poll(async () => (await notified()).length, { timeout: 30_000 }).toBe(beforeSweep + 1)
  expect((await notified()).at(-1)).toEqual({ title: '[unsnoozed] answer the agent some context', tag: `todoer:${notifyId}`, body: NOTIFY, requireInteraction: true, closed: false })
  await expect.poll(async () => { const t = await snoozeStore(); return t && { snoozed: t.snoozed, notify: t.notify ?? null } }, { timeout: 30_000 }).toEqual({ snoozed: 0, notify: true })
  await expect.poll(async () => (await lists(page)).main.some(r => r[0].includes('answer the agent')), { timeout: 30_000 }).toBe(true)
  await page.waitForTimeout(1500) // a later observation (a render, the hook of the list's save) adds nothing
  expect((await notified()).length, 'one notification for the unsnooze').toBe(beforeSweep + 1)
  await userSet(page, '')
  await page.evaluate(() => void (window as any).__notified.at(-1).onclick())
  await expect.poll(box, { timeout: 10_000 }).toMatch(new RegExp(`^${NOTIFY} ?$`))
  // the box starts unchecked at EVERY opening (review B1): the app's modal keeps an unchanged
  // {@html} content's DOM across openings, so the box checked above would show checked again
  // unless the todoer resets it; the dialog cancelled by a background click puts the row back
  await page.evaluate(() => {
    ;(window as any).MindBox.set('')
    document.body.scrollTop = 0
  })
  await mainList.locator('> .list-item-container', { hasText: 'answer the agent' }).scrollIntoViewIfNeeded()
  await grab('answer the agent')
  {
    const row = await rowBox('answer the agent')
    await dragTo(
      { x: row.x + 52, y: row.y + row.height / 2 },
      async () => {
        const bin = (await page.locator('.todoer-widget').first().locator('.snooze.bin').boundingBox())!
        return { x: bin.x + bin.width / 2, y: bin.y + bin.height / 2 }
      },
      { inject: false }
    )
  }
  await expect(snoozeDialog).toBeVisible({ timeout: 10_000 })
  await expect(notifyBox).not.toBeChecked()
  await page.locator('.background.visible').click({ position: { x: 4, y: 4 } }) // no buttons: the background cancels the dialog
  await expect(snoozeDialog).toBeHidden({ timeout: 10_000 })
  await expect.poll(async () => (await lists(page)).main.some(r => r[0].includes('answer the agent')), { timeout: 30_000 }).toBe(true)

  // THE DONE BIN (the owner, 2026-11-17: "done" never deletes, it always converts the todo to
  // #done, named or not, small or large): a NAMED todo that fits its row (the agent's answer is
  // a token in the snippet), dropped on the done bin by a real drag, keeps its item: the todo
  // tag and nothing else is rewritten, through the app's own tag replacer over its grammar view
  // (the label, a longer tag, as written, so the item keeps its name; a second tag in another
  // case converted too; the answer's bytes as written, its own #todo too), the row leaves the
  // list, and no dialog comes on the way. Until then the todoer deleted such a todo, after the
  // app's "Delete ...?" for a named item (dismissed here, so the todo would have stayed as it
  // was, with the todoer's "could not complete" alert)
  const DONE = '#todo-e2e'
  const DONE_ANSWER = '<!--inert-->\nagent: closed; the #todo list is one shorter\n<!--/inert-->'
  await page.evaluate(text => void window._create(text), `${DONE} #todo close me (#ToDo)\n${DONE_ANSWER}`)
  await expect.poll(() => savedId(page, DONE), { timeout: 30_000 }).toBeTruthy()
  const doneId = (await savedId(page, DONE))!
  await expect.poll(() => serverText(doneId), { timeout: 30_000 }).toBe(`${DONE} #todo close me (#ToDo)\n${DONE_ANSWER}`)
  await page.evaluate(() => {
    ;(window as any).MindBox.set('')
    document.body.scrollTop = 0
  })
  await mainList.locator('> .list-item-container', { hasText: 'close me' }).scrollIntoViewIfNeeded()
  expect((await lists(page)).main.map(r => r[0]), 'the row: the label, then the snippet without the answer').toContain(`${DONE} #todo close me (#ToDo)`)
  const asked = dialogs.length
  await grab('close me')
  {
    const row = await rowBox('close me')
    await dragTo(
      { x: row.x + 52, y: row.y + row.height / 2 },
      async () => {
        const bin = (await page.locator('.todoer-widget').first().locator('.done.bin').boundingBox())!
        return { x: bin.x + bin.width / 2, y: bin.y + bin.height / 2 }
      },
      { inject: false }
    )
  }
  await expect.poll(() => serverText(doneId), { message: 'the done bin: the todo tags alone rewritten over the grammar view, the item kept', timeout: 30_000 }).toBe(`${DONE} #done close me (#done)\n${DONE_ANSWER}`)
  await expect.poll(async () => (await lists(page)).main.some(r => r[0].includes('close me')), { timeout: 30_000 }).toBe(false)
  expect(await page.evaluate(name => (window._item(name, true) as any)?.tags ?? null, DONE), 'the item stays under its name, no longer a todo').toEqual(['#todo-e2e', '#done'])
  expect(dialogs.slice(asked), 'no question and no refusal on the way').toEqual([])
})

test('selected delegated todo shows status line right of time label, hides while editing, reserves untimed band, truncates at 375 px, and stays still on minute beat', async ({ page }) => {
  page.on('dialog', dialog => {
    void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
  })
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, META_SECRET)

  await signIn(page, META_USER)
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 60_000 }).toBe(true)
  await page.reload()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.column:not(.hidden) .todoer-widget').count(), { timeout: 30_000 }).toBe(2)

  // Create main item, parent context, mid-group delegated child, grandchild below it, and long-status delegated project
  const itemsToCreate = [
    '#meta_main\n#todo main list item for deselect check',
    '#meta_grp\nparent context item in same time group',
    '#meta_grp/mid\n#todo mid-group delegated task\n#_agent/vault',
    '#meta_grp/mid/child\nchild item directly below mid-group task',
    '#meta_long\n#todo long status line delegated project\n#_agent/vault',
  ]
  for (const txt of itemsToCreate) {
    await page.evaluate(t => void window._create(t), txt)
    await page.waitForTimeout(40)
  }
  for (const lbl of ['#meta_main', '#meta_grp', '#meta_grp/mid', '#meta_grp/mid/child', '#meta_long']) {
    await expect.poll(() => savedId(page, lbl), { timeout: 30_000 }).toBeTruthy()
  }
  const midSavedId = (await savedId(page, '#meta_grp/mid'))!
  const longSavedId = (await savedId(page, '#meta_long'))!

  const now = Date.now()
  const wakeThreeDays = now + 2 * 86_400_000 + 12 * 3_600_000
  await writeStore(
    'e2e-meta-mid-store',
    `global_store_${midSavedId}`,
    {
      _agent: {
        state: {
          held: 'agent',
          reason: 'delegated',
          epoch: 1,
          rev: 1,
          updated: now - (41 * 60 + 20) * 1000,
          stats: { workers: 1, cost: 10.79, sub: 10.79, since: now - 3 * 3_600_000 },
        },
      },
    },
    META_USER,
    META_SECRET,
  )
  await writeStore(
    'e2e-meta-long-store',
    `global_store_${longSavedId}`,
    {
      _agent: {
        state: {
          held: 'agent',
          reason: 'delegated',
          project: true,
          epoch: 2,
          rev: 1,
          updated: now - (4 * 86_400 + 3600) * 1000,
          wake: wakeThreeDays,
          stats: { children: 12, workers: 122, cost: 1614.7, sub: 1125, unknown: 1, since: now - 10 * 86_400_000 },
        },
      },
    },
    META_USER,
    META_SECRET,
  )

  const delWidget = page.locator('.column:not(.hidden) .todoer-widget').nth(1)
  const mainWidget = page.locator('.column:not(.hidden) .todoer-widget').nth(0)
  await expect(delWidget.locator('.list > .list-item-container')).toHaveCount(2, { timeout: 30_000 })
  await expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 30_000 }).toBe(true)

  // Reload on '/' so every item starts cleanly in view mode
  await page.evaluate(() => (window as any).MindBox.set(''))
  await page.goto('/')
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
  await expect(delWidget.locator('.list > .list-item-container')).toHaveCount(2, { timeout: 30_000 })

  const itemIdOf = (lbl: string) => page.evaluate(l => window._item(l, true)?.id ?? null, lbl)
  const longId = (await itemIdOf('#meta_long'))!
  const midId = (await itemIdOf('#meta_grp/mid'))!
  const grpId = (await itemIdOf('#meta_grp'))!
  const childId = (await itemIdOf('#meta_grp/mid/child'))!
  const expectedLongLine = '4d · 12c · 122w · $1614.70+? (sub $1125.00) · wake in 3d'
  const expectedMidLine = '41m · 1w · $10.79 (sub)'

  const clickRow = async (widget: ReturnType<Page['locator']>, id: string, expectedQuery: string) => {
    const row = widget.locator(`.list > .list-item-container[data-id="${id}"] > .list-item`)
    await row.scrollIntoViewIfNeeded()
    const box = (await row.boundingBox())!
    await page.mouse.click(box.x + Math.max(10, box.width - 18), box.y + box.height / 2)
    await expect.poll(() => page.evaluate(() => ((window as any).MindBox.get() as string).trim()), { timeout: 15_000 }).toBe(expectedQuery)
  }

  // 1) Selecting a delegated todo shows the status line right of the time label with exact text, its tint
  //    (this one waits on its clock: the snooze orange, as its row's age mark and drawn clock) and tooltip
  await clickRow(delWidget, longId, '#meta_long')
  const longMeta = page.locator(`#super-container-${longId} > .item-meta`)
  await expect(longMeta, 'selected delegated todo shows status line above item').toHaveText(expectedLongLine, { timeout: 15_000 })
  await expect(longMeta).toBeVisible()
  const headerCheck = await page.evaluate(id => {
    const sc = document.getElementById('super-container-' + id)!
    const time = sc.querySelector(':scope > .time') as HTMLElement | null
    const meta = sc.querySelector(':scope > .item-meta') as HTMLElement | null
    const cont = sc.querySelector(':scope > .container') as HTMLElement | null
    const rowAge = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] mark.age`) as HTMLElement | null
    if (!time || !meta || !cont || !rowAge) return null
    const tr = time.getBoundingClientRect()
    const mr = meta.getBoundingClientRect()
    const cr = cont.getBoundingClientRect()
    const ms = getComputedStyle(meta)
    const rs = getComputedStyle(rowAge)
    return {
      rightOfTime: mr.left > tr.right,
      sameRow: Math.abs(mr.top - tr.top) <= 1 && Math.abs(mr.height - tr.height) <= 1,
      flushRight: Math.abs(mr.right - cr.right) <= 1,
      color: ms.color,
      bg: ms.backgroundColor,
      tooltipMatchesMark: meta.getAttribute('title') === rowAge.getAttribute('title'),
      tooltipHasNextWake: (meta.getAttribute('title') ?? '').includes('\nnext wake '),
      rowMark: [rowAge.classList.contains('wake'), rs.color, rs.backgroundColor, getComputedStyle(rowAge.querySelector('.wake-left')!, '::before').backgroundColor, rowAge.querySelector('.wake-left')?.textContent ?? null],
    }
  }, longId)
  expect(headerCheck, 'status line stands right of time label on same row in the quiet orange of a todo that waits on its clock, as its row mark and clock, with matching tooltip').toEqual({
    rightOfTime: true,
    sameRow: true,
    flushRight: true,
    color: 'rgba(255, 170, 68, 0.6)',
    bg: 'rgba(0, 0, 0, 0)',
    tooltipMatchesMark: true,
    tooltipHasNextWake: true,
    rowMark: [true, 'rgb(255, 170, 68)', 'rgba(255, 170, 68, 0.15)', 'rgb(255, 170, 68)', ' 3d'],
  })
  // an agent at work on the todo (it runs: the sparkle lists it then) takes the blue back on the line and the
  // row at once, the clock staying; the orange returns when the run ends
  const tints = () =>
    page.evaluate(id => {
      const meta = document.querySelector(`#super-container-${id} > .item-meta`) as HTMLElement
      const rowAge = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] mark.age`) as HTMLElement
      const wl = rowAge.querySelector('.wake-left') as HTMLElement
      return [getComputedStyle(meta).color, getComputedStyle(rowAge).color, rowAge.classList.contains('wake'), parseFloat(getComputedStyle(wl, '::before').width) > 0, wl.textContent]
    }, longId)
  await page.evaluate(id => void ((window as any)._item(id).running = true), longId)
  await expect.poll(tints, { message: 'a running todo with an armed wake shows the blue on its line and its row, the clock kept and countdown hidden', timeout: 10_000 }).toEqual(['rgba(102, 170, 255, 0.6)', 'rgb(102, 170, 255)', true, true, ''])
  await page.evaluate(id => void ((window as any)._item(id).running = false), longId)
  await expect.poll(tints, { message: 'the orange and countdown return on both when the run ends', timeout: 10_000 }).toEqual(['rgba(255, 170, 68, 0.6)', 'rgb(255, 170, 68)', true, true, ' 3d'])

  // 2) Longest line at 375 px gives way with an ellipsis while time label stays whole
  await page.setViewportSize({ width: 375, height: 800 })
  try {
    await expect
      .poll(
        () =>
          page.evaluate(id => {
            const sc = document.getElementById('super-container-' + id)!
            const time = sc.querySelector(':scope > .time') as HTMLElement | null
            const meta = sc.querySelector(':scope > .item-meta') as HTMLElement | null
            const cont = sc.querySelector(':scope > .container') as HTMLElement | null
            if (!time || !meta || !cont) return null
            const tr = time.getBoundingClientRect()
            const mr = meta.getBoundingClientRect()
            const cr = cont.getBoundingClientRect()
            return {
              timeWhole: time.scrollWidth <= time.clientWidth + 1,
              metaEllipsis: getComputedStyle(meta).textOverflow === 'ellipsis' && meta.scrollWidth > meta.clientWidth,
              sameRow: Math.abs(mr.top - tr.top) <= 1,
              noOverlap: mr.left >= tr.right,
              insideContainer: mr.right <= cr.right + 1,
            }
          }, longId),
        { timeout: 10_000 },
      )
      .toEqual({ timeWhole: true, metaEllipsis: true, sameRow: true, noOverlap: true, insideContainer: true })
  } finally {
    await page.setViewportSize({ width: 1280, height: 800 })
  }

  // 3) Opening the editor hides the status line; closing brings it back
  await page.locator(`#super-container-${longId} > .container > .item`).click()
  await expect(page.locator(`#super-container-${longId}`)).toHaveClass(/editing/, { timeout: 10_000 })
  await expect(page.locator(`#super-container-${longId} .edit-menu`)).toBeVisible({ timeout: 5_000 })
  await expect(longMeta, 'status line is hidden while editing').toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.locator(`#super-container-${longId}`)).not.toHaveClass(/editing/, { timeout: 10_000 })
  await expect(longMeta, 'status line returns when editor closes').toHaveText(expectedLongLine, { timeout: 10_000 })

  // 4) Selecting a main-list todo, or nothing, removes the status line
  const mainId = (await itemIdOf('#meta_main'))!
  await clickRow(mainWidget, mainId, '#meta_main')
  await expect(page.locator('.item-meta'), 'selecting a main-list todo removes status line').toHaveCount(0, { timeout: 10_000 })
  await clickRow(delWidget, longId, '#meta_long')
  await expect(longMeta).toHaveText(expectedLongLine, { timeout: 10_000 })
  await page.evaluate(() => (window as any).MindBox.set(''))
  await expect(page.locator('.item-meta'), 'selecting nothing removes status line').toHaveCount(0, { timeout: 10_000 })

  // 5) Selected item with NO time label reserves its 24 px band; next item's top = this item's bottom + usual gap
  // First measure usual gap between consecutive untimed items (#meta_grp/mid -> #meta_grp/mid/child) with #meta_grp selected
  await page.evaluate(([mId, cId]) => (window as any).MindBox.set(`#meta_grp id:${mId} id:${cId}`), [midId, childId] as const)
  await expect(page.locator(`#super-container-${childId}`)).toBeVisible({ timeout: 15_000 })
  await expect(page.locator(`#super-container-${midId} > .time`)).toHaveCount(0)
  await expect(page.locator(`#super-container-${midId} > .item-meta`)).toHaveCount(0)
  const usualGap = await page.evaluate(([mId, cId]) => {
    const mc = document.querySelector(`#super-container-${mId} > .container`)!.getBoundingClientRect()
    const cc = document.querySelector(`#super-container-${cId} > .container`)!.getBoundingClientRect()
    return Math.round(cc.top - mc.bottom)
  }, [midId, childId] as const)

  // Now select #meta_grp/mid with its child shown directly below (same `now` group: layout gives #meta_grp/mid no timeString,
  // but carrying the upper-right label shows its formatted .time on the left of the reserved 24 px band without writing item.timeString)
  await page.evaluate(cId => (window as any).MindBox.set(`#meta_grp/mid id:${cId}`), childId)
  const midMeta = page.locator(`#super-container-${midId} > .item-meta`)
  await expect(midMeta, 'untimed selected delegated todo shows status line').toHaveText(expectedMidLine, { timeout: 15_000 })
  await expect(page.locator(`#super-container-${midId} > .time`), 'untimed delegated todo shows its time opposite its status line').toBeVisible()
  // without a clock the line and its row's age mark keep the blue
  expect(
    await page.evaluate(id => {
      const meta = document.querySelector(`#super-container-${id} > .item-meta`) as HTMLElement
      const rowAge = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] mark.age`) as HTMLElement
      const rs = getComputedStyle(rowAge)
      return [meta.classList.contains('wake'), getComputedStyle(meta).color, rowAge.classList.contains('wake'), rs.color, rs.backgroundColor]
    }, midId),
    'a delegated todo without a clock keeps the blue on its status line and its row mark',
  ).toEqual([false, 'rgba(102, 170, 255, 0.6)', false, 'rgb(102, 170, 255)', 'rgba(102, 170, 255, 0.15)'])
  await expect(page.locator(`#super-container-${childId}`)).toBeVisible({ timeout: 15_000 })
  const bandGeo = await page.evaluate(
    ([gId, mId, cId, gap]) => {
      const grpCont = document.querySelector(`#super-container-${gId} > .container`)!.getBoundingClientRect()
      const grpTimeText = document.querySelector(`#super-container-${gId} > .time`)?.textContent?.trim() ?? ''
      const midSc = document.getElementById('super-container-' + mId)!
      const midTimeEls = midSc.querySelectorAll(':scope > .time')
      const midTimeRect = (midTimeEls[0] as HTMLElement | undefined)?.getBoundingClientRect()
      const midMetaEl = midSc.querySelector(':scope > .item-meta') as HTMLElement
      const midMetaRect = midMetaEl.getBoundingClientRect()
      const midCont = midSc.querySelector(':scope > .container')!.getBoundingClientRect()
      const childCont = document.querySelector(`#super-container-${cId} > .container`)!.getBoundingClientRect()
      const midModel = (window as any).__items.find((it: any) => it.id === mId)
      const childModel = (window as any).__items.find((it: any) => it.id === cId)
      return {
        midTimeCount: midTimeEls.length,
        midTimeMatchesGroup: (midTimeEls[0]?.textContent?.trim() ?? '') === grpTimeText && grpTimeText.length > 0,
        midModelTimeString: midModel.timeString,
        sameRow: !!midTimeRect && Math.abs(midMetaRect.top - midTimeRect.top) <= 1 && Math.abs(midMetaRect.height - midTimeRect.height) <= 1,
        bandClearOfAbove: midMetaRect.top >= grpCont.bottom - 0.5 && midMetaRect.bottom <= midCont.top + 0.5,
        gapAboveIncludesBand: Math.abs(Math.round(midCont.top - grpCont.bottom) - (gap + 24)) <= 1,
        nextItemUsualGap: Math.abs(Math.round(childCont.top - midCont.bottom) - gap) <= 1,
        layoutMatchesBand: midModel.outerHeight === midModel.height + 8 + 24 && childModel.pos === midModel.pos + midModel.outerHeight,
      }
    },
    [grpId, midId, childId, usualGap] as const,
  )
  expect(bandGeo, 'untimed delegated item shows its time opposite its status line in the exact 24 px band without writing item.timeString').toEqual({
    midTimeCount: 1,
    midTimeMatchesGroup: true,
    midModelTimeString: '',
    sameRow: true,
    bandClearOfAbove: true,
    gapAboveIncludesBand: true,
    nextItemUsualGap: true,
    layoutMatchesBand: true,
  })

  // 6) Minute's beat changes the status line text without moving the item by even 1 px
  const topsBeforeBeat = await page.evaluate(([mId, cId]) => {
    const mc = document.querySelector(`#super-container-${mId} > .container`)!.getBoundingClientRect()
    const cc = document.querySelector(`#super-container-${cId} > .container`)!.getBoundingClientRect()
    return { midTop: mc.top, childTop: cc.top }
  }, [midId, childId] as const)
  await page.evaluate(() => {
    const realNow = Date.now
    Date.now = () => realNow() + 60_000
    try {
      ;(window._item('#todoer') as any).eval('_sync_item_meta()')
    } finally {
      Date.now = realNow
    }
  })
  await expect(midMeta, 'minute beat updates age text').toHaveText('42m · 1w · $10.79 (sub)', { timeout: 10_000 })
  const topsAfterBeat = await page.evaluate(([mId, cId]) => {
    const mc = document.querySelector(`#super-container-${mId} > .container`)!.getBoundingClientRect()
    const cc = document.querySelector(`#super-container-${cId} > .container`)!.getBoundingClientRect()
    return { midTop: mc.top, childTop: cc.top }
  }, [midId, childId] as const)
  expect(topsAfterBeat, 'minute beat text update moves nothing to the pixel').toEqual(topsBeforeBeat)

  // 7) Editing the untimed selected todo keeps its band and retains the same .time DOM node while the
  // status line hides; the edit menu stays clear of the item above
  const bodyOffset = (id: string) =>
    page.evaluate(i => {
      const sc = document.getElementById('super-container-' + i)!
      return sc.querySelector(':scope > .container')!.getBoundingClientRect().top - sc.getBoundingClientRect().top
    }, id)
  const offsetBeforeEdit = await bodyOffset(midId)
  await page.evaluate(id => {
    ;(document.querySelector(`#super-container-${id} > .time`) as any).__kept = 42
  }, midId)
  await page.locator(`#super-container-${midId} > .container > .item`).click()
  await expect(page.locator(`#super-container-${midId}`)).toHaveClass(/editing/, { timeout: 10_000 })
  await expect(page.locator(`#super-container-${midId} .edit-menu`)).toBeVisible({ timeout: 5_000 })
  const editGeo = await page.evaluate(
    ([gId, mId]) => {
      const sc = document.getElementById('super-container-' + mId)!
      const timeEl = sc.querySelector(':scope > .time') as any
      const menu = sc.querySelector('.edit-menu')!.getBoundingClientRect()
      const above = document.querySelector(`#super-container-${gId} > .container`)!.getBoundingClientRect()
      return {
        timeCount: sc.querySelectorAll(':scope > .time').length,
        sameTimeNode: timeEl?.__kept === 42,
        metaCount: sc.querySelectorAll(':scope > .item-meta').length,
        menuClearOfAbove: menu.top >= above.bottom - 0.5,
      }
    },
    [grpId, midId] as const,
  )
  expect(editGeo, 'editing an untimed selected todo: retains the .time node, hides the status line, and keeps the edit menu clear of the item above').toEqual({
    timeCount: 1,
    sameTimeNode: true,
    metaCount: 0,
    menuClearOfAbove: true,
  })
  expect(Math.abs((await bodyOffset(midId)) - offsetBeforeEdit), 'the body keeps its place under the band while editing').toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(page.locator(`#super-container-${midId}`)).not.toHaveClass(/editing/, { timeout: 10_000 })
  await expect(midMeta, 'the status line returns when the editor closes').toHaveText(/^4[12]m · 1w · \$10\.79 \(sub\)$/, { timeout: 10_000 })
  expect(
    await page.evaluate(id => (document.querySelector(`#super-container-${id} > .time`) as any)?.__kept ?? null, midId),
    'the .time DOM node is still retained when leaving edit mode',
  ).toBe(42)

  // 8) Representative minute-beat transition on the wake status line, read before the real clock
  //    is restored (the boundary matrix lives in the Node table)
  await clickRow(delWidget, longId, '#meta_long')
  await expect(longMeta, 're-selecting delegated wake todo restores days-away wake label').toHaveText(expectedLongLine, { timeout: 10_000 })
  const wakeStep = await page.evaluate(
    async ([id, atMs]) => {
      const realNow = Date.now
      Date.now = () => atMs
      try {
        ;(window._item('#todoer') as any).eval('_sync_item_meta()')
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const meta = document.querySelector(`#super-container-${id} > .item-meta`) as HTMLElement | null
        return { text: meta?.textContent ?? null, hasNextWake: (meta?.getAttribute('title') ?? '').includes('\nnext wake ') }
      } finally {
        Date.now = realNow
      }
    },
    [longId, wakeThreeDays - 21 * 60_000] as const,
  )
  expect(wakeStep, 'minute beat advances wake status line and keeps full local next wake in tooltip').toEqual({
    text: '6d · 12c · 122w · $1614.70+? (sub $1125.00) · wake in 21m',
    hasNextWake: true,
  })
})

test('dragging a row grabbed on the right keeps bins asleep until dragged over the list, while a left grab wakes bins at once', async ({ page }) => {
  const errors: string[] = []
  const pageErrors: string[] = []
  const rowDialogs: string[] = []
  page.on('dialog', dialog => {
    if (dialog.type() != 'beforeunload') rowDialogs.push(`${dialog.type()}: ${dialog.message()}`)
    void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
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

  const allSaved = () =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, BIN_GRAB_SECRET)
  await signIn(page, BIN_GRAB_USER)
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await allSaved()
  await page.reload()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
  errors.length = 0

  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
  await allSaved()

  const ROW_C_TEXT = '#bg_c\n#todo standing bottom todo keeping list height and verifying order'
  const ROW_B_TEXT = '#bg_b\n#todo second long todo row whose text clearly reaches into the right thirty percent where the bins appear'
  const ROW_A_TEXT = '#bg_a\n#todo first long todo row whose text clearly reaches into the right thirty percent where the bins appear'
  await page.evaluate(
    texts => {
      for (const t of texts) window._create(t)
    },
    ['#done completed items', ROW_C_TEXT, ROW_B_TEXT, ROW_A_TEXT],
  )
  await allSaved()

  const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
  const readWidget = () =>
    mainWidget.evaluate(w => {
      const bins = [...w.querySelectorAll(':scope > .bin')]
      const binKids = bins.reduce((sum, b) => sum + b.children.length, 0)
      const doneKids = w.querySelector(':scope > .done.bin')?.children.length ?? 0
      const chosenEl = w.querySelector('.list > .list-item-container.sortable-chosen')
      const chosen = chosenEl ? (window._item(chosenEl.getAttribute('data-id')!, true)?.name ?? null) : null
      const rows = [...w.querySelectorAll('.list > .list-item-container[data-id]:not(.sortable-fallback)')].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      )
      return {
        dragging: w.classList.contains('dragging'),
        asleep: w.classList.contains('bins-asleep'),
        binKids,
        doneKids,
        chosen,
        rows,
      }
    })
  const armEndOnce = () =>
    mainWidget.evaluate(w => {
      ;(window as any).__bgLastEnd = null
      w.addEventListener(
        'end',
        (e: any) => {
          ;(window as any).__bgLastEnd = {
            isList: e.to === e.from,
            toClass: e.to?.className ?? null,
            id: e.item?.getAttribute?.('data-id') ?? null,
          }
        },
        { once: true },
      )
    })
  const lastEnd = () => page.evaluate(() => (window as any).__bgLastEnd as { isList: boolean; toClass: string | null; id: string | null } | null)

  const armClickSpy = () =>
    mainWidget.evaluate(w => {
      const win = window as any
      win.__bgClickOff?.()
      const log = { arrived: 0, bubbled: 0, anyArrived: 0, anyBubbled: 0 }
      const onCap = (ev: Event) => {
        log.anyArrived++
        if (ev.target === w) log.arrived++
      }
      const onBub = (ev: Event) => {
        log.anyBubbled++
        if (ev.target === w) log.bubbled++
      }
      const parent = w.parentElement!
      w.addEventListener('click', onCap, true)
      parent.addEventListener('click', onBub)
      win.__bgClickLog = log
      win.__bgClickOff = () => {
        w.removeEventListener('click', onCap, true)
        parent.removeEventListener('click', onBub)
      }
    })
  const readClickSpy = () =>
    page.evaluate(() => {
      const win = window as any
      win.__bgClickOff?.()
      return win.__bgClickLog as { arrived: number; bubbled: number; anyArrived: number; anyBubbled: number }
    })

  await expect.poll(() => readWidget().then(s => s.rows.length), { message: 'three todos rendered', timeout: 15_000 }).toBe(3)
  const initialOrder = (await readWidget()).rows
  const aId = (await savedId(page, '#bg_a'))!
  const bId = (await savedId(page, '#bg_b'))!
  const aRowId = (await page.evaluate(() => window._item('#bg_a', true)?.id ?? null))!
  const pinnedId = (await mainWidget.evaluate(w => w.closest('.super-container')?.id ?? null))!
  expect(pinnedId, 'pinned item container id saved before drag').toBeTruthy()
  const pinnedItem = page.locator(`[id="${pinnedId}"]`)
  expect(await commands(BIN_GRAB_USER, BIN_GRAB_SECRET), 'no commands before drags').toEqual([])

  const rowBoxOf = async (name: string) =>
    (await mainWidget.locator('.list > .list-item-container', { hasText: name }).boundingBox())!

  const distinctDonePoint = async (prevX: number, y: number) => {
    const doneBox = (await mainWidget.locator(':scope > .done.bin').boundingBox())!
    expect(y > doneBox.y && y < doneBox.y + doneBox.height, 'row y lies inside done bin rect').toBe(true)
    const midX = Math.round(doneBox.x + doneBox.width / 2)
    const x = midX === prevX ? midX + 1 : midX
    expect(x > doneBox.x && x < doneBox.x + doneBox.width, 'distinct move x lies inside done bin rect').toBe(true)
    return { x, y }
  }

  // (1) FAST mouse press and release in the right 30% (well under 250 ms): wait for #bg_a to be
  //     chosen, cross 5 px tolerance once, wait for dragging, send one distinct move inside done
  //     bin's measured rect, hold past Sortable's 50 ms timer, release: bins sleep, no bin takes
  //     the row, the ensuing widget-targeted click arrives and stays inside the widget, the pinned
  //     item stays rendered (no editor), end lands in list, and text/commands/order stay untouched
  {
    const wBox = (await mainWidget.boundingBox())!
    const rBox = await rowBoxOf('#bg_a')
    const rightX = Math.round(wBox.x + wBox.width * 0.8)
    const y = Math.round(rBox.y + rBox.height / 2)
    expect(rBox.x + rBox.width, '#bg_a reaches into the right 30%').toBeGreaterThan(rightX)
    await armClickSpy()
    await page.mouse.move(rightX, y)
    await page.mouse.down()
    await expect.poll(() => readWidget().then(s => s.chosen), { message: '#bg_a chosen on mouse right press', timeout: 5_000 }).toBe('#bg_a')
    await page.mouse.move(rightX + 6, y)
    await expect.poll(() => readWidget().then(s => s.dragging), { message: 'mouse right drag started', timeout: 5_000 }).toBe(true)
    await armEndOnce()
    const insideDone = await distinctDonePoint(rightX + 6, y)
    await page.mouse.move(insideDone.x, insideDone.y)
    await page.waitForTimeout(80) // covers Sortable's 50 ms timer while keeping release well under 250 ms
    expect(await readWidget(), 'right-side mouse grab puts bins to sleep and keeps every bin empty').toMatchObject({
      dragging: true,
      asleep: true,
      binKids: 0,
    })
    await page.mouse.up()
    const clickLog = await readClickSpy()
    expect(clickLog, 'widget-targeted click arrived after sleeping release and did not bubble out of widget').toMatchObject({
      arrived: 1,
      bubbled: 0,
    })
    expect(await pinnedItem.locator('textarea').count(), 'pinned item stayed rendered without opening editor').toBe(0)
    await expect.poll(() => readWidget().then(s => [s.dragging, s.asleep]), { message: 'drag and bins-asleep cleared after release', timeout: 10_000 }).toEqual([false, false])
    expect(await lastEnd(), 'Sortable end kept #bg_a in list on sleeping mouse release').toMatchObject({ isList: true, id: aRowId })
    expect(await commands(BIN_GRAB_USER, BIN_GRAB_SECRET), 'no command enqueued after sleeping release').toEqual([])
    expect(await serverText(aId, BIN_GRAB_SECRET), 'item text unchanged after sleeping release').toBe(ROW_A_TEXT)
    expect((await readWidget()).rows, 'row stays in list at its place after sleeping release').toEqual(initialOrder)
  }

  // (1a) a normal click afterwards on the widget's background still reaches the pinned item and opens its editor
  {
    const wBox = (await mainWidget.boundingBox())!
    const cBox = await rowBoxOf('#bg_c')
    const bgX = Math.round(wBox.x + wBox.width - 20)
    const bgY = Math.round(cBox.y + cBox.height / 2)
    expect(bgX, 'background click point lies past #bg_c row text').toBeGreaterThan(cBox.x + cBox.width)
    await armClickSpy()
    await page.mouse.click(bgX, bgY)
    const bgClick = await readClickSpy()
    expect(bgClick.anyBubbled, 'ordinary background click bubbled to pinned item').toBe(1)
    const pinnedEditor = pinnedItem.locator('textarea')
    await expect(pinnedEditor, 'ordinary background click still opens pinned item editor').toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Escape')
    await expect(pinnedEditor, 'Escape closes pinned item editor').toBeHidden({ timeout: 5_000 })
    await expect(mainWidget, 'todoer widget restored after closing editor').toBeVisible({ timeout: 5_000 })
    await expect.poll(() => readWidget().then(s => s.rows), { timeout: 5_000 }).toEqual(initialOrder)
  }

  // (1b) touch variant of step 1 (delayed touch through CDP Input.dispatchTouchEvent): wait for
  //      #bg_a to be chosen, cross tolerance once, wait for dragging, move inside done bin, hold
  const cdp = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', points: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
  {
    type Rect = { x: number; y: number; width: number; height: number }
    let boxes: { wBox: Rect; rBox: Rect } | null = null
    // discardEdits() schedules an async force_render on Escape that replaces .todoer-widget and
    // re-runs its <script>; read widget and row rects together once that render settles, nonempty
    await expect
      .poll(
        async () => {
          const got = await page.evaluate(
            ({ pid, wantOrder }) => {
              const root = document.getElementById(pid)
              if (!root || root.querySelector('script')) return null
              const itemId = pid.replace(/^super-container-/, '')
              const it = ((window as any).__items as any[]).find(i => i.id === itemId)
              if (!it || it.editing || it.tasks?.force_render) return null
              const w = root.querySelector('.todoer-widget') as HTMLElement | null
              if (!w) return null
              const rows = [...w.querySelectorAll('.list > .list-item-container[data-id]:not(.sortable-fallback)')]
              const names = rows.map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
              if (names.length !== wantOrder.length || names.some((n, i) => n !== wantOrder[i])) return null
              const aRow = rows.find(r => r.textContent?.includes('#bg_a')) as HTMLElement | undefined
              if (!aRow) return null
              const wr = w.getBoundingClientRect()
              const rr = aRow.getBoundingClientRect()
              if (wr.width <= 0 || wr.height <= 0 || rr.width <= 0 || rr.height <= 0) return null
              return {
                wBox: { x: wr.x, y: wr.y, width: wr.width, height: wr.height },
                rBox: { x: rr.x, y: rr.y, width: rr.width, height: rr.height },
              }
            },
            { pid: pinnedId, wantOrder: initialOrder },
          )
          boxes = got
          return !!got
        },
        { message: 'todoer widget and #bg_a row rects nonempty after Escape', timeout: 5_000 },
      )
      .toBe(true)
    const { wBox, rBox } = boxes!
    const rightX = Math.round(wBox.x + wBox.width * 0.8)
    const y = Math.round(rBox.y + rBox.height / 2)
    await armClickSpy()
    await touch('touchStart', [{ x: rightX, y }])
    await expect.poll(() => readWidget().then(s => s.chosen), { message: '#bg_a chosen after touch delay', timeout: 5_000 }).toBe('#bg_a')
    await touch('touchMove', [{ x: rightX + 6, y }])
    await expect.poll(() => readWidget().then(s => s.dragging), { message: 'touch right drag started', timeout: 5_000 }).toBe(true)
    await armEndOnce()
    const insideDone = await distinctDonePoint(rightX + 6, y)
    await touch('touchMove', [{ x: insideDone.x, y: insideDone.y }])
    await page.waitForTimeout(150) // covers Sortable's 50 ms _emulateDragOver interval
    expect(await readWidget(), 'right-side touch grab puts bins to sleep and keeps every bin empty').toMatchObject({
      dragging: true,
      asleep: true,
      binKids: 0,
    })
    await touch('touchEnd', [])
    await expect.poll(() => readWidget().then(s => [s.dragging, s.asleep]), { message: 'touch drag and bins-asleep cleared after release', timeout: 10_000 }).toEqual([false, false])
    const touchClick = await readClickSpy()
    expect(touchClick.anyArrived, 'no click follows a prevented touch drag release').toBe(0)
    expect(await lastEnd(), 'Sortable end kept #bg_a in list on sleeping touch release').toMatchObject({ isList: true, id: aRowId })
    expect(await commands(BIN_GRAB_USER, BIN_GRAB_SECRET), 'no command enqueued after sleeping touch release').toEqual([])
    expect(await serverText(aId, BIN_GRAB_SECRET), 'item text unchanged after sleeping touch release').toBe(ROW_A_TEXT)
    expect((await readWidget()).rows, 'row stays in list at its place after sleeping touch release').toEqual(initialOrder)
  }

  // (2) same right-side press, then left over the list (bins wake), then onto done bin and release;
  //     also records the dragging list's right edge for step 3
  let listEdge = 0
  {
    const wBox = (await mainWidget.boundingBox())!
    const rBox = await rowBoxOf('#bg_a')
    const rightX = Math.round(wBox.x + wBox.width * 0.8)
    const y = Math.round(rBox.y + rBox.height / 2)
    await page.mouse.move(rightX, y)
    await page.mouse.down()
    await expect.poll(() => readWidget().then(s => s.chosen), { message: '#bg_a chosen for step 2', timeout: 5_000 }).toBe('#bg_a')
    await page.mouse.move(rightX + 6, y)
    await expect.poll(() => readWidget().then(s => s.dragging), { message: 'step 2 drag started', timeout: 5_000 }).toBe(true)
    expect(await readWidget(), 'bins asleep at drag start before moving left').toMatchObject({ dragging: true, asleep: true, binKids: 0 })
    const listBox = (await mainWidget.locator(':scope > .list').boundingBox())!
    listEdge = listBox.x + listBox.width
    await page.mouse.move(Math.round(listBox.x + listBox.width * 0.5), y, { steps: 10 })
    await expect.poll(() => readWidget().then(s => [s.dragging, s.asleep]), { message: 'moving left over list wakes bins', timeout: 5_000 }).toEqual([true, false])
    const doneBox = (await mainWidget.locator(':scope > .done.bin').boundingBox())!
    await page.mouse.move(Math.round(doneBox.x + doneBox.width / 2), Math.round(doneBox.y + doneBox.height / 2), { steps: 10 })
    await expect.poll(() => readWidget().then(s => s.doneKids), { message: 'done bin holds row once awake', timeout: 5_000 }).toBe(1)
    await page.mouse.up()
    await expect.poll(() => serverText(aId, BIN_GRAB_SECRET), { message: 'woken drop on done bin completes todo', timeout: 30_000 }).toBe(ROW_A_TEXT.replace('#todo', '#done'))
    await expect.poll(() => readWidget().then(s => s.rows.includes('#bg_a')), { timeout: 15_000 }).toBe(false)
    expect(await readWidget()).toMatchObject({ dragging: false, asleep: false })
  }

  // (3) left press just before the dragging list's right edge, crossing it by 6 px in ONE move
  //     event: bins stay awake and continuing straight to done completes the todo
  {
    const rBox = await rowBoxOf('#bg_b')
    const pressX = Math.floor(listEdge) - 2
    const crossX = pressX + 6
    const y = Math.round(rBox.y + rBox.height / 2)
    expect(pressX < listEdge && crossX >= listEdge, 'press starts left of edge and single move crosses it').toBe(true)
    expect(rBox.x + rBox.width, '#bg_b reaches the press point').toBeGreaterThan(pressX)
    await page.mouse.move(pressX, y)
    await page.mouse.down()
    await expect.poll(() => readWidget().then(s => s.chosen), { message: '#bg_b chosen just left of edge', timeout: 5_000 }).toBe('#bg_b')
    expect(await readWidget(), 'bins absent/awake on left press before drag start').toMatchObject({ asleep: false })
    await page.mouse.move(crossX, y) // one single move event crossing tolerance and list edge
    await expect.poll(() => readWidget().then(s => s.dragging), { message: 'edge-crossing drag started', timeout: 5_000 }).toBe(true)
    const curListBox = (await mainWidget.locator(':scope > .list').boundingBox())!
    const curEdge = curListBox.x + curListBox.width
    expect(pressX < curEdge && crossX >= curEdge, 'press still straddles the current list edge').toBe(true)
    expect(await readWidget(), 'bins stay awake when press was left of edge and start move crossed right').toMatchObject({ dragging: true, asleep: false })
    const doneBox = (await mainWidget.locator(':scope > .done.bin').boundingBox())!
    await page.mouse.move(Math.round(doneBox.x + doneBox.width / 2), Math.round(doneBox.y + doneBox.height / 2), { steps: 10 })
    expect(await readWidget(), 'bins still awake on approach to done bin').toMatchObject({ dragging: true, asleep: false })
    await expect.poll(() => readWidget().then(s => s.doneKids), { message: 'done bin holds row after edge-crossing left press', timeout: 5_000 }).toBe(1)
    await page.mouse.up()
    await expect.poll(() => serverText(bId, BIN_GRAB_SECRET), { message: 'edge-crossing left press dropped on done completes todo', timeout: 30_000 }).toBe(ROW_B_TEXT.replace('#todo', '#done'))
    await expect.poll(() => readWidget().then(s => s.rows.includes('#bg_b')), { timeout: 15_000 }).toBe(false)
    expect(await readWidget()).toMatchObject({ dragging: false, asleep: false })
  }

  expect(rowDialogs, 'no unexpected dialogs').toEqual([])
  expect(errors, 'no console errors').toEqual([])
  expect(pageErrors, 'no page errors').toEqual([])
})

test('dragging a todo on a phone reserves at least 150 px for bins, keeps rows inside the list, and widens the active bin without shifting the next bin off its middle; desktop stays 70%', async ({
  page,
}) => {
  const errors: string[] = []
  const pageErrors: string[] = []
  const rowDialogs: string[] = []
  page.on('dialog', dialog => {
    if (dialog.type() != 'beforeunload') rowDialogs.push(`${dialog.type()}: ${dialog.message()}`)
    void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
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

  const allSaved = () =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, BIN_LAYOUT_SECRET)
  await signIn(page, BIN_LAYOUT_USER)
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await allSaved()
  await page.reload()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
  errors.length = 0

  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
  await allSaved()

  await page.evaluate(
    texts => {
      for (const t of texts) window._create(t)
    },
    [
      '#done completed items',
      '#bl_c\n#todo x',
      '#bl_b\n#todo second long standing todo row whose text spans the full width of the widget on phone and desktop viewports',
      '#bl_a\n#todo first long standing todo row whose text spans the full width of the widget on phone and desktop viewports',
    ],
  )
  await allSaved()

  const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
  const readLayout = () =>
    mainWidget.evaluate(w => {
      const rect = (el: Element) => {
        const b = el.getBoundingClientRect()
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }
      }
      const list = w.querySelector(':scope > .list')!
      const bins: Record<string, { left: number; right: number; top: number; bottom: number; width: number; height: number; children: number }> = {}
      for (const b of w.querySelectorAll(':scope > .bin')) {
        const name = [...b.classList].find(c => c !== 'bin')!
        bins[name] = { ...rect(b), children: b.children.length }
      }
      const rowEls = [...list.querySelectorAll(':scope > .list-item-container:not(.sortable-fallback)')]
      const rows = rowEls.map(el => rect(el))
      const names = rowEls.map(el => window._item(el.getAttribute('data-id')!, true)?.name ?? null)
      const binKids = Object.values(bins).reduce((sum, b) => sum + b.children, 0)
      return { dragging: w.classList.contains('dragging'), widget: rect(w), list: rect(list), bins, rows, names, binKids }
    })

  await expect.poll(() => readLayout().then(l => l.rows.length), { message: 'three long todos rendered', timeout: 15_000 }).toBe(3)

  // (1) Phone size (390 x 844): 150 px bin floor, no row overflow past the list (+4 px right padding),
  //     active done bin wider than empty bins, and empty snooze bin's middle stays over snooze
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => readLayout().then(l => l.widget.width), { message: 'phone layout settled', timeout: 5_000 }).toBeLessThanOrEqual(390)
  {
    const rowBox = (await mainWidget.locator('.list > .list-item-container', { hasText: '#bl_a' }).boundingBox())!
    const leftX = Math.round(rowBox.x + 25)
    const y = Math.round(rowBox.y + rowBox.height / 2)
    await page.mouse.move(leftX, y)
    await page.mouse.down()
    await page.mouse.move(leftX + 8, y, { steps: 2 })
    await expect.poll(() => readLayout().then(l => l.dragging), { message: 'phone drag started', timeout: 5_000 }).toBe(true)

    const phoneEmpty = await readLayout()
    expect(phoneEmpty.widget.right - phoneEmpty.list.right, 'bins part of widget is at least 150 px wide on a phone').toBeGreaterThanOrEqual(149.5)
    expect(phoneEmpty.bins.agent.left - phoneEmpty.list.right, 'only the 5 px anti-flicker margin separates list and first bin').toBeCloseTo(5, 0)
    expect(phoneEmpty.bins.cancel.right, 'last bin reaches widget right edge').toBeCloseTo(phoneEmpty.widget.right, 0)
    // A row's own box intentionally overhangs list.right by 4 px (margin-left: -3px; max-width: calc(100% + 3px + 4px)),
    // staying inside the 5 px list margin and left of the first bin; without min-width: 0 it overflows 38 px into the bins.
    for (const row of phoneEmpty.rows) {
      expect(row.right, 'row box stays within the list (+4 px right padding) and left of the first bin').toBeLessThanOrEqual(
        Math.min(phoneEmpty.list.right + 4.5, phoneEmpty.bins.agent.left),
      )
    }

    const emptyDoneMidX = Math.round((phoneEmpty.bins.done.left + phoneEmpty.bins.done.right) / 2)
    const emptySnoozeMidX = (phoneEmpty.bins.snooze.left + phoneEmpty.bins.snooze.right) / 2
    await page.mouse.move(emptyDoneMidX, y)
    await expect.poll(() => readLayout().then(l => l.bins.done.children), { message: 'done bin holds dragged row', timeout: 5_000 }).toBe(1)

    const phoneOnDone = await readLayout()
    for (const name of ['agent', 'snooze', 'cancel'] as const) {
      expect(phoneOnDone.bins.done.width, `active done bin is wider than empty ${name} bin`).toBeGreaterThan(phoneOnDone.bins[name].width + 1)
    }
    expect(emptySnoozeMidX, 'middle of empty snooze bin stays right of snooze left edge while done holds row').toBeGreaterThan(phoneOnDone.bins.snooze.left)
    expect(emptySnoozeMidX, 'middle of empty snooze bin stays left of snooze right edge while done holds row').toBeLessThan(phoneOnDone.bins.snooze.right)
    for (const row of phoneOnDone.rows) {
      expect(row.right, 'remaining rows stay within list (+4 px right padding) while done holds row').toBeLessThanOrEqual(
        Math.min(phoneOnDone.list.right + 4.5, phoneOnDone.bins.agent.left),
      )
    }

    // Moving straight to where snooze stood empty hands the row to snooze and keeps the pointer over it
    const targetSnoozeX = Math.round(emptySnoozeMidX)
    await page.mouse.move(targetSnoozeX, y)
    await expect.poll(() => readLayout().then(l => l.bins.snooze.children), { message: 'moving to empty snooze middle moves row into snooze', timeout: 5_000 }).toBe(1)
    const phoneOnSnooze = await readLayout()
    expect(targetSnoozeX, 'pointer at empty snooze middle lies inside active snooze bin').toBeGreaterThan(phoneOnSnooze.bins.snooze.left)
    expect(targetSnoozeX, 'pointer at empty snooze middle lies inside active snooze bin').toBeLessThan(phoneOnSnooze.bins.snooze.right)

    // Return to top of list and release cleanly without triggering a bin action or reordering
    await page.mouse.move(leftX, Math.round(rowBox.y + 3), { steps: 6 })
    await expect.poll(() => readLayout().then(l => l.binKids), { message: 'row returned to list before release', timeout: 5_000 }).toBe(0)
    await page.mouse.up()
    await expect.poll(() => readLayout().then(l => l.dragging), { message: 'phone drag ended', timeout: 5_000 }).toBe(false)
  }

  // (2) Default desktop size (1280 x 720): dragging list remains 70% of widget width, and a short
  //     last row (#bl_c) keeps its 260 px minimum so dragging #bl_a over #bl_b at x = 200 places
  //     it in the middle instead of past the end
  await page.setViewportSize({ width: 1280, height: 720 })
  await expect.poll(() => readLayout().then(l => l.widget.width), { message: 'desktop layout settled', timeout: 5_000 }).toBeGreaterThan(700)
  {
    // the phone part's release leaves Sortable's 150 ms row transition running, and Sortable ignores a
    // press on a row it still marks animated: wait it out before measuring and pressing
    await expect
      .poll(() => mainWidget.evaluate(w => [...w.querySelectorAll('.list > .list-item-container')].every((el: any) => !el.animated)), { message: 'Sortable animation settled before the desktop drag', timeout: 5_000 })
      .toBe(true)
    expect((await readLayout()).names, 'initial order before desktop reorder').toEqual(['#bl_a', '#bl_b', '#bl_c'])
    const aBox = (await mainWidget.locator('.list > .list-item-container', { hasText: '#bl_a' }).boundingBox())!
    const bBox = (await mainWidget.locator('.list > .list-item-container', { hasText: '#bl_b' }).boundingBox())!
    const x = 200
    const aY = Math.round(aBox.y + aBox.height / 2)
    const bY = Math.round(bBox.y + bBox.height / 2)
    expect(aBox.x < x && x < aBox.x + aBox.width, 'x = 200 lies inside #bl_a').toBe(true)
    expect(bBox.x < x && x < bBox.x + bBox.width, 'x = 200 lies inside #bl_b').toBe(true)
    await page.mouse.move(x, aY)
    await page.mouse.down()
    await page.mouse.move(x + 8, aY, { steps: 2 })
    await expect.poll(() => readLayout().then(l => l.dragging), { message: 'desktop drag started', timeout: 5_000 }).toBe(true)

    const desktopEmpty = await readLayout()
    expect(desktopEmpty.list.width / desktopEmpty.widget.width, 'desktop dragging list stays 70% of widget width').toBeCloseTo(0.7, 2)

    await page.mouse.move(x, bY)
    await expect.poll(() => readLayout().then(l => l.names), { message: 'desktop drag over #bl_b changed order', timeout: 5_000 }).not.toEqual(['#bl_a', '#bl_b', '#bl_c'])
    await page.mouse.up()
    await expect.poll(() => readLayout().then(l => l.dragging), { message: 'desktop drag ended', timeout: 5_000 }).toBe(false)
    expect((await readLayout()).names, 'short last row keeps dragged row in the middle after release').toEqual(['#bl_b', '#bl_a', '#bl_c'])
  }

  expect(rowDialogs, 'no unexpected dialogs').toEqual([])
  expect(errors, 'no console errors').toEqual([])
  expect(pageErrors, 'no page errors').toEqual([])
})

test('a bin drop cancels at or left of list.right, outside the holding bin span (+5 px), or on touchcancel; own-span, above/below, bottom-row, and 5 px gap drops still act', async ({
  page,
  browserName,
}) => {
  const errors: string[] = []
  const pageErrors: string[] = []
  const rowDialogs: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  let settling = true
  // Ignore only WebKit's synthetic Firestore WebChannel aborts until the app has settled after the
  // one post-install reload: the sign-in raises them too (two came at its end in one of two runs,
  // 2026-12-18). Engine, host and message checks from toolbar_look.spec.ts; drag errors stay fatal.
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
  page.on('console', msg => {
    if (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example|missing (?:hidden tag: #)?(?:dependencies: )?agent\/vault/.test(msg.text()))
      errors.push(msg.text())
  })
  page.on('pageerror', err => void (!isWebKitReloadAbort(err) && pageErrors.push(err.message)))

  const allSaved = () =>
    expect.poll(() => page.evaluate(() => window.__items.every(i => i.savedId && !i.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  await page.setViewportSize({ width: 1280, height: 800 })
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, BIN_RELEASE_SECRET)
  await signIn(page, BIN_RELEASE_USER)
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

  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
  await allSaved()

  const ROW_TEXTS = {
    '#br_a': '#br_a\n#todo first standing todo row',
    '#br_b': '#br_b\n#todo second row dragged across bins',
    '#br_c': '#br_c\n#todo third row under the dragged row',
    '#br_d': '#br_d\n#todo fourth row keeping list height',
  } as const
  await page.evaluate(ts => void ts.forEach(t => window._create(t)), [ROW_TEXTS['#br_d'], ROW_TEXTS['#br_c'], ROW_TEXTS['#br_b'], ROW_TEXTS['#br_a']])
  await allSaved()

  const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
  const pinnedId = (await mainWidget.evaluate(w => w.closest('.super-container')?.id ?? null))!
  expect(pinnedId, 'pinned item container id present').toBeTruthy()
  const pinnedItem = page.locator(`[id="${pinnedId}"]`)

  type Bin = 'agent' | 'done' | 'snooze' | 'cancel'
  type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number }
  const readState = () =>
    page.evaluate(() => {
      const [main, del] = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')] as (HTMLElement | undefined)[]
      const namesOf = (w?: HTMLElement) =>
        [...(w?.querySelectorAll('.list > .list-item-container[data-id]:not(.sortable-fallback)') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      const chosenEl = main?.querySelector('.list > .list-item-container.sortable-chosen')
      const kids = (sel: string) => main?.querySelector(`:scope > ${sel}`)?.children.length ?? 0
      const itemOf = (name: string) => {
        const it = window._item(name, true) as any
        return { text: it?.read('') ?? null, snoozed: it?._global_store?._todoer?.snoozed ?? null }
      }
      return {
        dragging: main?.classList.contains('dragging') ?? false,
        asleep: main?.classList.contains('bins-asleep') ?? false,
        chosen: chosenEl ? (window._item(chosenEl.getAttribute('data-id')!, true)?.name ?? null) : null,
        binKids: [...(main?.querySelectorAll(':scope > .bin') ?? [])].reduce((s, el) => s + el.children.length, 0),
        kids: { agent: kids('.agent.bin'), done: kids('.done.bin'), snooze: kids('.snooze.bin'), cancel: kids('.cancel.bin') },
        leftovers: main?.querySelectorAll('.sortable-ghost, .sortable-fallback, .sortable-chosen').length ?? 0,
        mainRows: namesOf(main),
        delegatedRows: namesOf(del),
        pendingKeys: Object.keys((window._item('#todoer', true) as any)?.eval?.('_pending_commands()') ?? {}),
        items: { '#br_a': itemOf('#br_a'), '#br_b': itemOf('#br_b'), '#br_c': itemOf('#br_c'), '#br_d': itemOf('#br_d') },
      }
    })

  await expect.poll(() => readState().then(s => s.mainRows.length), { message: 'four todos rendered', timeout: 15_000 }).toBe(4)
  await expect
    .poll(
      () =>
        page.evaluate(pid => ((window._item(pid.replace(/^super-container-/, ''), true) as any)?._global_store?._todoer?.['#todo']?.split(',').filter(Boolean).length ?? 0) >= 4, pinnedId),
      { message: 'initial four-row order persisted before drags', timeout: 15_000 },
    )
    .toBe(true)

  let curOrder = (await readState()).mainRows
  expect(curOrder, 'initial main list order').toEqual(['#br_a', '#br_b', '#br_c', '#br_d'])
  const rowIds = Object.fromEntries(await Promise.all((['#br_a', '#br_b', '#br_c', '#br_d'] as const).map(async n => [n, (await savedId(page, n))!])))
  expect(Object.values(rowIds).every(Boolean), 'todo ids saved').toBe(true)
  expect(await commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET), 'no commands before drags').toEqual([])

  const armEndOnce = () =>
    mainWidget.evaluate(w => {
      ;(window as any).__brLastEnd = null
      w.addEventListener('end', (e: any) => void ((window as any).__brLastEnd = { isList: e.to === e.from, toClass: e.to?.className ?? null }), { once: true })
    })
  const lastEnd = () => page.evaluate(() => (window as any).__brLastEnd as { isList: boolean; toClass: string | null } | null)
  const readDragBoxes = () =>
    mainWidget.evaluate(w => {
      const rect = (el: Element): Rect => {
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
      }
      const list = w.querySelector(':scope > .list')!
      const rows = [...list.querySelectorAll(':scope > .list-item-container:not(.sortable-fallback)')]
      return {
        list: rect(list),
        agent: rect(w.querySelector(':scope > .agent.bin')!),
        done: rect(w.querySelector(':scope > .done.bin')!),
        snooze: rect(w.querySelector(':scope > .snooze.bin')!),
        cancel: rect(w.querySelector(':scope > .cancel.bin')!),
        maxRowRight: rows.reduce((m, el) => Math.max(m, el.getBoundingClientRect().right), 0),
      }
    })

  const midX = (r: Rect) => Math.round((r.left + r.right) / 2)
  const midY = (r: Rect) => Math.round((r.top + r.bottom) / 2)
  const waitIdleRows = () =>
    expect
      .poll(() => mainWidget.evaluate(w => [...w.querySelectorAll('.list > .list-item-container')].every((el: any) => !el.animated)), { message: 'Sortable animation settled', timeout: 5_000 })
      .toBe(true)

  const startMouseDrag = async (label: string) => {
    await waitIdleRows()
    const rBox = (await mainWidget.locator('.list > .list-item-container', { hasText: label }).boundingBox())!
    const leftX = Math.round(rBox.x + 25)
    const y = Math.round(rBox.y + rBox.height / 2)
    await page.mouse.move(leftX, y)
    await page.mouse.down()
    await page.mouse.move(leftX + 8, y, { steps: 2 })
    await expect.poll(() => readState().then(s => s.dragging), { message: `${label} drag started`, timeout: 5_000 }).toBe(true)
    expect((await readState()).asleep, `${label} left-side grab keeps bins awake`).toBe(false)
    const boxes = await readDragBoxes()
    const listEmptyX = Math.round(boxes.list.right - 30)
    expect(listEmptyX, 'listEmptyX on empty right half of list').toBeGreaterThan(boxes.maxRowRight + 20)
    expect(listEmptyX, 'listEmptyX left of list right edge and agent bin').toBeLessThan(Math.min(boxes.list.right - 5, boxes.agent.left - 5))
    return { y, boxes, listEmptyX }
  }

  const takeIntoBin = async (label: string, bin: Bin, phase: string) => {
    const { y, boxes, listEmptyX } = await startMouseDrag(label)
    await page.mouse.move(midX(boxes[bin]), y)
    await expect.poll(() => readState().then(s => s.kids[bin]), { message: `${phase}: ${bin} took row`, timeout: 5_000 }).toBe(1)
    return { y, boxes, listEmptyX, live: await readDragBoxes() }
  }

  const expectIntact = async (phase: string, { requireBin, allowAppend = false }: { requireBin?: Bin; allowAppend?: boolean } = {}) => {
    await expect.poll(() => readState().then(s => s.dragging), { message: `${phase}: drag ended`, timeout: 5_000 }).toBe(false)
    const end = await lastEnd()
    expect(end, `${phase}: Sortable end fired`).toBeTruthy()
    if (requireBin) {
      expect(end!.isList, `${phase}: released while e.to was still a bin`).toBe(false)
      expect(end!.toClass ?? '', `${phase}: stale target bin`).toContain(requireBin)
    }
    expect(await pinnedItem.locator('textarea').count(), `${phase}: editor stayed closed`).toBe(0)
    expect(rowDialogs, `${phase}: no dialog opened`).toEqual([])
    await expect(page.locator('.snooze-modal'), `${phase}: snooze modal hidden`).toBeHidden()
    const st = await readState()
    expect(st, `${phase}: no bin action, nothing pending, text and snooze untouched`).toMatchObject({
      dragging: false,
      asleep: false,
      binKids: 0,
      leftovers: 0,
      delegatedRows: [],
      pendingKeys: [],
      items: {
        '#br_a': { text: ROW_TEXTS['#br_a'], snoozed: null },
        '#br_b': { text: ROW_TEXTS['#br_b'], snoozed: null },
        '#br_c': { text: ROW_TEXTS['#br_c'], snoozed: null },
        '#br_d': { text: ROW_TEXTS['#br_d'], snoozed: null },
      },
    })
    if (!end!.isList) expect(st.mainRows, `${phase}: refused bin drop restored row to its exact place`).toEqual(curOrder)
    else {
      expect(allowAppend, `${phase}: unexpected list catch-up`).toBe(true)
      expect(st.mainRows, `${phase}: caught middle return appended #br_b`).toEqual(['#br_a', '#br_c', '#br_d', '#br_b'])
      curOrder = st.mainRows
    }
  }

  // (1) List returns: one natural middle return (#br_b, restored or appended if Sortable caught it),
  //     then one decisive bottom return explicitly moved below the strip to hold e.to at the agent bin
  {
    const { y, listEmptyX } = await takeIntoBin('#br_b', 'snooze', 'middle fast return')
    await waitIdleRows()
    const live = await readDragBoxes()
    await armEndOnce()
    await page.mouse.move(midX(live.done), midY(live.agent))
    await page.mouse.move(midX(live.agent), midY(live.agent))
    await page.mouse.move(listEmptyX, y)
    await page.mouse.up()
    await expectIntact('middle fast return', { allowAppend: true })
  }
  const bottomName = curOrder[curOrder.length - 1]!
  {
    const { listEmptyX } = await takeIntoBin(bottomName, 'snooze', 'bottom fast return')
    await waitIdleRows()
    const live = await readDragBoxes()
    const belowY = Math.round(live.list.bottom + 15)
    await armEndOnce()
    await page.mouse.move(midX(live.done), midY(live.agent))
    await page.mouse.move(midX(live.agent), midY(live.agent))
    await page.mouse.move(listEmptyX, belowY)
    await page.mouse.up()
    await expectIntact('bottom fast return', { requireBin: 'agent' })
  }

  // (2) Geometry-locked bottom-row snooze return and list right-edge - 1 px (explicit move below strip)
  {
    const { listEmptyX, live } = await takeIntoBin(bottomName, 'snooze', 'bottom snooze return')
    await armEndOnce()
    await page.mouse.move(listEmptyX, Math.round(live.list.bottom + 15))
    await page.mouse.up()
    await expectIntact('bottom snooze return', { requireBin: 'snooze' })
  }
  {
    const { live } = await takeIntoBin(bottomName, 'agent', 'right edge - 1')
    const edgeX = Math.floor(live.list.right) - 1
    expect(edgeX, 'edgeX lies inside list right edge').toBeLessThanOrEqual(live.list.right - 1)
    await armEndOnce()
    await page.mouse.move(edgeX, Math.round(live.list.bottom + 15))
    await page.mouse.up()
    await expectIntact('list right edge - 1 px', { requireBin: 'agent' })
  }

  // (3) Touch (Chromium CDP; skipped on WebKit): bottom return into list and touchcancel inside agent bin
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', points: { x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
    const startTouchDrag = async (label: string, tag: string) => {
      await waitIdleRows()
      const rBox = (await mainWidget.locator('.list > .list-item-container', { hasText: label }).boundingBox())!
      const leftX = Math.round(rBox.x + 25)
      const y = Math.round(rBox.y + rBox.height / 2)
      await touch('touchStart', [{ x: leftX, y }])
      await expect.poll(() => readState().then(s => s.chosen), { message: `${tag}: ${label} chosen`, timeout: 5_000 }).toBe(label)
      await touch('touchMove', [{ x: leftX + 8, y }])
      await expect.poll(() => readState().then(s => s.dragging), { message: `${tag}: drag started`, timeout: 5_000 }).toBe(true)
      expect((await readState()).asleep, `${tag}: bins awake`).toBe(false)
      const boxes = await readDragBoxes()
      await touch('touchMove', [{ x: midX(boxes.agent), y }])
      await expect.poll(() => readState().then(s => s.kids.agent), { message: `${tag}: agent took row`, timeout: 5_000 }).toBe(1)
      return { belowY: Math.round(boxes.list.bottom + 15), listEmptyX: Math.round(boxes.list.right - 30) }
    }
    const tRet = await startTouchDrag(bottomName, 'touch bottom return')
    await armEndOnce()
    await touch('touchMove', [{ x: tRet.listEmptyX, y: tRet.belowY }])
    await touch('touchEnd', [])
    await expectIntact('touch bottom return', { requireBin: 'agent' })

    await startTouchDrag('#br_a', 'touchcancel in agent')
    await armEndOnce()
    await touch('touchCancel', [])
    await expectIntact('touchcancel inside agent bin', { requireBin: 'agent' })
  }

  // (4) Outside holding bin's live span (+/- 5 px) and left page margin (explicit move below strip):
  //     agent -> snooze column, cancel -> snooze column, agent -> done-snooze 10 px gap,
  //     agent -> right of cancel, and left page margin
  for (const [bin, phase, targetX] of [
    ['agent', 'bottom row agent -> snooze x', (live: Awaited<ReturnType<typeof readDragBoxes>>) => midX(live.snooze)],
    ['cancel', 'bottom row cancel -> snooze x', (live: Awaited<ReturnType<typeof readDragBoxes>>) => midX(live.snooze)],
    ['agent', 'bottom row agent -> done-snooze gap', (live: Awaited<ReturnType<typeof readDragBoxes>>) => Math.round((live.done.right + live.snooze.left) / 2)],
    ['agent', 'bottom row agent -> right of cancel', (live: Awaited<ReturnType<typeof readDragBoxes>>) => Math.round(live.cancel.right + 10)],
    ['agent', 'left page margin', (live: Awaited<ReturnType<typeof readDragBoxes>>) => Math.max(0, Math.floor(live.list.left) - 4)],
  ] as const) {
    const { live } = await takeIntoBin(bottomName, bin, phase)
    const belowY = Math.round(live[bin].bottom + 15)
    await page.mouse.move(midX(live[bin]), belowY)
    await page.mouse.move(targetX(live), belowY)
    expect((await readState()).kids[bin], `${phase}: ${bin} still holds row at release`).toBe(1)
    await armEndOnce()
    await page.mouse.up()
    await expectIntact(phase, { requireBin: bin })
  }

  // One batched server check after all refused drags
  await allSaved()
  const [negCmds, ...srvTexts] = await Promise.all([
    commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET),
    ...(['#br_a', '#br_b', '#br_c', '#br_d'] as const).map(n => serverText(rowIds[n]!, BIN_RELEASE_SECRET)),
  ])
  expect(negCmds, 'no command written across all refused drags').toEqual([])
  expect(srvTexts, 'all four server texts unchanged across refused drags').toEqual([ROW_TEXTS['#br_a'], ROW_TEXTS['#br_b'], ROW_TEXTS['#br_c'], ROW_TEXTS['#br_d']])

  // (5) Positive controls: last row into agent, next last direct to snooze,
  //     10 px above/below lit snooze bin within its own x span, and the 5 px list-agent gap
  const lastRowName = curOrder[curOrder.length - 1]!
  const nextLastName = curOrder[curOrder.length - 2]!
  const remName = curOrder[0]!
  {
    const { boxes, live } = await takeIntoBin(lastRowName, 'agent', 'agent control')
    expect(live.agent.bottom, 'agent bin kept drag-start bottom').toBeCloseTo(boxes.agent.bottom, 0)
    await page.mouse.up()
    await expect.poll(() => readState().then(s => s.dragging), { message: 'agent control: drag ended', timeout: 5_000 }).toBe(false)
    await expect.poll(async () => (await commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET)).length, { message: 'agent control: command written', timeout: 30_000 }).toBe(1)
    const cmd = (await commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET))[0]
    expect([cmd.wrapper.item.kind, cmd.wrapper.item.task], `agent control: delegate targets ${lastRowName}`).toEqual(['delegate', rowIds[lastRowName]])
    await expect.poll(() => readState().then(s => s.delegatedRows), { message: `agent control: ${lastRowName} delegated`, timeout: 15_000 }).toEqual([lastRowName])
    await expect.poll(() => serverText(rowIds[lastRowName]!, BIN_RELEASE_SECRET), { message: 'agent control: [delegated] written', timeout: 30_000 }).toContain('[delegated]')
  }
  {
    const { boxes, live } = await takeIntoBin(nextLastName, 'snooze', 'snooze control')
    expect(live.snooze.bottom, 'snooze bin kept drag-start bottom').toBeCloseTo(boxes.snooze.bottom, 0)
    await page.mouse.up()
    const snoozeModal = page.locator('.snooze-modal')
    await expect(snoozeModal, 'snooze control: snooze modal opened').toBeVisible({ timeout: 10_000 })
    await snoozeModal.locator('.button', { hasText: /^3h$/ }).click()
    await expect(snoozeModal, 'snooze control: snooze modal closed').toBeHidden({ timeout: 10_000 })
    await expect.poll(() => readState().then(s => s.mainRows), { message: `snooze control: ${nextLastName} left main list`, timeout: 15_000 }).toEqual(curOrder.slice(0, -2))
    await expect
      .poll(() => page.evaluate(n => (window._item(n, true) as any)?._global_store?._todoer?.snoozed ?? null, nextLastName), { message: 'snooze time stored', timeout: 15_000 })
      .toBeGreaterThan(Date.now())
    expect((await commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET)).length, 'snooze control: no extra command').toBe(1)
  }
  for (const [tag, offset] of [
    ['above lit bin', -10],
    ['below lit bin', 10],
  ] as const) {
    const { live } = await takeIntoBin(remName, 'snooze', tag)
    await page.mouse.move(midX(live.snooze), Math.round((offset < 0 ? live.snooze.top : live.snooze.bottom) + offset))
    expect((await readState()).kids.snooze, `${tag}: snooze bin stayed lit`).toBe(1)
    await page.mouse.up()
    const snoozeModal = page.locator('.snooze-modal')
    await expect(snoozeModal, `${tag}: snooze modal opened`).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Escape')
    await expect(snoozeModal, `${tag}: snooze modal closed`).toBeHidden({ timeout: 10_000 })
    await expect.poll(() => readState().then(s => s.mainRows.includes(remName)), { message: `${tag}: row returned after Escape`, timeout: 5_000 }).toBe(true)
  }
  {
    const { y, boxes } = await startMouseDrag(remName)
    const gapX = Math.floor((boxes.list.right + boxes.agent.left) / 2)
    expect(gapX, 'gapX strictly between list.right and agent.left').toBeGreaterThan(boxes.list.right)
    expect(gapX, 'gapX strictly left of agent.left').toBeLessThan(boxes.agent.left)
    await page.mouse.move(gapX, y)
    await expect.poll(() => readState().then(s => s.kids.agent), { message: '5 px gap: agent took row', timeout: 5_000 }).toBe(1)
    await page.mouse.up()
    await expect.poll(() => readState().then(s => s.dragging), { message: '5 px gap: drag ended', timeout: 5_000 }).toBe(false)
    await expect.poll(async () => (await commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET)).length, { message: '5 px gap: delegate command written', timeout: 30_000 }).toBe(2)
    const cmds = await commands(BIN_RELEASE_USER, BIN_RELEASE_SECRET)
    expect([cmds[1].wrapper.item.kind, cmds[1].wrapper.item.task], `5 px gap: second delegate targets ${remName}`).toEqual(['delegate', rowIds[remName]])
  }

  expect(rowDialogs, 'no unexpected dialogs').toEqual([])
  expect(errors, 'no console errors').toEqual([])
  expect(pageErrors, 'no page errors').toEqual([])
})

test('last todo dragged straight right reaches every bin (held height across zooms and list sizes, cleared on every drag end)', async ({
  page,
  browserName,
}) => {
  const errors: string[] = []
  const pageErrors: string[] = []
  const dialogs: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  let settling = true // as in the row above: WebKit's channel aborts until the app has settled after the reload
  const isWebKitReloadAbort = (err: Error) =>
    browserName === 'webkit' &&
    settling &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
  page.on('dialog', d => {
    if (d.type() != 'beforeunload') dialogs.push(`${d.type()}: ${d.message()}`)
    void (d.type() == 'beforeunload' ? d.accept() : d.dismiss())
  })
  page.on('console', msg => {
    if (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example|missing (?:hidden tag: #)?(?:dependencies: )?agent\/vault/.test(msg.text()))
      errors.push(msg.text())
  })
  page.on('pageerror', err => void (!isWebKitReloadAbort(err) && pageErrors.push(err.message)))

  const allSaved = () =>
    expect.poll(() => page.evaluate(() => window.__items.every(i => i.savedId && !i.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  await page.setViewportSize({ width: 1280, height: 800 })
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, BIN_HEIGHT_SECRET)
  await signIn(page, BIN_HEIGHT_USER)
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

  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
  await allSaved()

  const ROW_TEXTS = {
    '#bh_a': '#bh_a\n#todo first standing todo',
    '#bh_b': '#bh_b\n#todo second middle todo',
    '#bh_c': '#bh_c\n#todo third standing todo',
    '#bh_d': '#bh_d\n#todo fourth last todo',
  } as const
  await page.evaluate(ts => void ts.forEach(t => window._create(t)), ['#done completed items', ROW_TEXTS['#bh_d'], ROW_TEXTS['#bh_c'], ROW_TEXTS['#bh_b'], ROW_TEXTS['#bh_a']])
  await allSaved()

  const mainWidget = page.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()
  const pinnedId = (await mainWidget.evaluate(w => w.closest('.super-container')?.id ?? null))!
  type Bin = 'agent' | 'done' | 'snooze' | 'cancel'
  type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number }
  const BINS: readonly Bin[] = ['agent', 'done', 'snooze', 'cancel']

  const readState = () =>
    page.evaluate(() => {
      const [main, del] = [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')] as (HTMLElement | undefined)[]
      const list = main?.querySelector(':scope > .list') as HTMLElement | null
      const namesOf = (w?: HTMLElement) =>
        [...(w?.querySelectorAll('.list > .list-item-container[data-id]:not(.sortable-fallback)') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      const rect = (el: Element | null): Rect => {
        const r = el!.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
      }
      const kids = {
        agent: main?.querySelector(':scope > .agent.bin')?.children.length ?? 0,
        done: main?.querySelector(':scope > .done.bin')?.children.length ?? 0,
        snooze: main?.querySelector(':scope > .snooze.bin')?.children.length ?? 0,
        cancel: main?.querySelector(':scope > .cancel.bin')?.children.length ?? 0,
      }
      const holder = (Object.entries(kids).find(([, n]) => n > 0)?.[0] ?? null) as Bin | null
      const chosenEl = main?.querySelector('.list > .list-item-container.sortable-chosen')
      return {
        dragging: main?.classList.contains('dragging') ?? false,
        chosen: chosenEl ? (window._item(chosenEl.getAttribute('data-id')!, true)?.name ?? null) : null,
        kids,
        holder,
        mainRows: namesOf(main),
        delegatedRows: namesOf(del),
        zoom: getComputedStyle(document.querySelector('.items')!).zoom,
        listInlineMinH: list?.style.minHeight ?? '',
        listStyleAttr: list?.getAttribute('style') ?? null,
        listCompMinH: list ? getComputedStyle(list).minHeight : '',
        boxes: list
          ? {
              list: rect(list),
              agent: rect(main!.querySelector(':scope > .agent.bin')),
              done: rect(main!.querySelector(':scope > .done.bin')),
              snooze: rect(main!.querySelector(':scope > .snooze.bin')),
              cancel: rect(main!.querySelector(':scope > .cancel.bin')),
            }
          : null,
      }
    })

  await expect.poll(() => readState().then(s => s.mainRows), { message: 'four rows rendered', timeout: 15_000 }).toEqual(['#bh_a', '#bh_b', '#bh_c', '#bh_d'])
  await expect
    .poll(
      () =>
        page.evaluate(pid => ((window._item(pid.replace(/^super-container-/, ''), true) as any)?._global_store?._todoer?.['#todo']?.split(',').filter(Boolean).length ?? 0) >= 4, pinnedId),
      { message: 'initial four-row order persisted', timeout: 15_000 },
    )
    .toBe(true)

  const rowIds: Record<string, string> = Object.fromEntries(await Promise.all((['#bh_a', '#bh_b', '#bh_c', '#bh_d'] as const).map(async n => [n, (await savedId(page, n))!])))
  expect(await commands(BIN_HEIGHT_USER, BIN_HEIGHT_SECRET), 'no commands before drags').toEqual([])

  const midX = (r: Rect) => Math.round((r.left + r.right) / 2)
  const waitIdleRows = () =>
    expect
      .poll(() => mainWidget.evaluate(w => [...w.querySelectorAll('.list > .list-item-container')].every((el: any) => !el.animated)), { message: 'Sortable animation settled', timeout: 5_000 })
      .toBe(true)
  const settleFrame = () => page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

  const expectHoldFree = async (phase: string) => {
    await expect.poll(() => readState().then(s => s.dragging), { message: `${phase}: drag ended`, timeout: 5_000 }).toBe(false)
    const st = await readState()
    expect([st.listInlineMinH, st.listStyleAttr, st.listCompMinH], `${phase}: list min-height and style attribute cleared`).toEqual(['', null, '0px'])
    return st
  }

  const startDrag = async (label: string) => {
    await waitIdleRows()
    const rBox = (await mainWidget.locator('.list > .list-item-container', { hasText: label }).boundingBox())!
    const leftX = Math.round(rBox.x + 25)
    const y = Math.round(rBox.y + rBox.height / 2)
    await page.mouse.move(leftX, y)
    await page.mouse.down()
    await page.mouse.move(leftX + 8, y, { steps: 2 })
    await expect.poll(() => readState().then(s => s.dragging), { message: `${label}: drag started`, timeout: 5_000 }).toBe(true)
    const start = (await readState()).boxes!
    return { leftX, y, start }
  }

  const sweepRight = async (label: string, targets: readonly Bin[], phase: string) => {
    const { leftX, y, start } = await startDrag(label)
    const holders: (Bin | null)[] = []
    const snaps: { bin: Bin; boxes: NonNullable<Awaited<ReturnType<typeof readState>>['boxes']> }[] = []
    let live = start
    for (const bin of targets) {
      await page.mouse.move(midX(start[bin]), y, { steps: 3 })
      await settleFrame()
      const st = await readState()
      holders.push(st.holder)
      live = st.boxes!
      snaps.push({ bin, boxes: live })
    }
    expect(holders, `${phase}: each bin took ${label} in turn`).toEqual([...targets])
    for (const { bin, boxes } of snaps) {
      for (const b of BINS) {
        expect(boxes[b].top, `${phase} (${bin}): ${b}.top stayed at drag-start`).toBeCloseTo(start[b].top, 0)
        expect(boxes[b].bottom, `${phase} (${bin}): ${b}.bottom stayed at drag-start`).toBeCloseTo(start[b].bottom, 0)
      }
    }
    return { leftX, y, start, live }
  }

  // (1) The point — last of four rows dragged straight right at its own y:
  //     snooze dialog (Escape), then all four bins through cancel (delete confirm dismissed)
  {
    await sweepRight('#bh_d', ['agent', 'done', 'snooze'], 'last of 4 -> snooze dialog')
    await page.mouse.up()
    const snoozeModal = page.locator('.snooze-modal')
    await expect(snoozeModal, 'straight drag to snooze opened snooze dialog').toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Escape')
    await expect(snoozeModal, 'snooze dialog closed on Escape').toBeHidden({ timeout: 10_000 })
    await expect.poll(() => readState().then(s => s.mainRows), { message: 'row returned after snooze Escape', timeout: 5_000 }).toEqual(['#bh_a', '#bh_b', '#bh_c', '#bh_d'])
    await expectHoldFree('last of 4 -> snooze dialog')
  }
  {
    const d0 = dialogs.length
    await sweepRight('#bh_d', ['agent', 'done', 'snooze', 'cancel'], 'last of 4 -> cancel')
    await page.mouse.up()
    await expect.poll(() => dialogs.length, { message: 'straight drag to cancel raised delete confirm', timeout: 5_000 }).toBe(d0 + 1)
    expect(dialogs[d0], 'delete confirm names #bh_d').toBe('confirm: Delete #bh_d?')
    await expect.poll(() => readState().then(s => s.mainRows), { message: '#bh_d returned after dismissed delete', timeout: 5_000 }).toEqual(['#bh_a', '#bh_b', '#bh_c', '#bh_d'])
    await expectHoldFree('last of 4 -> cancel dismissed')
  }

  // (2) Zoom 0.75 and 1.5: bins keep their vertical edges while last row sweeps straight right
  for (const z of ['0.75', '1.5'] as const) {
    await page.evaluate(cmd => void window._create(cmd, { command: true }), `/_zoom ${z}`)
    await expect.poll(() => readState().then(s => s.zoom), { message: `zoom ${z} applied`, timeout: 10_000 }).toBe(z)
    await mainWidget.scrollIntoViewIfNeeded()
    const { start } = await sweepRight('#bh_d', ['agent', 'done', 'snooze', 'cancel'], `zoom ${z} straight drag`)
    await page.mouse.move(Math.round(start.list.left + 20), Math.round(start.list.bottom + 15))
    await page.mouse.up()
    await expectHoldFree(`zoom ${z} refused release`)
  }
  await page.evaluate(() => void window._create('/_zoom', { command: true }))
  await expect.poll(() => readState().then(s => s.zoom), { message: 'zoom reset to 1', timeout: 10_000 }).toBe('1')
  await mainWidget.scrollIntoViewIfNeeded()

  // (3) Unchanged: first row ending in list, middle row refused release, touchcancel; hold always cleared
  {
    const { leftX, y, start } = await sweepRight('#bh_a', ['agent', 'done'], 'first row -> list drop')
    await waitIdleRows()
    let nudge = 0
    await expect
      .poll(
        async () => {
          await page.mouse.move(leftX + (++nudge % 2) * 4, y - 2)
          return (await readState()).holder
        },
        { message: 'first row returned into list before drop', timeout: 5_000 },
      )
      .toBeNull()
    await mainWidget.evaluate(w => {
      ;(window as any).__bhListEnd = null
      w.addEventListener('end', (e: any) => void ((window as any).__bhListEnd = e.to === e.from), { once: true })
    })
    await page.mouse.up()
    const st = await expectHoldFree('first row -> list drop')
    expect(await page.evaluate(() => (window as any).__bhListEnd), 'drag ended in the list').toBe(true)
    expect(st.boxes!.list.height, 'list kept 4-row height after in-list drop').toBeCloseTo(start.list.height, 0)
  }
  {
    const { live } = await sweepRight('#bh_b', ['agent', 'done', 'snooze'], 'middle row -> refused release')
    const belowY = Math.round(live.snooze.bottom + 15)
    await page.mouse.move(midX(live.snooze), belowY)
    await page.mouse.move(midX(live.agent), belowY)
    await page.mouse.up()
    await expectHoldFree('middle row refused release')
  }
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchCancel', points: { x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
    await waitIdleRows()
    const rBox = (await mainWidget.locator('.list > .list-item-container', { hasText: '#bh_d' }).boundingBox())!
    const leftX = Math.round(rBox.x + 25)
    const y = Math.round(rBox.y + rBox.height / 2)
    await touch('touchStart', [{ x: leftX, y }])
    await expect.poll(() => readState().then(s => s.chosen), { timeout: 5_000 }).toBe('#bh_d')
    await touch('touchMove', [{ x: leftX + 8, y }])
    await expect.poll(() => readState().then(s => s.dragging), { timeout: 5_000 }).toBe(true)
    const boxes = (await readState()).boxes!
    await touch('touchMove', [{ x: midX(boxes.agent), y }])
    await expect.poll(() => readState().then(s => s.kids.agent), { timeout: 5_000 }).toBe(1)
    await touch('touchCancel', [])
    await expectHoldFree('touchcancel')
  }

  // (4) Act for the remaining bins (done on last of 4, snooze 3h on last of 3, delegate on last of 2),
  //     verifying list height frees and shrinks after each removal, then sweep the 1-row list
  const cur4 = (await readState()).mainRows
  const h4 = (await readState()).boxes!.list.height
  const last4 = cur4[cur4.length - 1]!
  {
    await sweepRight(last4, ['agent', 'done'], 'last of 4 -> done')
    await page.mouse.up()
    await expect.poll(() => readState().then(s => s.mainRows.length), { message: 'done removed row', timeout: 15_000 }).toBe(3)
    const st = await expectHoldFree('last of 4 -> done')
    expect(st.boxes!.list.height, 'list shrank freely after done').toBeLessThan(h4 - 20)
    await expect.poll(() => serverText(rowIds[last4]!, BIN_HEIGHT_SECRET), { message: 'done wrote #done on server', timeout: 30_000 }).toContain('#done')
  }
  const cur3 = (await readState()).mainRows
  const h3 = (await readState()).boxes!.list.height
  const last3 = cur3[cur3.length - 1]!
  {
    await sweepRight(last3, ['agent', 'done', 'snooze'], 'last of 3 -> snooze 3h')
    await page.mouse.up()
    const snoozeModal = page.locator('.snooze-modal')
    await expect(snoozeModal, 'snooze modal opened').toBeVisible({ timeout: 10_000 })
    await snoozeModal.locator('.button', { hasText: /^3h$/ }).click()
    await expect(snoozeModal, 'snooze modal closed').toBeHidden({ timeout: 10_000 })
    await expect.poll(() => readState().then(s => s.mainRows.length), { message: 'snooze removed row', timeout: 15_000 }).toBe(2)
    const st = await expectHoldFree('last of 3 -> snooze 3h')
    expect(st.boxes!.list.height, 'list shrank freely after snooze').toBeLessThan(h3 - 20)
    await expect
      .poll(() => page.evaluate(n => (window._item(n, true) as any)?._global_store?._todoer?.snoozed ?? null, last3), { message: 'snooze time saved', timeout: 15_000 })
      .toBeGreaterThan(Date.now())
  }
  const cur2 = (await readState()).mainRows
  const h2 = (await readState()).boxes!.list.height
  const last2 = cur2[cur2.length - 1]!
  {
    await sweepRight(last2, ['agent'], 'last of 2 -> agent')
    await page.mouse.up()
    await expect.poll(async () => (await commands(BIN_HEIGHT_USER, BIN_HEIGHT_SECRET)).length, { message: 'agent wrote delegate command', timeout: 30_000 }).toBe(1)
    const cmd = (await commands(BIN_HEIGHT_USER, BIN_HEIGHT_SECRET))[0]
    expect([cmd.wrapper.item.kind, cmd.wrapper.item.task], 'delegate targets last2').toEqual(['delegate', rowIds[last2]])
    await expect.poll(() => readState().then(s => s.delegatedRows), { message: 'row moved to delegated list', timeout: 15_000 }).toEqual([last2])
    await expect.poll(() => readState().then(s => s.mainRows.length), { message: 'one row remains in main list', timeout: 15_000 }).toBe(1)
    const st = await expectHoldFree('last of 2 -> agent')
    expect(st.boxes!.list.height, 'list shrank freely to 1 row after delegation').toBeLessThan(h2 - 20)
  }
  const sole = (await readState()).mainRows[0]!
  {
    const d0 = dialogs.length
    await sweepRight(sole, ['agent', 'done', 'snooze', 'cancel'], '1-row list straight drag')
    await page.mouse.up()
    await expect.poll(() => dialogs.length, { message: '1-row cancel raised delete confirm', timeout: 5_000 }).toBe(d0 + 1)
    expect(dialogs[d0], '1-row delete confirm names sole row').toBe(`confirm: Delete ${sole}?`)
    const st = await expectHoldFree('1-row list')
    expect(st.mainRows, 'sole row intact after dismissed delete').toEqual([sole])
  }

  expect(errors, 'no console errors').toEqual([])
  expect(pageErrors, 'no page errors').toEqual([])
})

// THE FIRST VIEW'S POSITION IN HISTORY (the owner, 2026-11-17: after a launch, a todo row's click selected
// its item and scrolled to it, and the browser's Back then scrolled to the page's very top, far above the
// MindBox, instead of where the launch had left the page, just above it). The launch writes its first
// history entry before the header is on the page, so that entry recorded position 0, and only the scroll
// listener's write, 250 ms after the launch's scroll to the header, corrected it, on whichever entry was
// current by then. What a real account's launch does and a quiet lane's does not: the cache answers
// first, and the server's first revision brings a change made elsewhere, whose re-ranking pushes a second
// entry of the same empty query in between; a row's click then replaced that entry, so the first one,
// its 0 intact, was one Back away (a row's click is now the app's select, in an entry of its
// own). Since 2026-11-19 that re-ranking is written over the launch's own entry (`first` in index.svelte's
// onEditorChange: no second entry of the same query), so the first view is ONE entry, which the scroll
// listener's write reaches, and Back from the item is that entry; the first entry that holds no position is
// the one a launch with a query in the address leaves (the last phase). The row's own account holds the pinned widgets, a tall pinned item
// (the item a row names is ranked below the pinned ones, out of view from the header), one todo and one
// item rewritten behind the app while the page is closed. The launch is a returning device's (a new tab
// of the same profile), its index build stalled through the app's seam (`_initialize_stall_ms`, as the
// startup-race row of lifecycle.spec.ts does) so that the server's revision is normally received before
// the first view is laid out. The stall delays the index build and cannot fix when the server answers, and
// since 2026-11-19 the row no longer depends on it nor establishes it: the re-ranking adds no entry whether
// the revision arrives before the first position is written or after (the stall stays so that the change
// arrives around the launch, as on a real account, not seconds later). A launch with a query in the address leaves the
// same first entry behind (the query's entry is pushed before the listener's write): its Back is the
// row's last phase
// what the two launch rows below share: their account's making, a launch, and what they read off a page
// a new account with the todoer and its pinned widgets, a tall pinned item (the item a row names is ranked
// below the pinned ones, out of view from the header), an item another device changes (`<prefix>_elsewhere`)
// and, created last, one todo (`<prefix>_todo`: a rewrite of the other item then moves it above the todo, a
// change of the order); the page is closed with everything saved, and the other item's id returned
async function launchAccount(page: Page, user: TestUser, prefix: string) {
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
  await signIn(page, user)
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  // every item saved before a page goes away (the reload below, the close after it)
  const saved = () => expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 60_000 }).toBe(true)
  await saved()
  await page.reload()
  await loaded(page)
  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
  const TALL = `#_pin/${prefix}_tall\n${'a tall pinned item\n\n'.repeat(20)}`
  for (const text of [TALL, `#${prefix}_elsewhere an item another device changes`, `#${prefix}_todo\n#todo reach the item below`]) await page.evaluate(text => void window._create(text), text)
  await expect.poll(() => savedId(page, `#${prefix}_elsewhere`), { timeout: 30_000 }).toBeTruthy()
  const elsewhereId = (await savedId(page, `#${prefix}_elsewhere`))!
  await saved()
  await page.close()
  return elsewhereId
}
// a launch in a new tab of the profile
async function launch(context: BrowserContext, url: string, stall = 0) {
  const launched = await context.newPage()
  expect(await interceptMindItems(launched)).toBe(true) // the installed items' /watch requests answered
  if (stall) await launched.addInitScript(ms => void (window._initialize_stall_ms = ms), stall)
  await launched.goto(url)
  await loaded(launched)
  return launched
}
const entries = (page: Page) => page.evaluate(() => [(window as any)._history.length, (window as any)._history_index])
const box = (page: Page) => page.evaluate(() => (window as any).MindBox.get())
// the todo's row in the main list (a click at its right end, past its text, selects the item and scrolls to it)
const todoRow = (page: Page) => page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: 'reach the item below' }).locator('.list-item')

test("after a launch a todo row's click scrolls to its item, and Back returns to where the launch left the page, at the header; a launch with a query in the address writes it over its own entry and adds none; a position recorded at the page's very top is restored as recorded", async ({ page, context }) => {
  const TODO = '#e2e_launch_todo'
  const ELSEWHERE = '#e2e_launch_elsewhere'
  const elsewhereId = await launchAccount(page, LAUNCH_USER, 'e2e_launch')
  await rewriteText(elsewhereId, text => text + ', changed elsewhere', LAUNCH_SECRET)

  // (a) the launch: the change made elsewhere arrives with the server's revision and re-ranks the page
  // (whether before or after the first view's position is recorded is not established by this row, and
  // since 2026-11-19 it does not matter: the re-ranking is written over the launch's entry); the page
  // shows the header
  const launched = await launch(context, '/', 2_500)
  await expect.poll(() => launched.evaluate(name => window._item(name, true)?.text ?? null, ELSEWHERE), { timeout: 30_000 }).toContain('changed elsewhere')
  await at(launched, () => header(launched), 'the launch leaves the page at the header')
  await recorded(launched)
  // the re-ranking is written over the launch's own entry, whenever it comes (until 2026-11-19 it pushed a
  // second entry of the empty query, before the first one's position was recorded)
  expect(await entries(launched), "one entry: the re-ranking is written over the launch's own").toEqual([1, 0])
  expect(await header(launched), 'the header is below the top of the page').toBeGreaterThan(2)
  // (b) the row's click (at its right end, past its text) selects the item and scrolls to it, in an entry
  // of its own (the app's select, as a click on an item's number; the widget used to set the box,
  // which pushed from the launch's entry too: it is final); Back is the first view, at the header
  const row = todoRow(launched)
  await expect(row).toBeVisible()
  const rowBox = (await row.boundingBox())!
  await row.click({ position: { x: rowBox.width - 8, y: rowBox.height / 2 } })
  await expect.poll(() => box(launched), { timeout: 10_000 }).toBe(TODO)
  await expect.poll(async () => (await top(launched)) - (await header(launched)), { message: 'the click scrolled to the item, out of view from the header', timeout: 10_000 }).toBeGreaterThan(300)
  await recorded(launched)
  const itemTop = await top(launched)
  expect(await entries(launched), "the click's own entry: the first view is one Back away").toEqual([2, 1])
  await launched.goBack()
  await expect.poll(() => box(launched), { timeout: 10_000 }).toBe('')
  await at(launched, () => header(launched), 'Back returns to where the launch left the page')
  expect(await entries(launched)).toEqual([2, 0])
  // Forward and Back again, the first view's position recorded by now (the restore's own scroll)
  await recorded(launched)
  await launched.goForward()
  await at(launched, async () => itemTop, 'Forward returns to the item')
  await recorded(launched)
  await launched.goBack()
  await at(launched, () => header(launched), 'Back again returns to the header')
  // a position RECORDED at the page's very top is restored as recorded: the header stands for an entry
  // that recorded none, not for one that recorded 0
  await recorded(launched)
  await launched.evaluate(() => document.body.scrollTo(0, 0))
  await recorded(launched)
  expect(await top(launched)).toBe(0)
  await launched.goForward()
  await at(launched, async () => itemTop, 'Forward returns to the item')
  await recorded(launched)
  await launched.goBack()
  await at(launched, async () => 0, 'Back returns to the recorded top')
  expect(await entries(launched)).toEqual([2, 0])
  await launched.close()

  // (c) a launch with a query in the address: the page scrolls to the item it names, and the address's query
  // is written over the launch's own entry, the launch's own write as its first view is: ONE entry, of the
  // query, final (until 2026-11-19 the query's entry was pushed after the first view, which this launch never
  // showed and which Back then reached at the header: the launch wrote that entry before the header was on the
  // page, and it held no position)
  const named = await launch(context, '/' + TODO)
  await expect.poll(() => box(named), { timeout: 10_000 }).toBe(TODO + ' ')
  await expect.poll(async () => (await top(named)) - (await header(named)), { message: 'the launch scrolled to the named item', timeout: 10_000 }).toBeGreaterThan(300)
  await recorded(named)
  expect(await entries(named), "the address's query in the launch's own entry").toEqual([1, 0])
  expect(await named.evaluate(() => [history.state.index, history.state.editorText, history.state.final]), "the entry holds the address's query, final").toEqual([0, TODO + ' ', true])
})

// BACK AFTER A RELOAD AND A TODO ROW'S CLICK (the owner, 2026-11-17, on the fix the row above came with:
// after a reload, a todo row's click and Back logged "ignoring onPopState for current index", and the
// page stayed on the item). A page that a change made elsewhere had re-ranked sat on a second entry of the
// empty query, which is not final (since 2026-11-19 such a re-ranking is written over the launch's own
// entry, and the row makes its second entry by a query that names nothing, set and cleared again; the
// change then re-ranks the view in that entry): a reload keeps that entry in the browser, with its state and its index
// 1, and the row's click replaced it (the click is now the app's select, in an entry of its
// own after the kept one, and the first view's kept entry is two Backs away). A session that numbered its entries from 0 again made that entry its
// entry 0, so Back onto the first view's kept entry, index 0 too, read as the current one: the handler
// replaced it with the item's state ("inconsistent state"), ignored it, and the page stayed. The session
// continues at the kept entry's index instead, and takes an entry it does not know as the browser holds it.
// The first view is left 120 px below the header before the change arrives, so Back shows that the entry's
// own position is restored, not the header's
test("after a reload on a re-ranked first view, a todo row's click and Back return to the first view where it was left, Forward to the item, and the history handler warns of nothing", async ({ page, context }) => {
  const TODO = '#e2e_reload_todo'
  const elsewhereId = await launchAccount(page, RELOAD_USER, 'e2e_reload')
  const tab = await launch(context, '/')
  const warnings: string[] = []
  tab.on('console', msg => void (msg.type() == 'warning' && msg.text().includes('onPopState') && warnings.push(msg.text())))
  // what the page shows with what the handler logged, so that a failure names both
  const shows = (text: string, message: string) => expect.poll(async () => ({ box: await box(tab), warnings }), { message, timeout: 10_000 }).toEqual({ box: text, warnings: [] })
  await at(tab, () => header(tab), 'the launch leaves the page at the header')
  await recorded(tab)
  expect(await entries(tab), 'a quiet launch: one entry').toEqual([1, 0])
  const left = (await header(tab)) + 120
  await tab.evaluate(y => document.body.scrollTo(0, y), left)
  await recorded(tab)
  expect(await top(tab), 'the first view, left below the header').toBe(left)
  // a second entry of the first view, not final: a query that names nothing, set from the blurred box and
  // cleared again
  await userSet(tab, 'e2e_reload_nothing')
  await expect.poll(() => entries(tab), { message: 'the query that names nothing, in an entry of its own', timeout: 10_000 }).toEqual([2, 1])
  await userSet(tab, '')
  await expect.poll(() => tab.evaluate(() => [history.state.index, history.state.editorText, history.state.final]), { message: 'cleared again in the same entry', timeout: 10_000 }).toEqual([1, '', false])
  expect((await tab.evaluate(() => (window as any)._history[0].scrollPosition)) as number, "the first view's own entry holds where it was left").toBe(left)
  // the change made elsewhere re-ranks the first view, in that entry (it is not final)
  await rewriteText(elsewhereId, text => text + ', changed elsewhere', RELOAD_SECRET)
  await expect.poll(() => tab.evaluate(name => window._item(name, true)?.text ?? null, '#e2e_reload_elsewhere'), { timeout: 30_000 }).toContain('changed elsewhere')
  expect(await entries(tab), 'the re-ranking adds no entry').toEqual([2, 1])
  await recorded(tab)
  // the reload: the page starts on the entry the browser kept, at the header
  await tab.reload()
  await loaded(tab)
  await at(tab, () => header(tab), 'the reloaded page is at the header')
  await recorded(tab)
  expect(await tab.evaluate(() => [history.state.index, history.state.editorText, history.state.final]), 'the kept entry: the second one, of the empty query, not final').toEqual([1, '', false])
  // the row's click selects the item in an entry of its own (the app's select; it used to replace
  // the kept entry, which is not final). Back is the entry the page was reloaded on, at the header; Back
  // again is the first view's kept entry, where it was left
  const row = todoRow(tab)
  await expect(row).toBeVisible()
  const rowBox = (await row.boundingBox())!
  await row.click({ position: { x: rowBox.width - 8, y: rowBox.height / 2 } })
  await expect.poll(() => box(tab), { timeout: 10_000 }).toBe(TODO)
  await expect.poll(async () => (await top(tab)) - (await header(tab)), { message: 'the click scrolled to the item, out of view from the header', timeout: 10_000 }).toBeGreaterThan(300)
  await recorded(tab)
  const itemTop = await top(tab)
  await tab.goBack()
  await shows('', 'Back shows the first view')
  await at(tab, () => header(tab), 'Back returns to the entry the page was reloaded on, at the header')
  expect(await entries(tab), 'the session continued at the kept index: the item is its entry 2').toEqual([3, 1])
  await recorded(tab)
  await tab.goBack()
  await shows('', 'Back again shows the first view')
  await at(tab, async () => left, 'Back again returns to where the first view was left')
  expect(await entries(tab), "the first view's kept entry is the session's entry 0").toEqual([3, 0])
  await recorded(tab)
  await tab.goForward()
  await expect.poll(() => entries(tab), { timeout: 10_000 }).toEqual([3, 1])
  await recorded(tab)
  await tab.goForward()
  await shows(TODO, 'Forward twice shows the item')
  await at(tab, async () => itemTop, 'Forward returns to the item')
  expect(await entries(tab)).toEqual([3, 2])
})

// BACK AFTER A SIGN-OUT (review 1 of scroll_history, 2026-11-17). A free-text query stays out of the address,
// but its whole text is in its history entry, and the browser keeps that entry when the account signs out
// in the same tab: the page reloads as the anonymous notebook, and Back reaches it. A handler that took any
// state with an integer index put the account's query into the next notebook's MindBox and its list above
// the header, and handed it to that notebook's `_on_change` and `_on_search` listeners. Every entry the app
// writes names the account and the notebook it belongs to, and a state that does not name this one is
// replaced with the current state unread: the page stays as it is. The account's query is the entry before
// the one the sign-out happens on (a tag click's), so the first Back out of the visitor's own entries lands
// on it; the visitor's notebook gets a listener of its own (a visitor's item is local), heard to be live
// first
test("after a sign-out in the same tab, Back onto the account's entries keeps its query out of the next notebook (the MindBox, the list above the header, the listeners' input) and leaves the page where it is, with no link offered and nothing written there; Forward again restores the visitor's entry, and its link lands on the entry it names; a query typed on such a position starts the numbering anew", async ({ page }) => {
  const QUERY = 'switch row private words'
  const AHEAD = 'switch row words ahead'
  const CLEARED = JSON.stringify({ owner: '|anonymous|', unknown: true }) // what a position that held another notebook's entry holds
  const warnings: string[] = []
  page.on('console', msg => void (msg.type() == 'warning' && msg.text().includes('onPopState') && warnings.push(msg.text())))
  await signIn(page, SWITCH_USER)
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  // the account: a note the query finds, with a tag to click, and the tag's item; then the query, typed
  for (const text of ['#e2e_switch_tag the item of the tag', `#e2e_switch_note ${QUERY}, with #e2e_switch_tag`]) await page.evaluate(text => void window._create(text), text)
  await expect.poll(() => savedId(page, '#e2e_switch_note'), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 60_000 }).toBe(true)
  await focusMindbox(page)
  await mindbox(page).fill(QUERY)
  await expect.poll(() => page.evaluate(() => (window as any)._history[(window as any)._history_index].editorText), { timeout: 10_000 }).toBe(QUERY)
  expect(await page.evaluate(() => location.hash), 'a free-text query stays out of the address').toBe('')
  const [, queryIndex] = await entries(page)
  await expect.poll(() => page.evaluate(() => !!window._item('#e2e_switch_note')!.elem)).toBe(true)
  const noteId = await page.evaluate(() => window._item('#e2e_switch_note')!.id)
  await page.locator(`#item-${noteId} mark[title="#e2e_switch_tag"]`).click()
  await expect(mindbox(page)).toHaveValue('#e2e_switch_tag ', { timeout: 10_000 })
  expect(await entries(page), "the tag click's entry, after the query's").toEqual([queryIndex + 2, queryIndex + 1])
  expect(await page.evaluate(() => (window as any)._history[(window as any)._history_index - 1].editorText)).toBe(QUERY)
  // one entry more, a second free-text query, and Back from it: the sign-out happens with an entry of the
  // account's AHEAD as well (the visitor's launch replaces the entry it happens on, which keeps what is ahead)
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true })) // in place: the box can hold the focus already
  await expect(mindbox(page)).toBeFocused()
  await mindbox(page).fill(AHEAD)
  await expect.poll(() => page.evaluate(() => history.state?.editorText), { timeout: 10_000 }).toBe(AHEAD)
  expect(await entries(page), "the second query's entry, after the tag click's").toEqual([queryIndex + 3, queryIndex + 2])
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_switch_tag ', { timeout: 10_000 })
  await restoreDone(page)

  // the sign-out, by the header's own control: the same tab reloads as the anonymous notebook, a visitor's
  await page.locator('img.user').click()
  await expect.poll(() => page.evaluate(() => window._init_time > 0 && window._readonly === true && window._user.uid == 'anonymous').catch(() => false), { timeout: 90_000 }).toBe(true)
  await waitForApp(page)
  expect(await entries(page), "the visitor's session starts its own numbering on the entry the account left").toEqual([1, 0])
  await expect(mindbox(page)).toHaveValue('')

  // FORWARD ONTO THE ACCOUNT'S ENTRY AHEAD STOPS (the stop, the owner 2026-11-18: the browser has moved
  // before the app hears of it, so the app goes back at once to the entry the page shows; see the stop's
  // row in editor.spec.ts for Back). The `popstate` carried the account's second query; nothing of it
  // reaches the notebook, the browser is on the visitor's entry again, and the note names the way it had
  // moved. Every state a popstate brings is noted beside the app, from here on
  await page.evaluate(() => void window.addEventListener('popstate', e => void ((window as any).__popped ??= []).push(e.state?.editorText), true))
  await page.goForward()
  await expect(page.locator('.stop-note.visible'), 'the note of a stop after Forward').toHaveText('nothing to go forward to')
  expect(await page.evaluate(() => (window as any).__popped), "Forward reached the account's entry, and the browser came back to the visitor's").toEqual([AHEAD, ''])
  expect(
    await page.evaluate(query => {
      const w = window as any
      return [(document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value, history.state.index, w._history.length, w._history_index, JSON.stringify([history.state, w._history]).includes(query)]
    }, AHEAD),
    "the page stays on the visitor's first view, its entry the browser's again, the account's query nowhere"
  ).toEqual(['', 0, 1, 0, false])
  // the note is passive (no modal since 2026-11-19): it goes at the next key, which reaches the page (Shift)
  await page.keyboard.press('Shift')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve)))))
  expect(await page.locator('.stop-note.visible').count(), 'the note goes at the next key').toBe(0)
  expect(warnings, 'the handler warned of nothing').toEqual([])
  // THE REST OF THE ROW RUNS WITHOUT THE NAVIGATION API (hidden here, as in a browser that lacks it): no
  // return can be said then, and the page stays on a position that holds no entry of the notebook's, as it
  // did before the stop: what follows is that behaviour, unchanged. First, the position the stop left: what
  // it held was cleared before the browser went back
  await page.evaluate(() => void Object.defineProperty(window, 'navigation', { value: undefined, configurable: true }))
  await page.goForward()
  await expect.poll(() => page.evaluate(() => JSON.stringify(history.state)), { message: "the account's entry ahead was cleared by the stop; without the Navigation API the browser stays on it" }).toBe(CLEARED)
  await page.goBack()
  await expect.poll(() => page.evaluate(() => history.state?.index), { timeout: 10_000 }).toBe(0)
  await restoreDone(page)
  // the visitor's first view, left 120 px below the header (the position it is restored at, further down)
  const left = (await header(page)) + 120
  // (set until it holds: the scroll of the entry just restored can land after the first)
  await expect
    .poll(async () => {
      await page.evaluate(y => document.body.scrollTo(0, y), left)
      await page.waitForTimeout(150)
      return top(page)
    })
    .toBe(left)
  await recorded(page)
  expect(await top(page)).toBe(left)
  // the visitor's own listener (a visitor's item is local) and the item its tag names
  await page.evaluate(() => {
    void window._create('#e2e_switch_other an item of the visitor')
    void window._create(
      '#e2e_switch_listener #_listen names #e2e_switch_other\n```js\nfunction _on_change(text) { (window.__heard ??= []).push(text) }\nfunction _on_search(text) { (window.__heard ??= []).push(text) }\n```'
    )
  })
  await expect.poll(() => page.evaluate(() => window._exists('#e2e_switch_listener') && window._exists('#e2e_switch_other'))).toBe(true)
  // two entries after the first view's: the listener's label, typed (the listener hears it: it is live),
  // and a tag click from the listener's item
  await focusMindbox(page)
  await mindbox(page).fill('#e2e_switch_listener')
  await expect.poll(() => page.evaluate(() => ((window as any).__heard ?? []).filter((text: string) => text == '#e2e_switch_listener').length), { message: 'the listener hears a change and a search', timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
  await expect.poll(() => page.evaluate(() => !!window._item('#e2e_switch_listener')!.elem)).toBe(true)
  const listenerId = await page.evaluate(() => window._item('#e2e_switch_listener')!.id)
  await page.locator(`#item-${listenerId} mark[title="#e2e_switch_other"]`).click()
  await expect(mindbox(page)).toHaveValue('#e2e_switch_other ', { timeout: 10_000 })
  expect(await entries(page), "the visitor's three entries").toEqual([3, 2])

  // what the visitor's notebook holds of the account's query, anywhere
  const held = () =>
    page.evaluate(query => {
      const w = window as any
      return {
        box: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value.includes(query),
        list: [...document.querySelectorAll('.history-item')].some(e => (e.textContent ?? '').includes(query)),
        session: w._history.some((state: any) => String(state?.editorText).includes(query)),
        heard: (w.__heard ?? []).some((text: string) => String(text).includes(query)),
        entry: JSON.stringify(history.state).includes(query),
      }
    }, QUERY)
  const none = { box: false, list: false, session: false, heard: false, entry: false }
  const settled = () => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300))) // the listeners run from a timer
  const links = page.locator('.history-item') // the list above the header
  // the browser's state and the session's place: the index, and the position its entry there recorded
  const place = () => page.evaluate(() => [JSON.stringify(history.state), (window as any)._history_index, (window as any)._history[(window as any)._history_index].scrollPosition])
  // Back to the visitor's first view, at the position ITS ENTRY HOLDS, the typed query's link above the
  // header. That is the writer's own result, read off the session's copy: the step shows that Back restores
  // what the entry recorded, not, by a measure of its own, where the visitor left the list (the steps on the
  // rejected entry below use the row's own position). Since 2026-11-19 the first view stays ONE entry
  // through the re-ranking of the items created above (written over the launch's own entry), so it is the
  // entry on which the scrolls of the box's focus and of the typing are written (on the release of the day
  // before Back returned to `left` here; by the code that re-ranking's own entry took them: not probed).
  // The view is then put at `left` again for what follows
  const leftAt = (await page.evaluate(() => (window as any)._history[0].scrollPosition)) as number
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('#e2e_switch_listener')
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
  await at(page, async () => leftAt, "Back to the visitor's first view, at the position its entry holds")
  await recorded(page)
  await expect
    .poll(async () => {
      await page.evaluate(y => document.body.scrollTo(0, y), left)
      await page.waitForTimeout(150)
      return top(page)
    })
    .toBe(left)
  await recorded(page)
  await expect(links).toHaveText(['#e2e_switch_listener'])
  expect(await page.evaluate(() => (window as any).__popped ?? []), "no entry of the account's yet").not.toContain(QUERY)

  // Back onto the entry of the account's query: nothing of it reaches the notebook, the page stays, the
  // position is cleared and holds no entry of the visitor's, and no link is offered from it
  await page.goBack()
  await expect.poll(() => page.evaluate(() => (window as any).__popped.at(-1)), { message: "Back reached the entry of the account's query", timeout: 10_000 }).toBe(QUERY)
  await settled()
  expect(await held(), "the account's query is nowhere in the visitor's notebook, nor left in the browser's entry").toEqual(none)
  await expect(mindbox(page), 'the page stayed as it was').toHaveValue('')
  await at(page, async () => left, 'the page stayed where it was')
  expect(await place(), "cleared, and not stamped with the visitor's entry").toEqual([CLEARED, 0, left])
  await expect(links, 'no link from a position whose distance to the entries is unknown').toHaveCount(0)
  // a scroll there writes nothing: neither the position nor the session's entry takes the scrolled position
  await page.evaluate(y => document.body.scrollTo(0, y), left + 200)
  await settled()
  await expect.poll(() => page.evaluate(() => (window as any)._history_update_pending), { message: "the scroll listener's write has run" }).toBe(false)
  expect(await place(), 'a suppressed write leaves the position and the session\'s copy as they were').toEqual([CLEARED, 0, left])
  // once more, onto the account's entry before that one, and Forward again onto the cleared position
  await page.goBack()
  await settled()
  expect(await held()).toEqual(none)
  expect(await place()).toEqual([CLEARED, 0, left])
  await page.goForward()
  await settled()
  expect(await place(), 'the cleared position again').toEqual([CLEARED, 0, left])
  await expect(links).toHaveCount(0)

  // Forward onto the visitor's first view: an entry the session holds, restored where it was left (not where
  // the page was scrolled meanwhile), its link back above the header and one entry ahead
  await page.goForward()
  await expect.poll(() => page.evaluate(() => history.state?.index), { timeout: 10_000 }).toBe(0)
  await expect(mindbox(page)).toHaveValue('')
  await at(page, async () => left, "Forward onto the visitor's first view restores it where it was left")
  await restoreDone(page)
  expect(await entries(page)).toEqual([3, 0])
  await expect(links).toHaveText(['#e2e_switch_listener'])
  await links.first().click()
  await expect(mindbox(page), 'the link lands on the entry it names').toHaveValue('#e2e_switch_listener')
  expect(await page.evaluate(() => [history.state.index, (window as any)._history_index])).toEqual([1, 1])

  // a query typed ON the cleared position is a new entry there and starts the numbering anew: how far the
  // position is from the visitor's earlier entries is not known, and the browser drops what lay ahead of it
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
  await restoreDone(page)
  await page.goBack()
  await settled()
  expect((await place())[0]).toBe(CLEARED)
  const run = await page.evaluate(() => (window as any)._history[0].run)
  await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true })) // in place: the box can hold the focus already
  await expect(mindbox(page)).toBeFocused()
  await mindbox(page).fill('typed on the cleared position')
  await expect.poll(() => page.evaluate(() => history.state?.editorText), { timeout: 10_000 }).toBe('typed on the cleared position')
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
  expect(await entries(page), 'one entry held, numbered from 0 again').toEqual([1, 0])
  expect(await page.evaluate(() => [history.state.index, typeof history.state.run]), 'the first entry of a new run').toEqual([0, 'number'])
  expect(await page.evaluate(() => history.state.run), 'a new run').not.toBe(run)
  await page.goBack()
  await settled()
  expect((await place())[0], 'Back from it: the cleared position').toBe(CLEARED)
  await expect(mindbox(page), 'the page stays').toHaveValue('typed on the cleared position')
  await expect(links).toHaveCount(0)
  await page.goForward()
  await expect.poll(() => page.evaluate(() => history.state?.index), { timeout: 10_000 }).toBe(0)
  await expect(mindbox(page)).toHaveValue('typed on the cleared position')
  expect(await entries(page)).toEqual([1, 0])
  expect(await held()).toEqual(none)
  expect(warnings, 'the handler warned of nothing').toEqual([])
})

// AN OPTION-RUN RELEASES THE RECORD THAT RECEIVED ITS HOLD (review 2 of the running ring's
// follow-ups, 2026-11-19). An Option-click on a parent's Run button runs the parent's runnable
// dependencies first; the Option-run takes one counted running reference of each at its start and
// releases it when that dependency's run ends, or when the loop ends before it. A dependency can
// leave the page and come back under the same id while the loop waits (on a shared page, its key
// removed and restored from another tab: the removal takes the record out of the page, the
// addition makes a new one). The record then at that id is not the one the run holds, and another
// run can hold it: released by its id, the run's cleanup took THAT run's reference (the new record
// held at a count of 1 and half a ring ended at 0 and clear, and the other run's own release then
// logged `attempted running=false when already false`). A record that left the page is now a
// missing dependency, whose lookup has always stopped the loop: the new record is not run, and
// neither is the parent. The anonymous notebook, as a visitor: the parent and its first dependency
// are local items of the row's, the first one's run held open by the row (its input returns a
// promise of the row's, which the Option-run awaits: no `#_async`, which names a docs item of the
// corpus by its alias and would be a dependency of its own), and the queued dependency is a
// document of the anonymous account that the row writes, deletes and writes again behind the app,
// so that the page holds it under the document's id (a local item keeps the tab's own id). The queued
// dependency is the parent's root (its label `#e2e_optrun2`, the parent's `#e2e_optrun2/parent`), so
// the query that names the parent shows it as context, the new record too (a dependency alone is
// not shown). Every run records its item
test('an Option-run releases the record that received its hold, and not a new record under the same id', async ({ page }) => {
  const QUEUED = 'e2e-optrun2-queued' // the document's id, which the page's record of it takes
  const QUEUED_DOC = { user: 'anonymous', time: Date.now(), attr: null, text: '#e2e_optrun2 the dependency that leaves the page and comes back\n```js_input\n;(window.__optrun2 ??= []).push(_this.id)\n```' }
  const released: string[] = []
  page.on('console', message => void (message.type() == 'error' && message.text().includes('attempted running=false') && released.push(message.text())))
  // the raw record under an id (undefined without one), whether an item is on the page, and what its ring shows
  const raw = (id: string) =>
    page.evaluate(
      id => (found => found && { running: found.running, saving: !!found.saving, runnable: !!found.runnable, deps: [...found.deps], original: !!found.__e2e_original })((window as any).__items.find((item: any) => item.id == id)),
      id,
    )
  const shown = (id: string) => page.evaluate(id => !!document.querySelector(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${id}"]`), id)
  const ring = (id: string) =>
    page.evaluate(
      id => (mark => (mark ? [mark.title, mark.classList.contains('filled'), mark.style.getPropertyValue('--running-mark-fill'), getComputedStyle(mark, '::before').animationName != 'none'] : null))(document.getElementById('super-container-' + id)?.querySelector('.item-menu .running-mark') as HTMLElement | null),
      id,
    )
  const ran = () => page.evaluate(() => (window as any).__optrun2 ?? [])
  try {
    await loadAnonymous(page)
    await firestore().collection('items').doc(QUEUED).set(QUEUED_DOC)
    await expect.poll(async () => !!(await raw(QUEUED)), { message: 'the page holds the document under its id', timeout: 30_000 }).toBe(true)
    const [parent, first] = await page.evaluate(async () => {
      const made = async (text: string) => ((await (window as any)._create(text)) as { id: string }).id
      const first = await made('#e2e_optrun2_first the first dependency of an Option-run, whose run waits for the row\n```js_input\n;(window.__optrun2 ??= []).push(_this.id)\nreturn window.__optrun2_hold\n```')
      const parent = await made('#e2e_optrun2/parent #_e2e_optrun2_first #_e2e_optrun2 their parent\n```js_input\n;(window.__optrun2 ??= []).push(_this.id)\n```')
      location.hash = '#e2e_optrun2/parent'
      return [parent, first]
    })
    await expect
      .poll(
        async () => {
          const [up, held, queued] = [await raw(parent), await raw(first), await raw(QUEUED)]
          return [up?.deps, up?.runnable, held?.runnable, queued?.runnable, [up, held, queued].map(found => found?.running), [up, held, queued].some(found => found?.saving), await shown(parent), await shown(QUEUED)]
        },
        { message: 'the premise: the parent depends on the first and then the queued one, all are runnable, none runs or is being saved, the parent and the queued one are on the page', timeout: 30_000 },
      )
      .toEqual([[first, QUEUED], true, true, true, [0, 0, 0], false, true, true])
    // the Option-run, its first dependency held open by the row
    await page.evaluate(() => {
      const w = window as any
      w.__optrun2 = []
      w.__optrun2_hold = new Promise(resolve => (w.__optrun2_release = resolve))
    })
    await page.locator(`.column:not(.hidden) .container[data-item-id="${parent}"] .item-menu > .run`).click({ modifiers: ['Alt'] })
    await expect.poll(async () => [await ran(), (await raw(QUEUED))?.running], { message: 'the first dependency\'s run has begun and waits; the queued one is held by the Option-run', timeout: 15_000 }).toEqual([[first], 1])
    // while it waits, the queued dependency leaves the page and comes back under its id: a NEW record, which the row holds at 50%
    await page.evaluate(id => void ((window as any).__items.find((item: any) => item.id == id).__e2e_original = true), QUEUED)
    await firestore().collection('items').doc(QUEUED).delete()
    await expect.poll(() => raw(QUEUED), { message: 'deleted: the page holds no record under the id', timeout: 30_000 }).toBeUndefined()
    await firestore().collection('items').doc(QUEUED).set(QUEUED_DOC)
    await expect.poll(async () => [...(found => (found ? [found.running, found.original] : []))(await raw(QUEUED)), await shown(QUEUED)], { message: 'written again: a new record under the same id, which no run holds, on the page', timeout: 30_000 }).toEqual([0, false, true])
    await page.evaluate(id => {
      const item = (window as any)._item(id)
      item.running = true
      item.status = 'held by another run'
      item.progress = 0.5
    }, QUEUED)
    const HELD = ['held by another run', true, '50.000%', false]
    await expect.poll(async () => [(await raw(QUEUED))?.running, await ring(QUEUED)], { message: 'the new record, held by the row: half a ring', timeout: 30_000 }).toEqual([1, HELD])
    // the first dependency's run ends, and the Option-run with it: the new record keeps the row's reference and its half ring
    await page.evaluate(() => (window as any).__optrun2_release())
    await expect.poll(async () => (await raw(parent))?.running, { message: 'the Option-run is over: the parent\'s own reference is released', timeout: 15_000 }).toBe(0)
    await expect.poll(async () => [(await raw(QUEUED))?.running, await ring(QUEUED)], { message: 'the Option-run released the record it held, and not the new one: the row\'s reference and its half ring are kept', timeout: 15_000 }).toEqual([1, HELD])
    expect([await ran(), (await raw(first))?.running], 'the queued dependency had left the page, as a missing one: neither it nor the parent ran, and the first one\'s reference is released').toEqual([[first], 0])
    // the row releases its own reference of the new record: no count, no ring, and no release of a reference that was not held
    await page.evaluate(id => void ((window as any)._item(id).running = false), QUEUED)
    await expect.poll(async () => [(await raw(QUEUED))?.running, await ring(QUEUED)], { message: 'the row\'s own release: no count, no ring', timeout: 15_000 }).toEqual([0, null])
    expect(released, 'no release of a reference that was not held').toEqual([])
  } finally {
    await firestore().collection('items').doc(QUEUED).delete()
  }
})

// WAITING ROWS AND BELLS (vault design notes/design/mind_task_agents.md 2.8, 2026-11-23): a chat
// whose last turn is a bridge reply gets a row with a `reply` bell (cleared by the bell's click
// without touching the chat's text, persisting across a reload); such a row dropped on the snooze
// bin, a todo's bin, goes back with a word and nothing written; once the chat is made a todo (the
// tag typed after its name), its row shows the start of its first user turn and selecting its row
// (including a second click) marks that stretch on the item without opening an editor, so tapping
// the item itself opens the editor with that stretch selected (the chat is shaped as one the bridge created: an
// inert body with the same words stands before the turn); a todo's own
// bell follows `surfaced`, clears on click across a reload, and rings again at the next count; a
// delegated todo's check-in rings `checkin` and sends one non-sticky `[checkin]` notification under
// `/notify on checkin`.
test('waiting reply rows, a chat-todo question and its selection, todo bells, and checkin notifications', async ({ page }) => {
  const rowDialogs: string[] = []
  page.on('dialog', dialog => {
    rowDialogs.push(dialog.message())
    void dialog.accept()
  })
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
  await signIn(page, WAITS_USER)
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  const saved = () => expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)
  const FOOTER = "<<agent('vault/default · run ab12cd34 · 1s')>>"
  const FOOTER2 = "<<agent('vault/default · run ef56ab78 · 2s')>>"
  const CLEAR_KEY = "1|'vault/default · run ab12cd34 · 1s'"
  const CLEAR_KEY2 = "1|'vault/default · run ef56ab78 · 2s'"
  // a chat with a reply and a stamped item from BEFORE the baselines begin in the account
  const CHAT_OLD = `#waits_old/0 #_agent/vault\n<<user>> an old question\n${FOOTER}\n<!--inert-->\nThe old answer.\n<!--/inert-->`
  const PRE_ITEM = '#waits_pre\nWritten before items_base existed.'
  await page.evaluate(text => void window._create(text), CHAT_OLD)
  await page.evaluate(text => void window._create(text), PRE_ITEM)
  await expect.poll(() => savedId(page, '#waits_old/0'), { message: 'the old chat saved', timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => savedId(page, '#waits_pre'), { message: 'the pre-baseline item saved', timeout: 30_000 }).toBeTruthy()
  const chatOldId = (await savedId(page, '#waits_old/0'))!
  const preItemId = (await savedId(page, '#waits_pre'))!
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await saved()
  const todoerId = (await savedId(page, '#todoer'))!
  const hashOf = (text: string) => page.evaluate(t => (window as any)._hash_64_fnv1a(t) as string, text)
  const preStampAt = Date.now() - 60_000
  const preStampHash = await hashOf(PRE_ITEM)
  const todoerStoreDoc0 = (await storeDocId(`global_store_${todoerId}`, WAITS_USER, WAITS_SECRET)) ?? 'e2e-waits-store-todoer'
  await writeStore(
    todoerStoreDoc0,
    `global_store_${todoerId}`,
    { _agent: { wrote: { [preItemId]: { by: 'claude', at: preStampAt, hash: preStampHash } } } },
    WAITS_USER,
    WAITS_SECRET,
  )
  await page.reload()
  await loaded(page)
  await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
  await page.evaluate(() => void window._create('#todo waits baseline'))
  await saved()
  await expect
    .poll(async () => {
      const store = await serverStore(`global_store_${todoerId}`, WAITS_USER, WAITS_SECRET)
      return [store?.rows_since > 0, Object.keys(store?.rows_base ?? { none: 0 }), !!store?.bells_base, store?.items_base ?? null]
    }, { message: 'the todoer writes its baselines on the server: the time, a mark of the old chat\'s reply, the bells\' counts, the pre-baseline write stamp', timeout: 60_000 })
    .toEqual([true, [String(chatOldId)], true, { [preItemId]: preStampAt }])

  const main = page.locator('.todoer-widget').first()
  const delegated = page.locator('.todoer-widget').nth(1)

  // 0. a reply and an agent write stamp from before the list began never become rows: not when the
  // chat is selected, not after an unrelated edit of the chat, not after a reload (the app moves an
  // item's time at each; review 0 of the thread notify_list); a replacement reply on it is a new one
  const oldRow = main.locator('.list-item-container[data-waits="reply"]', { hasText: '#waits_old/0' })
  const preRow = main.locator('.list-item-container[data-waits="item"]', { hasText: '#waits_pre' })
  const seenOld = () => page.evaluate(id => (window._item('#todoer') as any)?.store?.reply_seen?.[window._item('id:' + id, true)?.id ?? '']?.footer ?? null, chatOldId)
  await expect.poll(seenOld, { message: 'this tab holds the old chat\'s reply', timeout: 30_000 }).toBe("'vault/default · run ab12cd34 · 1s'")
  await expect(oldRow, 'a reply from before the list began has no row').toHaveCount(0)
  await expect
    .poll(() => page.evaluate(id => (window._item('id:' + id, true) as any)?.hash ?? null, preItemId), {
      message: 'the pre-baseline item holds its stamped hash',
      timeout: 15_000,
    })
    .toBe(preStampHash)
  await expect(preRow, 'a stamp that stood before the baseline shows nothing').toHaveCount(0)
  await page.evaluate(() => void (window as any).MindBox.set('#waits_old/0'))
  await expect
    .poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#waits_old/0', true)?.id), { message: 'the old chat is selected', timeout: 15_000 })
    .toBe(true)
  await page.evaluate(text => void window._item('#waits_old/0', true)!.write(text, ''), CHAT_OLD + '\na note added later')
  await saved()
  await page.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
  await expect(oldRow, 'selected and edited, the old chat still has no row').toHaveCount(0)
  await page.evaluate(() => void (window as any).MindBox.set(''))
  await page.reload()
  await loaded(page)
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both widgets mounted after the old chat\'s reload', timeout: 30_000 }).toBe(2)
  await expect.poll(seenOld, { message: 'the reloaded tab holds the old chat\'s reply', timeout: 30_000 }).toBe("'vault/default · run ab12cd34 · 1s'")
  await expect(oldRow, 'after a reload the old chat still has no row').toHaveCount(0)
  await expect
    .poll(
      () =>
        page.evaluate(id => {
          const it = window._item('id:' + id, true) as any
          const gs = (window._item('#todoer') as any)?._global_store
          const stamp = gs?._agent?.wrote?.[id]
          return [it?.hash ?? null, gs?.items_base?.[id] ?? null, stamp?.at ?? null, stamp?.hash ?? null]
        }, preItemId),
      { message: 'the reloaded tab holds the pre-baseline item hash, items_base entry, and retained stamp', timeout: 15_000 },
    )
    .toEqual([preStampHash, preStampAt, preStampAt, preStampHash])
  await expect(preRow, 'after a reload the pre-baseline item stamp still has no row').toHaveCount(0)
  await page.evaluate(text => void window._item('#waits_old/0', true)!.write(text, ''), CHAT_OLD.replace(FOOTER, FOOTER2))
  await expect(oldRow, 'a replacement reply on the old chat is a new one: it has a row').toHaveCount(1, { timeout: 30_000 })
  await saved()

  // 1. a reply's row and its clear
  const CHAT_A = `#waits_a/0 #_agent/vault\n<<user>> what now?\n${FOOTER}\n<!--inert-->\nThe answer, see [the plan](https://example.com/plan) at https://example.com/x. [[docs/Meeting notes|the guide]]\n<!--/inert-->`
  await page.evaluate(text => void window._create(text), CHAT_A)
  await expect.poll(() => savedId(page, '#waits_a/0'), { message: 'first chat saved', timeout: 30_000 }).toBeTruthy()
  const chatAId = (await savedId(page, '#waits_a/0'))!
  const replyRowA = main.locator('.list-item-container[data-waits="reply"]', { hasText: '#waits_a/0' })
  await expect(replyRowA, 'a chat whose last turn is a bridge reply has a row in the main list').toHaveCount(1, { timeout: 30_000 })
  await expect(replyRowA.locator('mark.waits'), 'the reply row shows a bell saying reply').toHaveText('reply')
  await expect(replyRowA.locator('.list-item'), 'the reply\'s line is drawn as written').toContainText('see [the plan](https://example.com/plan) at https://example.com/x.')
  await expect(replyRowA.locator('a'), 'nothing in a reply\'s line becomes a link in the list').toHaveCount(0)
  // the box names the chat while no row is marked: its row is marked as a todo's is (the owner's
  // report of 2026-11-24: only a todo's name rendered the list again, so a reply's row stayed
  // unmarked until something else rendered it)
  await page.evaluate(() => void (window as any).MindBox.set(''))
  await expect(main.locator('.list-item-container.selected'), 'the premise: no row is marked').toHaveCount(0)
  await page.evaluate(() => void (window as any).MindBox.set('#waits_a/0'))
  await expect(replyRowA, 'the box names the chat: its reply row is marked').toHaveClass(/(^| )selected( |$)/, { timeout: 5_000 })
  await page.evaluate(() => void (window as any).MindBox.set(''))
  await expect(main.locator('.list-item-container.selected'), 'the box names nothing again: no row is marked').toHaveCount(0)
  // with wiki links configured, a verbatim wiki reference in the same reply row becomes an
  // app-built anchor while markdown and bare urls stay text; a real locator click (with a
  // one-shot guard against the protocol navigation) stops bubbling without selecting the row and
  // keeps the browser default
  const wikiConfig = { url: 'x-e2e://host/file' }
  expect(
    await page.evaluate(cfg => (window as any)._set_wiki_links(cfg), wikiConfig),
    'wiki links config accepted',
  ).toEqual(wikiConfig)
  try {
    const wikiAnchor = replyRowA.locator('a[data-wiki-link]')
    await expect(wikiAnchor, 'the reply row renders one wiki-link anchor').toHaveCount(1, { timeout: 15_000 })
    await expect(replyRowA.locator('a'), 'only the wiki link becomes an anchor; markdown link and url stay text').toHaveCount(1)
    await expect(wikiAnchor, 'the wiki anchor shows the alias text').toHaveText('the guide')
    expect(
      await wikiAnchor.evaluate(el => ({
        href: el.getAttribute('href'),
        title: el.getAttribute('title'),
        target: el.getAttribute('target'),
        rel: el.getAttribute('rel'),
        onclickAttr: el.getAttribute('onclick'),
      })),
      'the wiki anchor carries the expected href and title with no target, rel, or inline onclick',
    ).toEqual({
      href: 'x-e2e://host/file?path=docs%2FMeeting%20notes',
      title: 'docs/Meeting notes',
      target: null,
      rel: null,
      onclickAttr: null,
    })
    await main.scrollIntoViewIfNeeded()
    await wikiAnchor.evaluate(el => {
      ;(window as any).__e2e_wiki_click = null
      el.addEventListener(
        'click',
        e => {
          ;(window as any).__e2e_wiki_click = {
            stopped: e.cancelBubble,
            defaultPrevented: e.defaultPrevented,
          }
          e.preventDefault()
        },
        { once: true },
      )
    })
    await wikiAnchor.click()
    expect(
      await page.evaluate(() => {
        const res = (window as any).__e2e_wiki_click
        delete (window as any).__e2e_wiki_click
        return res
      }),
      'clicking the wiki anchor stops bubbling and keeps the browser default',
    ).toEqual({ stopped: true, defaultPrevented: false })
    expect(await page.evaluate(() => (window as any).MindBox.get().trim()), 'clicking the wiki anchor does not select the chat').toBe('')
    await expect(replyRowA, 'clicking the wiki anchor does not mark the row selected').not.toHaveClass(/(^| )selected( |$)/)
  } finally {
    await page.evaluate(() => void (window as any)._set_wiki_links(null))
  }
  await expect(replyRowA.locator('a'), 'clearing the wiki-links setting returns the reply row to text').toHaveCount(0, { timeout: 15_000 })
  await main.scrollIntoViewIfNeeded()
  await replyRowA.locator('mark.waits').click()
  await expect(replyRowA, "the bell's click removes the reply row").toHaveCount(0, { timeout: 15_000 })
  await expect
    .poll(async () => (await serverStore(`global_store_${chatAId}`, WAITS_USER, WAITS_SECRET))?._todoer?.cleared ?? null, {
      message: "the bell's click records the clear in the chat's own store",
      timeout: 30_000,
    })
    .toEqual([CLEAR_KEY])
  expect(await serverText(chatAId, WAITS_SECRET), "clearing a reply leaves the chat's text unchanged").toBe(CHAT_A)
  await saved()
  await page.reload()
  await loaded(page)
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both widgets mounted after first reload', timeout: 30_000 }).toBe(2)
  await expect(main.locator('.list-item-container', { hasText: 'waits baseline' }), 'baseline todo rendered after first reload').toHaveCount(1, { timeout: 30_000 })
  await expect
    .poll(() => page.evaluate(id => !!(window._item('#todoer') as any)?.store?.reply_seen?.[id] && !(window._item('#todoer') as any)?.store?.loading, chatAId), {
      message: 'reloaded tab indexed the cleared chat reply',
      timeout: 30_000,
    })
    .toBe(true)
  expect(
    await page.evaluate(id => {
      const todoer = window._item('#todoer') as any
      const chat = window._item('id:' + id, true) as any
      return [todoer.store.reply_seen[chat.id].last, chat._global_store?._todoer?.cleared ?? null]
    }, chatAId),
    'the reloaded tab holds the chat\'s reply as its last turn, and the clear'
  ).toEqual([true, [CLEAR_KEY]])
  await expect(oldRow, 'after the reload the reply that was not cleared has its row').toHaveCount(1, { timeout: 30_000 })
  await expect(replyRowA, 'after a reload the cleared reply row stays away').toHaveCount(0)
  // a clear made on another device takes a mounted row away, with no reload
  const oldStoreDoc = (await storeDocId(`global_store_${chatOldId}`, WAITS_USER, WAITS_SECRET)) ?? 'e2e-waits-store-old'
  await writeStore(oldStoreDoc, `global_store_${chatOldId}`, { _todoer: { cleared: [CLEAR_KEY2] } }, WAITS_USER, WAITS_SECRET)
  await expect(oldRow, 'a clear written by another device takes the mounted row away').toHaveCount(0, { timeout: 30_000 })

  // 2. a todo's bin: a real drag of a second reply row onto the snooze bin puts it back, with a word and nothing written
  const QUESTION = 'what is the answer to the long question asked here\nand its second line'
  // shaped as a child chat the bridge created (the header, the creating run's attribution, its
  // inert body), whose body holds the question's own words BEFORE the owner's turn (review 1 of
  // the thread notify_list)
  const CHAT_B = `#waits_b/0 #_agent/vault\n<<agent('vault/default · run cd34ef56 · 3s')>>\n<!--inert-->\n${QUESTION}\n<!--/inert-->\n<<user>> ${QUESTION}\n${FOOTER}\n<!--inert-->\nThe answer for waits_b.\n<!--/inert-->`
  await page.evaluate(text => void window._create(text), CHAT_B)
  await expect.poll(() => savedId(page, '#waits_b/0'), { message: 'second chat saved', timeout: 30_000 }).toBeTruthy()
  const chatBId = (await savedId(page, '#waits_b/0'))!
  const replyRowB = main.locator('.list-item-container[data-waits="reply"]', { hasText: '#waits_b/0' })
  await expect(replyRowB, 'the second chat reply has a row in the main list').toHaveCount(1, { timeout: 30_000 })
  await saved()
  let dragging = false
  for (let attempt = 0; attempt < 5 && !dragging; attempt++) {
    await main.scrollIntoViewIfNeeded()
    const row = (await replyRowB.boundingBox())!
    await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(200)
    await page.mouse.move(row.x + row.width / 2 + 6, row.y + row.height / 2 + 5, { steps: 5 })
    dragging = /dragging/.test((await main.getAttribute('class')) ?? '')
    if (!dragging) {
      await page.mouse.up()
      await page.waitForTimeout(500)
    }
  }
  expect(dragging, 'the reply row entered its dragging state').toBe(true)
  const snoozeBin = (await main.locator('.snooze.bin').boundingBox())!
  await page.mouse.move(snoozeBin.x + snoozeBin.width / 2, snoozeBin.y + snoozeBin.height / 2, { steps: 20 })
  await page.waitForTimeout(200)
  await page.mouse.up()
  await expect
    .poll(() => rowDialogs.filter(message => message == 'cannot snooze #waits_b/0: not a #todo item').length, { message: 'a reply row dropped on the snooze bin is refused with a word', timeout: 10_000 })
    .toBe(1)
  await expect(page.locator('.snooze-modal'), 'no snooze dialog opens for a reply row').toBeHidden()
  await expect(replyRowB, 'the reply row is back in the main list').toHaveCount(1, { timeout: 15_000 })
  expect(await serverText(chatBId, WAITS_SECRET), "the refused drop leaves the chat's text unchanged").toBe(CHAT_B)
  expect((await serverStore(`global_store_${chatBId}`, WAITS_USER, WAITS_SECRET))?._todoer ?? null, 'and writes nothing into its store').toBeNull()

  // 3. the question: the chat made a todo by hand (the tag after its name); its row's text, selecting and
  // marking the question stretch on two row clicks without opening an editor, then tapping the item to edit
  await page.evaluate(text => void window._item('#waits_b/0', true)!.write(text, ''), CHAT_B.replace('#waits_b/0 ', '#waits_b/0 #todo '))
  await saved()
  const questionRow = main.locator('.list-item-container', { hasText: '#waits_b/0' })
  await expect(questionRow, 'the chat-todo has a row in the main list').toHaveCount(1, { timeout: 30_000 })
  await expect
    .poll(async () => (await questionRow.locator('.list-item').innerText()).replace(/\u200e/g, '').replace(/\s+/g, ' ').trim(), {
      message: 'the chat-todo row shows the start of its first user turn after its name',
      timeout: 15_000,
    })
    .toBe(`#waits_b/0 #todo ${QUESTION.replace(/\s+/g, ' ')}`)
  const questionMark = () =>
    page.evaluate(() => {
      const item = window._item('#waits_b/0', true)
      const target = document.querySelector('.container.target')
      const raw = target?.getAttribute('data-selection') ?? ''
      if (!raw) return null
      const [start, end] = raw.split(',').map(Number)
      if (!item || !target || target.getAttribute('data-item-id') !== item.id || !Number.isFinite(start) || !Number.isFinite(end)) return null
      return [item.text.slice(start, end), item.text.slice(0, start).split('\n').at(-1)]
    })
  const questionInBand = () =>
    page.evaluate(() => {
      const scroller = ((window as any)._scroller?.() as HTMLElement | null) ?? document.body
      const sup = document.querySelector('.column:not(.hidden) .super-container.target') as HTMLElement | null
      const vh = visualViewport?.height ?? window.innerHeight
      return !!sup && sup.offsetTop >= scroller.scrollTop && sup.offsetTop <= scroller.scrollTop + vh - 200
    })
  await main.scrollIntoViewIfNeeded()
  const qItem = questionRow.locator('.list-item')
  const qBox1 = (await qItem.boundingBox())!
  await qItem.click({ position: { x: qBox1.width - 12, y: qBox1.height / 2 } })
  await expect
    .poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#waits_b/0', true)?.id), {
      message: "the chat-todo row's first click selects the item",
      timeout: 15_000,
    })
    .toBe(true)
  // isolate click two: await click one's delayed mark and scroll (plus DOM settlement), then clear the
  // mark so click two must write a fresh mark rather than reusing click one's
  await expect
    .poll(questionMark, { message: "the chat-todo row's first click marks the question range", timeout: 15_000 })
    .toEqual([QUESTION, '<<user>> '])
  await expect
    .poll(questionInBand, { message: "the chat-todo row's first click scrolls the target into view", timeout: 15_000 })
    .toBe(true)
  await page.evaluate(() => (window as any)._update_dom?.())
  await page.waitForTimeout(400) // settle past the drag-release click guard
  await page.evaluate(() => document.querySelector('.container.target')?.removeAttribute('data-selection'))
  expect(await questionMark(), 'cleared click one question mark before click two').toBeNull()
  await main.scrollIntoViewIfNeeded()
  const qBox2 = (await qItem.boundingBox())!
  await qItem.click({ position: { x: qBox2.width - 12, y: qBox2.height / 2 } })
  // a second click on the chat-todo row never opens the editor; it writes a fresh mark for the TURN's
  // stretch on the closed item (the delimiter right before it, not the inert body above the turn)
  await expect
    .poll(questionMark, { message: "the chat-todo row's second click writes a fresh question mark where its turn holds it", timeout: 15_000 })
    .toEqual([QUESTION, '<<user>> '])
  await page.evaluate(() => (window as any)._update_dom?.())
  expect(await page.locator('.container.target textarea').count(), "the chat-todo row's second click opens no editor").toBe(0)
  expect(await page.locator('.container.editing').count(), "the chat-todo row's second click opens no item editor").toBe(0)
  // tapping the item ITSELF still opens the app's editor with that marked question stretch selected
  await page.locator('.column:not(.hidden) .container.target .item').click({ position: { x: 12, y: 12 } })
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const area = document.querySelector('.container.target textarea') as HTMLTextAreaElement | null
          if (!area) return null
          const clean = (text: string) => text.replace(/\u200b/g, '')
          return [clean(area.value.slice(area.selectionStart, area.selectionEnd)), clean(area.value.slice(0, area.selectionStart)).split('\n').at(-1)]
        }),
      { message: 'tapping the chat-todo item itself opens the editor with the marked question selected', timeout: 15_000 },
    )
    .toEqual([QUESTION, '<<user>> '])
  await page.keyboard.press('Escape')
  await expect(page.locator('.container.target textarea'), 'Escape closes the chat-todo editor').toHaveCount(0, { timeout: 10_000 })
  await page.evaluate(() => void (window as any).MindBox.set(''))

  // 4. a todo's bell: projection surfaced=1 rings question, click clears across reload, surfaced=2 rings again
  await page.evaluate(() => void window._create('#waits_t/0 #todo ask me something'))
  await expect.poll(() => savedId(page, '#waits_t/0'), { message: 'bell todo saved', timeout: 30_000 }).toBeTruthy()
  const todoId = (await savedId(page, '#waits_t/0'))!
  const state = (held: string, reason: string, surfaced: number, rev = surfaced + 1) => ({ held, reason, epoch: 1, rev, surfaced, updated: Date.now() })
  const todoStoreDoc = (await storeDocId(`global_store_${todoId}`, WAITS_USER, WAITS_SECRET)) ?? 'e2e-waits-store-t'
  await writeStore(todoStoreDoc, `global_store_${todoId}`, { _agent: { state: state('owner', 'question', 1) } }, WAITS_USER, WAITS_SECRET)
  const bellRow = main.locator('.list-item-container', { hasText: 'ask me something' })
  await expect(bellRow.locator('mark.waits'), 'a todo with surfaced=1 (owner question) shows a bell saying question').toHaveText('question', { timeout: 30_000 })
  await main.scrollIntoViewIfNeeded()
  await bellRow.locator('mark.waits').click()
  await expect(bellRow.locator('mark.waits'), "the bell's click removes the todo's bell").toHaveCount(0, { timeout: 15_000 })
  await expect(bellRow, "clearing a todo's bell keeps its row").toHaveCount(1)
  await expect
    .poll(async () => (await serverStore(`global_store_${todoId}`, WAITS_USER, WAITS_SECRET))?._todoer?.bell ?? null, {
      message: "the todo's store holds the cleared bell count",
      timeout: 30_000,
    })
    .toBe(1)
  await saved()
  await page.reload()
  await loaded(page)
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both widgets mounted after second reload', timeout: 30_000 }).toBe(2)
  await expect(bellRow, 'the todo row stays listed after a reload').toHaveCount(1, { timeout: 30_000 })
  await expect
    .poll(() => page.evaluate(id => (store => [store?._agent?.state?.surfaced ?? null, store?._todoer?.bell ?? null])((window._item('id:' + id, true) as any)?._global_store), todoId), {
      message: 'the reloaded tab holds the count the todo came up at and its clear',
      timeout: 30_000,
    })
    .toEqual([1, 1])
  await page.evaluate(() => (window._item('#todoer') as any).eval('_rerender_todoer_widgets()'))
  await expect(bellRow.locator('mark.waits'), 'after a reload the cleared todo has no bell').toHaveCount(0)
  const kept = ((await serverStore(`global_store_${todoId}`, WAITS_USER, WAITS_SECRET)) ?? {})._todoer ?? {}
  const todoStoreDoc2 = (await storeDocId(`global_store_${todoId}`, WAITS_USER, WAITS_SECRET)) ?? todoStoreDoc
  await writeStore(todoStoreDoc2, `global_store_${todoId}`, { _todoer: kept, _agent: { state: state('owner', 'blocked', 2) } }, WAITS_USER, WAITS_SECRET)
  await expect(bellRow.locator('mark.waits'), 'raising the surfaced count to two rings the todo bell again').toHaveText('blocked', { timeout: 30_000 })

  // 5. a check-in: /notify on checkin, delegated todo surfaced 0 -> 1 rings checkin and notifies once (non-sticky); same count later does not
  await page.evaluate(() => {
    const shown: any[] = ((window as any).__notified = [])
    class Recorder {
      static permission = 'default'
      static async requestPermission() {
        Recorder.permission = 'granted'
        return 'granted'
      }
      closed = false
      onclick: (() => void) | null = null
      constructor(public title: string, public options: any) {
        shown.push(this)
      }
      close() {
        this.closed = true
      }
    }
    ;(window as any).Notification = Recorder
  })
  expect(await command(page, '/notify on checkin'), '/notify on checkin succeeds').toBeNull()
  await expect
    .poll(() => rowDialogs.at(-1) ?? '', { message: '/notify on checkin enables checkin with granted permission', timeout: 10_000 })
    .toMatch(/on for .*checkin.*this device: granted/)
  await page.evaluate(() => void window._create('#waits_d/0 #todo do the delegated work'))
  await expect.poll(() => savedId(page, '#waits_d/0'), { message: 'delegated todo saved', timeout: 30_000 }).toBeTruthy()
  const workId = (await savedId(page, '#waits_d/0'))!
  const workStoreDoc = (await storeDocId(`global_store_${workId}`, WAITS_USER, WAITS_SECRET)) ?? 'e2e-waits-store-d'
  await writeStore(workStoreDoc, `global_store_${workId}`, { _agent: { state: state('agent', 'delegated', 0, 1) } }, WAITS_USER, WAITS_SECRET)
  const workRow = delegated.locator('.list-item-container', { hasText: 'do the delegated work' })
  await expect(workRow, 'the agent-held todo is listed in the delegated widget').toHaveCount(1, { timeout: 30_000 })
  await expect
    .poll(() => page.evaluate(id => (window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? null, workId), {
      message: 'the notifier recorded the delegated todo at surfaced=0',
      timeout: 30_000,
    })
    .toBe('agent:delegated:1:0|delegated')
  const notified = () => page.evaluate(() => ((window as any).__notified as any[]).map(n => ({ title: n.title, requireInteraction: n.options.requireInteraction })))
  expect(await notified(), 'no notification before the check-in').toEqual([])
  await writeStore(workStoreDoc, `global_store_${workId}`, { _agent: { state: state('agent', 'delegated', 1, 2) } }, WAITS_USER, WAITS_SECRET)
  await expect(workRow.locator('mark.waits'), 'a check-in shows a bell saying checkin in the delegated list').toHaveText('checkin', { timeout: 30_000 })
  await expect
    .poll(notified, { message: 'a check-in gives one non-sticky [checkin] notification', timeout: 30_000 })
    .toEqual([{ title: '[checkin] do the delegated work', requireInteraction: false }])
  // a later change with the SAME count that changes what the notifier records of the todo (its
  // epoch): once the notifier has recorded it, no second notification stands
  await writeStore(workStoreDoc, `global_store_${workId}`, { _agent: { state: { ...state('agent', 'delegated', 1, 9), epoch: 2 } } }, WAITS_USER, WAITS_SECRET)
  await expect
    .poll(() => page.evaluate(id => (window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? null, workId), {
      message: 'the notifier recorded the later change with the same count',
      timeout: 30_000,
    })
    .toBe('agent:delegated:2:1|delegated')
  expect(await notified(), 'a later projection change with the same count gives no second notification').toHaveLength(1)
  await expect(workRow.locator('mark.waits'), 'after a later projection change with the same count the checkin bell stays').toHaveText('checkin')

  // 6. /notify test <name>: unknown item is refused (alert + command kept); known item arms one
  //    5000 ms timer and shows nothing at once; releasing that held timer shows the sample card
  //    with the item's tag and data, and clicking it selects the item (literal 4999/5000 ms
  //    delay is pinned in external/mind.items/tests/todoer_test.js)
  const notifiedTest = () =>
    page.evaluate(() =>
      ((window as any).__notified as any[]).map(n => ({
        title: n.title,
        tag: n.options.tag,
        body: n.options.body,
        data: n.options.data,
        closed: n.closed,
      })),
    )
  await page.evaluate(() => void ((window as any).__notified.length = 0))
  const dlgBeforeUnknown = rowDialogs.length
  expect(await command(page, '/notify test #waits_missing'), 'unknown item command returned to box').toBeNull()
  await expect.poll(() => page.evaluate(() => (window as any).MindBox.get()), { message: 'unknown item keeps the command in the box', timeout: 10_000 }).toBe('/notify test #waits_missing')
  expect(rowDialogs.slice(dlgBeforeUnknown), 'unknown item alerts').toEqual(['/notify: no item is named #waits_missing'])
  await userSet(page, '')
  await page.evaluate(() => {
    const w = window as any
    const held: { id: number; ms: number; cb: (...args: unknown[]) => void; args: unknown[] }[] = (w.__rk_held = [])
    const origSet = (w.__rk_origSet = window.setTimeout)
    const origClear = (w.__rk_origClear = window.clearTimeout)
    let nextId = 1 << 30
    ;(window as any).setTimeout = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      ms == 5000 ? (held.push({ id: ++nextId, ms, cb, args }), nextId) : origSet(cb, ms, ...args)
    ;(window as any).clearTimeout = (id?: number) => {
      const i = held.findIndex(h => h.id == id)
      i >= 0 ? held.splice(i, 1) : origClear(id)
    }
  })
  try {
    expect(await command(page, '/notify test #waits_t/0'), '/notify test <name> command accepted').toBeNull()
    expect(await notifiedTest(), '/notify test <name> shows nothing at once').toEqual([])
    expect(await page.evaluate(() => (window as any).__rk_held.map((h: any) => h.ms)), '/notify test <name> arms one 5000 ms timer').toEqual([5000])
    await page.evaluate(() => {
      const w = window as any
      if (w.__rk_origSet) window.setTimeout = w.__rk_origSet
      if (w.__rk_origClear) window.clearTimeout = w.__rk_origClear
      delete w.__rk_origSet
      delete w.__rk_origClear
      for (const h of w.__rk_held.splice(0)) h.cb(...h.args)
    })
  } finally {
    await page.evaluate(() => {
      const w = window as any
      if (w.__rk_origSet) window.setTimeout = w.__rk_origSet
      if (w.__rk_origClear) window.clearTimeout = w.__rk_origClear
      delete w.__rk_origSet
      delete w.__rk_origClear
      delete w.__rk_held
    })
  }
  await expect
    .poll(() => notifiedTest().then(n => n.length), { message: '/notify test <name> shows one notification when its timer fires', timeout: 10_000 })
    .toBe(1)
  expect(await notifiedTest(), '/notify test <name> carries the item tag and data').toEqual([
    {
      title: '[blocked] ask me something',
      tag: `todoer:${todoId}`,
      body: '#waits_t/0',
      data: { source: 'todoer', item: todoId },
      closed: false,
    },
  ])
  await page.evaluate(() => (window as any).__notified[0].onclick())
  await expect
    .poll(() => page.evaluate(() => (window as any).MindBox.get().trim()), { message: 'clicking the test notification selects the item', timeout: 10_000 })
    .toBe('#waits_t/0')
  expect((await notifiedTest())[0]!.closed, 'clicked test notification is closed').toBe(true)

  // 7. agent-written item rows: a stamp in #todoer's store (`_agent.wrote`, mind_item.py shape)
  //    shows an `item` bell row in the main list even with `/notify` off, `b` clears it without
  //    touching item text, a second stamp brings it back, and a user edit removes the row
  expect(await command(page, '/notify off'), '/notify off succeeds before item-row step').toBeNull()
  await expect
    .poll(() => rowDialogs.at(-1) ?? '', { message: '/notify off reports notifications off', timeout: 10_000 })
    .toBe('notifications: off')
  await expect
    .poll(async () => (await serverStore(`global_store_${todoerId}`, WAITS_USER, WAITS_SECRET))?.notify ?? null, {
      message: '/notify off persisted on the server before stamping',
      timeout: 30_000,
    })
    .toBeNull()
  await page.evaluate(() => void ((window as any).__notified.length = 0))
  const ITEM_TEXT = '#waits_item\n<!-- hidden comment -->\nAgent wrote this note.\nSecond line.'
  await page.evaluate(text => void window._create(text), ITEM_TEXT)
  await expect.poll(() => savedId(page, '#waits_item'), { message: 'agent-written item saved', timeout: 30_000 }).toBeTruthy()
  const agentItemId = (await savedId(page, '#waits_item'))!
  await saved()
  const stampItem = async (itemId: string, text: string, at: number, author = 'claude') => {
    const current = (await serverStore(`global_store_${todoerId}`, WAITS_USER, WAITS_SECRET)) ?? {}
    const docId = (await storeDocId(`global_store_${todoerId}`, WAITS_USER, WAITS_SECRET)) ?? todoerStoreDoc0
    const prevWrote = current._agent?.wrote && typeof current._agent.wrote == 'object' ? current._agent.wrote : {}
    await writeStore(
      docId,
      `global_store_${todoerId}`,
      {
        ...current,
        _agent: {
          ...(current._agent ?? {}),
          wrote: { ...prevWrote, [itemId]: { by: author, at, hash: await hashOf(text) } },
        },
      },
      WAITS_USER,
      WAITS_SECRET,
    )
  }
  const itemHash1 = await hashOf(ITEM_TEXT)
  const stampAt1 = Date.now()
  await stampItem(agentItemId, ITEM_TEXT, stampAt1)
  const itemRow = main.locator('.list-item-container[data-waits="item"]', { hasText: '#waits_item' })
  await expect(itemRow, 'an item stamped as an agent write gets a row in the main list with /notify off').toHaveCount(1, { timeout: 30_000 })
  expect(await notified(), 'no desktop notification fires for the stamped item while /notify is off').toEqual([])
  await expect(itemRow.locator('mark.waits'), 'the agent-written item row shows a bell saying item').toHaveText('item')
  await expect
    .poll(async () => (await itemRow.locator('.list-item').innerText()).replace(/\s+/g, ' ').trim(), {
      message: 'the item row shows its bell, name, and first visible line without comments or second line',
      timeout: 10_000,
    })
    .toBe('item #waits_item Agent wrote this note.')
  await main.scrollIntoViewIfNeeded()
  const itemCell = itemRow.locator('.list-item')
  const itemBox = (await itemCell.boundingBox())!
  await page.mouse.click(itemBox.x + itemBox.width - 12, itemBox.y + itemBox.height / 2)
  await expect(itemRow, 'clicking the item row selects it').toHaveClass(/(^| )selected( |$)/, { timeout: 10_000 })
  const shortcutSnap = await page.evaluate(() => {
    const row = document.querySelector('.todoer-widget .list-item-container[data-waits="item"].selected')
    const active = ((window as any)._shortcuts?.todoer ?? [])
      .filter((e: any) => e.active())
      .map((e: any) => `${e.keys}:${e.does}`)
    return {
      hasPrev: !!row?.previousElementSibling?.getAttribute('data-id'),
      hasNext: !!row?.nextElementSibling?.getAttribute('data-id'),
      active,
    }
  })
  expect(shortcutSnap.hasPrev || shortcutSnap.hasNext, 'the selected item row has a neighbor in the main list').toBe(true)
  // (the walk of j and k goes round at its ends: with a neighbor on either side both keys are active)
  expect(
    shortcutSnap.active,
    'shortcuts menu lists navigation, b:clear the bell, h:show last change, and z:turn on do not disturb for a selected saved item row',
  ).toEqual(['j:the next row', 'k:the previous row', 'b:clear the bell', 'h:show last change', 'z:turn on do not disturb'])
  const stripButtons = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.todoer-bin-buttons > button')].map(b => [
        b.className.split(/\s+/)[0],
        b.getAttribute('title'),
      ]),
    )
  const historyPageErrors: string[] = []
  const onHistoryPageError = (err: Error) => void historyPageErrors.push(err.message)
  page.on('pageerror', onHistoryPageError)
  await expect
    .poll(stripButtons, { message: 'without #pusher, item row strip holds up, down, bell, history, and dnd', timeout: 5_000 })
    .toEqual([
      ['up', 'Previous row (k; Shift+k in other window)'],
      ['down', 'Next row (j; Shift+j in other window)'],
      ['bell', 'Clear the notification (b)'],
      ['history', 'Show last change (h)'],
      ['dnd', 'Do not disturb (z)'],
    ])
  // Install real #pusher (without reloading, so init_pusher does not run or prompt offline):
  // toggle works without a destination (no store created, no GitHub link in header), then writing
  // dest to #pusher's Firestore store adds the GitHub history link to the in-place header live
  expect(await install(page, 'pusher'), '/_install pusher').toBeNull()
  await expect.poll(() => savedId(page, '#pusher'), { message: '#pusher saved', timeout: 30_000 }).toBeTruthy()
  const pusherId = (await savedId(page, '#pusher'))!
  await saved()
  await page.evaluate(() => {
    const w = window as any
    w.__origWindowOpen = window.open
    w.__openedHistory = []
    window.open = ((url?: string | URL) => {
      w.__openedHistory.push(String(url ?? ''))
      return null
    }) as typeof window.open
    ;(document.activeElement as HTMLElement | null)?.blur?.()
  })
  try {
    expect(await stripButtons(), '#pusher without destination still offers history toggle button').toEqual([
      ['up', 'Previous row (k; Shift+k in other window)'],
      ['down', 'Next row (j; Shift+j in other window)'],
      ['bell', 'Clear the notification (b)'],
      ['history', 'Show last change (h)'],
      ['dnd', 'Do not disturb (z)'],
    ])
    await page.keyboard.press('h')
    await expect(page.locator('.last-change-view'), 'h turns on in-place change view without pusher dest').toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.last-change-view .lc-github'), 'no GitHub link while #pusher has no destination').toHaveCount(0)
    expect(
      await page.evaluate(() => (window as any).__openedHistory),
      'h opens no window while #pusher has no destination',
    ).toEqual([])
    expect(
      await serverStore(`global_store_${pusherId}`, WAITS_USER, WAITS_SECRET),
      'checking #pusher for history creates no store on the server',
    ).toBeNull()

    // Leave the change view OPEN while #pusher's destination arrives: its header acquires the exact GitHub link live
    const expectedHistoryUrl = `https://github.com/e2e-owner/e2e-repo/commits/master/items/${agentItemId}.md`
    const pusherStoreDoc = (await storeDocId(`global_store_${pusherId}`, WAITS_USER, WAITS_SECRET)) ?? 'e2e-waits-store-pusher'
    await writeStore(
      pusherStoreDoc,
      `global_store_${pusherId}`,
      { dest: 'e2e-owner/e2e-repo' },
      WAITS_USER,
      WAITS_SECRET,
    )
    await expect(
      page.locator('.last-change-view .lc-github'),
      'open change view header acquires exact GitHub link when #pusher destination arrives',
    ).toHaveAttribute('href', expectedHistoryUrl, { timeout: 30_000 })
    const activeOpen = await page.evaluate(() =>
      ((window as any)._shortcuts?.todoer ?? []).filter((e: any) => e.active()).map((e: any) => `${e.keys}:${e.does}`),
    )
    expect(activeOpen, 'shortcuts menu activates h:hide last change and Shift+h while view is open').toEqual([
      'j:the next row',
      'k:the previous row',
      'b:clear the bell',
      'h:hide last change',
      'Shift+h:open item history',
      'z:turn on do not disturb',
    ])
    // Click history button to toggle off and back on, verifying MindBox, row, bell, and no window.open
    await page.locator('.todoer-bin-buttons > button.history').click()
    await expect(page.locator('.last-change-view'), 'clicking history button turns toggle off').toHaveCount(0, { timeout: 5_000 })
    const activeWithPusher = await page.evaluate(() =>
      ((window as any)._shortcuts?.todoer ?? []).filter((e: any) => e.active()).map((e: any) => `${e.keys}:${e.does}`),
    )
    expect(activeWithPusher, 'shortcuts menu activates h:show last change and Shift+h alongside j, k, b, z').toEqual([
      'j:the next row',
      'k:the previous row',
      'b:clear the bell',
      'h:show last change',
      'Shift+h:open item history',
      'z:turn on do not disturb',
    ])
    await page.locator('.todoer-bin-buttons > button.history').click()
    await expect(page.locator('.last-change-view .lc-github'), 'clicking history button shows GitHub link in view header').toHaveAttribute(
      'href',
      expectedHistoryUrl,
      { timeout: 10_000 },
    )
    expect(
      await page.evaluate(() => [...(window as any).__openedHistory]),
      'clicking history button opens no window itself',
    ).toEqual([])
    expect(
      await page.evaluate(() => (window as any).MindBox.get().trim()),
      'clicking history button leaves MindBox unchanged',
    ).toBe('#waits_item')
    await expect(itemRow, 'clicking history button leaves the item row standing').toHaveCount(1)
    await expect(itemRow.locator('mark.waits'), 'clicking history button leaves the item bell intact').toHaveText('item')

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('h')
    await expect(page.locator('.last-change-view'), 'h switches toggle off').toHaveCount(0, { timeout: 5_000 })
    await page.keyboard.press('h')
    await expect(page.locator('.last-change-view .lc-github'), 'pressing h again restores view header link to pusher commit-history URL').toHaveAttribute(
      'href',
      expectedHistoryUrl,
      { timeout: 10_000 },
    )
    expect(
      await page.evaluate(() => [...(window as any).__openedHistory]),
      'pressing h opens no window itself',
    ).toEqual([])
    expect(
      await page.evaluate(() => (window as any).MindBox.get().trim()),
      'pressing h leaves MindBox unchanged',
    ).toBe('#waits_item')
    await expect(itemRow, 'pressing h leaves the item row standing').toHaveCount(1)
    await expect(itemRow.locator('mark.waits'), 'pressing h leaves the item bell intact').toHaveText('item')
    await page.keyboard.press('h')
    await expect(page.locator('.last-change-view'), 'turn toggle back off before clearing bell').toHaveCount(0, { timeout: 5_000 })
    expect(
      (await serverStore(`global_store_${agentItemId}`, WAITS_USER, WAITS_SECRET))?._todoer?.cleared_items ?? null,
      'history button and h do not clear the item stamp',
    ).toBeNull()
    expect(historyPageErrors, 'no pageerror during history button and h stretch').toEqual([])
  } finally {
    page.off('pageerror', onHistoryPageError)
    await page.evaluate(() => {
      const w = window as any
      if (w.__origWindowOpen) window.open = w.__origWindowOpen
      delete w.__origWindowOpen
      delete w.__openedHistory
    })
  }
  await page.keyboard.press('b')
  await expect(itemRow, 'b clears the agent-written item row').toHaveCount(0, { timeout: 15_000 })
  await expect
    .poll(async () => (await serverStore(`global_store_${agentItemId}`, WAITS_USER, WAITS_SECRET))?._todoer?.cleared_items ?? null, {
      message: 'clearing with b records the kinded stamp key in the item store cleared_items field',
      timeout: 30_000,
    })
    .toEqual([`item|${stampAt1}|${itemHash1}`])
  expect(await serverText(agentItemId, WAITS_SECRET), 'clearing an item row with b leaves the item text unchanged').toBe(ITEM_TEXT)

  const ITEM_TEXT2 = '#waits_item\nAgent revised this note.\nSecond line.'
  await rewriteText(agentItemId, () => ITEM_TEXT2, WAITS_SECRET)
  const stampAt2 = stampAt1 + 1000
  await stampItem(agentItemId, ITEM_TEXT2, stampAt2)
  await expect(itemRow, 'a second stamp shows the agent-written item row again').toHaveCount(1, { timeout: 30_000 })
  await expect
    .poll(async () => (await itemRow.locator('.list-item').innerText()).replace(/\s+/g, ' ').trim(), {
      message: 'the row updates to the revised first visible line',
      timeout: 10_000,
    })
    .toBe('item #waits_item Agent revised this note.')

  await page.evaluate(() => void (window as any).MindBox.set('#waits_item'))
  await expect
    .poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#waits_item', true)?.id), {
      message: '#waits_item is the target item',
      timeout: 15_000,
    })
    .toBe(true)
  const targetArea = page.locator('.container.target textarea')
  await page.locator('.container.target .item').getByText('Agent revised this note.').click()
  await expect(targetArea, 'clicking the item opens its editor').toBeVisible({ timeout: 10_000 })
  await targetArea.fill(ITEM_TEXT2 + '\nOwner reviewed it.')
  await targetArea.press('Shift+Enter')
  await expect(targetArea, 'Shift+Enter saves and closes the editor').toHaveCount(0, { timeout: 15_000 })
  await expect(itemRow, 'editing the item by the user takes the waiting row away').toHaveCount(0, { timeout: 15_000 })
  await saved()
})

// DEPARTED ROWS FORGET THEIR SAVED PLACE (2026-12-06): dragging a waiting reply row into the
// middle and clearing it drops its id from the saved order, so a new reply enters at the top in
// both windows; completing a middle todo and making it a todo again enters at the top in both too.
test('a cleared waiting reply and a completed todo leave the saved order and return at the top, in a second window too', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 700 }, deviceScaleFactor: 1, hasTouch: false })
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
  const a = await context.newPage()
  watch(a, 'A')
  const allSaved = (p: Page) =>
    expect.poll(() => p.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)
  const mainRowNames = (p: Page) =>
    p.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const mainWidget = (p: Page) => p.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget').first()

  try {
    expect(await interceptMindItems(a), 'mind.items local checkout required').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, ORDER_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    await allSaved(a)
    const todoerId = (await savedId(a, '#todoer'))!
    await a.reload()
    await loaded(a)
    errors.length = 0
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await allSaved(a)
    await expect
      .poll(async () => {
        const store = await serverStore(`global_store_${todoerId}`, ORDER_USER, ORDER_SECRET)
        return [store?.rows_since > 0, !!store?.bells_base, !!store?.items_base]
      }, { message: 'todoer baselines written on server', timeout: 60_000 })
      .toEqual([true, true, true])

    const FOOTER1 = "<<agent('vault/default · run aa11bb22 · 1s')>>"
    const FOOTER2 = "<<agent('vault/default · run cc33dd44 · 2s')>>"
    const CHAT_TEXT = `#ord_chat/0 #_agent/vault\n<<user>> first question\n${FOOTER1}\n<!--inert-->\nFirst answer.\n<!--/inert-->`
    await a.evaluate(() => {
      window._create('#done completed items')
      window._create('#ord_1\n#todo first order todo')
      window._create('#ord_2\n#todo second order todo')
      window._create('#ord_3\n#todo third order todo')
    })
    await a.evaluate(text => void window._create(text), CHAT_TEXT)
    await allSaved(a)
    const ord1Id = (await savedId(a, '#ord_1'))!
    const ord2Id = (await savedId(a, '#ord_2'))!
    const ord3Id = (await savedId(a, '#ord_3'))!
    const chatId = (await savedId(a, '#ord_chat/0'))!
    const pinId = (await a.evaluate(() => {
      const container = document.querySelector('.todoer-widget')?.closest('[data-item-id]')
      return window._item('id:' + container?.getAttribute('data-item-id'), true)?.saved_id ?? null
    }))!
    const PIN = `global_store_${pinId}`
    const pinOrder = async () => ((await serverStore(PIN, ORDER_USER, ORDER_SECRET))?._todoer?.['#todo'] ?? '') as string

    await expect.poll(async () => (await mainRowNames(a)).length, { message: 'all four rows drawn in window A', timeout: 30_000 }).toBe(4)
    await expect
      .poll(async () => (await pinOrder()).split(',').filter(Boolean).sort(), { message: 'all four saved ids persisted in main order', timeout: 30_000 })
      .toEqual([ord1Id, ord2Id, ord3Id, chatId].sort())

    // Open a second window B on the same account and wait for it to show the same four rows
    const b = await context.newPage()
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await expect.poll(async () => mainRowNames(b), { message: 'window B shows the same four rows as window A', timeout: 30_000 }).toEqual(await mainRowNames(a))

    // 1. Drag #ord_chat/0 from top into the middle of window A's main list and wait for both windows & server
    await a.bringToFront()
    const mainA = mainWidget(a)
    const chatRowA = mainA.locator('.list-item-container[data-waits="reply"]', { hasText: '#ord_chat/0' })
    const initialA = await mainRowNames(a)
    expect(initialA[0], 'new waiting reply starts at top before drag').toBe('#ord_chat/0')
    let chatMidIdx = 0
    for (let attempt = 0; attempt < 5 && !(chatMidIdx > 0 && chatMidIdx < 3); attempt++) {
      await mainA.scrollIntoViewIfNeeded()
      const fromBox = (await chatRowA.locator('.list-item').boundingBox())!
      const rows = mainA.locator('.list .list-item-container')
      const targetBox = (await rows.nth(2).locator('.list-item').boundingBox())!
      await a.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2)
      await a.mouse.down()
      await a.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2 + 10, { steps: 4 })
      await a.waitForTimeout(100)
      await a.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height * 0.8, { steps: 15 })
      await a.waitForTimeout(250)
      await a.mouse.up()
      await a.waitForTimeout(200)
      chatMidIdx = (await mainRowNames(a)).indexOf('#ord_chat/0')
    }
    expect(chatMidIdx > 0 && chatMidIdx < 3, `drag placed #ord_chat/0 in the middle (index ${chatMidIdx})`).toBe(true)
    const draggedNames = await mainRowNames(a)
    const nameToId: Record<string, string> = { '#ord_1': ord1Id, '#ord_2': ord2Id, '#ord_3': ord3Id, '#ord_chat/0': chatId }
    const expectedDraggedOrder = draggedNames.map(n => nameToId[n!]).join(',')
    await expect.poll(pinOrder, { message: 'dragged middle order saved on server', timeout: 30_000 }).toBe(expectedDraggedOrder)
    await expect.poll(() => mainRowNames(b), { message: 'window B shows dragged order with reply in the middle', timeout: 30_000 }).toEqual(draggedNames)

    // Synchronized reload of window A with welcome held by _launch_fragment_gate:
    // the pre-welcome save runs against the confirmed corpus while reply_seen is still unset
    // (the waiting reply is not drawn yet) and must not drop chatId; once welcome is released,
    // #ord_chat/0 returns at its dragged middle place and the saved order stays intact in both windows.
    const withoutChat = draggedNames.filter(n => n != '#ord_chat/0')
    await allSaved(a)
    await a.addInitScript(() => void ((window as any)._launch_fragment_gate = new Promise<void>(resolve => void ((window as any)._release_launch_fragment = resolve))))
    await a.reload()
    await loaded(a)
    await expect.poll(() => mainRowNames(a), { message: 'pre-welcome draw omits waiting reply while gate holds welcome', timeout: 30_000 }).toEqual(withoutChat)
    await expect
      .poll(
        () =>
          a.evaluate(pid => {
            const w = window as any
            if (!w._server_confirmed || !w._server_current) return false
            const pin = w.__items?.find((it: any) => it.savedId === pid)
            if (!pin) return false
            if (w.__items.some((it: any) => Object.keys(it.tasks ?? {}).some(k => k.startsWith('save.')))) return false
            return Boolean(pin.store?._todoer?.was?.['#todo'])
          }, pinId),
        { message: 'pre-welcome save ran and retired while welcome was held', timeout: 15_000 },
      )
      .toBe(true)
    expect(await a.evaluate(() => Boolean((window as any)._item('#todoer', true)?.store?.reply_seen)), 'welcome still held: reply_seen unset').toBe(false)
    expect(await pinOrder(), 'pre-welcome save preserved waiting reply id on server').toBe(expectedDraggedOrder)
    await a.evaluate(() => (window as any)._release_launch_fragment())
    await expect.poll(() => mainRowNames(a), { message: 'post-welcome draw restores waiting reply in the middle', timeout: 30_000 }).toEqual(draggedNames)
    await expect
      .poll(
        () =>
          a.evaluate(
            ([pid, cid]) => {
              const w = window as any
              const pin = w.__items?.find((it: any) => it.savedId === pid)
              if (!pin) return false
              if (w.__items.some((it: any) => Object.keys(it.tasks ?? {}).some(k => k.startsWith('save.')))) return false
              return Boolean(pin.store?._todoer?.was?.['#todo']?.has(cid))
            },
            [pinId, chatId] as const,
          ),
        { message: 'post-welcome save ran and recorded waiting reply in saved membership', timeout: 15_000 },
      )
      .toBe(true)
    expect(await pinOrder(), 'post-welcome save preserved dragged middle order on server').toBe(expectedDraggedOrder)
    await expect.poll(() => mainRowNames(b), { message: 'window B still shows dragged middle order after reload', timeout: 15_000 }).toEqual(draggedNames)

    // Clear the reply's bell in window A -> row leaves both windows and chatId leaves the saved order
    const bellA = chatRowA.locator('mark.waits')
    await bellA.scrollIntoViewIfNeeded()
    await bellA.click()
    await expect.poll(() => mainRowNames(a), { message: 'cleared reply row leaves window A', timeout: 15_000 }).toEqual(withoutChat)
    await expect.poll(() => mainRowNames(b), { message: 'cleared reply row leaves window B', timeout: 30_000 }).toEqual(withoutChat)
    const expectedAfterClear = withoutChat.map(n => nameToId[n!]).join(',')
    await expect.poll(pinOrder, { message: 'cleared reply id is dropped from saved order on server', timeout: 15_000 }).toBe(expectedAfterClear)

    // A new reply arrives on #ord_chat/0 -> enters at the TOP in both windows and in saved order
    await rewriteText(chatId, text => `${text}\n<<user>> second question\n${FOOTER2}\n<!--inert-->\nSecond answer.\n<!--/inert-->`, ORDER_SECRET)
    const expectedAfterNewReply = ['#ord_chat/0', ...withoutChat]
    await expect.poll(() => mainRowNames(a), { message: 'new reply returns at the top in window A', timeout: 30_000 }).toEqual(expectedAfterNewReply)
    await expect.poll(() => mainRowNames(b), { message: 'new reply returns at the top in window B', timeout: 30_000 }).toEqual(expectedAfterNewReply)
    await expect
      .poll(pinOrder, { message: 'saved order records returning reply at the top', timeout: 30_000 })
      .toBe(expectedAfterNewReply.map(n => nameToId[n!]).join(','))

    // 2. Todo case: pick the todo standing in the middle (index 2 of 4), mark it done, then make it #todo again -> top in both windows
    const midTodoName = expectedAfterNewReply[2]!
    const midTodoId = nameToId[midTodoName]!
    const midRowA = mainA.locator('.list-item-container', { hasText: midTodoName })
    const midItemA = midRowA.locator('.list-item')
    await midItemA.scrollIntoViewIfNeeded()
    const midBox = (await midItemA.boundingBox())!
    await midItemA.click({ position: { x: midBox.width - 12, y: midBox.height / 2 } })
    await expect
      .poll(() => a.evaluate(name => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item(name, true)?.id, midTodoName), {
        message: 'middle todo selected in window A',
        timeout: 15_000,
      })
      .toBe(true)
    await expect
      .poll(() => a.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-selection') ?? ''), {
        message: 'todo line data-selection applied before pressing d',
        timeout: 5_000,
      })
      .toBeTruthy()
    await a.keyboard.press('d')
    const withoutMidTodo = expectedAfterNewReply.filter(n => n != midTodoName)
    await expect.poll(() => mainRowNames(a), { message: 'completed todo leaves window A', timeout: 15_000 }).toEqual(withoutMidTodo)
    await expect.poll(() => mainRowNames(b), { message: 'completed todo leaves window B', timeout: 30_000 }).toEqual(withoutMidTodo)
    await expect
      .poll(pinOrder, { message: 'completed todo id is dropped from saved order on server', timeout: 15_000 })
      .toBe(withoutMidTodo.map(n => nameToId[n!]).join(','))

    await rewriteText(midTodoId, text => text.replace('#done', '#todo'), ORDER_SECRET)
    const expectedAfterReTodo = [midTodoName, ...withoutMidTodo]
    await expect.poll(() => mainRowNames(a), { message: 're-opened todo returns at the top in window A', timeout: 30_000 }).toEqual(expectedAfterReTodo)
    await expect.poll(() => mainRowNames(b), { message: 're-opened todo returns at the top in window B', timeout: 30_000 }).toEqual(expectedAfterReTodo)
    await expect
      .poll(pinOrder, { message: 'saved order records returning todo at the top', timeout: 30_000 })
      .toBe(expectedAfterReTodo.map(n => nameToId[n!]).join(','))

    expect(pageErrors, 'no page errors').toEqual([])
    expect(errors, 'no console errors').toEqual([])
    expect(rowDialogs, 'no unexpected dialogs').toEqual([])
  } finally {
    await context.close()
  }
})


type SwNotifyDiagCard = { tag: string; timestamp: number | null; title: string; item: unknown; source: unknown; requireInteraction: boolean }
type SwNotifyDiagEvent = {
  recvMs: number
  phase: string
  kind: string
  page?: string
  doc?: string
  sw?: string
  srcMs?: number
  srcEpochMs?: number
  swOrigin?: number | null
  detail?: Record<string, unknown>
}
type SwNotifyDiagQuery = {
  phase: string
  op: 'getNotifications' | 'dispatchClick'
  tag: string | null
  sw: string
  startedAt: number
  endedAt: number
  ok: boolean
  hooked?: boolean
  workerOrigin?: number | null
  count?: number
  dispatched?: boolean
  cards?: SwNotifyDiagCard[]
  error?: string
}
type SwNotifyHookStatus = {
  sw: string
  url: string
  state: 'pending' | 'installed' | 'failed'
  startedAt: number
  endedAt: number | null
  error: string | null
}
type SwNotifyBudget<T> =
  | { ok: true; value: T; startedAt: number; endedAt: number }
  | { ok: false; timedOut: boolean; error: string; startedAt: number; endedAt: number }

const SW_DIAG_PREFIX = '__SW_NOTIFY_DIAG__ '
const SW_DIAG_MAX_EVENTS = 400
const SW_DIAG_MAX_QUERIES = 120
const SW_DIAG_PROBE_BUDGET_MS = 2_000

// File-local recorder for the service-worker notification rows (`swBrowser` contexts): captures actual lists inside existing
// SW evaluations (zero extra pre-reload reads), tracks show/fallback outcomes, document/controller/worker identity, sampled
// account/left state + cross-tab relay-key storage events, relay clear send/receipt, click/close/notificationclose, dialogs,
// and minimal pagehide. On the first failure, bounds optional diagnostic reads inside cleanup boundaries while staying red.
async function createSwNotifyRecorder(context: BrowserContext, testInfo: TestInfo, opts?: { probeBudgetMs?: number }) {
  const t0 = Date.now()
  const probeBudgetMs = opts?.probeBudgetMs ?? SW_DIAG_PROBE_BUDGET_MS
  const events: SwNotifyDiagEvent[] = []
  const queries: SwNotifyDiagQuery[] = []
  const swHooks = new Map<string, SwNotifyHookStatus>()
  const pageIds = new WeakMap<Page, string>()
  const swIds = new WeakMap<Worker, string>()
  const attachedSws = new WeakSet<Worker>()
  let pageSeq = 0
  let swSeq = 0
  let captured = false
  let currentPhase = 'setup'
  let rowSw: Worker | null = null
  let lastAttachError: string | null = null

  const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
  const push = (ev: Omit<SwNotifyDiagEvent, 'recvMs' | 'phase'>) => {
    events.push({ recvMs: Date.now() - t0, phase: currentPhase, ...ev })
    if (events.length > SW_DIAG_MAX_EVENTS) events.shift()
  }
  const pushQuery = (q: SwNotifyDiagQuery) => {
    queries.push(q)
    if (queries.length > SW_DIAG_MAX_QUERIES) queries.shift()
  }
  const idOf = <K extends object>(map: WeakMap<K, string>, key: K, prefix: string, next: () => number): string => {
    let id = map.get(key)
    if (!id) {
      id = `${prefix}${next()}`
      map.set(key, id)
    }
    return id
  }
  const pageIdOf = (p: Page) => idOf(pageIds, p, 'p', () => ++pageSeq)
  const swIdOf = (w: Worker) => idOf(swIds, w, 'sw#', () => ++swSeq)
  const toCard = (n: any): SwNotifyDiagCard => ({
    tag: typeof n?.tag === 'string' ? n.tag : '',
    timestamp: typeof n?.timestamp === 'number' ? n.timestamp : null,
    title: typeof n?.title === 'string' ? n.title : '',
    item: n?.data?.item ?? null,
    source: n?.data?.source ?? null,
    requireInteraction: !!n?.requireInteraction,
  })

  const attachSw = (worker: Worker) => {
    if (attachedSws.has(worker)) return
    attachedSws.add(worker)
    const swId = swIdOf(worker)
    push({ kind: 'sw_spawn', sw: swId, detail: { url: worker.url(), workerCount: context.serviceWorkers().length } })
    worker.on('close', () => push({ kind: 'sw_terminated', sw: swId, detail: { url: worker.url() } }))
    worker.on('console', msg => {
      const text = msg.text()
      if (!text.startsWith(SW_DIAG_PREFIX)) return
      try {
        const p = JSON.parse(text.slice(SW_DIAG_PREFIX.length)) as Record<string, unknown>
        if (typeof p.kind !== 'string') return
        push({
          kind: p.kind,
          sw: swId,
          srcMs: typeof p.srcMs === 'number' ? p.srcMs : undefined,
          srcEpochMs: typeof p.srcEpochMs === 'number' ? p.srcEpochMs : undefined,
          swOrigin: typeof p.swOrigin === 'number' ? p.swOrigin : null,
          detail: p.detail as Record<string, unknown> | undefined,
        })
      } catch {}
    })
    const hookStatus: SwNotifyHookStatus = { sw: swId, url: worker.url(), state: 'pending', startedAt: Date.now() - t0, endedAt: null, error: null }
    swHooks.set(swId, hookStatus)
    void worker
      .evaluate(prefix => {
        const g = globalThis as any
        if (g.__e2eSwDiagInstalled) return
        g.__e2eSwDiagInstalled = true
        const swOrigin = typeof g.performance?.timeOrigin === 'number' ? Math.round(g.performance.timeOrigin) : null
        const emit = (kind: string, detail?: Record<string, unknown>) => {
          try {
            const srcMs = typeof g.performance?.now === 'function' ? Math.round(g.performance.now()) : undefined
            console.debug(prefix + JSON.stringify({ kind, srcMs, srcEpochMs: Date.now(), swOrigin, detail }))
          } catch {}
        }
        const card = (n: any) => ({
          tag: typeof n?.tag === 'string' ? n.tag : '',
          timestamp: typeof n?.timestamp === 'number' ? n.timestamp : null,
          title: typeof n?.title === 'string' ? n.title : '',
          item: n?.data?.item ?? null,
          source: n?.data?.source ?? null,
        })
        const hint = (s: unknown) => (typeof s === 'string' ? s.split('\n').slice(1, 4).map(l => l.trim()).filter(Boolean).join(' <- ').slice(0, 140) : '')
        const notifProto = g.Notification?.prototype
        if (notifProto && typeof notifProto.close === 'function') {
          const origClose = notifProto.close
          notifProto.close = function (...args: unknown[]) {
            try {
              emit('sw_notif_close_call', { ...card(this), via: hint(new Error().stack) })
            } catch {}
            return origClose.apply(this, args)
          }
        }
        g.addEventListener('notificationclick', (ev: any) => {
          try {
            emit('sw_notificationclick', { action: ev?.action ?? '', ...card(ev?.notification) })
          } catch {}
        })
        g.addEventListener('notificationclose', (ev: any) => {
          try {
            emit('sw_notificationclose', card(ev?.notification))
          } catch {}
        })
        g.addEventListener('message', (ev: any) => {
          try {
            const type = typeof ev?.data?.type === 'string' ? ev.data.type : null
            if (!type || !type.startsWith('mindpage:notificationclick')) return
            emit('sw_msg_recv', { msgType: type, id: typeof ev.data.id === 'string' ? ev.data.id : null, sourceId: ev?.source?.id ?? null })
          } catch {}
        })
        emit('sw_attached', { scope: g.registration?.scope ?? null, activeState: g.registration?.active?.state ?? null })
      }, SW_DIAG_PREFIX)
      .then(
        () => {
          hookStatus.state = 'installed'
          hookStatus.endedAt = Date.now() - t0
        },
        err => {
          hookStatus.state = 'failed'
          hookStatus.endedAt = Date.now() - t0
          hookStatus.error = errMsg(err)
          push({ kind: 'sw_hook_err', sw: swId, detail: { error: hookStatus.error } })
        },
      )
  }

  for (const w of context.serviceWorkers()) attachSw(w)
  context.on('serviceworker', worker => attachSw(worker))

  await context.exposeBinding('__e2eNotifyDiag', ({ page: p, frame }, payload: Record<string, unknown>) => {
    if (frame !== p.mainFrame() || typeof payload?.kind !== 'string') return
    push({
      kind: payload.kind,
      page: pageIdOf(p),
      doc: typeof payload.doc === 'string' ? payload.doc : undefined,
      srcMs: typeof payload.srcMs === 'number' ? payload.srcMs : undefined,
      srcEpochMs: typeof payload.srcEpochMs === 'number' ? payload.srcEpochMs : undefined,
      detail: payload.detail as Record<string, unknown> | undefined,
    })
  })

  await context.addInitScript(() => {
    if (window !== window.top) return
    const w = window as any
    if (w.__e2eNotifyDiagInit) return
    w.__e2eNotifyDiagInit = true
    const docId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10)
    w.__e2eNotifyDiagDoc = docId
    const wIds = new WeakMap<object, string>()
    const rIds = new WeakMap<object, string>()
    let wSeq = 0
    let rSeq = 0
    let showSeq = 0

    const emit = (kind: string, detail?: Record<string, unknown>) => {
      try {
        if (typeof w.__e2eNotifyDiag !== 'function') return
        const srcMs = typeof performance?.now === 'function' ? Math.round(performance.now()) : undefined
        void Promise.resolve(w.__e2eNotifyDiag({ kind, doc: docId, srcMs, srcEpochMs: Date.now(), detail })).catch(() => {})
      } catch {}
    }
    const wInfo = (o: any) => {
      if (!o || typeof o !== 'object') return null
      let id = wIds.get(o)
      if (!id) {
        id = `${docId}:w${++wSeq}`
        wIds.set(o, id)
      }
      return { id, state: typeof o.state === 'string' ? o.state : null, url: typeof o.scriptURL === 'string' ? o.scriptURL : null }
    }
    const rInfo = (reg: any) => {
      if (!reg || typeof reg !== 'object') return null
      let id = rIds.get(reg)
      if (!id) {
        id = `${docId}:r${++rSeq}`
        rIds.set(reg, id)
      }
      const active = reg.active ?? null
      return {
        id,
        scope: typeof reg.scope === 'string' ? reg.scope : null,
        active: wInfo(active),
        activeMatchesConfirmed: !!active && active === w._notification_click_worker,
        activeMatchesController: !!active && active === navigator.serviceWorker?.controller,
      }
    }
    const readAccountKey = (): string | null => {
      try {
        return localStorage.getItem('mindpage_notification_account')
      } catch {
        return null
      }
    }
    const sampleState = () => {
      const ctrl = navigator.serviceWorker?.controller ?? null
      const conf = w._notification_click_worker ?? null
      return {
        controller: wInfo(ctrl),
        confirmed: wInfo(conf),
        confirmedMatchesController: !!conf && conf === ctrl,
        relay: typeof w._notification_click_relay === 'string' ? w._notification_click_relay : null,
        accountLeft: !!w._notification_account_left,
        accountKey: readAccountKey(),
        permission: typeof Notification !== 'undefined' ? Notification.permission : null,
      }
    }
    window.addEventListener('storage', e => {
      if (e.key === 'mindpage_notification_account' || e.key === null) {
        emit('account_storage', { op: 'storage_event', key: e.key, prev: e.oldValue, next: e.newValue })
      }
    })

    const swRegProto = typeof ServiceWorkerRegistration !== 'undefined' ? ServiceWorkerRegistration.prototype : null
    if (swRegProto && typeof swRegProto.showNotification === 'function') {
      const origShow = swRegProto.showNotification
      swRegProto.showNotification = function (title: string, options?: NotificationOptions) {
        let seq = 0
        let started = 0
        let tag = ''
        let item: unknown = null
        try {
          seq = ++showSeq
          started = performance.now()
          tag = typeof options?.tag === 'string' ? options.tag : ''
          item = (options?.data as { item?: unknown } | undefined)?.item ?? null
          emit('show_call', { seq, tag, title: String(title ?? ''), item, reg: rInfo(this), ...sampleState() })
        } catch {}
        let promise: Promise<void>
        try {
          promise = origShow.call(this, title, options)
        } catch (err) {
          emit('show_err', { seq, tag, item, dtMs: Math.round(performance.now() - started), err: String(err) })
          throw err
        }
        try {
          const reg = this
          void Promise.resolve(promise).then(
            () => {
              try {
                emit('show_ok', { seq, tag, item, dtMs: Math.round(performance.now() - started), reg: rInfo(reg) })
              } catch {}
            },
            err => emit('show_err', { seq, tag, item, dtMs: Math.round(performance.now() - started), err: String(err) }),
          )
        } catch {}
        return promise
      }
    }

    const OrigNotification = window.Notification
    if (typeof OrigNotification === 'function') {
      w.Notification = new Proxy(OrigNotification, {
        construct(target, args) {
          let seq = 0
          let tag = ''
          let item: unknown = null
          try {
            const [title, options] = args as [string, NotificationOptions | undefined]
            seq = ++showSeq
            tag = typeof options?.tag === 'string' ? options.tag : ''
            item = (options?.data as { item?: unknown } | undefined)?.item ?? null
            emit('fallback_call', { seq, tag, title: String(title ?? ''), item, ...sampleState() })
          } catch {}
          let inst: Notification
          try {
            inst = Reflect.construct(target, args) as Notification
          } catch (err) {
            emit('fallback_err', { seq, tag, item, err: String(err) })
            throw err
          }
          try {
            const instItem = (inst.data as { item?: unknown } | null)?.item ?? item
            const ts = typeof (inst as any).timestamp === 'number' ? (inst as any).timestamp : null
            emit('fallback_ok', { seq, tag: inst.tag ?? tag, timestamp: ts, item: instItem })
            inst.addEventListener('close', () => emit('fallback_close', { seq, tag: inst.tag ?? tag, item: instItem }))
            inst.addEventListener('click', () => emit('fallback_click', { seq, tag: inst.tag ?? tag, item: instItem }))
            inst.addEventListener('error', () => emit('fallback_error', { seq, tag: inst.tag ?? tag, item: instItem }))
          } catch {}
          return inst
        },
      })
    }

    const swProto = typeof ServiceWorker !== 'undefined' ? ServiceWorker.prototype : null
    if (swProto && typeof swProto.postMessage === 'function') {
      const origPost = swProto.postMessage
      swProto.postMessage = function (message: unknown, ...rest: unknown[]) {
        let type: string | null = null
        let id: string | null = null
        try {
          const msg = message && typeof message === 'object' ? (message as Record<string, unknown>) : null
          if (typeof msg?.type === 'string' && msg.type.startsWith('mindpage:notificationclick')) {
            type = msg.type
            id = typeof msg.id === 'string' ? msg.id : null
          }
        } catch {}
        try {
          const sent = (origPost as (...a: unknown[]) => unknown).call(this, message, ...rest)
          if (type) {
            try {
              emit('sw_post', { msgType: type, id, ok: true, target: wInfo(this), ...sampleState() })
            } catch {}
          }
          return sent
        } catch (err) {
          if (type) {
            try {
              emit('sw_post', { msgType: type, id, ok: false, err: String(err), target: wInfo(this), ...sampleState() })
            } catch {}
          }
          throw err
        }
      }
    }

    const swc = navigator.serviceWorker
    if (swc) {
      swc.addEventListener('controllerchange', () => emit('sw_controllerchange', sampleState()))
      swc.ready.then(reg => emit('sw_ready', { reg: rInfo(reg), ...sampleState() }), () => {})
    }
    window.addEventListener('mindpage:notificationclick:relay', (ev: Event) => {
      const d = (ev as CustomEvent).detail as Record<string, unknown> | undefined
      emit('relay_confirmed', { version: d?.version ?? null, talk: d?.talk === true, ...sampleState() })
    })
    window.addEventListener('pagehide', ev => emit('pagehide', { persisted: ev.persisted }))
    const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined
    emit('page_init', { navType: nav?.type ?? null, path: location.pathname, ...sampleState() })
  })

  const evalSwList = (worker: Worker, tag?: string) =>
    worker.evaluate(async t => {
      const g = globalThis as any
      const list = await g.registration.getNotifications(t ? { tag: t } : undefined)
      const workerOrigin = typeof g.performance?.timeOrigin === 'number' ? Math.round(g.performance.timeOrigin) : null
      const items = list.map((n: any) => ({
        title: n.title,
        tag: n.tag,
        body: n.body,
        requireInteraction: n.requireInteraction,
        data: n.data,
        timestamp: typeof n.timestamp === 'number' ? n.timestamp : null,
      }))
      return { hooked: !!g.__e2eSwDiagInstalled, workerOrigin, items }
    }, tag)

  const swNotifications = async (worker: Worker, tag?: string) => {
    const sw = swIdOf(worker)
    const phase = currentPhase
    const startedAt = Date.now() - t0
    try {
      const raw = await evalSwList(worker, tag)
      pushQuery({
        phase,
        op: 'getNotifications',
        tag: tag ?? null,
        sw,
        startedAt,
        endedAt: Date.now() - t0,
        ok: true,
        hooked: raw.hooked,
        workerOrigin: raw.workerOrigin,
        cards: raw.items.map(toCard),
      })
      return raw.items.map(({ title, tag: cardTag, body, requireInteraction, data }: any) => ({ title, tag: cardTag, body, requireInteraction, data }))
    } catch (err) {
      pushQuery({ phase, op: 'getNotifications', tag: tag ?? null, sw, startedAt, endedAt: Date.now() - t0, ok: false, error: errMsg(err) })
      throw err
    }
  }

  const dispatchClick = async (worker: Worker, tag: string) => {
    const sw = swIdOf(worker)
    const phase = currentPhase
    const startedAt = Date.now() - t0
    try {
      const raw = await worker.evaluate(async t => {
        const g = globalThis as any
        const list = await g.registration.getNotifications({ tag: t })
        const workerOrigin = typeof g.performance?.timeOrigin === 'number' ? Math.round(g.performance.timeOrigin) : null
        const items = list.map((n: any) => ({
          tag: n?.tag,
          timestamp: typeof n?.timestamp === 'number' ? n.timestamp : null,
          title: n?.title,
          data: n?.data,
          requireInteraction: !!n?.requireInteraction,
        }))
        const dispatched = list.length === 1
        if (dispatched) g.dispatchEvent(new g.NotificationEvent('notificationclick', { notification: list[0] }))
        return { count: list.length, dispatched, hooked: !!g.__e2eSwDiagInstalled, workerOrigin, items }
      }, tag)
      pushQuery({
        phase,
        op: 'dispatchClick',
        tag,
        sw,
        startedAt,
        endedAt: Date.now() - t0,
        ok: true,
        hooked: raw.hooked,
        workerOrigin: raw.workerOrigin,
        count: raw.count,
        dispatched: raw.dispatched,
        cards: raw.items.map(toCard),
      })
      return { count: raw.count }
    } catch (err) {
      pushQuery({ phase, op: 'dispatchClick', tag, sw, startedAt, endedAt: Date.now() - t0, ok: false, error: errMsg(err) })
      throw err
    }
  }

  const withBudget = async <T>(deadline: number, fn: () => Promise<T>): Promise<SwNotifyBudget<T>> => {
    const startedAt = Date.now() - t0
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ok: false, timedOut: true, error: 'probe budget expired', startedAt, endedAt: startedAt }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const value = await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('probe budget expired')), remaining)
        }),
      ])
      return { ok: true, value, startedAt, endedAt: Date.now() - t0 }
    } catch (err) {
      const error = errMsg(err)
      return { ok: false, timedOut: error === 'probe budget expired', error, startedAt, endedAt: Date.now() - t0 }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const probeSwList = async (worker: Worker | null, deadline: number, tag?: string) => {
    const startedAt = Date.now() - t0
    if (!worker) {
      return { diagnosticOnly: true as const, sw: null, startedAt, endedAt: startedAt, ok: false, timedOut: false, cards: null, error: 'no worker handle' }
    }
    const sw = swIdOf(worker)
    const res = await withBudget(deadline, () => evalSwList(worker, tag))
    if (res.ok) {
      return {
        diagnosticOnly: true as const,
        sw,
        startedAt: res.startedAt,
        endedAt: res.endedAt,
        ok: true,
        timedOut: false,
        hooked: res.value.hooked,
        workerOrigin: res.value.workerOrigin,
        cards: res.value.items.map(toCard),
        error: null,
      }
    }
    return {
      diagnosticOnly: true as const,
      sw,
      startedAt: res.startedAt,
      endedAt: res.endedAt,
      ok: false,
      timedOut: res.timedOut,
      cards: null,
      error: res.error,
    }
  }

  const readPageDiag = async (activePage: Page | null, todoId: string | null) => {
    if (!activePage || activePage.isClosed()) return null
    return await activePage.evaluate(async id => {
      const w = window as any
      const swc = navigator.serviceWorker
      const reg = swc ? await swc.getRegistration().catch(() => null) : null
      const seenMap = (w._item?.('#todoer') as any)?.store?.notify_seen
      let accountKey: string | null = null
      try {
        accountKey = localStorage.getItem('mindpage_notification_account')
      } catch {}
      return {
        doc: typeof w.__e2eNotifyDiagDoc === 'string' ? w.__e2eNotifyDiagDoc : null,
        permission: typeof Notification !== 'undefined' ? Notification.permission : null,
        relay: w._notification_click_relay ?? null,
        hasConfirmedWorker: !!w._notification_click_worker,
        confirmedMatchesActive: !!reg?.active && w._notification_click_worker === reg.active,
        confirmedMatchesController: !!swc?.controller && w._notification_click_worker === swc.controller,
        controllerState: swc?.controller?.state ?? null,
        regActiveState: reg?.active?.state ?? null,
        accountLeft: !!w._notification_account_left,
        accountKey,
        serverConfirmed: w._server_confirmed ?? null,
        notifierStarted: !!seenMap,
        todoNotifySeen: id && seenMap ? (seenMap[w._item?.('id:' + id, true)?.id ?? id] ?? null) : null,
        hasNotifyListener: typeof w._todoer_notify_listener === 'function',
      }
    }, todoId)
  }

  const recordDialog = (p: Page, dialog: Dialog, action: 'accept' | 'dismiss') => {
    push({ kind: 'dialog', page: pageIdOf(p), detail: { type: dialog.type(), action, message: dialog.message().slice(0, 140) } })
  }
  const recordPageEvent = (
    p: Page,
    kind: string,
    detail: Record<string, unknown>,
    meta?: { doc?: string | null; srcMs?: number; srcEpochMs?: number },
  ) => {
    push({
      kind,
      page: pageIdOf(p),
      ...(meta?.doc ? { doc: meta.doc } : {}),
      ...(typeof meta?.srcMs === 'number' ? { srcMs: meta.srcMs } : {}),
      ...(typeof meta?.srcEpochMs === 'number' ? { srcEpochMs: meta.srcEpochMs } : {}),
      detail,
    })
  }
  const setPhase = (phase: string) => {
    currentPhase = phase
  }
  const setWorker = (worker: Worker) => {
    rowSw = worker
    swIdOf(worker)
  }
  const captureFailureOnce = async (boundary: string, tag: string, activePage: Page | null, todoId: string | null, err: unknown) => {
    if (captured) return
    captured = true
    const failedAtMs = Date.now() - t0
    const deadline = Date.now() + probeBudgetMs
    const worker = rowSw
    const liveWorkers = context.serviceWorkers().map(w => ({ sw: swIdOf(w), url: w.url() }))
    const [unfiltered, taggedReread, pageDiag] = await Promise.all([
      probeSwList(worker, deadline),
      tag ? probeSwList(worker, deadline, tag) : Promise.resolve(null),
      withBudget(deadline, () => readPageDiag(activePage, todoId)),
    ])
    const payload = {
      phase: currentPhase,
      boundary,
      tag,
      error: errMsg(err),
      failedAtMs,
      probeFinishedAtMs: Date.now() - t0,
      probeBudgetMs,
      accountSampling: 'sampled at page_init, show/fallback, sw_post, and failure; cross-tab relay-key storage events retained',
      rowSw: worker ? swIdOf(worker) : null,
      liveWorkers,
      swHooks: [...swHooks.values()],
      diagnostic: { unfiltered, taggedReread },
      pageDiag,
      queries,
      events,
    }
    let body: Buffer
    try {
      body = Buffer.from(JSON.stringify(payload, null, 2))
    } catch (serErr) {
      const fb = { phase: currentPhase, boundary, tag, error: errMsg(err), failedAtMs, serializeError: errMsg(serErr), swHooks: [...swHooks.values()] }
      body = Buffer.from(JSON.stringify(fb, null, 2))
    }
    try {
      await testInfo.attach('sw-notify-diag.json', { body, contentType: 'application/json' })
    } catch (attachErr) {
      lastAttachError = errMsg(attachErr)
      console.warn(`sw-notify-diag attach failed: ${lastAttachError}`)
    }
  }

  return { recordDialog, recordPageEvent, setPhase, setWorker, swNotifications, dispatchClick, captureFailureOnce, getLastAttachError: () => lastAttachError }
}

// SERVICE-WORKER DESKTOP NOTIFICATIONS (protocol v2: hello handshake; outlive page reload;
// kept-until-received when clicked while reloading before welcome; cold-open stores click addressed
// to the opened window's real clientId; sign-out clears outgoing cards and stored clicks).
// Launches Chrome for Testing (`channel: 'chromium'`, --headless=new) because Playwright's default
// headless shell hardcodes Notification.permission to 'denied' even after granting `notifications`
// permission on the context.
test('a worker notification survives reload, holds clicks across startup and cold open until received, and clears on sign-out', async ({ context: laneContext }, testInfo) => {
  const swBrowser = await chromium.launch({ channel: 'chromium', args: OFFLINE_BROWSER_ARGS })
  let diag: Awaited<ReturnType<typeof createSwNotifyRecorder>> | null = null
  let diagTag = ''
  let diagTodoId: string | null = null
  let diagPage: Page | null = null
  try {
    const context = await swBrowser.newContext({
      baseURL: testInfo.project.use.baseURL,
      storageState: await laneContext.storageState(),
      permissions: ['notifications'],
    })
    diag = await createSwNotifyRecorder(context, testInfo)
    const page = await context.newPage()
    diagPage = page
    const rowDialogs: string[] = []
    page.on('dialog', dialog => {
      diag!.recordDialog(page, dialog, 'accept')
      rowDialogs.push(dialog.message())
      void dialog.accept()
    })
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, NOTIFY_SW_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    const saved = (p: Page = page) =>
      expect.poll(() => p.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await saved()
    await page.reload()
    await loaded(page)
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await saved()

    expect(
      await page.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'runs in the Body layout',
    ).toEqual(['body', null])

    // confirm the production/test build registered `/service-worker.js`, granted real permission,
    // and the active worker answered the protocol v2 `hello` handshake setting the page mark
    expect(await page.evaluate(() => Notification.permission), 'context granted real Notification.permission').toBe('granted')
    const regInfo = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready
      return { active: !!reg.active, scriptURL: reg.active?.scriptURL ?? null }
    })
    expect(regInfo.active, 'the test build registers an active service worker').toBe(true)
    expect(regInfo.scriptURL).toMatch(/\/service-worker\.js$/)
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _notification_click_relay?: string })._notification_click_relay ?? null), {
        message: 'active worker answered hello and page set _notification_click_relay',
        timeout: 10_000,
      })
      .toBe('mindpage:notificationclick')

    // enable notifications (no window.Notification stub: real browser permission + real worker)
    expect(await command(page, '/notify on'), '/notify on succeeds').toBeNull()
    await expect
      .poll(() => rowDialogs.at(-1) ?? '', { message: '/notify on reports granted permission', timeout: 10_000 })
      .toBe('notifications: on for question, blocked, proposal, budget, done, reply, item; this device: granted')

    const SW_TODO = '#e2e_sw_notify'
    await page.evaluate(text => void window._create(text), `${SW_TODO}\n#todo survive page reload`)
    await expect.poll(() => savedId(page, SW_TODO), { message: 'todo saved', timeout: 30_000 }).toBeTruthy()
    const todoId = (await savedId(page, SW_TODO))!
    await saved()
    await expect
      .poll(() => page.evaluate(id => (window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? null, todoId), {
        message: 'notifier recorded initial todo state',
        timeout: 30_000,
      })
      .toBe('|main')

    const sw = context.serviceWorkers().find(w => w.url().endsWith('/service-worker.js')) ?? (await context.waitForEvent('serviceworker'))
    diag.setWorker(sw)
    const box = (p: Page = page) => p.evaluate(() => (window as any).MindBox.get())
    const swNotifications = (tag?: string) => diag!.swNotifications(sw, tag)
    const dispatchClick = (tag: string) => diag!.dispatchClick(sw, tag)
    const pendingRows = () =>
      sw.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('mindpage-notification-clicks', 1)
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains('pending')) req.result.createObjectStore('pending', { keyPath: 'seq', autoIncrement: true })
          }
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          return await new Promise<Array<{ id: string; clientId: string | null; tag: string; item: unknown }>>((resolve, reject) => {
            const tx = db.transaction('pending', 'readonly')
            const req = tx.objectStore('pending').getAll()
            req.onsuccess = () =>
              resolve(
                (req.result as any[]).map(r => ({
                  id: r.id,
                  clientId: r.clientId,
                  tag: r.message?.tag ?? '',
                  item: r.message?.data?.item ?? null,
                }))
              )
            tx.onerror = () => reject(tx.error)
          })
        } finally {
          db.close()
        }
      })
    const windowClientIds = () =>
      sw.evaluate(async () => {
        const g = globalThis as any
        const wins = await g.clients.matchAll({ type: 'window', includeUncontrolled: true })
        return wins.map((w: any) => w.id as string)
      })
    // Hold Firestore's Listen channel on `p` so a reload initializes from its persistent cache
    // while `settleCorpusForWelcome()` stays paused (welcome and `_start_notifier` have not run).
    const LISTEN = /Firestore\/Listen\/channel/
    const holdListen = async (p: Page) => {
      let release!: () => void
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      await p.route(LISTEN, async route => {
        await gate
        await route.continue().catch(() => {})
      })
      return async () => {
        release()
        await p.unroute(LISTEN).catch(() => {})
      }
    }

    const state = (reason: string, epoch: number, rev: number, surfaced: number) => ({
      _agent: { state: { held: 'owner', reason, epoch, rev, surfaced, updated: Date.now(), worktree: null, phase: 'idle', acked: {} } },
    })

    // 1. Hand-back triggers a worker notification (read back via registration.getNotifications)
    diagTodoId = todoId
    diagTag = `todoer:${todoId}`
    diag.setPhase('step1_show')
    await writeStore('e2e-sw-notify-store', `global_store_${todoId}`, state('question', 1, 1, 1), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
    const expectedNote = [
      { title: '[question] survive page reload', tag: diagTag, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } },
    ]
    await expect
      .poll(() => swNotifications(diagTag), { message: 'todoer notification shown through the service worker', timeout: 30_000 })
      .toEqual(expectedNote)

    // 2. RELOAD THE PAGE: notification survives ordinary same-account reload; worker delivers click
    //    once the reloaded page is ready, deletes stored click on `received`, and preserves Back
    diag.setPhase('step2_reload')
    await page.reload()
    await loaded(page)
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'widgets mounted after reload', timeout: 30_000 }).toBe(2)
    await expect
      .poll(() => page.evaluate(id => !!(window._item('#todoer') as any)?.store?.notify_seen?.[id], todoId), {
        message: 'reloaded tab seeded notify_seen baseline for the todo',
        timeout: 30_000,
      })
      .toBe(true)
    diag.setPhase('step2_after_reload')
    expect(await swNotifications(diagTag), 'worker notification survives a page reload').toEqual(expectedNote)

    expect(await box(), 'MindBox starts empty after reload').toBe('')
    diag.setPhase('step2_dispatch')
    expect(await dispatchClick(diagTag), 'worker located the surviving notification and dispatched notificationclick').toEqual({ count: 1 })
    await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed the clicked notification', timeout: 10_000 }).toEqual([])
    await expect.poll(() => box(), { message: 'reloaded page received click message and selected the todo', timeout: 15_000 }).toMatch(new RegExp(`^${SW_TODO} ?$`))
    expect(
      await page.evaluate(id => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('id:' + id, true)?.id, todoId),
      'selected item is the page target'
    ).toBe(true)
    await expect.poll(() => pendingRows(), { message: 'worker deleted stored click after received', timeout: 10_000 }).toEqual([])
    await page.goBack()
    await expect.poll(() => box(), { message: 'Back returns to the view from before the worker notification click', timeout: 10_000 }).toBe('')

    // 3. CLICK DELIVERED WHILE THE RELOADED PAGE HAS NOT YET REACHED ITS WELCOME:
    //    hold Firestore's Listen channel across reload so the page loads from cache but pauses
    //    inside settleCorpusForWelcome (todoer click listener not attached yet); the worker probes,
    //    gets no `received`, keeps the click stored addressed to that window, and delivers it once
    //    welcome finishes and todoer posts `ready`.
    const storeDoc = (await storeDocId(`global_store_${todoId}`, NOTIFY_SW_USER, NOTIFY_SW_SECRET)) ?? 'e2e-sw-notify-store'
    await writeStore(storeDoc, `global_store_${todoId}`, state('blocked', 2, 2, 2), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
    const expectedBlocked = [
      { title: '[blocked] survive page reload', tag: diagTag, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } },
    ]
    diag.setPhase('step3_show')
    await expect
      .poll(() => swNotifications(diagTag), { message: 'second worker notification shown', timeout: 30_000 })
      .toEqual(expectedBlocked)

    let releaseReload = await holdListen(page)
    try {
      diag.setPhase('step3_held_reload')
      await page.reload()
      await expect.poll(() => page.evaluate(() => (window._init_time ?? 0) > 0 && (window.__items?.length ?? 0) > 0), {
        message: 'reloaded page hydrated from persistent cache while welcome is held',
        timeout: 30_000,
      }).toBe(true)
      expect(
        await page.evaluate(() => ({
          confirmed: !!(window as any)._server_confirmed,
          notifierStarted: !!(window._item('#todoer') as any)?.store?.notify_seen,
        })),
        'welcome has not yet run (todoer listener not attached)'
      ).toEqual({ confirmed: false, notifierStarted: false })
      diag.setPhase('step3_after_held_reload')
      expect(await swNotifications(diagTag), 'notification survived held reload').toHaveLength(1)

      const reloadingClientIds = await windowClientIds()
      expect(reloadingClientIds, 'one reloading window client exists').toHaveLength(1)
      diag.setPhase('step3_held_dispatch')
      expect(await dispatchClick(diagTag), 'dispatched click while welcome is held').toEqual({ count: 1 })
      await expect
        .poll(() => swNotifications(diagTag), { message: 'worker closed clicked notification during held reload', timeout: 10_000 })
        .toEqual([])
      await expect
        .poll(() => pendingRows(), { message: 'worker kept unacknowledged click in IndexedDB unassigned', timeout: 10_000 })
        .toEqual([{ id: expect.any(String), clientId: null, tag: diagTag, item: todoId }])
      expect(await box(), 'page has not handled the click before welcome').toBe('')
    } catch (err) {
      await diag.captureFailureOnce('step3_held_boundary', diagTag, page, todoId, err)
      throw err
    } finally {
      await releaseReload()
    }
    await expect.poll(() => box(), { message: 'after welcome released, reloaded page received held click and selected the todo', timeout: 30_000 }).toMatch(new RegExp(`^${SW_TODO} ?$`))
    expect(
      await page.evaluate(id => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('id:' + id, true)?.id, todoId),
      'selected item is the page target after held-welcome delivery'
    ).toBe(true)
    await expect.poll(() => pendingRows(), { message: 'worker deleted held click after received', timeout: 10_000 }).toEqual([])
    await page.goBack()
    await expect.poll(() => box(), { message: 'Back returns after held-welcome click', timeout: 10_000 }).toBe('')

    // 4. COLD OPEN: store the click as the worker REALLY does (no hand-inserted IDB row).
    //    Close every window, bridge clients.openWindow inside the worker to Playwright's context.newPage()
    //    (synthetic NotificationEvent lacks native OS activation for openWindow), dispatch a real
    //    notificationclick on the worker, verify the worker persists the click addressed to the opened
    //    window's real clientId, and confirm the opened window drains and acknowledges it on ready.
    const expectedProposal = [
      { title: '[proposal] survive page reload', tag: diagTag, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } },
    ]
    diag.setPhase('step4_show')
    await writeStore(storeDoc, `global_store_${todoId}`, state('proposal', 3, 3, 3), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
    await expect
      .poll(() => swNotifications(diagTag), { message: 'third worker notification shown for cold open', timeout: 30_000 })
      .toEqual(expectedProposal)

    await page.close()
    diagPage = null
    await expect.poll(() => windowClientIds(), { message: 'all windows closed before cold open', timeout: 15_000 }).toEqual([])

    let page2: Page | null = null
    const page2Dialogs: string[] = []
    let acceptPage2Dialogs = false
    let releasePage2: (() => Promise<void>) | null = null
    await sw.evaluate(() => {
      const g = globalThis as any
      g.__origOpenWindow = g.clients.openWindow.bind(g.clients)
      g.__openRequestedUrl = null
      g.__resolveOpen = null
      g.clients.openWindow = (url: string) => {
        g.__openRequestedUrl = url
        return new Promise(resolve => {
          g.__resolveOpen = resolve
        })
      }
    })
    try {
      diag.setPhase('step4_cold_dispatch')
      expect(await dispatchClick(diagTag), 'worker dispatched cold-open notificationclick').toEqual({ count: 1 })
      await expect.poll(() => swNotifications(diagTag), { message: 'worker closed cold-open notification', timeout: 10_000 }).toEqual([])
      await expect
        .poll(() => sw.evaluate(() => (globalThis as any).__openRequestedUrl as string | null), {
          message: 'worker called clients.openWindow with registration.scope',
          timeout: 10_000,
        })
        .toBe(`${testInfo.project.use.baseURL}/`)

      page2 = await context.newPage()
      diagPage = page2
      page2.on('dialog', dialog => {
        const accept = acceptPage2Dialogs || dialog.type() === 'beforeunload'
        diag!.recordDialog(page2!, dialog, accept ? 'accept' : 'dismiss')
        if (accept) {
          if (acceptPage2Dialogs) page2Dialogs.push(dialog.message())
          void dialog.accept()
        } else {
          void dialog.dismiss()
        }
      })
      releasePage2 = await holdListen(page2)
      await page2.goto(`${testInfo.project.use.baseURL}/`)
      await expect.poll(() => windowClientIds(), { message: 'newly opened tab appeared as a window client', timeout: 15_000 }).toHaveLength(1)
      const [page2ClientId] = await windowClientIds()
      // Resolve openWindow with page2's real WindowClient so the worker runs assignUnassigned with its real clientId
      await sw.evaluate(async id => {
        const g = globalThis as any
        const wins = await g.clients.matchAll({ type: 'window', includeUncontrolled: true })
        const win = wins.find((w: any) => w.id === id) ?? null
        g.__resolveOpen?.(win)
      }, page2ClientId)

      await expect
        .poll(() => pendingRows(), { message: 'worker stored cold-open click addressed to the opened window real clientId', timeout: 10_000 })
        .toEqual([{ id: expect.any(String), clientId: page2ClientId, tag: `todoer:${todoId}`, item: todoId }])

      await releasePage2()
      releasePage2 = null
      await loaded(page2)
      await expect.poll(() => box(page2!), { message: 'cold-opened window drained its click once ready and selected the todo', timeout: 30_000 }).toMatch(new RegExp(`^${SW_TODO} ?$`))
      expect(
        await page2.evaluate(id => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('id:' + id, true)?.id, todoId),
        'cold-opened window targeted the item'
      ).toBe(true)
      await expect.poll(() => pendingRows(), { message: 'worker deleted cold-open click after received', timeout: 10_000 }).toEqual([])

      // 4b. /notify test <name> through the worker's path: hold the command's 5000 ms timer,
      //     assert nothing shows at once, release it, and assert the worker card and relayed click
      diag.setPhase('step4b_notify_test')
      await userSet(page2, '')
      await expect.poll(() => box(page2!), { timeout: 5_000 }).toBe('')
      const holdInstall = await page2.evaluate(() => {
        const w = window as any
        const held: { id: number; ms: number; cb: (...args: unknown[]) => void; args: unknown[] }[] = (w.__rk_held = [])
        const origSet = (w.__rk_origSet = window.setTimeout)
        const origClear = (w.__rk_origClear = window.clearTimeout)
        let nextId = 1 << 30
        ;(window as any).setTimeout = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
          ms == 5000 ? (held.push({ id: ++nextId, ms, cb, args }), nextId) : origSet(cb, ms, ...args)
        ;(window as any).clearTimeout = (id?: number) => {
          const i = held.findIndex(h => h.id == id)
          i >= 0 ? held.splice(i, 1) : origClear(id)
        }
        return {
          holdMs: 5000,
          baseId: nextId,
          heldCount: held.length,
          doc: typeof w.__e2eNotifyDiagDoc === 'string' ? w.__e2eNotifyDiagDoc : null,
          srcMs: typeof performance?.now === 'function' ? Math.round(performance.now()) : undefined,
          srcEpochMs: Date.now(),
        }
      })
      diag.recordPageEvent(
        page2,
        'timer_hold_install',
        { holdMs: holdInstall.holdMs, baseId: holdInstall.baseId, heldCount: holdInstall.heldCount },
        { doc: holdInstall.doc, srcMs: holdInstall.srcMs, srcEpochMs: holdInstall.srcEpochMs },
      )
      try {
        expect(await command(page2, `/notify test ${SW_TODO}`), '/notify test <name> accepted on worker page').toBeNull()
        expect(await swNotifications(`todoer:${todoId}`), 'worker /notify test <name> shows nothing at once').toEqual([])
        const heldRead = await page2.evaluate(() => {
          const w = window as any
          const timers = (w.__rk_held as { id: number; ms: number }[]).map(h => ({ id: h.id, ms: h.ms }))
          return {
            count: timers.length,
            ids: timers.map(h => h.id),
            delays: timers.map(h => h.ms),
            doc: typeof w.__e2eNotifyDiagDoc === 'string' ? w.__e2eNotifyDiagDoc : null,
            srcMs: typeof performance?.now === 'function' ? Math.round(performance.now()) : undefined,
            srcEpochMs: Date.now(),
          }
        })
        diag.recordPageEvent(
          page2,
          'timer_hold_read',
          { count: heldRead.count, ids: heldRead.ids, delays: heldRead.delays },
          { doc: heldRead.doc, srcMs: heldRead.srcMs, srcEpochMs: heldRead.srcEpochMs },
        )
        expect(heldRead.delays, 'worker /notify test <name> arms one 5000 ms timer').toEqual([5000])
        const holdRelease = await page2.evaluate(() => {
          const w = window as any
          if (w.__rk_origSet) window.setTimeout = w.__rk_origSet
          if (w.__rk_origClear) window.clearTimeout = w.__rk_origClear
          delete w.__rk_origSet
          delete w.__rk_origClear
          const items = w.__rk_held.splice(0) as { id: number; ms: number; cb: (...args: unknown[]) => void; args: unknown[] }[]
          const ids: number[] = []
          const delays: number[] = []
          const started = typeof performance?.now === 'function' ? performance.now() : null
          const srcEpochMs = Date.now()
          let threw = false
          let threwId: number | null = null
          let error: string | null = null
          for (const h of items) {
            ids.push(h.id)
            delays.push(h.ms)
            try {
              h.cb(...h.args)
            } catch (err) {
              threw = true
              threwId = h.id
              error = err instanceof Error ? err.message : String(err)
              break
            }
          }
          const dtMs = started !== null ? Math.round(performance.now() - started) : undefined
          return {
            queuedCount: items.length,
            count: ids.length,
            ids,
            delays,
            threw,
            threwId,
            error,
            dtMs,
            doc: typeof w.__e2eNotifyDiagDoc === 'string' ? w.__e2eNotifyDiagDoc : null,
            srcMs: started !== null ? Math.round(started) : undefined,
            srcEpochMs,
          }
        })
        diag.recordPageEvent(
          page2,
          'timer_hold_release',
          {
            queuedCount: holdRelease.queuedCount,
            count: holdRelease.count,
            ids: holdRelease.ids,
            delays: holdRelease.delays,
            threw: holdRelease.threw,
            ...(holdRelease.threw ? { threwId: holdRelease.threwId, error: holdRelease.error } : {}),
            ...(typeof holdRelease.dtMs === 'number' ? { dtMs: holdRelease.dtMs } : {}),
          },
          { doc: holdRelease.doc, srcMs: holdRelease.srcMs, srcEpochMs: holdRelease.srcEpochMs },
        )
        if (holdRelease.threw) throw new Error(`released timer ${holdRelease.threwId} threw: ${holdRelease.error}`)
      } finally {
        await page2.evaluate(() => {
          const w = window as any
          if (w.__rk_origSet) window.setTimeout = w.__rk_origSet
          if (w.__rk_origClear) window.clearTimeout = w.__rk_origClear
          delete w.__rk_origSet
          delete w.__rk_origClear
          delete w.__rk_held
        })
      }
      await expect
        .poll(() => swNotifications(diagTag), { message: 'worker /notify test <name> shows notification when its timer fires', timeout: 15_000 })
        .toEqual(expectedProposal)
      diag.setPhase('step4b_dispatch')
      expect(await dispatchClick(diagTag), 'dispatched worker click on /notify test <name> card').toEqual({ count: 1 })
      await expect.poll(() => box(page2!), { message: 'relayed worker click on /notify test <name> selects the item', timeout: 10_000 }).toMatch(new RegExp(`^${SW_TODO} ?$`))
      await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed clicked /notify test <name> card', timeout: 10_000 }).toEqual([])

      // 4c. TWO OPEN WINDOWS OF ONE ACCOUNT (side-effect-free worker discovery + single-destination click):
      //     Order 1: non-showing window (`page3`, on `#todoer`) is focused; showing window (`page2`)
      //     holds a compound query (`${SW_TODO} reload`) and is scrolled out of view. Worker queries
      //     both in parallel, sends the ordinary click ONLY to `page2`, requests focus on `page2`, and `page2`
      //     marks and scrolls without rewriting its compound box or pushing a history step.
      //     Order 2: showing window (`page2`, canonical `${SW_TODO}`) is focused; worker queries both,
      //     sends the ordinary click ONLY to `page2`, and requests focus on `page2`.
      //     Order 3: two targets in `page2`'s box (`id:${todoerId} id:${todoId}`) with `page3` focused
      //     on `#todoer`; click on the SECOND target (`todoId`) still picks `page2` via `item.elem`,
      //     preserves the two-target box, marks only `todoId`, and requests focus on `page2`.
      diag.setPhase('step4c_two_windows')
      let page3: Page | null = null
      try {
        page3 = await context.newPage()
        page3.on('dialog', dialog => {
          diag!.recordDialog(page3!, dialog, 'accept')
          void dialog.accept()
        })
        await page3.goto(`${testInfo.project.use.baseURL}/`)
        await loaded(page3)
        await expect
          .poll(() => page3!.evaluate(() => (window as unknown as { _notification_click_relay?: string })._notification_click_relay ?? null), {
            message: 'second window confirmed notification click relay',
            timeout: 15_000,
          })
          .toBe('mindpage:notificationclick')
        await expect
          .poll(() => page3!.evaluate(id => !!(window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''], todoId), {
            message: 'second window seeded notify_seen baseline for the todo',
            timeout: 30_000,
          })
          .toBe(true)
        await expect.poll(() => windowClientIds(), { message: 'both window clients registered with worker', timeout: 15_000 }).toHaveLength(2)
        const page3ClientId = (await windowClientIds()).find((id: string) => id !== page2ClientId)!
        expect(page3ClientId, 'second window has a distinct client id').toBeTruthy()
        const todoerId = await page2.evaluate(() => (window._item('#todoer') as any)?.saved_id ?? null)
        expect(todoerId, 'todoer item has a saved_id for multi-target query').toBeTruthy()

        const compoundQuery = `${SW_TODO} reload`
        await userSet(page2, compoundQuery)
        await userSet(page3, '#todoer')
        await expect.poll(() => box(page2!), { message: 'showing window holds compound query', timeout: 10_000 }).toBe(compoundQuery)
        await expect.poll(() => box(page3!), { message: 'non-showing window holds #todoer', timeout: 10_000 }).toBe('#todoer')

        const itemTargetState = (p: Page, savedId: string) =>
          p.evaluate(id => {
            const it = window._item('id:' + id, true) as any
            const sup = it?.elem as HTMLElement | null
            if (!sup || !sup.classList.contains('target')) return null
            const top = document.body.scrollTop
            const vh = visualViewport?.height ?? innerHeight
            return {
              scrollTop: top,
              offsetTop: sup.offsetTop,
              inBand: sup.offsetTop >= top && sup.offsetTop <= top + vh - 200,
              selection: sup.querySelector('.container.target')?.getAttribute('data-selection') ?? null,
              historyLength: history.length,
            }
          }, savedId)
        const scrollOutOfView = async (p: Page, savedId: string) => {
          await p.evaluate(() => {
            for (const el of document.querySelectorAll('.container.target')) el.removeAttribute('data-selection')
            window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
            document.body.scrollTo(0, 0)
          })
          await expect.poll(async () => (await itemTargetState(p, savedId))?.inBand, { message: 'target scrolled out of view before click', timeout: 5_000 }).toBe(false)
        }

        // Spy on worker discovery queries, ordinary clicks (no extra fields), and client.focus() calls
        await sw.evaluate(() => {
          const g = globalThis as any
          g.__origClientFocus = g.WindowClient.prototype.focus
          g.__origClientPost = g.WindowClient.prototype.postMessage
          g.__queries = []
          g.__clicks = []
          g.__focusedIds = []
          g.WindowClient.prototype.postMessage = function (msg: any, ...rest: any[]) {
            if (msg?.type === 'mindpage:notificationclick:query') {
              g.__queries.push(this.id)
            } else if (msg?.type === 'mindpage:notificationclick') {
              g.__clicks.push({ id: this.id, hasExtra: 'ifShowingUntil' in msg })
            }
            return g.__origClientPost.call(this, msg, ...rest)
          }
          g.WindowClient.prototype.focus = function (...rest: any[]) {
            g.__focusedIds.push(this.id)
            return g.__origClientFocus.apply(this, rest)
          }
        })
        const swTrace = () =>
          sw.evaluate(() => ({
            queries: [...((globalThis as any).__queries as string[])],
            clicks: [...((globalThis as any).__clicks as { id: string; hasExtra: boolean }[])],
            focused: [...((globalThis as any).__focusedIds as string[])],
          }))
        const resetSwTrace = () =>
          sw.evaluate(() => {
            const g = globalThis as any
            g.__queries = []
            g.__clicks = []
            g.__focusedIds = []
          })
        const clientsByFocus = () =>
          sw.evaluate(async () => {
            const g = globalThis as any
            const wins = await g.clients.matchAll({ type: 'window', includeUncontrolled: true })
            const focused = wins.filter((w: any) => w.focused).map((w: any) => w.id)
            const rest = wins.filter((w: any) => !w.focused).map((w: any) => w.id)
            return { focused, rest }
          })

        await expect.poll(async () => (await itemTargetState(page2!, todoId))?.inBand, { message: 'page2 initial compound target scroll settled', timeout: 10_000 }).toBe(true)
        await expect.poll(async () => (await itemTargetState(page3!, todoerId))?.inBand, { message: 'page3 initial target scroll settled', timeout: 10_000 }).toBe(true)

        // one focused client at a time for the worker: the test tool's focus emulation marks every page of
        // a context focused, and with this tool version's Chrome the worker's clients.matchAll saw both
        // windows focused, which leaves "the focused window" of the orders below without meaning. switched
        // off for the two windows, each command awaited after the pages' navigation (the tool enables the
        // emulation before it reports a new page). in this row both clients could still report focus
        // after that and after bringing page3 forward: page2 is brought forward first, then page3, and
        // the polls below check the worker's focus flags before each order
        for (const p of [page2, page3])
          await (await context.newCDPSession(p!)).send('Emulation.setFocusEmulationEnabled', { enabled: false })
        await page2.bringToFront()
        // Order 1: non-showing window (page3) is focused; showing window (page2, compound box) is second
        await scrollOutOfView(page2, todoId)
        await page3.bringToFront()
        await page3.evaluate(() => {
          window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
          document.body.scrollTo(0, 0)
        })
        await expect.poll(() => clientsByFocus(), { message: 'non-showing page3 is the one focused client for the worker', timeout: 10_000 }).toEqual({ focused: [page3ClientId], rest: [page2ClientId] })
        const p2Before1 = (await itemTargetState(page2, todoId))!
        const p2BoxBefore1 = await box(page2)
        const p3BoxBefore1 = await box(page3)
        const p3ScrollBefore1 = await page3.evaluate(() => document.body.scrollTop)

        await writeStore(storeDoc, `global_store_${todoId}`, state('question', 4, 4, 4), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
        await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'two-window order-1 notification shown', timeout: 30_000 }).toHaveLength(1)
        await resetSwTrace()
        expect(await dispatchClick(`todoer:${todoId}`), 'dispatched order-1 click with non-showing page3 focused').toEqual({ count: 1 })
        await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed order-1 notification', timeout: 10_000 }).toEqual([])
        await expect.poll(() => pendingRows(), { message: 'worker deleted order-1 click after showing page2 answered received', timeout: 10_000 }).toEqual([])
        await expect.poll(() => swTrace(), { message: 'worker queried both, sent ordinary click only to page2, and requested focus on page2', timeout: 10_000 }).toEqual({
          queries: [page3ClientId, page2ClientId],
          clicks: [{ id: page2ClientId, hasExtra: false }],
          focused: [page2ClientId],
        })
        await expect.poll(async () => (await itemTargetState(page2!, todoId))?.inBand, { message: 'showing page2 scrolled target back into view', timeout: 10_000 }).toBe(true)
        const p2After1 = (await itemTargetState(page2, todoId))!
        expect(await box(page2), 'showing page2 kept compound box unchanged').toBe(p2BoxBefore1)
        expect(p2BoxBefore1, 'order-1 box genuinely held a second term after the label').toBe(compoundQuery)
        expect(p2After1.historyLength, 'showing page2 pushed no new history step').toBe(p2Before1.historyLength)
        expect(p2After1.scrollTop, 'showing page2 moved scrollTop to bring target into view').not.toBe(p2Before1.scrollTop)
        expect(p2After1.selection, 'showing page2 marked todo line').toBeTruthy()
        expect(await box(page3), 'non-showing page3 box unchanged').toBe(p3BoxBefore1)
        expect(await page3.evaluate(() => document.body.scrollTop), 'non-showing page3 scroll unchanged').toBe(p3ScrollBefore1)

        // Order 2: showing window (page2, canonical query) is focused; non-showing window (page3) is second
        await page2.bringToFront()
        await userSet(page2, SW_TODO)
        await expect.poll(() => box(page2!), { message: 'showing page2 switched to canonical query for order 2', timeout: 10_000 }).toMatch(new RegExp(`^${SW_TODO} ?$`))
        await expect.poll(async () => (await itemTargetState(page2!, todoId))?.inBand, { message: 'page2 canonical target scroll settled', timeout: 10_000 }).toBe(true)
        await scrollOutOfView(page2, todoId)
        await expect.poll(() => clientsByFocus(), { message: 'showing page2 is the one focused client for the worker', timeout: 10_000 }).toEqual({ focused: [page2ClientId], rest: [page3ClientId] })
        const p2Before2 = (await itemTargetState(page2, todoId))!
        expect(p2Before2.inBand, 'order-2 target is out of view before click').toBe(false)
        const p2BoxBefore2 = await box(page2)
        const p3BoxBefore2 = await box(page3)
        const p3ScrollBefore2 = await page3.evaluate(() => document.body.scrollTop)

        await writeStore(storeDoc, `global_store_${todoId}`, state('blocked', 5, 5, 5), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
        await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'two-window order-2 notification shown', timeout: 30_000 }).toHaveLength(1)
        await resetSwTrace()
        expect(await dispatchClick(`todoer:${todoId}`), 'dispatched order-2 click with showing page2 focused').toEqual({ count: 1 })
        await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed order-2 notification', timeout: 10_000 }).toEqual([])
        await expect.poll(() => pendingRows(), { message: 'worker deleted order-2 click after page2 answered received', timeout: 10_000 }).toEqual([])
        await expect.poll(() => swTrace(), { message: 'worker queried both, sent ordinary click only to page2, and requested focus on page2 (order 2)', timeout: 10_000 }).toEqual({
          queries: [page2ClientId, page3ClientId],
          clicks: [{ id: page2ClientId, hasExtra: false }],
          focused: [page2ClientId],
        })
        await expect.poll(async () => (await itemTargetState(page2!, todoId))?.inBand, { message: 'showing page2 scrolled target back into view (order 2)', timeout: 10_000 }).toBe(true)
        const p2After2 = (await itemTargetState(page2, todoId))!
        expect(await box(page2), 'showing page2 kept box unchanged (order 2)').toBe(p2BoxBefore2)
        expect(p2After2.historyLength, 'showing page2 pushed no new history step (order 2)').toBe(p2Before2.historyLength)
        expect(p2After2.scrollTop, 'showing page2 moved scrollTop (order 2)').not.toBe(p2Before2.scrollTop)
        expect(p2After2.selection, 'showing page2 marked todo line (order 2)').toBeTruthy()
        expect(await box(page3), 'non-showing page3 box unchanged (order 2)').toBe(p3BoxBefore2)
        expect(await page3.evaluate(() => document.body.scrollTop), 'non-showing page3 scroll unchanged (order 2)').toBe(p3ScrollBefore2)

        // Order 3: two targets in showing tab's box (`id:${todoerId} id:${todoId}`), non-showing page3
        // focused on `#todoer`, click on the SECOND target (`todoId`) -> `item.elem` identifies it as a
        // rendered target so page2 wins, keeps the two-target box, marks only `todoId`, and is asked to focus
        const multiTargetQuery = `id:${todoerId} id:${todoId}`
        await userSet(page2, multiTargetQuery)
        await expect.poll(() => box(page2!), { message: 'showing page2 holds two-target query', timeout: 10_000 }).toBe(multiTargetQuery)
        await expect.poll(async () => !!(await itemTargetState(page2!, todoerId)) && !!(await itemTargetState(page2!, todoId)), {
          message: 'both targets are rendered with .target in page2',
          timeout: 10_000,
        }).toBe(true)
        await page2.evaluate(() => (window as any)._update_dom?.())
        await scrollOutOfView(page2, todoId)
        await page3.bringToFront()
        await page3.evaluate(() => {
          window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
          document.body.scrollTo(0, 0)
        })
        await expect.poll(() => clientsByFocus(), { message: 'non-showing page3 is the one focused client for order 3', timeout: 10_000 }).toEqual({ focused: [page3ClientId], rest: [page2ClientId] })
        const p2Before3 = (await itemTargetState(page2, todoId))!
        expect(p2Before3.inBand, 'order-3 target is out of view before click').toBe(false)
        const p2BoxBefore3 = await box(page2)
        const p3BoxBefore3 = await box(page3)
        const p3ScrollBefore3 = await page3.evaluate(() => document.body.scrollTop)

        await writeStore(storeDoc, `global_store_${todoId}`, state('question', 6, 6, 6), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
        await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'two-window order-3 notification shown', timeout: 30_000 }).toHaveLength(1)
        await resetSwTrace()
        expect(await dispatchClick(`todoer:${todoId}`), 'dispatched order-3 click on second target').toEqual({ count: 1 })
        await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed order-3 notification', timeout: 10_000 }).toEqual([])
        await expect.poll(() => pendingRows(), { message: 'worker deleted order-3 click after page2 answered received', timeout: 10_000 }).toEqual([])
        await expect.poll(() => swTrace(), { message: 'worker queried both, sent ordinary click only to page2, and requested focus on page2 (order 3)', timeout: 10_000 }).toEqual({
          queries: [page3ClientId, page2ClientId],
          clicks: [{ id: page2ClientId, hasExtra: false }],
          focused: [page2ClientId],
        })
        await expect.poll(async () => (await itemTargetState(page2!, todoId))?.inBand, { message: 'showing page2 scrolled second target into view (order 3)', timeout: 10_000 }).toBe(true)
        const p2After3 = (await itemTargetState(page2, todoId))!
        const p2FirstAfter3 = (await itemTargetState(page2, todoerId))!
        expect(await box(page2), 'showing page2 kept two-target box unchanged (order 3)').toBe(p2BoxBefore3)
        expect(p2BoxBefore3, 'order-3 box held two id: targets with clicked item second').toBe(multiTargetQuery)
        expect(p2After3.historyLength, 'showing page2 pushed no new history step (order 3)').toBe(p2Before3.historyLength)
        expect(p2After3.scrollTop, 'showing page2 moved scrollTop for second target (order 3)').not.toBe(p2Before3.scrollTop)
        expect(p2After3.selection, 'showing page2 marked second target todo line (order 3)').toBeTruthy()
        expect(p2FirstAfter3.selection, 'showing page2 left first target unmarked (order 3)').toBeNull()
        expect(await box(page3), 'non-showing page3 box unchanged (order 3)').toBe(p3BoxBefore3)
        expect(await page3.evaluate(() => document.body.scrollTop), 'non-showing page3 scroll unchanged (order 3)').toBe(p3ScrollBefore3)
      } finally {
        await sw
          .evaluate(() => {
            const g = globalThis as any
            if (g.__origClientFocus) g.WindowClient.prototype.focus = g.__origClientFocus
            if (g.__origClientPost) g.WindowClient.prototype.postMessage = g.__origClientPost
            delete g.__origClientFocus
            delete g.__origClientPost
            delete g.__queries
            delete g.__clicks
            delete g.__focusedIds
          })
          .catch(() => {})
        if (page3) await page3.close().catch(() => {})
        await expect.poll(() => windowClientIds(), { message: 'only page2 remains before sign-out step', timeout: 15_000 }).toEqual([page2ClientId])
      }

      // 5. SIGN-OUT CLEARS OUTGOING WORKER NOTIFICATIONS AND STORED CLICKS:
      //    seed one active worker notification (`/notify test`) and one real worker-stored click
      //    (clicked during a held-welcome reload), then run `/_signout`; both must be gone after sign-out.
      diag.setPhase('step5_signout')
      acceptPage2Dialogs = true
      await writeStore(storeDoc, `global_store_${todoId}`, state('budget', 7, 7, 7), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
      await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'fourth worker notification shown before sign-out check', timeout: 30_000 }).toHaveLength(1)
      expect(await command(page2, '/notify test'), '/notify test shows second worker card').toBeNull()
      await expect.poll(() => swNotifications('todoer:test'), { message: 'test notification active on worker', timeout: 15_000 }).toHaveLength(1)

      releasePage2 = await holdListen(page2)
      await page2.reload()
      await expect.poll(() => page2!.evaluate(() => (window._init_time ?? 0) > 0 && (window.__items?.length ?? 0) > 0), {
        message: 'page2 hydrated from cache before sign-out',
        timeout: 30_000,
      }).toBe(true)
      expect(await dispatchClick(`todoer:${todoId}`), 'clicked one card during held reload so IDB holds a real pending click').toEqual({ count: 1 })
      await expect.poll(() => pendingRows(), { message: 'one real worker-stored click pending before sign-out', timeout: 10_000 }).toHaveLength(1)
      expect(await swNotifications('todoer:test'), 'other worker card still active before sign-out').toHaveLength(1)

      await page2.evaluate(() => void window._create('/_signout', { command: true }))
      await releasePage2()
      releasePage2 = null
      await expect.poll(() => page2!.evaluate(() => (window as any)._readonly === true && (window._init_time ?? 0) > 0).catch(() => false), {
        message: 'page2 completed sign-out reload',
        timeout: 60_000,
      }).toBe(true)
      await expect.poll(() => swNotifications(), { message: 'sign-out closed outgoing worker notifications', timeout: 10_000 }).toEqual([])
      await expect.poll(() => pendingRows(), { message: 'sign-out dropped outgoing stored pending clicks', timeout: 10_000 }).toEqual([])
    } catch (err) {
      await diag.captureFailureOnce('step4_or_5_boundary', diagTag, page2, diagTodoId, err)
      throw err
    } finally {
      if (releasePage2) await releasePage2()
      await sw
        .evaluate(() => {
          const g = globalThis as any
          if (g.__origOpenWindow) g.clients.openWindow = g.__origOpenWindow
          delete g.__origOpenWindow
          delete g.__openRequestedUrl
          delete g.__resolveOpen
        })
        .catch(() => {})
      if (page2) await page2.close().catch(() => {})
    }
  } catch (err) {
    if (diag) await diag.captureFailureOnce('row_boundary', diagTag, diagPage, diagTodoId, err)
    throw err
  } finally {
    await swBrowser.close()
  }
})

test('worker notification "Talk about this" relays action without focusing while body click still selects and focuses', async ({ context: laneContext }, testInfo) => {
  const swBrowser = await chromium.launch({ channel: 'chromium', args: OFFLINE_BROWSER_ARGS })
  const createdIds = new Set<string>(['e2e-sw-talk-store'])
  let undeleted = 0
  let page: Page | null = null
  let sw: { evaluate: <R, Arg = void>(fn: (arg: Arg) => R | Promise<R>, arg?: Arg) => Promise<R> } | null = null
  try {
    const context = await swBrowser.newContext({
      baseURL: testInfo.project.use.baseURL,
      storageState: await laneContext.storageState(),
      permissions: ['notifications'],
    })
    page = await context.newPage()
    const rowDialogs: string[] = []
    const errors: string[] = []
    let installingTodoer = false
    const INSTALL_CORE_DEP_RE =
      /^\[#util\/core\/(?:types|array|hash|item)\] error indication due to: macro error: eval missing dependencies: util\/core \(ensure each named dependency has one uniquely labelled item: install or restore missing items, or resolve duplicate labels; dependencies can be transitive\); 1 missing hidden tag: #util\/core \(a hidden tag is a dependency and needs one uniquely labelled item\)$/
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    page.on('dialog', dialog => {
      if (dialog.type() === 'beforeunload') void dialog.accept()
      else {
        rowDialogs.push(dialog.message())
        void dialog.accept()
      }
    })
    page.on('console', msg => {
      if (msg.type() !== 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text())) return
      if (installingTodoer && INSTALL_CORE_DEP_RE.test(msg.text())) return
      const loc = msg.location()
      if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId })) return
      errors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
    })
    page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

    // isolate WebChannel POSTs from Chromium's keep-alive pool (see withSwNotifyActionEnv)
    await isolateEmulatorWebChannelPosts(page, emulatorHost)
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, NOTIFY_TALK_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    const saved = () =>
      expect.poll(() => page!.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

    installingTodoer = true
    try {
      expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
      await saved()
    } finally {
      installingTodoer = false
    }
    await page.reload()
    await loaded(page)
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page!.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await saved()
    await expect
      .poll(
        () =>
          page!.evaluate(() => {
            const w = window as unknown as { _notification_click_relay?: string; _notification_click_talk?: boolean; _notification_click_talk_once?: boolean }
            return { relay: w._notification_click_relay ?? null, talk: w._notification_click_talk === true, talkOnce: w._notification_click_talk_once === true }
          }),
        { message: 'active worker answered hello with talk and talkOnce capabilities', timeout: 10_000 },
      )
      .toEqual({ relay: 'mindpage:notificationclick', talk: true, talkOnce: true })

    expect(await command(page, '/notify on'), '/notify on succeeds').toBeNull()
    await expect
      .poll(() => rowDialogs.at(-1) ?? '', { message: '/notify on reports granted permission', timeout: 10_000 })
      .toBe('notifications: on for question, blocked, proposal, budget, done, reply, item; this device: granted')

    const TALK_TODO = '#e2e_sw_talk'
    await page.evaluate(text => void window._create(text), `${TALK_TODO}\n#todo review the release notes`)
    await expect.poll(() => savedId(page!, TALK_TODO), { message: 'todo saved', timeout: 30_000 }).toBeTruthy()
    const todoId = (await savedId(page, TALK_TODO))!
    createdIds.add(todoId)
    await saved()
    const liveIds = await page.evaluate(() => ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[])
    for (const id of liveIds) createdIds.add(id)
    await expect
      .poll(() => page!.evaluate(id => (window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? null, todoId), {
        message: 'notifier recorded initial todo state',
        timeout: 30_000,
      })
      .toBe('|main')

    const worker = context.serviceWorkers().find(w => w.url().endsWith('/service-worker.js')) ?? (await context.waitForEvent('serviceworker'))
    sw = worker
    await worker.evaluate(() => {
      const g = globalThis as any
      g.__swFocusCalls = 0
      g.__swOpenCalls = 0
      g.__origClientFocus = g.WindowClient.prototype.focus
      g.__origOpenWindow = g.clients.openWindow
      g.WindowClient.prototype.focus = function (...args: unknown[]) {
        g.__swFocusCalls++
        return g.__origClientFocus.apply(this, args)
      }
      g.clients.openWindow = function (...args: unknown[]) {
        g.__swOpenCalls++
        return g.__origOpenWindow.apply(this, args)
      }
    })
    await page.evaluate(() => {
      const w = window as any
      w.__talkCalls = []
      w.__pageFocusCalls = 0
      const origFocus = w.focus.bind(w)
      w.focus = () => {
        w.__pageFocusCalls++
        return origFocus()
      }
      const fn = (arg: unknown) => {
        w.__talkCalls.push({ arg, isActive: navigator.userActivation.isActive })
      }
      fn.supportsText = true
      fn.supportsBackgroundText = false
      w._voice_talk = fn
    })

    const swNotifications = (tag: string) =>
      worker.evaluate(async t => {
        const list = await (globalThis as any).registration.getNotifications({ tag: t })
        return list.map((n: any) => ({
          title: n.title,
          tag: n.tag,
          body: n.body,
          requireInteraction: n.requireInteraction,
          actions: Array.from(n.actions ?? [], (a: any) => ({ action: a.action, title: a.title })),
          data: n.data,
        }))
      }, tag)
    const dispatchClick = (tag: string, action?: string) =>
      worker.evaluate(async ({ t, a }) => {
        const g = globalThis as any
        const list = await g.registration.getNotifications({ tag: t })
        if (list.length !== 1) return { count: list.length, waits: 0 }
        const ev = new g.NotificationEvent('notificationclick', a ? { notification: list[0], action: a } : { notification: list[0] })
        const waits: Promise<unknown>[] = []
        Object.defineProperty(ev, 'waitUntil', {
          configurable: true,
          value: (p: Promise<unknown>) => {
            waits.push(Promise.resolve(p))
          },
        })
        g.dispatchEvent(ev)
        await Promise.all(waits)
        return { count: list.length, waits: waits.length }
      }, { t: tag, a: action })
    const pendingCount = () =>
      worker.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('mindpage-notification-clicks', 1)
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains('pending')) req.result.createObjectStore('pending', { keyPath: 'seq', autoIncrement: true })
          }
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
        } finally {
          db.close()
        }
      })
    const state = (reason: string, epoch: number) => ({
      _agent: { state: { held: 'owner', reason, epoch, rev: epoch, surfaced: epoch, updated: Date.now(), worktree: null, phase: 'idle', acked: {} } },
    })

    // 1. Function present with supportsText === true but supportsBackgroundText !== true: no action button or reason
    await writeStore('e2e-sw-talk-store', `global_store_${todoId}`, state('question', 1), NOTIFY_TALK_USER, NOTIFY_TALK_SECRET)
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'notification without supportsBackgroundText has no talk action (done stands alone)', timeout: 30_000 })
      .toEqual([{ title: '[question] review the release notes', tag: `todoer:${todoId}`, body: TALK_TODO, requireInteraction: true, actions: [{ action: 'done', title: 'Done' }], data: { source: 'todoer', item: todoId } }])

    // 2. With both supportsText and supportsBackgroundText true: notification offers "Talk about this" carrying only reason (no text)
    await page.evaluate(() => {
      (window as any)._voice_talk.supportsBackgroundText = true
    })
    const storeDoc = (await storeDocId(`global_store_${todoId}`, NOTIFY_TALK_USER, NOTIFY_TALK_SECRET)) ?? 'e2e-sw-talk-store'
    createdIds.add(storeDoc)
    const expectedTalk = '[voice] Tell me what blocks this'
    await writeStore(storeDoc, `global_store_${todoId}`, state('blocked', 2), NOTIFY_TALK_USER, NOTIFY_TALK_SECRET)
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'notification with both flags carries talk action and reason only', timeout: 30_000 })
      .toEqual([{
        title: '[blocked] review the release notes',
        tag: `todoer:${todoId}`,
        body: TALK_TODO,
        requireInteraction: true,
        actions: [{ action: 'talk', title: 'Talk about this' }, { action: 'done', title: 'Done' }],
        data: { source: 'todoer', item: todoId, reason: 'blocked' },
      }])

    // 3. Pressing "Talk about this": wait for Playwright's CDP userGesture activation to expire so userActivation.isActive reflects the worker relay alone
    await page.waitForFunction(() => !navigator.userActivation.isActive && (window as any).MindBox.get() === '', null, { timeout: 10_000 })
    expect(await dispatchClick(`todoer:${todoId}`, 'talk'), 'worker handled talk action click').toEqual({ count: 1, waits: 1 })
    expect(await swNotifications(`todoer:${todoId}`), 'talk click closed notification').toEqual([])
    await expect
      .poll(() => page!.evaluate(() => (window as any).__talkCalls.length), { message: '_voice_talk called once for named todo', timeout: 10_000 })
      .toBe(1)
    const talkCalls = await page.evaluate(() => (window as any).__talkCalls as Array<{ arg: unknown; isActive: boolean }>)
    const todoTempId = await page.evaluate(id => window._item('id:' + id, true)!.id, todoId)
    expect(talkCalls.map(c => c.arg), '_voice_talk called once with named item and child text').toEqual([
      { item: { id: todoTempId, saved_id: todoId, label: TALK_TODO, name: TALK_TODO, preview: 'review the release notes' }, text: expectedTalk },
    ])
    expect(typeof talkCalls[0]?.isActive, 'recorded navigator.userActivation.isActive boolean').toBe('boolean')
    testInfo.annotations.push({ type: 'userActivation.isActive', description: String(talkCalls[0].isActive) })
    expect(
      await worker.evaluate(() => ({ focus: (globalThis as any).__swFocusCalls, open: (globalThis as any).__swOpenCalls })),
      'worker neither focused nor opened a window on talk action',
    ).toEqual({ focus: 0, open: 0 })
    expect(await page.evaluate(() => (window as any).__pageFocusCalls), 'page did not call window.focus on talk action').toBe(0)
    expect(await page.evaluate(() => (window as any).MindBox.get()), 'MindBox unchanged on talk action').toBe('')
    expect(await pendingCount(), 'talk action left no stored pending click').toBe(0)

    // 4. Body click on a notification carrying the talk action still selects and focuses without calling _voice_talk
    await writeStore(storeDoc, `global_store_${todoId}`, state('proposal', 3), NOTIFY_TALK_USER, NOTIFY_TALK_SECRET)
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'proposal notification carries talk action before body click', timeout: 30_000 })
      .toEqual([{
        title: '[proposal] review the release notes',
        tag: `todoer:${todoId}`,
        body: TALK_TODO,
        requireInteraction: true,
        actions: [{ action: 'talk', title: 'Talk about this' }, { action: 'done', title: 'Done' }],
        data: { source: 'todoer', item: todoId, reason: 'proposal' },
      }])
    expect(await dispatchClick(`todoer:${todoId}`), 'worker handled body click').toEqual({ count: 1, waits: 1 })
    expect(await swNotifications(`todoer:${todoId}`), 'body click closed notification').toEqual([])
    await expect
      .poll(() => page!.evaluate(() => (window as any).MindBox.get()), { message: 'body click selected todo', timeout: 15_000 })
      .toMatch(new RegExp(`^${TALK_TODO} ?$`))
    expect(
      await page.evaluate(id => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('id:' + id, true)?.id, todoId),
      'body click targeted the todo item',
    ).toBe(true)
    expect(
      await worker.evaluate(() => ({ focus: (globalThis as any).__swFocusCalls, open: (globalThis as any).__swOpenCalls })),
      'body click focused the window once and opened none',
    ).toEqual({ focus: 1, open: 0 })
    expect(await page.evaluate(() => (window as any).__pageFocusCalls), 'body click called window.focus once').toBe(1)
    expect(await page.evaluate(() => (window as any).__talkCalls.length), 'body click did not call _voice_talk').toBe(1)
    expect(await pendingCount(), 'body click deleted pending click after ack').toBe(0)

    // 5. Relayed talk press on an unnamed todo silently names it with the default #<n> label and calls _voice_talk with the named item and child text
    const UNNAMED_TEXT = 'ship the silent name #todo'
    await page.evaluate(text => void window._create(text), UNNAMED_TEXT)
    await expect
      .poll(
        () => page!.evaluate(t => {
          const it = window._items().find(i => i.text === t)
          return it ? (window._item(it.id, true)?.saved_id ?? null) : null
        }, UNNAMED_TEXT),
        { message: 'unnamed todo saved', timeout: 30_000 },
      )
      .toBeTruthy()
    const unnamed = await page.evaluate(t => {
      const it = window._items().find(i => i.text === t)!
      const live = window._item(it.id, true)!
      return { id: live.id as string, saved: live.saved_id as string, name: live.name as string }
    }, UNNAMED_TEXT)
    expect(unnamed.name, 'new todo starts unnamed').toBe(`id:${unnamed.id}`)
    createdIds.add(unnamed.saved)
    createdIds.add('e2e-sw-talk-unnamed-store')
    await saved()
    await expect
      .poll(() => page!.evaluate(id => (window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? null, unnamed.saved), {
        message: 'notifier recorded initial unnamed todo state',
        timeout: 30_000,
      })
      .toBe('|main')
    await writeStore('e2e-sw-talk-unnamed-store', `global_store_${unnamed.saved}`, state('done', 1), NOTIFY_TALK_USER, NOTIFY_TALK_SECRET)
    await expect
      .poll(() => swNotifications(`todoer:${unnamed.saved}`), { message: 'unnamed todo notification carries talk action and done reason', timeout: 30_000 })
      .toMatchObject([{
        tag: `todoer:${unnamed.saved}`,
        actions: [{ action: 'talk', title: 'Talk about this' }, { action: 'done', title: 'Done' }],
        data: { source: 'todoer', item: unnamed.saved, reason: 'done' },
      }])
    const mindboxBeforeUnnamed = await page.evaluate(() => (window as any).MindBox.get())
    expect(await dispatchClick(`todoer:${unnamed.saved}`, 'talk'), 'worker handled talk action click on unnamed todo').toEqual({ count: 1, waits: 1 })
    expect(await swNotifications(`todoer:${unnamed.saved}`), 'unnamed todo talk click closed notification').toEqual([])
    await expect
      .poll(() => page!.evaluate(() => (window as any).__talkCalls.length), { message: '_voice_talk called once for unnamed todo after naming', timeout: 10_000 })
      .toBe(2)
    const unnamedAfter = await page.evaluate(id => {
      const live = window._item('id:' + id, true) as any
      const calls = (window as any).__talkCalls as Array<{ arg: unknown }>
      return {
        name: live.name,
        label: live.label,
        text: live.text,
        arg: calls[1].arg,
        modalVisible: (window as any)._modal_visible(),
        mindbox: (window as any).MindBox.get(),
        pageFocusCalls: (window as any).__pageFocusCalls,
      }
    }, unnamed.saved)
    expect(unnamedAfter.name, 'unnamed todo received default #<n> label').toBe('#0')
    expect(unnamedAfter, 'relayed talk press named the todo silently and passed named item with child text').toEqual({
      name: '#0',
      label: '#0',
      text: `#0 ${UNNAMED_TEXT}`,
      arg: { item: { id: unnamed.id, saved_id: unnamed.saved, label: '#0', name: '#0', preview: 'ship the silent name' }, text: '[voice] Tell me what was done here' },
      modalVisible: false,
      mindbox: mindboxBeforeUnnamed,
      pageFocusCalls: 1,
    })
    expect(
      await worker.evaluate(() => ({ focus: (globalThis as any).__swFocusCalls, open: (globalThis as any).__swOpenCalls })),
      'worker neither focused nor opened a window on unnamed todo talk action',
    ).toEqual({ focus: 1, open: 0 })
    expect(await pendingCount(), 'unnamed todo talk action left no stored pending click').toBe(0)
    await saved()

    // 6. Alt+v on the selected named todo runs the same path without a notification or reason, and does nothing inside a field; a plain todo's test card carries no reason tag
    await page.evaluate(() => {
      const w = window as any
      w.__altTalkKeys = []
      window.addEventListener('keydown', e => {
        if (e.code == 'KeyV' && e.altKey) w.__altTalkKeys.push({ code: e.code, altKey: e.altKey, defaultPrevented: e.defaultPrevented })
      })
    })
    await expect.poll(() => page!.evaluate(() => !(window as any)._mindboxDebounced), { message: 'selection settled before Alt+v', timeout: 5_000 }).toBe(true)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('Alt+KeyV')
    await expect
      .poll(() => page!.evaluate(() => (window as any).__talkCalls.length), { message: 'Alt+v called _voice_talk once for selected named todo', timeout: 5_000 })
      .toBe(3)
    expect(await page.evaluate(() => (window as any).__talkCalls[2].arg), 'Alt+v passes selected todo with bare text (no colon or tag)').toEqual({
      item: { id: todoTempId, saved_id: todoId, label: TALK_TODO, name: TALK_TODO, preview: 'review the release notes' },
      text: '[voice] Tell me about this',
    })
    expect(await page.evaluate(() => (window as any).__altTalkKeys.at(-1)), 'Alt+v outside a field prevented default').toEqual({
      code: 'KeyV',
      altKey: true,
      defaultPrevented: true,
    })

    // Inside a field (MindBox): Alt+v does nothing and is not prevented
    await page.evaluate(() => {
      const w = window as any
      w.__altFieldKeys = []
      document.getElementById('textarea-mindbox')?.addEventListener('keydown', e => {
        if (e.code == 'KeyV' && e.altKey) w.__altFieldKeys.push({ code: e.code, altKey: e.altKey, defaultPrevented: e.defaultPrevented })
      })
    })
    await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
    await expect(mindbox(page), 'MindBox focused before Alt+v in-field check').toBeFocused()
    await page.keyboard.press('Alt+KeyV')
    expect(await page.evaluate(() => (window as any).__talkCalls.length), 'Alt+v inside MindBox did not call _voice_talk').toBe(3)
    expect(await page.evaluate(() => (window as any).__altFieldKeys), 'Alt+v inside MindBox was delivered without preventDefault').toEqual([
      { code: 'KeyV', altKey: true, defaultPrevented: false },
    ])
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())

    // Plain todo test card carries no data.reason and clicking Talk about this sends bare text without colon
    const PLAIN_TEST_TODO = '#e2e_sw_plain_test'
    await page.evaluate(text => void window._create(text), `${PLAIN_TEST_TODO}\n#todo plain test card`)
    await expect.poll(() => savedId(page!, PLAIN_TEST_TODO), { message: 'plain test todo saved', timeout: 30_000 }).toBeTruthy()
    const plainId = (await savedId(page, PLAIN_TEST_TODO))!
    createdIds.add(plainId)
    await saved()
    const plainTempId = await page.evaluate(id => window._item('id:' + id, true)!.id, plainId)
    await page.evaluate(id => (window._item('#todoer') as any).eval(`_notify_test(_item(${JSON.stringify('id:' + id)}))`), plainId)
    await expect
      .poll(() => swNotifications(`todoer:${plainId}`), { message: 'plain todo test notification omits data.reason', timeout: 15_000 })
      .toEqual([{
        title: '[question] plain test card',
        tag: `todoer:${plainId}`,
        body: PLAIN_TEST_TODO,
        requireInteraction: true,
        actions: [{ action: 'talk', title: 'Talk about this' }, { action: 'done', title: 'Done' }],
        data: { source: 'todoer', item: plainId },
      }])
    expect(await dispatchClick(`todoer:${plainId}`, 'talk'), 'worker handled talk click on plain todo test card').toEqual({ count: 1, waits: 1 })
    await expect
      .poll(() => page!.evaluate(() => (window as any).__talkCalls.length), { message: 'plain todo test card talk click called _voice_talk', timeout: 10_000 })
      .toBe(4)
    expect(await page.evaluate(() => (window as any).__talkCalls[3].arg), 'plain todo test card talk click sends bare text without colon').toEqual({
      item: { id: plainTempId, saved_id: plainId, label: PLAIN_TEST_TODO, name: PLAIN_TEST_TODO, preview: 'plain test card' },
      text: '[voice] Tell me about this',
    })

    expect(rowDialogs, 'only the /notify on confirmation dialog fired').toHaveLength(1)
    expect(errors, 'no console errors or pageerrors').toEqual([])
  } finally {
    if (sw) {
      await sw
        .evaluate(() => {
          const g = globalThis as any
          if (g.__origClientFocus) g.WindowClient.prototype.focus = g.__origClientFocus
          if (g.__origOpenWindow) g.clients.openWindow = g.__origOpenWindow
          delete g.__origClientFocus
          delete g.__origOpenWindow
          delete g.__swFocusCalls
          delete g.__swOpenCalls
        })
        .catch(() => {})
    }
    if (page) {
      const left = await page
        .evaluate(() => {
          const all = ((window as any).__items as any[]) ?? []
          const ids = all.map(i => i.savedId).filter(Boolean) as string[]
          for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
          return ids
        })
        .catch(() => [] as string[])
      for (const id of left) createdIds.add(id)
    }
    await swBrowser.close()
    const userDocs = await firestore()
      .collection('items')
      .where('user', '==', NOTIFY_TALK_USER.uid)
      .get()
      .then(s => s.docs.map(d => d.id))
      .catch(() => {
        undeleted++
        return [] as string[]
      })
    for (const id of userDocs) createdIds.add(id)
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => void undeleted++)
    }
    await firestore()
      .collection('users')
      .doc(NOTIFY_TALK_USER.uid)
      .delete()
      .catch(() => void undeleted++)
  }
  expect(undeleted, 'no server-side cleanup delete refused').toBe(0)
})

async function withSwNotifyActionEnv(
  laneContext: BrowserContext,
  baseURL: string | undefined,
  user: TestUser,
  seedIds: string[],
  run: (ctx: {
    page: Page
    createdIds: Set<string>
    rowDialogs: string[]
    saved: () => Promise<void>
    swNotifications: (tag: string) => Promise<Array<{ title: string; tag: string; body: string; requireInteraction: boolean; actions: Array<{ action: string; title: string }>; data: Record<string, unknown> }>>
    dispatchClick: (tag: string, action?: string) => Promise<{ count: number; waits: number }>
    swCounts: () => Promise<{ focus: number; open: number }>
    pageFocusCalls: () => Promise<number>
    pendingCount: () => Promise<number>
  }) => Promise<void>,
) {
  const swBrowser = await chromium.launch({ channel: 'chromium', args: OFFLINE_BROWSER_ARGS })
  const createdIds = new Set<string>(seedIds)
  let undeleted = 0
  let page: Page | null = null
  let sw: { evaluate: <R, Arg = void>(fn: (arg: Arg) => R | Promise<R>, arg?: Arg) => Promise<R> } | null = null
  try {
    const context = await swBrowser.newContext({
      baseURL,
      storageState: await laneContext.storageState(),
      permissions: ['notifications'],
    })
    page = await context.newPage()
    const rowDialogs: string[] = []
    const errors: string[] = []
    let installingTodoer = false
    const INSTALL_CORE_DEP_RE =
      /^\[#util\/core\/(?:types|array|hash|item)\] error indication due to: macro error: eval missing dependencies: util\/core \(ensure each named dependency has one uniquely labelled item: install or restore missing items, or resolve duplicate labels; dependencies can be transitive\); 1 missing hidden tag: #util\/core \(a hidden tag is a dependency and needs one uniquely labelled item\)$/
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    page.on('dialog', dialog => {
      if (dialog.type() === 'beforeunload') void dialog.accept()
      else {
        rowDialogs.push(dialog.message())
        void dialog.accept()
      }
    })
    page.on('console', msg => {
      if (msg.type() !== 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text())) return
      if (installingTodoer && INSTALL_CORE_DEP_RE.test(msg.text())) return
      const loc = msg.location()
      if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId })) return
      errors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
    })
    page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

    // keep WebChannel POSTs off Chromium's 127.0.0.1:8080 keep-alive pool so a closing
    // WebChannelForwardingHandler socket cannot cause Chromium to silently resend
    // provisionKdfProfile's documents:commit (409 ALREADY_EXISTS) during first sign-in
    await isolateEmulatorWebChannelPosts(page, emulatorHost)
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, user)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    const saved = async () => {
      await expect
        .poll(() => page!.evaluate(() => window.__items.every(item => item.savedId && !item.saving && !(item as any).saving_global_store)), {
          message: 'all items and stores saved',
          timeout: 60_000,
        })
        .toBe(true)
    }
    installingTodoer = true
    try {
      expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
      await saved()
    } finally {
      installingTodoer = false
    }
    await page.reload()
    await loaded(page)
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page!.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await saved()
    await expect
      .poll(
        () =>
          page!.evaluate(() => {
            const w = window as unknown as {
              _notification_click_relay?: string
              _notification_click_talk?: boolean
              _notification_click_quiet_actions?: readonly string[]
            }
            return {
              relay: w._notification_click_relay ?? null,
              talk: w._notification_click_talk === true,
              quietActions: w._notification_click_quiet_actions ? [...w._notification_click_quiet_actions] : null,
            }
          }),
        { message: 'active worker answered hello with quietActions', timeout: 10_000 },
      )
      .toEqual({ relay: 'mindpage:notificationclick', talk: true, quietActions: ['talk', 'done', 'bell', 'snooze'] })

    expect(await command(page, '/notify on'), '/notify on succeeds').toBeNull()
    await expect
      .poll(() => rowDialogs.at(-1) ?? '', { message: '/notify on reports granted permission', timeout: 10_000 })
      .toBe('notifications: on for question, blocked, proposal, budget, done, reply, item; this device: granted')

    const worker = context.serviceWorkers().find(w => w.url().endsWith('/service-worker.js')) ?? (await context.waitForEvent('serviceworker'))
    sw = worker
    await worker.evaluate(() => {
      const g = globalThis as any
      g.__swFocusCalls = 0
      g.__swOpenCalls = 0
      g.__origClientFocus = g.WindowClient.prototype.focus
      g.__origOpenWindow = g.clients.openWindow
      g.WindowClient.prototype.focus = function (...args: unknown[]) {
        g.__swFocusCalls++
        return g.__origClientFocus.apply(this, args)
      }
      g.clients.openWindow = function (...args: unknown[]) {
        g.__swOpenCalls++
        return g.__origOpenWindow.apply(this, args)
      }
    })
    await page.evaluate(() => {
      const w = window as any
      w.__pageFocusCalls = 0
      const origFocus = w.focus.bind(w)
      w.focus = () => {
        w.__pageFocusCalls++
        return origFocus()
      }
    })
    const swNotifications = (tag: string) =>
      worker.evaluate(async t => {
        const list = await (globalThis as any).registration.getNotifications({ tag: t })
        return list.map((n: any) => ({
          title: n.title,
          tag: n.tag,
          body: n.body,
          requireInteraction: n.requireInteraction,
          actions: Array.from(n.actions ?? [], (a: any) => ({ action: a.action, title: a.title })),
          data: n.data,
        }))
      }, tag)
    const dispatchClick = (tag: string, action?: string) =>
      worker.evaluate(async ({ t, a }) => {
        const g = globalThis as any
        const list = await g.registration.getNotifications({ tag: t })
        if (list.length !== 1) return { count: list.length, waits: 0 }
        const ev = new g.NotificationEvent('notificationclick', a ? { notification: list[0], action: a } : { notification: list[0] })
        const waits: Promise<unknown>[] = []
        Object.defineProperty(ev, 'waitUntil', {
          configurable: true,
          value: (p: Promise<unknown>) => {
            waits.push(Promise.resolve(p))
          },
        })
        g.dispatchEvent(ev)
        await Promise.all(waits)
        return { count: list.length, waits: waits.length }
      }, { t: tag, a: action })
    const swCounts = () => worker.evaluate(() => ({ focus: (globalThis as any).__swFocusCalls as number, open: (globalThis as any).__swOpenCalls as number }))
    const pageFocusCalls = () => page!.evaluate(() => (window as any).__pageFocusCalls as number)
    const pendingCount = () =>
      worker.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('mindpage-notification-clicks', 1)
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains('pending')) req.result.createObjectStore('pending', { keyPath: 'seq', autoIncrement: true })
          }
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
        } finally {
          db.close()
        }
      })

    await run({ page, createdIds, rowDialogs, saved, swNotifications, dispatchClick, swCounts, pageFocusCalls, pendingCount })
    expect(errors, 'no console errors or pageerrors').toEqual([])
  } finally {
    if (sw) {
      await sw
        .evaluate(() => {
          const g = globalThis as any
          if (g.__origClientFocus) g.WindowClient.prototype.focus = g.__origClientFocus
          if (g.__origOpenWindow) g.clients.openWindow = g.__origOpenWindow
          delete g.__origClientFocus
          delete g.__origOpenWindow
          delete g.__swFocusCalls
          delete g.__swOpenCalls
        })
        .catch(() => {})
    }
    if (page) {
      const left = await page
        .evaluate(() => {
          const all = ((window as any).__items as any[]) ?? []
          const ids = all.map(i => i.savedId).filter(Boolean) as string[]
          for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
          return ids
        })
        .catch(() => [] as string[])
      for (const id of left) createdIds.add(id)
    }
    await swBrowser.close()
    const userDocs = await firestore()
      .collection('items')
      .where('user', '==', user.uid)
      .get()
      .then(s => s.docs.map(d => d.id))
      .catch(() => {
        undeleted++
        return [] as string[]
      })
    for (const id of userDocs) createdIds.add(id)
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => void undeleted++)
    }
    await firestore()
      .collection('users')
      .doc(user.uid)
      .delete()
      .catch(() => void undeleted++)
  }
  expect(undeleted, 'no server-side cleanup delete refused').toBe(0)
}

test('worker notification "Done" completes an emulator todo quietly without focusing', async ({ context: laneContext }, testInfo) => {
  await withSwNotifyActionEnv(laneContext, testInfo.project.use.baseURL, NOTIFY_DONE_USER, ['e2e-sw-done-store'], async ({ page, createdIds, rowDialogs, saved, swNotifications, dispatchClick, swCounts, pageFocusCalls, pendingCount }) => {
    const LABEL = '#e2e_sw_done'
    await page.evaluate(text => { window._create('#done'); window._create(text) }, `${LABEL}\n#todo close out the checklist`)
    await expect.poll(() => savedId(page, LABEL), { message: 'todo saved', timeout: 30_000 }).toBeTruthy()
    const todoId = (await savedId(page, LABEL))!
    createdIds.add(todoId)
    await saved()
    await expect
      .poll(() => page.evaluate(id => (window._item('#todoer') as any)?.store?.notify_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? null, todoId), {
        message: 'notifier recorded initial todo state',
        timeout: 30_000,
      })
      .toBe('|main')

    await writeStore(
      'e2e-sw-done-store',
      `global_store_${todoId}`,
      { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 1, surfaced: 1, updated: Date.now(), worktree: null, phase: 'idle', acked: {} } } },
      NOTIFY_DONE_USER,
      NOTIFY_DONE_SECRET,
    )
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'question notification offers standalone Done button', timeout: 30_000 })
      .toEqual([{ title: '[question] close out the checklist', tag: `todoer:${todoId}`, body: LABEL, requireInteraction: true, actions: [{ action: 'done', title: 'Done' }], data: { source: 'todoer', item: todoId } }])

    expect(await dispatchClick(`todoer:${todoId}`, 'done'), 'worker handled quiet done action').toEqual({ count: 1, waits: 1 })
    expect(await swNotifications(`todoer:${todoId}`), 'done click closed notification').toEqual([])
    await expect
      .poll(() => page.evaluate(id => { const it = (window.__items as any[]).find(x => x.savedId === id); return it ? { text: it.text, savedText: it.savedText, saving: !!it.saving || !!it.saveTask || !!it.unackedWrites?.length } : null }, todoId), {
        message: 'todo rewritten to #done and saved without deletion',
        timeout: 30_000,
      })
      .toEqual({ text: `${LABEL}\n#done close out the checklist`, savedText: `${LABEL}\n#done close out the checklist`, saving: false })
    expect(await swCounts(), 'done action neither focused nor opened a window').toEqual({ focus: 0, open: 0 })
    expect(await pageFocusCalls(), 'done action did not call window.focus').toBe(0)
    expect(await page.evaluate(() => (window as any).MindBox.get()), 'MindBox unchanged on done action').toBe('')
    expect(await pendingCount(), 'done action left no stored pending click').toBe(0)
    expect(rowDialogs, 'only /notify on confirmation dialog fired').toHaveLength(1)
  })
})

test('worker notification "Clear bell" clears a waiting item row quietly without focusing and clips body at 500 chars', async ({ context: laneContext }, testInfo) => {
  await withSwNotifyActionEnv(laneContext, testInfo.project.use.baseURL, NOTIFY_BELL_USER, [], async ({ page, createdIds, rowDialogs, saved, swNotifications, dispatchClick, swCounts, pageFocusCalls, pendingCount }) => {
    const LABEL = '#e2e_sw_bell'
    const longBody = 'b'.repeat(520)
    await page.evaluate(text => void window._create(text), `${LABEL}\n${longBody}`)
    await expect.poll(() => savedId(page, LABEL), { message: 'note saved', timeout: 30_000 }).toBeTruthy()
    const noteId = (await savedId(page, LABEL))!
    createdIds.add(noteId)
    await saved()
    await expect
      .poll(() => page.evaluate(() => { const td = window._item('#todoer', true) as any; return !!td?.store?.item_seen && !!td?._global_store?.items_base && !td?.saving_global_store }), {
        message: 'item notifier baseline and items_base stand',
        timeout: 30_000,
      })
      .toBe(true)
    const { localId, noteHash } = await page.evaluate(id => {
      const it = window._item('id:' + id, true) as any
      return { localId: it.id as string, noteHash: String(it.hash) }
    }, noteId)
    const todoerId = (await savedId(page, '#todoer'))!
    const todoerStoreName = `global_store_${todoerId}`
    const todoerDoc = (await storeDocId(todoerStoreName, NOTIFY_BELL_USER, NOTIFY_BELL_SECRET))!
    createdIds.add(todoerDoc)
    const todoerStore = await serverStore(todoerStoreName, NOTIFY_BELL_USER, NOTIFY_BELL_SECRET)
    const stampAt = Date.now()
    await writeStore(
      todoerDoc,
      todoerStoreName,
      { ...todoerStore, _agent: { ...todoerStore?._agent, wrote: { [noteId]: { by: 'watcher', at: stampAt, hash: noteHash } } } },
      NOTIFY_BELL_USER,
      NOTIFY_BELL_SECRET,
    )
    await expect
      .poll(async () => {
        const list = await swNotifications(`todoer:${noteId}`)
        if (list.length !== 1) return null
        const n = list[0]
        return { title: n.title, body: n.body, actions: n.actions, source: n.data.source, item: n.data.item, bellOk: typeof n.data.bell === 'string' && /^i:[0-9a-f]{1,8}:[0-9a-f]{1,8}$/.test(n.data.bell) }
      }, { message: 'item notification clips body at 500 chars and offers Clear bell', timeout: 30_000 })
      .toEqual({ title: `[item] ${LABEL}`, body: 'b'.repeat(499) + '…', actions: [{ action: 'bell', title: 'Clear bell' }], source: 'todoer', item: noteId, bellOk: true })
    await expect(page.locator(`.todoer-widget .list-item-container[data-id="${localId}"][data-waits="item"]`), 'waiting item row shown').toHaveCount(1, { timeout: 15_000 })

    expect(await dispatchClick(`todoer:${noteId}`, 'bell'), 'worker handled quiet bell action').toEqual({ count: 1, waits: 1 })
    expect(await swNotifications(`todoer:${noteId}`), 'bell click closed notification').toEqual([])
    await expect(page.locator(`.todoer-widget .list-item-container[data-id="${localId}"][data-waits="item"]`), 'waiting item row cleared').toHaveCount(0, { timeout: 15_000 })
    await saved()
    await expect
      .poll(async () => (await serverStore(`global_store_${noteId}`, NOTIFY_BELL_USER, NOTIFY_BELL_SECRET))?._todoer?.cleared_items ?? null, {
        message: 'stamp wait key persisted server-side',
        timeout: 30_000,
      })
      .toEqual([`item|${stampAt}|${noteHash}`])
    expect(await swCounts(), 'bell action neither focused nor opened a window').toEqual({ focus: 0, open: 0 })
    expect(await pageFocusCalls(), 'bell action did not call window.focus').toBe(0)
    expect(await page.evaluate(() => (window as any).MindBox.get()), 'MindBox unchanged on bell action').toBe('')
    expect(await pendingCount(), 'bell action left no stored pending click').toBe(0)
    expect(rowDialogs, 'only /notify on confirmation dialog fired').toHaveLength(1)
  })
})

test('worker notification "Snooze" focuses window, selects todo, and opens the snooze dialog', async ({ context: laneContext }, testInfo) => {
  await withSwNotifyActionEnv(laneContext, testInfo.project.use.baseURL, NOTIFY_SNOOZE_USER, ['e2e-sw-snooze-store'], async ({ page, createdIds, rowDialogs, saved, swNotifications, dispatchClick, swCounts, pageFocusCalls, pendingCount }) => {
    const LABEL = '#e2e_sw_snooze'
    await page.evaluate(text => void window._create(text), `${LABEL}\n#todo revisit tomorrow`)
    await expect.poll(() => savedId(page, LABEL), { message: 'todo saved', timeout: 30_000 }).toBeTruthy()
    const todoId = (await savedId(page, LABEL))!
    createdIds.add(todoId)
    await saved()
    const due = Date.now() + 20_000
    await writeStore('e2e-sw-snooze-store', `global_store_${todoId}`, { _todoer: { snoozed: due, notify: true, snooze_count: 1 } }, NOTIFY_SNOOZE_USER, NOTIFY_SNOOZE_SECRET)
    await expect
      .poll(() => page.evaluate(id => (window._item('#todoer') as any)?.store?.snooze_seen?.[window._item('id:' + id, true)?.id ?? ''] ?? 0, todoId), {
        message: 'notifier recorded active snooze deadline',
        timeout: 30_000,
      })
      .toBe(due)
    const wokeAt = Date.now()
    const storeDoc = (await storeDocId(`global_store_${todoId}`, NOTIFY_SNOOZE_USER, NOTIFY_SNOOZE_SECRET)) ?? 'e2e-sw-snooze-store'
    createdIds.add(storeDoc)
    await writeStore(storeDoc, `global_store_${todoId}`, { _todoer: { snoozed: 0, unsnoozed: wokeAt, notify: true, snooze_count: 1, wake: { by: 'timer', at: wokeAt } } }, NOTIFY_SNOOZE_USER, NOTIFY_SNOOZE_SECRET)
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'unsnoozed notification offers Snooze button', timeout: 30_000 })
      .toEqual([{ title: '[unsnoozed] revisit tomorrow', tag: `todoer:${todoId}`, body: LABEL, requireInteraction: true, actions: [{ action: 'snooze', title: 'Snooze' }], data: { source: 'todoer', item: todoId, snooze: { count: 1, surfaced: 0 } } }])

    expect(await dispatchClick(`todoer:${todoId}`, 'snooze'), 'worker handled focusing snooze action').toEqual({ count: 1, waits: 1 })
    expect(await swNotifications(`todoer:${todoId}`), 'snooze click closed notification').toEqual([])
    await expect
      .poll(() => page.evaluate(() => (window as any).MindBox.get()), { message: 'snooze click selected todo', timeout: 15_000 })
      .toMatch(new RegExp(`^${LABEL} ?$`))
    expect(await swCounts(), 'snooze action focused the window once and opened none').toEqual({ focus: 1, open: 0 })
    expect(await pageFocusCalls(), 'snooze action called window.focus once').toBe(1)
    expect(await pendingCount(), 'snooze action deleted pending click after ack').toBe(0)
    await expect(page.locator('.snooze-modal'), 'snooze dialog opened after selection').toBeVisible({ timeout: 10_000 })
    const beforePick = Date.now()
    await page.locator('.snooze-modal .button', { hasText: /^1h$/ }).click()
    await expect(page.locator('.snooze-modal'), 'snooze dialog closed after choosing 1h').toBeHidden({ timeout: 10_000 })
    await saved()
    await expect
      .poll(async () => (await serverStore(`global_store_${todoId}`, NOTIFY_SNOOZE_USER, NOTIFY_SNOOZE_SECRET))?._todoer?.snoozed ?? 0, {
        message: 'todo snoozed in emulator store',
        timeout: 30_000,
      })
      .toBeGreaterThan(beforePick + 30 * 60_000)
    expect(rowDialogs, 'only /notify on confirmation dialog fired').toHaveLength(1)
  })
})

const cleanupFixtures = async (page: Page, localIds: string[], serverIds: Iterable<string>, label: string): Promise<number> => {
  await userSet(page, '')
  const allIdle = () =>
    page.evaluate(() => window.__items.every((item: any) => item.savedId && !item.saving && !item.saveTask && !item.unackedWrites?.length))
  await expect.poll(allIdle, { timeout: 30_000 }).toBe(true)
  for (const lid of localIds) {
    await page.evaluate(id => window._item('id:' + id, true)?.delete(false), lid)
  }
  const sids = [...serverIds]
  const remaining = async () => {
    const localLeft = await page.evaluate(ids => ids.filter(id => window._item('id:' + id, true) != null), localIds)
    const snaps = await Promise.all(sids.map(id => firestore().collection('items').doc(id).get()))
    const serverLeft = sids.filter((_, i) => snaps[i]!.exists)
    return { localLeft, serverLeft }
  }
  // Let browser delete(false) commits finish on Firestore before any Admin fallback,
  // propagating read/evaluate failures and reporting any remaining IDs before fallback
  let pollReadErr: unknown = null
  try {
    await expect
      .poll(
        async () => {
          try {
            const cur = await remaining()
            pollReadErr = null
            return cur.localLeft.length === 0 && cur.serverLeft.length === 0
          } catch (err) {
            pollReadErr = err
            throw err
          }
        },
        { timeout: 10_000 },
      )
      .toBe(true)
  } catch (err) {
    if (pollReadErr) throw pollReadErr
    if (!/Timed out|toBe\(true\)/.test(String(err))) throw err
  }
  const left = await remaining()
  if (left.localLeft.length > 0 || left.serverLeft.length > 0) {
    console.log('CLEANUP_FALLBACK_REMAINING', label, JSON.stringify(left))
  }
  let refusedDeletes = 0
  for (const sid of left.serverLeft) {
    try {
      await firestore().collection('items').doc(sid).delete()
    } catch {
      refusedDeletes++
    }
  }
  await expect
    .poll(remaining, { message: `${label} removed locally and on server`, timeout: 15_000 })
    .toEqual({ localLeft: [], serverLeft: [] })
  return refusedDeletes
}

// BIN BUTTONS, j/k ROW KEYS, SELECT-NEXT AFTER ACTIONS, AND SELECTED ROW BAR (2026-11-24):
// runs in a desktop context with `hasTouch: false` (this spec's file-level `test.use` enables touch
// for phase c4, which would otherwise make `(pointer: coarse)` true) so wide/narrow desktop layout
// and mouse-sized corner buttons are genuinely exercised. The next row reuses BIN_USER on a
// phone-sized coarse-pointer touch page.
test('bin buttons on wide and narrow windows, j/k row keys, select-next after actions, and selected row frame', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: false })
  const page = await context.newPage()
  const dialogs: string[] = []
  const errors: string[] = []
  const answer = { accept: false }
  page.on('dialog', dialog => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`)
    void (dialog.type() == 'beforeunload' || answer.accept ? dialog.accept() : dialog.dismiss())
  })
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, BIN_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'desktop context has fine pointer').toBe(false)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    expect(await install(page, 'vault'), '/_install vault').toBeNull()
    expect(await install(page, 'logger'), '/_install logger').toBeNull()
    const saved = () =>
      expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    // Install a recording window._on_key BEFORE the reload so #todoer wraps it on load
    await page.addInitScript(() => {
      const w = window as any
      if (w.__rk_prior_installed) return
      w.__rk_prior_installed = true
      const seen: string[] = (w.__rk_prior_keys = [])
      const prev = w._on_key
      w._on_key = (key: string, e: KeyboardEvent) => {
        seen.push(key)
        return typeof prev == 'function' ? prev(key, e) : undefined
      }
    })
    await page.reload()
    await loaded(page)
    // ignore transient dependency-order messages logged while /_install created items one by one
    errors.length = 0
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    // fresh bridge status so #vault's sparkle is drawn on desktop too (#vault pulls in #status)
    await page.evaluate(() => {
      const s = window._item('#status', true) as any
      const v = window._item('#vault', true) as any
      s._global_store._status = { hosts: { e2e: { publisher: 'bridge', updated: Date.now() } } }
      v._global_store._bridge = { host: 'e2e' }
      ;(window as any)._vault_sparkle?.show?.()
    })
    await expect(page.locator('[data-vault-sparkle="node"]'), 'desktop sparkle visible').toBeVisible()
    await expect(page.locator('[data-key-buttons="reload"]'), 'desktop hides reload button').toBeHidden()
    const desktopSparkle = await page.evaluate(() => {
      const r = document.querySelector('[data-vault-sparkle="node"]')!.getBoundingClientRect()
      return [Math.round(window.innerWidth - r.right), Math.round(window.innerHeight - r.bottom), Math.round(r.width), Math.round(r.height)]
    })
    expect(desktopSparkle, 'desktop sparkle corner button is 24 px at 14/10').toEqual([14, 10, 24, 24])

    for (const text of ['#done completed items', '#bl_task\n#todo fix the cache', '#bl_other\n#todo write the release note', '#bl_third\n#todo a todo to delete', '#bl_note an item no list holds']) {
      await page.evaluate(text => void window._create(text), text)
    }
    for (const name of ['#bl_task', '#bl_other', '#bl_third', '#bl_note']) {
      await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    }
    await expect.poll(() => page.locator('.todoer-widget .list-item-container').count(), { timeout: 30_000 }).toBe(3)
    // ensure rows_since and bells_base baselines are recorded before creating the waiting reply chat and todo bell
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const st = (window._item('#todoer') as any)?._global_store
            return (st?.rows_since ?? 0) > 0 && !!st?.bells_base
          }),
        { timeout: 30_000 },
      )
      .toBe(true)
    const REPLY_CHAT = "#bl_reply/0 #_chat #_agent/vault\n<<user>> hi\n<<agent('vault/default · run ab12cd34 · 1s')>>\n<!--inert-->\nThe reply.\n<!--/inert-->"
    await page.evaluate(text => void window._create(text), REPLY_CHAT)
    await expect.poll(() => savedId(page, '#bl_reply/0'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => page.locator('.todoer-widget').first().locator('.list-item-container').count(), { timeout: 30_000 }).toBe(4)
    // wait for the widget's initial four-row order to persist so a later render cannot re-rank rows0 after j/k
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const sc = document.querySelector('.todoer-widget')?.closest('.super-container')
            const id = sc?.id?.replace(/^super-container-/, '')
            const pin = id ? (window._item(id, true) as any) : null
            return (pin?._global_store?._todoer?.['#todo']?.split(',').filter(Boolean).length ?? 0) >= 4
          }),
        { message: 'initial four-row order persisted before j/k checks', timeout: 10_000 },
      )
      .toBe(true)

    // #todoer's own page js_table shows no private bin-button definitions and introduces no missing tags
    const todoerPage = await page.evaluate(() => {
      const t = window._item('#todoer', true) as any
      return {
        listsPrivate: /_BIN_BUTTONS|_bin_buttons|_BIN_KEYS|_history_url|_row_buttons|_row_sequence|_row_now|_row_has|_row_can|_row_goes|_ROW_SHORTCUTS|_BIN_REFUSAL|_LIST_BINS|_todo_list|_todo_buttons|_todo_log_text|_unsnooze_for_bell|_shown_bell|_watch_list_visibility|_log_done/.test(
          t?.elem?.innerText ?? '',
        ),
        missing: t?.missingTags ?? [],
      }
    })
    expect(todoerPage, '#todoer page has no leaked private bin-button definitions or missing tags').toEqual({ listsPrivate: false, missing: [] })

    const guest = (name: string) => page.locator(`.key-buttons-guests > button[data-guest="${name}"]`)
    const guestState = () =>
      page.evaluate(() => {
        const g = document.querySelector('.key-buttons-guests') as HTMLElement | null
        const bg = document.querySelector('.key-buttons-bg') as HTMLElement | null
        const floor = bg?.querySelector('.key-buttons-bg-floor') as HTMLElement | null
        const strip = document.querySelector('.key-buttons-nav') as HTMLElement | null
        const btns = [...(g?.children ?? [])] as HTMLElement[]
        const last = btns[btns.length - 1]?.getBoundingClientRect()
        const firstNav = strip?.children[0]?.getBoundingClientRect()
        return {
          hidden: g?.hidden ?? true,
          cls: g?.className ?? null,
          bgCls: bg?.className ?? null,
          floorShown: !!floor && getComputedStyle(floor).display != 'none',
          ownPiece: !!document.querySelector('.todoer-bin-buttons'),
          names: btns.map(b => b.dataset.guest ?? ''),
          titles: btns.map(b => b.title),
          colors: Object.fromEntries(btns.map(b => [b.dataset.guest ?? '', getComputedStyle(b).color])),
          gapToStrip: last && firstNav ? Math.round(firstNav.left - last.right) : null,
        }
      })
    const guestBoxes = () =>
      page.evaluate(() => {
        const g = document.querySelector('.key-buttons-guests') as HTMLElement | null
        const bg = document.querySelector('.key-buttons-bg') as HTMLElement | null
        const pane = bg?.querySelector('.key-buttons-bg-pane') as HTMLElement | null
        const floor = bg?.querySelector('.key-buttons-bg-floor') as HTMLElement | null
        const strip = document.querySelector('.key-buttons-nav') as HTMLElement | null
        const rect = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height })
        const items = [...(g?.children ?? [])]
          .map(el => ({ name: (el as HTMLElement).dataset.guest ?? '', box: rect(el.getBoundingClientRect()) }))
          .sort((a, b) => a.box.left - b.box.left)
        const byName = Object.fromEntries(items.map(i => [i.name, i.box]))
        const gaps = items.slice(1).map((item, i) => Math.round(item.box.left - items[i]!.box.right))
        const firstNav = strip?.children[0]?.getBoundingClientRect()
        const last = items[items.length - 1]?.box ?? null
        return {
          visual: items.map(i => i.name),
          gaps,
          up: byName.up ?? null,
          down: byName.down ?? null,
          groupLeft: items[0]?.box.left ?? null,
          groupRight: last?.right ?? null,
          paneLeft: pane ? Math.round(pane.getBoundingClientRect().left) : null,
          paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : null,
          floorWidth: floor ? Math.round(floor.getBoundingClientRect().width) : null,
          gapToStrip: last && firstNav ? Math.round(firstNav.left - last.right) : null,
        }
      })
    const mainRowNames = () =>
      page.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !w._snoozed && !w._delegated)
        return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      })
    const boxNow = () => page.evaluate(() => (window as any).MindBox.get().trim())
    const unfocus = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    const itemText = (name: string) =>
      page.evaluate(name => {
        const it = (window as any).__items.find((i: any) => i.name == name)
        return it ? { text: it.text, saved: it.savedText, editing: !!it.editing } : null
      }, name)

    // 1. j and k shortcuts + up/down buttons (Point 5)
    const rows0 = await mainRowNames()
    expect(rows0.length, 'four rows in main list').toBe(4)
    expect(await page.evaluate(() => typeof (window as any)._on_key), '_on_key hook installed').toBe('function')
    await userSet(page, '')
    await expect.poll(() => guestState().then(s => [s.hidden, s.names, s.colors.up, s.colors.down]), { timeout: 5_000 }).toEqual([
      false,
      ['dnd', 'up', 'down'],
      'rgb(255, 255, 255)',
      'rgb(255, 255, 255)',
    ])
    await guest('down').click()
    await expect.poll(boxNow, { message: 'down button with no selection selects first row of main list', timeout: 5_000 }).toBe(rows0[0])
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    await page.keyboard.press('j')
    await expect.poll(boxNow, { message: 'plain j with no selection selects first row of main list', timeout: 5_000 }).toBe(rows0[0])
    await expect.poll(() => guestState().then(s => [s.colors.up, s.colors.down]), { message: 'first row lights both up and down (cycling)', timeout: 5_000 }).toEqual([
      'rgb(255, 255, 255)',
      'rgb(255, 255, 255)',
    ])
    await page.keyboard.press('k')
    await expect.poll(boxNow, { message: 'k at top of list wraps round to last row', timeout: 5_000 }).toBe(rows0[3])
    await page.keyboard.press('j')
    await expect.poll(boxNow, { message: 'j at bottom of list wraps round to first row', timeout: 5_000 }).toBe(rows0[0])
    await page.keyboard.press('j')
    await expect.poll(boxNow, { message: 'j steps to second row', timeout: 5_000 }).toBe(rows0[1])
    await page.keyboard.press('k')
    await expect.poll(boxNow, { message: 'k steps back to first row', timeout: 5_000 }).toBe(rows0[0])
    await guest('down').click()
    await expect.poll(boxNow, { message: 'down button steps to second row', timeout: 5_000 }).toBe(rows0[1])
    await guest('up').click()
    await expect.poll(boxNow, { message: 'up button steps back to first row', timeout: 5_000 }).toBe(rows0[0])
    // empty box -> k selects last row of main list; j at bottom wraps round to first row
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    await page.keyboard.press('k')
    await expect.poll(boxNow, { message: 'plain k with no selection selects last row of main list', timeout: 5_000 }).toBe(rows0[3])
    await expect.poll(() => guestState().then(s => [s.colors.up, s.colors.down]), { message: 'last row lights both up and down (cycling)', timeout: 5_000 }).toEqual([
      'rgb(255, 255, 255)',
      'rgb(255, 255, 255)',
    ])
    await page.keyboard.press('j')
    await expect.poll(boxNow, { message: 'j at bottom wraps round to first row', timeout: 5_000 }).toBe(rows0[0])
    // unlisted saved item in box -> treated as no row selected for j/k; shows history, dnd, and global up/down buttons
    await userSet(page, '#bl_note')
    await expect.poll(() => guestState().then(s => [s.hidden, s.names]), { message: 'unlisted saved item shows history, dnd, and global up/down buttons', timeout: 5_000 }).toEqual([false, ['history', 'dnd', 'up', 'down']])
    await unfocus()
    await page.keyboard.press('j')
    await expect.poll(boxNow, { message: 'j with unlisted item selects first row of main list', timeout: 5_000 }).toBe(rows0[0])
    // modifiers ignored; focused field keeps j
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    await page.keyboard.press('Shift+Alt+KeyJ')
    await page.keyboard.press('Control+j')
    await page.waitForTimeout(200)
    expect(await boxNow(), 'modified j/k do not select a row').toBe('')
    await page.locator('.header .backdrop').first().click()
    await expect(page.locator('#textarea-mindbox')).toBeFocused()
    await page.keyboard.press('j')
    expect(await boxNow(), 'focused MindBox keeps typed j').toBe('j')
    await userSet(page, '')
    await unfocus()

    // 2. Selected row frame: 1 px solid #6c6 frame (no box-shadow bar) over a faint green tint
    //    with all four corners round and ZERO layout change (first row beside the item's number AND
    //    a later row); opaque #1a241a tint and transparent border when grabbed or dragged; dashed
    //    placeholder without frame/tint and round corners; bin look on #171717 with round corners
    //    over a bin; 4 px of room at a row's right, for which a long row gives up no text (its
    //    border box ends 4 px beyond the list right edge, its text is cut where it was).
    const mainWidget = page.locator('.todoer-widget').first()
    const selectedItem = '.todoer-widget .list-item-container.selected > .list-item'
    const laterIdx = rows0.indexOf('#bl_other')
    expect(laterIdx, '#bl_other is a later row (not row 0)').toBeGreaterThan(0)
    const measureRow = (rowIndex: number) =>
      page.evaluate(idx => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w._snoozed && !w._delegated)!
        const list = main.querySelector('.list') as HTMLElement
        const container = main.querySelectorAll('.list > .list-item-container')[idx] as HTMLElement
        const item = container.querySelector('.list-item') as HTMLElement
        const tag = item.querySelector('mark:not(.age):not(.waits)') as HTMLElement
        const lr = list.getBoundingClientRect()
        const ir = item.getBoundingClientRect()
        const tr = tag.getBoundingClientRect()
        const c = getComputedStyle(item)
        const sc = main.closest('.super-container') as HTMLElement
        const menu = sc.querySelector('.item-menu') as HTMLElement | null
        const menuIdx = sc.querySelector('.item-menu > .index') as HTMLElement | null
        const mr = menu?.getBoundingClientRect() ?? null
        return {
          selected: container.classList.contains('selected'),
          listLeft: lr.left,
          itemLeft: ir.left,
          itemLeftInList: ir.left - lr.left,
          itemWidth: ir.width,
          tagLeft: tr.left,
          tagLeftInList: tr.left - lr.left,
          borderWidth: c.borderWidth,
          margin: c.margin,
          padding: c.padding,
          menuPresent: !!menuIdx && (menuIdx.textContent ?? '').trim().length > 0,
          besideNumber: mr ? ir.top < mr.bottom && ir.bottom > mr.top : false,
        }
      }, rowIndex)
    const pinnedClip = (scroll: boolean) =>
      page.evaluate(doScroll => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w._snoozed && !w._delegated)!
        const sc = main.closest('.super-container') as HTMLElement
        if (doScroll) sc.scrollIntoView({ block: 'center' })
        const r = sc.getBoundingClientRect()
        const pad = 10
        const x = Math.max(0, Math.floor(r.left - pad))
        const y = Math.max(0, Math.floor(r.top - pad))
        return {
          x,
          y,
          width: Math.min(window.innerWidth - x, Math.ceil(r.width + 2 * pad)),
          height: Math.min(window.innerHeight - y, Math.ceil(r.height + 2 * pad)),
        }
      }, scroll)
    const rowStyle = (sel: string) =>
      page.evaluate(sel => {
        const el = document.querySelector(sel) as HTMLElement | null
        if (!el) return null
        const c = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return {
          shadow: c.boxShadow,
          bg: c.backgroundColor,
          border: c.border,
          borderColor: c.borderColor,
          color: c.color,
          radii: [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomRightRadius, c.borderBottomLeftRadius],
          h: Math.round(r.height),
        }
      }, sel)

    // Measure unselected vs selected on BOTH the first row (beside the item's number) and a later
    // row (#bl_other): selecting moves neither the row's box (left edge, width) nor its first tag
    await userSet(page, '#bl_other')
    await expect
      .poll(() => mainWidget.locator('.list-item-container').nth(laterIdx).evaluate(el => el.classList.contains('selected')), {
        message: '#bl_other row marked selected',
        timeout: 5_000,
      })
      .toBe(true)
    const firstUnselected = await measureRow(0)
    const laterSelected = await measureRow(laterIdx)
    expect(firstUnselected.menuPresent && firstUnselected.besideNumber, 'first row stands beside the pinned item number').toBe(true)

    await userSet(page, rows0[0]!)
    await expect
      .poll(() => mainWidget.locator('.list-item-container').nth(0).evaluate(el => el.classList.contains('selected')), {
        message: 'first row marked selected',
        timeout: 5_000,
      })
      .toBe(true)
    const firstSelected = await measureRow(0)
    const laterUnselected = await measureRow(laterIdx)
    if (TASKS_SHOTS) {
      console.log('TASKS_ROW_METRICS', JSON.stringify({ firstUnselected, firstSelected, laterUnselected, laterSelected }))
    }

    expect(
      {
        selected: firstSelected.selected,
        itemLeft: firstSelected.itemLeft,
        itemLeftInList: firstSelected.itemLeftInList,
        itemWidth: firstSelected.itemWidth,
        tagLeft: firstSelected.tagLeft,
        tagLeftInList: firstSelected.tagLeftInList,
        borderWidth: firstSelected.borderWidth,
        margin: firstSelected.margin,
        padding: firstSelected.padding,
      },
      'selecting the first row (beside the item number) moves neither its box nor its first tag',
    ).toEqual({
      selected: true,
      itemLeft: firstUnselected.itemLeft,
      itemLeftInList: firstUnselected.itemLeftInList,
      itemWidth: firstUnselected.itemWidth,
      tagLeft: firstUnselected.tagLeft,
      tagLeftInList: firstUnselected.tagLeftInList,
      borderWidth: firstUnselected.borderWidth,
      margin: firstUnselected.margin,
      padding: firstUnselected.padding,
    })
    expect(
      {
        selected: laterSelected.selected,
        itemLeft: laterSelected.itemLeft,
        itemLeftInList: laterSelected.itemLeftInList,
        itemWidth: laterSelected.itemWidth,
        tagLeft: laterSelected.tagLeft,
        tagLeftInList: laterSelected.tagLeftInList,
        borderWidth: laterSelected.borderWidth,
        margin: laterSelected.margin,
        padding: laterSelected.padding,
      },
      'selecting a later row moves neither its box nor its first tag',
    ).toEqual({
      selected: true,
      itemLeft: laterUnselected.itemLeft,
      itemLeftInList: laterUnselected.itemLeftInList,
      itemWidth: laterUnselected.itemWidth,
      tagLeft: laterUnselected.tagLeft,
      tagLeftInList: laterUnselected.tagLeftInList,
      borderWidth: laterUnselected.borderWidth,
      margin: laterUnselected.margin,
      padding: laterUnselected.padding,
    })
    await taskShot(page, 'bb3_selected_first_row', await pinnedClip(true))

    await userSet(page, '#bl_other')
    await expect
      .poll(() => mainWidget.locator('.list-item-container').nth(laterIdx).evaluate(el => el.classList.contains('selected')), {
        message: '#bl_other row re-selected for drag states',
        timeout: 5_000,
      })
      .toBe(true)
    const GREEN = 'rgb(102, 204, 102)' // #6c6
    const GREEN_FRAME = `1px solid ${GREEN}`
    const TINT = 'rgba(102, 204, 102, 0.1)'
    const OPAQUE_TINT = 'rgb(26, 36, 26)' // #1a241a
    const ROUND_ALL = ['4px', '4px', '4px', '4px']
    const TRANSPARENT = 'rgba(0, 0, 0, 0)'
    const selStyle = (await rowStyle(selectedItem))!
    expect(selStyle.border, 'selected row draws 1 px solid #6c6 frame').toBe(GREEN_FRAME)
    expect(selStyle.shadow, 'selected row draws no box-shadow bar').toBe('none')
    expect(selStyle.bg, 'selected row paints faint green tint').toBe(TINT)
    expect(selStyle.radii, 'selected row keeps all four corners round').toEqual(ROUND_ALL)
    // grabbed (sortable-chosen before drag movement — set by class, as zz_binlook does)
    await page.evaluate(() => document.querySelector('.todoer-widget .list-item-container.selected')!.classList.add('sortable-chosen'))
    const grabbedStyle = (await rowStyle(selectedItem))!
    expect(grabbedStyle, 'grabbed selected row keeps opaque #1a241a tint, round corners, transparent border, and no shadow').toEqual({
      shadow: 'none',
      bg: OPAQUE_TINT,
      border: `1px solid ${TRANSPARENT}`,
      borderColor: TRANSPARENT,
      color: selStyle.color,
      radii: ROUND_ALL,
      h: selStyle.h,
    })
    await page.evaluate(() => document.querySelector('.todoer-widget .list-item-container.selected')!.classList.remove('sortable-chosen'))
    // real drag of selected row: verify dragged clone keeps opaque tint/transparent border/round corners/no shadow,
    // ghost drops frame & tint with round corners and dashed #666 border, and hovering done/snooze bins
    // restores #171717 background and round corners, and adopts bin colour (#6f6 / #fa4)
    await pinnedClip(true)
    let dragging = false
    for (let attempt = 0; attempt < 5 && !dragging; attempt++) {
      const box = (await mainWidget.locator('.list-item-container.selected').boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(400)
      await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2 + 8, { steps: 5 })
      dragging = /dragging/.test((await mainWidget.getAttribute('class')) ?? '')
      if (!dragging) {
        await page.mouse.up()
        await page.waitForTimeout(400)
      }
    }
    expect(dragging, 'selected row entered real drag').toBe(true)
    const dragCloneStyle = await rowStyle('.todoer-widget .list-item-container.selected.sortable-drag > .list-item')
    const ghostStyle = await rowStyle('.todoer-widget .list-item-container.selected.sortable-ghost > .list-item')
    expect(
      [dragCloneStyle?.shadow, dragCloneStyle?.bg, dragCloneStyle?.borderColor, dragCloneStyle?.radii],
      'real dragged clone keeps opaque #1a241a tint, transparent border, round corners, and no shadow',
    ).toEqual(['none', OPAQUE_TINT, TRANSPARENT, ROUND_ALL])
    expect(
      [ghostStyle?.border, ghostStyle?.shadow, ghostStyle?.bg, ghostStyle?.radii],
      'real ghost placeholder shows dashed #666 border, round corners, no shadow, and no tint',
    ).toEqual(['1px dashed rgb(102, 102, 102)', 'none', TRANSPARENT, ROUND_ALL])
    await taskShot(page, 'bb3_selected_dragged', await pinnedClip(false))
    const doneBinBox = (await mainWidget.locator('.bin.done').boundingBox())!
    await page.mouse.move(doneBinBox.x + doneBinBox.width / 2, doneBinBox.y + doneBinBox.height / 2, { steps: 10 })
    await expect
      .poll(
        () =>
          rowStyle('.todoer-widget .list-item-container.selected.sortable-drag > .list-item').then(s => [
            s?.border,
            s?.color,
            s?.shadow,
            s?.bg,
            s?.radii,
          ]),
        {
          message: 'selected clone over done bin adopts #6f6 colour, #171717 background, round corners, and no shadow',
          timeout: 5_000,
        },
      )
      .toEqual(['1px solid rgb(102, 255, 102)', 'rgb(102, 255, 102)', 'none', 'rgb(23, 23, 23)', ROUND_ALL])
    await taskShot(page, 'bb3_selected_on_bin', await pinnedClip(false))
    const snoozeBinBox = (await mainWidget.locator('.bin.snooze').boundingBox())!
    await page.mouse.move(snoozeBinBox.x + snoozeBinBox.width / 2, snoozeBinBox.y + snoozeBinBox.height / 2, { steps: 10 })
    await expect
      .poll(
        () =>
          rowStyle('.todoer-widget .list-item-container.selected.sortable-drag > .list-item').then(s => [
            s?.border,
            s?.color,
            s?.shadow,
            s?.bg,
            s?.radii,
          ]),
        {
          message: 'selected clone over snooze bin adopts #fa4 colour, #171717 background, round corners, and no shadow',
          timeout: 5_000,
        },
      )
      .toEqual(['1px solid rgb(255, 170, 68)', 'rgb(255, 170, 68)', 'none', 'rgb(23, 23, 23)', ROUND_ALL])
    // return to list and release so #bl_other stays untouched in main list
    const listBox = (await mainWidget.locator('.list').boundingBox())!
    await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height / 2, { steps: 10 })
    await page.mouse.up()
    await expect.poll(() => mainWidget.evaluate(el => el.classList.contains('dragging')), { timeout: 5_000 }).toBe(false)

    // 2b. Short-row right padding and long-row clip edge: a short row (wider than min-width 260 px
    //     so fit-content hugs its text) leaves >= 4 px inside its right border just as at its left,
    //     both unselected and selected; a long truncated row gives up no text for it: its text is
    //     cut 1 px inside the list's right edge, as with the released items (988 px at 1280x800,
    //     measured there), and its border box ends 4 px beyond that edge
    // Create #bl_long first and wait for its save before #bl_short so the newer #bl_short takes row 0
    // and #bl_long sits below the item-number float (rowIndex >= 1), spanning the full list width
    await page.evaluate(
      () =>
        void window._create(
          '#bl_long\n#todo a very long todo row whose text runs well past the right edge of the todoer list so that it clips cleanly with an ellipsis and loses no characters',
        ),
    )
    await expect.poll(() => savedId(page, '#bl_long'), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(() => void window._create('#bl_short\n#todo check the right spacing on this short row and more'))
    await expect.poll(() => savedId(page, '#bl_short'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => mainWidget.locator('.list-item-container').count(), { timeout: 10_000 }).toBe(6)
    const measureTextBox = (label: string) =>
      page.evaluate(lbl => {
        const main = [...document.querySelectorAll('.todoer-widget')].find(
          (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
        )!
        const id = window._item(lbl, true)?.id
        const list = main.querySelector('.list') as HTMLElement
        const container = main.querySelector(`.list > .list-item-container[data-id="${id}"]`) as HTMLElement
        const item = container.querySelector('.list-item') as HTMLElement
        const lr = list.getBoundingClientRect()
        const ir = item.getBoundingClientRect()
        const range = document.createRange()
        range.selectNodeContents(item)
        const tr = range.getBoundingClientRect()
        const c = getComputedStyle(item)
        const bl = parseFloat(c.borderLeftWidth)
        const br = parseFloat(c.borderRightWidth)
        const pr = parseFloat(c.paddingRight)
        const rowIndex = [...main.querySelectorAll('.list > .list-item-container')].indexOf(container)
        return {
          rowIndex,
          selected: container.classList.contains('selected'),
          truncated: item.scrollWidth > item.clientWidth,
          fitContent: ir.width > 260 && ir.width < lr.width,
          leftInsideBorder: tr.left - (ir.left + bl),
          rightInsideBorder: ir.right - br - tr.right,
          borderRightPastList: ir.right - lr.right,
          clipEdgeX: ir.right - br - pr,
          listRight: lr.right,
        }
      }, label)
    await userSet(page, '')
    await expect.poll(() => mainWidget.locator('.list-item-container.selected').count(), { timeout: 5_000 }).toBe(0)
    const shortUnselected = await measureTextBox('#bl_short')
    expect(shortUnselected.fitContent && !shortUnselected.truncated, 'unselected short row fits its text between min-width and list width').toBe(true)
    expect(shortUnselected.leftInsideBorder, 'unselected short row text begins 4 px inside its left border').toBeCloseTo(4, 1)
    expect(shortUnselected.rightInsideBorder, 'unselected short row text ends at least 4 px inside its right border').toBeGreaterThanOrEqual(4 - 0.1)

    await userSet(page, '#bl_short')
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const id = window._item('#bl_short', true)?.id
            return !!document.querySelector(`.todoer-widget .list-item-container[data-id="${id}"].selected`)
          }),
        { timeout: 5_000 },
      )
      .toBe(true)
    const shortSelected = await measureTextBox('#bl_short')
    expect(shortSelected.selected && shortSelected.fitContent && !shortSelected.truncated, 'selected short row fits its text between min-width and list width').toBe(true)
    expect(shortSelected.leftInsideBorder, 'selected short row text begins 4 px inside its left border').toBeCloseTo(4, 1)
    expect(shortSelected.rightInsideBorder, 'selected short row text ends at least 4 px inside its right border').toBeGreaterThanOrEqual(4 - 0.1)

    await userSet(page, '#bl_long')
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const id = window._item('#bl_long', true)?.id
            return !!document.querySelector(`.todoer-widget .list-item-container[data-id="${id}"].selected`)
          }),
        { timeout: 5_000 },
      )
      .toBe(true)
    const longSelected = await measureTextBox('#bl_long')
    expect(longSelected.rowIndex, 'long row stands below row 0 (clear of the item-number float)').toBeGreaterThan(0)
    expect(longSelected.selected && longSelected.truncated, 'long row is selected and truncated with ellipsis').toBe(true)
    expect(longSelected.clipEdgeX - longSelected.listRight, 'long row text is cut 1 px inside the list right edge, as with the released items (988 px measured there at 1280x800)').toBeCloseTo(-1, 1)
    expect(longSelected.borderRightPastList, 'long row border box ends 4 px beyond the list right edge').toBeCloseTo(4, 1)

    await page.evaluate(() => {
      window._item('#bl_short', true)?.delete(false)
      window._item('#bl_long', true)?.delete(false)
    })
    await expect.poll(() => mainWidget.locator('.list-item-container').count(), { timeout: 10_000 }).toBe(4)
    await saved()

    // 3. Bell rule (Points 1 & 4): a reply row's bell removes its row and selects the next row;
    //    a todo row's bell clears its bell while keeping its row and leaving selection unchanged
    await userSet(page, '#bl_reply/0')
    await expect.poll(() => guestState().then(s => [s.names, s.titles]), { message: 'reply row gets bell, history, dnd, then fixed-end up, down', timeout: 5_000 }).toEqual([
      ['bell', 'history', 'dnd', 'up', 'down'],
      ['Clear the notification (b)', 'Show last change (h)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)'],
    ])
    expect((await guestState()).colors.bell, 'bell button is yellow #ff6').toBe('rgb(255, 255, 102)')
    await expect.poll(() => mainWidget.locator('.list-item-container.selected').count(), { timeout: 5_000 }).toBe(1)

    // Wide window fixed-end stability: stepping Down from few buttons (reply: 5) to more (todo: 8) and back
    // with Up leaves up/down boxes frozen to the pixel while the group's left edge moves; 18 px group gap before up
    const wideFew = await guestBoxes()
    expect([wideFew.visual, wideFew.gaps, wideFew.paneWidth, wideFew.gapToStrip], 'wide reply row has 18 px group gap before up/down').toEqual([
      ['bell', 'history', 'dnd', 'up', 'down'],
      [6, 6, 18, 6],
      472,
      18,
    ])
    await guest('down').click()
    await expect.poll(() => guestState().then(s => s.names), { message: 'down button steps from reply row to todo row with more buttons', timeout: 5_000 }).toEqual([
      'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down',
    ])
    const wideMore = await guestBoxes()
    expect(
      [wideMore.visual, wideMore.gaps, wideMore.up, wideMore.down, wideMore.groupLeft, wideMore.paneLeft, wideMore.paneWidth, wideMore.gapToStrip],
      'wide todo row keeps up/down fixed to the pixel while group left edge shifts left and gap before up stays 18 px',
    ).toEqual([
      ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
      [6, 6, 6, 6, 6, 18, 6],
      wideFew.up,
      wideFew.down,
      wideFew.groupLeft! - 90,
      wideFew.paneLeft! - 90,
      562,
      18,
    ])
    // clicking bare glass in the wider 18 px gap before up never reaches the page
    const wideGapX = wideMore.up!.left - 9
    const wideGapY = wideMore.up!.top + wideMore.up!.height / 2
    await page.evaluate(() => {
      ;(window as any).__st1_gap_clicks = 0
      ;(window as any).__st1_gap_fn = () => (window as any).__st1_gap_clicks++
      document.addEventListener('click', (window as any).__st1_gap_fn)
    })
    await page.mouse.click(wideGapX, wideGapY)
    expect(await page.evaluate(() => (window as any).__st1_gap_clicks), 'click on wider 18 px gap before up is blocked as bare glass').toBe(0)
    await page.evaluate(() => {
      document.removeEventListener('click', (window as any).__st1_gap_fn)
      delete (window as any).__st1_gap_clicks
      delete (window as any).__st1_gap_fn
    })
    await guest('up').click()
    await expect.poll(boxNow, { message: 'up button steps back to reply row', timeout: 5_000 }).toBe('#bl_reply/0')
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['bell', 'history', 'dnd', 'up', 'down'])
    const wideBack = await guestBoxes()
    expect([wideBack.up, wideBack.down, wideBack.groupLeft, wideBack.gaps], 'stepping back with up keeps up/down fixed and restores group left edge').toEqual([
      wideFew.up,
      wideFew.down,
      wideFew.groupLeft,
      [6, 6, 18, 6],
    ])

    const rowsBeforeReplyBell = await mainRowNames()
    const replyIdx = rowsBeforeReplyBell.indexOf('#bl_reply/0')
    const expectedAfterReplyBell = rowsBeforeReplyBell[replyIdx + 1] ?? rowsBeforeReplyBell[replyIdx - 1]
    await guest('bell').click()
    await expect.poll(() => mainWidget.locator('.list-item-container[data-waits="reply"]').count(), { message: 'bell button clears reply row', timeout: 10_000 }).toBe(0)
    await expect.poll(boxNow, { message: 'clearing a reply row bell selects the next row', timeout: 10_000 }).toBe(expectedAfterReplyBell)

    // todo row with a bell (staged via projection surfaced=1, as in WAITS_USER row): bell clears while row and selection stay
    const taskSavedId = (await savedId(page, '#bl_task'))!
    const taskStoreDoc = (await storeDocId(`global_store_${taskSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-task'
    await writeStore(
      taskStoreDoc,
      `global_store_${taskSavedId}`,
      { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } },
      BIN_USER,
      BIN_SECRET,
    )
    const taskRow = mainWidget.locator('.list-item-container', { hasText: 'fix the cache' })
    await expect(taskRow.locator('mark.waits'), 'todo row shows question bell').toHaveText('question', { timeout: 30_000 })
    await userSet(page, '#bl_task')
    await expect.poll(() => guestState().then(s => s.names), { message: 'todo with bell shows bell, history, bins, dnd, and up/down last', timeout: 5_000 }).toEqual([
      'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down',
    ])
    const wideBell = await guestBoxes()
    expect([wideBell.up, wideBell.down, wideBell.groupLeft, wideBell.paneWidth, wideBell.gaps], '9-button belled todo keeps up/down fixed and widens glass to 592').toEqual([
      wideFew.up,
      wideFew.down,
      wideFew.groupLeft! - 120,
      592,
      [6, 6, 6, 6, 6, 6, 18, 6],
    ])

    // 3b. History button and h key for every selected saved item: toggle turns on and shows the
    //     in-place view whose header links to the exact pusher address without calling window.open,
    //     belled main-list todo keeps history right after bell, fullest strip fits at 420 px
    expect(await install(page, 'pusher'), '/_install pusher for history checks').toBeNull()
    await expect.poll(() => savedId(page, '#pusher'), { message: '#pusher saved', timeout: 30_000 }).toBeTruthy()
    const pusherId = (await savedId(page, '#pusher'))!
    const pusherStoreDoc = (await storeDocId(`global_store_${pusherId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-pusher'
    await page.evaluate(() => {
      const w = window as any
      w.__hb_orig_open = window.open
      w.__hb_opened = []
      window.open = ((url?: string | URL) => {
        w.__hb_opened.push(String(url ?? ''))
        return null
      }) as typeof window.open
    })
    try {
      await writeStore(pusherStoreDoc, `global_store_${pusherId}`, { dest: 'e2e-owner/e2e-repo' }, BIN_USER, BIN_SECRET)
      await expect
        .poll(() => page.evaluate(() => (window._item('#pusher', true) as any)?._global_store?.dest ?? null), {
          message: '#pusher destination loaded in store',
          timeout: 30_000,
        })
        .toBe('e2e-owner/e2e-repo')

      // plain item selected -> history button alone, visible; toggle shows view with GitHub header link and opens no window
      const noteSavedId = (await savedId(page, '#bl_note'))!
      const expectedNoteUrl = `https://github.com/e2e-owner/e2e-repo/commits/master/items/${noteSavedId}.md`
      await userSet(page, '#bl_note')
      await expect
        .poll(() => guestState().then(s => [s.hidden, s.names, s.titles]), {
          message: 'plain item selected shows history, dnd, and global up/down buttons',
          timeout: 5_000,
        })
        .toEqual([false, ['history', 'dnd', 'up', 'down'], ['Show last change (h)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)']])
      await expect(guest('history'), 'history button visible on selected plain item').toBeVisible()
      await guest('history').click()
      await expect(page.locator('.last-change-view .lc-github'), 'pressing history button shows GitHub link in view header').toHaveAttribute(
        'href',
        expectedNoteUrl,
        { timeout: 10_000 },
      )
      expect(await page.evaluate(() => [...(window as any).__hb_opened]), 'history button opens no window itself').toEqual([])
      expect(await boxNow(), 'pressing history button leaves plain item selected').toBe('#bl_note')
      await unfocus()
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view'), 'pressing h toggles view off').toHaveCount(0, { timeout: 5_000 })
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view .lc-github'), 'pressing h toggles view on with exact address in header').toHaveAttribute(
        'href',
        expectedNoteUrl,
        { timeout: 10_000 },
      )
      expect(await page.evaluate(() => [...(window as any).__hb_opened]), 'h opens no window itself').toEqual([])
      await page.keyboard.press('h')
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })

      // main-list todo row with bell -> history right after bell, visible
      await userSet(page, '#bl_task')
      await expect
        .poll(() => guestState().then(s => s.names), {
          message: 'belled main-list todo row shows history right after bell',
          timeout: 5_000,
        })
        .toEqual(['bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'])
      await expect(guest('history'), 'history button visible on belled todo row').toBeVisible()
      await page.evaluate(() => void ((window as any).__hb_opened.length = 0))
      await guest('history').click()
      await expect(page.locator('.last-change-view .lc-github'), 'pressing history button on todo row shows exact GitHub link in header').toHaveAttribute(
        'href',
        `https://github.com/e2e-owner/e2e-repo/commits/master/items/${taskSavedId}.md`,
        { timeout: 10_000 },
      )
      expect(await page.evaluate(() => [...(window as any).__hb_opened]), 'history click on todo row opens no window').toEqual([])
      await expect(taskRow.locator('mark.waits'), 'history click leaves todo bell intact').toHaveText('question')
      await guest('history').click()
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })

      // at 420 px, the fullest strip's buttons stand on the second row, every button visible, whole, and inside
      await page.setViewportSize({ width: 420, height: 800 })
      await expect
        .poll(() => guestState().then(s => [s.cls, s.bgCls, s.floorShown, s.names]), {
          message: 'at 420 px, fullest strip moves to second row with all 9 buttons',
          timeout: 5_000,
        })
        .toEqual([
          'key-buttons-guests floor',
          'key-buttons-bg desktop floor',
          true,
          ['bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
        ])
      for (const name of ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd']) {
        await expect(guest(name), `at 420 px, ${name} button is visible`).toBeVisible()
      }
      const fit420 = await page.evaluate(() => {
        const g = document.querySelector('.key-buttons-guests') as HTMLElement
        const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement
        const btns = [...g.children]
          .map(el => {
            const r = el.getBoundingClientRect()
            return { name: (el as HTMLElement).dataset.guest ?? '', left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height }
          })
          .sort((a, b) => a.left - b.left)
        return {
          visual: btns.map(b => b.name),
          allWholeInside: btns.every(b => b.w === 24 && b.h === 24 && b.left >= 0 && b.right <= window.innerWidth && b.top >= 0 && b.bottom <= window.innerHeight),
          noOverlap: btns.slice(1).every((b, i) => b.left >= btns[i]!.right - 0.1),
          floorRight: Math.round(floor.getBoundingClientRect().right),
          innerWidth: window.innerWidth,
        }
      })
      expect(fit420, 'at 420 px, every button in the fullest strip is whole, non-overlapping, and inside the window').toEqual({
        visual: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd'],
        allWholeInside: true,
        noOverlap: true,
        floorRight: 304,
        innerWidth: 420,
      })

      // newly created labelled item kept selected in MindBox: empty while save is held, then
      // history button appears automatically once saved_id arrives (no keypress or reselect)
      await page.setViewportSize({ width: 1280, height: 800 })
      await userSet(page, '')
      await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
      const WRITES = /Firestore\/Write\/channel/
      let releaseCreate = () => {}
      const createGate = new Promise<void>(resolve => (releaseCreate = resolve))
      await page.route(WRITES, async route => {
        if (route.request().method() == 'POST') await createGate
        await route.continue()
      })
      try {
        await focusMindbox(page)
        await page.keyboard.type('#bl_new_hist freshly saved note')
        await expect(mindbox(page)).toHaveValue('#bl_new_hist freshly saved note')
        await page.keyboard.press('Control+Enter')
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const it = window._item('#bl_new_hist', true)
                const drawn = (window as any)._key_buttons_guests?.drawn ?? null
                const drawnTarget = drawn ? JSON.parse(drawn)[1] : null
                return [!!it, it?.saved_id ?? null, (window as any).MindBox.get(), !!it && drawnTarget === it.id]
              }),
            { message: 'newly created item exists unsaved with its label kept in MindBox and guests drawn for its session id', timeout: 10_000 },
          )
          .toEqual([true, null, '#bl_new_hist ', true])
        await expect
          .poll(() => guestState().then(s => [s.hidden, s.names]), {
            message: 'unsaved newly created labelled item shows dnd and global up/down before acknowledgement',
            timeout: 5_000,
          })
          .toEqual([false, ['dnd', 'up', 'down']])
      } finally {
        releaseCreate()
        await page.unroute(WRITES)
      }
      await expect.poll(() => savedId(page, '#bl_new_hist'), { message: '#bl_new_hist saved', timeout: 30_000 }).toBeTruthy()
      const newHistId = (await savedId(page, '#bl_new_hist'))!
      await expect(
        guest('history'),
        'history button appears visibly once newly created labelled item saves, with no keypress or reselect',
      ).toBeVisible({ timeout: 5_000 })
      expect(await boxNow(), 'newly created label stayed selected in MindBox').toBe('#bl_new_hist')
      await page.evaluate(() => void ((window as any).__hb_opened.length = 0))
      await guest('history').click()
      await expect
        .poll(() => guestState().then(s => s.titles), { message: 'clicking history on newly saved item switches toggle on while editor stays open', timeout: 5_000 })
        .toEqual(['Showing last change. Hide (h)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)'])
      await page.keyboard.press('Escape') // close #bl_new_hist's open editor so the in-place view shows
      await expect(page.locator('.last-change-view .lc-github'), 'closing newly saved item editor reveals its saved-id address in view header').toHaveAttribute(
        'href',
        `https://github.com/e2e-owner/e2e-repo/commits/master/items/${newHistId}.md`,
        { timeout: 10_000 },
      )
      expect(await page.evaluate(() => [...(window as any).__hb_opened]), 'clicking history on newly saved item opens no window').toEqual([])
      await guest('history').click()
      await expect(page.locator('.last-change-view')).toHaveCount(0, { timeout: 5_000 })
    } finally {
      await page.evaluate(() => {
        const w = window as any
        w._todoer_last_change = false
        w._show_last_change?.(null)
        if (w.__hb_orig_open) window.open = w.__hb_orig_open
        delete w.__hb_orig_open
        delete w.__hb_opened
        window._item('#bl_new_hist', true)?.delete(false)
      })
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate(() => void window._item('#pusher', true)?.delete(false))
      await expect.poll(() => page.evaluate(() => !window._item('#pusher', true) && !window._item('#bl_new_hist', true)), { timeout: 10_000 }).toBe(true)
      await firestore().collection('items').doc(pusherStoreDoc).delete()
      await userSet(page, '#bl_task')
      await expect.poll(() => guestState().then(s => [s.cls, s.names]), { timeout: 5_000 }).toEqual([
        'key-buttons-guests',
        ['bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
      ])
    }

    await guest('bell').click()
    await expect(taskRow.locator('mark.waits'), 'bell button clears todo bell').toHaveCount(0, { timeout: 15_000 })
    await expect(taskRow, 'todo row stays in main list after bell clear').toHaveCount(1)
    await expect.poll(() => guestState().then(s => s.names), { message: 'bell button disappears once cleared', timeout: 5_000 }).toEqual([
      'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down',
    ])
    expect(await boxNow(), 'clearing a todo row bell leaves that todo selected').toBe('#bl_task')

    // 4. Wide desktop todo bin buttons, snooze picker cancel, open-editor draft guard, and done button + select-next
    await userSet(page, '#bl_task')
    await expect.poll(() => guestState().then(s => [s.names, s.titles]), { message: 'todo row tooltips name their keys', timeout: 5_000 }).toEqual([
      ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
      ['Show last change (h)', 'Delegate to the agent (a)', 'Done (d)', 'Snooze (s)', 'Delete (x)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)'],
    ])
    const wideTodo = await guestState()
    expect(
      [wideTodo.cls, wideTodo.bgCls, wideTodo.floorShown, wideTodo.ownPiece, wideTodo.gapToStrip, wideTodo.colors.snooze],
      'wide window shows inline guest buttons group-gap from strip, orange snooze, no fallback piece',
    ).toEqual(['key-buttons-guests', 'key-buttons-bg desktop split', false, false, 18, 'rgb(255, 170, 68)'])
    // snooze button opens picker; closing without time snoozes nothing and keeps selection
    await guest('snooze').click()
    await expect(page.locator('.snooze-modal'), 'snooze button opens picker').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => (window as any)._modal_close())
    await expect(page.locator('.snooze-modal')).toBeHidden({ timeout: 5_000 })
    expect(await boxNow(), 'declined snooze keeps selection').toBe('#bl_task')
    // open #bl_task in its editor: draft refuses done, reverting to saved text allows done and selects next row
    const rowsBeforeDone = await mainRowNames()
    const taskIdx = rowsBeforeDone.indexOf('#bl_task')
    const expectedAfterDone = rowsBeforeDone[taskIdx + 1] ?? rowsBeforeDone[taskIdx - 1]
    await expect(page.locator('.container.target')).toBeVisible({ timeout: 5_000 })
    await unfocus()
    await page.keyboard.press('Enter')
    const editor = page.locator('.super-container .container.editing textarea').first()
    await expect(editor, '#bl_task editor opened').toBeVisible({ timeout: 5_000 })
    await editor.focus()
    await editor.evaluate(el => {
      const ta = el as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
    await page.keyboard.type(' typed since')
    const dlgBefore = dialogs.length
    await guest('done').click()
    await expect.poll(() => dialogs.slice(dlgBefore), { message: 'done refused with unsaved draft', timeout: 5_000 }).toEqual([
      'alert: can not complete #bl_task with unsaved changes: save or cancel your edit first',
    ])
    expect((await itemText('#bl_task'))?.saved, 'item stayed #todo while draft stood').toContain('#todo')
    expect(await boxNow(), 'refused done keeps selection').toBe('#bl_task')
    // revert editor to saved text (nothing typed differs) -> done succeeds and selects next row
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('#bl_task\n#todo fix the cache')
    await guest('done').click()
    await expect.poll(() => itemText('#bl_task').then(t => t?.saved ?? ''), { message: 'done with no unsaved diff completes and saves', timeout: 15_000 }).toContain('#done')
    await expect.poll(boxNow, { message: 'done button selects next row in list', timeout: 10_000 }).toBe(expectedAfterDone)
    await page.keyboard.press('Escape')

    // 5. Delegate via button -> selects next row with a history step (Back returns to delegated item);
    //    delegated list buttons & narrow window second row (430 px)
    //    Select #bl_note (final: true), then userSet #bl_other (pushed as a non-final entry on top of #bl_note)
    //    so #bl_other is the sole entry at the top; _delegate's write keeps it in place, and carried _select_next
    //    pushes #bl_third as its own step so Back returns to #bl_other (without carry it overwrites #bl_other and Back lands on #bl_note)
    await asUser(page, () => (window._item('#bl_note', true) as any)!.select())
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('#bl_note')
    await userSet(page, '#bl_other')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('#bl_other')
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'])
    const histIdxBeforeDelegate = await page.evaluate(() => (history.state?.index as number | undefined) ?? -1)
    // yield one macrotask before enqueue resolves so the click event dispatch has finished
    // (eventPhase === 0) when _select_next settles, just as WebCrypto v1 / real async waits do
    await page.evaluate(() => {
      const w = window as any
      const orig = w._enqueue_hidden_document
      w.__orig_enqueue_hidden_document = orig
      w._enqueue_hidden_document = async (...args: unknown[]) => {
        await new Promise(r => setTimeout(r, 30))
        return orig(...args)
      }
    })
    try {
      await guest('agent').click()
      await expect.poll(() => boxNow(), { message: 'delegate button selects remaining main row (#bl_third)', timeout: 15_000 }).toBe('#bl_third')
      await expect.poll(() => page.locator('.todoer-widget').nth(1).locator('.list-item-container').count(), { message: '#bl_other moved to delegated list', timeout: 15_000 }).toBe(1)
    } finally {
      await page.evaluate(() => {
        const w = window as any
        if (w.__orig_enqueue_hidden_document) {
          w._enqueue_hidden_document = w.__orig_enqueue_hidden_document
          delete w.__orig_enqueue_hidden_document
        }
      })
    }
    expect(
      await page.evaluate(() => (history.state?.index as number | undefined) ?? -1),
      'carried next-row selection after delegate added a history step',
    ).toBeGreaterThan(histIdxBeforeDelegate)
    await page.goBack()
    await expect.poll(boxNow, { message: 'Back returns to the delegated item (#bl_other)', timeout: 10_000 }).toBe('#bl_other')
    await restoreDone(page)
    await expect.poll(() => guestState().then(s => [s.names, s.titles[s.names.indexOf('owner')]]), { message: 'delegated row has take-back button', timeout: 5_000 }).toEqual([
      ['history', 'agent', 'owner', 'dnd', 'up', 'down'],
      'Take back from the agent (u)',
    ])
    // translucent white background on a row's tag (0.07), and the sparkle count's blue tint on a delegated row's age mark
    const markLooks = await page.evaluate(() => {
      const row = document.querySelectorAll('.todoer-widget')[1]?.querySelector('.list-item') as HTMLElement | null
      const tag = row?.querySelector('mark:not(.age):not(.waits)') as HTMLElement | null
      const age = row?.querySelector('mark.age') as HTMLElement | null
      return [
        tag ? getComputedStyle(tag).backgroundColor : null,
        age ? getComputedStyle(age).color : null,
        age ? getComputedStyle(age).backgroundColor : null,
      ]
    })
    expect(markLooks, 'delegated row tag keeps translucent white background and age mark gets sparkle blue tint').toEqual([
      'rgba(255, 255, 255, 0.07)',
      'rgb(102, 170, 255)',
      'rgba(102, 170, 255, 0.15)',
    ])
    // intermediate desktop window (496 px): below w_piece(6, split)=502 px, so the 6-button
    // delegated row stands on the second row (as does the 8-button main row, w_piece=562 px,
    // with full-width lower strip glass, clip and frame drawn to fit_w=502 px) and Down stays
    // under the same point across steps
    await page.setViewportSize({ width: 496, height: 800 })
    await expect.poll(() => guestState().then(s => [s.cls, s.bgCls, s.floorShown]), { message: 'intermediate 496 px window puts 6-button delegated row on second row', timeout: 5_000 }).toEqual([
      'key-buttons-guests floor',
      'key-buttons-bg desktop floor',
      true,
    ])
    const narrowFew = await guestBoxes()
    const stripSpan496 = await page.evaluate(() => {
      const pane = document.querySelector('.key-buttons-bg-pane') as HTMLElement | null
      const border = document.querySelector('.key-buttons-bg-svg.floor > path:last-of-type') as SVGPathElement | null
      return {
        paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : null,
        clipPath: pane ? getComputedStyle(pane).clipPath : null,
        borderWidth: border ? Math.round(border.getBBox().width) : null,
      }
    })
    expect(
      [narrowFew.visual, narrowFew.gaps, narrowFew.groupLeft, narrowFew.floorWidth, stripSpan496],
      '496 px second row puts up/down first at left 14 with 18 px group gap, 214 px floor, and unified two-floor strip spanning 502 px',
    ).toEqual([
      ['up', 'down', 'history', 'agent', 'owner', 'dnd'],
      [6, 18, 6, 6, 6],
      14,
      214,
      {
        paneWidth: 496,
        clipPath: 'path("M 0 0 H 202 A 12 12 0 0 1 214 12 V 32 A 12 12 0 0 0 226 44 H 502 V 88 H 0 Z")',
        borderWidth: 502,
      },
    ])
    const hitAt = (box: { left: number; top: number; width: number; height: number }) =>
      page.evaluate(({ x, y }) => {
        const hit = document.elementFromPoint(x, y) as HTMLElement | null
        return hit?.closest('button')?.getAttribute('data-guest') ?? null
      }, { x: box.left + box.width / 2, y: box.top + box.height / 2 })
    const downBefore = narrowFew.down!
    const upBefore = narrowFew.up!
    await guest('down').click()
    await expect.poll(() => guestState().then(s => s.names), { message: '496 px down steps to main row with 8 buttons', timeout: 5_000 }).toEqual([
      'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down',
    ])
    const narrowMore = await guestBoxes()
    expect(
      [narrowMore.visual, narrowMore.gaps, narrowMore.up, narrowMore.down, narrowMore.floorWidth, await hitAt(downBefore)],
      '496 px second row keeps up/down fixed at left, widens floor to 274 px, and keeps original Down point on Down',
    ).toEqual([['up', 'down', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd'], [6, 18, 6, 6, 6, 6, 6], upBefore, downBefore, 274, 'down'])
    await guest('up').click()
    await expect.poll(boxNow, { message: '496 px up steps back to delegated row', timeout: 5_000 }).toBe('#bl_other')
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['history', 'agent', 'owner', 'dnd', 'up', 'down'])
    const narrowBack = await guestBoxes()
    expect(
      [narrowBack.up, narrowBack.down, narrowBack.floorWidth, await hitAt(downBefore), await hitAt(upBefore)],
      '496 px up back keeps up/down fixed under their original points and restores 214 px floor',
    ).toEqual([upBefore, downBefore, 214, 'down', 'up'])
    const floorHit = await page.evaluate(() => {
      const b = document.querySelector('.key-buttons-guests > button[data-guest="owner"]')!.getBoundingClientRect()
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) as HTMLElement | null
      return hit?.closest('button')?.getAttribute('data-guest') ?? null
    })
    expect(floorHit, 'second-row owner button is reachable at its centre').toBe('owner')
    // truly narrow window (430 px, below the 480 px merge width): stays on second row with full-width strip
    await page.setViewportSize({ width: 430, height: 800 })
    await expect.poll(() => guestState().then(s => [s.cls, s.bgCls, s.floorShown]), { message: 'truly narrow 430 px window keeps bin buttons on second row', timeout: 5_000 }).toEqual([
      'key-buttons-guests floor',
      'key-buttons-bg desktop floor',
      true,
    ])
    const narrow430 = await guestBoxes()
    expect([narrow430.visual, narrow430.floorWidth, narrow430.paneWidth], '430 px second row keeps pair first with 214 px floor and 430 px lower strip').toEqual([
      ['up', 'down', 'history', 'agent', 'owner', 'dnd'],
      214,
      430,
    ])
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect.poll(() => guestState().then(s => [s.cls, s.floorShown]), { message: 'widening returns bin buttons inline', timeout: 5_000 }).toEqual(['key-buttons-guests', false])

    // give the delegated list a second row and verify pressing agent on the first row enqueues
    // one command and keeps selection on the first row (does not advance to the second)
    await page.evaluate(() => void window._create('#bl_del2\n#todo second delegated todo'))
    await expect.poll(() => savedId(page, '#bl_del2'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => mainRowNames().then(r => r.includes('#bl_del2')), { timeout: 15_000 }).toBe(true)
    await userSet(page, '#bl_del2')
    // (the MAIN row's buttons, with done among them: the delegated row selected before has an agent button
    // too, and a press on its buttons while the box names another item is refused, as it should be)
    await expect.poll(() => guestState().then(s => s.names.includes('agent') && s.names.includes('done')), { timeout: 5_000 }).toBe(true)
    await guest('agent').click()
    await expect.poll(() => page.locator('.todoer-widget').nth(1).locator('.list-item-container').count(), { message: 'delegated list holds two rows', timeout: 15_000 }).toBe(2)
    const delRowNames = await page.evaluate(() => {
      const del = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !!w._delegated)
      return [...(del?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
    expect(delRowNames, 'newly delegated #bl_del2 ranks above earlier #bl_other').toEqual(['#bl_del2', '#bl_other'])
    await userSet(page, delRowNames[0]!)
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['history', 'agent', 'owner', 'dnd', 'up', 'down'])
    await page.evaluate(() => {
      const w = window as any
      const orig = w._enqueue_hidden_document
      w.__orig_redel_enqueue = orig
      w.__redel_enq = 0
      w._enqueue_hidden_document = async (...args: unknown[]) => {
        w.__redel_enq++
        return orig(...args)
      }
    })
    try {
      await guest('agent').click()
      await expect
        .poll(() => page.evaluate(() => [(window as any).__redel_enq, !!(window as any)._todoer_bin_busy]), { message: 're-delegate enqueued once and settled', timeout: 15_000 })
        .toEqual([1, false])
    } finally {
      await page.evaluate(() => {
        const w = window as any
        if (w.__orig_redel_enqueue) {
          w._enqueue_hidden_document = w.__orig_redel_enqueue
          delete w.__orig_redel_enqueue
        }
        delete w.__redel_enq
      })
    }
    expect(await boxNow(), 're-delegating first of two delegated rows keeps selection on it').toBe(delRowNames[0])

    // Acknowledge both latest pending delegations so step 11 tests persisted order without stale local overlays
    const pendingDel = await page.evaluate(() => {
      const pend = ((window._item('#todoer', true) as any)?.store?.pending ?? {}) as Record<string, { id: string; kind: string }>
      return ['#bl_del2', '#bl_other'].map(name => {
        const it = window._item(name, true) as any
        return { name, id: (it?.id ?? '') as string, sid: (it?.saved_id ?? '') as string, pid: pend[it?.id]?.id ?? '' }
      })
    })
    expect(pendingDel.every(p => p.id && p.sid && p.pid), 'both local delegations carry pending command ids').toBe(true)
    const ackNow = Date.now()
    for (const [idx, p] of pendingDel.entries()) {
      await writeStore(
        (await storeDocId(`global_store_${p.sid}`, BIN_USER, BIN_SECRET)) ?? `e2e-bin-store-ack-${idx}`,
        `global_store_${p.sid}`,
        { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 1, surfaced: 0, updated: ackNow - (idx + 1) * 10_000, acked: { [p.pid]: 'consumed' } } } },
        BIN_USER,
        BIN_SECRET,
      )
    }
    await expect
      .poll(
        () =>
          page.evaluate(ids => {
            const pend = ((window._item('#todoer', true) as any)?.store?.pending ?? {}) as Record<string, unknown>
            return ids.every(id => !(id in pend) && !document.querySelector(`.todoer-widget .list-item-container[data-id="${id}"][data-pending]`))
          }, pendingDel.map(p => p.id)),
        { message: 'both pending delegation overlays cleared after acknowledgement', timeout: 30_000 },
      )
      .toBe(true)

    // 6. Delete button on a todo WITHOUT a unique label (as `/todo buy milk` makes with other
    //    todos present): asks confirmation; Cancel keeps the row and selection; accepting deletes
    //    it and selects the next row; real drag to done bin does not change selection
    const UNNAMED_DEL = '#todo delete via button'
    const UNNAMED_PEER = '#todo unnamed peer todo'
    for (const text of [UNNAMED_DEL, UNNAMED_PEER, '#bl_drag_a\n#todo drag next target', '#bl_drag_b\n#todo drag to done']) {
      await page.evaluate(text => void window._create(text), text)
    }
    const findByText = (needle: string) =>
      page.evaluate(needle => {
        const it = (window as any).__items.find((i: any) => i.text === needle)
        return it ? { id: it.id as string, savedId: (it.savedId ?? '') as string, name: it.name as string, labelUnique: !!it.labelUnique } : null
      }, needle)
    await expect.poll(() => findByText(UNNAMED_DEL).then(it => it?.savedId ?? ''), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => findByText(UNNAMED_PEER).then(it => it?.savedId ?? ''), { timeout: 30_000 }).toBeTruthy()
    for (const name of ['#bl_drag_a', '#bl_drag_b']) {
      await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    }
    const delTodo = (await findByText(UNNAMED_DEL))!
    expect(delTodo.labelUnique, 'delete-button fixture todo has no unique label').toBe(false)
    const delRef = 'id:' + delTodo.savedId
    const mainRowIds = () =>
      page.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w._snoozed && !w._delegated)
        return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => r.getAttribute('data-id')!)
      })
    const selectedId = () => page.evaluate(() => window._item((window as any).MindBox.get().trim(), true)?.id ?? null)
    await expect.poll(() => mainRowIds().then(r => r.length), { timeout: 15_000 }).toBe(5)
    await userSet(page, delRef)
    await expect.poll(() => guestState().then(s => s.names.includes('cancel')), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainWidget.locator('.list-item-container.selected').count(), { timeout: 5_000 }).toBe(1)
    const delDlg0 = dialogs.length
    answer.accept = false
    await guest('cancel').click()
    await expect.poll(() => dialogs.length, { message: 'delete button on unnamed todo asks confirmation', timeout: 5_000 }).toBeGreaterThan(delDlg0)
    expect(dialogs[delDlg0], 'confirm dialog names the unnamed todo').toBe(`confirm: Delete ${delTodo.name}?`)
    expect(await findByText(UNNAMED_DEL), 'declined delete keeps unnamed todo').not.toBeNull()
    expect(await mainWidget.locator(`.list-item-container[data-id="${delTodo.id}"]`).count(), 'declined delete keeps the row in the list').toBe(1)
    expect(await boxNow(), 'declined delete keeps selection on unnamed todo').toBe(delRef)
    // read DOM order AFTER selecting the unnamed todo (selecting can re-rank) right before accepting delete
    const rowsBeforeDel = await mainRowIds()
    const delIdx = rowsBeforeDel.indexOf(delTodo.id)
    const expectedAfterDelId = rowsBeforeDel[delIdx + 1] ?? rowsBeforeDel[delIdx - 1]
    answer.accept = true
    await guest('cancel').click()
    answer.accept = false
    await expect.poll(() => findByText(UNNAMED_DEL), { message: 'accepted delete removes unnamed todo', timeout: 15_000 }).toBeNull()
    await expect.poll(selectedId, { message: 'accepted delete of unnamed todo selects next row', timeout: 10_000 }).toBe(expectedAfterDelId)

    // a todo with items under it: the list's deletion asks the APP'S OWN question, the one its shortcut asks (the
    // owner, 2026-11-30: the list's deletion "does not ask about children that would be left behind and suggest
    // deleting subtree"), and no browser confirm. Cancel keeps every item, the row and the selection, and the
    // button is taken again afterwards. A subtree whose item holds, in its open editor, MORE THAN AN UNDELETE BRINGS
    // BACK is not deleted (the list_delete reviews 0 and 1: the record holds the saved text alone), by a REAL DRAG
    // of the row onto the delete bin: the item is named, nothing goes, and the row is back in the list. The item
    // is the SECOND in the deletion's order, typed into and then RUN from its editor: a Run copies the typing into
    // the item's own text, so the app's test for an unsaved editor alone says nothing of it, and a check item by
    // item would have deleted the clean first one. With no more in that editor than its saved text, Delete subtree
    // takes the todo and the items under it and selects the next row. The app's function itself answers at once
    // for an item with nothing under it, as its delete does; and its `before` is called first, so that code
    // which moves the list there does not make the deletion take another item
    const DEL_PARENT = '#bl_del_parent'
    const DEL_KID = `${DEL_PARENT}/kid`
    const DEL_SIB = `${DEL_PARENT}/sib`
    const DEL_PLAIN = '#bl_del_plain'
    const DEL_SIB_TEXT = `${DEL_SIB}\na second item under it\n\`\`\`js_input\n3 + 4\n\`\`\``
    for (const text of [`${DEL_PARENT}\n#todo delete with items under it`, `${DEL_KID}\nan item under the todo`, DEL_SIB_TEXT, `${DEL_PLAIN}\nnothing under it`]) {
      await page.evaluate(text => void window._create(text), text)
    }
    for (const name of [DEL_PARENT, DEL_KID, DEL_SIB, DEL_PLAIN]) await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    expect(
      await page.evaluate(name => {
        const out = window._item(name, true)!.delete_asking(false)
        return [typeof out, out, !!window._item(name, true)]
      }, DEL_PLAIN),
      'delete_asking on an item with nothing under it deletes at once, as delete does'
    ).toEqual(['boolean', true, false])
    const question = page.locator('.background.visible .modal')
    const under = () => page.evaluate(names => names.map(name => !!window._item(name, true)), [DEL_PARENT, DEL_KID, DEL_SIB])
    const delParentId = (await page.evaluate(name => window._item(name, true)?.id ?? null, DEL_PARENT))!
    const delParentRow = mainWidget.locator(`.list-item-container[data-id="${delParentId}"]`)
    await userSet(page, DEL_PARENT)
    await expect.poll(() => guestState().then(s => s.names.includes('cancel')), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainWidget.locator('.list-item-container.selected').count(), { timeout: 5_000 }).toBe(1)
    const askedDlg0 = dialogs.length
    await guest('cancel').click()
    await expect(question, "delete button on a todo with items under it opens the app's question").toBeVisible({ timeout: 10_000 })
    const questionText = await question.innerText()
    expect(questionText, 'the question names the todo and counts what is under it').toContain(`${DEL_PARENT} has 2 items under it that would be left behind:`)
    expect(questionText, 'the question lists the items under it').toContain(`${DEL_KID}\n${DEL_SIB}`)
    await expect(question.locator('.button.extra', { hasText: /^Delete subtree$/ }), 'the question offers the subtree').toBeVisible()
    expect(await under(), 'nothing is deleted while the question is open').toEqual([true, true, true])
    await question.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    await expect(question, 'Cancel closes the question').toBeHidden({ timeout: 5_000 })
    expect(await under(), 'Cancel keeps the todo and the items under it').toEqual([true, true, true])
    expect(await boxNow(), 'Cancel keeps the selection on the todo').toBe(DEL_PARENT)
    expect(await delParentRow.count(), 'Cancel keeps the row in the list').toBe(1)

    // the second item under the todo is opened in its editor, typed into and RUN, nothing saved; then the todo's
    // row is dragged onto the delete bin
    await userSet(page, DEL_SIB)
    await expect(page.locator('.container.target')).toBeVisible({ timeout: 5_000 })
    await unfocus()
    await page.keyboard.press('Enter')
    const sibEditor = page.locator('.super-container .container.editing textarea').first()
    await expect(sibEditor, "the second item's editor opened").toBeVisible({ timeout: 5_000 })
    await sibEditor.focus()
    await sibEditor.evaluate((el, at) => (el as HTMLTextAreaElement).setSelectionRange(at, at), DEL_SIB_TEXT.indexOf('under it') + 'under it'.length)
    await page.keyboard.type(' typed since')
    await page.keyboard.press('Alt+Enter')
    await expect(sibEditor, 'the Run leaves the typing and its output in the open editor').toHaveValue(/ typed since[^]*```_output\n7\n```/, { timeout: 10_000 })
    expect((await itemText(DEL_SIB))?.saved, 'premise: the Run saved nothing').toBe(DEL_SIB_TEXT)
    expect(
      await page.evaluate(name => {
        const it = (window as any).__items.find((i: any) => i.name == name)
        const bare = (text: string) => text.replace(/\u200B/g, '')
        return bare(it.editorText) == bare(it.text)
      }, DEL_SIB),
      "premise: after the Run the editor's text is the item's own, which the app's test for an unsaved editor compares"
    ).toBe(true)
    await pinnedClip(true)
    let delDragDone = false
    for (let attempt = 0; attempt < 5 && !delDragDone; attempt++) {
      const box = await delParentRow.boundingBox()
      if (!box) {
        await page.waitForTimeout(200)
        continue
      }
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(400)
      await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2 + 4, { steps: 5 })
      delDragDone = /dragging/.test((await mainWidget.getAttribute('class')) ?? '')
      if (!delDragDone) {
        await page.mouse.up()
        await page.waitForTimeout(400)
      }
    }
    expect(delDragDone, 'the todo with items under it entered drag for the delete bin').toBe(true)
    const cancelBox = (await mainWidget.locator('.bin.cancel').boundingBox())!
    await page.mouse.move(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2, { steps: 15 })
    await expect.poll(() => mainWidget.locator('.bin.cancel .list-item-container').count(), { message: 'the row hovered over the delete bin', timeout: 5_000 }).toBe(1)
    await page.mouse.up()
    await expect(question, "a real drop on the delete bin opens the app's question").toBeVisible({ timeout: 10_000 })
    expect(await delParentRow.count(), 'the dropped row is out of the list while the question is open').toBe(0)
    await question.locator('.button.extra', { hasText: /^Delete subtree$/ }).click()
    await expect(question, "the subtree is refused over what the second item's editor holds, and the item is named").toContainText(
      `can not delete the items under ${DEL_PARENT}: ${DEL_SIB} has unsaved changes (save or cancel that edit first)`,
      { timeout: 10_000 }
    )
    expect(await under(), 'nothing of the subtree is deleted: the clean item that stands first in its order neither').toEqual([true, true, true])
    await page.evaluate(() => (window as any)._modal_close())
    await expect(question).toBeHidden({ timeout: 5_000 })
    await expect.poll(() => delParentRow.count(), { message: 'the refused drop puts the row back in the list', timeout: 5_000 }).toBe(1)
    await expect(sibEditor, "the second item's editor keeps what was typed and the Run's output").toHaveValue(/ typed since[^]*```_output\n7\n```/)
    expect((await itemText(DEL_SIB))?.saved, "the second item's saved text is as it was").toBe(DEL_SIB_TEXT)

    // with no more in that open editor than the saved text the subtree goes, and the next row is selected
    // (an open editor's textarea is hidden while it lacks the focus, and the driver's own focus() leaves it there:
    // the focus goes through the page)
    const delSibId = (await page.evaluate(name => window._item(name, true)?.id ?? null, DEL_SIB))!
    await page.evaluate(id => (document.getElementById('textarea-' + id) as HTMLTextAreaElement).focus(), delSibId)
    await expect(page.locator(`#textarea-${delSibId}`), "the second item's editor has the focus again").toBeFocused()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.insertText(DEL_SIB_TEXT) // (as one input: typed keys would run the editor's own handling of Enter and of a tag)
    await expect
      .poll(() => page.evaluate(name => {
        const it = (window as any).__items.find((i: any) => i.name == name)
        const bare = (text: string) => text.replace(/\u200B/g, '')
        return !!it?.editing && bare(it.editorText) == bare(it.savedText)
      }, DEL_SIB), { message: "the second item's editor is open and holds its saved text", timeout: 5_000 })
      .toBe(true)
    await userSet(page, DEL_PARENT)
    await expect.poll(() => guestState().then(s => s.names.includes('cancel')), { timeout: 5_000 }).toBe(true)
    const rowsBeforeAsked = await mainRowIds()
    const askedIdx = rowsBeforeAsked.indexOf(delParentId)
    const expectedAfterAskedId = rowsBeforeAsked[askedIdx + 1] ?? rowsBeforeAsked[askedIdx - 1]
    await guest('cancel').click()
    await expect(question, 'the button is taken again: the question opens').toBeVisible({ timeout: 10_000 })
    await question.locator('.button.extra', { hasText: /^Delete subtree$/ }).click()
    await expect.poll(under, { message: 'Delete subtree takes the todo and the items under it, the open one too', timeout: 15_000 }).toEqual([false, false, false])
    await expect.poll(selectedId, { message: "the subtree's deletion selects the next row", timeout: 10_000 }).toBe(expectedAfterAskedId)
    expect(dialogs.length, "the app's questions alone were asked: no browser confirm or alert").toBe(askedDlg0)

    // the app's function calls `before` FIRST at an answer that asks for a deletion: a caller's code that deletes an
    // item standing before the root there moves every index after it, and the deletion still takes the root, and
    // with Delete subtree the items under it, and nothing else (review 1: called later, it took an unrelated item
    // and left the root). One that throws leaves everything, and the promise is false
    const CB = '#bl_cb'
    const CB_ALL = [`${CB}_a`, `${CB}_a/kid`, `${CB}_b`, `${CB}_b/kid`, `${CB}_c`, `${CB}_c/kid`, `${CB}_other`, `${CB}_p1`, `${CB}_p2`]
    for (const name of CB_ALL) await page.evaluate(text => void window._create(text), `${name}\nplain words`)
    for (const name of CB_ALL) await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    const cbThere = () => page.evaluate(names => names.filter(name => !!window._item(name, true)), CB_ALL)
    const cbIndex = (name: string) => page.evaluate(name => ((window as any).__items.find((i: any) => i.name == name)?.index as number | undefined) ?? -1, name)
    const cbAsk = (root: string, gone: string | null) =>
      page.evaluate(
        ([root, gone]) =>
          Promise.resolve(
            window._item(root!, true)!.delete_asking(false, () => {
              if (!gone) throw new Error('bl_cb: a callback that throws')
              window._item(gone, true)!.delete(false)
            })
          ),
        [root, gone] as const
      )
    for (const [root, prev] of [[`${CB}_a`, `${CB}_p1`], [`${CB}_b`, `${CB}_p2`]]) {
      expect(await cbIndex(prev), `premise: ${prev} stands before ${root} in the list`).toBeLessThan(await cbIndex(root))
    }
    const subtreeAnswer = cbAsk(`${CB}_a`, `${CB}_p1`)
    await expect(question).toBeVisible({ timeout: 10_000 })
    await question.locator('.button.extra', { hasText: /^Delete subtree$/ }).click()
    expect(await subtreeAnswer, 'Delete subtree with a callback that moves the list: deleted').toBe(true)
    expect(await cbThere(), 'the root and the item under it went, with the item the callback deleted, and no other').toEqual([`${CB}_b`, `${CB}_b/kid`, `${CB}_c`, `${CB}_c/kid`, `${CB}_other`, `${CB}_p2`])
    const itemAnswer = cbAsk(`${CB}_b`, `${CB}_p2`)
    await expect(question).toBeVisible({ timeout: 10_000 })
    await question.locator('.button.confirm', { hasText: /^Delete item$/ }).click()
    expect(await itemAnswer, 'Delete item with a callback that moves the list: deleted').toBe(true)
    expect(await cbThere(), 'the root alone went, with the item the callback deleted').toEqual([`${CB}_b/kid`, `${CB}_c`, `${CB}_c/kid`, `${CB}_other`])
    const thrownAnswer = cbAsk(`${CB}_c`, null)
    await expect(question).toBeVisible({ timeout: 10_000 })
    await question.locator('.button.extra', { hasText: /^Delete subtree$/ }).click()
    expect(await thrownAnswer, 'a callback that throws: nothing is deleted').toBe(false)
    expect(await cbThere(), 'everything is as it was after the thrown callback').toEqual([`${CB}_b/kid`, `${CB}_c`, `${CB}_c/kid`, `${CB}_other`])
    expect(errors.splice(0), 'the thrown callback is logged, once').toEqual([expect.stringContaining('bl_cb: a callback that throws')])
    for (const name of await cbThere()) expect(await page.evaluate(name => window._item(name, true)!.delete(false), name), `clean-up: ${name}`).toBe(true)

    // real drag of #bl_drag_b to done bin leaves selection unchanged (does not advance)
    const dragBId = (await page.evaluate(() => window._item('#bl_drag_b', true)?.id ?? null))!
    await userSet(page, '')
    await pinnedClip(true)
    let dragDone = false
    for (let attempt = 0; attempt < 5 && !dragDone; attempt++) {
      const row = mainWidget.locator('.list-item-container', { hasText: 'drag to done' })
      const box = await row.boundingBox()
      if (!box) {
        await page.waitForTimeout(200)
        continue
      }
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.waitForTimeout(400)
      await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2 + 4, { steps: 5 })
      dragDone = /dragging/.test((await mainWidget.getAttribute('class')) ?? '')
      if (!dragDone) {
        await page.mouse.up()
        await page.waitForTimeout(400)
      }
    }
    expect(dragDone, '#bl_drag_b entered drag for done bin').toBe(true)
    const doneBox2 = (await mainWidget.locator('.bin.done').boundingBox())!
    await page.mouse.move(doneBox2.x + doneBox2.width / 2, doneBox2.y + doneBox2.height / 2, { steps: 15 })
    await expect.poll(() => mainWidget.locator('.bin.done .list-item-container').count(), { message: '#bl_drag_b hovered over done bin', timeout: 5_000 }).toBe(1)
    await page.mouse.up()
    await expect.poll(() => itemText('#bl_drag_b').then(t => t?.saved ?? ''), { message: 'real drag to done bin completed #bl_drag_b', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => mainRowIds().then(ids => !ids.includes(dragBId)), { message: 'completed #bl_drag_b left main list', timeout: 10_000 }).toBe(true)
    expect(await selectedId(), 'real drag to done bin leaves nothing selected (does not advance)').toBeNull()
    expect(await boxNow(), 'real drag to done bin leaves MindBox empty').toBe('')

    // 7. Row button keys (a, d, s, x, b, u; d a todo's alone) through the app's own key path,
    //    not-rows classes, repeat guard, and forwarding to the prior window._on_key hook
    const RK_REPLY = "#rk_reply/0 #_chat #_agent/vault\n<<user>> hi\n<<agent('vault/default · run ab12cd34 · 1s')>>\n<!--inert-->\nRow keys reply.\n<!--/inert-->"
    for (const text of ['#rk_one\n#todo row keys first', '#rk_two\n#todo row keys second', '#rk_three\n#todo row keys third', RK_REPLY]) {
      await page.evaluate(text => void window._create(text), text)
    }
    for (const name of ['#rk_one', '#rk_two', '#rk_three', '#rk_reply/0']) {
      await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    }
    await expect.poll(() => mainRowNames().then(r => ['#rk_one', '#rk_two', '#rk_three', '#rk_reply/0'].every(n => r.includes(n))), { timeout: 15_000 }).toBe(true)
    const delegatedRowNames = () =>
      page.evaluate(() => {
        const w = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !!w._delegated)
        return [...(w?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      })
    await page.evaluate(() => {
      ;(window as any).__rk_keys = []
      window.addEventListener('keydown', e => void queueMicrotask(() => (window as any).__rk_keys.push([e.code, e.defaultPrevented, e.repeat])))
    })
    const keys = () => page.evaluate(() => (window as any).__rk_keys.splice(0))
    const priorKeys = () => page.evaluate(() => (window as any).__rk_prior_keys.splice(0))
    const selectRow = async (name: string) => {
      await userSet(page, name)
      await expect.poll(boxNow, { timeout: 5_000 }).toBe(name)
      await unfocus()
    }

    // 7a. Not the rows': no row selected, unlisted item (#bl_note), Shift, typing in the box
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    await keys()
    await priorKeys()
    const rowsBeforeKeys = await mainRowNames()
    await page.keyboard.press('d')
    await page.waitForTimeout(150)
    expect([await boxNow(), await mainRowNames(), await keys(), await priorKeys()], 'd with no row selected forwards to prior hook with default left').toEqual([
      '',
      rowsBeforeKeys,
      [['KeyD', false, false]],
      ['KeyD'],
    ])

    await selectRow('#bl_note')
    await keys()
    await priorKeys()
    const dlgNote = dialogs.length
    await page.keyboard.press('d')
    await page.keyboard.press('x')
    await page.waitForTimeout(150)
    expect([await boxNow(), (await itemText('#bl_note'))?.saved, dialogs.length - dlgNote, await keys(), await priorKeys()], 'd and x on an unlisted item forward to prior hook').toEqual([
      '#bl_note',
      '#bl_note an item no list holds',
      0,
      [['KeyD', false, false], ['KeyX', false, false]],
      ['KeyD', 'KeyX'],
    ])

    await selectRow('#rk_one')
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'])
    await keys()
    await priorKeys()
    await page.keyboard.press('Shift+D')
    await page.waitForTimeout(150)
    expect([await boxNow(), (await itemText('#rk_one'))?.saved, await priorKeys()], 'Shift+D leaves todo and forwards to prior hook').toEqual([
      '#rk_one',
      '#rk_one\n#todo row keys first',
      ['ShiftLeft', 'KeyD'],
    ])

    await focusMindbox(page)
    await page.keyboard.type('d')
    await expect.poll(() => page.evaluate(() => (window as any).MindBox.get()), { message: 'd typed into MindBox enters text instead of completing todo', timeout: 5_000 }).toBe('#rk_oned')
    expect((await itemText('#rk_one'))?.saved, 'todo unchanged when d typed in box').toBe('#rk_one\n#todo row keys first')

    // 7b. Prior hook on a selected todo: receives unrelated key `t`
    await selectRow('#rk_one')
    await keys()
    await priorKeys()
    await page.keyboard.press('t')
    await page.waitForTimeout(150)
    expect([await keys(), await priorKeys()], 'prior _on_key hook receives t when a todo row is selected').toEqual([[['KeyT', false, false]], ['KeyT']])

    // 7c. s opens the snooze picker
    await keys()
    await priorKeys()
    await page.keyboard.press('s')
    await expect(page.locator('.snooze-modal'), 's opens the snooze picker').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => (window as any)._modal_close())
    await expect(page.locator('.snooze-modal')).toBeHidden({ timeout: 5_000 })
    expect([await boxNow(), (await keys())[0], await priorKeys()], 's was taken by rows and closed picker keeps selection').toEqual(['#rk_one', ['KeyS', true, false], []])

    // 7c-2. Snooze modal arrows: Down to the date field lets the browser's arrow change its value,
    //       Escape leaves the field still lit and a second Escape closes; then s, three arrows,
    //       Enter snoozes for the lit button's time (~6h), closes the dialog, and the next row key
    //       acts on the rows again (then unsnooze #rk_one so 7d..7g keep their starting state)
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    const snoozeDlg = page.locator('.snooze-modal')
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze picker for field arrow check').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => (window as any)._update_dom())
    expect(await snoozeDlg.locator('.lit').count(), 'nothing is lit at snooze dialog opening').toBe(0)
    await page.keyboard.press('ArrowDown') // 1h
    await page.keyboard.press('ArrowDown') // tomorrow
    await page.keyboard.press('ArrowDown') // date field
    const fieldState = await page.evaluate(() => {
      const inp = document.querySelector('.snooze-modal .custom input') as HTMLInputElement | null
      return {
        lit: !!inp?.classList.contains('lit'),
        focused: document.activeElement === inp,
        outline: inp ? getComputedStyle(inp).outlineColor : null,
        val: inp?.value ?? '',
      }
    })
    expect(fieldState.val, 'date field initialized before browser arrow').not.toBe('')
    expect([fieldState.lit, fieldState.focused, fieldState.outline], 'Down lights and focuses date field with blue ring').toEqual([
      true,
      true,
      'rgb(85, 153, 255)',
    ])
    await page.keyboard.press('ArrowUp')
    expect(await snoozeDlg.locator('.custom input').inputValue(), 'browser arrow changes focused date field value').not.toBe(fieldState.val)
    // Clearing one date segment must not erase the rest of the date/time (partial datetime-local serializes as '')
    await page.evaluate(() => {
      const inp = document.querySelector('.snooze-modal .custom input') as HTMLInputElement
      inp.value = '2027-06-17T12:38'
      inp.blur()
      inp.focus()
    })
    await page.keyboard.press('Backspace')
    await page.keyboard.press('ArrowUp')
    const afterPartialEdit = await snoozeDlg.locator('.custom input').inputValue()
    expect(afterPartialEdit, 'Backspace on first date segment then ArrowUp keeps non-empty date').toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    const [partialDate, partialTime] = afterPartialEdit.split('T')
    expect(partialTime, 'Backspace + ArrowUp on first date segment preserves time part').toBe('12:38')
    expect(
      ['2027', '06', '17'].filter((part, idx) => partialDate.split('-')[idx] === part).length,
      `Backspace + ArrowUp on first date segment preserves the other date parts (${afterPartialEdit})`,
    ).toBeGreaterThanOrEqual(2)
    await page.keyboard.press('Escape')
    await expect(snoozeDlg, 'Escape from focused date field leaves dialog open').toBeVisible({ timeout: 5_000 })
    expect(
      await page.evaluate(() => {
        const inp = document.querySelector('.snooze-modal .custom input')
        return { lit: !!inp?.classList.contains('lit'), focused: document.activeElement === inp }
      }),
      'Escape leaves date field blurred and still lit',
    ).toEqual({ lit: true, focused: false })
    await page.keyboard.press('Escape')
    await expect(snoozeDlg, 'second Escape closes snooze picker').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)

    const rowsBeforeSnooze = await mainRowNames()
    const snoozeIdx = rowsBeforeSnooze.indexOf('#rk_one')
    expect(snoozeIdx, '#rk_one is in main list before snooze').toBeGreaterThanOrEqual(0)
    const expectedAfterSnooze = rowsBeforeSnooze[snoozeIdx + 1] ?? rowsBeforeSnooze[snoozeIdx - 1]
    expect(expectedAfterSnooze, 'main list has a successor row for #rk_one').toBeTruthy()
    const remainingAfterSnooze = rowsBeforeSnooze.filter(n => n != '#rk_one')
    const expectedAfterJ = remainingAfterSnooze[(remainingAfterSnooze.indexOf(expectedAfterSnooze) + 1) % remainingAfterSnooze.length]

    await priorKeys()
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze picker for arrow + Enter').toBeVisible({ timeout: 5_000 })
    expect(await snoozeDlg.locator('.lit').count(), 'reopened snooze picker starts with nothing lit').toBe(0)
    await page.keyboard.press('ArrowRight') // wait
    await page.keyboard.press('ArrowRight') // 1h
    await page.keyboard.press('ArrowRight') // 3h
    await page.keyboard.press('ArrowRight') // 6h
    const litBtn = await page.evaluate(() => {
      const el = document.querySelector('.snooze-modal .lit') as HTMLElement | null
      return { text: el?.innerText?.trim() ?? null, bg: el ? getComputedStyle(el).backgroundColor : null }
    })
    expect(litBtn, 'four right arrows light 6h in hover blue').toEqual({ text: '6h', bg: 'rgb(85, 153, 255)' })
    const beforeSnooze = Date.now()
    await page.keyboard.press('Enter')
    await expect(snoozeDlg, 'Enter on lit 6h closes snooze picker').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainRowNames().then(r => !r.includes('#rk_one')), { message: '#rk_one snoozed out of main list', timeout: 15_000 }).toBe(true)
    const snoozedAt = await page.evaluate(() => ((window._item('#rk_one', true) as any)?._global_store?._todoer?.snoozed ?? 0) as number)
    expect(Math.abs(snoozedAt - (beforeSnooze + 6 * 3_600_000)), `snooze time (${snoozedAt}) is within 1 minute of 6h`).toBeLessThan(60_000)
    expect((await itemText('#rk_one'))?.editing, 'Enter on lit button did not open item editor').toBe(false)
    expect(await priorKeys(), 'snooze picker keys did not leak to prior hook').toEqual([])
    await expect.poll(boxNow, { message: 'snoozing #rk_one selects its recorded successor row', timeout: 10_000 }).toBe(expectedAfterSnooze)
    await page.keyboard.press('j')
    await expect.poll(boxNow, { message: 'next row key j advances from the recorded successor row', timeout: 5_000 }).toBe(expectedAfterJ)
    await selectRow('#rk_one')
    await page.keyboard.press('s')
    await expect.poll(() => mainRowNames().then(r => r.includes('#rk_one')), { message: '#rk_one restored to main list via s', timeout: 15_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await selectRow('#rk_one')

    // 7c-3. Snooze modal pointer + keys share one highlight: 7c-2 remembered 6h, so opening under
    //       a resting mouse cursor over 3h keeps 6h lit and paints nothing on 3h; a single move
    //       within 3h lights that button at once; an arrow key moves the highlight leaving only
    //       one stop lit and painted; editing the date field moves the highlight to the field;
    //       moving onto 3d while the date field holds focus with a distinct future date keeps
    //       focus and Enter still takes 3d
    const snoozePaintState = () =>
      page.evaluate(() => {
        const lit = [...document.querySelectorAll('.snooze-modal .lit')].map(el => el.textContent?.trim() || el.tagName.toLowerCase())
        const painted = [...document.querySelectorAll('.snooze-modal .button')]
          .filter(el => getComputedStyle(el).backgroundColor === 'rgb(85, 153, 255)')
          .map(el => el.textContent?.trim() ?? '')
        return { lit, painted }
      })
    const stopCenter = (label: string) =>
      page.evaluate((want: string) => {
        const el = [...document.querySelectorAll('.snooze-modal .button')].find(b => b.textContent?.trim() === want)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      }, label)
    const pt3h = await stopCenter('3h')
    expect(pt3h, 'measured 3h button location before opening dialog').not.toBeNull()
    await page.mouse.move(pt3h!.x, pt3h!.y)
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze picker under resting mouse pointer').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => (window as any)._update_dom())
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    const live3h = await stopCenter('3h')
    expect(live3h, 'live 3h button box exists after open').not.toBeNull()
    expect(pt3h!.x >= live3h!.left && pt3h!.x <= live3h!.right && pt3h!.y >= live3h!.top && pt3h!.y <= live3h!.bottom, 'resting pointer sits inside 3h button').toBe(true)
    expect(await snoozePaintState(), 'opening under resting pointer over 3h keeps remembered 6h lit and does not paint 3h').toEqual({
      lit: ['6h'],
      painted: ['6h'],
    })
    await page.mouse.move(pt3h!.x + 4, pt3h!.y + 2)
    expect(await snoozePaintState(), 'single mouse move within 3h lights and paints 3h alone').toEqual({
      lit: ['3h'],
      painted: ['3h'],
    })
    await page.keyboard.press('ArrowRight') // moves highlight from 3h -> 6h while pointer stays on 3h
    expect(await snoozePaintState(), 'ArrowRight moves highlight to 6h with only one stop lit and painted').toEqual({
      lit: ['6h'],
      painted: ['6h'],
    })
    await page.evaluate(() => {
      const inp = document.querySelector('.snooze-modal .custom input') as HTMLInputElement
      const d = new Date(Date.now() + 5 * 3_600_000)
      const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000)
      inp.focus()
      inp.value = local.toISOString().slice(0, 16)
      // `input` alone: an editable date field can hold `change` back until it loses the focus (WebKit)
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(await snoozePaintState(), 'editing the date field moves the highlight to the field and unpaints 6h').toEqual({
      lit: ['input'],
      painted: [],
    })
    expect(
      await page.evaluate(() => {
        const inp = document.querySelector('.snooze-modal .custom input')
        const btn = document.querySelector('.snooze-modal .button.snooze')
        return {
          focused: document.activeElement === inp,
          dateLit: !!inp?.classList.contains('lit'),
          snoozeEnabled: !btn?.classList.contains('disabled'),
        }
      }),
      'date field holds focus and .lit with a distinct valid future date enabled before hovering 3d',
    ).toEqual({ focused: true, dateLit: true, snoozeEnabled: true })
    const pt3d = await stopCenter('3d')
    expect(pt3d, 'measured 3d button location').not.toBeNull()
    await page.mouse.move(pt3d!.x, pt3d!.y)
    expect(await snoozePaintState(), 'moving mouse onto 3d takes the one highlight').toEqual({
      lit: ['3d'],
      painted: ['3d'],
    })
    // the field's held-back `change` arrives now: it must not take the highlight back from 3d
    await page.evaluate(() => document.querySelector('.snooze-modal .custom input')!.dispatchEvent(new Event('change', { bubbles: true })))
    expect(await snoozePaintState(), 'a held-back change of the date field leaves 3d lit').toEqual({
      lit: ['3d'],
      painted: ['3d'],
    })
    // with the focus check, the todo's store state just before the snooze, for the message of the
    // read below should it give 0 (the pending task and the settled record are two facts: a settled
    // record can stand beside a save task that has not run yet)
    const beforeEnter = await page.evaluate(() => {
      const it = window._item('#rk_one', true) as any
      const savedId = (it?.saved_id ?? null) as string | null
      return {
        focused: document.activeElement === document.querySelector('.snooze-modal .custom input'),
        store: {
          id: (it?.id ?? null) as string | null,
          savedId,
          snoozed: (it?._global_store?._todoer?.snoozed ?? 0) as number,
          pendingSave: !!it?.pending_task('save_global_store'),
          settled: savedId ? (window as any).__hiddenSettled('global_store_' + savedId) === true : null,
        },
      }
    })
    expect(beforeEnter.focused, 'hovering 3d leaves the focused date field focused').toBe(true)
    const beforePointerSnooze = Date.now()
    await page.keyboard.press('Enter')
    await expect(snoozeDlg, 'Enter on pointer-lit 3d closes snooze picker').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainRowNames().then(r => !r.includes('#rk_one')), { message: '#rk_one snoozed out of main list via pointer + Enter', timeout: 15_000 }).toBe(true)
    // this read gave 0 once (2026-12-14, a full gate; no cause found, see the vault's issue note).
    // the read is the original one; ONLY on a 0 the step freezes what it sees at once (the todo as
    // resolved, how many items carry its label, its save state, its whole store), then notes the
    // first truthy time it sees over about three seconds, and fails as before with both in its message
    const pointerSnooze = await page.evaluate(async () => {
      const time = () => ((window._item('#rk_one', true) as any)?._global_store?._todoer?.snoozed ?? 0) as number
      const at = time()
      if (at !== 0) return { at, seen: '' }
      const snapshot = () => {
        const it = window._item('#rk_one', true) as any
        const savedId = (it?.saved_id ?? null) as string | null
        return {
          found: !!it,
          labelled: ((window as any).__items as any[]).filter(i => (i.label ?? '') == '#rk_one').length,
          id: (it?.id ?? null) as string | null,
          savedId,
          saving: !!it?.saving,
          pendingSave: !!it?.pending_task('save_global_store'),
          settled: savedId ? (window as any).__hiddenSettled('global_store_' + savedId) === true : null,
          store: (it ? JSON.parse(JSON.stringify(it._global_store ?? null)) : null) as unknown,
        }
      }
      const first = snapshot()
      const t0 = performance.now()
      let later: unknown = null
      while (!later) {
        await new Promise(r => setTimeout(r, 25))
        const afterMs = Math.round(performance.now() - t0)
        if (time() !== 0) later = { afterMs, ...snapshot() }
        else if (afterMs >= 3000) later = { afterMs, stillZero: true, ...snapshot() }
      }
      return { at, seen: JSON.stringify({ first, later }) }
    })
    const pointerSnoozedAt = pointerSnooze.at
    expect(
      Math.abs(pointerSnoozedAt - (beforePointerSnooze + 3 * 86_400_000)),
      `pointer+Enter snooze time (${pointerSnoozedAt}) is within 1 minute of 3d${pointerSnooze.seen && '; before Enter: ' + JSON.stringify(beforeEnter.store) + '; seen: ' + pointerSnooze.seen}`
    ).toBeLessThan(60_000)
    await page.mouse.move(0, 0)
    await selectRow('#rk_one')
    await page.keyboard.press('s')
    await expect.poll(() => mainRowNames().then(r => r.includes('#rk_one')), { message: '#rk_one restored to main list after pointer snooze', timeout: 15_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await selectRow('#rk_one')

    // 7d. x asks first; declined question keeps the row and selection
    const dlgX = dialogs.length
    answer.accept = false
    await keys()
    await priorKeys()
    await page.keyboard.press('x')
    await expect.poll(() => dialogs.length, { message: 'x asks confirmation', timeout: 5_000 }).toBe(dlgX + 1)
    expect(dialogs[dlgX], 'x confirm dialog asks before delete').toMatch(/^confirm: /)
    await page.waitForTimeout(150)
    expect([await boxNow(), (await itemText('#rk_one'))?.saved, await priorKeys()], 'declined x keeps row and selection without forwarding').toEqual([
      '#rk_one',
      '#rk_one\n#todo row keys first',
      [],
    ])

    // 7e. Held d completes ONE todo, selects the next row, and does NOT forward to prior hook
    //     (choose a todo whose immediate following row is also a todo so dropping the repeat guard completes two)
    const rowsBeforeD = await mainRowNames()
    const heldIdx = rowsBeforeD.findIndex((n, i) => !!n && n.startsWith('#rk_') && n != '#rk_reply/0' && !!rowsBeforeD[i + 1] && rowsBeforeD[i + 1] != '#rk_reply/0')
    expect(heldIdx, 'found a #rk_ todo followed by another todo').toBeGreaterThanOrEqual(0)
    const heldTarget = rowsBeforeD[heldIdx]!
    const heldNext = rowsBeforeD[heldIdx + 1]!
    await selectRow(heldTarget)
    await keys()
    await priorKeys()
    await page.keyboard.down('d')
    await page.keyboard.down('d')
    await page.keyboard.down('d')
    await page.keyboard.up('d')
    await expect.poll(() => itemText(heldTarget).then(t => t?.saved ?? ''), { message: 'd completes the selected todo', timeout: 15_000 }).toContain('#done')
    await expect.poll(boxNow, { message: 'd selects the next row', timeout: 10_000 }).toBe(heldNext)
    await page.waitForTimeout(300)
    expect([await mainRowNames(), await keys(), await priorKeys()], 'held d completed one todo, claimed repeats, and did not forward to prior hook').toEqual([
      rowsBeforeD.filter(n => n != heldTarget),
      [['KeyD', true, false], ['KeyD', true, true], ['KeyD', true, true]],
      [],
    ])
    expect((await itemText(heldNext))?.saved ?? '', 'the next todo row was NOT completed by held d repeats').toContain('#todo')

    // 7f. Reply row: only up/down/bell/history shown; d and x leave the row (no confirm dialog) and forward to prior hook; b clears the row
    await selectRow('#rk_reply/0')
    await expect.poll(() => guestState().then(s => [s.names, s.titles]), { message: 'reply row shows bell, history, dnd, up, and down', timeout: 5_000 }).toEqual([
      ['bell', 'history', 'dnd', 'up', 'down'],
      ['Clear the notification (b)', 'Show last change (h)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)'],
    ])
    const dlgReply = dialogs.length
    await keys()
    await priorKeys()
    await page.keyboard.press('d')
    await page.keyboard.press('x')
    await page.waitForTimeout(150)
    expect(
      [await boxNow(), await mainWidget.locator('.list-item-container[data-waits="reply"]').count(), dialogs.length - dlgReply, await keys(), await priorKeys()],
      'd and x leave reply row untouched (no confirm) and forward to prior hook',
    ).toEqual(['#rk_reply/0', 1, 0, [['KeyD', false, false], ['KeyX', false, false]], ['KeyD', 'KeyX']])
    await keys()
    await priorKeys()
    await page.keyboard.press('b')
    await expect.poll(() => mainWidget.locator('.list-item-container[data-waits="reply"]').count(), { message: 'b clears the reply row', timeout: 10_000 }).toBe(0)
    expect([await keys(), await priorKeys()], 'b was taken by reply row without forwarding').toEqual([[['KeyB', true, false]], []])

    // 7g. a delegates and selects next row; d on delegated row forwards to prior hook; u takes back
    const delTarget = ['#rk_one', '#rk_two', '#rk_three'].find(n => n != heldTarget)!
    await selectRow(delTarget)
    const rowsBeforeA = await mainRowNames()
    const afterA = rowsBeforeA[rowsBeforeA.indexOf(delTarget) + 1] ?? rowsBeforeA[rowsBeforeA.indexOf(delTarget) - 1]
    await priorKeys()
    await page.keyboard.press('a')
    await expect.poll(() => delegatedRowNames().then(r => r.includes(delTarget)), { message: 'a delegates the todo', timeout: 15_000 }).toBe(true)
    await expect.poll(boxNow, { message: 'a selects the next row', timeout: 10_000 }).toBe(afterA)
    expect(await priorKeys(), 'a did not forward to prior hook').toEqual([])
    await selectRow(delTarget)
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['history', 'agent', 'owner', 'dnd', 'up', 'down'])
    await keys()
    await priorKeys()
    await page.keyboard.press('d')
    await page.waitForTimeout(150)
    expect([(await itemText(delTarget))?.saved?.includes('#done') ?? false, await keys(), await priorKeys()], 'd on a delegated row forwards to prior hook').toEqual([
      false,
      [['KeyD', false, false]],
      ['KeyD'],
    ])
    await priorKeys()
    await page.keyboard.press('u')
    await expect.poll(() => delegatedRowNames().then(r => r.includes(delTarget)), { message: 'u takes the todo back from delegated list', timeout: 15_000 }).toBe(false)
    await expect.poll(() => mainRowNames().then(r => r.includes(delTarget)), { message: 'u returns the todo to main list', timeout: 15_000 }).toBe(true)
    expect(await priorKeys(), 'u did not forward to prior hook').toEqual([])

    // 8. #todoer's own page: six short bullets, commands table (4 single-line closed rows),
    // functions table filtered to lowercase functions only (no names in capitals), and clicking
    // the description of /delegate, /notify, and todoer_widget opens a table of its forms
    await userSet(page, '#todoer', { scroll: true })
    await expect
      .poll(
        () => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#todoer', true)?.id),
        { message: '#todoer is the targeted item', timeout: 15_000 },
      )
      .toBe(true)
    const todoerItem = page.locator('.super-container.target')
    await expect(todoerItem.locator('.core_js_table.ready'), '#todoer renders commands and functions tables').toHaveCount(2, { timeout: 30_000 })
    await expect(todoerItem.locator('.content > ul > li'), '#todoer visible text has six bullets').toHaveCount(6)
    const readTodoerTables = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.super-container.target .core_js_table')].map(table =>
          [...table.querySelectorAll(':scope > .function')].map(row => {
            const more = row.querySelector('.more') as HTMLElement | null
            return {
              name: (row.querySelector('.usage .name')?.textContent ?? '').trim(),
              expanded: row.classList.contains('expanded'),
              moreHidden: !more || getComputedStyle(more).display == 'none',
              height: Math.round((row as HTMLElement).getBoundingClientRect().height),
            }
          }),
        ),
      )
    const [cmdRows, fnRows] = await readTodoerTables()
    expect(cmdRows.map(r => r.name), '#todoer commands table lists its four commands').toEqual([
      '/todo [text]',
      '/delegate [item|text]',
      '/takeback [item]',
      '/notify [on [reason...]|off [reason...]|test [item]]',
    ])
    const singleLineHeight = cmdRows[0]!.height
    expect(
      cmdRows.every(r => !r.expanded && r.moreHidden && r.height <= 45 && Math.abs(r.height - singleLineHeight) <= 2),
      `each closed command row is one line high (rows: ${JSON.stringify(cmdRows)})`,
    ).toBe(true)
    expect(fnRows.map(r => r.name), '#todoer functions table lists only todoer_widget, snooze_group and create_pinned_item').toEqual([
      'todoer_widget',
      'snooze_group',
      'create_pinned_item',
    ])
    expect(fnRows.filter(r => /^[A-Z]/.test(r.name)), '#todoer functions table lists no names in capitals').toEqual([])
    for (const [name, formRows] of [
      ['/delegate', 3],
      ['/notify', 7],
      ['todoer_widget', 5],
      ['snooze_group', 3],
    ] as const) {
      const row = todoerItem.locator('.core_js_table .function', { has: page.locator('.usage .name', { hasText: name }) }).first()
      await row.locator('.desc').click({ position: { x: 20, y: 10 } })
      await expect(row, `${name} row expands on description click`).toHaveClass(/\bexpanded\b/, { timeout: 10_000 })
      await expect(todoerItem.locator('.core_js_table.ready')).toHaveCount(2, { timeout: 10_000 })
      await expect(row.locator('.more'), `${name} expanded forms panel is visible`).toBeVisible()
      await expect(row.locator('.more table > tbody > tr'), `${name} forms table has ${formRows} rows`).toHaveCount(formRows)
      await expect(row.locator('.more table'), `${name} forms render as one table`).toHaveCount(1)
      await expect(page.locator('.modal'), `${name} description click opens no code modal`).toBeHidden()
    }
    expect(errors, '#todoer page logs no error').toEqual([])

    // 9. /vault command caret placement: without Shift no editor opens and no error is logged;
    // plain /vault and /vault <words> typed in MindBox with Shift+Enter focus the new chat's editor
    // with the caret collapsed at the end (one space after the user delimiter for plain /vault);
    // and a chat's child keeps its caret at the end. #chat/vault/0 is created without Shift first,
    // so the measured Shift+Enter chats are later chats (not the first chat after reload)
    expect(
      await page.evaluate(() => [window._exists('#chat/vault'), typeof (window as any)._customize_child]),
      '#chat/vault and _customize_child are installed',
    ).toEqual([true, 'function'])
    const activeItemEditor = () =>
      page.evaluate(() => {
        const a = document.activeElement as HTMLTextAreaElement | null
        const container = a?.closest?.('.container[data-item-id]') as HTMLElement | null
        const item = container ? window._item('id:' + container.getAttribute('data-item-id'), true) : null
        return a?.tagName == 'TEXTAREA' && item
          ? { name: item.name, value: a.value, start: a.selectionStart, end: a.selectionEnd, len: a.value.length }
          : null
      })
    await userSet(page, '')
    await unfocus()
    // (the message holds a text field of its own: a field in the item's drawn text is not the editor's, and
    // the command must leave it as it is)
    const FIELD = '<textarea>draft</textarea>'
    const drawnField = () =>
      page.evaluate(() => {
        const field = document.querySelector('.container.target textarea') as HTMLTextAreaElement | null
        return field ? [field.id, field.value, field.selectionStart, field.selectionEnd] : null
      })
    await page.evaluate(field => void window._create('/vault ' + field, { command: true }), FIELD)
    await expect.poll(() => savedId(page, '#chat/vault/0'), { message: '/vault without Shift creates #chat/vault/0', timeout: 30_000 }).toBeTruthy()
    await expect
      .poll(
        () => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#chat/vault/0', true)?.id),
        { message: '/vault without Shift targets #chat/vault/0', timeout: 10_000 },
      )
      .toBe(true)
    await expect.poll(drawnField, { message: "the message's own field is drawn in the item, untouched", timeout: 10_000 }).toEqual(['', 'draft', 0, 0])
    await page.evaluate(() => (window as any)._update_dom())
    await page.evaluate(() => (window as any)._update_dom())
    expect(await drawnField(), "/vault without Shift leaves the message's own field as it was").toEqual(['', 'draft', 0, 0])
    expect(
      await page.evaluate(() => {
        const it = window._item('#chat/vault/0', true) as any
        return { text: it?.text ?? null, editing: !!it?.editing }
      }),
      '/vault without Shift leaves #chat/vault/0 unedited',
    ).toEqual({ text: '#chat/vault/0 #_agent/vault\n<<user>> ' + FIELD, editing: false })
    expect(await activeItemEditor(), '/vault without Shift opens no item editor').toBeNull()
    expect(errors, '/vault without Shift logs no error').toEqual([])

    const caretInViewport = (expectedName: string) =>
      page.evaluate(n => {
        const it = window._item(n, true)
        const ta = it ? (document.getElementById('textarea-' + it.id) as HTMLTextAreaElement | null) : null
        const backdrop = ta?.closest('.editor')?.querySelector('.backdrop') as HTMLElement | null
        if (!ta || !backdrop) return null
        const clone = backdrop.cloneNode(true) as HTMLElement
        clone.style.visibility = 'hidden'
        backdrop.parentElement!.insertBefore(clone, backdrop)
        const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        ;(clone.firstChild as HTMLElement).innerHTML =
          esc(ta.value.substring(0, ta.selectionStart)) +
          `<span>${esc(ta.value.substring(ta.selectionStart) || ' ')}</span>`
        const spanRect = clone.querySelector('span')!.getBoundingClientRect()
        clone.remove()
        const vv = window.visualViewport
        const offsetTop = vv?.offsetTop ?? 0
        const vvHeight = vv?.height ?? window.innerHeight
        const top = spanRect.top - offsetTop
        const bottom = spanRect.bottom - offsetTop
        return {
          inView: top >= 0 && bottom <= vvHeight,
          top: Math.round(top),
          bottom: Math.round(bottom),
          vvHeight: Math.round(vvHeight),
          scrollTop: Math.round(document.body.scrollTop),
          focused: document.activeElement === ta,
        }
      }, expectedName)

    const runInMindbox = async (
      typed: string,
      expectedName: string,
      expectedValue: string,
      label: string,
      { checkFirstFrame = false, checkSettledCaret = false } = {},
    ) => {
      await userSet(page, '')
      await expect.poll(() => page.evaluate(() => (window as any).MindBox.get()), { timeout: 5_000 }).toBe('')
      await focusMindbox(page)
      await page.keyboard.type(typed)
      await expect(mindbox(page)).toHaveValue(typed)
      // the witness of the caret's FIRST frame: at the new editor's focus, the frame after it is sampled (at
      // the focus itself the app has not placed any caret yet, a chat's child included). A caret that is
      // moved later than that leaves room for a first key to land at the text's start. When checkFirstFrame
      // is set, also sample the MindBox value and debounce state on the first frame after creation.
      await page.evaluate(
        ([name, sampleBox]) => {
          const w = window as any
          w.__caret_first = null
          w.__vault_first_frame = null
          const seen = (e: FocusEvent) => {
            const field = e.target as HTMLTextAreaElement | null
            if (field?.tagName != 'TEXTAREA' || field.id == 'textarea-mindbox') return
            document.removeEventListener('focusin', seen, true)
            requestAnimationFrame(() => {
              w.__caret_first = [field.id, field.selectionStart, field.selectionEnd, field.value.length]
              if (sampleBox && !w.__vault_first_frame) {
                const it = w._item?.(name, true)
                w.__vault_first_frame = {
                  boxVal: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement)?.value ?? null,
                  debounced: !!w._editor_change_pending,
                  targetId: document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null,
                  itemId: it?.id ?? null,
                }
              }
            })
          }
          document.addEventListener('focusin', seen, true)
        },
        [expectedName, checkFirstFrame] as const,
      )
      await page.keyboard.press('Shift+Enter')
      await expect
        .poll(
          () => page.evaluate(n => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item(n, true)?.id, expectedName),
          { message: `${label} targets ${expectedName}`, timeout: 10_000 },
        )
        .toBe(true)
      const editorId = await page.evaluate(n => 'textarea-' + window._item(n, true)?.id, expectedName)
      await expect
        .poll(() => page.evaluate(() => (window as any).__caret_first), { message: `${label}: by the first frame after the editor's focus`, timeout: 10_000 })
        .toEqual([editorId, expectedValue.length, expectedValue.length, expectedValue.length])
      if (checkFirstFrame) {
        const ff = await page.evaluate(() => (window as any).__vault_first_frame)
        expect(ff, `${label}: box shows ${expectedName} on first frame with no debounce`).toEqual({
          boxVal: expectedName,
          debounced: false,
          targetId: ff?.itemId,
          itemId: expect.any(String),
        })
        expect(
          await page.evaluate(n => (window.__items as { label?: string }[]).filter(i => i.label === n).length, expectedName),
          `${label}: ${expectedName} is created once`,
        ).toBe(1)
      }
      if (checkSettledCaret) {
        await expect
          .poll(
            () =>
              page.evaluate(n => {
                const it = window._item(n, true) as any
                const chat = window._item('#chat', true) as any
                const chatVault = window._item('#chat/vault', true) as any
                return (
                  !!it &&
                  !!chat &&
                  !!chatVault &&
                  chat.index < it.index &&
                  chatVault.index < it.index &&
                  !(window as any).__layoutPending &&
                  !(window as any)._editor_change_pending
                )
              }, expectedName),
            { message: `${label}: parents moved ahead of ${expectedName} and layouts settled`, timeout: 15_000 },
          )
          .toBe(true)
        await page.evaluate(
          () =>
            new Promise<void>(resolve => {
              let n = 8
              const step = () => (--n <= 0 ? resolve() : requestAnimationFrame(step))
              requestAnimationFrame(step)
            }),
        )
        const caret = await caretInViewport(expectedName)
        expect(caret?.focused, `${label}: editor stays focused after parents move`).toBe(true)
        expect(
          caret?.inView,
          `${label}: caret stays inside visual viewport after parents move (${JSON.stringify(caret)})`,
        ).toBe(true)
      }
      // and a character typed (at once, or late after the parents move) goes on from the text's end without refocusing
      await page.keyboard.type('x')
      expect(await activeItemEditor(), `${label}: a typed character extends the text`).toEqual({
        name: expectedName,
        value: expectedValue + 'x',
        start: expectedValue.length + 1,
        end: expectedValue.length + 1,
        len: expectedValue.length + 1,
      })
      await page.keyboard.press('Backspace')
      expect((await activeItemEditor())?.value, `${label}: the character taken back`).toBe(expectedValue)
      await page.keyboard.press('Escape')
      await expect.poll(activeItemEditor, { message: `${label} editor closes on Escape`, timeout: 5_000 }).toBeNull()
      await expect.poll(() => savedId(page, expectedName), { message: `${expectedName} saved`, timeout: 30_000 }).toBeTruthy()
    }

    // Give the pinned todoer widget and the #chat parent realistic desktop heights during the plain
    // /vault Shift+Enter check so #chat + #chat/vault push the new chat down when they rank above it,
    // then remove the temporary style immediately after so later sections see untouched geometry
    const tallIds = await page.evaluate(() => ({
      pinned: (window.__items.find((i: any) => i.pinned) as any)?.id ?? null,
      chat: window._item('#chat', true)?.id ?? null,
    }))
    const tallStyles = await page.addStyleTag({
      content: [
        tallIds.pinned ? `#super-container-${tallIds.pinned} .content { min-height: 750px }` : '',
        tallIds.chat ? `#super-container-${tallIds.chat} .content { min-height: 950px }` : '',
      ].join('\n'),
    })
    try {
      await page.evaluate(async ids => {
        for (const id of [ids.pinned, ids.chat]) {
          if (id) await window._render_item(window._item(id)!)
        }
        ;(window as any).__layout?.()
      }, tallIds)
      await expect
        .poll(
          () =>
            page.evaluate(ids => {
              const items = window.__items as { id: string; height?: number }[]
              const ok = (id: string | null) => !id || (items.find(i => i.id === id)?.height ?? 0) >= 700
              return ok(ids.pinned) && ok(ids.chat) && !(window as any).__layoutPending
            }, tallIds),
          { timeout: 10_000 },
        )
        .toBe(true)
      await runInMindbox(
        '/vault',
        '#chat/vault/1',
        '#chat/vault/1 #_agent/vault\n<<user>> ',
        'plain /vault Shift+Enter focuses editor with caret collapsed at end',
        { checkFirstFrame: true, checkSettledCaret: true },
      )
    } finally {
      await tallStyles.evaluate(el => (el as Element).remove())
      await page.evaluate(() => {
        ;(window as any).__layout?.()
      })
      await expect.poll(() => page.evaluate(() => !(window as any).__layoutPending), { timeout: 10_000 }).toBe(true)
    }

    await runInMindbox(
      '/vault hello again',
      '#chat/vault/2',
      '#chat/vault/2 #_agent/vault\n<<user>> hello again',
      '/vault with words Shift+Enter focuses editor with caret collapsed after words',
      { checkFirstFrame: true },
    )
    await runInMindbox('#chat/vault/1', '#chat/vault/1/0', '#chat/vault/1/0\n<<user>> ', 'chat child Shift+Enter keeps editor focused with caret collapsed at end')

    // 9b. /vault with a message via Control+Enter (non-editing creation): box shows the new chat's
    // name on the first frame with no intermediate old query or debounce; the loading overlay clears
    // immediately when the last visible item finishes rendering (cancelling any already-scheduled
    // 250 ms tryLayout timer without running an extra layout); Back/Forward navigate between the
    // prior view and the new chat; and recent item-editor typing still holds the overlay via
    // lastEditTime.
    await userSet(page, '')
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as any).MindBox.get() === '' &&
              !(window as any).__layoutPending &&
              !(window as any)._editor_change_pending &&
              !(window as any)._history_update_pending &&
              !document.querySelector('#sapper > .loading.visible'),
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
    const beforeCtrlHist = await page.evaluate(() => {
      const vis = document.querySelector('.column:not(.hidden) .super-container[id^="super-container-"]')
      return {
        idx: (window as any)._history_index as number,
        box: (window as any).MindBox.get() as string,
        todoerId: vis ? vis.id.replace('super-container-', '') : null,
      }
    })
    expect(beforeCtrlHist.todoerId, 'premise: a visible item is mounted for pre-scheduled resize timer').toBeTruthy()
    await focusMindbox(page)
    await page.keyboard.type('/vault ping')
    await expect(mindbox(page)).toHaveValue('/vault ping')
    await expect.poll(() => page.evaluate(() => !(window as any)._editor_change_pending), { timeout: 5_000 }).toBe(true)

    try {
      await page.evaluate(todoerId => {
        const w = window as any
        const origSetTimeout = window.setTimeout.bind(window)
        const origClearTimeout = window.clearTimeout.bind(window)
        const rec = {
          preTimerId: null as number | null,
          preTimerCleared: false,
          preTimerFired: false,
          extra250FiredBeforeClear: 0,
          extra250FiredAfterClear: 0,
          sawOverlay: false,
          overlayVisibleWhenRendered: null as boolean | null,
          layoutPendingWhenRendered: null as boolean | null,
          layoutCountAtClear: null as number | null,
          firstFrame: null as null | { boxVal: string; debounced: boolean; targetId: string | null; itemId: string | null },
          capturingPreTimer: false,
        }
        w.__vj_ctrl = rec
        const tracked250 = new Set<number>()
        window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
          let id = 0
          const wrapped =
            typeof fn === 'function'
              ? (...a: unknown[]) => {
                  if (id === rec.preTimerId) rec.preTimerFired = true
                  const countBefore = w.__layoutCount as number
                  const clearedBefore = rec.layoutCountAtClear !== null
                  const res = (fn as (...x: unknown[]) => unknown)(...a)
                  if (tracked250.has(id) && (w.__layoutCount as number) > countBefore) {
                    if (!clearedBefore) rec.extra250FiredBeforeClear++
                    else rec.extra250FiredAfterClear++
                  }
                  return res
                }
              : fn
          id = origSetTimeout(wrapped, delay, ...args)
          if (rec.capturingPreTimer && delay === 250) rec.preTimerId = id
          if (delay === 250 && w.__layoutPending && rec.layoutCountAtClear === null) tracked250.add(id)
          return id
        }) as typeof window.setTimeout
        window.clearTimeout = ((id?: number) => {
          if (id != null && id === rec.preTimerId) rec.preTimerCleared = true
          return origClearTimeout(id)
        }) as typeof window.clearTimeout
        w.__vj_restoreTimers = () => {
          window.setTimeout = origSetTimeout
          window.clearTimeout = origClearTimeout
        }

        // Trigger a >300px resize on pinned #todoer right on Control+Enter keydown so a delayed
        // 250ms tryLayout timer is already scheduled while #chat/vault/3 renders
        const onKey = (e: KeyboardEvent) => {
          if (e.code !== 'Enter' || !e.ctrlKey) return
          document.removeEventListener('keydown', onKey, true)
          const el = document.querySelector(`#super-container-${todoerId} .item > .content`) as HTMLElement | null
          if (el) {
            el.style.paddingBottom = '400px'
            rec.capturingPreTimer = true
            w._item_hooks?.[todoerId]?.resize('e2e_delay')
            rec.capturingPreTimer = false
          }
        }
        document.addEventListener('keydown', onKey, true)

        const loading = document.querySelector('#sapper > .loading')!
        const mo = new MutationObserver(() => {
          if (loading.classList.contains('visible')) {
            rec.sawOverlay = true
          } else if (rec.sawOverlay && rec.layoutCountAtClear === null) {
            rec.layoutCountAtClear = w.__layoutCount
          }
        })
        mo.observe(loading, { attributes: true, attributeFilter: ['class'] })
        w.__vj_stopMo = () => mo.disconnect()

        let sampleScheduled = false
        const poll = () => {
          const it = w._item('#chat/vault/3', true)
          if (it) {
            if (!rec.firstFrame) {
              rec.firstFrame = {
                boxVal: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement)?.value ?? '',
                debounced: !!w._editor_change_pending,
                targetId: document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null,
                itemId: it.id,
              }
            }
            const items = w.__items as { id: string; rendered?: boolean; editing?: boolean }[]
            const recItem = items.find(x => x.id === it.id)
            const allRendered = items.slice(0, w.__hideIndex).every(x => x.rendered || x.editing)
            if (recItem?.rendered && allRendered && !sampleScheduled) {
              sampleScheduled = true
              // Sample 20ms after all shown items report rendered: past the coalesced delay-0
              // readiness check (Fix 2), still well before the 250ms delayed tryLayout timer.
              origSetTimeout(() => {
                rec.overlayVisibleWhenRendered = loading.classList.contains('visible')
                rec.layoutPendingWhenRendered = !!w.__layoutPending
              }, 20)
            }
          }
          if (rec.layoutCountAtClear === null || !sampleScheduled) {
            requestAnimationFrame(poll)
          }
        }
        requestAnimationFrame(poll)
      }, beforeCtrlHist.todoerId!)

      await page.keyboard.press('Control+Enter')
      await expect.poll(() => savedId(page, '#chat/vault/3'), { message: 'Ctrl+Enter /vault ping creates #chat/vault/3', timeout: 30_000 }).toBeTruthy()
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const r = (window as any).__vj_ctrl
              return (
                r?.layoutCountAtClear !== null &&
                r?.overlayVisibleWhenRendered !== null &&
                !document.querySelector('#sapper > .loading.visible')
              )
            }),
          { message: 'overlay cleared and first-rendered snapshot captured', timeout: 10_000 },
        )
        .toBe(true)

      // Wait past the original 250ms delayed timer window to confirm no stale tryLayout fires
      await page.waitForTimeout(350)
      const ctrlSnap = await page.evaluate(() => {
        const w = window as any
        const r = w.__vj_ctrl
        return {
          ...r,
          countOfChat3: (w.__items as { label?: string }[]).filter(i => i.label === '#chat/vault/3').length,
          boxValue: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement)?.value ?? '',
          activeId: document.activeElement?.id ?? '',
          targetId: document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null,
          chat3Id: w._item('#chat/vault/3', true)?.id ?? null,
        }
      })

      expect(ctrlSnap.firstFrame, 'Ctrl+Enter /vault ping sets MindBox to #chat/vault/3 on first frame with no debounce').toEqual({
        boxVal: '#chat/vault/3',
        debounced: false,
        targetId: ctrlSnap.chat3Id,
        itemId: ctrlSnap.chat3Id,
      })
      expect(ctrlSnap.countOfChat3, '#chat/vault/3 is created once').toBe(1)
      expect(ctrlSnap.boxValue, 'MindBox holds #chat/vault/3').toBe('#chat/vault/3')
      expect(ctrlSnap.activeId, 'MindBox is blurred after Ctrl+Enter /vault ping').not.toBe('textarea-mindbox')
      expect(await activeItemEditor(), 'Ctrl+Enter /vault ping opens no editor').toBeNull()
      expect(ctrlSnap.sawOverlay, 'premise: loading overlay was raised for unrendered #chat/vault/3').toBe(true)
      expect(ctrlSnap.preTimerId, 'premise: a 250ms delayed tryLayout timer was already scheduled').toBeTruthy()
      expect(
        ctrlSnap.overlayVisibleWhenRendered,
        'overlay is already gone when the last visible item finishes rendering (no 250ms wait)',
      ).toBe(false)
      expect(ctrlSnap.layoutPendingWhenRendered, 'layoutPending cleared immediately when last visible item rendered').toBe(false)
      expect(ctrlSnap.extra250FiredBeforeClear, 'no 250ms tryLayout timer fired to clear the overlay').toBe(0)
      expect(ctrlSnap.preTimerCleared, 'already-scheduled delayed tryLayout timer was cancelled').toBe(true)
      expect(ctrlSnap.preTimerFired, 'cancelled delayed tryLayout timer never fired').toBe(false)
      expect(ctrlSnap.extra250FiredAfterClear, 'no pre-clear 250ms tryLayout timer fired after the immediate overlay clear').toBe(0)
    } finally {
      await page.evaluate(todoerId => {
        const w = window as any
        w.__vj_stopMo?.()
        w.__vj_restoreTimers?.()
        const el = document.querySelector(`#super-container-${todoerId} .item > .content`) as HTMLElement | null
        if (el) el.style.paddingBottom = ''
        w._item_hooks?.[todoerId]?.resize('e2e_delay_cleanup')
      }, beforeCtrlHist.todoerId!)
      await expect
        .poll(() => page.evaluate(() => !(window as any).__layoutPending && !document.querySelector('#sapper > .loading.visible')), {
          timeout: 10_000,
        })
        .toBe(true)
    }

    // Back and Forward after Ctrl+Enter /vault ping: returns to the prior view and forward to #chat/vault/3
    await expect.poll(() => page.evaluate(() => !(window as any)._history_update_pending), { timeout: 5_000 }).toBe(true)
    expect(await page.evaluate(() => (window as any)._history_index), 'one history step added for /vault ping').toBe(
      beforeCtrlHist.idx + 1,
    )
    await page.goBack()
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            idx: (window as any)._history_index,
            box: (window as any).MindBox.get(),
            targeted: document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#chat/vault/3', true)?.id,
          })),
        { message: 'Back returns to prior empty view', timeout: 10_000 },
      )
      .toEqual({ idx: beforeCtrlHist.idx, box: beforeCtrlHist.box, targeted: false })
    await page.goForward()
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            idx: (window as any)._history_index,
            box: (window as any).MindBox.get(),
            targeted: document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#chat/vault/3', true)?.id,
          })),
        { message: 'Forward returns to #chat/vault/3', timeout: 10_000 },
      )
      .toEqual({ idx: beforeCtrlHist.idx + 1, box: '#chat/vault/3', targeted: true })
    await restoreDone(page)

    // Recent typing in an item's editor keeps the lastEditTime guard (does not clear overlay early)
    const chat3Id = await page.evaluate(() => window._item('#chat/vault/3', true)!.id)
    await page.locator(`#super-container-${chat3Id} .content`).click()
    await expect(page.locator(`#textarea-${chat3Id}`)).toBeVisible({ timeout: 10_000 })
    await expect
      .poll(() => page.evaluate(() => !(window as any).__layoutPending && !document.querySelector('#sapper > .loading.visible')), {
        timeout: 10_000,
      })
      .toBe(true)
    await page.locator(`#textarea-${chat3Id}`).focus()
    await page.keyboard.type('g')
    const guardSnap = await page.evaluate(() => {
      const w = window as any
      const loading = document.querySelector('#sapper > .loading')!
      let sawOverlay = loading.classList.contains('visible')
      const mo = new MutationObserver(() => {
        if (loading.classList.contains('visible')) sawOverlay = true
      })
      mo.observe(loading, { attributes: true, attributeFilter: ['class'] })
      const sibling = w._create('#_pin edit guard probe', { save: false }) as { id: string }
      return new Promise<{ siblingId: string; inVisibleSlice: boolean; sawOverlay: boolean; heldDuringEdit: boolean }>(resolve => {
        const check = () => {
          const it = (w.__items as { id: string; index: number; rendered?: boolean }[]).find(x => x.id === sibling.id)
          if (it?.rendered) {
            mo.disconnect()
            resolve({
              siblingId: sibling.id,
              inVisibleSlice: it.index < w.__hideIndex,
              sawOverlay,
              heldDuringEdit: loading.classList.contains('visible') && !!w.__layoutPending,
            })
            return
          }
          requestAnimationFrame(check)
        }
        requestAnimationFrame(check)
      })
    })
    expect(guardSnap.inVisibleSlice, 'premise: pinned edit-guard probe is before hideIndex').toBe(true)
    expect(guardSnap.sawOverlay, 'premise: loading overlay was raised for unrendered pinned probe').toBe(true)
    expect(guardSnap.heldDuringEdit, 'recent item-editor typing keeps the delayed tryLayout guard').toBe(true)
    await expect
      .poll(() => page.evaluate(() => !(window as any).__layoutPending && !document.querySelector('#sapper > .loading.visible')), {
        timeout: 10_000,
      })
      .toBe(true)
    await page.locator(`#textarea-${chat3Id}`).focus()
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Escape')
    await expect.poll(activeItemEditor, { timeout: 5_000 }).toBeNull()
    await page.evaluate(id => void (window._item(id, true) as any)?.delete(false), guardSnap.siblingId)
    await userSet(page, '')

    // 10. Snoozed & off-list todo buttons, snooze clearing a bell, and a ringing bell unsnoozing (2026-11-25)
    const DIM_COLOR = 'rgba(255, 255, 255, 0.25)'
    const LIT_COLOR = 'rgb(255, 255, 255)'
    const mountedWidgets = () =>
      page.evaluate(() => [...document.querySelectorAll('.todoer-widget')].filter(w => !w.closest('#cache-div')).length)
    const mountedSnoozed = () =>
      page.evaluate(() => [...document.querySelectorAll('.todoer-widget')].filter((w: any) => !w.closest('#cache-div') && !!w._snoozed).length)
    const snoozedRowNames = () =>
      page.evaluate(() => {
        const w = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !!w._snoozed)
        return [...(w?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      })
    const matchingItemNames = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id]')]
          .filter(el => !!el.querySelector('.item-menu .index.matching'))
          .map(el => window._item('id:' + el.getAttribute('data-item-id'), true)?.name ?? null),
      )

    for (const text of [
      '#sb_snz\n#todo snoozed todo one',
      '#sb_snz2\nalpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega snoozed todo two #todo',
      '#sb_main\n#todo solo main todo',
      '#sb_bell\n#todo snooze clears bell and bell unsnoozes',
      '#sb_snz_list #_pin #_menu\n<<todoer_widget({snoozed: true})>>\n#_todoer',
    ]) {
      await page.evaluate(text => void window._create(text), text)
    }
    for (const name of ['#sb_snz', '#sb_snz2', '#sb_main', '#sb_bell', '#sb_snz_list']) {
      await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    }
    await expect.poll(mountedSnoozed, { message: 'pinned snoozed widget mounted', timeout: 15_000 }).toBe(1)
    await expect
      .poll(() => mainRowNames().then(r => ['#sb_snz', '#sb_snz2', '#sb_main', '#sb_bell'].every(n => r.includes(n))), { timeout: 15_000 })
      .toBe(true)

    // Snooze #sb_snz (3h) and #sb_snz2 (tomorrow) so #sb_snz stands first in the snoozed list
    const snoozeByKey = async (name: string, buttonRe: RegExp) => {
      await selectRow(name)
      await page.keyboard.press('s')
      await expect(page.locator('.snooze-modal'), `${name} snooze modal opens`).toBeVisible({ timeout: 5_000 })
      await page.locator('.snooze-modal .button', { hasText: buttonRe }).click()
      await expect(page.locator('.snooze-modal')).toBeHidden({ timeout: 5_000 })
      await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { message: `${name} snooze press settled`, timeout: 5_000 }).toBe(true)
    }
    await snoozeByKey('#sb_snz', /^3h$/)
    await snoozeByKey('#sb_snz2', /^tomorrow$/i)
    await expect.poll(snoozedRowNames, { message: 'both snoozed todos listed in order', timeout: 15_000 }).toEqual(['#sb_snz', '#sb_snz2'])

    // Snoozed rows start with a coarse time-left mark (rounded up) whose tooltip gives the locale end time
    const snoozedMarks = await page.evaluate(() => {
      const w = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !!w._snoozed)
      return [...(w?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(r => {
        const it = window._item(r.getAttribute('data-id')!, true) as any
        const m = r.querySelector('.list-item > mark.age:first-child') as HTMLElement | null
        const until = it?._global_store?._todoer?.snoozed ?? 0
        return {
          name: it?.name ?? null,
          text: m?.textContent ?? null,
          title: m?.getAttribute('title') ?? null,
          expectedTitle: until ? new Date(until).toLocaleString() : null,
        }
      })
    })
    expect(snoozedMarks.map(m => [m.name, m.title === m.expectedTitle]), 'snoozed rows carry mark.age with end-time locale tooltip').toEqual([
      ['#sb_snz', true],
      ['#sb_snz2', true],
    ])
    expect(snoozedMarks[0].text, '3h snoozed row shows 3h').toMatch(/^3h$/)
    expect(snoozedMarks[1].text, 'tomorrow snoozed row shows coarse time left').toMatch(/^(?:<1m|[1-9]\d*[mhd])$/)
    expect(snoozedMarks[0].title, 'snoozed mark tooltip carries date/time').toMatch(/\d/)

    // Left-truncated snoozed row (#sb_snz2, long text before #todo): time-left mark stays inside
    // the row at its left edge, the row stays one line of the usual height, and #todo stays visible at the right
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const w = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !!w._snoozed)
            return !!w && !w.hasAttribute('data-height-held')
          }),
        { message: 'snoozed list height hold released before left-truncated row geometry check', timeout: 5_000 },
      )
      .toBe(true)
    const rtlGeo = await page.evaluate(expectedMark => {
      const w = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !!w._snoozed)
      const rows = [...(w?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])]
      const byName = (name: string) => rows.find(r => window._item(r.getAttribute('data-id')!, true)?.name === name) ?? null
      const ltrRow = byName('#sb_snz')?.querySelector('.list-item') as HTMLElement | null
      const rtlRow = byName('#sb_snz2')?.querySelector('.list-item') as HTMLElement | null
      if (!ltrRow || !rtlRow) return null
      rtlRow.scrollIntoView({ block: 'center' })
      const ltrRect = ltrRow.getBoundingClientRect()
      const ltrMark = ltrRow.querySelector(':scope > mark.age:first-child')?.getBoundingClientRect() ?? null
      const rowRect = rtlRow.getBoundingClientRect()
      const mark = rtlRow.querySelector(':scope > mark.age:first-child') as HTMLElement | null
      const span = rtlRow.querySelector(':scope > .rtl-text') as HTMLElement | null
      const tag = span?.querySelector('mark:last-of-type') as HTMLElement | null
      if (!ltrMark || !mark || !span || !tag) return null
      const markRect = mark.getBoundingClientRect()
      const tagRect = tag.getBoundingClientRect()
      const hitMark = document.elementFromPoint((markRect.left + markRect.right) / 2, (markRect.top + markRect.bottom) / 2)
      const hitTag = document.elementFromPoint((tagRect.left + tagRect.right) / 2, (tagRect.top + tagRect.bottom) / 2)
      return {
        overflows: span.scrollWidth > span.clientWidth,
        markMatchesExpected: (mark.textContent ?? '') === expectedMark,
        tagText: tag.textContent ?? '',
        markInRow:
          markRect.left >= rowRect.left - 0.5 &&
          markRect.right <= rowRect.right + 0.5 &&
          markRect.top >= rowRect.top - 0.5 &&
          markRect.bottom <= rowRect.bottom + 0.5,
        markAtLeft: markRect.left - rowRect.left <= 8 && Math.abs(markRect.left - ltrMark.left) <= 1,
        hitMarkSelf: !!hitMark && (hitMark === mark || mark.contains(hitMark)),
        oneLineUsualHeight: Math.abs(rowRect.height - ltrRect.height) <= 1.5 && rowRect.height < ltrRect.height * 1.5,
        tagInRowAtRight:
          tagRect.left > markRect.right &&
          tagRect.right <= rowRect.right + 0.5 &&
          rowRect.right - tagRect.right <= 8 &&
          tagRect.top >= rowRect.top - 0.5 &&
          tagRect.bottom <= rowRect.bottom + 0.5,
        hitTagSelf: !!hitTag && (hitTag === tag || tag.contains(hitTag)),
      }
    }, snoozedMarks[1].text)
    expect(rtlGeo, 'left-truncated snoozed row keeps time-left mark at left, single-line height, and #todo at right').toEqual({
      overflows: true,
      markMatchesExpected: true,
      tagText: '#todo',
      markInRow: true,
      markAtLeft: true,
      hitMarkSelf: true,
      oneLineUsualHeight: true,
      tagInRowAtRight: true,
      hitTagSelf: true,
    })

    // 10a. Snoozed todo selected by its row while the snoozed list IS on the page (page row wins; both up/down lit via sequence)
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    const snoozedWidget = page.locator('.column:not(.hidden) .todoer-widget').filter({ has: page.locator('.list-item-container', { hasText: 'snoozed todo one' }) })
    // click mark.age inside the row so the click hits the row's own onclick (never a #todo tag mark)
    await snoozedWidget.locator('.list-item-container', { hasText: 'snoozed todo one' }).locator('.list-item mark.age').click()
    await expect.poll(boxNow, { message: 'clicking snoozed row selects #sb_snz', timeout: 5_000 }).toBe('#sb_snz')
    expect(await mountedSnoozed(), 'snoozed list stays mounted while pinned').toBe(1)
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, snooze: s.titles[s.names.indexOf('snooze')], nav: [s.colors.up, s.colors.down] })), {
        message: 'snoozed todo selected with mounted snoozed list has Unsnooze and lit up/down arrows',
        timeout: 5_000,
      })
      .toEqual({
        names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
        snooze: 'Unsnooze (s)',
        nav: [LIT_COLOR, LIT_COLOR],
      })

    // 10b. Unpin snoozed list (now visible only when searching its label, as in owner account): clicking #sb_snz
    //      hides the snoozed list, #sb_snz keeps its snoozed buttons (lit up/down while main list is mounted, Unsnooze),
    //      and key s unsnoozes it into main
    await page.evaluate(() => {
      const it = window._item('#sb_snz_list', true) as any
      it.write('#sb_snz_list #_menu\n<<todoer_widget({snoozed: true})>>\n#_todoer', '', { skip_save: false })
    })
    await userSet(page, '#sb_snz_list')
    await expect.poll(mountedSnoozed, { message: 'unpinned snoozed list mounts under its label search', timeout: 10_000 }).toBe(1)
    await expect.poll(snoozedRowNames, { timeout: 10_000 }).toEqual(['#sb_snz', '#sb_snz2'])
    await snoozedWidget.locator('.list-item-container', { hasText: 'snoozed todo one' }).locator('.list-item mark.age').click()
    await expect.poll(boxNow, { message: 'clicking row in unpinned snoozed list selects #sb_snz', timeout: 5_000 }).toBe('#sb_snz')
    await expect.poll(mountedSnoozed, { message: 'snoozed list leaves the page when #sb_snz is selected', timeout: 10_000 }).toBe(0)
    await expect
      .poll(() => guestState().then(s => ({ hidden: s.hidden, names: s.names, snooze: s.titles[s.names.indexOf('snooze')], nav: [s.colors.up, s.colors.down] })), {
        message: 'off-list snoozed todo keeps Unsnooze and bins with lit up/down',
        timeout: 5_000,
      })
      .toEqual({
        hidden: false,
        names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
        snooze: 'Unsnooze (s)',
        nav: [LIT_COLOR, LIT_COLOR],
      })
    await unfocus()
    await keys()
    await priorKeys()
    await page.keyboard.press('s')
    await expect.poll(() => mainRowNames().then(r => r.includes('#sb_snz')), { message: 's key unsnoozes off-list #sb_snz into main list', timeout: 15_000 }).toBe(true)
    expect(await boxNow(), '#sb_snz stays selected after off-list unsnooze').toBe('#sb_snz')
    expect([await keys(), await priorKeys()], 's key on off-list snoozed todo was taken and not forwarded').toEqual([[['KeyS', true, false]], []])
    await expect
      .poll(() => guestState().then(s => ({ snooze: s.titles[s.names.indexOf('snooze')], down: s.colors.down })), {
        message: 'after off-list unsnooze, buttons redraw from new main row (Snooze and lit down)',
        timeout: 10_000,
      })
      .toEqual({ snooze: 'Snooze (s)', down: LIT_COLOR })

    // 10c. Main-list todo selected by its label with ONLY its own item on the page (no todoer widgets mounted)
    //      and #logger installed: Done writes #done, logs the entry into today's daily log, and keeps #sb_main selected
    const origPinned = await page.evaluate(() => {
      const pinned = (window as any).__items.find((i: any) => i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? ''))
      const raw = pinned?.text ?? null
      if (pinned) (window._item('id:' + pinned.id, true) as any).write(raw.replace(/#_pin\s*/, ''), '', { skip_save: false })
      return pinned ? { id: pinned.id as string, text: raw as string } : null
    })
    expect(origPinned?.text, 'found pinned todoer item to unpin temporarily').toBeTruthy()
    const origPinnedText = origPinned!.text
    await selectRow('#sb_main')
    await expect.poll(mountedWidgets, { message: 'no todoer widgets mounted when only #sb_main is shown', timeout: 10_000 }).toBe(0)
    await expect.poll(matchingItemNames, { message: 'only #sb_main matches on the page', timeout: 10_000 }).toEqual(['#sb_main'])
    await expect
      .poll(() => guestState().then(s => ({ hidden: s.hidden, names: s.names, snooze: s.titles[s.names.indexOf('snooze')], nav: [s.colors.up, s.colors.down] })), {
        message: 'solo main todo gets main-list buttons with dimmed up/down',
        timeout: 5_000,
      })
      .toEqual({
        hidden: false,
        names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
        snooze: 'Snooze (s)',
        nav: [DIM_COLOR, DIM_COLOR],
      })
    await page.keyboard.press('d')
    await expect.poll(() => itemText('#sb_main').then(t => t?.saved ?? ''), { message: 'd completes solo main todo', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { message: 'solo done press (with #logger) settled', timeout: 10_000 }).toBe(true)
    const todayLog = () =>
      page.evaluate(() => {
        const d = new Date()
        const p = (n: number) => String(n).padStart(2, '0')
        const name = `#${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`
        return (window._item(name, true) as any)?.read?.('log') ?? ''
      })
    await expect.poll(todayLog, { message: '#logger recorded solo done entry in daily log', timeout: 10_000 }).toContain('done #todo solo main todo')
    await expect.poll(() => guestState().then(s => [s.hidden, s.names]), { message: 'completed solo todo drops todo bin buttons leaving history and dnd', timeout: 10_000 }).toEqual([false, ['history', 'dnd']])
    expect(await boxNow(), 'solo completed todo stays selected after #logger logs directly').toBe('#sb_main')
    await page.evaluate(() => (window as any)._update_dom?.())
    expect(await boxNow(), 'solo completed todo stays selected after page update').toBe('#sb_main')

    // 10c2. Dotted pinned list (#_pin/dot) stays in DOM under .super-container.hidden when folded:
    //       same selected item transitions visible -> folded -> visible with arrows lit -> dim -> lit and j following
    const visibleWidgets = () =>
      page.evaluate(
        () => [...document.querySelectorAll('.todoer-widget')].filter(w => !w.closest('#cache-div, .column.hidden, .super-container.hidden')).length,
      )
    const foldedWidgets = () =>
      page.evaluate(
        () => [...document.querySelectorAll('.todoer-widget')].filter(w => !!w.closest('.super-container.hidden') && !w.closest('#cache-div, .column.hidden')).length,
      )
    await page.evaluate(id => {
      ;(window._item('id:' + id, true) as any).write('#_pin/dot #_menu\n<<todoer_widget()>>\n#_todoer', '', { skip_save: false })
    }, origPinned!.id)
    const statusBar = page.locator('.header .status')
    await expect(statusBar.locator('.dots'), 'folded #_pin/dot list shows dots in status bar').toBeVisible({ timeout: 10_000 })
    await expect.poll(foldedWidgets, { message: 'folded list stays mounted inside .super-container.hidden', timeout: 10_000 }).toBe(1)
    expect(await visibleWidgets(), 'folded list is excluded from visible widgets').toBe(0)
    // Unfold via .status click -> visible state
    await statusBar.locator('.dots').click()
    await expect(statusBar.locator('.triangle'), 'clicking status unfolds #_pin/dot list').toBeVisible({ timeout: 5_000 })
    await expect.poll(visibleWidgets, { message: 'unfolded list counts as 1 visible widget', timeout: 10_000 }).toBe(1)
    await expect.poll(() => mainRowNames().then(r => r.includes('#sb_snz') && r.length >= 2), { message: 'unfolded list renders #sb_snz beside other rows', timeout: 10_000 }).toBe(true)
    await selectRow('#sb_snz')
    await unfocus()
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, nav: [s.colors.up, s.colors.down] })), {
        message: 'visible #_pin/dot list lights up/down for selected #sb_snz',
        timeout: 5_000,
      })
      .toEqual({ names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'], nav: [LIT_COLOR, LIT_COLOR] })
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b !== '#sb_snz' && b !== ''), { message: 'j advances when #_pin/dot list is visible', timeout: 5_000 }).toBe(true)
    await page.keyboard.press('k')
    await expect.poll(boxNow, { message: 'k returns to #sb_snz', timeout: 5_000 }).toBe('#sb_snz')
    // Fold via .status click while #sb_snz remains selected -> arrows dim automatically, j does nothing
    await statusBar.locator('.triangle').click()
    await expect(statusBar.locator('.dots'), 'clicking status folds #_pin/dot list again').toBeVisible({ timeout: 5_000 })
    await expect.poll(foldedWidgets, { message: 'refolded list stays in DOM under .super-container.hidden', timeout: 5_000 }).toBe(1)
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, nav: [s.colors.up, s.colors.down] })), {
        message: 'folding #_pin/dot list refreshes same selected item arrows to dim while keeping bins',
        timeout: 5_000,
      })
      .toEqual({ names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'], nav: [DIM_COLOR, DIM_COLOR] })
    await unfocus()
    await page.keyboard.press('j')
    await page.evaluate(() => (window as any)._update_dom?.())
    expect(await boxNow(), 'j does not walk hidden folded list from selected #sb_snz').toBe('#sb_snz')
    // Unfold again while #sb_snz remains selected -> arrows light up automatically, j moves again
    await statusBar.locator('.dots').click()
    await expect(statusBar.locator('.triangle'), 'second status click unfolds #_pin/dot list').toBeVisible({ timeout: 5_000 })
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, nav: [s.colors.up, s.colors.down] })), {
        message: 'unfolding #_pin/dot list refreshes same selected item arrows back to lit',
        timeout: 5_000,
      })
      .toEqual({ names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'], nav: [LIT_COLOR, LIT_COLOR] })
    await unfocus()
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b !== '#sb_snz' && b !== ''), { message: 'j advances again after unfolding', timeout: 5_000 }).toBe(true)
    // Also verify empty box + folded list cannot select a hidden row with j
    await statusBar.locator('.triangle').click()
    await expect(statusBar.locator('.dots')).toBeVisible({ timeout: 5_000 })
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    // Unpinned #sb_snz_list was edited in 10b, so it stays in the session fold on an empty box
    // (hidden deliveries do not restart sessionTime); collapse the session fold so only
    // the folded #_pin/dot widget remains mounted before pressing j
    const sessionHide = page.locator('.column:not(.hidden) .toggle.hide').first()
    await expect(sessionHide, 'session fold toggle shown on empty box').toBeVisible({ timeout: 5_000 })
    await sessionHide.click()
    await expect.poll(visibleWidgets, { message: 'no visible todoer widgets on empty box while #_pin/dot is folded', timeout: 5_000 }).toBe(0)
    expect(await foldedWidgets(), 'folded #_pin/dot widget remains mounted').toBe(1)
    await unfocus()
    await page.keyboard.press('j')
    await page.evaluate(() => (window as any)._update_dom?.())
    expect(await boxNow(), 'j from empty box does not select hidden folded row').toBe('')

    // Restore the pinned todoer item before bell checks (and for the phone row that follows)
    await page.evaluate(({ id, raw }) => {
      ;(window._item('id:' + id, true) as any).write(raw, '', { skip_save: false })
    }, { id: origPinned!.id, raw: origPinnedText })
    await expect.poll(mountedWidgets, { message: 'pinned todoer widgets restored', timeout: 15_000 }).toBe(2)

    // 10d. Snooze of a todo with a bell clears the bell; then a new projection ringing the bell unsnoozes it into main with its bell
    const bellId = (await savedId(page, '#sb_bell'))!
    const bellStoreDoc = (await storeDocId(`global_store_${bellId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-sb-bell'
    const mkState = (reason: string, surfaced: number, rev: number) => ({ held: 'owner', reason, epoch: 1, rev, surfaced, updated: Date.now() })
    await writeStore(bellStoreDoc, `global_store_${bellId}`, { _agent: { state: mkState('question', 1, 2) } }, BIN_USER, BIN_SECRET)
    const sbMainWidget = page.locator('.column:not(.hidden) .todoer-widget').first()
    const sbBellMainRow = sbMainWidget.locator('.list-item-container', { hasText: 'snooze clears bell and bell unsnoozes' })
    await expect(sbBellMainRow.locator('mark.waits'), '#sb_bell shows question bell before snooze').toHaveText('question', { timeout: 30_000 })
    await selectRow('#sb_bell')
    await expect.poll(() => guestState().then(s => s.names.includes('bell')), { message: '#sb_bell shows bell button before snooze', timeout: 5_000 }).toBe(true)
    await snoozeByKey('#sb_bell', /^3h$/)
    await expect.poll(() => mainRowNames().then(r => r.includes('#sb_bell')), { message: 'snoozed #sb_bell leaves main list', timeout: 15_000 }).toBe(false)
    await expect
      .poll(async () => ((await serverStore(`global_store_${bellId}`, BIN_USER, BIN_SECRET))?._todoer?.snoozed ?? 0) > Date.now(), {
        message: 'snooze writes snoozed in the server store',
        timeout: 30_000,
      })
      .toBe(true)
    const snoozedBellStore = (await serverStore(`global_store_${bellId}`, BIN_USER, BIN_SECRET))?._todoer ?? null
    expect(snoozedBellStore?.bell ?? null, 'snooze writes bell=1 in the same save').toBe(1)
    await selectRow('#sb_bell')
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, snooze: s.titles[s.names.indexOf('snooze')] })), {
        message: 'snoozed #sb_bell has no bell button and shows Unsnooze',
        timeout: 5_000,
      })
      .toEqual({ names: ['history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'], snooze: 'Unsnooze (s)' })
    await userSet(page, '#sb_snz_list')
    await expect.poll(() => snoozedRowNames().then(r => r.includes('#sb_bell')), { message: '#sb_bell sits in snoozed list', timeout: 10_000 }).toBe(true)
    const sbSnzWidget = page.locator('.column:not(.hidden) .todoer-widget').filter({ has: page.locator('.list-item-container', { hasText: 'snoozed todo two' }) })
    const sbBellSnzRow = sbSnzWidget.locator('.list-item-container', { hasText: 'snooze clears bell and bell unsnoozes' })
    await expect(sbBellSnzRow.locator('mark.waits'), 'snoozed #sb_bell row carries no bell').toHaveCount(0)

    expect(await page.evaluate(() => (window as any)._primary), 'this tab is the primary instance for bell unsnooze').toBe(true)
    await saved()
    await expect
      .poll(() => page.evaluate(() => !(window._item('#sb_bell', true) as any)?.saving_global_store), {
        message: 'snooze global_store save settled before remote projection arrives',
        timeout: 15_000,
      })
      .toBe(true)
    const keptBellTodoer = ((await serverStore(`global_store_${bellId}`, BIN_USER, BIN_SECRET)) ?? {})._todoer ?? {}
    const bellStoreDoc2 = (await storeDocId(`global_store_${bellId}`, BIN_USER, BIN_SECRET)) ?? bellStoreDoc
    await writeStore(bellStoreDoc2, `global_store_${bellId}`, { _todoer: keptBellTodoer, _agent: { state: mkState('blocked', 2, 3) } }, BIN_USER, BIN_SECRET)
    await expect.poll(() => snoozedRowNames().then(r => r.includes('#sb_bell')), { message: 'coming-up snoozed todo leaves snoozed list', timeout: 30_000 }).toBe(false)
    await expect.poll(() => mainRowNames().then(r => r.includes('#sb_bell')), { message: 'coming-up snoozed todo enters main list', timeout: 30_000 }).toBe(true)
    await expect(sbBellMainRow.locator('mark.waits'), 'unsnoozed #sb_bell carries its blocked bell in main list').toHaveText('blocked', { timeout: 15_000 })
    await expect
      .poll(async () => (await serverStore(`global_store_${bellId}`, BIN_USER, BIN_SECRET))?._todoer?.snoozed ?? null, {
        message: 'server store records snoozed=0 after bell unsnooze',
        timeout: 30_000,
      })
      .toBe(0)
    await selectRow('#sb_bell')
    await expect
      .poll(() => guestState().then(s => [s.names.includes('bell'), s.titles[s.names.indexOf('snooze')]]), {
        message: 'selected unsnoozed #sb_bell shows bell button and Snooze title',
        timeout: 5_000,
      })
      .toEqual([true, 'Snooze (s)'])

    // Clean up temporary snoozed-list item so only the two pinned widgets stand before the delegated-above walk
    answer.accept = true
    await page.evaluate(() => void (window._item('#sb_snz_list', true) as any)?.delete(false))
    await expect.poll(() => page.evaluate(() => window._exists('#sb_snz_list')), { timeout: 15_000 }).toBe(false)
    answer.accept = false
    await userSet(page, '')

    // 11. Cycling j/k walk with delegated list ABOVE main list: every row of every mounted list in page order
    //     (including unbelled delegated rows), wrapping at both ends, and delegated buttons/keys match click (2026-11-26)
    const widgetKinds = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.todoer-widget')]
          .filter(w => !w.closest('#cache-div'))
          .map((w: any) => (w._delegated ? 'delegated' : w._snoozed ? 'snoozed' : 'main')),
      )
    await page.evaluate(() => {
      const pinned = (window as any).__items.find((i: any) => i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? ''))
      if (pinned) {
        ;(window._item('id:' + pinned.id, true) as any).write(
          '#_pin \n<<todoer_widget({delegated: true})>>\n<<todoer_widget()>>\n#_todoer',
          '',
          { skip_save: false },
        )
      }
    })
    await expect.poll(widgetKinds, { message: 'delegated widget mounted above main widget', timeout: 15_000 }).toEqual(['delegated', 'main'])

    for (const text of [
      '#jk_del_a\n#todo walk delegated a',
      '#jk_del_b\nalpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega walk delegated b #todo',
    ]) {
      await page.evaluate(text => void window._create(text), text)
    }
    for (const name of ['#jk_del_a', '#jk_del_b']) {
      await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    }
    const jkAId = (await savedId(page, '#jk_del_a'))!
    const jkBId = (await savedId(page, '#jk_del_b'))!
    await writeStore(
      (await storeDocId(`global_store_${jkAId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-jk-a',
      `global_store_${jkAId}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 1, surfaced: 0, updated: Date.now() } } },
      BIN_USER,
      BIN_SECRET,
    )
    await writeStore(
      (await storeDocId(`global_store_${jkBId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-jk-b',
      `global_store_${jkBId}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 1, surfaced: 0, updated: Date.now() } } },
      BIN_USER,
      BIN_SECRET,
    )
    await expect
      .poll(() => delegatedRowNames().then(r => r.length >= 3 && r.includes('#jk_del_a') && r.includes('#jk_del_b')), {
        message: 'three delegated rows mounted above main list',
        timeout: 30_000,
      })
      .toBe(true)

    // Give the MIDDLE delegated row a checkin bell (with an older updated time so clearing demotes it)
    const delRows11 = (await delegatedRowNames()).filter((n): n is string => !!n)
    expect(delRows11.length, 'at least three delegated rows for walk').toBeGreaterThanOrEqual(3)
    const delBefore = delRows11[0]!
    const delBelled = delRows11[1]!
    const delAfter = delRows11[2]!
    const delBelledSavedId = (await savedId(page, delBelled))!
    await writeStore(
      (await storeDocId(`global_store_${delBelledSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-jk-bell',
      `global_store_${delBelledSavedId}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 2, surfaced: 1, surfaced_at: Date.now(), updated: Date.now() - 120_000 } } },
      BIN_USER,
      BIN_SECRET,
    )
    const delBelledId = await page.evaluate(n => window._item(n, true)?.id ?? null, delBelled)
    expect(delBelledId, 'found id for belled delegated row').toBeTruthy()
    await expect(
      page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delBelledId}"] mark.waits`),
      'middle delegated row shows checkin bell',
    ).toHaveText('checkin', { timeout: 30_000 })
    const promotedDel = [delBelled, delBefore, delAfter, ...delRows11.slice(3)]
    await expect.poll(delegatedRowNames, { message: 'bell promotes to top', timeout: 15_000 }).toEqual(promotedDel)
    // Persisted fresh_at on a non-bell fixture promotes it above the bell, then clearing restores baseline order
    const delAfterSavedId = (await savedId(page, delAfter))!
    const delAfterBase = await page.evaluate(n => ({ ...((window._item(n, true) as any)?._global_store?._agent?.state ?? {}) }), delAfter)
    const delAfterStore = (await storeDocId(`global_store_${delAfterSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-jk-fresh'
    await writeStore(delAfterStore, `global_store_${delAfterSavedId}`, { _agent: { state: { ...delAfterBase, rev: (delAfterBase.rev ?? 1) + 1, fresh_at: Date.now() } } }, BIN_USER, BIN_SECRET)
    await expect.poll(delegatedRowNames, { message: 'fresh_at promotes non-bell row above bell', timeout: 15_000 }).toEqual([delAfter, delBelled, delBefore, ...delRows11.slice(3)])
    await writeStore(delAfterStore, `global_store_${delAfterSavedId}`, { _agent: { state: { ...delAfterBase, rev: (delAfterBase.rev ?? 1) + 2, fresh_at: null } } }, BIN_USER, BIN_SECRET)
    await expect.poll(delegatedRowNames, { message: 'clearing fresh_at restores bell-first baseline order', timeout: 15_000 }).toEqual(promotedDel)
    await writeStore(delAfterStore, `global_store_${delAfterSavedId}`, { _agent: { state: { ...delAfterBase, rev: (delAfterBase.rev ?? 1) + 3, fresh_at: null, turn_open: true } } }, BIN_USER, BIN_SECRET)
    await expect.poll(delegatedRowNames, { message: 'Body turn_open ranks below bell and above waiting row', timeout: 15_000 }).toEqual([delBelled, delAfter, delBefore, ...delRows11.slice(3)])
    await writeStore(delAfterStore, `global_store_${delAfterSavedId}`, { _agent: { state: { ...delAfterBase, rev: (delAfterBase.rev ?? 1) + 4, fresh_at: null, turn_open: null } } }, BIN_USER, BIN_SECRET)
    await expect.poll(delegatedRowNames, { message: 'clearing Body turn_open restores baseline order', timeout: 15_000 }).toEqual(promotedDel)
    const delBeforeId = await page.evaluate(n => window._item(n, true)?.id ?? null, delBefore)
    const delAfterId = await page.evaluate(n => window._item(n, true)?.id ?? null, delAfter)
    await expect(
      page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delBeforeId}"] mark.waits`),
      'second delegated row has no bell',
    ).toHaveCount(0)
    await expect(
      page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delAfterId}"] mark.waits`),
      'third delegated row has no bell',
    ).toHaveCount(0)

    const mainRows11 = (await mainRowNames()).filter((n): n is string => !!n)
    expect(mainRows11.length, 'main list holds multiple rows below delegated list').toBeGreaterThanOrEqual(2)
    const expectedSeq11 = [...promotedDel, ...mainRows11]

    const pressAndRead = async (key: 'j' | 'k', expected: string, msg: string) => {
      await page.keyboard.press(key)
      await expect.poll(boxNow, { message: msg, timeout: 5_000 }).toBe(expected)
      return await boxNow()
    }

    // Forward walk from nothing selected: lands on promoted bell row, walks all delegated rows
    // and main list in page order, then wraps back to first delegated row
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    const fwdWalk: string[] = []
    for (const [i, target] of [...expectedSeq11, delBelled].entries()) {
      fwdWalk.push(await pressAndRead('j', target, `j step ${i + 1} lands on ${target}`))
    }
    expect(fwdWalk, 'j walks promoted bell, delegated, main, wraps').toEqual([...expectedSeq11, delBelled])
    expect(fwdWalk.includes(delBefore) && fwdWalk.includes(delAfter), 'j walk stops on unbelled delegated rows').toBe(true)

    // Backward walk from first delegated row: wraps to last main row, walks main list and delegated list in reverse
    const bwdExpected = [...expectedSeq11.slice(1).reverse(), delBelled]
    const bwdWalk: string[] = []
    for (const [i, target] of bwdExpected.entries()) {
      bwdWalk.push(await pressAndRead('k', target, `k step ${i + 1} lands on ${target}`))
    }
    expect(bwdWalk, 'k walks backward across main list and every delegated row and wraps back').toEqual(bwdExpected)
    expect(bwdWalk.includes(delBefore) && bwdWalk.includes(delAfter), 'k walk stops on unbelled delegated rows').toBe(true)

    // From nothing selected, k lands on last row of sequence (last main row)
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    await pressAndRead('k', mainRows11[mainRows11.length - 1]!, 'k from empty selects last row of sequence')

    // Unbelled delegated row reached by j shows and takes the same buttons and keys as reached by click
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    await pressAndRead('j', delBelled, 'j 1 lands on promoted delBelled')
    await pressAndRead('j', delBefore, 'j 2 lands on unbelled delBefore')
    await pressAndRead('j', delAfter, 'j 3 lands on unbelled delAfter')
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, titles: s.titles, nav: [s.colors.up, s.colors.down] })), {
        message: 'unbelled delegated row reached by j shows delegated list buttons with lit arrows',
        timeout: 5_000,
      })
      .toEqual({
        names: ['history', 'agent', 'owner', 'dnd', 'up', 'down'],
        titles: ['Show last change (h)', 'Delegate to the agent (a)', 'Take back from the agent (u)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)'],
        nav: [LIT_COLOR, LIT_COLOR],
      })
    await keys()
    await priorKeys()
    await page.keyboard.press('d')
    await page.waitForTimeout(150)
    expect(
      [await boxNow(), (await itemText(delAfter))?.saved?.includes('#done') ?? false, await keys(), await priorKeys()],
      'd on unbelled delegated row reached by j leaves it undone and forwards to prior hook',
    ).toEqual([delAfter, false, [['KeyD', false, false]], ['KeyD']])

    const clickDelRow = async (id: string, name: string) => {
      // click mark.age inside the row so the click hits the row's own onclick (never a #todo tag mark)
      await page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] .list-item mark.age`).first().click()
      await expect.poll(boxNow, { message: `clicking unbelled delegated row selects ${name}`, timeout: 5_000 }).toBe(name)
      // let the row click's select_in_target _update_dom() settle before stepping away with j/k
      await expect
        .poll(
          () =>
            page.evaluate(itemId => {
              const t = document.querySelector('.container.target')
              return t?.getAttribute('data-item-id') === itemId && !!t.getAttribute('data-selection')
            }, id),
          { message: `clicked delegated row ${name} settled target selection`, timeout: 5_000 },
        )
        .toBe(true)
      await unfocus()
    }
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await clickDelRow(delAfterId!, delAfter)
    await expect
      .poll(() => guestState().then(s => ({ names: s.names, titles: s.titles, nav: [s.colors.up, s.colors.down] })), {
        message: 'clicking unbelled delegated row shows identical buttons to reaching it by j',
        timeout: 5_000,
      })
      .toEqual({
        names: ['history', 'agent', 'owner', 'dnd', 'up', 'down'],
        titles: ['Show last change (h)', 'Delegate to the agent (a)', 'Take back from the agent (u)', 'Do not disturb (z)', 'Previous row (k; Shift+k in other window)', 'Next row (j; Shift+j in other window)'],
        nav: [LIT_COLOR, LIT_COLOR],
      })
    await pressAndRead('j', promotedDel[3] ?? mainRows11[0]!, 'j from unbelled delegated row steps to next row in page order')
    await clickDelRow(delAfterId!, delAfter)
    await pressAndRead('k', delBefore, 'k from unbelled delegated row steps to previous row in page order')

    // Click unbelled delegated row AFTER promoted bell: j -> delAfter, k -> delBelled
    await clickDelRow(delBeforeId!, delBefore)
    await pressAndRead('j', delAfter, 'j from second delegated row steps to delAfter')
    await clickDelRow(delBeforeId!, delBefore)
    await pressAndRead('k', delBelled, 'k from second delegated row steps to promoted delBelled')

    // Clearing the selected bell moves the row out of the bell group while keeping selection on it
    await clickDelRow(delBelledId!, delBelled)
    await page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delBelledId}"] mark.waits`).click()
    await expect(page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delBelledId}"] mark.waits`)).toHaveCount(0, { timeout: 15_000 })
    await expect.poll(delegatedRowNames, { message: 'cleared bell demotes', timeout: 15_000 }).not.toEqual(promotedDel)
    expect(await boxNow(), 'selection stays after bell clear').toBe(delBelled)
    await expect(page.locator(`.column:not(.hidden) .todoer-widget .list-item-container.selected[data-id="${delBelledId}"]`)).toHaveCount(1)

    // Narrow 420 px delegated project row cut on the left (#jk_del_b) with stats/wake projection
    // and an uncleared checkin bell: mark.age.wake shows bare age with drawn clock ::after matching
    // the bell while its tooltip begins with the full stats/wake status line; bell stays whole and
    // trailing #todo clicks into MindBox
    const projWake = new Date(Date.now() + 2 * 86_400_000 + 12 * 3_600_000)
    await writeStore(
      (await storeDocId(`global_store_${jkBId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-jk-b',
      `global_store_${jkBId}`,
      {
        _agent: {
          state: {
            held: 'agent',
            reason: 'delegated',
            project: true,
            epoch: 2,
            rev: 10,
            surfaced: 2,
            updated: Date.now() - 5 * 60_000,
            wake: projWake.getTime(),
            stats: { children: 3, workers: 5, active: 1, cost: 41.2, sub: 12.5, since: Date.now() - 3600_000 },
          },
        },
      },
      BIN_USER,
      BIN_SECRET,
    )
    const jkBItemId = (await page.evaluate(() => window._item('#jk_del_b', true)?.id ?? null))!
    const projRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${jkBItemId}"]`)
    await expect(projRow.locator('mark.waits'), 'delegated project row shows checkin bell').toHaveText('checkin', { timeout: 30_000 })
    await expect(projRow.locator('mark.age.wake'), 'delegated project row shows age and orange clock countdown').toHaveText('5m 3d', { timeout: 15_000 })
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await page.setViewportSize({ width: 420, height: 800 })
    try {
      const projGeo = await page.evaluate(itemId => {
        const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${itemId}"] > .list-item`) as HTMLElement | null
        if (!row) return null
        row.scrollIntoView({ block: 'center' })
        const age = row.querySelector(':scope > mark.age:first-child') as HTMLElement | null
        const bell = row.querySelector(':scope > mark.waits') as HTMLElement | null
        const span = row.querySelector(':scope > .rtl-text') as HTMLElement | null
        const tag = span?.querySelector('mark:last-of-type') as HTMLElement | null
        if (!age || !bell || !span || !tag) return null
        const rowRect = row.getBoundingClientRect()
        const ageRect = age.getBoundingClientRect()
        const bellRect = bell.getBoundingClientRect()
        const spanRect = span.getBoundingClientRect()
        const tagRect = tag.getBoundingClientRect()
        const hitAt = (r: DOMRect) =>
          r.width > 0 && r.height > 0 ? document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) : null
        const hitAge = hitAt(ageRect)
        const hitBell = hitAt(bellRect)
        const hitTag = hitAt(tagRect)
        const ageTitle = age.getAttribute('title') ?? ''
        const clockAfter = getComputedStyle(age.querySelector('.wake-left')!, '::before')
        const bellBefore = getComputedStyle(bell, '::before')
        const clockW = parseFloat(clockAfter.width)
        const clockH = parseFloat(clockAfter.height)
        const bellW = parseFloat(bellBefore.width)
        const bellH = parseFloat(bellBefore.height)
        return {
          ageStartsInRow:
            ageRect.left >= rowRect.left - 0.5 &&
            ageRect.left <= rowRect.left + 8 &&
            ageRect.right <= rowRect.right + 0.5 &&
            ageRect.top >= rowRect.top - 0.5 &&
            ageRect.bottom <= rowRect.bottom + 0.5 &&
            ageRect.width >= 24,
          ageUncut: age.scrollWidth <= age.clientWidth + 1,
          ageHasWakeClass: age.classList.contains('wake'),
          clockMatchesBell:
            clockW > 0 &&
            clockH > 0 &&
            Math.abs(clockW - bellW) <= 0.5 &&
            Math.abs(clockH - bellH) <= 0.5 &&
            clockAfter.marginLeft === bellBefore.marginRight,
          ageHasTooltip: ageTitle.includes('next wake'),
          ageTitleStartsWithFullLine: ageTitle.split('\n')[0] === '5m · 3c · 5w · $41.20 (sub $12.50) · wake in 3d',
          hitAgeSelf: !!hitAge && (hitAge === age || age.contains(hitAge)),
          bellText: bell.textContent ?? '',
          bellInRow:
            bellRect.left > ageRect.right &&
            bellRect.right <= rowRect.right + 0.5 &&
            bellRect.top >= rowRect.top - 0.5 &&
            bellRect.bottom <= rowRect.bottom + 0.5 &&
            bell.scrollWidth <= bell.clientWidth + 1,
          hitBellSelf: !!hitBell && (hitBell === bell || bell.contains(hitBell)),
          spanHasPrecedingText: spanRect.width > tagRect.width + 10 && span.scrollWidth > span.clientWidth,
          tagText: tag.textContent ?? '',
          tagInRow:
            tagRect.left > bellRect.right &&
            tagRect.left >= spanRect.left - 0.5 &&
            tagRect.right <= rowRect.right + 0.5 &&
            tagRect.top >= rowRect.top - 0.5 &&
            tagRect.bottom <= rowRect.bottom + 0.5,
          hitTagSelf: !!hitTag && (hitTag === tag || tag.contains(hitTag)),
        }
      }, jkBItemId)
      expect(projGeo, 'narrow 420 px delegated project row keeps uncut bare age with drawn clock matching bell, full tooltip, whole bell, and whole clickable trailing #todo inside row').toEqual({
        ageStartsInRow: true,
        ageUncut: true,
        ageHasWakeClass: true,
        clockMatchesBell: true,
        ageHasTooltip: true,
        ageTitleStartsWithFullLine: true,
        hitAgeSelf: true,
        bellText: 'checkin',
        bellInRow: true,
        hitBellSelf: true,
        spanHasPrecedingText: true,
        tagText: '#todo',
        tagInRow: true,
        hitTagSelf: true,
      })
      await projRow.locator('.list-item > .rtl-text > mark:last-of-type').click()
      await expect.poll(boxNow, { message: 'clicking trailing #todo tag on narrow delegated project row sets MindBox to #todo', timeout: 5_000 }).toBe('#todo')
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 })
      await userSet(page, '')
    }

    // Delegated LTR named project row with stats/wake projection and uncleared checkin bell:
    // shows bare age + wake alarm with full status line first in tooltip, keeps bell
    // height/alignment at 1280 px, keeps mark, bell, clickable name, and #todo whole at 420 px,
    // and shrinks the lead at 320 px so #todo stays whole and clickable with room for `alpha`
    const ltrNamedLabel = '#narrow_ltr_named_proj'
    await page.evaluate(label => {
      window._create(
        `${label}\n#todo alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau`,
      )
    }, ltrNamedLabel)
    const findSaved = (needle: string) =>
      page.evaluate(sub => window.__items.find(i => (i.savedText ?? '').includes(sub))?.savedId ?? null, needle)
    await expect.poll(() => findSaved(ltrNamedLabel), { message: 'LTR named project item saved', timeout: 30_000 }).toBeTruthy()
    const ltrNamedSavedId = (await findSaved(ltrNamedLabel))!
    const ltrNamedItemId = (await page.evaluate(
      sub => window.__items.find(i => (i.savedText ?? '').includes(sub))?.id ?? null,
      ltrNamedLabel,
    ))!
    const ltrProjState = {
      _agent: {
        state: {
          held: 'agent',
          reason: 'delegated',
          project: true,
          epoch: 2,
          rev: 10,
          surfaced: 2,
          updated: Date.now() - 5 * 60_000,
          wake: projWake.getTime(),
          stats: { children: 3, workers: 5, active: 1, cost: 41.2, sub: 12.5, since: Date.now() - 3600_000 },
        },
      },
    }
    await writeStore(
      (await storeDocId(`global_store_${ltrNamedSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-ltr-named',
      `global_store_${ltrNamedSavedId}`,
      ltrProjState,
      BIN_USER,
      BIN_SECRET,
    )
    const ltrNamedRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${ltrNamedItemId}"]`)
    await expect(ltrNamedRow.locator('mark.waits'), 'LTR named project row shows checkin bell').toHaveText('checkin', { timeout: 30_000 })
    await expect(ltrNamedRow.locator('mark.age.wake'), 'LTR named project row shows age and orange clock countdown').toHaveText('5m 3d', { timeout: 15_000 })
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    try {
      // Wide 1280 px: the bare age + drawn clock mark keeps the bell's and a no-wake age mark's height/alignment
      const wideAgeGeo = await page.evaluate(itemId => {
        const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${itemId}"] > .list-item`) as HTMLElement | null
        if (!row) return null
        row.scrollIntoView({ block: 'center' })
        const age = row.querySelector(':scope > mark.age:first-child') as HTMLElement | null
        const bell = row.querySelector(':scope > mark.waits') as HTMLElement | null
        const plainAge = row.closest('.list')?.querySelector('.list-item > mark.age:not(.wake)') as HTMLElement | null
        const plainRow = plainAge?.parentElement as HTMLElement | null
        if (!age || !bell || !plainAge || !plainRow) return null
        const rowRect = row.getBoundingClientRect()
        const ageRect = age.getBoundingClientRect()
        const bellRect = bell.getBoundingClientRect()
        const plainRect = plainAge.getBoundingClientRect()
        const plainRowRect = plainRow.getBoundingClientRect()
        const clockAfter = getComputedStyle(age.querySelector('.wake-left')!, '::before')
        const bellBefore = getComputedStyle(bell, '::before')
        const clockW = parseFloat(clockAfter.width)
        const clockH = parseFloat(clockAfter.height)
        const bellW = parseFloat(bellBefore.width)
        const bellH = parseFloat(bellBefore.height)
        return {
          ageHasWakeClass: age.classList.contains('wake'),
          ageHeightMatchesBell: Math.abs(ageRect.height - bellRect.height) <= 1,
          ageTopMatchesBell: Math.abs(ageRect.top - bellRect.top) <= 1,
          ageHeightNotTall: ageRect.height <= 19,
          ageMatchesPlain:
            Math.abs(ageRect.height - plainRect.height) <= 1 &&
            Math.abs(ageRect.top - rowRect.top - (plainRect.top - plainRowRect.top)) <= 1,
          clockMatchesBell:
            clockW > 0 &&
            clockH > 0 &&
            Math.abs(clockW - bellW) <= 0.5 &&
            Math.abs(clockH - bellH) <= 0.5 &&
            clockAfter.marginLeft === bellBefore.marginRight,
        }
      }, ltrNamedItemId)
      expect(wideAgeGeo, 'wide 1280 px LTR delegated wake mark keeps bell and plain-age height/alignment and matches bell icon box').toEqual({
        ageHasWakeClass: true,
        ageHeightMatchesBell: true,
        ageTopMatchesBell: true,
        ageHeightNotTall: true,
        ageMatchesPlain: true,
        clockMatchesBell: true,
      })

      const measureLtrNamed = (checkLabel: boolean) =>
        page.evaluate(
          ([id, lblText, checkLbl]) => {
            const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] > .list-item`) as HTMLElement | null
            if (!row) return null
            row.scrollIntoView({ block: 'center' })
            const age = row.querySelector(':scope > mark.age:first-child') as HTMLElement | null
            const bell = row.querySelector(':scope > mark.waits') as HTMLElement | null
            const lead = row.querySelector(':scope > .ltr-lead') as HTMLElement | null
            const marks = [...row.querySelectorAll('mark:not(.age):not(.waits)')] as HTMLElement[]
            const tag = marks.find(m => m.textContent === '#todo') ?? null
            const label = marks.find(m => m.textContent === lblText) ?? null
            if (!age || !bell || !tag || !label) return null
            const rowRect = row.getBoundingClientRect()
            const ageRect = age.getBoundingClientRect()
            const bellRect = bell.getBoundingClientRect()
            const leadRect = lead?.getBoundingClientRect() ?? null
            const tagRect = tag.getBoundingClientRect()
            const labelRect = label.getBoundingClientRect()
            const hitAt = (r: DOMRect) =>
              r.width > 0 && r.height > 0 ? document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) : null
            const hitAge = hitAt(ageRect)
            const hitBell = hitAt(bellRect)
            const hitTag = hitAt(tagRect)
            const hitTagRight =
              tagRect.width > 2 && tagRect.height > 0
                ? document.elementFromPoint(tagRect.right - 2, (tagRect.top + tagRect.bottom) / 2)
                : null
            const hitLabel = checkLbl ? hitAt(labelRect) : null
            const ageTitle = age.getAttribute('title') ?? ''
            const plainAge = row.closest('.list')?.querySelector('.list-item > mark.age:not(.wake)') as HTMLElement | null
            const plainRow = plainAge?.parentElement as HTMLElement | null
            const plainRect = plainAge?.getBoundingClientRect() ?? null
            const plainRowRect = plainRow?.getBoundingClientRect() ?? null
            const clockAfter = getComputedStyle(age.querySelector('.wake-left')!, '::before')
            const bellBefore = getComputedStyle(bell, '::before')
            const clockW = parseFloat(clockAfter.width)
            const clockH = parseFloat(clockAfter.height)
            const bellW = parseFloat(bellBefore.width)
            const bellH = parseFloat(bellBefore.height)
            const afterText = tag.nextSibling
            let alphaStartRect: DOMRect | null = null
            if (afterText && afterText.nodeType === Node.TEXT_NODE && (afterText.textContent ?? '').startsWith(' alpha')) {
              const range = document.createRange()
              range.setStart(afterText, 1)
              range.setEnd(afterText, 4)
              alphaStartRect = range.getBoundingClientRect()
            }
            const beforeTagRight = leadRect?.right ?? bellRect.right
            return {
              ageStartsInRow:
                ageRect.left >= rowRect.left - 0.5 &&
                ageRect.left <= rowRect.left + 8 &&
                ageRect.right <= rowRect.right + 0.5 &&
                ageRect.top >= rowRect.top - 0.5 &&
                ageRect.bottom <= rowRect.bottom + 0.5 &&
                ageRect.width >= 24,
              ageHasWakeClass: age.classList.contains('wake'),
              ageMatchesPlain:
                !!plainRect &&
                !!plainRowRect &&
                Math.abs(ageRect.height - plainRect.height) <= 1 &&
                Math.abs(ageRect.top - rowRect.top - (plainRect.top - plainRowRect.top)) <= 1,
              clockMatchesBell:
                clockW > 0 &&
                clockH > 0 &&
                Math.abs(clockW - bellW) <= 0.5 &&
                Math.abs(clockH - bellH) <= 0.5 &&
                clockAfter.marginLeft === bellBefore.marginRight,
              ageHasTooltip: ageTitle.includes('next wake'),
              ageTitleStartsWithFullLine: ageTitle.split('\n')[0] === '5m · 3c · 5w · $41.20 (sub $12.50) · wake in 3d',
              hitAgeSelf: !!hitAge && (hitAge === age || age.contains(hitAge)),
              bellText: bell.textContent ?? '',
              bellInRow:
                bellRect.left > ageRect.right &&
                bellRect.right <= rowRect.right + 0.5 &&
                bellRect.top >= rowRect.top - 0.5 &&
                bellRect.bottom <= rowRect.bottom + 0.5 &&
                bell.scrollWidth <= bell.clientWidth + 1,
              hitBellSelf: !!hitBell && (hitBell === bell || bell.contains(hitBell)),
              labelInRow: checkLbl
                ? !!leadRect &&
                  leadRect.left > bellRect.right &&
                  leadRect.width >= 60 &&
                  leadRect.right <= rowRect.right + 0.5 &&
                  leadRect.top >= rowRect.top - 0.5 &&
                  leadRect.bottom <= rowRect.bottom + 0.5
                : null,
              hitLabelSelf: checkLbl ? !!hitLabel && (hitLabel === label || label.contains(hitLabel)) : null,
              tagText: tag.textContent ?? '',
              tagInRow:
                tagRect.left > beforeTagRight &&
                tagRect.right <= rowRect.right + 0.5 &&
                tagRect.top >= rowRect.top - 0.5 &&
                tagRect.bottom <= rowRect.bottom + 0.5,
              hitTagSelf: !!hitTag && (hitTag === tag || tag.contains(hitTag)),
              hitTagRightSelf: !!hitTagRight && (hitTagRight === tag || tag.contains(hitTagRight)),
              alphaStartFits:
                !!alphaStartRect &&
                alphaStartRect.width > 0 &&
                alphaStartRect.left >= tagRect.right &&
                alphaStartRect.right <= rowRect.right - 12 &&
                rowRect.right - tagRect.right >= 20,
            }
          },
          [ltrNamedItemId, ltrNamedLabel, checkLabel] as const,
        )

      await page.setViewportSize({ width: 420, height: 800 })
      const ltrNamed420Geo = await measureLtrNamed(true)
      expect(ltrNamed420Geo, 'narrow 420 px LTR named delegated project row keeps bare age with drawn clock matching bell, full tooltip, whole bell, clickable name, and whole #todo with room for alpha').toEqual({
        ageStartsInRow: true,
        ageHasWakeClass: true,
        ageMatchesPlain: true,
        clockMatchesBell: true,
        ageHasTooltip: true,
        ageTitleStartsWithFullLine: true,
        hitAgeSelf: true,
        bellText: 'checkin',
        bellInRow: true,
        hitBellSelf: true,
        labelInRow: true,
        hitLabelSelf: true,
        tagText: '#todo',
        tagInRow: true,
        hitTagSelf: true,
        hitTagRightSelf: true,
        alphaStartFits: true,
      })
      await ltrNamedRow.locator('mark', { hasText: new RegExp(`^${ltrNamedLabel}$`) }).click()
      await expect.poll(boxNow, { message: 'clicking name tag on narrow 420 px LTR named project row sets MindBox to the item name', timeout: 5_000 }).toBe(ltrNamedLabel)
      await userSet(page, '')
      await expect.poll(boxNow, { timeout: 5_000 }).toBe('')

      await page.setViewportSize({ width: 320, height: 800 })
      const ltrNamed320Geo = await measureLtrNamed(false)
      expect(ltrNamed320Geo, 'narrow 320 px LTR named delegated project row shrinks lead so whole #todo stays inside row and hits at centre and right edge with room for alpha').toEqual({
        ageStartsInRow: true,
        ageHasWakeClass: true,
        ageMatchesPlain: true,
        clockMatchesBell: true,
        ageHasTooltip: true,
        ageTitleStartsWithFullLine: true,
        hitAgeSelf: true,
        bellText: 'checkin',
        bellInRow: true,
        hitBellSelf: true,
        labelInRow: null,
        hitLabelSelf: null,
        tagText: '#todo',
        tagInRow: true,
        hitTagSelf: true,
        hitTagRightSelf: true,
        alphaStartFits: true,
      })
      await ltrNamedRow.locator('mark', { hasText: /^#todo$/ }).click()
      await expect.poll(boxNow, { message: 'clicking #todo tag on narrow 320 px LTR named project row sets MindBox to #todo', timeout: 5_000 }).toBe('#todo')
      await userSet(page, '')
      await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
      await page.evaluate(id => {
        const it = window._item('id:' + id, true) as any
        it?.write?.(it.text.replace('\n', ' +3p\n'), '')
      }, ltrNamedItemId)
      await expect(ltrNamedRow.locator('mark.score')).toHaveText('+3', { timeout: 10_000 })
      const measureScore320 = () => page.evaluate(id => {
        const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] > .list-item`) as HTMLElement | null
        const age = row?.querySelector(':scope > mark.age.wake') as HTMLElement | null
        const sc = row?.querySelector(':scope > mark.score') as HTMLElement | null
        const bell = row?.querySelector(':scope > mark.waits') as HTMLElement | null
        const tag = [...(row?.querySelectorAll('mark:not(.age):not(.waits):not(.score)') ?? [])].find(m => m.textContent === '#todo') as HTMLElement | null
        const plain = row?.closest('.list')?.querySelector('.list-item > mark.age:not(.wake)')?.parentElement?.getBoundingClientRect()
        if (!row || !age || !sc || !bell || !tag || !plain) return null
        row.scrollIntoView({ block: 'center' })
        const [r, a, s, b, t] = [row, age, sc, bell, tag].map(e => e.getBoundingClientRect())
        const hit = (x: DOMRect, el: HTMLElement) => { const h = document.elementFromPoint((x.left + x.right) / 2, (x.top + x.bottom) / 2); return !!h && (h === el || el.contains(h)) }
        return {
          oneLine: Math.abs(r.height - plain.height) <= 1.5 && Math.abs(a.top - t.top) <= 2 && Math.abs(b.top - t.top) <= 2,
          ordered: a.right < s.left && s.right < b.left && b.right < t.left && t.right <= r.right + 0.5,
          hitBell: hit(b, bell),
          hitTag: hit(t, tag),
        }
      }, ltrNamedItemId)
      expect(await measureScore320(), '320 px row with countdown, score, bell stays one line and clickable').toEqual({ oneLine: true, ordered: true, hitBell: true, hitTag: true })
      await page.evaluate(id => {
        const it = window._item('id:' + id, true) as any
        it?.write?.(it.text.replace(' +3p\n', ' #decision\n'), '')
      }, ltrNamedItemId)
      const decisionPill = ltrNamedRow.locator('mark.score.decision')
      await expect(decisionPill, 'a decision shows its pill: drawn, named by its title, no word in it').toBeVisible({ timeout: 10_000 })
      await expect(decisionPill).toHaveAttribute('title', 'decision')
      await expect(decisionPill).toHaveText('')
      expect(
        await decisionPill.evaluate(el => {
          const glyph = getComputedStyle(el, '::before')
          return [parseFloat(glyph.width) > 4, parseFloat(glyph.height) > 4, /svg/.test(glyph.maskImage || glyph.webkitMaskImage || '')]
        }),
        'the pill holds a glyph: a drawn mask of its own size'
      ).toEqual([true, true, true])
      expect(await measureScore320(), '320 px row with countdown, decision, bell stays one line and clickable').toEqual({ oneLine: true, ordered: true, hitBell: true, hitTag: true })
      // 320 px decision marks with countdown, bell, lead, and #todo:
      // measure 99.99, 100.00, max accepted 900719925474.09, and 99.99 + 100% odds against
      // .ltr-text's actual clipping edge (accounting for ellipsis: protecting `#todo` and the
      // un-ellipsed useful prefix `alp` of `alpha`, since `alpha`'s tail hits the ellipsis)
      const setLtrDecision = async (group: string) => {
        await page.evaluate(([id, grp]) => {
          const it = window._item('id:' + id, true) as any
          const lines = it.text.split('\n')
          lines[0] = `${lines[0].split(' ')[0]} (${grp}) #decision`
          it.write(lines.join('\n'), '')
        }, [ltrNamedItemId, group] as const)
      }
      const measureDecision320 = () => page.evaluate(id => {
        const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] > .list-item`) as HTMLElement | null
        const age = row?.querySelector(':scope > mark.age.wake') as HTMLElement | null
        const sc = row?.querySelector(':scope > mark.score.decision') as HTMLElement | null
        const od = row?.querySelector(':scope > mark.score:not(.decision)') as HTMLElement | null
        const bell = row?.querySelector(':scope > mark.waits') as HTMLElement | null
        const lead = row?.querySelector(':scope > .ltr-lead') as HTMLElement | null
        const txtBox = row?.querySelector(':scope > .ltr-text') as HTMLElement | null
        const tag = [...(row?.querySelectorAll('mark:not(.age):not(.waits):not(.score)') ?? [])].find(m => m.textContent === '#todo') as HTMLElement | null
        const plain = row?.closest('.list')?.querySelector('.list-item > mark.age:not(.wake)')?.parentElement?.getBoundingClientRect()
        if (!row || !age || !sc || !bell || !tag || !plain || !txtBox) return null
        row.scrollIntoView({ block: 'center' })
        const glyph = getComputedStyle(sc, '::before')
        const [r, a, s, b, t, tx] = [row, age, sc, bell, tag, txtBox].map(e => e.getBoundingClientRect())
        const odCs = od ? getComputedStyle(od) : null
        const odRect = od ? od.getBoundingClientRect() : null
        const odVisHidden = !!od && !!odCs && !!odRect && odCs.display !== 'none' && odCs.visibility !== 'hidden' && odCs.position === 'absolute' && /inset\(50%\)/.test(odCs.clipPath) && odRect.width <= 1.5 && odRect.height <= 1.5
        const odShown = !!od && !!odCs && !!odRect && odCs.display !== 'none' && !odVisHidden && odRect.width > 2
        const o = odShown ? odRect : null
        const ld = lead ? lead.getBoundingClientRect() : null
        const hit = (x: DOMRect, el: HTMLElement) => {
          if (x.width <= 0 || x.height <= 0) return false
          const h = document.elementFromPoint((x.left + x.right) / 2, (x.top + x.bottom) / 2)
          return !!h && (h === el || el.contains(h))
        }
        const hitRight = (x: DOMRect, el: HTMLElement) => {
          if (x.width <= 2 || x.height <= 0) return false
          const h = document.elementFromPoint(x.right - 2, (x.top + x.bottom) / 2)
          return !!h && (h === el || el.contains(h))
        }
        const afterText = tag.nextSibling
        let alphaRect: DOMRect | null = null
        let alpRect: DOMRect | null = null
        let charW = 0
        if (afterText && afterText.nodeType === Node.TEXT_NODE && (afterText.textContent ?? '').startsWith(' alpha')) {
          const rOne = document.createRange()
          rOne.setStart(afterText, 1)
          rOne.setEnd(afterText, 2)
          charW = rOne.getBoundingClientRect().width
          const rFull = document.createRange()
          rFull.setStart(afterText, 1)
          rFull.setEnd(afterText, 6)
          alphaRect = rFull.getBoundingClientRect()
          const rStart = document.createRange()
          rStart.setStart(afterText, 1)
          rStart.setEnd(afterText, 4)
          alpRect = rStart.getBoundingClientRect()
        }
        const txtOverflow = txtBox.scrollWidth > txtBox.clientWidth + 0.5
        const rowPadRight = parseFloat(getComputedStyle(row).paddingRight) || 0
        const clipRight = Math.min(tx.right - (txtOverflow ? charW : 0), r.right - rowPadRight)
        const rd = (n: number) => Math.round(n * 10) / 10
        return {
          rowW: rd(r.width), rowRight: rd(r.right), clipRight: rd(clipRight), txtOverflow,
          ageW: rd(a.width),
          stakeW: rd(s.width), stakeRight: rd(s.right),
          oddsPresent: !!od, oddsShown: odShown, oddsVisHidden: odVisHidden, oddsW: o ? rd(o.width) : 0, oddsRight: o ? rd(o.right) : null,
          bellW: rd(b.width), bellRight: rd(b.right),
          leadW: ld ? rd(ld.width) : 0,
          tagLeft: rd(t.left), tagRight: rd(t.right), tagW: rd(t.width),
          alphaLeft: alphaRect ? rd(alphaRect.left) : null, alphaRight: alphaRect ? rd(alphaRect.right) : null,
          alpRight: alpRect ? rd(alpRect.right) : null,
          mask: parseFloat(glyph.width) > 4 && parseFloat(glyph.height) > 4 && /svg/.test(glyph.maskImage || glyph.webkitMaskImage || ''),
          oneLine: Math.abs(r.height - plain.height) <= 1.5 && Math.abs(a.top - t.top) <= 2 && Math.abs(b.top - t.top) <= 2 && Math.abs(s.top - t.top) <= 2,
          ordered: a.right < s.left && (!o || (s.right < o.left && o.right < b.left)) && s.right < b.left && b.right < t.left && t.right <= clipRight + 0.5,
          hitStake: hit(s, sc),
          hitOdds: o && od ? hit(o, od) : null,
          hitBell: hit(b, bell),
          hitTag: hit(t, tag),
          hitTagRight: hitRight(t, tag),
          hitAlp: !!alpRect && hit(alpRect, txtBox),
          stakeUnclipped: sc.scrollWidth <= sc.clientWidth + 1,
          tagInRow: t.right <= clipRight + 0.5,
          alphaFits: !!alphaRect && alphaRect.width > 0 && alphaRect.left >= t.right && alphaRect.right <= clipRight + 0.5,
          alpFits: !!alpRect && alpRect.width > 0 && alpRect.left >= t.right && alpRect.right <= clipRight + 0.5,
        }
      }, ltrNamedItemId)

      const oddsPill = ltrNamedRow.locator('mark.score:not(.decision)')
      const ltrMeasurements: Record<string, Awaited<ReturnType<typeof measureDecision320>>> = {}
      for (const [label, group, expStake, expOdds] of [
        ['99.99', 'stake:99.99', '99.99', null],
        ['100.00', 'stake:100.00', '100.00', null],
        ['max', 'stake:900719925474.09', '900719925474.09', null],
        ['99.99+100%', 'stake:99.99,odds:100%', '99.99', 100],
      ] as const) {
        await setLtrDecision(group)
        await expect(decisionPill, `320 px decision stake pill shows ${expStake}`).toHaveText(expStake, { timeout: 10_000 })
        await expect(decisionPill).toHaveAttribute('title', `Decision stake ${expStake} points`)
        await expect(decisionPill).toHaveAccessibleName(`Decision stake ${expStake} points`)
        if (expOdds == null) {
          await expect(oddsPill, `320 px ${label} row has no odds mark`).toHaveCount(0)
        } else {
          await expect(oddsPill, `320 px ${label} row keeps odds mark in DOM`).toHaveCount(1)
          await expect(oddsPill).toHaveText(`${expOdds}%`)
          await expect(oddsPill).toHaveAttribute('title', `${expOdds} percent chance of coming up`)
          await expect(oddsPill, '320 px visually-hidden odds mark keeps accessible name in accessibility tree').toHaveAccessibleName(`${expOdds} percent chance of coming up`)
          await expect.poll(
            () => oddsPill.evaluate(el => {
              const cs = getComputedStyle(el)
              const r = el.getBoundingClientRect()
              return cs.display !== 'none' && cs.position === 'absolute' && /inset\(50%\)/.test(cs.clipPath) && r.width <= 1.5 && r.height <= 1.5
            }),
            { message: '320 px crowded age+bell row visually hides secondary odds mark via CSS layout', timeout: 5_000 },
          ).toBe(true)
        }
        ltrMeasurements[label] = await measureDecision320()
      }

      // Check every 320 px variant keeps fork mask, one line, stake, bell, whole #todo tag, and the protected
      // useful prefix (`alp` of `alpha`, measured against .ltr-text's actual clipping edge with ellipsis accounted
      // for — at 320 px the tail of `alpha` reaches the ellipsis while `alp` stays un-ellipsed and hit-testable)
      for (const label of ['99.99', '100.00', 'max', '99.99+100%'] as const) {
        const m = ltrMeasurements[label]
        expect(m, `320 px ltr ${label} keeps fork mask, one line, stake, bell, whole #todo tag, and un-ellipsed prefix alp: ${JSON.stringify(m)}`).toMatchObject({
          mask: true, oneLine: true, ordered: true, hitStake: true, hitBell: true, hitTag: true, hitTagRight: true, hitAlp: true, tagInRow: true, alpFits: true,
        })
      }
      expect(ltrMeasurements['99.99'], `320 px 99.99 stake is unclipped: ${JSON.stringify(ltrMeasurements['99.99'])}`).toMatchObject({ stakeUnclipped: true })
      expect(ltrMeasurements['100.00'], `320 px 100.00 stake is unclipped: ${JSON.stringify(ltrMeasurements['100.00'])}`).toMatchObject({ stakeUnclipped: true })
      expect(
        ltrMeasurements['99.99+100%'],
        `320 px 99.99+100% keeps stake unclipped and visually hides chance mark first: ${JSON.stringify(ltrMeasurements['99.99+100%'])}`,
      ).toMatchObject({ stakeUnclipped: true, oddsShown: false, oddsVisHidden: true })

      // Widening back to 420 px restores the chance mark on the same row while keeping bell, #todo, and un-ellipsed prefix `alp` of `alpha`
      await page.setViewportSize({ width: 420, height: 800 })
      await expect(oddsPill, '420 px ltr row shows 100% odds pill again').toBeVisible({ timeout: 5_000 })
      await expect(oddsPill).toHaveAccessibleName('100 percent chance of coming up')
      const ltr420Both = await measureDecision320()
      expect(
        ltr420Both,
        `420 px ltr row shows both 99.99 and 100% with bell, #todo, and un-ellipsed prefix alp: ${JSON.stringify(ltr420Both)}`,
      ).toMatchObject({
        mask: true, oneLine: true, ordered: true, oddsShown: true, hitStake: true, hitOdds: true, hitBell: true, hitTag: true, hitTagRight: true, hitAlp: true, alpFits: true,
      })
      const waitSelectedTarget = async (label: string, id: string, message: string) => {
        await expect.poll(boxNow, { message, timeout: 5_000 }).toBe(label)
        await expect.poll(
          () => page.evaluate(tid => {
            const t = document.querySelector('.container.target')
            return !!t && t.getAttribute('data-item-id') === tid && !!t.getAttribute('data-selection')
          }, id),
          { message: `${message} (target & selection)`, timeout: 5_000 },
        ).toBe(true)
      }
      const clearSelectedTarget = async (prevId: string) => {
        await userSet(page, '')
        await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
        await expect.poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null), { timeout: 5_000 }).not.toBe(prevId)
      }
      await ltrNamedRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await oddsPill.click()
      await waitSelectedTarget(ltrNamedLabel, ltrNamedItemId, 'clicking 420 px decision odds pill selects the row')
      await clearSelectedTarget(ltrNamedItemId)

      await page.setViewportSize({ width: 320, height: 800 })
      await expect.poll(
        () => oddsPill.evaluate(el => {
          const cs = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return cs.display !== 'none' && cs.position === 'absolute' && /inset\(50%\)/.test(cs.clipPath) && r.width <= 1.5 && r.height <= 1.5
        }),
        { message: 'returning to 320 px visually hides odds mark again on crowded age+bell row', timeout: 5_000 },
      ).toBe(true)
      await ltrNamedRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await decisionPill.click()
      await waitSelectedTarget(ltrNamedLabel, ltrNamedItemId, 'clicking 320 px decision stake pill selects the row')
      await ltrNamedRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await ltrNamedRow.locator('mark', { hasText: /^#todo$/ }).click()
      await expect.poll(boxNow, { message: 'clicking #todo tag on 320 px stake+odds row keeps tag action', timeout: 5_000 }).toBe('#todo')
      await ltrNamedRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await ltrNamedRow.locator('mark.waits').click()
      await expect(ltrNamedRow.locator('mark.waits'), 'clicking bell on 320 px stake+odds row keeps bell clear action').toHaveCount(0, { timeout: 10_000 })
      // Age-only check at 320 px: clearing the bell immediately restores the chance mark visibly
      await expect.poll(
        () => oddsPill.evaluate(el => {
          const cs = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return cs.display !== 'none' && cs.position !== 'absolute' && r.width > 10 && r.height > 8
        }),
        { message: 'clearing bell at 320 px immediately restores decision chance mark on age-only row', timeout: 5_000 },
      ).toBe(true)
      await expect(oddsPill).toHaveAccessibleName('100 percent chance of coming up')

      // Prefix decision row at 320 px: `(stake:12.34)` and widest `(stake:99.99,odds:100%)`, with checked server cleanup
      let prefRefusedDeletes = 0
      const prefCreatedIds = new Set<string>()
      await page.evaluate(() => void window._create('#bl_pref_dec Choose a site #todo (stake:12.34) #decision'))
      await expect.poll(() => findSaved('#bl_pref_dec'), { message: '320 px prefix decision saved', timeout: 30_000 }).toBeTruthy()
      const prefDecSid = (await findSaved('#bl_pref_dec'))!
      prefCreatedIds.add(prefDecSid)
      const prefDecId = (await page.evaluate(() => window.__items.find(i => (i.savedText ?? '').includes('#bl_pref_dec'))?.id ?? null))!
      try {
        const prefRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${prefDecId}"]`)
        const prefPill = prefRow.locator('mark.score.decision')
        const prefOdds = prefRow.locator('mark.score:not(.decision)')
        const measurePref320 = () => prefRow.evaluate(c => {
          const row = c.querySelector(':scope > .list-item') as HTMLElement | null
          const sc = row?.querySelector(':scope > mark.score.decision') as HTMLElement | null
          const od = row?.querySelector(':scope > mark.score:not(.decision)') as HTMLElement | null
          const txt = row?.querySelector(':scope > .rtl-text') as HTMLElement | null
          const tag = [...(row?.querySelectorAll('mark:not(.age):not(.waits):not(.score)') ?? [])].find(m => m.textContent === '#todo') as HTMLElement | null
          if (!row || !sc || !txt || !tag) return null
          row.scrollIntoView({ block: 'center' })
          const glyph = getComputedStyle(sc, '::before')
          const [r, s, tx, tg] = [row, sc, txt, tag].map(e => e.getBoundingClientRect())
          const odShown = !!od && getComputedStyle(od).display !== 'none' && od.getBoundingClientRect().width > 0
          const o = odShown ? od!.getBoundingClientRect() : null
          const hit = (x: DOMRect, el: HTMLElement) => { const h = document.elementFromPoint((x.left + x.right) / 2, (x.top + x.bottom) / 2); return !!h && (h === el || el.contains(h)) }
          const hitRight = (x: DOMRect, el: HTMLElement) => { const h = document.elementFromPoint(x.right - 2, (x.top + x.bottom) / 2); return !!h && (h === el || el.contains(h)) }
          let wordRect: DOMRect | null = null
          let charW = 0
          for (const node of [...txt.childNodes]) {
            if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').includes('Choose')) {
              const idx = node.textContent!.indexOf('Choose')
              const rOne = document.createRange()
              rOne.setStart(node, idx)
              rOne.setEnd(node, idx + 1)
              charW = rOne.getBoundingClientRect().width
              const rng = document.createRange()
              rng.setStart(node, idx)
              rng.setEnd(node, idx + 6)
              wordRect = rng.getBoundingClientRect()
              break
            }
          }
          const txtOverflow = txt.scrollWidth > txt.clientWidth + 0.5
          const rowPadLeft = parseFloat(getComputedStyle(row).paddingLeft) || 0
          const clipLeft = Math.max(tx.left + (txtOverflow ? charW : 0), r.left + rowPadLeft)
          const rd = (n: number) => Math.round(n * 10) / 10
          return {
            rowW: rd(r.width), rowRight: rd(r.right), clipLeft: rd(clipLeft), txtOverflow,
            stakeW: rd(s.width), stakeRight: rd(s.right),
            oddsPresent: !!od, oddsShown: odShown, oddsW: o ? rd(o.width) : 0, oddsRight: o ? rd(o.right) : null,
            tagLeft: rd(tg.left), tagRight: rd(tg.right),
            wordLeft: wordRect ? rd(wordRect.left) : null, wordRight: wordRect ? rd(wordRect.right) : null,
            rtl: row.classList.contains('rtl'),
            mask: parseFloat(glyph.width) > 4 && parseFloat(glyph.height) > 4 && /svg/.test(glyph.maskImage || glyph.webkitMaskImage || ''),
            oneLine: r.height <= 30 && Math.abs(s.top - tg.top) <= 2 && (!o || Math.abs(o.top - tg.top) <= 2),
            ordered: (o ? s.right < o.left && o.right < tx.left : s.right < tx.left) && tg.right <= r.right + 0.5,
            hitScore: hit(s, sc),
            hitOdds: o && od ? hit(o, od) : null,
            hitTag: hit(tg, tag),
            hitTagRight: hitRight(tg, tag),
            hitWord: !!wordRect && hit(wordRect, txt),
            wordFits: !!wordRect && wordRect.width > 0 && wordRect.left >= clipLeft - 0.5 && wordRect.right <= tg.left + 0.5,
            omitsGroup: !/(?:stake|odds|#decision)/.test(txt.textContent ?? '') && (txt.textContent ?? '').includes('Choose a site'),
          }
        })
        await expect(prefPill, '320 px prefix decision shows 12.34 pill').toHaveText('12.34', { timeout: 10_000 })
        await expect(prefPill).toHaveAttribute('title', 'Decision stake 12.34 points')
        await expect(prefPill).toHaveAccessibleName('Decision stake 12.34 points')
        const pref12 = await measurePref320()
        expect(
          pref12,
          `320 px prefix decision row keeps rtl layout, fork mask, one line, hit targets, first useful word, and clean title: ${JSON.stringify(pref12)}`,
        ).toMatchObject({ rtl: true, mask: true, oneLine: true, ordered: true, hitScore: true, hitTag: true, hitTagRight: true, hitWord: true, wordFits: true, omitsGroup: true })
        // Widest both marks on prefix row at 320 px: `(stake:99.99,odds:100%)`
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any)?.write?.('#bl_pref_dec Choose a site #todo (stake:99.99,odds:100%) #decision', '')
        }, prefDecId)
        await expect(prefPill, '320 px prefix decision shows 99.99 pill').toHaveText('99.99', { timeout: 10_000 })
        await expect(prefPill).toHaveAccessibleName('Decision stake 99.99 points')
        await expect(prefOdds, '320 px prefix decision shows 100% odds pill').toHaveText('100%', { timeout: 10_000 })
        await expect(prefOdds).toHaveAttribute('title', '100 percent chance of coming up')
        await expect(prefOdds).toHaveAccessibleName('100 percent chance of coming up')
        const prefBoth = await measurePref320()
        expect(
          prefBoth,
          `320 px prefix decision row with 99.99 + 100% keeps both marks, rtl layout, fork mask, one line, hit targets, first useful word, and clean title: ${JSON.stringify(prefBoth)}`,
        ).toMatchObject({ rtl: true, mask: true, oneLine: true, ordered: true, oddsShown: true, hitScore: true, hitOdds: true, hitTag: true, hitTagRight: true, hitWord: true, wordFits: true, omitsGroup: true })
        await prefRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await prefPill.click()
        await waitSelectedTarget('#bl_pref_dec', prefDecId, 'clicking 320 px prefix decision stake pill selects #bl_pref_dec')
        await clearSelectedTarget(prefDecId)
        await prefRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await prefOdds.click()
        await waitSelectedTarget('#bl_pref_dec', prefDecId, 'clicking 320 px prefix decision odds pill selects #bl_pref_dec')
        await prefRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await prefRow.locator('mark', { hasText: /^#todo$/ }).click()
        await expect.poll(boxNow, { message: 'clicking #todo on 320 px prefix decision row sets MindBox to #todo', timeout: 5_000 }).toBe('#todo')
      } finally {
        await userSet(page, '')
        await saved()
        await page.evaluate(id => window._item('id:' + id, true)?.delete(false), prefDecId)
        for (const id of prefCreatedIds) {
          try {
            await firestore().collection('items').doc(id).delete()
          } catch {
            prefRefusedDeletes++
          }
        }
        await expect.poll(async () => {
          const localGone = await page.evaluate(id => window._item('id:' + id, true) == null, prefDecId)
          if (!localGone) return false
          const snaps = await Promise.all([...prefCreatedIds].map(id => firestore().collection('items').doc(id).get()))
          return snaps.every(s => !s.exists)
        }, { message: '320 px prefix decision removed locally and on server', timeout: 15_000 }).toBe(true)
      }
      expect(prefRefusedDeletes, 'no server-side cleanup delete refused for 320 px prefix decision').toBe(0)

      // 360 px / 420 px Ask narrow checks:
      // bare delegated age + bell (hides swing visually while keeping accessible name; extreme ask capped;
      // restores at 420 px and immediately on bell clear at 360 px; extreme ask+swing both bounded),
      // long prefix (left ellipsis clipping edge + hit-test tag & adjacent word `winter?`),
      // long suffix (right ellipsis clipping edge + hit-test tag & adjacent word `permit`),
      // and both Someday forms (`∞` and `∞ ×2`, without bell) measured at 360 px
      let askRefusedDeletes = 0
      const askCreatedSids = new Set<string>()
      const askLocalIds: string[] = []
      const createAskFixture = async (marker: string, text: string) => {
        await page.evaluate(t => void window._create(t), text)
        await expect.poll(() => findSaved(marker), { message: `360 px ask fixture ${marker} saved`, timeout: 30_000 }).toBeTruthy()
        const sid = (await findSaved(marker))!
        askCreatedSids.add(sid)
        const lid = (await page.evaluate(m => window.__items.find(i => (i.savedText ?? '').includes(m))?.id ?? null, marker))!
        askLocalIds.push(lid)
        return { sid, lid }
      }
      const askHost = await createAskFixture(
        '#bl_ask_snz_host',
        '#bl_ask_snz_host #_pin\n<<todoer_widget({snoozed: true, scored: true})>>\n#_todoer',
      )
      const askDel = await createAskFixture(
        '#bl_ask_del_proj',
        '#bl_ask_del_proj_long_name (ask:0.20,swing:1.20)\n#todo site permit review across multiple agencies and sites',
      )
      const askPref = await createAskFixture(
        '#bl_ask_pref_long',
        '#bl_ask_pref_long_project_alpha_beta_gamma Will the permit arrive before winter? #todo (ask:0.20,swing:1.20)',
      )
      const askSuf = await createAskFixture(
        'bl_ask_suf_sentinel',
        '#todo permit approval deadline across every county office bl_ask_suf_sentinel (ask:0.20,swing:1.20)',
      )
      const askSd = await createAskFixture(
        'bl_ask_sd_sentinel',
        '#todo permit approval deadline across every county office bl_ask_sd_sentinel (ask:0.20,swing:1.20)',
      )
      try {
        askCreatedSids.add('e2e-ask-del-store')
        askCreatedSids.add('e2e-ask-sd-store')
        await writeStore(
          'e2e-ask-del-store',
          `global_store_${askDel.sid}`,
          { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() - 3_600_000 } } },
          BIN_USER,
          BIN_SECRET,
        )
        await writeStore(
          'e2e-ask-sd-store',
          `global_store_${askSd.sid}`,
          { _todoer: { snoozed: Number.MAX_SAFE_INTEGER, snooze_count: 1 } },
          BIN_USER,
          BIN_SECRET,
        )
        const askDelSel = `.column:not(.hidden) .todoer-widget .list-item-container[data-id="${askDel.lid}"]`
        const askPrefSel = `.column:not(.hidden) .todoer-widget .list-item-container[data-id="${askPref.lid}"]`
        const askSufSel = `.column:not(.hidden) .todoer-widget .list-item-container[data-id="${askSuf.lid}"]`
        const askSdSel = `#super-container-${askHost.lid} .todoer-widget .list-item-container[data-id="${askSd.lid}"]`
        const askDelRow = page.locator(askDelSel)
        const askPrefRow = page.locator(askPrefSel)
        const askSufRow = page.locator(askSufSel)
        const askSdRow = page.locator(askSdSel)
        await expect(askDelRow.locator('mark.age'), 'bare delegated ask age rendered').toHaveText('1h', { timeout: 15_000 })
        await expect(askDelRow.locator('mark.waits'), 'delegated ask checkin bell rendered').toHaveText('checkin', { timeout: 15_000 })
        await expect(askSdRow.locator('mark.age'), 'someday ask mark visible in scored snoozed widget').toBeVisible({ timeout: 15_000 })
        await expect(askSdRow.locator('mark.age'), 'someday ask rendered as ∞ in scored snoozed widget').toHaveText('∞', { timeout: 15_000 })

        type PairSpec = { primarySel: string; secondarySel?: string; omittedPattern: string }
        const ASK_PAIR: PairSpec = {
          primarySel: ':scope > mark.score.ask',
          secondarySel: ':scope > mark.score.swing',
          omittedPattern: '(?:ask:|swing:)',
        }
        const PULL_PAIR: PairSpec = {
          primarySel: ':scope > mark.score.pull',
          secondarySel: ':scope > mark.score.pull + mark.score',
          omittedPattern: '(?:pull:|for:)',
        }
        const HINGE_SINGLE: PairSpec = {
          primarySel: ':scope > mark.score.hinge',
          omittedPattern: 'hinge:',
        }
        const measureAskRow = (sel: string, word: string, rtl = false, pair: PairSpec = ASK_PAIR) =>
          page.evaluate(
            ([selector, targetWord, isRtl, primarySel, secondarySel, omittedPattern]) => {
              const c = document.querySelector(selector) as HTMLElement | null
              if (!c || !c.isConnected) return null
              const row = c.querySelector(':scope > .list-item') as HTMLElement | null
              const age = row?.querySelector(':scope > mark.age') as HTMLElement | null
              const askEl = row?.querySelector(primarySel) as HTMLElement | null
              const swEl = secondarySel ? (row?.querySelector(secondarySel) as HTMLElement | null) : null
              const bell = row?.querySelector(':scope > mark.waits') as HTMLElement | null
              const txtBox = (row?.querySelector(':scope > .rtl-text, :scope > .ltr-text') as HTMLElement | null) ?? row
              const tag = [...(row?.querySelectorAll('mark:not(.age):not(.waits):not(.score)') ?? [])].find(m => m.textContent === '#todo') as HTMLElement | null
              if (!row || !askEl || (secondarySel && !swEl) || !txtBox || !tag) return null
              row.scrollIntoView({ block: 'center' })
              const [r, ak, tg, tx] = [row, askEl, tag, txtBox].map(e => e.getBoundingClientRect())
              const ag = age ? age.getBoundingClientRect() : null
              const bl = bell ? bell.getBoundingClientRect() : null
              const askCs = getComputedStyle(askEl)
              const swCs = swEl ? getComputedStyle(swEl) : null
              const swRect = swEl ? swEl.getBoundingClientRect() : null
              const swVisHidden =
                !!swCs &&
                !!swRect &&
                swCs.display !== 'none' &&
                swCs.visibility !== 'hidden' &&
                swCs.position === 'absolute' &&
                /inset\(50%\)/.test(swCs.clipPath) &&
                swRect.width <= 1.5 &&
                swRect.height <= 1.5
              const swShown = !!swCs && !!swRect && swCs.display !== 'none' && !swVisHidden && swRect.width > 2
              const sw = swShown ? swRect : null
              const hit = (x: DOMRect, el: HTMLElement) => {
                if (x.width <= 0 || x.height <= 0) return false
                const h = document.elementFromPoint((x.left + x.right) / 2, (x.top + x.bottom) / 2)
                return !!h && (h === el || el.contains(h))
              }
              const hitRight = (x: DOMRect, el: HTMLElement) => {
                if (x.width <= 2 || x.height <= 0) return false
                const h = document.elementFromPoint(x.right - 2, (x.top + x.bottom) / 2)
                return !!h && (h === el || el.contains(h))
              }
              let wordRect: DOMRect | null = null
              let charW = 0
              for (const node of [...txtBox.childNodes]) {
                if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').includes(targetWord)) {
                  const idx = node.textContent!.indexOf(targetWord)
                  const rOne = document.createRange()
                  rOne.setStart(node, idx)
                  rOne.setEnd(node, idx + 1)
                  charW = rOne.getBoundingClientRect().width
                  const rng = document.createRange()
                  rng.setStart(node, idx)
                  rng.setEnd(node, idx + targetWord.length)
                  wordRect = rng.getBoundingClientRect()
                  break
                }
              }
              const txtOverflow = txtBox.scrollWidth > txtBox.clientWidth + 0.5
              const rowPadLeft = parseFloat(getComputedStyle(row).paddingLeft) || 0
              const rowPadRight = parseFloat(getComputedStyle(row).paddingRight) || 0
              const clipLeft = isRtl
                ? Math.max(tx.left + (txtOverflow ? charW : 0), r.left + rowPadLeft)
                : Math.max(tx.left, r.left + rowPadLeft)
              const clipRight = isRtl
                ? Math.min(tx.right, r.right - rowPadRight)
                : Math.min(tx.right - (txtOverflow ? charW : 0), r.right - rowPadRight)
              const rowClipLeft = r.left + rowPadLeft
              const rowClipRight = r.right - rowPadRight
              let ageClipped = false
              if (age && ag) {
                const glyph = age.querySelector(':scope > .someday-glyph') as HTMLElement | null
                const gRect = glyph ? glyph.getBoundingClientRect() : null
                const tailNode = [...age.childNodes].find(
                  n => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0,
                ) as Text | undefined
                let tailRect: DOMRect | null = null
                if (tailNode) {
                  const tr = document.createRange()
                  tr.selectNodeContents(tailNode)
                  tailRect = tr.getBoundingClientRect()
                }
                const ageBoxes = [ag, ...(gRect ? [gRect] : []), ...(tailRect ? [tailRect] : [])]
                ageClipped = ageBoxes.some(
                  b => b.width <= 0 || b.height <= 0 || b.left < rowClipLeft - 0.5 || b.right > rowClipRight + 0.5,
                )
              }
              const rd = (n: number) => Math.round(n * 10) / 10
              return {
                rowW: rd(r.width), rowH: rd(r.height),
                ageW: ag ? rd(ag.width) : 0, ageClipped,
                askW: rd(ak.width), askInClip: ak.width > 0 && ak.height > 0 && ak.left >= rowClipLeft - 0.5 && ak.right <= rowClipRight + 0.5, askClipped: askEl.scrollWidth > askEl.clientWidth + 1, askEllipsis: askCs.textOverflow === 'ellipsis' && askCs.overflowX === 'clip',
                swingShown: swShown, swingVisHidden: swVisHidden, swingW: sw ? rd(sw.width) : 0, swingClipped: swShown && swEl ? swEl.scrollWidth > swEl.clientWidth + 1 : false,
                bellW: bl ? rd(bl.width) : 0,
                tagLeft: rd(tg.left), tagRight: rd(tg.right),
                wordLeft: wordRect ? rd(wordRect.left) : null, wordRight: wordRect ? rd(wordRect.right) : null,
                clipLeft: rd(clipLeft), clipRight: rd(clipRight), txtOverflow,
                rtl: row.classList.contains('rtl'),
                oneLine: r.height <= 30 && Math.abs(ak.top - tg.top) <= 2.5 && (!sw || Math.abs(sw.top - tg.top) <= 2.5) && (!ag || Math.abs(ag.top - tg.top) <= 2.5) && (!bl || Math.abs(bl.top - tg.top) <= 2.5),
                ordered: (!ag || ag.right < ak.left) && (!sw || ak.right < sw.left) && (!bl || (sw ? sw.right < bl.left : ak.right < bl.left)) && (bl ? bl.right < tg.left : sw ? sw.right < tg.left : ak.right < tg.left),
                hitAge: ag && age ? hit(ag, age) : null,
                hitAsk: hit(ak, askEl),
                hitSwing: sw && swEl ? hit(sw, swEl) : null,
                hitBell: bl && bell ? hit(bl, bell) : null,
                hitTag: hit(tg, tag),
                hitTagRight: hitRight(tg, tag),
                hitWord: !!wordRect && hit(wordRect, txtBox),
                tagInClip: tg.left >= clipLeft - 0.5 && tg.right <= clipRight + 0.5,
                wordInClip: !!wordRect && wordRect.width > 0 && wordRect.left >= clipLeft - 0.5 && wordRect.right <= clipRight + 0.5,
                omitsPair: !new RegExp(omittedPattern).test(txtBox.textContent ?? ''),
              }
            },
            [sel, word, rtl, pair.primarySel, pair.secondarySel ?? '', pair.omittedPattern] as const,
          )

        await page.setViewportSize({ width: 360, height: 800 })
        // 1) Bare delegated age + bell at 360 px: swing visually hidden (accessible name preserved), ask/bell/#todo/`site` protected
        await expect(askDelRow.locator('mark.score.ask')).toHaveAccessibleName('Question, value of knowing 0.20 points')
        await expect(askDelRow.locator('mark.score.swing')).toHaveAccessibleName('Swing 1.20 points')
        const del360 = await measureAskRow(askDelSel, 'site', false)
        expect(del360, `360px ask del age+bell: ${JSON.stringify(del360)}`).toMatchObject({
          swingShown: false, swingVisHidden: true, askClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // Extreme widths on crowded 360 px age+bell row: ask bounded, swing visually hidden with full accessible name
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name (ask:900719925474.09,swing:900719925474.09)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(askDelRow.locator('mark.score.ask')).toHaveAccessibleName('Question, value of knowing 900719925474.09 points', { timeout: 10_000 })
        await expect(askDelRow.locator('mark.score.swing')).toHaveAccessibleName('Swing 900719925474.09 points')
        const del360Max = await measureAskRow(askDelSel, 'site', false)
        expect(del360Max, `360px ask del max+bell: ${JSON.stringify(del360Max)}`).toMatchObject({
          swingShown: false, swingVisHidden: true, askClipped: true, oneLine: true, ordered: true,
          hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // Restore 0.20/1.20 and widen to 420 px -> swing restores visibly
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name (ask:0.20,swing:1.20)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(askDelRow.locator('mark.score.ask')).toHaveText('? 0.20', { timeout: 10_000 })
        await page.setViewportSize({ width: 420, height: 800 })
        const del420 = await measureAskRow(askDelSel, 'site', false)
        expect(del420, `420px ask del age+bell: ${JSON.stringify(del420)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: false, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // Back to 360 px: swing hides visually again; clear bell -> swing returns immediately on bare-age row; test extreme pair both bounded
        await page.setViewportSize({ width: 360, height: 800 })
        await expect.poll(() => measureAskRow(askDelSel, 'site', false).then(m => m?.swingVisHidden), { timeout: 5_000 }).toBe(true)
        await askDelRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await askDelRow.locator('mark.waits').click()
        await expect(askDelRow.locator('mark.waits'), 'bell cleared on 360 px delegated ask row').toHaveCount(0, { timeout: 10_000 })
        const del360Cleared = await measureAskRow(askDelSel, 'site', false)
        expect(del360Cleared, `360px ask del age-only: ${JSON.stringify(del360Cleared)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: false, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name (ask:900719925474.09,swing:900719925474.09)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(askDelRow.locator('mark.score.ask')).toHaveAccessibleName('Question, value of knowing 900719925474.09 points', { timeout: 10_000 })
        const del360BothMax = await measureAskRow(askDelSel, 'site', false)
        expect(del360BothMax, `360px ask del age-only max: ${JSON.stringify(del360BothMax)}`).toMatchObject({
          swingShown: true, askClipped: true, swingClipped: true, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 2) Long prefix row at 360 px (left ellipsis clipping edge + hit-test tag & adjacent word `winter?`)
        const pref360 = await measureAskRow(askPrefSel, 'winter?', true)
        expect(pref360, `360px ask pref: ${JSON.stringify(pref360)}`).toMatchObject({
          rtl: true, txtOverflow: true, swingShown: true, askClipped: false, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_pref_long_project_alpha_beta_gamma Will the permit arrive before winter? #todo (ask:900719925474.09,swing:900719925474.09)', '')
        }, askPref.lid)
        await expect(askPrefRow.locator('mark.score.ask')).toHaveAccessibleName('Question, value of knowing 900719925474.09 points', { timeout: 10_000 })
        const pref360Max = await measureAskRow(askPrefSel, 'winter?', true)
        expect(pref360Max, `360px ask pref max: ${JSON.stringify(pref360Max)}`).toMatchObject({
          rtl: true, txtOverflow: true, swingShown: true, askClipped: true, swingClipped: true, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 3) Long suffix row at 360 px (inline right ellipsis clipping edge + hit-test tag & adjacent word `permit`)
        const suf360 = await measureAskRow(askSufSel, 'permit', false)
        expect(suf360, `360px ask suf: ${JSON.stringify(suf360)}`).toMatchObject({
          rtl: false, txtOverflow: true, swingShown: true, askClipped: false, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#todo permit approval deadline across every county office bl_ask_suf_sentinel (ask:900719925474.09,swing:900719925474.09)', '')
        }, askSuf.lid)
        await expect(askSufRow.locator('mark.score.ask')).toHaveAccessibleName('Question, value of knowing 900719925474.09 points', { timeout: 10_000 })
        const suf360Max = await measureAskRow(askSufSel, 'permit', false)
        expect(suf360Max, `360px ask suf max: ${JSON.stringify(suf360Max)}`).toMatchObject({
          rtl: false, txtOverflow: true, swingShown: true, askClipped: true, swingClipped: true, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 4) Both Someday forms (`∞` and `∞ ×2`, without bell) at 360 px: assert glyph visible and measure widths
        const sdAgeMark = askSdRow.locator('mark.age')
        await expect(sdAgeMark, '∞ mark visible at 360 px').toBeVisible()
        await expect(sdAgeMark.locator('.someday-glyph'), '∞ glyph span visible at 360 px').toBeVisible()
        await expect(sdAgeMark, '∞ mark text at 360 px').toHaveText('∞')
        await expect(sdAgeMark, '∞ mark title at 360 px').toHaveAttribute('title', 'someday')
        await expect(sdAgeMark, '∞ mark role at 360 px').toHaveAttribute('role', 'img')
        await expect(sdAgeMark, '∞ mark accessible name at 360 px').toHaveAccessibleName('someday')
        const sd360 = await measureAskRow(askSdSel, 'permit', false)
        expect(sd360, `360px ask someday: ${JSON.stringify(sd360)}`).toMatchObject({
          swingShown: true, ageClipped: false, askClipped: false, swingClipped: false, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        expect(sd360!.ageW, '∞ mark has positive visible width at 360 px').toBeGreaterThan(0)
        expect(sd360!.rowH, 'someday row keeps same height as non-someday row at 360 px').toBeCloseTo(suf360!.rowH, 1)
        await writeStore(
          'e2e-ask-sd-store',
          `global_store_${askSd.sid}`,
          { _todoer: { snoozed: Number.MAX_SAFE_INTEGER, snooze_count: 2 } },
          BIN_USER,
          BIN_SECRET,
        )
        await expect(sdAgeMark, '∞ ×2 rendered').toHaveText('∞ ×2', { timeout: 15_000 })
        await expect(sdAgeMark, '∞ ×2 mark visible at 360 px').toBeVisible()
        await expect(sdAgeMark, '∞ ×2 mark title at 360 px').toHaveAttribute('title', 'someday\nsnoozed 2 times')
        await expect(sdAgeMark, '∞ ×2 mark role at 360 px').toHaveAttribute('role', 'img')
        await expect(sdAgeMark, '∞ ×2 mark accessible name at 360 px').toHaveAccessibleName('someday, snoozed 2 times')
        const sd2360 = await measureAskRow(askSdSel, 'permit', false)
        expect(sd2360, `360px ask someday x2: ${JSON.stringify(sd2360)}`).toMatchObject({
          swingShown: true, ageClipped: false, askClipped: false, swingClipped: false, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        expect(sd2360!.ageW, '∞ ×2 mark wider than bare ∞ at 360 px').toBeGreaterThan(sd360!.ageW)
        expect(sd2360!.rowH, 'someday ×2 row keeps same height as non-someday row at 360 px').toBeCloseTo(suf360!.rowH, 1)
        console.log('ASK_SOMEDAY_360_METRICS', JSON.stringify({ sd360, sd2360 }))

        // 5) Reuse the same ask fixtures for narrow pull checks: rearm bell on askDel, test 320/360 px
        // age+bell (paired points visually hidden with computed name preserved; extreme pair bounded),
        // 361/420 px (both marks visible), 360 px age-alone after bell clear, prefix & suffix at 360 px,
        // and long `∞ ×2` Someday prefix with large feasible pair at 360 px and 361 px
        await writeStore(
          'e2e-ask-del-store',
          `global_store_${askDel.sid}`,
          { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 3, surfaced: 1, updated: Date.now() - 3_600_000 } } },
          BIN_USER,
          BIN_SECRET,
        )
        const longPullAlias = 'north-industrial-waterfront-campus-lease'
        const longPullSpoken = 'north industrial waterfront campus lease'
        expect(longPullAlias.length, '40-character pull alias fixture').toBe(40)
        await page.evaluate(
          ([delId, prefId, sufId, sdId, longAlias]) => {
            ;(window._item('id:' + delId, true) as any).write('#bl_ask_del_proj_long_name 3p (pull:0.63,for:yes)\n#todo site permit review across multiple agencies and sites', '')
            ;(window._item('id:' + prefId, true) as any).write('#bl_ask_pref_long_project_alpha_beta_gamma Open on time 3p #todo (pull:-0.63,for:lease)', '')
            ;(window._item('id:' + sufId, true) as any).write(`#todo Open on time 3p permit approval deadline across every county office bl_ask_suf_sentinel (pull:0.63,for:${longAlias})`, '')
            ;(window._item('id:' + sdId, true) as any).write('#bl_ask_sd_long_project_alpha_beta_gamma Open on time 900719925474.09p #todo (pull:+900719925474.09,for:lease)', '')
          },
          [askDel.lid, askPref.lid, askSuf.lid, askSd.lid, longPullAlias] as const,
        )
        await expect(askDelRow.locator('mark.age'), 'reused delegated pull age rendered').toHaveText('1h', { timeout: 15_000 })
        await expect(askDelRow.locator('mark.waits'), 'rearmed bell rendered on delegated pull row').toHaveText('checkin', { timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull'), 'delegated pull mark visible').toBeVisible({ timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull'), 'delegated pull mark rendered').toHaveText('0.63 yes', { timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull')).toHaveAttribute('title', 'Pull 0.63 points toward yes')
        await expect(askDelRow.locator('mark.score.pull')).toHaveAccessibleName('Pull 0.63 points toward yes')
        await expect(askDelRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 3 points')
        await expect(askPrefRow.locator('mark.score.pull'), 'prefix pull mark visible').toBeVisible({ timeout: 15_000 })
        await expect(askPrefRow.locator('mark.score.pull'), 'prefix pull mark rendered').toHaveText('Δ -0.63', { timeout: 15_000 })
        await expect(askPrefRow.locator('mark.score.pull')).toHaveAccessibleName('Pull minus 0.63 points away from lease')
        await expect(askPrefRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 3 points')
        await expect(askSufRow.locator('mark.score.pull'), 'suffix 40-char pull mark visible').toBeVisible({ timeout: 15_000 })
        await expect(askSufRow.locator('mark.score.pull'), 'suffix 40-char pull mark rendered').toHaveText(`0.63 ${longPullSpoken}`, { timeout: 15_000 })
        await expect(askSufRow.locator('mark.score.pull')).toHaveAttribute('title', `Pull 0.63 points toward ${longPullSpoken}`)
        await expect(askSufRow.locator('mark.score.pull')).toHaveAccessibleName(`Pull 0.63 points toward ${longPullSpoken}`)
        await expect(askSufRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 3 points')
        await expect(askSdRow.locator('mark.age'), 'someday ×2 age retained for pull boundary').toHaveText('∞ ×2', { timeout: 15_000 })
        await expect(askSdRow.locator('mark.score.pull'), 'extreme pull mark visible').toBeVisible({ timeout: 15_000 })
        await expect(askSdRow.locator('mark.score.pull')).toHaveAccessibleName('Pull 900719925474.09 points toward lease', { timeout: 15_000 })
        await expect(askSdRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 900719925474.09 points')

        // 320 px delegated pull with age+bell: short alias fits in full, paired points visually hidden, computed accessible name preserved
        await page.setViewportSize({ width: 320, height: 800 })
        await expect(askDelRow.locator('mark.score.pull'), '320 px short pull mark visible').toBeVisible()
        await expect(askDelRow.locator('mark.score.pull')).toHaveAccessibleName('Pull 0.63 points toward yes')
        await expect(askDelRow.locator('mark.score.pull + mark.score'), '320 px hidden paired points keep accessible name').toHaveAccessibleName('Score plus 3 points')
        const pullDel320 = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)
        expect(pullDel320, `320px pull del age+bell: ${JSON.stringify(pullDel320)}`).toMatchObject({
          swingShown: false, swingVisHidden: true, askClipped: false, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 320 px crowded delegated answered row (age + Ans 0.69 + bell + #todo + `site`), plus ceiling cap with ellipsis
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name (hinge:0.69)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        const hingeDelMark = askDelRow.locator('mark.score.hinge')
        await expect(hingeDelMark, '320 px delegated hinge mark visible').toBeVisible({ timeout: 10_000 })
        await expect(hingeDelMark).toHaveText('Ans 0.69', { timeout: 10_000 })
        await expect(hingeDelMark).toHaveAttribute('role', 'img')
        await expect(hingeDelMark).toHaveAttribute('title', 'Answered. Changing one answer moved the decision gap by up to 0.69 points in the scenarios tested, rounded.')
        await expect(hingeDelMark).toHaveAccessibleName('Answered. Changing one answer moved the decision gap by up to 0.69 points in the scenarios tested, rounded.')
        await expect(askDelRow.locator('mark.score'), '320 px answered row renders exactly one .score mark').toHaveCount(1)
        const hingeDel320 = await measureAskRow(askDelSel, 'site', false, HINGE_SINGLE)
        expect(hingeDel320, `320px hinge del age+bell: ${JSON.stringify(hingeDel320)}`).toMatchObject({
          swingShown: false, swingVisHidden: false, askInClip: true, askClipped: false, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name (hinge:900719925474.09)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(hingeDelMark, '320 px ceiling hinge mark visible').toBeVisible({ timeout: 10_000 })
        await expect(hingeDelMark).toHaveAccessibleName('Answered. Changing one answer moved the decision gap by up to 900719925474.09 points in the scenarios tested, rounded.', { timeout: 10_000 })
        const hingeDel320Max = await measureAskRow(askDelSel, 'site', false, HINGE_SINGLE)
        expect(hingeDel320Max, `320px hinge del max+bell: ${JSON.stringify(hingeDel320Max)}`).toMatchObject({
          swingShown: false, swingVisHidden: false, askInClip: true, askClipped: true, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        console.log('HINGE_320_METRICS', JSON.stringify({ hingeDel320, hingeDel320Max }))
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name 3p (pull:0.63,for:yes)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(askDelRow.locator('mark.score.pull'), 'restored 320 px pull mark before 360 px checks').toBeVisible({ timeout: 10_000 })
        await expect(askDelRow.locator('mark.score.pull')).toHaveText('0.63 yes', { timeout: 10_000 })

        // 360 px delegated pull with age+bell (short alias fits, and separate extreme feasible pair truncates)
        await page.setViewportSize({ width: 360, height: 800 })
        await expect(askDelRow.locator('mark.score.pull'), '360 px short pull mark visible').toBeVisible()
        await expect(askDelRow.locator('mark.score.pull + mark.score'), '360 px hidden paired points keep accessible name').toHaveAccessibleName('Score plus 3 points')
        const pullDel360 = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)
        expect(pullDel360, `360px pull del age+bell: ${JSON.stringify(pullDel360)}`).toMatchObject({
          swingShown: false, swingVisHidden: true, askClipped: false, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name 900719925474.09p (pull:+900719925474.09,for:lease)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(askDelRow.locator('mark.score.pull')).toBeVisible({ timeout: 10_000 })
        await expect(askDelRow.locator('mark.score.pull')).toHaveAccessibleName('Pull 900719925474.09 points toward lease', { timeout: 10_000 })
        await expect(askDelRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 900719925474.09 points')
        const pullDel360Max = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)
        expect(pullDel360Max, `360px pull del max+bell: ${JSON.stringify(pullDel360Max)}`).toMatchObject({
          swingShown: false, swingVisHidden: true, askClipped: true, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await page.evaluate(id => {
          ;(window._item('id:' + id, true) as any).write('#bl_ask_del_proj_long_name 3p (pull:0.63,for:yes)\n#todo site permit review across multiple agencies and sites', '')
        }, askDel.lid)
        await expect(askDelRow.locator('mark.score.pull')).toBeVisible({ timeout: 10_000 })
        await expect(askDelRow.locator('mark.score.pull')).toHaveText('0.63 yes', { timeout: 10_000 })

        // 360 px prefix (legacy negative), suffix (40-char alias overflows with ellipsis), and long `∞ ×2` Someday prefix with large feasible pair
        const pullPref360 = await measureAskRow(askPrefSel, 'time', true, PULL_PAIR)
        expect(pullPref360, `360px pull pref: ${JSON.stringify(pullPref360)}`).toMatchObject({
          rtl: true, txtOverflow: true, swingShown: true, swingVisHidden: false, askClipped: false, askEllipsis: true, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        await expect(askSufRow.locator('mark.score.pull'), '360 px 40-char suffix pull mark visible').toBeVisible()
        await expect(askSufRow.locator('mark.score.pull')).toHaveAccessibleName(`Pull 0.63 points toward ${longPullSpoken}`)
        const pullSuf360 = await measureAskRow(askSufSel, 'Open', false, PULL_PAIR)
        expect(pullSuf360, `360px pull suf 40-char: ${JSON.stringify(pullSuf360)}`).toMatchObject({
          rtl: false, txtOverflow: true, swingShown: true, swingVisHidden: false, askClipped: true, askEllipsis: true, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        const pullSd2360 = await measureAskRow(askSdSel, 'time', true, PULL_PAIR)
        expect(pullSd2360, `360px pull someday x2 max prefix: ${JSON.stringify(pullSd2360)}`).toMatchObject({
          rtl: true, txtOverflow: true, swingShown: true, swingVisHidden: false, ageClipped: false, askClipped: true, askEllipsis: true, swingClipped: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        expect(pullSd2360!.rowH, 'someday ×2 pull row keeps same height as suffix pull row at 360 px').toBeCloseTo(pullSuf360!.rowH, 1)

        // 361 px boundary: delegated age+bell restores paired points AND long `∞ ×2` Someday prefix stays bounded
        await page.setViewportSize({ width: 361, height: 800 })
        await expect(askDelRow.locator('mark.score.pull'), '361 px short pull mark visible').toBeVisible()
        const pullDel361 = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)
        expect(pullDel361, `361px pull del age+bell: ${JSON.stringify(pullDel361)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: false, askEllipsis: true, swingClipped: false, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        const pullSd2361 = await measureAskRow(askSdSel, 'time', true, PULL_PAIR)
        expect(pullSd2361, `361px pull someday x2 max prefix: ${JSON.stringify(pullSd2361)}`).toMatchObject({
          rtl: true, txtOverflow: true, swingShown: true, swingVisHidden: false, ageClipped: false, askClipped: true, askEllipsis: true, swingClipped: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 420 px: delegated age+bell keeps both marks visible
        await page.setViewportSize({ width: 420, height: 800 })
        const pullDel420 = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)
        expect(pullDel420, `420px pull del age+bell: ${JSON.stringify(pullDel420)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: false, askEllipsis: true, swingClipped: false, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 600 px (> 480 px): 40-char alias stays capped with ellipsis at the 10.1ch bound while keeping accessible name and row usable
        await page.setViewportSize({ width: 600, height: 800 })
        await expect(askSufRow.locator('mark.score.pull'), '600 px 40-char suffix pull mark visible').toBeVisible()
        await expect(askSufRow.locator('mark.score.pull')).toHaveAccessibleName(`Pull 0.63 points toward ${longPullSpoken}`)
        const pullSuf600 = await measureAskRow(askSufSel, 'Open', false, PULL_PAIR)
        expect(pullSuf600, `600px pull suf 40-char: ${JSON.stringify(pullSuf600)}`).toMatchObject({
          rtl: false, swingShown: true, swingVisHidden: false, askClipped: true, askEllipsis: true, swingClipped: false, oneLine: true, ordered: true,
          hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // Back to 360 px: paired points hide again; click bell to clear -> age alone shows both marks immediately
        await page.setViewportSize({ width: 360, height: 800 })
        await expect.poll(() => measureAskRow(askDelSel, 'site', false, PULL_PAIR).then(m => m?.swingVisHidden), { timeout: 5_000 }).toBe(true)
        await askDelRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await askDelRow.locator('mark.waits').click()
        await expect(askDelRow.locator('mark.waits'), 'bell cleared on 360 px delegated pull row').toHaveCount(0, { timeout: 10_000 })
        const pullDel360Cleared = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)
        expect(pullDel360Cleared, `360px pull del age-only: ${JSON.stringify(pullDel360Cleared)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: false, askEllipsis: true, swingClipped: false, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })

        // 480 px and 481 px boundary comparison on the named delegated row with idle wake (`15m 12h`
        // + clock), uncleared `checkin` bell, large points (`900719925474.09p`), and small pull
        // with the 40-char alias (`pull:0.63`)
        await saved()
        await writeStore(
          (await storeDocId(`global_store_${askDel.sid}`, BIN_USER, BIN_SECRET)) ?? 'e2e-ask-del-store',
          `global_store_${askDel.sid}`,
          {
            _agent: {
              state: {
                held: 'agent',
                reason: 'delegated',
                project: true,
                epoch: 2,
                rev: 10,
                surfaced: 2,
                surfaced_at: Date.now(),
                updated: Date.now() - (15 * 60 + 5) * 1000,
                wake: Date.now() + 11.5 * 3_600_000,
              },
            },
          },
          BIN_USER,
          BIN_SECRET,
        )
        await page.evaluate(
          ([delId, longAlias]) => {
            ;(window._item('id:' + delId, true) as any).write(
              `#bl_ask_del_proj_long_name 900719925474.09p (pull:0.63,for:${longAlias})\n#todo site permit review across multiple agencies and sites`,
              '',
            )
          },
          [askDel.lid, longPullAlias] as const,
        )
        await page.setViewportSize({ width: 480, height: 800 })
        await expect(askDelRow.locator('mark.age.wake:not(.busy)'), '480 px delegated pull row shows 15m 12h idle wake').toHaveText('15m 12h', { timeout: 15_000 })
        await expect(askDelRow.locator('mark.waits'), '480 px delegated pull row shows uncleared checkin bell').toBeVisible({ timeout: 15_000 })
        await expect(askDelRow.locator('mark.waits')).toHaveText('checkin', { timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull'), '480 px delegated pull mark visible').toBeVisible({ timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull')).toHaveAccessibleName(`Pull 0.63 points toward ${longPullSpoken}`, { timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull + mark.score'), '480 px delegated paired points visible').toBeVisible({ timeout: 15_000 })
        await expect(askDelRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 900719925474.09 points', { timeout: 15_000 })
        const pullDel480 = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)

        await page.setViewportSize({ width: 481, height: 800 })
        await expect(askDelRow.locator('mark.waits'), '481 px delegated pull row shows uncleared checkin bell').toBeVisible()
        await expect(askDelRow.locator('mark.score.pull'), '481 px delegated pull mark visible').toBeVisible()
        await expect(askDelRow.locator('mark.score.pull')).toHaveAccessibleName(`Pull 0.63 points toward ${longPullSpoken}`)
        await expect(askDelRow.locator('mark.score.pull + mark.score'), '481 px delegated paired points visible').toBeVisible()
        await expect(askDelRow.locator('mark.score.pull + mark.score')).toHaveAccessibleName('Score plus 900719925474.09 points')
        const pullDel481 = await measureAskRow(askDelSel, 'site', false, PULL_PAIR)

        console.log('PULL_480_481_METRICS', JSON.stringify({ pullDel480, pullDel481 }))
        expect(pullDel480, `480px pull del wake+bell+40char+maxpts: ${JSON.stringify(pullDel480)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: true, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        expect(pullDel481, `481px pull del wake+bell+40char+maxpts: ${JSON.stringify(pullDel481)}`).toMatchObject({
          swingShown: true, swingVisHidden: false, askClipped: true, askEllipsis: true, oneLine: true, ordered: true,
          hitAge: true, hitAsk: true, hitSwing: true, hitBell: true, hitTag: true, hitTagRight: true, hitWord: true, tagInClip: true, wordInClip: true, omitsPair: true,
        })
        console.log(
          'PULL_NARROW_METRICS',
          JSON.stringify({
            pullDel320,
            pullDel360,
            pullDel360Max,
            pullDel361,
            pullDel420,
            pullDel360Cleared,
            pullDel480,
            pullDel481,
            pullPref360,
            pullSuf360,
            pullSuf600,
            pullSd2360,
            pullSd2361,
          }),
        )
      } finally {
        askRefusedDeletes = await cleanupFixtures(page, askLocalIds, askCreatedSids, '360 px ask/pull fixtures and stores')
      }
      expect(askRefusedDeletes, 'no server-side cleanup delete refused for 360 px ask/pull fixtures').toBe(0)
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 })
      await userSet(page, '')
      await saved()
      await page.evaluate(id => window._item('id:' + id, true)?.delete(false), ltrNamedItemId)
      await expect.poll(() => page.evaluate(id => window._item('id:' + id, true) ?? null, ltrNamedItemId), { timeout: 15_000 }).toBeNull()
      await expect(ltrNamedRow, 'temporary LTR named project row removed').toHaveCount(0, { timeout: 15_000 })
    }

    // Restore original pinned widget order (main above delegated) for the returning phone row
    await page.evaluate(raw => {
      const pinned = (window as any).__items.find((i: any) => i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? ''))
      if (pinned) (window._item('id:' + pinned.id, true) as any).write(raw, '', { skip_save: false })
    }, origPinnedText!)
    await expect.poll(widgetKinds, { message: 'pinned widgets restored to main above delegated', timeout: 15_000 }).toEqual(['main', 'delegated'])
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')

    // Walk across main list ABOVE delegated list (including an unbelled delegated row), wrapping at both ends
    const mainRows11b = (await mainRowNames()).filter((n): n is string => !!n)
    const delRows11b = (await delegatedRowNames()).filter((n): n is string => !!n)
    expect(mainRows11b.length, 'main list holds rows above delegated list').toBeGreaterThanOrEqual(2)
    expect(delRows11b.length, 'delegated list holds rows below main list').toBeGreaterThanOrEqual(3)
    const unbelledDel11b = await page.evaluate(() => {
      const del = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !!w._delegated)
      const row = [...(del?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].find(r => !r.querySelector('mark.waits'))
      return row ? (window._item(row.getAttribute('data-id')!, true)?.name ?? null) : null
    })
    expect(unbelledDel11b, 'delegated list has at least one row without a bell').toBeTruthy()
    await unfocus()
    const mainFirstSeq = [...mainRows11b, ...delRows11b]
    const mainFirstWalk: string[] = []
    for (const [i, target] of [...mainFirstSeq, mainRows11b[0]!].entries()) {
      mainFirstWalk.push(await pressAndRead('j', target, `main-above-delegated j step ${i + 1} lands on ${target}`))
    }
    expect(mainFirstWalk, 'main-above-delegated j walks main list first, then every delegated row (unbelled included), and wraps to main[0]').toEqual([
      ...mainFirstSeq,
      mainRows11b[0]!,
    ])
    expect(mainFirstWalk, 'main-above-delegated j walk visits unbelled delegated row').toContain(unbelledDel11b)
    await pressAndRead('k', delRows11b[delRows11b.length - 1]!, 'k at main[0] wraps to last delegated row')
    await userSet(page, '')

    // Narrow 430 px linked list window with installed #key_buttons second-floor strip:
    // stepping down a long list with j keeps the selected row clear of the 88 px second floor (not under it at 64 px)
    await page.evaluate(() => {
      for (let i = 1; i <= 20; i++) window._create(`#bl_long_${i}\n#todo long list row ${i}`)
    })
    await expect.poll(() => savedId(page, '#bl_long_20'), { timeout: 60_000 }).toBeTruthy()
    await saved()
    await expect.poll(() => mainRowNames().then(r => r.length), { timeout: 15_000 }).toBeGreaterThanOrEqual(21)
    const peer = await context.newPage()
    try {
      expect(await interceptMindItems(peer), 'mind.items local checkout on narrow-strip peer').toBe(true)
      await peer.goto(page.url().replace(/[?#].*$/, ''))
      await loaded(peer)
      await expect.poll(() => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? 0), { timeout: 15_000 }).toBe(1)
      await page.bringToFront()
      await page.setViewportSize({ width: 430, height: 420 })
      const longRows = await mainRowNames()
      expect(longRows.length, 'at least 21 rows in main list for 430 px strip clearance check').toBeGreaterThanOrEqual(21)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const items = document.querySelector('.items') as HTMLElement | null
              const pad = document.querySelector('.column-padding') as HTMLElement | null
              const vh = (window.visualViewport?.height ?? window.innerHeight) * (window.visualViewport?.scale ?? 1)
              const expected = 0.85 * vh
              return (
                !!items &&
                !!pad &&
                Math.abs(parseFloat(items.style.getPropertyValue('--view-height')) - vh) <= 1 &&
                Math.abs(parseFloat(items.style.paddingBottom) - expected) <= 1 &&
                Math.abs(pad.offsetHeight - expected) <= 1
              )
            }),
          { message: 'vertical padding updated after 430x420 viewport resize', timeout: 5_000 },
        )
        .toBe(true)
      await page.keyboard.press('w')
      await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('mindpage_todoer_send')), { timeout: 5_000 }).toBe(true)
      const selectedName = () =>
        page.evaluate(() => {
          const r = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget .list-item-container.selected')
          return r ? window._item(r.getAttribute('data-id')!, true)?.name ?? null : null
        })
      await page.keyboard.press('j')
      await expect.poll(selectedName, { timeout: 5_000 }).toBe(longRows[0])
      await expect.poll(() => peer.evaluate(() => (window as any).MindBox.get()), { timeout: 5_000 }).toBe(longRows[0])
      expect(await page.evaluate(() => (window as any).MindBox.get()), '430 px linked list keeps empty box on j').toBe('')
      await expect
        .poll(() => guestState().then(s => [s.cls, s.bgCls, s.floorShown, s.names.length > 1]), {
          message: '430 px linked list shows second-floor bin buttons',
          timeout: 5_000,
        })
        .toEqual(['key-buttons-guests floor', 'key-buttons-bg desktop floor', true, true])
      const startTop = await page.evaluate(() => {
        ;(window as any)._todoer_windows?.hold?.()
        const y = Math.round((document.querySelector('.header') as HTMLElement).offsetTop)
        document.body.scrollTop = y
        return Math.round(document.body.scrollTop)
      })
      for (let i = 0; i < 20; i++) await page.keyboard.press('j')
      await expect.poll(selectedName, { timeout: 5_000 }).toBe(longRows[20])
      await expect.poll(() => peer.evaluate(() => (window as any).MindBox.get()), { timeout: 5_000 }).toBe(longRows[20])
      await expect
        .poll(
          () =>
            page.evaluate(baseTop => {
              const row = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget .list-item-container.selected') as HTMLElement | null
              const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement | null
              if (!row || !floor) return null
              const rb = row.getBoundingClientRect()
              const fb = floor.getBoundingClientRect()
              return {
                overlaps: fb.width > 0 && fb.height > 0 && fb.right > rb.left && fb.left < rb.right,
                clearsFloor: Math.round(rb.bottom) <= Math.round(fb.top) - 8 + 3 && Math.round(rb.bottom) >= Math.round(fb.top) - 8 - 4,
                scrolled: Math.round(document.body.scrollTop) > baseTop + 40,
                noTarget: !document.querySelector('.column:not(.hidden) .super-container.target') && (window as any).MindBox.get() == '',
              }
            }, startTop),
          { message: 'selected row of long list at 430 px clears the installed second-floor button strip', timeout: 8_000 },
        )
        .toEqual({ overlaps: true, clearsFloor: true, scrolled: true, noTarget: true })
      await page.keyboard.press('w')
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('mindpage_todoer_send')), { timeout: 5_000 }).toBeNull()
    } finally {
      await peer.close()
      await page.setViewportSize({ width: 1280, height: 800 })
      await userSet(page, '')
    }

    await saved()
    expect(errors, 'no console errors or pageerrors on desktop bin-buttons row').toEqual([])
  } finally {
    await context.close()
  }
})

// PHONE TOUCH PAGE (Points 1, 2, 4): reuses BIN_USER as a returning device on a coarse-pointer
// 390x844 phone viewport. Verifies both corner buttons (reload and #vault sparkle) are 32 px
// centred on desktop's 24 px points, bin buttons sit on a second row lined up with reload,
// hide while a keyboard is up, and a tap on done completes the todo and selects the next row.
test('bin buttons on a phone touch page: 32 px corner buttons, second row lined up with reload, keyboard hide, and tap on done selects next', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(secret => {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
    }, BIN_SECRET)
    await signIn(page, BIN_USER)
    await loaded(page)
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThan(0)
    await page.evaluate(() => {
      const s = window._item('#status', true) as any
      const v = window._item('#vault', true) as any
      s._global_store._status = { hosts: { e2e: { publisher: 'bridge', updated: Date.now() } } }
      v._global_store._bridge = { host: 'e2e' }
      ;(window as any)._vault_sparkle?.show?.()
    })
    await expect(page.locator('[data-vault-sparkle="node"]'), 'phone sparkle visible').toBeVisible()
    await expect(page.locator('[data-key-buttons="reload"]'), 'phone reload visible').toBeVisible()
    const corners = await page.evaluate(() => {
      const r = document.querySelector('[data-key-buttons="reload"]')!.getBoundingClientRect()
      const s = document.querySelector('[data-vault-sparkle="node"]')!.getBoundingClientRect()
      return {
        coarse: matchMedia('(pointer: coarse)').matches,
        reload: [Math.round(r.left), Math.round(window.innerHeight - r.bottom), Math.round(r.width), Math.round(r.height)],
        sparkle: [Math.round(window.innerWidth - s.right), Math.round(window.innerHeight - s.bottom), Math.round(s.width), Math.round(s.height)],
      }
    })
    expect(corners, 'coarse-pointer phone shows both corner buttons at 32 px centred on desktop (26, 22)').toEqual({
      coarse: true,
      reload: [10, 6, 32, 32],
      sparkle: [10, 6, 32, 32],
    })

    for (const text of ['#bl_phone_1\n#todo first phone todo', '#bl_phone_2\n#todo second phone todo']) {
      await page.evaluate(text => void window._create(text), text)
    }
    for (const name of ['#bl_phone_1', '#bl_phone_2']) {
      await expect.poll(() => savedId(page, name), { timeout: 30_000 }).toBeTruthy()
    }
    const rowsNow = () =>
      page.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w._snoozed && !w._delegated)
        return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      })
    await expect.poll(() => rowsNow().then(r => r.includes('#bl_phone_1') && r.includes('#bl_phone_2')), { timeout: 15_000 }).toBe(true)
    await userSet(page, '#bl_phone_1')
    const guests = page.locator('.key-buttons-guests')
    await expect(guests, 'second-row bin buttons visible on phone').toBeVisible({ timeout: 5_000 })
    await expect.poll(() => page.locator('.todoer-widget .list-item-container.selected').count(), { timeout: 5_000 }).toBe(1)
    const phoneLayout = await page.evaluate(() => {
      const g = document.querySelector('.key-buttons-guests') as HTMLElement
      const r = document.querySelector('[data-key-buttons="reload"]')!.getBoundingClientRect()
      const reset = document.querySelector('[data-key-buttons="reset"]')!.getBoundingClientRect()
      const gr = g.getBoundingClientRect()
      const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement
      const fr = floor.getBoundingClientRect()
      return {
        cls: g.className,
        linedUp: Math.round(reset.left) === Math.round(r.left) && Math.round(reset.left) === 10 && Math.round(gr.left) === 60,
        bottom: Math.round(window.innerHeight - gr.bottom),
        btnSizes: [...g.children].map(b => [Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]),
        floorShown: getComputedStyle(floor).display != 'none',
        floorBottom: Math.round(window.innerHeight - fr.bottom),
        floorHeight: Math.round(fr.height),
      }
    })
    expect(phoneLayout, 'phone second row lines reset up with 32 px reload at left 10 and places guests at left 60 (past 18 px spacer), bottom 50, with 32 px buttons and glass floor').toEqual({
      cls: 'key-buttons-guests floor touch spaced',
      linedUp: true,
      bottom: 50,
      btnSizes: Array(8).fill([32, 32]),
      floorShown: true,
      floorBottom: 44,
      floorHeight: 44,
    })

    // Phone second-row fixed-end stability: up/down stand FIRST at left 10 with an 18 px group gap before
    // the other buttons, and do not move by a pixel when stepping Down from main (6 buttons) to delegated (fewer) and back
    const phoneBoxes = () =>
      page.evaluate(() => {
        const g = document.querySelector('.key-buttons-guests') as HTMLElement
        const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement
        const rect = (r: DOMRect) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height })
        const items = [...g.children]
          .map(el => ({ name: (el as HTMLElement).dataset.guest ?? '', box: rect(el.getBoundingClientRect()) }))
          .sort((a, b) => a.box.left - b.box.left)
        const byName = Object.fromEntries(items.map(i => [i.name, i.box]))
        return {
          visual: items.map(i => i.name),
          gaps: items.slice(1).map((item, i) => Math.round(item.box.left - items[i]!.box.right)),
          up: byName.up,
          down: byName.down,
          floorWidth: Math.round(floor.getBoundingClientRect().width),
        }
      })
    const phoneP1 = await phoneBoxes()
    expect(
      [phoneP1.visual, phoneP1.gaps, phoneP1.up.left, phoneP1.floorWidth],
      'phone second row places up/down at left 60 (after reset + 18 px spacer) with 18 px group gap and 380 px floor',
    ).toEqual([['up', 'down', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd'], [6, 18, 6, 6, 6, 6, 6], 60, 380])
    const lastMain = (await rowsNow()).filter((n): n is string => !!n).slice(-1)[0]!
    await userSet(page, lastMain)
    await expect.poll(() => phoneBoxes().then(b => b.visual.length), { timeout: 5_000 }).toBeGreaterThanOrEqual(6)
    const phoneMain = await phoneBoxes()
    expect([phoneMain.up, phoneMain.down], 'main row keeps up/down at the same phone boxes').toEqual([phoneP1.up, phoneP1.down])
    await page.locator('.key-buttons-guests > button[data-guest="down"]').tap({ timeout: 5_000 })
    await expect.poll(() => phoneBoxes().then(b => b.visual.includes('owner')), { message: 'tap on down steps from last main row to first delegated row', timeout: 5_000 }).toBe(true)
    const phoneDel = await phoneBoxes()
    const expectedDelFloor = 20 + (phoneDel.visual.length + 1) * 32 + phoneDel.visual.length * 6 + 12 + 12
    expect(phoneDel.visual.length, 'delegated row has fewer buttons than main row').toBeLessThan(phoneMain.visual.length)
    expect(
      [phoneDel.visual.slice(0, 2), phoneDel.gaps.slice(0, 2), phoneDel.up, phoneDel.down, phoneDel.floorWidth],
      'phone second row keeps up/down fixed at left across button-count shrink while floor narrows',
    ).toEqual([['up', 'down'], [6, 18], phoneMain.up, phoneMain.down, expectedDelFloor])
    await page.locator('.key-buttons-guests > button[data-guest="up"]').tap({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => (window as any).MindBox.get().trim()), { message: 'tap on up steps back to last main row', timeout: 5_000 }).toBe(lastMain)
    await expect.poll(() => phoneBoxes().then(b => b.visual.length), { timeout: 5_000 }).toBe(phoneMain.visual.length)
    const phoneBack = await phoneBoxes()
    expect([phoneBack.up, phoneBack.down, phoneBack.floorWidth], 'phone tap back keeps up/down fixed and restores floor width').toEqual([
      phoneMain.up,
      phoneMain.down,
      phoneMain.floorWidth,
    ])
    await userSet(page, '#bl_phone_1')
    await expect.poll(() => page.locator('.todoer-widget .list-item-container.selected').count(), { timeout: 5_000 }).toBe(1)

    // simulated on-screen keyboard hides the bin buttons along with the main bar; closing brings them back
    await page.locator('.header .backdrop').first().click()
    await expect(page.locator('#textarea-mindbox')).toBeFocused()
    await page.evaluate(() => {
      const view = window.visualViewport!
      Object.defineProperty(view, 'height', { configurable: true, get: () => window.innerHeight - 336 })
      view.dispatchEvent(new Event('resize'))
    })
    await expect(guests, 'bin buttons hide while on-screen keyboard is up').toBeHidden({ timeout: 5_000 })
    await page.evaluate(() => {
      const view = window.visualViewport!
      delete (view as any).height
      view.dispatchEvent(new Event('resize'))
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    })
    await expect(guests, 'bin buttons return when keyboard closes').toBeVisible({ timeout: 5_000 })

    // real tap on done button completes #bl_phone_1 and selects the next row
    const phoneRows = await rowsNow()
    const p1Idx = phoneRows.indexOf('#bl_phone_1')
    const expectedNext = phoneRows[p1Idx + 1] ?? phoneRows[p1Idx - 1]
    await page.locator('.key-buttons-guests > button[data-guest="done"]').tap({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => window._item('#bl_phone_1', true)?.text ?? ''), { message: 'tap on done completed #bl_phone_1', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => page.evaluate(() => (window as any).MindBox.get().trim()), { message: 'tap on done selected next row on phone', timeout: 10_000 }).toBe(expectedNext)

    // Mobile touch (hover: none), while sole primary tab at 390x844: real .tap() on EACH of the
    // two marks (stake and odds) selects the row and brings the full line into view, while #todo
    // tag and bell keep their actions; await saves and verify server-side cleanup
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches), 'phone touch context matches (hover: none)').toBe(true)
    const phoneBoxNow = () => page.evaluate(() => (window as any).MindBox.get().trim())
    const phoneWaitSelected = async (name: string, id: string, message: string) => {
      await expect.poll(phoneBoxNow, { message, timeout: 5_000 }).toBe(name)
      await expect.poll(
        () => page.evaluate(tid => {
          const t = document.querySelector('.container.target')
          return !!t && t.getAttribute('data-item-id') === tid && !!t.getAttribute('data-selection')
        }, id),
        { message: `${message} (target & selection)`, timeout: 5_000 },
      ).toBe(true)
    }
    const phoneResetTarget = async (name: string, id: string) => {
      await userSet(page, name)
      await expect.poll(phoneBoxNow, { timeout: 5_000 }).toBe(name)
      await expect.poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null), { timeout: 5_000 }).toBe(id)
    }
    let phoneRefusedDeletes = 0
    const phoneCreatedIds = new Set<string>()
    await page.evaluate(() => void window._create('#bl_phone_dec Choose a site #todo (stake:0.49,odds:14%) #decision'))
    await expect.poll(() => savedId(page, '#bl_phone_dec'), { timeout: 30_000 }).toBeTruthy()
    const phoneDecSid = (await savedId(page, '#bl_phone_dec'))!
    phoneCreatedIds.add(phoneDecSid)
    const phoneDecId = (await page.evaluate(() => window._item('#bl_phone_dec', true)?.id ?? null))!
    try {
      phoneCreatedIds.add('e2e-phone-dec-store')
      await writeStore(
        'e2e-phone-dec-store',
        `global_store_${phoneDecSid}`,
        { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } },
        BIN_USER,
        BIN_SECRET,
      )
      const phoneDecRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${phoneDecId}"]`)
      const phoneDecPill = phoneDecRow.locator('mark.score.decision')
      const phoneDecOdds = phoneDecRow.locator('mark.score:not(.decision)')
      const phoneDecBell = phoneDecRow.locator('mark.waits')
      await expect(phoneDecPill, 'phone decision stake pill shows 0.49').toHaveText('0.49', { timeout: 15_000 })
      await expect(phoneDecPill).toHaveAccessibleName('Decision stake 0.49 points')
      await expect(phoneDecOdds, 'phone decision odds pill shows 14%').toHaveText('14%', { timeout: 15_000 })
      await expect(phoneDecOdds).toHaveAttribute('title', '14 percent chance of coming up')
      await expect(phoneDecOdds).toHaveAccessibleName('14 percent chance of coming up')
      await expect(phoneDecBell, 'phone decision row shows question bell').toHaveText('question', { timeout: 15_000 })
      const phone2Id = (await page.evaluate(() => window._item('#bl_phone_2', true)?.id ?? null))!
      const phoneLineInView = () => page.evaluate(id => {
        const p = document.querySelector(`#super-container-${id} .item > .content > p`) as HTMLElement | null
        if (!p) return null
        const r = p.getBoundingClientRect()
        const text = (p.textContent ?? '').replace(/\s+/g, ' ').trim()
        const titles = [...p.querySelectorAll('mark')].map(m => m.getAttribute('title'))
        return {
          hasFullLine:
            text === 'bl_phone_dec Choose a site todo (stake:0.49,odds:14%) decision' &&
            titles.includes('#bl_phone_dec') &&
            titles.includes('#todo') &&
            titles.includes('#decision'),
          inView: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
        }
      }, phoneDecId)
      await phoneDecRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneDecPill.tap({ timeout: 5_000 })
      await phoneWaitSelected('#bl_phone_dec', phoneDecId, 'real .tap() on phone stake pill selects #bl_phone_dec')
      await expect.poll(phoneLineInView, { message: 'tapping phone stake pill brings full decision line into view', timeout: 5_000 }).toEqual({ hasFullLine: true, inView: true })
      await phoneResetTarget('#bl_phone_2', phone2Id)
      await phoneDecRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneDecOdds.tap({ timeout: 5_000 })
      await phoneWaitSelected('#bl_phone_dec', phoneDecId, 'real .tap() on phone odds pill selects #bl_phone_dec')
      await expect.poll(phoneLineInView, { message: 'tapping phone odds pill brings full decision line into view', timeout: 5_000 }).toEqual({ hasFullLine: true, inView: true })
      await phoneDecRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneDecRow.locator('mark', { hasText: /^#todo$/ }).tap({ timeout: 5_000 })
      await expect.poll(phoneBoxNow, { message: 'real .tap() on #todo tag keeps tag action on phone', timeout: 5_000 }).toBe('#todo')
      await phoneDecRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneDecBell.tap({ timeout: 5_000 })
      await expect(phoneDecBell, 'real .tap() on bell keeps bell clear action on phone').toHaveCount(0, { timeout: 10_000 })
    } finally {
      await userSet(page, '')
      await expect
        .poll(() => page.evaluate(() => window.__items.every((item: any) => item.savedId && !item.saving && !item.saveTask && !item.unackedWrites?.length)), { timeout: 30_000 })
        .toBe(true)
      await page.evaluate(id => window._item('id:' + id, true)?.delete(false), phoneDecId)
      for (const id of phoneCreatedIds) {
        try {
          await firestore().collection('items').doc(id).delete()
        } catch {
          phoneRefusedDeletes++
        }
      }
      await expect.poll(async () => {
        const localGone = await page.evaluate(id => window._item('id:' + id, true) == null, phoneDecId)
        if (!localGone) return false
        const snaps = await Promise.all([...phoneCreatedIds].map(id => firestore().collection('items').doc(id).get()))
        return snaps.every(s => !s.exists)
      }, { message: 'phone decision fixture and store removed locally and on server', timeout: 15_000 }).toBe(true)
    }
    expect(phoneRefusedDeletes, 'no server-side cleanup delete refused for phone decision fixture').toBe(0)

    // Mobile touch (hover: none) at 390x844 for ask row: real .tap() on EACH visible mark (`? 0.20` and `1.20`),
    // resetting target between taps, verifying selected source text in view, separate #todo and bell actions, and server cleanup
    let phoneAskRefusedDeletes = 0
    const phoneAskCreatedIds = new Set<string>()
    const phoneAskLine = '#bl_phone_ask Will the permit arrive? #todo (ask:0.20,swing:1.20)'
    const phoneAskPrefix = '#bl_phone_ask Will the permit arrive? #todo'
    await page.evaluate(line => void window._create(line), phoneAskLine)
    await expect.poll(() => savedId(page, '#bl_phone_ask'), { timeout: 30_000 }).toBeTruthy()
    const phoneAskSid = (await savedId(page, '#bl_phone_ask'))!
    phoneAskCreatedIds.add(phoneAskSid)
    const phoneAskId = (await page.evaluate(() => window._item('#bl_phone_ask', true)?.id ?? null))!
    try {
      phoneAskCreatedIds.add('e2e-phone-ask-store')
      await writeStore(
        'e2e-phone-ask-store',
        `global_store_${phoneAskSid}`,
        { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } },
        BIN_USER,
        BIN_SECRET,
      )
      const phoneAskRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${phoneAskId}"]`)
      const phoneAskPill = phoneAskRow.locator('mark.score.ask')
      const phoneAskSwing = phoneAskRow.locator('mark.score.swing')
      const phoneAskBell = phoneAskRow.locator('mark.waits')
      await expect(phoneAskPill, 'phone ask value pill shows ? 0.20').toHaveText('? 0.20', { timeout: 15_000 })
      await expect(phoneAskPill).toHaveAttribute('title', 'Question, value of knowing 0.20 points')
      await expect(phoneAskPill).toHaveAccessibleName('Question, value of knowing 0.20 points')
      await expect(phoneAskSwing, 'phone ask swing pill shows 1.20').toHaveText('1.20', { timeout: 15_000 })
      await expect(phoneAskSwing).toHaveAttribute('title', 'Swing 1.20 points')
      await expect(phoneAskSwing).toHaveAccessibleName('Swing 1.20 points')
      await expect(phoneAskBell, 'phone ask row shows question bell').toHaveText('question', { timeout: 15_000 })
      const phone2Id = (await page.evaluate(() => window._item('#bl_phone_2', true)?.id ?? null))!
      const verifyPhoneAskSelected = async (message: string) => {
        await phoneWaitSelected('#bl_phone_ask', phoneAskId, message)
        await expect.poll(
          () => page.evaluate(id => {
            const target = document.querySelector('.container.target') as HTMLElement | null
            if (!target || target.getAttribute('data-item-id') !== id) return null
            const sel = target.getAttribute('data-selection') ?? ''
            const [s, e] = sel.split(',').map(Number)
            const raw = (window._item('#bl_phone_ask', true) as any)?.text ?? ''
            const p = document.querySelector(`#super-container-${id} .item > .content > p`) as HTMLElement | null
            if (!p) return null
            const r = p.getBoundingClientRect()
            const text = (p.textContent ?? '').replace(/\s+/g, ' ').trim()
            return {
              slice: Number.isFinite(s) && Number.isFinite(e) ? raw.slice(s, e) : null,
              hasFullLine: text === 'bl_phone_ask Will the permit arrive? todo (ask:0.20,swing:1.20)',
              inView: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
            }
          }, phoneAskId),
          { message: `${message} (source slice & in view)`, timeout: 5_000 },
        ).toEqual({ slice: phoneAskPrefix, hasFullLine: true, inView: true })
      }
      await phoneAskRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneAskPill.tap({ timeout: 5_000 })
      await verifyPhoneAskSelected('real .tap() on phone ask pill selects #bl_phone_ask')
      await phoneResetTarget('#bl_phone_2', phone2Id)
      await phoneAskRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneAskSwing.tap({ timeout: 5_000 })
      await verifyPhoneAskSelected('real .tap() on phone swing pill selects #bl_phone_ask')
      await phoneAskRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneAskRow.locator('mark', { hasText: /^#todo$/ }).tap({ timeout: 5_000 })
      await expect.poll(phoneBoxNow, { message: 'real .tap() on #todo tag keeps tag action on phone ask row', timeout: 5_000 }).toBe('#todo')
      await phoneAskRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneAskBell.tap({ timeout: 5_000 })
      await expect(phoneAskBell, 'real .tap() on bell keeps bell clear action on phone ask row').toHaveCount(0, { timeout: 10_000 })
    } finally {
      phoneAskRefusedDeletes = await cleanupFixtures(page, [phoneAskId], phoneAskCreatedIds, 'phone ask fixture and store')
    }
    expect(phoneAskRefusedDeletes, 'no server-side cleanup delete refused for phone ask fixture').toBe(0)

    // Mobile touch (hover: none) at 390x844 for pull row: real .tap() on EACH visible mark (`0.63 lease` and `+3`),
    // resetting target between taps, verifying target ID, original selection slice, full comparison in view,
    // independent #todo and bell actions, and shared server cleanup
    let phonePullRefusedDeletes = 0
    const phonePullCreatedIds = new Set<string>()
    const phonePullLine = '#bl_phone_pull Open on time 3p #todo (pull:+0.63,for:lease)'
    const phonePullPrefix = '#bl_phone_pull Open on time 3p #todo'
    await page.evaluate(line => void window._create(line), phonePullLine)
    await expect.poll(() => savedId(page, '#bl_phone_pull'), { timeout: 30_000 }).toBeTruthy()
    const phonePullSid = (await savedId(page, '#bl_phone_pull'))!
    phonePullCreatedIds.add(phonePullSid)
    const phonePullId = (await page.evaluate(() => window._item('#bl_phone_pull', true)?.id ?? null))!
    try {
      phonePullCreatedIds.add('e2e-phone-pull-store')
      await writeStore(
        'e2e-phone-pull-store',
        `global_store_${phonePullSid}`,
        { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } },
        BIN_USER,
        BIN_SECRET,
      )
      const phonePullRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${phonePullId}"]`)
      const phonePullMark = phonePullRow.locator('mark.score.pull')
      const phonePullPts = phonePullRow.locator('mark.score.pull + mark.score')
      const phonePullBell = phonePullRow.locator('mark.waits')
      await expect(phonePullMark, 'phone pull mark visible').toBeVisible({ timeout: 15_000 })
      await expect(phonePullMark, 'phone pull mark shows 0.63 lease').toHaveText('0.63 lease', { timeout: 15_000 })
      await expect(phonePullMark).toHaveAttribute('title', 'Pull 0.63 points toward lease')
      await expect(phonePullMark).toHaveAccessibleName('Pull 0.63 points toward lease')
      await expect(phonePullPts, 'phone paired points mark shows +3').toHaveText('+3', { timeout: 15_000 })
      await expect(phonePullPts).toHaveAccessibleName('Score plus 3 points')
      await expect(phonePullBell, 'phone pull row shows question bell').toHaveText('question', { timeout: 15_000 })
      const phone2Id = (await page.evaluate(() => window._item('#bl_phone_2', true)?.id ?? null))!
      const verifyPhonePullSelected = async (message: string) => {
        await phoneWaitSelected('#bl_phone_pull', phonePullId, message)
        await expect.poll(
          () => page.evaluate(id => {
            const target = document.querySelector('.container.target') as HTMLElement | null
            if (!target || target.getAttribute('data-item-id') !== id) return null
            const sel = target.getAttribute('data-selection') ?? ''
            const [s, e] = sel.split(',').map(Number)
            const raw = (window._item('#bl_phone_pull', true) as any)?.text ?? ''
            const p = document.querySelector(`#super-container-${id} .item > .content > p`) as HTMLElement | null
            if (!p) return null
            const r = p.getBoundingClientRect()
            const text = (p.textContent ?? '').replace(/\s+/g, ' ').trim()
            return {
              slice: Number.isFinite(s) && Number.isFinite(e) ? raw.slice(s, e) : null,
              hasFullLine: text === 'bl_phone_pull Open on time 3p todo (pull:+0.63,for:lease)',
              inView: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
            }
          }, phonePullId),
          { message: `${message} (source slice & comparison in view)`, timeout: 5_000 },
        ).toEqual({ slice: phonePullPrefix, hasFullLine: true, inView: true })
      }
      await phonePullRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phonePullMark.tap({ timeout: 5_000 })
      await verifyPhonePullSelected('real .tap() on phone pull mark selects #bl_phone_pull')
      await phoneResetTarget('#bl_phone_2', phone2Id)
      await phonePullRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phonePullPts.tap({ timeout: 5_000 })
      await verifyPhonePullSelected('real .tap() on phone paired points mark selects #bl_phone_pull')
      await phonePullRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phonePullRow.locator('mark', { hasText: /^#todo$/ }).tap({ timeout: 5_000 })
      await expect.poll(phoneBoxNow, { message: 'real .tap() on #todo tag keeps tag action on phone pull row', timeout: 5_000 }).toBe('#todo')
      await phonePullRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phonePullBell.tap({ timeout: 5_000 })
      await expect(phonePullBell, 'real .tap() on bell keeps bell clear action on phone pull row').toHaveCount(0, { timeout: 10_000 })
    } finally {
      phonePullRefusedDeletes = await cleanupFixtures(page, [phonePullId], phonePullCreatedIds, 'phone pull fixture and store')
    }
    expect(phonePullRefusedDeletes, 'no server-side cleanup delete refused for phone pull fixture').toBe(0)

    // Phone touch tap on answered-question mark (`mark.score.hinge`) selects row with raw line
    const phoneHingeCreatedIds = new Set<string>()
    let phoneHingeRefusedDeletes = 0
    const phoneHingeLine = '#bl_phone_hinge #todo Permit approved (hinge:0.69)'
    const phoneHingeRawSlice = '#todo Permit approved (hinge:0.69)'
    await page.evaluate(line => void window._create(line), phoneHingeLine)
    await expect.poll(() => savedId(page, '#bl_phone_hinge'), { timeout: 30_000 }).toBeTruthy()
    const phoneHingeSid = (await savedId(page, '#bl_phone_hinge'))!
    phoneHingeCreatedIds.add(phoneHingeSid)
    const phoneHingeId = (await page.evaluate(() => window._item('#bl_phone_hinge', true)?.id ?? null))!
    try {
      const phoneHingeRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${phoneHingeId}"]`)
      const phoneHingeMark = phoneHingeRow.locator('mark.score.hinge')
      await expect(phoneHingeMark, 'phone hinge mark visible').toBeVisible({ timeout: 15_000 })
      await expect(phoneHingeMark, 'phone hinge mark shows Ans 0.69').toHaveText('Ans 0.69', { timeout: 15_000 })
      await expect(phoneHingeMark).toHaveAttribute('role', 'img')
      await expect(phoneHingeMark).toHaveAttribute('title', 'Answered. Changing one answer moved the decision gap by up to 0.69 points in the scenarios tested, rounded.')
      await expect(phoneHingeMark).toHaveAccessibleName('Answered. Changing one answer moved the decision gap by up to 0.69 points in the scenarios tested, rounded.')
      await expect(phoneHingeRow.locator('mark.score'), 'phone answered row has one .score mark').toHaveCount(1)
      await expect(phoneHingeRow, 'phone answered row omits (hinge: from row words').not.toContainText('(hinge:')
      const phoneHingeBox = await phoneHingeRow.locator('.list-item').evaluate(row => {
        const el = row.querySelector('mark.score.hinge') as HTMLElement
        const rr = row.getBoundingClientRect()
        const hr = el.getBoundingClientRect()
        return { fits: hr.width > 0 && hr.height > 0 && hr.left >= rr.left - 0.5 && hr.right <= rr.right + 0.5, clipped: el.scrollWidth > el.clientWidth + 1 }
      })
      expect(phoneHingeBox, 'phone hinge mark fits unclipped inside row').toEqual({ fits: true, clipped: false })
      const phone2IdHinge = (await page.evaluate(() => window._item('#bl_phone_2', true)?.id ?? null))!
      await phoneResetTarget('#bl_phone_2', phone2IdHinge)
      await phoneHingeRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneHingeMark.tap({ timeout: 5_000 })
      await phoneWaitSelected('#bl_phone_hinge', phoneHingeId, 'real .tap() on phone hinge mark selects #bl_phone_hinge')
      await expect.poll(
        () => page.evaluate(id => {
          const target = document.querySelector('.container.target') as HTMLElement | null
          if (!target || target.getAttribute('data-item-id') !== id) return null
          const sel = target.getAttribute('data-selection') ?? ''
          const [s, e] = sel.split(',').map(Number)
          const raw = (window._item('#bl_phone_hinge', true) as any)?.text ?? ''
          const p = document.querySelector(`#super-container-${id} .item > .content > p`) as HTMLElement | null
          if (!p) return null
          const r = p.getBoundingClientRect()
          const text = (p.textContent ?? '').replace(/\s+/g, ' ').trim()
          return {
            slice: Number.isFinite(s) && Number.isFinite(e) ? raw.slice(s, e) : null,
            hasFullLine: text === 'bl_phone_hinge todo Permit approved (hinge:0.69)',
            inView: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
          }
        }, phoneHingeId),
        { message: 'real .tap() on phone hinge mark selects raw suffix line in view', timeout: 5_000 },
      ).toEqual({ slice: phoneHingeRawSlice, hasFullLine: true, inView: true })
      await phoneHingeRow.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await phoneHingeRow.locator('mark', { hasText: /^#todo$/ }).tap({ timeout: 5_000 })
      await expect.poll(phoneBoxNow, { message: 'real .tap() on #todo tag keeps tag action on phone hinge row', timeout: 5_000 }).toBe('#todo')
    } finally {
      phoneHingeRefusedDeletes = await cleanupFixtures(page, [phoneHingeId], phoneHingeCreatedIds, 'phone hinge fixture and store')
    }
    expect(phoneHingeRefusedDeletes, 'no server-side cleanup delete refused for phone hinge fixture').toBe(0)

    // Maximum 10-button selection on phone (belled saved todo + history + second window peer):
    // 10 buttons (406 px) exceed 390 px and 375 px viewports, so `dnd` drops first while all 9
    // released controls stay whole inside the viewport (368 px); with no row selected, `dnd` returns
    await page.evaluate(t => void window._create(t), `#bl_phone_max\n#todo max selection phone check\n${encodeInert('Phone voice check.')}`)
    await expect.poll(() => savedId(page, '#bl_phone_max'), { timeout: 30_000 }).toBeTruthy()
    const maxId = (await savedId(page, '#bl_phone_max'))!
    await writeStore(
      'e2e-phone-max-store',
      `global_store_${maxId}`,
      { _agent: { state: { held: 'owner', reason: 'question', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } },
      BIN_USER,
      BIN_SECRET,
    )
    const peerPage = await context.newPage()
    try {
      expect(await interceptMindItems(peerPage), 'mind.items local checkout on phone peer').toBe(true)
      await peerPage.goto(page.url().replace(/[?#].*$/, ''))
      await loaded(peerPage)
      await page.bringToFront()
      await userSet(page, '#bl_phone_max')
      const phoneMaxState = () =>
        page.evaluate(() => {
          const g = document.querySelector('.key-buttons-guests') as HTMLElement | null
          const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement | null
          if (!g || !floor) return null
          const all = [...g.children].map(el => {
            const b = el as HTMLElement
            const r = b.getBoundingClientRect()
            return {
              name: b.dataset.guest ?? '',
              hidden: b.hidden || getComputedStyle(b).display == 'none',
              left: Math.round(r.left),
              right: Math.round(r.right),
              width: Math.round(r.width),
              height: Math.round(r.height),
            }
          })
          const vis = all.filter(b => !b.hidden).sort((a, b) => a.left - b.left)
          const hid = all.filter(b => b.hidden).map(b => b.name)
          return {
            total: all.length,
            visNames: vis.map(b => b.name),
            hidNames: hid,
            all32: vis.every(b => b.width === 32 && b.height === 32),
            inside: vis.every(b => b.left >= 0 && b.right <= window.innerWidth),
            nonOverlap: vis.slice(1).every((b, i) => b.left >= vis[i]!.right),
            floorWidth: Math.round(floor.getBoundingClientRect().width),
            innerWidth: window.innerWidth,
          }
        })
      await expect
        .poll(phoneMaxState, { message: 'at 390 px max 10-button selection drops dnd first and keeps all 9 released buttons whole inside viewport', timeout: 15_000 })
        .toEqual({
          total: 10,
          visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'window'],
          hidNames: ['dnd'],
          all32: true,
          inside: true,
          nonOverlap: true,
          floorWidth: 368,
          innerWidth: 390,
        })
      await page.setViewportSize({ width: 375, height: 812 })
      await expect
        .poll(phoneMaxState, { message: 'at 375 px max 10-button selection keeps all 9 released buttons inside 375 px viewport', timeout: 10_000 })
        .toEqual({
          total: 10,
          visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'window'],
          hidNames: ['dnd'],
          all32: true,
          inside: true,
          nonOverlap: true,
          floorWidth: 368,
          innerWidth: 375,
        })
      const shotsDir = process.env.DND_SHOTS_DIR
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true })
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        await page.screenshot({ path: resolve(shotsDir, 'dnd3_phone_max.png') })
      }
      // Half of the wide phone's upright width (334 x 951): all 9 required buttons stay inside
      // 334 px at full 32 px size (floorWidth 332, gap 3) and the window button is tappable at
      // its centre; full upright width (669 x 951) stays unchanged (reset + spacer + all 10 guests)
      await page.setViewportSize({ width: 334, height: 951 })
      await expect
        .poll(() => page.evaluate(() => [window.innerWidth, document.querySelectorAll('.key-buttons-guests > button:not([hidden])').length]), { timeout: 10_000 })
        .toEqual([334, 9])
      const linkFitShots = process.env.LINK_FIT_SHOTS_DIR
      if (linkFitShots) {
        mkdirSync(linkFitShots, { recursive: true })
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        await page.screenshot({ path: resolve(linkFitShots, '334.png') })
      }
      await expect
        .poll(phoneMaxState, { message: 'at 334x951 all 9 required buttons fit inside viewport at full 32 px size (floorWidth 332)', timeout: 10_000 })
        .toEqual({
          total: 10,
          visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'window'],
          hidNames: ['dnd'],
          all32: true,
          inside: true,
          nonOverlap: true,
          floorWidth: 332,
          innerWidth: 334,
        })
      const winHit334 = await page.evaluate(() => {
        const btn = document.querySelector('.key-buttons-guests > button[data-guest="window"]') as HTMLElement | null
        if (!btn) return null
        const r = btn.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const hit = document.elementFromPoint(cx, cy)
        return {
          inside: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
          hitSelf: hit === btn || btn.contains(hit),
        }
      })
      expect(winHit334, 'at 334x951 window link button sits inside the window and elementFromPoint at its centre is the button').toEqual({
        inside: true,
        hitSelf: true,
      })
      await page.setViewportSize({ width: 669, height: 951 })
      await expect
        .poll(phoneMaxState, { message: 'at 669x951 full upright width stays unchanged (all 10 buttons + reset + spacer, floorWidth 456)', timeout: 10_000 })
        .toEqual({
          total: 10,
          visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'window'],
          hidNames: [],
          all32: true,
          inside: true,
          nonOverlap: true,
          floorWidth: 456,
          innerWidth: 669,
        })
      if (linkFitShots) {
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        await page.screenshot({ path: resolve(linkFitShots, '669.png') })
      }
      await page.setViewportSize({ width: 375, height: 812 })
      // With voice enabled (11 buttons): optional voice and dnd drop before reset, so at 410 px both
      // drop leaving reset + the 9 required guests unspaced (406 px), and at 390 px / 375 px reset
      // also steps aside, keeping the exact 9 released buttons and 368 px width inside the viewport
      await page.evaluate(() => {
        ;(window as any)._voice = () => new Promise(() => {})
      })
      await userSet(page, '')
      await userSet(page, '#bl_phone_max')
      try {
        await expect
          .poll(phoneMaxState, { message: 'at 375 px with voice enabled, drops voice then dnd and keeps released 9 buttons (368 px)', timeout: 15_000 })
          .toEqual({
            total: 11,
            visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'window'],
            hidNames: ['voice', 'dnd'],
            all32: true,
            inside: true,
            nonOverlap: true,
            floorWidth: 368,
            innerWidth: 375,
          })
        await page.setViewportSize({ width: 390, height: 844 })
        await expect
          .poll(phoneMaxState, { message: 'at 390 px with voice enabled, drops voice then dnd and keeps released 9 buttons (368 px)', timeout: 10_000 })
          .toEqual({
            total: 11,
            visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'window'],
            hidNames: ['voice', 'dnd'],
            all32: true,
            inside: true,
            nonOverlap: true,
            floorWidth: 368,
            innerWidth: 390,
          })
        await page.setViewportSize({ width: 410, height: 844 })
        await expect
          .poll(phoneMaxState, { message: 'at 410 px with voice enabled, drops optional voice and dnd before reset (reset + 9 required guests unspaced, 406 px)', timeout: 10_000 })
          .toEqual({
            total: 11,
            visNames: ['up', 'down', 'bell', 'history', 'agent', 'done', 'snooze', 'cancel', 'window'],
            hidNames: ['voice', 'dnd'],
            all32: true,
            inside: true,
            nonOverlap: true,
            floorWidth: 406,
            innerWidth: 410,
          })
      } finally {
        await page.evaluate(() => void delete (window as any)._voice)
        await page.setViewportSize({ width: 375, height: 812 })
      }
      // With no row selected on 375 px phone, strip holds reset + spacer + up, down, dnd, window (228 px) and dnd is visible again
      await userSet(page, '')
      await expect
        .poll(() => phoneMaxState().then(s => (s ? [s.visNames, s.hidNames, s.inside, s.floorWidth] : null)), {
          message: 'with no row selected on 375 px phone, dnd button returns beside global up/down',
          timeout: 10_000,
        })
        .toEqual([['up', 'down', 'dnd', 'window'], [], true, 228])
    } finally {
      await peerPage.close()
    }
    expect(errors, 'no console errors or pageerrors on phone bin-buttons row').toEqual([])
  } finally {
    await context.close()
  }
})

// EMPTY LIST AUTO-ADVANCE: when `d` takes the sole row out of a list, MindBox clears and the page
// scrolls to the header top (pushing a finalized empty-query history entry so Back returns to the
// completed item and its scroll position); with two rows the first `d` advances and the second clears.
test('completing the last row by key clears MindBox and scrolls to the top; with two rows the first advances and the second clears', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', EMPTY_LIST_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(EMPTY_LIST_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  const errors: string[] = []
  const createdIds = new Set<string>()
  let undeleted = 0
  page.on('dialog', dialog => void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss()))
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

  const recordSavedIds = async () => {
    const ids = await page.evaluate(() =>
      ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[],
    )
    for (const id of ids) createdIds.add(id)
  }
  const saved = async () => {
    await expect
      .poll(
        () => page.evaluate(() => window.__items.every((item: any) => item.savedId && !item.saving && !item.saveTask && !item.unackedWrites?.length)),
        { message: 'all items saved and settled', timeout: 60_000 },
      )
      .toBe(true)
    await recordSavedIds()
  }
  const mainRowNames = () =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      )
    })
  const rowLocator = (label: string) =>
    page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: label }).locator('.list-item')
  const tallBody = (prefix: string) => Array.from({ length: 40 }, (_, i) => `${prefix} line ${i + 1}`).join('\n')
  const scrollDown = async (headerTop: number, label: string) => {
    const want = headerTop + 400
    await expect
      .poll(() => page.evaluate(() => document.body.scrollHeight - document.body.clientHeight), {
        message: `${label}: page tall enough to scroll past header`,
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(want)
    await page.evaluate(() => (window as any)._update_dom?.())
    await expect
      .poll(
        async () => {
          const now = await top(page)
          if (Math.abs(now - want) <= 2) return 'there'
          await page.evaluate(y => document.body.scrollTo(0, y), want)
          return `at ${now}, not ${want}`
        },
        { message: `${label}: scrolled below header`, timeout: 10_000 },
      )
      .toBe('there')
    await recorded(page)
    await at(page, async () => want, `${label}: stayed below header`)
  }
  const itemSavedText = (label: string) =>
    page.evaluate(name => ((window as any).__items as any[]).find(i => i.labelText == name)?.savedText ?? '', label)

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, EMPTY_LIST_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0

    // tall pinned non-todo fillers keep the document scrollable past headerTop even after MindBox
    // clears and #todoer's own hidden save restarts sessionTime (folding unpinned session items);
    // created before the pinned todoer item so the todoer widget ranks first above them
    for (const label of ['#el_pad1', '#el_pad2', '#el_pad3']) {
      await page.evaluate(t => void window._create(t), `${label} #_pin\n${tallBody(label)}`)
    }
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await expect(page.locator('.todoer-widget').first(), 'main todoer widget visible').toBeVisible({ timeout: 10_000 })

    await page.evaluate(() => void window._create('#done completed items'))
    await page.evaluate(t => void window._create(t), `#el_solo\n#todo solo item\n${tallBody('solo')}`)
    await saved()

    const headerTop = await header(page)
    await expect.poll(mainRowNames, { message: 'main list holds only #el_solo', timeout: 10_000 }).toEqual(['#el_solo'])
    await expect(rowLocator('#el_solo'), '#el_solo row visible').toBeVisible({ timeout: 10_000 })
    await rowLocator('#el_solo').click()
    await expect(mindbox(page), 'MindBox shows #el_solo').toHaveValue('#el_solo', { timeout: 10_000 })
    await expect(page.locator('.container.target'), '#el_solo target visible').toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.todoer-bin-buttons button.done'), 'done button visible for #el_solo').toBeVisible({ timeout: 10_000 })
    await scrollDown(headerTop, 'before solo done')
    const soloScroll = await top(page)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('d')

    await expect.poll(() => itemSavedText('#el_solo'), { message: '#el_solo marked #done', timeout: 15_000 }).toContain('#done')
    await expect.poll(mainRowNames, { message: 'main list emptied after solo done', timeout: 10_000 }).toEqual([])
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { message: 'solo press settled', timeout: 10_000 }).toBe(true)
    await expect(mindbox(page), 'MindBox cleared after completing sole row').toHaveValue('', { timeout: 10_000 })
    await at(page, () => header(page), 'page scrolled to header top after completing sole row')
    await recorded(page)
    expect(
      await page.evaluate(() => document.body.scrollHeight - document.body.clientHeight),
      'document remains scrollable past header after clearing (not browser clamping)',
    ).toBeGreaterThanOrEqual(headerTop + 400)
    const clearedEntry = await page.evaluate(() => {
      const h = (window as any)._history
      const idx = (window as any)._history_index
      return { text: h[idx]?.editorText, final: h[idx]?.final, scroll: h[idx]?.scrollPosition }
    })
    expect([clearedEntry.text, clearedEntry.final], 'cleared view is a finalized empty-query history entry').toEqual(['', true])
    expect(Math.abs(clearedEntry.scroll - headerTop), 'cleared entry recorded header top').toBeLessThanOrEqual(2)

    // Back returns to the completed item's entry and its saved scroll position
    await page.goBack()
    await expect(mindbox(page), 'Back restores #el_solo query').toHaveValue('#el_solo', { timeout: 10_000 })
    await at(page, async () => soloScroll, 'Back restores pre-clear scroll position')
    await page.goForward()
    await expect(mindbox(page), 'Forward returns to cleared MindBox').toHaveValue('', { timeout: 10_000 })
    await at(page, () => header(page), 'Forward restores header top')
    await restoreDone(page)

    // two-row list: first `d` advances to the second row without clearing; second `d` clears and scrolls to top
    await page.evaluate(t => void window._create(t), `#el_first\n#todo first pair item\n${tallBody('first')}`)
    await page.evaluate(t => void window._create(t), `#el_second\n#todo second pair item\n${tallBody('second')}`)
    await saved()

    await expect.poll(() => mainRowNames().then(r => r.length), { message: 'main list holds two rows', timeout: 10_000 }).toBe(2)
    const [first, second] = (await mainRowNames()) as [string, string]
    await expect(rowLocator(first), `${first} row visible`).toBeVisible({ timeout: 10_000 })
    await expect(rowLocator(second), `${second} row visible`).toBeVisible({ timeout: 10_000 })
    await rowLocator(first).click()
    await expect(mindbox(page), `MindBox shows ${first}`).toHaveValue(first, { timeout: 10_000 })
    await expect(page.locator('.container.target'), `${first} target visible`).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.todoer-bin-buttons button.done'), `done button visible for ${first}`).toBeVisible({ timeout: 10_000 })
    await scrollDown(headerTop, 'before first pair done')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('d')

    await expect.poll(() => itemSavedText(first), { message: `${first} marked #done`, timeout: 15_000 }).toContain('#done')
    await expect.poll(mainRowNames, { message: `only ${second} remains`, timeout: 10_000 }).toEqual([second])
    await expect(mindbox(page), `first press advances MindBox to ${second}`).toHaveValue(second, { timeout: 10_000 })
    await expect(page.locator('.container.target'), `${second} target visible`).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.todoer-bin-buttons button.done'), `done button visible for ${second}`).toBeVisible({ timeout: 10_000 })

    await scrollDown(headerTop, 'before second pair done')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('d')

    await expect.poll(() => itemSavedText(second), { message: `${second} marked #done`, timeout: 15_000 }).toContain('#done')
    await expect.poll(mainRowNames, { message: 'main list emptied after second done', timeout: 10_000 }).toEqual([])
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { message: 'second press settled', timeout: 10_000 }).toBe(true)
    await expect(mindbox(page), 'MindBox cleared after completing second row').toHaveValue('', { timeout: 10_000 })
    await at(page, () => header(page), 'page scrolled to header top after completing second row')
    await saved()
  } finally {
    const left = await page
      .evaluate(() => {
        const all = ((window as any).__items as any[]) ?? []
        const ids = all.map(i => i.savedId).filter(Boolean) as string[]
        const ordered = [...all].sort((a, b) => (a.labelText == '#done' ? 1 : 0) - (b.labelText == '#done' ? 1 : 0))
        for (const id of ordered.map(i => i.id)) window._item(id, true)?.delete(false)
        return ids
      })
      .catch(() => [] as string[])
    for (const id of left) createdIds.add(id)
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => void undeleted++)
    }
    await firestore()
      .collection('users')
      .doc(EMPTY_LIST_USER.uid)
      .delete()
      .catch(() => void undeleted++)
    await context.close()
  }
  expect(undeleted, 'known item docs and user doc deleted on the server').toBe(0)
  expect(errors, 'no console errors or pageerrors on empty-list row').toEqual([])
})
