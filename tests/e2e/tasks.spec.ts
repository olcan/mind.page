import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { resolve } from 'path'
import { OFFLINE_BROWSER_ARGS } from '../../src/e2e_lanes.js'
import { asUser, focusMindbox, mindbox, userSet } from './editor_helpers.js'
import { customToken, firestore, install, interceptMindItems, loadAnonymous, secretFor, signIn, waitForApp, type TestUser } from './helpers.js'

// the task-agents todoer (vault design notes/design/mind_task_agents.md, 2.2-2.4, 6; slice 3):
// one self-contained personal account with #todoer installed from the local mind.items checkout
// and its pinned item carrying both widgets. phases: (a) a delegation (/delegate) enqueues
// exactly one command document through the app's narrow hidden-document operation (the
// wrapper `task_command_<id>` with the body captured BEFORE the presentation edits), writes the
// [delegated] marker and the route tag, and moves the item to the delegated list at once
// through the pending overlay; the raw document is recorded as the vault's transport fixture;
// (b) the bridge's acknowledgment (a projection written behind the app) settles the overlay
// and the age; (c) a hand-back projection with the bridge's marker and one-shot unsnooze puts
// the item back on top of the main list; (d) a re-delegation carries the current epoch, and a
// take-back overlays the main list immediately while a further delegate is refused; (e) a
// body over the bridge's stored-size cap is refused before anything is written; (f) the drag
// gesture to the agent bin is the same enqueue. The next three rows (the first view's position in
// history after a launch; Back after a reload and a todo row's click; Back after a sign-out) run over an
// account of their own each. The last row is the running mark's (its other rows are in
// tests/e2e/layout.spec.ts), here because it writes behind the app: an Option-run releases the record
// that received its hold, on the anonymous notebook
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)
test.use({ hasTouch: true }) // phase (c4) sends real touch input (CDP); nothing else in the lane depends on touch

const USER: TestUser = { uid: 'tasks_e2e', displayName: 'Tasks Test', email: 'tasks@e2e.test' }
const PHRASE = 'tasks e2e phrase'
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
// the bin-buttons, j/k row shortcuts, select-next, touch corner-size, and selected-row-border rows' account
const BIN_USER: TestUser = { uid: 'tasks_bin_e2e', displayName: 'Tasks Bin Buttons', email: 'tasks_bin@e2e.test' }
const BIN_SECRET = secretFor(BIN_USER, PHRASE)
// the empty-list clear-and-scroll row's own account: #todoer installed from mind.items
const EMPTY_LIST_USER: TestUser = { uid: 'tasks_empty_list_e2e', displayName: 'Tasks Empty List', email: 'tasks_empty_list@e2e.test' }
// the shortcuts-menu row's own account: #todoer + #shortcuts installed from mind.items
const SHORTCUTS_USER: TestUser = { uid: 'tasks_shortcuts_e2e', displayName: 'Tasks Shortcuts', email: 'tasks_shortcuts@e2e.test' }
// the two-windows linked-selection row's account
const WINDOW_USER: TestUser = { uid: 'tasks_window_e2e', displayName: 'Tasks Window', email: 'tasks_window@e2e.test' }
// the two-windows linked empty-list clear row's account
const LINKED_EMPTY_USER: TestUser = { uid: 'tasks_linked_empty_e2e', displayName: 'Tasks Linked Empty', email: 'tasks_linked_empty@e2e.test' }
// the three-windows linked-selection row's account
const THREE_WINDOW_USER: TestUser = { uid: 'tasks_three_window_e2e', displayName: 'Tasks Three Window', email: 'tasks_three_window@e2e.test' }
// the Shift+click across windows row's account
const SHIFT_CLICK_USER: TestUser = { uid: 'tasks_shift_click_e2e', displayName: 'Tasks Shift Click', email: 'tasks_shift_click@e2e.test' }
// the Shift+j/k across windows row's account
const SHIFT_JK_USER: TestUser = { uid: 'tasks_shift_jk_e2e', displayName: 'Tasks Shift JK', email: 'tasks_shift_jk@e2e.test' }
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

type Command = { doc: string; wrapper: { name: string; item: Record<string, any> }; raw: Record<string, any> }

async function cleanup() {
  const db = firestore()
  for (const { uid } of [USER, LAUNCH_USER, RELOAD_USER, SWITCH_USER, WAITS_USER, ORDER_USER, NOTIFY_SW_USER, BIN_USER, SHORTCUTS_USER, WINDOW_USER, THREE_WINDOW_USER, SHIFT_CLICK_USER, SHIFT_JK_USER, VAULT_LINK_USER, CHAT_CMD_USER, SNOOZE_LAST_USER, SNOOZE_PAIR_USER, LAST_CHANGE_USER, DND_USER, LAST_CHANGE_INLINE_USER, WAIT_USER]) {
    // (in batches: deleted one by one, the 600 documents that the file leaves took 30 to 120 ms each
    // on a quiet machine, the best part of a minute in all, and this hook has two)
    const docs = (await db.collection('items').where('user', '==', uid).get()).docs
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch()
      for (const doc of docs.slice(i, i + 400)) batch.delete(doc.ref)
      await batch.commit()
    }
    await db.collection('users').doc(uid).delete()
  }
}

async function enterPhrase(page: Page, prompt: RegExp, phrase: string, button: string) {
  await expect(page.getByText(prompt)).toBeVisible({ timeout: 60_000 })
  await page.fill('#modal-input', phrase)
  await page.locator('.modal .button.confirm', { hasText: button }).click()
}

// every command document of the account (the wrapper names start with the command prefix),
// decrypted with the account's stored secret (the app writes v0 under its default write gate)
async function commands(user = USER, secret = SECRET): Promise<Command[]> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  const out: Command[] = []
  for (const doc of snap.docs) {
    try {
      const raw = doc.data()
      const plain = JSON.parse(await decryptWithSecret(raw.cipher, secret))
      const wrapper = JSON.parse(plain.text)
      if (typeof wrapper.name == 'string' && wrapper.name.startsWith('task_command_')) out.push({ doc: doc.id, wrapper, raw })
    } catch {} // an unrelated or differently keyed record
  }
  return out.sort((a, b) => (a.wrapper.item.at as number) - (b.wrapper.item.at as number))
}

// the bridge's store write behind the app (the app's hidden document shape, v0)
async function writeStore(id: string, name: string, item: unknown, user = USER, secret = SECRET) {
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const time = Date.now()
  const cipher = await encryptWithSecret(JSON.stringify({ hidden: true, time, attr: null, text: JSON.stringify({ name, item }) }), secret)
  await firestore().collection('items').doc(id).set({ user: user.uid, time, hidden: true, text: null, attr: null, cipher })
}

// the decrypted text of a visible document as the SERVER holds it (the raw bytes, inert regions
// included, unlike the app's grammar-view read)
async function serverText(id: string, secret = SECRET): Promise<string | null> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const data = (await firestore().collection('items').doc(id).get()).data()
  if (!data?.cipher) return data?.text ?? null
  return JSON.parse(await decryptWithSecret(data.cipher, secret)).text ?? null
}

// the hidden document that holds a wrapper name (to rewrite a store in place, as another tab would)
async function storeDocId(name: string, user = USER, secret = SECRET): Promise<string | null> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  for (const doc of snap.docs) {
    try {
      const wrapper = JSON.parse(JSON.parse(await decryptWithSecret(doc.data().cipher, secret)).text)
      if (wrapper.name == name) return doc.id
    } catch {}
  }
  return null
}
// the store value the server holds under a wrapper name (decrypting every hidden document of
// the account, since names live inside the ciphertext), or null when none does
async function serverStore(name: string, user = USER, secret = SECRET): Promise<any> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  for (const doc of snap.docs) {
    try {
      const plain = JSON.parse(await decryptWithSecret(doc.data().cipher, secret))
      const wrapper = JSON.parse(plain.text)
      if (wrapper.name == name) return wrapper.item
    } catch {} // an unrelated or differently keyed record
  }
  return null
}

// the bridge's text write behind the app: the visible document's decrypted text replaced
async function rewriteText(id: string, edit: (text: string) => string, secret = SECRET) {
  const { decryptWithSecret, encryptWithSecret } = await import('../../src/crypto.js')
  const ref = firestore().collection('items').doc(id)
  const data = (await ref.get()).data()!
  const inner = JSON.parse(await decryptWithSecret(data.cipher, secret))
  inner.text = edit(inner.text)
  inner.time = Date.now()
  await ref.update({ time: inner.time, cipher: await encryptWithSecret(JSON.stringify(inner), secret) })
}

const read = (page: Page, name: string) => page.evaluate(name => window._item(name, true)?.read('') ?? null, name)
const savedId = (page: Page, name: string) => page.evaluate(name => window._item(name, true)?.saved_id ?? null, name)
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
  // the age keeps its absolute-time tooltip and is not a tag (no search on click)
  const age = page.locator('.todoer-widget').nth(1).locator('mark.age')
  expect(await age.getAttribute('title')).toBe(new Date(state.updated).toLocaleString())
  await age.click()
  expect(await page.evaluate(() => (window as any).MindBox.get())).not.toContain('<1m')

  // (b3) the row shows the bridge's stats when the projection carries them (vault design 9.6):
  // workers started and the summed nominal cost after the age, the first delegation's time and
  // `stats.agents` in the tooltip; a projection without stats shows the age alone (above)
  const since = Date.now() - 3_600_000
  await writeStore(STORE, `global_store_${taskId}`, { _agent: { state: { ...state, rev: 2, stats: { turns: 1, workers: 2, active: 0, cost: 1.5, since, agents: [['worker', 'claude-fable-5-2', 2, 1.4, 0, 0]] } } } })
  await expect.poll(async () => await lists(page), { timeout: 30_000 }).toEqual({
    main: [[OTHER_ROW, null, null]],
    delegated: [[`<1m · 2w · $1.50 ${TASK} #todo [delegated] ${SNIPPET}`, null, '<1m · 2w · $1.50']],
  })
  expect(await age.getAttribute('title')).toBe(`<1m · 2w · $1.50\n${new Date(state.updated).toLocaleString()}\ndelegated ${new Date(since).toLocaleString()}\nworker · claude-fable-5-2 ×2 · $1.40`)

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
  // the row of the todo already selected edits it where it is, its line selected, and leaves the box as it
  // is (set to the item's name, the box held the tab's own id again)
  await clickRow('twin one')
  const editing = () =>
    page.evaluate(() => {
      const box = document.activeElement as HTMLTextAreaElement
      return box?.tagName == 'TEXTAREA' && box.id != 'textarea-mindbox' ? { value: box.value, start: box.selectionStart, end: box.selectionEnd } : null
    })
  await expect.poll(editing, { message: "the todo's editor opens with its line selected", timeout: 10_000 }).toEqual({ value: '#todo twin one', start: 0, end: '#todo twin one'.length })
  expect(await boxText(), 'the box still holds the saved id').toBe('id:' + twinSaved)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(id => (window._item(id, true) as any).editing as boolean, twinId), { message: 'the edit is closed again', timeout: 10_000 }).toBe(false)
  expect(await boxText()).toBe('id:' + twinSaved)
  // the same row clicked while ANOTHER name sits typed in the box and not yet applied (inside the box's
  // debounce): the page still shows this todo as its target, so the row edits it, and the pending name must
  // not take the target over while the edit waits for the page (the editor opened was the other item's, or
  // the box went over to it afterwards). The typed input and the row's click come in one call, the click
  // after the page has rendered the typed text, as a real click after a real key always does (delivered
  // before that DOM update, the click's select can leave the textarea showing the typed name), and well
  // inside the debounce
  const shownEntry = await page.evaluate(() => history.state.index as number)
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
  await expect.poll(editing, { message: "the editor opened is the clicked todo's", timeout: 10_000 }).toEqual({ value: '#todo twin one', start: 0, end: '#todo twin one'.length })
  // past the debounce's time, the pending name has had its turn: nothing took the target over
  await page.waitForTimeout(700)
  expect([await boxText(), await editing(), await page.evaluate(() => history.state.index as number)], 'the box, the editor and the entry stay with the clicked todo').toEqual(['id:' + twinSaved, { value: '#todo twin one', start: 0, end: '#todo twin one'.length }, shownEntry])
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(id => (window._item(id, true) as any).editing as boolean, twinId), { timeout: 10_000 }).toBe(false)

  // (l) the child-customization hook (the vault's notes/design/mind_task_chat.md, section 3):
  // the todoer's _init (an #_init item, run at load) defines window._customize_child, and the
  // app calls it after it allocates a child's label (Ctrl+Enter on a unique label): a child of
  // a #todo becomes a TASK CHAT, its label retained, the route tag and #_autodep beside it and
  // the first user turn on the next line, the caret collapsed at the end so the first typed
  // character extends the turn; the tag applies to the chat's DESCENDANTS (2026-09-27): the
  // chat itself does not depend on the todo, while a child of it depends on it by label prefix
  // and continues it with no hidden tag; any other parent's child stays as the app makes it
  // (the caret collapsed after the space)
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
  const PLAIN = '#e2e_plain'
  await page.evaluate(text => void window._create(text), `${PLAIN}\nnot a todo, not a chat`)
  await expect.poll(() => savedId(page, PLAIN), { timeout: 30_000 }).toBeTruthy()
  const plainChild = await createChild(PLAIN)
  const PLAIN_CHILD = `${PLAIN}/0 `
  expect(plainChild, 'caret collapsed after the space, as the app makes it').toEqual({ value: PLAIN_CHILD, start: PLAIN_CHILD.length, end: PLAIN_CHILD.length })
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
  // todo): the create key first asks for the todo's name, the next free `thread_<n>` offered (index.svelte,
  // onEditorDone; the dialog's own rows are in editor2.spec.ts); accepted, the label stands before the
  // #todo tag, as the owner writes it by hand, and the child is the task chat a named todo gets from the hook
  await userSet(page, 'id:' + twinId, { scroll: true })
  await page.waitForTimeout(500)
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
  await page.keyboard.press('Shift+Enter')
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve))) // an answer by that key would have landed (the Modal answers from a timer)
  await expect(page.locator('#modal-input')).toHaveValue('thread_0', { timeout: 10_000 })
  await expect(page.locator('#modal-input')).toBeFocused()
  await page.keyboard.press('Enter')
  const THREAD = '#thread_0/0 #_chat/vault #_autodep\n<<user>> '
  await expect.poll(editorState, { timeout: 10_000 }).toEqual({ value: THREAD, start: THREAD.length, end: THREAD.length })
  expect(await read(page, '#thread_0')).toBe('#thread_0 #todo twin one')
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
const loaded = async (page: Page) => {
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
}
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
const top = (page: Page) => page.evaluate(() => document.body.scrollTop)
const header = (page: Page) => page.evaluate(() => (document.querySelector('.header') as HTMLElement).offsetTop)
// within 2 px (scrollTo lands a fractional scrollTop); a failure names both positions
const at = (page: Page, y: () => Promise<number>, message: string) =>
  expect
    .poll(async () => ((now, want) => (Math.abs(now - want) <= 2 ? 'there' : `at ${now}, not ${want}`))(await top(page), await y()), { message, timeout: 10_000 })
    .toBe('there')
const entries = (page: Page) => page.evaluate(() => [(window as any)._history.length, (window as any)._history_index])
// the current entry holds the position shown, the scroll listener's write done
const recorded = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => !(window as any)._history_update_pending && (window as any)._history[(window as any)._history_index].scrollPosition === document.body.scrollTop), {
      message: 'the position shown is recorded',
      timeout: 10_000,
    })
    .toBe(true)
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
  expect(await entries(page)).toEqual([3, 0])
  await expect(links).toHaveText(['#e2e_switch_listener'])
  await links.first().click()
  await expect(mindbox(page), 'the link lands on the entry it names').toHaveValue('#e2e_switch_listener')
  expect(await page.evaluate(() => [history.state.index, (window as any)._history_index])).toEqual([1, 1])

  // a query typed ON the cleared position is a new entry there and starts the numbering anew: how far the
  // position is from the visitor's earlier entries is not known, and the browser drops what lay ahead of it
  await page.goBack()
  await expect(mindbox(page)).toHaveValue('')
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
// tag typed after its name), its row shows the start of its first user turn and its second click
// opens the editor with that stretch selected (the chat is shaped as one the bridge created: an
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

  // 3. the question: the chat made a todo by hand (the tag after its name); its row's text, then select and edit on two clicks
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
  await page.waitForTimeout(400) // settle past the drag-release click guard
  await main.scrollIntoViewIfNeeded()
  const qBox2 = (await qItem.boundingBox())!
  await qItem.click({ position: { x: qBox2.width - 12, y: qBox2.height / 2 } })
  // the TURN's stretch, where the turn holds it (the delimiter right before it): not the first
  // occurrence of its words in the item, which stands in the inert body above the turn
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const area = document.querySelector('.container.target textarea') as HTMLTextAreaElement | null
          if (!area) return null
          const clean = (text: string) => text.replace(/\u200b/g, '')
          return [clean(area.value.slice(area.selectionStart, area.selectionEnd)), clean(area.value.slice(0, area.selectionStart)).split('\n').at(-1)]
        }),
      { message: "the chat-todo row's second click opens the editor with the question selected where its turn holds it", timeout: 15_000 }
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

// SERVICE-WORKER DESKTOP NOTIFICATIONS (protocol v2: hello handshake; outlive page reload;
// kept-until-received when clicked while reloading before welcome; cold-open stores click addressed
// to the opened window's real clientId; sign-out clears outgoing cards and stored clicks).
// Launches Chrome for Testing (`channel: 'chromium'`, --headless=new) because Playwright's default
// headless shell hardcodes Notification.permission to 'denied' even after granting `notifications`
// permission on the context.
test('a worker notification survives reload, holds clicks across startup and cold open until received, and clears on sign-out', async ({ context: laneContext }, testInfo) => {
  const swBrowser = await chromium.launch({ channel: 'chromium', args: OFFLINE_BROWSER_ARGS })
  try {
    const context = await swBrowser.newContext({
      baseURL: testInfo.project.use.baseURL,
      storageState: await laneContext.storageState(),
      permissions: ['notifications'],
    })
    const page = await context.newPage()
    const rowDialogs: string[] = []
    page.on('dialog', dialog => {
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
    const box = (p: Page = page) => p.evaluate(() => (window as any).MindBox.get())
    const swNotifications = (tag?: string) =>
      sw.evaluate(async t => {
        const g = globalThis as any
        const list = await g.registration.getNotifications(t ? { tag: t } : undefined)
        return list.map((n: any) => ({ title: n.title, tag: n.tag, body: n.body, requireInteraction: n.requireInteraction, data: n.data }))
      }, tag)
    const dispatchClick = (tag: string) =>
      sw.evaluate(async t => {
        const g = globalThis as any
        const list = await g.registration.getNotifications({ tag: t })
        if (list.length !== 1) return { count: list.length }
        g.dispatchEvent(new g.NotificationEvent('notificationclick', { notification: list[0] }))
        return { count: list.length }
      }, tag)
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
    await writeStore('e2e-sw-notify-store', `global_store_${todoId}`, state('question', 1, 1, 1), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
    const expectedNote = [{ title: '[question] survive page reload', tag: `todoer:${todoId}`, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } }]
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'todoer notification shown through the service worker', timeout: 30_000 })
      .toEqual(expectedNote)

    // 2. RELOAD THE PAGE: notification survives ordinary same-account reload; worker delivers click
    //    once the reloaded page is ready, deletes stored click on `received`, and preserves Back
    await page.reload()
    await loaded(page)
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'widgets mounted after reload', timeout: 30_000 }).toBe(2)
    await expect
      .poll(() => page.evaluate(id => !!(window._item('#todoer') as any)?.store?.notify_seen?.[id], todoId), {
        message: 'reloaded tab ran _start_notifier and attached its worker message listener',
        timeout: 30_000,
      })
      .toBe(true)
    expect(await swNotifications(`todoer:${todoId}`), 'worker notification survives a page reload').toEqual(expectedNote)

    expect(await box(), 'MindBox starts empty after reload').toBe('')
    expect(await dispatchClick(`todoer:${todoId}`), 'worker located the surviving notification and dispatched notificationclick').toEqual({ count: 1 })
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
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'second worker notification shown', timeout: 30_000 })
      .toEqual([{ title: '[blocked] survive page reload', tag: `todoer:${todoId}`, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } }])

    let releaseReload = await holdListen(page)
    try {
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
      expect(await swNotifications(`todoer:${todoId}`), 'notification survived held reload').toHaveLength(1)

      const reloadingClientIds = await windowClientIds()
      expect(reloadingClientIds, 'one reloading window client exists').toHaveLength(1)
      expect(await dispatchClick(`todoer:${todoId}`), 'dispatched click while welcome is held').toEqual({ count: 1 })
      await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed clicked notification during held reload', timeout: 10_000 }).toEqual([])
      await expect
        .poll(() => pendingRows(), { message: 'worker kept unacknowledged click in IndexedDB unassigned', timeout: 10_000 })
        .toEqual([{ id: expect.any(String), clientId: null, tag: `todoer:${todoId}`, item: todoId }])
      expect(await box(), 'page has not handled the click before welcome').toBe('')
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
    await writeStore(storeDoc, `global_store_${todoId}`, state('proposal', 3, 3, 3), NOTIFY_SW_USER, NOTIFY_SW_SECRET)
    await expect
      .poll(() => swNotifications(`todoer:${todoId}`), { message: 'third worker notification shown for cold open', timeout: 30_000 })
      .toEqual([{ title: '[proposal] survive page reload', tag: `todoer:${todoId}`, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } }])

    await page.close()
    await expect.poll(() => windowClientIds(), { message: 'all windows closed before cold open', timeout: 15_000 }).toEqual([])

    let page2: Page | null = null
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
      expect(await dispatchClick(`todoer:${todoId}`), 'worker dispatched cold-open notificationclick').toEqual({ count: 1 })
      await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed cold-open notification', timeout: 10_000 }).toEqual([])
      await expect
        .poll(() => sw.evaluate(() => (globalThis as any).__openRequestedUrl as string | null), {
          message: 'worker called clients.openWindow with registration.scope',
          timeout: 10_000,
        })
        .toBe(`${testInfo.project.use.baseURL}/`)

      page2 = await context.newPage()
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
      await userSet(page2, '')
      await expect.poll(() => box(page2!), { timeout: 5_000 }).toBe('')
      await page2.evaluate(() => {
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
        expect(await command(page2, `/notify test ${SW_TODO}`), '/notify test <name> accepted on worker page').toBeNull()
        expect(await swNotifications(`todoer:${todoId}`), 'worker /notify test <name> shows nothing at once').toEqual([])
        expect(await page2.evaluate(() => (window as any).__rk_held.map((h: any) => h.ms)), 'worker /notify test <name> arms one 5000 ms timer').toEqual([5000])
        await page2.evaluate(() => {
          const w = window as any
          if (w.__rk_origSet) window.setTimeout = w.__rk_origSet
          if (w.__rk_origClear) window.clearTimeout = w.__rk_origClear
          delete w.__rk_origSet
          delete w.__rk_origClear
          for (const h of w.__rk_held.splice(0)) h.cb(...h.args)
        })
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
        .poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker /notify test <name> shows notification when its timer fires', timeout: 15_000 })
        .toEqual([{ title: '[proposal] survive page reload', tag: `todoer:${todoId}`, body: SW_TODO, requireInteraction: true, data: { source: 'todoer', item: todoId } }])
      expect(await dispatchClick(`todoer:${todoId}`), 'dispatched worker click on /notify test <name> card').toEqual({ count: 1 })
      await expect.poll(() => box(page2!), { message: 'relayed worker click on /notify test <name> selects the item', timeout: 10_000 }).toMatch(new RegExp(`^${SW_TODO} ?$`))
      await expect.poll(() => swNotifications(`todoer:${todoId}`), { message: 'worker closed clicked /notify test <name> card', timeout: 10_000 }).toEqual([])

      // 4c. TWO OPEN WINDOWS OF ONE ACCOUNT (side-effect-free worker discovery + single-destination click):
      //     Order 1: non-showing window (`page3`, on `#todoer`) is focused; showing window (`page2`)
      //     holds a compound query (`${SW_TODO} reload`) and is scrolled out of view. Worker queries
      //     both in parallel, sends the ordinary click ONLY to `page2`, focuses `page2`, and `page2`
      //     marks and scrolls without rewriting its compound box or pushing a history step.
      //     Order 2: showing window (`page2`, canonical `${SW_TODO}`) is focused; worker queries both,
      //     sends the ordinary click ONLY to `page2`, and focuses `page2`.
      //     Order 3: two targets in `page2`'s box (`id:${todoerId} id:${todoId}`) with `page3` focused
      //     on `#todoer`; click on the SECOND target (`todoId`) still picks `page2` via `item.elem`,
      //     preserves the two-target box, marks only `todoId`, and focuses `page2`.
      let page3: Page | null = null
      try {
        page3 = await context.newPage()
        page3.on('dialog', dialog => void dialog.accept())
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
            message: 'second window ran _start_notifier and attached its click listener',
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
        const orderedClientIds = () =>
          sw.evaluate(async () => {
            const g = globalThis as any
            const wins = await g.clients.matchAll({ type: 'window', includeUncontrolled: true })
            const focused = wins.filter((w: any) => w.focused).map((w: any) => w.id)
            const rest = wins.filter((w: any) => !w.focused).map((w: any) => w.id)
            return [...focused, ...rest]
          })

        await expect.poll(async () => (await itemTargetState(page2!, todoId))?.inBand, { message: 'page2 initial compound target scroll settled', timeout: 10_000 }).toBe(true)
        await expect.poll(async () => (await itemTargetState(page3!, todoerId))?.inBand, { message: 'page3 initial target scroll settled', timeout: 10_000 }).toBe(true)

        // Order 1: non-showing window (page3) is focused; showing window (page2, compound box) is second
        await scrollOutOfView(page2, todoId)
        await page3.bringToFront()
        await page3.evaluate(() => {
          window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
          document.body.scrollTo(0, 0)
        })
        await expect.poll(() => orderedClientIds(), { message: 'non-showing page3 is focused and ordered first by worker', timeout: 10_000 }).toEqual([page3ClientId, page2ClientId])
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
        await expect.poll(() => swTrace(), { message: 'worker queried both, sent ordinary click only to page2, and focused page2', timeout: 10_000 }).toEqual({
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
        await expect.poll(() => orderedClientIds(), { message: 'showing page2 is focused and ordered first by worker', timeout: 10_000 }).toEqual([page2ClientId, page3ClientId])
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
        await expect.poll(() => swTrace(), { message: 'worker queried both, sent ordinary click only to page2, and focused page2 (order 2)', timeout: 10_000 }).toEqual({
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
        // rendered target so page2 wins, keeps the two-target box, marks only `todoId`, and is focused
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
        await expect.poll(() => orderedClientIds(), { message: 'non-showing page3 is focused and ordered first for order 3', timeout: 10_000 }).toEqual([page3ClientId, page2ClientId])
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
        await expect.poll(() => swTrace(), { message: 'worker queried both, sent ordinary click only to page2, and focused page2 (order 3)', timeout: 10_000 }).toEqual({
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
      const page2Dialogs: string[] = []
      page2.on('dialog', dialog => {
        page2Dialogs.push(dialog.message())
        void dialog.accept()
      })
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
  } finally {
    await swBrowser.close()
  }
})

// pictures of selected-row states, written only where TASKS_SHOTS names a directory for them
const TASKS_SHOTS = process.env.TASKS_SHOTS
const taskShot = async (page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) => {
  if (!TASKS_SHOTS) return
  mkdirSync(TASKS_SHOTS, { recursive: true })
  await page.screenshot({ path: resolve(TASKS_SHOTS, `${name}.png`), ...(clip ? { clip } : {}) })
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
    const desktopCorners = await page.evaluate(() => {
      const box = (sel: string) => {
        const r = document.querySelector(sel)!.getBoundingClientRect()
        return [Math.round(window.innerWidth - r.right), Math.round(window.innerHeight - r.bottom), Math.round(r.width), Math.round(r.height)]
      }
      return { sparkle: box('[data-vault-sparkle="node"]'), reload: box('[data-key-buttons="reload"]') }
    })
    expect(desktopCorners, 'desktop corner buttons are 24 px, reload a group gap (18 px) left of sparkle').toEqual({
      sparkle: [14, 10, 24, 24],
      reload: [14 + 24 + 18, 10, 24, 24],
    })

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
      514,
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
      604,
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
    expect([wideBell.up, wideBell.down, wideBell.groupLeft, wideBell.paneWidth, wideBell.gaps], '9-button belled todo keeps up/down fixed and widens glass to 634').toEqual([
      wideFew.up,
      wideFew.down,
      wideFew.groupLeft! - 120,
      634,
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
    await expect.poll(() => guestState().then(s => [s.names, s.titles[s.names.indexOf('owner')]]), { message: 'delegated row has take-back button', timeout: 5_000 }).toEqual([
      ['history', 'agent', 'owner', 'dnd', 'up', 'down'],
      'Take back from the agent (u)',
    ])
    // translucent white backgrounds on a row's tag (0.07) and age mark (0.04) so they adapt to the tint
    const markBgs = await page.evaluate(() => {
      const row = document.querySelectorAll('.todoer-widget')[1]?.querySelector('.list-item') as HTMLElement | null
      const tag = row?.querySelector('mark:not(.age):not(.waits)') as HTMLElement | null
      const age = row?.querySelector('mark.age') as HTMLElement | null
      return [tag ? getComputedStyle(tag).backgroundColor : null, age ? getComputedStyle(age).backgroundColor : null]
    })
    expect(markBgs, 'row tag and age mark use translucent white backgrounds').toEqual([
      'rgba(255, 255, 255, 0.07)',
      'rgba(255, 255, 255, 0.04)',
    ])
    // intermediate desktop window (538 px): below w_piece(9, split)=634 px, so even the 4-button
    // delegated row stands on the second row (same row as the 6-button main row, with full-width
    // lower strip glass, clip and frame) and Down stays under the same point across steps
    await page.setViewportSize({ width: 538, height: 800 })
    await expect.poll(() => guestState().then(s => [s.cls, s.bgCls, s.floorShown]), { message: 'intermediate 538 px window puts 4-button delegated row on second row', timeout: 5_000 }).toEqual([
      'key-buttons-guests floor',
      'key-buttons-bg desktop floor',
      true,
    ])
    const narrowFew = await guestBoxes()
    const stripSpan538 = await page.evaluate(() => {
      const pane = document.querySelector('.key-buttons-bg-pane') as HTMLElement | null
      const border = document.querySelector('.key-buttons-bg-svg.strip > path:last-of-type') as SVGPathElement | null
      return {
        paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : null,
        clipPath: pane ? getComputedStyle(pane).clipPath : null,
        borderWidth: border ? Math.round(border.getBBox().width) : null,
      }
    })
    expect(
      [narrowFew.visual, narrowFew.gaps, narrowFew.groupLeft, narrowFew.floorWidth, stripSpan538],
      '538 px second row puts up/down first at left 14 with 18 px group gap, 214 px floor, and lower strip spanning >= 538 px',
    ).toEqual([
      ['up', 'down', 'history', 'agent', 'owner', 'dnd'],
      [6, 18, 6, 6, 6],
      14,
      214,
      { paneWidth: 538, clipPath: 'path("M 0 0 H 664 V 44 H 0 Z")', borderWidth: 664 },
    ])
    const hitAt = (box: { left: number; top: number; width: number; height: number }) =>
      page.evaluate(({ x, y }) => {
        const hit = document.elementFromPoint(x, y) as HTMLElement | null
        return hit?.closest('button')?.getAttribute('data-guest') ?? null
      }, { x: box.left + box.width / 2, y: box.top + box.height / 2 })
    const downBefore = narrowFew.down!
    const upBefore = narrowFew.up!
    await guest('down').click()
    await expect.poll(() => guestState().then(s => s.names), { message: '538 px down steps to main row with 8 buttons', timeout: 5_000 }).toEqual([
      'history', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down',
    ])
    const narrowMore = await guestBoxes()
    expect(
      [narrowMore.visual, narrowMore.gaps, narrowMore.up, narrowMore.down, narrowMore.floorWidth, await hitAt(downBefore)],
      '538 px second row keeps up/down fixed at left, widens floor to 274 px, and keeps original Down point on Down',
    ).toEqual([['up', 'down', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd'], [6, 18, 6, 6, 6, 6, 6], upBefore, downBefore, 274, 'down'])
    await guest('up').click()
    await expect.poll(boxNow, { message: '538 px up steps back to delegated row', timeout: 5_000 }).toBe('#bl_other')
    await expect.poll(() => guestState().then(s => s.names), { timeout: 5_000 }).toEqual(['history', 'agent', 'owner', 'dnd', 'up', 'down'])
    const narrowBack = await guestBoxes()
    expect(
      [narrowBack.up, narrowBack.down, narrowBack.floorWidth, await hitAt(downBefore), await hitAt(upBefore)],
      '538 px up back keeps up/down fixed under their original points and restores 214 px floor',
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
    expect(delRowNames.length, 'two rows in delegated list').toBe(2)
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
    expect(
      await page.evaluate(() => document.activeElement === document.querySelector('.snooze-modal .custom input')),
      'hovering 3d leaves the focused date field focused',
    ).toBe(true)
    const beforePointerSnooze = Date.now()
    await page.keyboard.press('Enter')
    await expect(snoozeDlg, 'Enter on pointer-lit 3d closes snooze picker').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await expect.poll(() => mainRowNames().then(r => !r.includes('#rk_one')), { message: '#rk_one snoozed out of main list via pointer + Enter', timeout: 15_000 }).toBe(true)
    const pointerSnoozedAt = await page.evaluate(() => ((window._item('#rk_one', true) as any)?._global_store?._todoer?.snoozed ?? 0) as number)
    expect(Math.abs(pointerSnoozedAt - (beforePointerSnooze + 3 * 86_400_000)), `pointer+Enter snooze time (${pointerSnoozedAt}) is within 1 minute of 3d`).toBeLessThan(60_000)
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

    // Give the MIDDLE delegated row a checkin bell so unbelled delegated rows sit BOTH before and after it
    const delRows11 = (await delegatedRowNames()).filter((n): n is string => !!n)
    expect(delRows11.length, 'at least three delegated rows for walk').toBeGreaterThanOrEqual(3)
    const delBefore = delRows11[0]!
    const delBelled = delRows11[1]!
    const delAfter = delRows11[2]!
    const delBelledSavedId = (await savedId(page, delBelled))!
    await writeStore(
      (await storeDocId(`global_store_${delBelledSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-jk-bell',
      `global_store_${delBelledSavedId}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 1, rev: 2, surfaced: 1, updated: Date.now() } } },
      BIN_USER,
      BIN_SECRET,
    )
    const delBelledId = await page.evaluate(n => window._item(n, true)?.id ?? null, delBelled)
    expect(delBelledId, 'found id for belled delegated row').toBeTruthy()
    await expect(
      page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delBelledId}"] mark.waits`),
      'middle delegated row shows checkin bell',
    ).toHaveText('checkin', { timeout: 30_000 })
    const delBeforeId = await page.evaluate(n => window._item(n, true)?.id ?? null, delBefore)
    const delAfterId = await page.evaluate(n => window._item(n, true)?.id ?? null, delAfter)
    await expect(
      page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delBeforeId}"] mark.waits`),
      'first delegated row has no bell',
    ).toHaveCount(0)
    await expect(
      page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${delAfterId}"] mark.waits`),
      'third delegated row has no bell',
    ).toHaveCount(0)

    const mainRows11 = (await mainRowNames()).filter((n): n is string => !!n)
    expect(mainRows11.length, 'main list holds multiple rows below delegated list').toBeGreaterThanOrEqual(2)
    const expectedSeq11 = [...delRows11, ...mainRows11]

    const pressAndRead = async (key: 'j' | 'k', expected: string, msg: string) => {
      await page.keyboard.press(key)
      await expect.poll(boxNow, { message: msg, timeout: 5_000 }).toBe(expected)
      return await boxNow()
    }

    // Forward walk from nothing selected: lands on first delegated row (unbelled), walks all delegated rows
    // and main list in page order, then wraps back to first delegated row
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    await unfocus()
    const fwdWalk: string[] = []
    for (const [i, target] of [...expectedSeq11, delBefore].entries()) {
      fwdWalk.push(await pressAndRead('j', target, `j step ${i + 1} lands on ${target}`))
    }
    expect(fwdWalk, 'j from empty walks every delegated row (unbelled included), then main list, then wraps back to first row').toEqual([...expectedSeq11, delBefore])
    expect(fwdWalk.includes(delBefore) && fwdWalk.includes(delAfter), 'j walk stops on unbelled delegated rows').toBe(true)

    // Backward walk from first delegated row: wraps to last main row, walks main list and delegated list in reverse
    const bwdExpected = [...expectedSeq11.slice(1).reverse(), delBefore]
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
    await pressAndRead('j', delBefore, 'j 1 lands on delBefore')
    await pressAndRead('j', delBelled, 'j 2 lands on delBelled')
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
    await pressAndRead('j', delRows11[3] ?? mainRows11[0]!, 'j from unbelled delegated row steps to next row in page order')
    await clickDelRow(delAfterId!, delAfter)
    await pressAndRead('k', delBelled, 'k from unbelled delegated row steps to previous row in page order')

    // Click unbelled delegated row BEFORE the bell row:
    // j steps to delBelled, k wraps past start to last row of sequence (mainRows11[last])
    await clickDelRow(delBeforeId!, delBefore)
    await pressAndRead('j', delBelled, 'j from first unbelled delegated row steps to delBelled')
    await clickDelRow(delBeforeId!, delBefore)
    await pressAndRead('k', mainRows11[mainRows11.length - 1]!, 'k from first unbelled delegated row wraps to last row of sequence')

    // Narrow 420 px delegated project row cut on the left (#jk_del_b) with long stats/wake age mark
    // and an uncleared checkin bell: bell stays whole, trailing #todo fits and clicks into MindBox,
    // and age truncates with ellipsis while keeping its leading age visible and tooltip intact
    const projWake = new Date(Date.now() + 24 * 3600_000)
    projWake.setHours(15, 12, 0, 0)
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
    await expect(projRow.locator('mark.age'), 'delegated project row shows stats and wake').toContainText('3c · 5w · $41.20 (sub $12.50)', { timeout: 15_000 })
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
        return {
          ageStartsInRow:
            ageRect.left >= rowRect.left - 0.5 &&
            ageRect.left <= rowRect.left + 8 &&
            ageRect.right <= rowRect.right + 0.5 &&
            ageRect.top >= rowRect.top - 0.5 &&
            ageRect.bottom <= rowRect.bottom + 0.5 &&
            ageRect.width >= 24,
          ageTruncated: age.scrollWidth > age.clientWidth,
          ageHasTooltip: (age.getAttribute('title') ?? '').includes('next wake'),
          ageTitleStartsWithLabel: (age.getAttribute('title') ?? '').split('\n')[0] === (age.textContent ?? ''),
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
      expect(projGeo, 'narrow 420 px delegated project row keeps leading age, whole bell, and whole clickable trailing #todo inside row').toEqual({
        ageStartsInRow: true,
        ageTruncated: true,
        ageHasTooltip: true,
        ageTitleStartsWithLabel: true,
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

    // Narrow 420 px and wide 1280 px delegated rows that read from the left (an unnamed project, a
    // named one, and a chat that became a todo: its name and state marker before the tag, then
    // its first user turn) with the same long stats/wake age mark and uncleared checkin bell: at
    // 1280 px the age mark keeps bell height/alignment (not 22 px tall); at 420 px the bell stays
    // whole, #todo stays whole inside the row and clicks into MindBox, the named row's label
    // clicks into MindBox and is not cut while the age mark still can be, what stands before the
    // chat's tag is cut, and the age mark truncates with computed text-overflow: ellipsis and
    // full tooltip
    const ltrProjMarker = 'narrow_ltr_proj_row'
    const ltrNamedLabel = '#narrow_ltr_named_proj'
    const ltrChatLabel = '#narrow_ltr_chat'
    await page.evaluate(
      ([marker, label, chat]) => {
        window._create(
          `#todo ${marker} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau`,
        )
        window._create(
          `${label}\n#todo alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau`,
        )
        // (the chat item is not installed in this account: the turn's delimiter gets a value of
        // its own, so that its macro expands to nothing and logs no error)
        ;(window as any).user = ''
        window._create(`${chat} [delegated] #todo\n<<user>> alpha beta gamma delta epsilon zeta eta theta\n`)
      },
      [ltrProjMarker, ltrNamedLabel, ltrChatLabel],
    )
    const findSaved = (needle: string) =>
      page.evaluate(sub => window.__items.find(i => (i.savedText ?? '').includes(sub))?.savedId ?? null, needle)
    await expect.poll(() => findSaved(ltrProjMarker), { message: 'narrow LTR unnamed project item saved', timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => findSaved(ltrNamedLabel), { message: 'narrow LTR named project item saved', timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => findSaved(ltrChatLabel), { message: 'narrow LTR chat-todo item saved', timeout: 30_000 }).toBeTruthy()
    const ltrProjSavedId = (await findSaved(ltrProjMarker))!
    const ltrNamedSavedId = (await findSaved(ltrNamedLabel))!
    const ltrChatSavedId = (await findSaved(ltrChatLabel))!
    const ltrProjItemId = (await page.evaluate(
      sub => window.__items.find(i => (i.savedText ?? '').includes(sub))?.id ?? null,
      ltrProjMarker,
    ))!
    const ltrNamedItemId = (await page.evaluate(
      sub => window.__items.find(i => (i.savedText ?? '').includes(sub))?.id ?? null,
      ltrNamedLabel,
    ))!
    const ltrChatItemId = (await page.evaluate(
      sub => window.__items.find(i => (i.savedText ?? '').includes(sub))?.id ?? null,
      ltrChatLabel,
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
      (await storeDocId(`global_store_${ltrProjSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-ltr-proj',
      `global_store_${ltrProjSavedId}`,
      ltrProjState,
      BIN_USER,
      BIN_SECRET,
    )
    await writeStore(
      (await storeDocId(`global_store_${ltrNamedSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-ltr-named',
      `global_store_${ltrNamedSavedId}`,
      ltrProjState,
      BIN_USER,
      BIN_SECRET,
    )
    await writeStore(
      (await storeDocId(`global_store_${ltrChatSavedId}`, BIN_USER, BIN_SECRET)) ?? 'e2e-bin-store-ltr-chat',
      `global_store_${ltrChatSavedId}`,
      ltrProjState,
      BIN_USER,
      BIN_SECRET,
    )
    const ltrProjRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${ltrProjItemId}"]`)
    const ltrNamedRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${ltrNamedItemId}"]`)
    const ltrChatRow = page.locator(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${ltrChatItemId}"]`)
    await expect(ltrProjRow.locator('mark.waits'), 'narrow LTR unnamed project row shows checkin bell').toHaveText('checkin', { timeout: 30_000 })
    await expect(ltrProjRow.locator('mark.age'), 'narrow LTR unnamed project row shows stats and wake').toContainText('3c · 5w · $41.20 (sub $12.50)', { timeout: 15_000 })
    await expect(ltrNamedRow.locator('mark.waits'), 'narrow LTR named project row shows checkin bell').toHaveText('checkin', { timeout: 30_000 })
    await expect(ltrNamedRow.locator('mark.age'), 'narrow LTR named project row shows stats and wake').toContainText('3c · 5w · $41.20 (sub $12.50)', { timeout: 15_000 })
    await expect(ltrChatRow.locator('mark.waits'), 'narrow LTR chat-todo row shows checkin bell').toHaveText('checkin', { timeout: 30_000 })
    await expect(ltrChatRow.locator('.ltr-text'), 'narrow LTR chat-todo row shows its first user turn after the tag').toHaveText('#todo alpha beta gamma delta epsilon zeta eta theta', { timeout: 15_000 })
    await userSet(page, '')
    await expect.poll(boxNow, { timeout: 5_000 }).toBe('')
    try {
      // Wide 1280 px: the uncut wake age mark keeps the bell's box height and vertical position
      // (does not grow to 22 px under flex line-height: normal)
      const wideAgeGeo = await page.evaluate(itemId => {
        const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${itemId}"] > .list-item`) as HTMLElement | null
        if (!row) return null
        row.scrollIntoView({ block: 'center' })
        const age = row.querySelector(':scope > mark.age:first-child') as HTMLElement | null
        const bell = row.querySelector(':scope > mark.waits') as HTMLElement | null
        if (!age || !bell) return null
        const ageRect = age.getBoundingClientRect()
        const bellRect = bell.getBoundingClientRect()
        return {
          ageHeightMatchesBell: Math.abs(ageRect.height - bellRect.height) <= 1,
          ageTopMatchesBell: Math.abs(ageRect.top - bellRect.top) <= 1,
          ageHeightNotTall: ageRect.height <= 19,
          ageUncut: age.scrollWidth <= age.clientWidth + 1,
        }
      }, ltrNamedItemId)
      expect(wideAgeGeo, 'wide 1280 px LTR delegated age mark keeps bell height and vertical alignment (not 22 px tall)').toEqual({
        ageHeightMatchesBell: true,
        ageTopMatchesBell: true,
        ageHeightNotTall: true,
        ageUncut: true,
      })

      const measureLtrNarrow = (itemId: string, labelText: string | null) =>
        page.evaluate(
          ([id, lblText]) => {
            const row = document.querySelector(`.column:not(.hidden) .todoer-widget .list-item-container[data-id="${id}"] > .list-item`) as HTMLElement | null
            if (!row) return null
            row.scrollIntoView({ block: 'center' })
            const age = row.querySelector(':scope > mark.age:first-child') as HTMLElement | null
            const bell = row.querySelector(':scope > mark.waits') as HTMLElement | null
            const span = row.querySelector(':scope > .ltr-text') as HTMLElement | null
            const lead = row.querySelector(':scope > .ltr-lead') as HTMLElement | null
            const marks = [...row.querySelectorAll('mark:not(.age):not(.waits)')] as HTMLElement[]
            const tag = marks.find(m => m.textContent === '#todo') ?? null
            const label = lblText ? (marks.find(m => m.textContent === lblText) ?? null) : null
            if (!age || !bell || !tag) return null
            const rowRect = row.getBoundingClientRect()
            const ageRect = age.getBoundingClientRect()
            const bellRect = bell.getBoundingClientRect()
            const spanRect = span?.getBoundingClientRect() ?? null
            const tagRect = tag.getBoundingClientRect()
            const labelRect = label?.getBoundingClientRect() ?? null
            const hitAt = (r: DOMRect) =>
              r.width > 0 && r.height > 0 ? document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) : null
            const hitAge = hitAt(ageRect)
            const hitBell = hitAt(bellRect)
            const hitTag = hitAt(tagRect)
            const hitLabel = labelRect ? hitAt(labelRect) : null
            const afterRect = labelRect ?? bellRect
            return {
              ageStartsInRow:
                ageRect.left >= rowRect.left - 0.5 &&
                ageRect.left <= rowRect.left + 8 &&
                ageRect.right <= rowRect.right + 0.5 &&
                ageRect.top >= rowRect.top - 0.5 &&
                ageRect.bottom <= rowRect.bottom + 0.5 &&
                ageRect.width >= 24,
              ageTruncated: age.scrollWidth > age.clientWidth,
              ageTextOverflow: getComputedStyle(age).textOverflow,
              ageHasTooltip: (age.getAttribute('title') ?? '').includes('next wake'),
              ageTitleStartsWithLabel: (age.getAttribute('title') ?? '').split('\n')[0] === (age.textContent ?? ''),
              hitAgeSelf: !!hitAge && (hitAge === age || age.contains(hitAge)),
              bellText: bell.textContent ?? '',
              bellInRow:
                bellRect.left > ageRect.right &&
                bellRect.right <= rowRect.right + 0.5 &&
                bellRect.top >= rowRect.top - 0.5 &&
                bellRect.bottom <= rowRect.bottom + 0.5 &&
                bell.scrollWidth <= bell.clientWidth + 1,
              hitBellSelf: !!hitBell && (hitBell === bell || bell.contains(hitBell)),
              labelInRow: lblText
                ? !!label &&
                  !!labelRect &&
                  labelRect.left > bellRect.right &&
                  labelRect.right <= rowRect.right + 0.5 &&
                  labelRect.top >= rowRect.top - 0.5 &&
                  labelRect.bottom <= rowRect.bottom + 0.5
                : null,
              leadTextOverflow: lead ? getComputedStyle(lead).textOverflow : null,
              leadCut: lead ? lead.scrollWidth > lead.clientWidth : null,
              hitLabelSelf: lblText ? !!hitLabel && !!label && (hitLabel === label || label.contains(hitLabel)) : null,
              spanHasFollowingText: !!span && !!spanRect && spanRect.width > tagRect.width + 10 && span.scrollWidth > span.clientWidth,
              tagText: tag.textContent ?? '',
              tagInRow:
                tagRect.left > afterRect.right &&
                (!spanRect || tagRect.left >= spanRect.left - 0.5) &&
                tagRect.right <= rowRect.right + 0.5 &&
                tagRect.top >= rowRect.top - 0.5 &&
                tagRect.bottom <= rowRect.bottom + 0.5,
              hitTagSelf: !!hitTag && (hitTag === tag || tag.contains(hitTag)),
            }
          },
          [itemId, labelText] as const,
        )

      await page.setViewportSize({ width: 420, height: 800 })
      const ltrProjGeo = await measureLtrNarrow(ltrProjItemId, null)
      expect(ltrProjGeo, 'narrow 420 px LTR unnamed delegated project row keeps leading age with ellipsis, whole bell, and whole clickable #todo inside row').toEqual({
        ageStartsInRow: true,
        ageTruncated: true,
        ageTextOverflow: 'ellipsis',
        ageHasTooltip: true,
        ageTitleStartsWithLabel: true,
        hitAgeSelf: true,
        bellText: 'checkin',
        bellInRow: true,
        hitBellSelf: true,
        labelInRow: null,
        leadTextOverflow: null,
        leadCut: null,
        hitLabelSelf: null,
        spanHasFollowingText: true,
        tagText: '#todo',
        tagInRow: true,
        hitTagSelf: true,
      })
      await ltrProjRow.locator('mark', { hasText: /^#todo$/ }).click()
      await expect.poll(boxNow, { message: 'clicking #todo tag on narrow LTR unnamed project row sets MindBox to #todo', timeout: 5_000 }).toBe('#todo')
      await userSet(page, '')
      await expect.poll(boxNow, { timeout: 5_000 }).toBe('')

      const ltrNamedGeo = await measureLtrNarrow(ltrNamedItemId, ltrNamedLabel)
      expect(ltrNamedGeo, 'narrow 420 px LTR named delegated project row keeps leading age with ellipsis, whole bell, clickable name, and whole clickable #todo inside row').toEqual({
        ageStartsInRow: true,
        ageTruncated: true,
        ageTextOverflow: 'ellipsis',
        ageHasTooltip: true,
        ageTitleStartsWithLabel: true,
        hitAgeSelf: true,
        bellText: 'checkin',
        bellInRow: true,
        hitBellSelf: true,
        labelInRow: true,
        leadTextOverflow: 'ellipsis',
        leadCut: false,
        hitLabelSelf: true,
        spanHasFollowingText: true,
        tagText: '#todo',
        tagInRow: true,
        hitTagSelf: true,
      })
      await ltrNamedRow.locator('mark', { hasText: /^#todo$/ }).click()
      await expect.poll(boxNow, { message: 'clicking #todo tag on narrow LTR named project row sets MindBox to #todo', timeout: 5_000 }).toBe('#todo')
      await ltrNamedRow.locator('mark', { hasText: new RegExp(`^${ltrNamedLabel}$`) }).click()
      await expect.poll(boxNow, { message: 'clicking name tag on narrow LTR named project row sets MindBox to the item name', timeout: 5_000 }).toBe(ltrNamedLabel)
      await userSet(page, '')
      await expect.poll(boxNow, { timeout: 5_000 }).toBe('')

      const ltrChatGeo = await measureLtrNarrow(ltrChatItemId, ltrChatLabel)
      expect(ltrChatGeo, 'narrow 420 px LTR delegated chat-todo row cuts what stands before its tag and keeps the whole clickable #todo inside row').toEqual({
        ageStartsInRow: true,
        ageTruncated: true,
        ageTextOverflow: 'ellipsis',
        ageHasTooltip: true,
        ageTitleStartsWithLabel: true,
        hitAgeSelf: true,
        bellText: 'checkin',
        bellInRow: true,
        hitBellSelf: true,
        labelInRow: true,
        leadTextOverflow: 'ellipsis',
        leadCut: true,
        hitLabelSelf: true,
        spanHasFollowingText: true,
        tagText: '#todo',
        tagInRow: true,
        hitTagSelf: true,
      })
      await ltrChatRow.locator('mark', { hasText: /^#todo$/ }).click()
      await expect.poll(boxNow, { message: 'clicking #todo tag on narrow LTR chat-todo row sets MindBox to #todo', timeout: 5_000 }).toBe('#todo')
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 })
      await userSet(page, '')
      await page.evaluate(
        ids => {
          for (const id of ids) window._item('id:' + id, true)?.delete(false)
          delete (window as any).user
        },
        [ltrProjItemId, ltrNamedItemId, ltrChatItemId],
      )
      await expect.poll(() => page.evaluate(id => window._item('id:' + id, true) ?? null, ltrProjItemId), { timeout: 15_000 }).toBeNull()
      await expect.poll(() => page.evaluate(id => window._item('id:' + id, true) ?? null, ltrNamedItemId), { timeout: 15_000 }).toBeNull()
      await expect.poll(() => page.evaluate(id => window._item('id:' + id, true) ?? null, ltrChatItemId), { timeout: 15_000 }).toBeNull()
      await expect(ltrProjRow, 'temporary narrow LTR unnamed project row removed').toHaveCount(0, { timeout: 15_000 })
      await expect(ltrNamedRow, 'temporary narrow LTR named project row removed').toHaveCount(0, { timeout: 15_000 })
      await expect(ltrChatRow, 'temporary narrow LTR chat-todo row removed').toHaveCount(0, { timeout: 15_000 })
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
      const gr = g.getBoundingClientRect()
      const floor = document.querySelector('.key-buttons-bg > .key-buttons-bg-floor') as HTMLElement
      const fr = floor.getBoundingClientRect()
      return {
        cls: g.className,
        linedUp: Math.round(gr.left) === Math.round(r.left) && Math.round(gr.left) === 10,
        bottom: Math.round(window.innerHeight - gr.bottom),
        btnSizes: [...g.children].map(b => [Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]),
        floorShown: getComputedStyle(floor).display != 'none',
        floorBottom: Math.round(window.innerHeight - fr.bottom),
        floorHeight: Math.round(fr.height),
      }
    })
    expect(phoneLayout, 'phone second row lines up with 32 px reload button at left 10, bottom 50, with 32 px buttons and glass floor').toEqual({
      cls: 'key-buttons-guests floor touch',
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
      'phone second row places up/down first at left 10 with 18 px group gap and 330 px floor',
    ).toEqual([['up', 'down', 'history', 'agent', 'done', 'snooze', 'cancel', 'dnd'], [6, 18, 6, 6, 6, 6, 6], 10, 330])
    const lastMain = (await rowsNow()).filter((n): n is string => !!n).slice(-1)[0]!
    await userSet(page, lastMain)
    await expect.poll(() => phoneBoxes().then(b => b.visual.length), { timeout: 5_000 }).toBeGreaterThanOrEqual(6)
    const phoneMain = await phoneBoxes()
    expect([phoneMain.up, phoneMain.down], 'main row keeps up/down at the same phone boxes').toEqual([phoneP1.up, phoneP1.down])
    await page.locator('.key-buttons-guests > button[data-guest="down"]').tap({ timeout: 5_000 })
    await expect.poll(() => phoneBoxes().then(b => b.visual.includes('owner')), { message: 'tap on down steps from last main row to first delegated row', timeout: 5_000 }).toBe(true)
    const phoneDel = await phoneBoxes()
    const expectedDelFloor = 20 + phoneDel.visual.length * 32 + (phoneDel.visual.length - 1) * 6 + 12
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

    // Maximum 10-button selection on phone (belled saved todo + history + second window peer):
    // 10 buttons (406 px) exceed 390 px and 375 px viewports, so `dnd` drops first while all 9
    // released controls stay whole inside the viewport (368 px); with no row selected, `dnd` returns
    await page.evaluate(() => void window._create('#bl_phone_max\n#todo max selection phone check'))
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
      // With no row selected on 375 px phone, strip holds up, down, dnd, window (178 px) and dnd is visible again
      await userSet(page, '')
      await expect
        .poll(() => phoneMaxState().then(s => (s ? [s.visNames, s.hidNames, s.inside, s.floorWidth] : null)), {
          message: 'with no row selected on 375 px phone, dnd button returns beside global up/down',
          timeout: 10_000,
        })
        .toEqual([['up', 'down', 'dnd', 'window'], [], true, 178])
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

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await expect(page.locator('.todoer-widget').first(), 'main todoer widget visible').toBeVisible({ timeout: 10_000 })

    await page.evaluate(() => void window._create('#done completed items'))
    // tall non-todo fillers keep the document scrollable past headerTop even after MindBox clears
    for (const label of ['#el_pad1', '#el_pad2', '#el_pad3']) {
      await page.evaluate(t => void window._create(t), `${label}\n${tallBody(label)}`)
    }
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

// SHORTCUTS MENU (#shortcuts + #todoer): self-contained account verifying plain `?` in the window
// (no row, todo first row, reply row with bell), all five tab buttons (keeping the dialog open),
// box & item editor typing vs modifier-open and caret restoration on `?` and Escape, yielding to
// another dialog and to a capturing window listener, a second item's section (inactive & throwing tests), a hostile section rendered
// as text only (no elements/links/images/dialogs/requests/errors), and #shortcuts' own page.
test('shortcuts menu: now and reference views, box and editor contexts, caret return, second item, hostile text, and own page', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: false })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const browserDialogs: string[] = []
  const errors: string[] = []
  const hostileRequests: string[] = []
  page.on('dialog', dialog => {
    browserDialogs.push(`${dialog.type()}: ${dialog.message()}`)
    void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
  })
  page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(msg.text())))
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  page.on('request', req => {
    if (/hostile-shortcut|evil\.example/i.test(req.url())) hostileRequests.push(req.url())
  })
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, SHORTCUTS_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'agent/vault'), '/_install agent/vault').toBeNull()
    const saved = () =>
      expect
        .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 })
        .toBe(true)
    await saved()
    // ignore transient multi-item dependency-order errors from /_install todoer & agent/vault;
    // keep everything from /_install shortcuts onward (including reload and all test steps)
    errors.length = 0
    expect(await install(page, 'shortcuts'), '/_install shortcuts').toBeNull()
    await expect
      .poll(() => page.evaluate(() => typeof (window as any)._shortcuts_menu?.show), { message: 'controller stands after install without reload', timeout: 30_000 })
      .toBe('function')
    await saved()
    await page.reload()
    await loaded(page)
    expect(errors, 'no console errors or pageerrors during #shortcuts install and reload').toEqual([])
    await expect
      .poll(() => page.evaluate(() => typeof (window as any)._shortcuts_menu?.show), { message: 'controller stands after reload (_on_welcome)', timeout: 30_000 })
      .toBe('function')
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)

    // Create first todo and wait for todoer baselines so a reply chat created next gets its bell
    await page.evaluate(() => void window._create('#sm_one\n#todo first shortcuts todo'))
    await expect.poll(() => savedId(page, '#sm_one'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => page.locator('.todoer-widget').first().locator('.list-item-container').count(), { timeout: 30_000 }).toBe(1)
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
    // Create reply chat then second todo so the main list has [todo, reply (middle), todo]
    const SM_REPLY =
      "#sm_reply/0 #_chat #_agent/vault\n<<user>> hi\n<<agent('vault/default · run cd34ef56 · 1s')>>\n<!--inert-->\nShortcuts reply.\n<!--/inert-->"
    await page.evaluate(text => void window._create(text), SM_REPLY)
    await expect.poll(() => savedId(page, '#sm_reply/0'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => page.locator('.todoer-widget').first().locator('.list-item-container').count(), { timeout: 30_000 }).toBe(2)
    await page.evaluate(() => void window._create('#sm_two\n#todo second shortcuts todo'))
    await expect.poll(() => savedId(page, '#sm_two'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => page.locator('.todoer-widget').first().locator('.list-item-container').count(), { timeout: 30_000 }).toBe(3)
    await expect.poll(() => page.evaluate(() => ((window as any)._shortcuts?.todoer ?? []).length), { timeout: 30_000 }).toBe(20)

    const mainRows = () =>
      page.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !w._snoozed && !w._delegated)
        return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
      })
    expect(await mainRows(), 'main list order puts reply in the middle between two todos').toEqual(['#sm_two', '#sm_reply/0', '#sm_one'])

    const menu = page.locator('.modal .shortcuts-menu')
    const boxNow = () => page.evaluate(() => (window as any).MindBox.get())
    const unfocus = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    const TABS = ['now', 'window', 'box', 'editor', 'all']
    const shown = () =>
      page.evaluate(() => {
        const m = document.querySelector('.modal .shortcuts-menu') as HTMLElement | null
        if (!m || !m.closest('.background.visible') || getComputedStyle(m).visibility != 'visible') return null
        return {
          view: m.dataset.view,
          context: m.dataset.context,
          on: [...m.querySelectorAll('.tabs > button.on')].map(b => b.textContent),
          tabs: [...m.querySelectorAll('.tabs > button')].map(b => b.textContent),
          where: m.querySelector('.where')?.textContent ?? null,
          sections: [...m.querySelectorAll('.section')].map(s => [s.querySelector('.name')?.textContent, s.querySelectorAll('tr').length]),
          none: m.querySelector('.none')?.textContent ?? null,
        }
      })
    const rowsShown = () => page.evaluate(() => [...document.querySelectorAll('.modal .shortcuts-menu tr')].map(tr => (tr as HTMLElement).innerText))

    // 1. Plain ? in window with no row selected: opens on now with j and k alone
    await userSet(page, '')
    await unfocus()
    await page.keyboard.press('Shift+Slash')
    await expect(menu, 'plain ? in window opens shortcuts menu').toBeVisible({ timeout: 5_000 })
    expect(await shown(), 'now view in window with no row selected').toEqual({
      view: 'now',
      context: 'window',
      on: ['now'],
      tabs: TABS,
      where: 'what the keys do right now, in the window',
      sections: [['todoer', 3]],
      none: null,
    })
    expect(await rowsShown(), 'no row selected: j, k, and z without conditions').toEqual([
      'j\tthe first row',
      'k\tthe last row',
      'z\tturn on do not disturb',
    ])

    // 2. Every tab button switches view and keeps the menu open (stopPropagation)
    await menu.locator('.tabs > button', { hasText: 'window' }).click()
    await expect
      .poll(() => shown().then(s => s && [s.view, s.on, s.where, s.sections]), { message: 'window tab switches view and keeps menu open', timeout: 5_000 })
      .toEqual(['window', ['window'], null, [['todoer', 20]]])
    const windowRows = await rowsShown()
    expect(windowRows[0], 'reference view includes condition in brackets').toBe(
      'j\tthe next row (a row is selected: through every list on the page, round and round)',
    )
    expect(windowRows, 'reference view lists h show/hide last change entries with their conditions').toEqual(
      expect.arrayContaining([
        'h\tshow last change (a saved item is selected, and last change is off)',
        'h\thide last change (a saved item is selected, and last change is on)',
      ]),
    )
    expect(windowRows.slice(-2), 'reference view lists role-agnostic w entries').toEqual([
      'w\tlink with the other window (another window of the app is open, and this window is not linked)',
      'w\tunlink from the other window (this window is linked with the other window)',
    ])

    await menu.locator('.tabs > button', { hasText: 'box' }).click()
    await expect
      .poll(() => shown().then(s => s && [s.view, s.on, s.sections, s.none]), { message: 'box tab switches view and keeps menu open', timeout: 5_000 })
      .toEqual(['box', ['box'], [], 'no item has added a shortcut for this context'])

    await menu.locator('.tabs > button', { hasText: 'editor' }).click()
    await expect
      .poll(() => shown().then(s => s && [s.view, s.on, s.sections, s.none]), { message: 'editor tab switches view and keeps menu open', timeout: 5_000 })
      .toEqual(['editor', ['editor'], [], 'no item has added a shortcut for this context'])

    await menu.locator('.tabs > button', { hasText: 'all' }).click()
    await expect
      .poll(() => shown().then(s => s && [s.view, s.on, s.sections]), { message: 'all tab switches view and keeps menu open', timeout: 5_000 })
      .toEqual(['all', ['all'], [['todoer', 20]]])

    await menu.locator('.tabs > button', { hasText: 'now' }).click()
    await expect
      .poll(() => shown().then(s => s && [s.view, s.on, s.where, s.sections]), { message: 'now tab returns to now view and keeps menu open', timeout: 5_000 })
      .toEqual(['now', ['now'], 'what the keys do right now, in the window', [['todoer', 3]]])

    // Escape closes it; ? opens and closes it again
    await page.keyboard.press('Escape')
    await expect(menu, 'Escape closes shortcuts menu').toBeHidden({ timeout: 5_000 })
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Shift+Slash')
    await expect(menu, 'same key closes shortcuts menu').toBeHidden({ timeout: 5_000 })

    // 3. First todo row selected: both j and k (cycling), plus its button keys (a, d, s, x, h)
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b.trim()), { timeout: 5_000 }).toBe('#sm_two')
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect(await rowsShown(), 'first todo row selected: j, k (cycling), a, d, s, x, h, z').toEqual([
      'j\tthe next row',
      'k\tthe previous row',
      'a\tdelegate to the agent',
      'd\tdone',
      's\tsnooze',
      'x\tdelete, after a question',
      'h\tshow last change',
      'z\tturn on do not disturb',
    ])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 4. Reply row in the middle (with bell): j, k, b, and h
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b.trim()), { timeout: 5_000 }).toBe('#sm_reply/0')
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect(await rowsShown(), 'reply row in middle with bell: j, k, b, h, z').toEqual([
      'j\tthe next row',
      'k\tthe previous row',
      'b\tclear the bell',
      'h\tshow last change',
      'z\tturn on do not disturb',
    ])
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 4b. Last row of the main list selected: j is listed (it wraps round to the first row)
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b.trim()), { message: 'j moves from middle reply to last row #sm_one', timeout: 5_000 }).toBe('#sm_one')
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect(await rowsShown(), 'last row of main list lists j (wraps round) along with k, bins, h, and z').toEqual([
      'j\tthe next row',
      'k\tthe previous row',
      'a\tdelegate to the agent',
      'd\tdone',
      's\tsnooze',
      'x\tdelete, after a question',
      'h\tshow last change',
      'z\tturn on do not disturb',
    ])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b.trim()), { message: 'j on last row wraps round to first row #sm_two', timeout: 5_000 }).toBe('#sm_two')

    // 4c. Held order save (resume hold): walking unstored rows with j (including a pinned-item
    //     force_render between j presses) keeps their drawn order instead of jumping on soft-touch
    await page.evaluate(() => {
      const store = (window._item('#todoer') as any).store
      store.last_tick = Date.now()
      store.hold_until = Date.now() + 5 * 60_000
    })
    try {
      await page.evaluate(() => void window._create('#sm_hold_a\n#todo held order todo a'))
      await expect.poll(() => savedId(page, '#sm_hold_a'), { timeout: 30_000 }).toBeTruthy()
      await page.evaluate(() => void window._create('#sm_hold_b\n#todo held order todo b'))
      await expect.poll(() => savedId(page, '#sm_hold_b'), { timeout: 30_000 }).toBeTruthy()
      await expect.poll(() => mainRows(), { message: 'held unstored todos appear at top of main list', timeout: 15_000 }).toEqual([
        '#sm_hold_b',
        '#sm_hold_a',
        '#sm_two',
        '#sm_reply/0',
        '#sm_one',
      ])
      await userSet(page, '')
      await unfocus()
      await page.keyboard.press('j')
      await expect.poll(() => boxNow().then(b => b.trim()), { message: 'j selects first unstored row #sm_hold_b', timeout: 5_000 }).toBe('#sm_hold_b')
      await page.keyboard.press('j')
      await expect.poll(() => boxNow().then(b => b.trim()), { message: 'j moves to second unstored row #sm_hold_a', timeout: 5_000 }).toBe('#sm_hold_a')
      await expect
        .poll(() => page.locator('.todoer-widget .list-item-container.selected').first().getAttribute('data-id'), { timeout: 5_000 })
        .toBe(await page.evaluate(() => window._item('#sm_hold_a', true)?.id ?? null))
      const beforePinVer = await page.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !w._snoozed && !w._delegated) as any
        const list = main.querySelector('.list') as any
        list.__sr1_old = true
        const pinId = main.closest('.container[data-item-id]')!.getAttribute('data-item-id')!
        const pinItem = window._item(pinId) as any
        const savedOrder: string[] = (pinItem._global_store?._todoer?.['#todo'] ?? '').split(',').filter(Boolean)
        const holdIds: (string | null)[] = ['#sm_hold_a', '#sm_hold_b'].map(name => (window._item(name, true) as any)?.saved_id ?? null)
        const storedHeld = holdIds.filter((id): id is string => !!id && savedOrder.includes(id))
        const ver = document.getElementById('item-' + pinId)?.firstElementChild?.getAttribute('_version') ?? ''
        pinItem.invalidate_elem_cache({ force_render: true, render_delay: 0 })
        return { pinId, ver, bothSaved: holdIds.every(Boolean), storedHeld }
      })
      expect([beforePinVer.bothSaved, beforePinVer.storedHeld], 'both held rows have saved ids and are absent from pinned item saved order at invalidation').toEqual([
        true,
        [],
      ])
      await expect
        .poll(
          () =>
            page.evaluate(
              ([pinId, ver]) => {
                const main = [...document.querySelectorAll('.todoer-widget')].find((w: any) => !w.closest('#cache-div') && !w._snoozed && !w._delegated) as any
                const list = main?.querySelector('.list') as any
                const curVer = document.getElementById('item-' + pinId)?.firstElementChild?.getAttribute('_version') ?? ''
                return !!list && !list.__sr1_old && curVer !== ver && list.querySelectorAll('.list-item-container[data-id]').length === 5
              },
              [beforePinVer.pinId, beforePinVer.ver] as const,
            ),
          { message: 'pinned item force_render rebuilds list DOM', timeout: 15_000 },
        )
        .toBe(true)
      expect(await mainRows(), 'unstored rows keep drawn order after select soft-touch and force_render').toEqual([
        '#sm_hold_b',
        '#sm_hold_a',
        '#sm_two',
        '#sm_reply/0',
        '#sm_one',
      ])
      await page.keyboard.press('j')
      await expect.poll(() => boxNow().then(b => b.trim()), { message: 'j moves past second unstored row #sm_hold_a to #sm_two', timeout: 5_000 }).toBe('#sm_two')
    } finally {
      await page.evaluate(() => {
        const store = (window._item('#todoer', true) as any)?.store
        if (store) delete store.hold_until
        for (const name of ['#sm_hold_b', '#sm_hold_a']) (window._item(name, true) as any)?.delete(false)
      })
      await expect.poll(() => mainRows(), { message: 'main list returns to three shortcuts rows', timeout: 15_000 }).toEqual([
        '#sm_two',
        '#sm_reply/0',
        '#sm_one',
      ])
    }

    // 5. In the box: plain ? types its character; Ctrl+? opens on box's now; both ? and Escape restore focus and caret
    await userSet(page, '')
    await focusMindbox(page)
    await page.keyboard.type('what?')
    await page.waitForTimeout(200)
    expect([await boxNow(), await menu.isVisible()], 'plain ? in box types character without opening menu').toEqual(['what?', false])
    await page.evaluate(() => {
      const box = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      box.setSelectionRange(2, 2)
    })
    await page.keyboard.press('Control+Shift+Slash')
    await expect(menu, 'Ctrl+? opens menu from box').toBeVisible({ timeout: 5_000 })
    expect(
      await shown().then(s => s && [s.view, s.context, s.where, s.sections, s.none]),
      'box now view shows box context and empty now notice',
    ).toEqual(['now', 'box', 'what the keys do right now, in the box', [], 'no shortcut of an item does anything here right now'])
    expect(await boxNow(), 'Ctrl+? leaves box text untouched').toBe('what?')
    // let Modal.svelte's open-time {#if _visible}<script>setTimeout(blur)</script> finish before synchronous close
    await page.evaluate(() => new Promise(r => setTimeout(r, 0)))
    await page.keyboard.press('Shift+Slash')
    await expect(menu, '? closes menu opened from box').toBeHidden({ timeout: 5_000 })
    const boxCaret = () =>
      page.evaluate(() => {
        const el = document.activeElement as HTMLTextAreaElement | null
        const field = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        return [el?.id ?? null, field.value, el?.selectionStart ?? -1, el?.selectionEnd ?? -1]
      })
    expect(await boxCaret(), 'closing with ? restores box focus and caret').toEqual(['textarea-mindbox', 'what?', 2, 2])
    await page.keyboard.press('Control+Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Escape')
    await expect(menu, 'Escape closes menu opened from box').toBeHidden({ timeout: 5_000 })
    expect(await boxCaret(), 'closing with Escape restores box focus and caret').toEqual(['textarea-mindbox', 'what?', 2, 2])

    // 5b. Selection-dependent box entry + keyboard-only view switches/scroll + opening snapshot + selection return + held close key
    await page.evaluate(() => {
      const added = ((window as any)._shortcuts ??= {})
      added.steer_probe = [
        {
          keys: 'q',
          does: 'acts on the selection of the box',
          context: 'box',
          active: () => ((f: any) => f?.id == 'textarea-mindbox' && f.selectionStart != f.selectionEnd)(document.activeElement),
        },
        ...Array.from({ length: 60 }, (_, i) => ({ keys: `w${i}`, does: `window scroll key ${i}`, context: 'window' })),
      ]
    })
    await userSet(page, '')
    await unfocus()
    await focusMindbox(page)
    await page.keyboard.type('hello world')
    await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).setSelectionRange(6, 11))
    await page.keyboard.press('Control+Shift+Slash')
    await expect(menu, 'Ctrl+? with box selection opens menu').toBeVisible({ timeout: 5_000 })
    expect(
      [await menu.getAttribute('data-view'), await menu.getAttribute('data-context'), (await rowsShown()).includes('q\tacts on the selection of the box')],
      'selection-dependent box entry is listed on open',
    ).toEqual(['now', 'box', true])
    // Reach a reference view, scroll a long list, wrap round, and return to now using KEYS ONLY
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => shown().then(s => s?.view), { message: 'ArrowRight switches to window view', timeout: 5_000 }).toBe('window')
    await page.keyboard.press('ArrowDown')
    const scrollAfterDown = await menu.evaluate(e => [Math.round(e.scrollTop), e.scrollHeight, e.clientHeight])
    expect(scrollAfterDown[0], 'ArrowDown moves long shortcuts list').toBeGreaterThan(0)
    expect(scrollAfterDown[1], 'long section overflows menu box').toBeGreaterThan(scrollAfterDown[2])
    await page.keyboard.press('PageDown')
    const scrollAfterPage = await menu.evaluate(e => Math.round(e.scrollTop))
    expect(scrollAfterPage, 'PageDown moves further down').toBeGreaterThan(scrollAfterDown[0])
    await page.keyboard.press('End')
    const scrollAtEnd = await menu.evaluate(e => [Math.round(e.scrollTop), e.scrollHeight - e.clientHeight])
    expect(scrollAtEnd[0], 'End scrolls to bottom of list').toBeGreaterThanOrEqual(scrollAtEnd[1] - 2)
    await page.keyboard.press('Home')
    expect(await menu.evaluate(e => Math.round(e.scrollTop)), 'Home returns to top of list').toBe(0)
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => shown().then(s => s?.view), { message: 'ArrowLeft returns to now', timeout: 5_000 }).toBe('now')
    expect((await rowsShown()).includes('q\tacts on the selection of the box'), 'opening snapshot keeps selection-dependent entry back on now').toBe(true)
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => shown().then(s => s?.view), { message: 'ArrowLeft wraps round to all', timeout: 5_000 }).toBe('all')
    await page.keyboard.press('Tab')
    await expect.poll(() => shown().then(s => s?.view), { message: 'Tab wraps round to now', timeout: 5_000 }).toBe('now')
    await page.keyboard.press('Shift+Tab')
    await expect.poll(() => shown().then(s => s?.view), { message: 'Shift+Tab wraps back to all', timeout: 5_000 }).toBe('all')
    await page.keyboard.press('Tab')
    await expect.poll(() => shown().then(s => s?.view), { message: 'Tab returns to now again', timeout: 5_000 }).toBe('now')
    expect((await rowsShown()).includes('q\tacts on the selection of the box'), 'selection-dependent entry still listed after Tab round-trip').toBe(true)
    await page.evaluate(() => new Promise(r => setTimeout(r, 0)))
    await page.keyboard.press('Shift+Slash')
    await expect(menu, '? closes menu after keyboard navigation').toBeHidden({ timeout: 5_000 })
    expect(await boxCaret(), 'closing after keyboard navigation restores box selection untouched').toEqual(['textarea-mindbox', 'hello world', 6, 11])

    // 5c. Held close key in a field: repeats (both with Shift held and after Shift is let go first) do not type into box or replace selection; fresh press types
    await page.keyboard.press('Control+Shift+Slash')
    await expect(menu, 'Ctrl+? reopens menu from box selection').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => new Promise(r => setTimeout(r, 0)))
    await page.keyboard.down('?')
    for (let i = 0; i < 4; i++) await page.keyboard.down('?') // Playwright dispatches repeat=true while key is held
    await page.keyboard.up('?')
    await expect(menu, 'held plain ? closes menu').toBeHidden({ timeout: 5_000 })
    await page.waitForTimeout(150)
    expect(await boxCaret(), 'held ? repeats do not type into box or replace selection').toEqual(['textarea-mindbox', 'hello world', 6, 11])

    // Shift let go before Slash while Slash is still held: repeats now carry '/' without Shift and must still be swallowed
    await page.keyboard.press('Control+Shift+Slash')
    await expect(menu, 'Ctrl+? reopens menu for Shift-up-first hold check').toBeVisible({ timeout: 5_000 })
    await page.evaluate(() => new Promise(r => setTimeout(r, 0)))
    await page.keyboard.down('Shift')
    await page.keyboard.down('Slash')
    await page.keyboard.up('Shift')
    for (let i = 0; i < 3; i++) await page.keyboard.down('Slash') // repeat=true with key='/' and shiftKey=false
    await page.keyboard.up('Slash')
    await expect(menu, 'Shift+Slash closes menu when Shift releases before Slash repeats').toBeHidden({ timeout: 5_000 })
    await page.waitForTimeout(150)
    expect(await boxCaret(), 'Slash repeats after releasing Shift do not type or replace selection').toEqual([
      'textarea-mindbox',
      'hello world',
      6,
      11,
    ])
    await page.keyboard.press('Slash')
    await page.waitForTimeout(150)
    expect([await menu.isVisible(), await boxCaret()], 'fresh Slash after release types into box and replaces selection').toEqual([
      false,
      ['textarea-mindbox', 'hello /', 7, 7],
    ])
    await page.keyboard.press('?')
    await page.waitForTimeout(150)
    expect([await menu.isVisible(), await boxCaret()], 'fresh plain ? after release also types into box').toEqual([
      false,
      ['textarea-mindbox', 'hello /?', 8, 8],
    ])
    // Take back the temporary probe section by writing an empty list
    await page.evaluate(() => {
      ;(window as any)._shortcuts.steer_probe = []
    })

    // 6. In an item's editor: plain ? types its character; Ctrl+? and Alt+? open on editor's now; both ? and Escape restore caret
    await userSet(page, '#sm_one')
    await expect(page.locator('.container.target')).toBeVisible({ timeout: 5_000 })
    await unfocus()
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName), { timeout: 5_000 }).not.toBe('TEXTAREA')
    await page.keyboard.press('Enter')
    const editor = page.locator('.super-container .container.editing textarea').first()
    await expect(editor).toBeVisible({ timeout: 5_000 })
    await editor.focus()
    const beforeEd = await editor.inputValue()
    await editor.evaluate(el => {
      const ta = el as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
    await page.keyboard.type('?')
    await page.waitForTimeout(200)
    expect([await editor.inputValue(), await menu.isVisible()], 'plain ? in editor types character without opening menu').toEqual([beforeEd + '?', false])
    await page.keyboard.press('Backspace')
    await expect.poll(() => editor.inputValue(), { timeout: 5_000 }).toBe(beforeEd)
    const editorId = await editor.evaluate(el => {
      const ta = el as HTMLTextAreaElement
      ta.setSelectionRange(3, 3)
      return ta.id
    })
    await page.keyboard.press('Control+Shift+Slash')
    await expect(menu, 'Ctrl+? opens menu from item editor').toBeVisible({ timeout: 5_000 })
    expect(
      await shown().then(s => s && [s.view, s.context, s.where, s.sections, s.none]),
      'editor now view shows editor context',
    ).toEqual(['now', 'editor', "what the keys do right now, in an item's editor", [], 'no shortcut of an item does anything here right now'])
    await page.evaluate(() => new Promise(r => setTimeout(r, 0)))
    await page.keyboard.press('Shift+Slash')
    await expect(menu, '? closes menu opened from editor').toBeHidden({ timeout: 5_000 })
    expect(
      await page.evaluate(() => {
        const el = document.activeElement as HTMLTextAreaElement | null
        return [el?.id ?? null, el?.selectionStart ?? -1, el?.selectionEnd ?? -1]
      }),
      'closing with ? restores editor focus and caret',
    ).toEqual([editorId, 3, 3])
    await page.keyboard.press('Alt+Shift+Slash')
    await expect(menu, 'Alt+? opens menu from item editor').toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Escape')
    await expect(menu, 'Escape closes menu opened from editor').toBeHidden({ timeout: 5_000 })
    expect(
      await page.evaluate(() => {
        const el = document.activeElement as HTMLTextAreaElement | null
        return [el?.id ?? null, el?.selectionStart ?? -1, el?.selectionEnd ?? -1]
      }),
      'closing with Escape restores editor focus and caret',
    ).toEqual([editorId, 3, 3])
    await page.keyboard.press('Escape') // cancel unmodified edit
    await expect(editor).toBeHidden({ timeout: 5_000 })

    // 6b. Todoer dirty unfocused editor: hides x, d, a while draft stands, restores them after draft is discarded
    await userSet(page, '#sm_two')
    await expect(page.locator('.container.target')).toBeVisible({ timeout: 5_000 })
    await unfocus()
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName), { timeout: 5_000 }).not.toBe('TEXTAREA')
    await page.keyboard.press('Enter')
    const dirtyEditor = page.locator('.super-container .container.editing textarea').first()
    await expect(dirtyEditor).toBeVisible({ timeout: 5_000 })
    await expect(dirtyEditor).toBeFocused({ timeout: 5_000 })
    await dirtyEditor.evaluate(el => {
      const ta = el as HTMLTextAreaElement
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
    await page.keyboard.type(' unsaved')
    // the focus is taken from the editor, and taken again until it stays away over the page's
    // update: a layout that ran while the editor had the focus gives its field the focus AGAIN
    // after that update (index.svelte, the layout's `update_dom().then`), which put the opening
    // key, or Escape, into the editor under the menu
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            ;(document.activeElement as HTMLElement | null)?.blur?.()
            await (window as any)._update_dom()
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
            return document.activeElement?.tagName ?? null
          }),
        { timeout: 5_000 },
      )
      .not.toBe('TEXTAREA')
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect(await rowsShown(), 'dirty unfocused todo editor hides a, d, x and keeps j, k, s, h, and z').toEqual([
      'j\tthe next row',
      'k\tthe previous row',
      's\tsnooze',
      'h\tshow last change',
      'z\tturn on do not disturb',
    ])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })
    // Discard the draft and verify a, d, x return
    await dirtyEditor.focus()
    await page.keyboard.press('Escape')
    const discardBtn = page.locator('.modal .button.confirm', { hasText: 'Discard' })
    await expect(discardBtn, 'Escape on dirty edit asks to discard').toBeVisible({ timeout: 5_000 })
    await discardBtn.click()
    await expect(dirtyEditor, 'discarded editor closes').toBeHidden({ timeout: 5_000 })
    await unfocus()
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect(await rowsShown(), 'after discarding draft, todoer lists a, d, x again').toEqual([
      'j\tthe next row',
      'k\tthe previous row',
      'a\tdelegate to the agent',
      'd\tdone',
      's\tsnooze',
      'x\tdelete, after a question',
      'h\tshow last change',
      'z\tturn on do not disturb',
    ])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 6c. Snoozed todo selected whose list is NOT on the page: opens on a, d, s (unsnooze), x and
    //     the two no-row walk entries (j first row, k last row); j jumps to the first row
    await userSet(page, '#sm_one')
    await expect.poll(() => boxNow().then(b => b.trim()), { timeout: 5_000 }).toBe('#sm_one')
    await unfocus()
    await page.keyboard.press('s')
    await expect(page.locator('.snooze-modal'), 's opens snooze modal for #sm_one').toBeVisible({ timeout: 5_000 })
    await page.locator('.snooze-modal .button', { hasText: /^3h$/ }).click()
    await expect(page.locator('.snooze-modal')).toBeHidden({ timeout: 5_000 })
    await expect.poll(() => mainRows().then(r => !r.includes('#sm_one')), { message: 'snoozed #sm_one leaves main list', timeout: 15_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    await userSet(page, '#sm_one')
    await expect.poll(() => boxNow().then(b => b.trim()), { timeout: 5_000 }).toBe('#sm_one')
    await unfocus()
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect(await rowsShown(), 'off-list snoozed todo opens menu on walk first/last and a, d, s (unsnooze), x, h, z').toEqual([
      'j\tthe first row',
      'k\tthe last row',
      'a\tdelegate to the agent',
      'd\tdone',
      's\tunsnooze',
      'x\tdelete, after a question',
      'h\tshow last change',
      'z\tturn on do not disturb',
    ])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })
    await page.keyboard.press('j')
    await expect.poll(() => boxNow().then(b => b.trim()), { message: 'j from off-list snoozed todo selects first row of walk', timeout: 5_000 }).toBe('#sm_two')

    // 7. Another dialog keeps the key
    await unfocus()
    await page.evaluate(() => void (window as any)._modal('other dialog keeps keys'))
    await expect(page.locator('.modal', { hasText: 'other dialog keeps keys' })).toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Shift+Slash')
    await page.waitForTimeout(200)
    expect([await menu.isVisible(), await page.locator('.modal', { hasText: 'other dialog keeps keys' }).isVisible()], 'other dialog keeps ? and menu stays hidden').toEqual([false, true])
    await page.evaluate(() => (window as any)._modal_close())
    await expect(page.locator('.modal', { hasText: 'other dialog keeps keys' })).toBeHidden({ timeout: 5_000 })

    // 7b. A capturing window listener added after the menu keeps ?: menu stays closed until removed
    await unfocus()
    await page.evaluate(() => {
      const state = {
        count: 0,
        fn(e: KeyboardEvent) {
          e.stopImmediatePropagation()
          if (e.key == '?' || (e.code == 'Slash' && e.shiftKey)) state.count++
        },
      }
      ;(window as any).__gk1_win_capture = state
      window.addEventListener('keydown', state.fn, true)
    })
    try {
      await page.keyboard.press('Shift+Slash')
      await page.evaluate(async () => {
        await (window as any)._update_dom()
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
      })
      expect(
        [await page.evaluate(() => (window as any).__gk1_win_capture.count), await menu.isVisible()],
        'window capture listener added after menu receives ? and keeps menu closed',
      ).toEqual([1, false])
    } finally {
      await page.evaluate(() => {
        const state = (window as any).__gk1_win_capture
        if (state) window.removeEventListener('keydown', state.fn, true)
        delete (window as any).__gk1_win_capture
      })
    }
    await page.keyboard.press('Shift+Slash')
    await expect(menu, 'after removing window capture listener, ? opens shortcuts menu').toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 8. A second item adds a section with active, inactive, and throwing entries (plus a box/editor entry)
    const EXTRA_ITEM = [
      '#sm_extra #_welcome',
      '```js_removed',
      'function _on_item_change(id) {',
      '  if (id != _this.id) return',
      "  ;(window._shortcuts ??= {})['extra item'] = [",
      "    { keys: 'g', does: 'go now', when: 'ready', active: () => true },",
      "    { keys: 'n', does: 'says no', when: 'inactive now', active: () => false },",
      "    { keys: 'e', does: 'throws now', when: 'broken test', active: () => { throw new Error('extra gone') } },",
      "    { keys: 'c', does: 'field helper', when: 'in a field', context: ['box', 'editor'] },",
      '  ]',
      '}',
      '```',
    ].join('\n')
    await page.evaluate(text => void window._create(text), EXTRA_ITEM)
    await expect.poll(() => savedId(page, '#sm_extra'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => page.evaluate(() => ((window as any)._shortcuts?.['extra item'] ?? []).length), { timeout: 15_000 }).toBe(4)

    await userSet(page, '')
    await unfocus()
    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    expect((await shown())?.sections, 'now in window includes second item active entry alone (skips no and throws)').toEqual([
      ['todoer', 3],
      ['extra item', 1],
    ])
    expect(await rowsShown(), 'second item active entry shown without condition').toEqual([
      'j\tthe first row',
      'k\tthe last row',
      'z\tturn on do not disturb',
      'g\tgo now',
    ])
    await menu.locator('.tabs > button', { hasText: 'window' }).click()
    await expect.poll(() => shown().then(s => s?.sections), { timeout: 5_000 }).toEqual([
      ['todoer', 20],
      ['extra item', 3],
    ])
    await menu.locator('.tabs > button', { hasText: 'box' }).click()
    await expect.poll(() => shown().then(s => s?.sections), { timeout: 5_000 }).toEqual([['extra item', 1]])
    expect(await rowsShown(), 'box reference view shows second item field entry with condition').toEqual(['c\tfield helper (in a field)'])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 9. Hostile section written from the page: text only (no elements, links, images, dialogs, requests, or errors)
    const hostileBeforeDialogs = browserDialogs.length
    const hostileBeforeRequests = hostileRequests.length
    const hostilePayloads = await page.evaluate(() => {
      const dblLt = '<'.repeat(2)
      const list = [
        '<img src="http://127.0.0.1:3100/hostile-shortcut-1.png" onerror="alert(\'xss-img\')">',
        '<div onmouseover="alert(\'xss-div\')">hover</div>',
        "<script>alert('xss-script')</script>",
        '[click](https://evil.example/link)',
        '![pic](http://127.0.0.1:3100/hostile-shortcut-2.png)',
        `${dblLt}alert(1)>>`,
        '#hostile_tag',
        '"double" & \'single\'',
        'line1\n\n# heading\n![pic3](http://127.0.0.1:3100/hostile-shortcut-3.png)\n[link2](https://evil.example/l2)\n<script>alert("xss-nl")</script>',
      ]
      const name = list.join(' | ')
      ;((window as any)._shortcuts ??= {})[name] = list.map((p, i) => ({
        keys: p,
        does: `d${i}: ${p}`,
        when: `w${i}: ${p}`,
        active: () => true,
      }))
      return list
    })

    await page.keyboard.press('Shift+Slash')
    await expect(menu).toBeVisible({ timeout: 5_000 })
    const inspectModalDom = () =>
      page.evaluate(() => {
        const modal = document.querySelector('.modal')!
        const allTags = new Set<string>()
        for (const el of modal.querySelectorAll('*')) allTags.add(el.tagName.toLowerCase())
        const hostileSection = [...modal.querySelectorAll('.shortcuts-menu .section')].find(s =>
          (s.querySelector('.name')?.textContent ?? '').includes('hostile-shortcut-1.png'),
        ) as HTMLElement | undefined
        const sectionTags: Record<string, number> = {}
        if (hostileSection) {
          for (const el of hostileSection.querySelectorAll('*')) {
            const t = el.tagName.toLowerCase()
            sectionTags[t] = (sectionTags[t] ?? 0) + 1
          }
        }
        return {
          links: modal.querySelectorAll('a').length,
          images: modal.querySelectorAll('img').length,
          scripts: modal.querySelectorAll('script').length,
          extraTags: [...allTags].filter(t => !['div', 'button', 'table', 'tbody', 'tr', 'td', 'span'].includes(t)),
          sectionTags,
          sectionText: hostileSection?.innerText ?? '',
        }
      })

    const domNow = await inspectModalDom()
    expect(
      [domNow.links, domNow.images, domNow.scripts, domNow.extraTags, domNow.sectionTags],
      'hostile section on now adds no link, image, script, or foreign element',
    ).toEqual([0, 0, 0, [], { div: 1, table: 1, tbody: 1, tr: 9, td: 18 }])
    // Switch to all so hostile `when` strings are also rendered
    await menu.locator('.tabs > button', { hasText: 'all' }).click()
    await expect.poll(() => shown().then(s => s?.view), { timeout: 5_000 }).toBe('all')
    const domAll = await inspectModalDom()
    // Structure checked strictly inside the hostile section itself (1 .name div, 1 table/tbody, 9 tr, 18 td, 9 .when span)
    expect(
      [domAll.links, domAll.images, domAll.scripts, domAll.extraTags, domAll.sectionTags],
      'hostile section on all adds no link, image, script, or foreign element and keeps exact section structure',
    ).toEqual([0, 0, 0, [], { div: 1, table: 1, tbody: 1, tr: 9, td: 18, span: 9 }])
    for (const p of hostilePayloads) {
      const normalized = p.replace(/\s+/g, ' ')
      expect(domAll.sectionText, `hostile payload rendered as literal text: ${normalized}`).toContain(normalized)
    }
    expect(browserDialogs.slice(hostileBeforeDialogs), 'no browser dialog opened by hostile payloads').toEqual([])
    expect(hostileRequests.slice(hostileBeforeRequests), 'no network request left for hostile image URLs').toEqual([])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 9b. Second item named #shortcuts: watch retires controller within its 15 s look and restores it once alone again
    const tRetire0 = Date.now()
    await page.evaluate(() => void window._create('#shortcuts a second item under the name'))
    await expect
      .poll(() => page.evaluate(() => typeof (window as any)._shortcuts_menu), { message: 'watch retires controller while two items carry #shortcuts', timeout: 25_000, intervals: [500] })
      .toBe('undefined')
    const retireMs = Date.now() - tRetire0
    await unfocus()
    await page.keyboard.press('Shift+Slash')
    await page.waitForTimeout(200)
    expect(await menu.isVisible(), '? does nothing while two #shortcuts items exist').toBe(false)
    const tRecover0 = Date.now()
    await page.evaluate(() => {
      const second = (window.__items as any[]).find(item => item.text.startsWith('#shortcuts a second item'))
      ;(window._item('id:' + second.id, true) as any).delete(false)
    })
    await expect
      .poll(() => page.evaluate(() => typeof (window as any)._shortcuts_menu?.show), { message: 'watch restores controller once #shortcuts is alone again', timeout: 25_000, intervals: [500] })
      .toBe('function')
    const recoverMs = Date.now() - tRecover0
    console.log(`SHORTCUTS_WATCH_MS: retire=${retireMs} recover=${recoverMs}`)
    await unfocus()
    await page.keyboard.press('Shift+Slash')
    await expect(menu, '? opens menu again after duplicate #shortcuts is removed').toBeVisible({ timeout: 5_000 })
    expect(await menu.getAttribute('data-view'), 'restored menu opens on now').toBe('now')
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden({ timeout: 5_000 })

    // 10. #shortcuts' own page: text drawn, code not shown, no missing tags
    await userSet(page, '#shortcuts')
    await expect(page.locator('.container.target')).toBeVisible({ timeout: 5_000 })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const t = window._item('#shortcuts', true) as any
            const text = t?.elem?.innerText ?? ''
            return {
              drawn: text.length > 200 && text.includes('shows the keyboard shortcuts'),
              codeShown: /_shortcuts_create|function _shortcuts|_SHORTCUTS_CSS/.test(text),
              missing: t?.missingTags ?? [],
            }
          }),
        { message: "#shortcuts' own page draws its text without its code or missing tags", timeout: 5_000 },
      )
      .toEqual({ drawn: true, codeShown: false, missing: [] })

    expect(errors, 'no console errors or pageerrors on shortcuts menu row').toEqual([])
  } finally {
    await context.close()
  }
})

// TWO WINDOWS, ONE SELECTION: two pages of one account in one browser context linked with `w`
// (or the two-panes button) with fluid, role-agnostic behavior. Covers the button's two looks
// (dim plain when unlinked, whole-lit cyan in both windows when linked), `window._shortcuts.todoer`
// entries for `w`, linking and unlinking from either window, row clicks staying put and showing in
// the other window from EITHER window, busy partner with two quick selections, busy page longer
// than the hold, twelve quick `j` presses keeping the row in view with zero console errors,
// item-itself selections syncing mounted rows by the row-stay rule (unlisted items and children
// stay local, new todos sync once their row renders), wheel-ended holds, `d` sending the next row,
// closing the other window, and reload.
test('two windows keep one selection with w: fluid roles hold scroll on row clicks in either window, sync listed items and actions, and persist across reload', async ({ browser }) => {
  const N = 24 // rows taller than the 600 px viewport so j/k cross both edges
  const PLAIN_D = 'M1.5 3.5h5.5v9h-5.5zM9 3.5h5.5v9H9z'
  const PLAIN_BTN = {
    title: 'Link with the other window (w)',
    d: PLAIN_D,
    color: 'rgba(255, 255, 255, 0.25)',
  }
  const LIT_BTN = {
    title: 'Linked with the other window. Unlink (w)',
    d: PLAIN_D,
    color: 'rgb(102, 255, 255)',
  }
  const W_NONE = [
    ['link with the other window', false],
    ['unlink from the other window', false],
  ]
  const W_LINK = [
    ['link with the other window', true],
    ['unlink from the other window', false],
  ]
  const W_UNLINK = [
    ['link with the other window', false],
    ['unlink from the other window', true],
  ]
  const context = await browser.newContext({ viewport: { width: 1100, height: 600 }, deviceScaleFactor: 1, hasTouch: false })
  const a = await context.newPage()
  a.setDefaultTimeout(8_000)
  const errors: string[] = []
  const dialogs: string[] = []
  const watch = (page: Page, tag: string) => {
    page.on('dialog', dialog => {
      if (dialog.type() != 'beforeunload') dialogs.push(`${tag} ${dialog.type()}: ${dialog.message()}`)
      void dialog.accept()
    })
    page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(`${tag}: ${msg.text()}`)))
    page.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  watch(a, 'A')
  const boxNow = (page: Page) => page.evaluate(() => (window as any).MindBox.get().trim())
  const top = (page: Page) => page.evaluate(() => Math.round(document.body.scrollTop))
  const unfocus = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  const peers = (page: Page) => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? -1)
  const on = (page: Page) => page.evaluate(() => sessionStorage.getItem('mindpage_todoer_send'))
  const isOn = async (page: Page) => {
    const raw = await on(page)
    if (!raw) return false
    try {
      const p = JSON.parse(raw)
      return p?.uid === WINDOW_USER.uid && Number(p?.since) > 0
    } catch {
      return false
    }
  }
  const windowButton = (page: Page) =>
    page.evaluate(() => {
      const btn = document.querySelector('.todoer-bin-buttons button.window') as HTMLElement | null
      if (!btn) return null
      return {
        title: btn.title,
        d: btn.querySelector('path')?.getAttribute('d') ?? '',
        color: getComputedStyle(btn).color,
      }
    })
  const wShortcuts = (page: Page) =>
    page.evaluate(() =>
      (((window as any)._shortcuts?.todoer ?? []) as Array<{ keys: string; does: string; active: () => boolean }>)
        .filter(e => e.keys == 'w')
        .map(e => [e.does, !!e.active()]),
    )
  const clickWindowButton = (page: Page) =>
    page.evaluate(() => {
      const btn = document.querySelector('.todoer-bin-buttons button.window') as HTMLElement | null
      btn?.click()
      return !!btn
    })
  const rowNames = (page: Page) =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const selectedRowName = (page: Page) =>
    page.evaluate(() => {
      const r = [...document.querySelectorAll('.todoer-widget .list-item-container.selected')].find(
        el => !el.closest('#cache-div, .column.hidden, .super-container.hidden'),
      )
      return r ? window._item(r.getAttribute('data-id')!, true)?.name ?? null : null
    })
  const GREEN_FRAME = '1px solid rgb(102, 204, 102)'
  const GREEN_TINT = 'rgba(102, 204, 102, 0.1)'
  const CYAN_FRAME = '1px solid rgb(102, 255, 255)'
  const CYAN_TINT = 'rgba(102, 255, 255, 0.1)'
  const CYAN_DRAG = 'rgb(26, 41, 41)'
  const ROUND_ALL = ['4px', '4px', '4px', '4px']
  const TRANSPARENT = 'rgba(0, 0, 0, 0)'
  const selectedRowStyle = (page: Page, selector = '.todoer-widget .list-item-container.selected') =>
    page.evaluate(sel => {
      const r = [...document.querySelectorAll(sel)].find(
        el => !el.closest('#cache-div, .column.hidden, .super-container.hidden'),
      )
      const li = r?.querySelector(':scope > .list-item') as HTMLElement | null
      if (!r || !li) return null
      const c = getComputedStyle(li)
      return {
        other: r.classList.contains('other'),
        shadow: c.boxShadow,
        bg: c.backgroundColor,
        border: c.border,
        borderColor: c.borderColor,
        color: c.color,
        radii: [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomRightRadius, c.borderBottomLeftRadius],
      }
    }, selector)
  const listClip = (page: Page) =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      const sc = main?.closest('.super-container') as HTMLElement | null
      if (!sc) return undefined
      const r = sc.getBoundingClientRect()
      const pad = 16
      const x = Math.max(0, Math.floor(r.left - pad))
      return {
        x,
        y: 0,
        width: Math.min(window.innerWidth - x, Math.ceil(r.width + 2 * pad)),
        height: Math.min(window.innerHeight, Math.ceil(r.bottom + pad)),
      }
    })
  const rowBox = (page: Page, name: string | null = null) =>
    page.evaluate(name => {
      const id = name ? window._item(name, true)?.id : null
      const vis = (el: Element) => !el.closest('#cache-div, .column.hidden, .super-container.hidden')
      const r = (
        id
          ? [...document.querySelectorAll('.todoer-widget .list-item-container')].find(el => vis(el) && el.getAttribute('data-id') == id)
          : [...document.querySelectorAll('.todoer-widget .list-item-container.selected')].find(vis)
      ) as HTMLElement | null
      const b = r?.getBoundingClientRect()
      if (!b) return null
      const bar = document.querySelector('.todoer-bin-buttons:not([hidden])') as HTMLElement | null
      const br = bar?.getBoundingClientRect()
      const overlap = !!br && br.width > 0 && br.height > 0 && br.right > b.left && br.left < b.right
      const footLimit = overlap ? Math.round(br.top) - 8 : innerHeight - 64
      const targetBottom = Math.min(Math.round(0.8 * innerHeight), footLimit)
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), inner: innerHeight, footLimit, targetBottom }
    }, name)
  const selectedRowBox = (page: Page) => rowBox(page)
  const clickRow = (page: Page, name: string) =>
    page.evaluate(name => {
      const id = window._item(name, true)?.id
      const row = [...document.querySelectorAll('.todoer-widget .list-item-container')].find(
        r => !r.closest('#cache-div, .column.hidden, .super-container.hidden') && r.getAttribute('data-id') == id,
      )
      ;(row?.querySelector('.list-item') as HTMLElement | null)?.click()
      return !!row
    }, name)
  const allSaved = (page: Page) =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)
  const resetScroll = async (page: Page, y: number) => {
    await page.keyboard.press('Shift')
    await page.evaluate(pos => void (document.body.scrollTop = pos), y)
    await expect.poll(() => top(page), { timeout: 3_000 }).toBe(y)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
  }
  const startScrollWatch = (page: Page = a) =>
    page.evaluate(() => {
      const w = window as any
      w.__ow_frames = [] as number[]
      w.__ow_events = [] as number[]
      const onScroll = () => w.__ow_events.push(Math.round(document.body.scrollTop))
      document.addEventListener('scroll', onScroll, true)
      let live = true
      const frame = () => {
        w.__ow_frames.push(Math.round(document.body.scrollTop))
        if (live) requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
      w.__ow_stop = () => {
        live = false
        document.removeEventListener('scroll', onScroll, true)
        return { frames: w.__ow_frames as number[], events: w.__ow_events as number[] }
      }
    })
  const stopScrollWatch = (page: Page = a) => page.evaluate(() => (window as any).__ow_stop() as { frames: number[]; events: number[] })
  const waitFramesAt = (want: number, count: number, message: string, page: Page = a) =>
    expect
      .poll(() => page.evaluate(y => ((window as any).__ow_frames as number[]).filter(f => Math.abs(f - y) <= 2).length, want), {
        message,
        timeout: 5_000,
      })
      .toBeGreaterThanOrEqual(count)
  const waitFrames = (count: number, message: string, page: Page = a) =>
    expect.poll(() => page.evaluate(() => ((window as any).__ow_frames as number[]).length), { message, timeout: 5_000 }).toBeGreaterThanOrEqual(count)

  try {
    expect(await interceptMindItems(a), 'mind.items local checkout required').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, WINDOW_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(a, 'chat/vault'), '/_install chat/vault').toBeNull()
    await allSaved(a)
    await a.reload()
    await loaded(a)
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await a.evaluate(count => {
      window._create('#done completed items')
      window._create('#ow_snz_list\n<<todoer_widget({snoozed: true})>>\n#_todo/pin\n#_todoer')
      window._create('#ow_unlisted\nplain note outside the todoer lists')
      const snz = window._create('#ow_snz\n#todo snoozed todo for list window') as any
      snz.global_store._todoer = { snoozed: Date.now() + 7 * 86_400_000, notify: false }
      snz.save_global_store()
      for (let i = 1; i <= count; i++) window._create(`#ow_${i}\n#todo todo number ${i}\nsome words of todo ${i}`)
    }, N)
    await expect.poll(() => savedId(a, `#ow_${N}`), { timeout: 60_000 }).toBeTruthy()
    await allSaved(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(N)
    await a.reload()
    await loaded(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(N)
    errors.length = 0

    const headerTop = await a.evaluate(() => Math.round((document.querySelector('.header') as HTMLElement).offsetTop))
    const names = (await rowNames(a)) as string[]
    expect(names.length, 'all todo rows mounted').toBe(N)

    // 1. Alone and off: button hidden and w ignored
    await userSet(a, '')
    await unfocus(a)
    expect(await windowButton(a), 'window button hidden alone and off').toBeNull()
    expect(await wShortcuts(a), 'w shortcuts both inactive alone and off').toEqual(W_NONE)
    await a.keyboard.press('w')
    await a.waitForTimeout(150)
    expect([await on(a), await windowButton(a)], 'w alone while off does not enable link or show button').toEqual([null, null])

    // 2. Second window opens: three looks in both windows, presses in every role, second list window giving way
    const b = await context.newPage()
    b.setDefaultTimeout(8_000)
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await expect.poll(async () => (await rowNames(b)).length, { timeout: 30_000 }).toBe(N)
    await expect.poll(async () => [await peers(a), await peers(b)], { message: 'both windows discover each other', timeout: 15_000 }).toEqual([1, 1])
    await userSet(a, '')
    await userSet(b, '')
    await unfocus(a)
    await unfocus(b)
    await expect.poll(() => windowButton(a), { message: 'plain button shown in A with no row selected', timeout: 5_000 }).toEqual(PLAIN_BTN)
    await expect.poll(() => windowButton(b), { message: 'plain button shown in B with no row selected', timeout: 5_000 }).toEqual(PLAIN_BTN)
    expect([await wShortcuts(a), await wShortcuts(b)], 'unlinked with peer: link w active alone in both windows').toEqual([W_LINK, W_LINK])

    // Press w in unlinked A -> both A and B count as linked with identical whole-lit button
    await a.bringToFront()
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'w with nothing selected turns link on in A', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(a), { message: 'A shows whole-lit button when linked', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(b), { message: 'B shows identical whole-lit button when linked', timeout: 5_000 }).toEqual(LIT_BTN)
    expect(await on(b), 'second window B keeps its own storage unset').toBeNull()
    expect(await wShortcuts(a), 'linked A lists unlink w alone').toEqual(W_UNLINK)
    expect(await wShortcuts(b), 'linked B lists unlink w alone').toEqual(W_UNLINK)

    // Press w in second window B -> sends unlink to A without turning B on; both return to plain
    await b.bringToFront()
    await unfocus(b)
    await b.keyboard.press('w')
    await expect.poll(() => on(a), { message: 'w in second window B ends link in A', timeout: 5_000 }).toBeNull()
    expect(await on(b), 'w in second window B does not turn B on').toBeNull()
    await expect.poll(() => windowButton(a), { message: 'A returns to plain button after B unlinks', timeout: 5_000 }).toEqual(PLAIN_BTN)
    await expect.poll(() => windowButton(b), { message: 'B returns to plain button after B unlinks', timeout: 5_000 }).toEqual(PLAIN_BTN)
    expect([await wShortcuts(a), await wShortcuts(b)], 'after B unlinks: link w active alone in both windows').toEqual([W_LINK, W_LINK])

    // Click button in unlinked B -> both whole-lit; click button in A ends link for both
    expect(await clickWindowButton(b), 'click window button in B').toBe(true)
    await expect.poll(() => isOn(b), { message: 'clicking button in B links both windows', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(b), { message: 'B shows whole-lit button', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(a), { message: 'A shows whole-lit button', timeout: 5_000 }).toEqual(LIT_BTN)
    expect([await wShortcuts(b), await wShortcuts(a)], 'linked from B: unlink w active alone in both').toEqual([W_UNLINK, W_UNLINK])
    expect(await clickWindowButton(a), 'click window button in A to unlink').toBe(true)
    await expect.poll(() => on(b), { message: 'clicking button in A ends link in B', timeout: 5_000 }).toBeNull()
    expect(await on(a), 'clicking button in A does not turn A on').toBeNull()
    await expect.poll(() => windowButton(a), { timeout: 5_000 }).toEqual(PLAIN_BTN)
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(PLAIN_BTN)

    // With link off: click in A scrolls A to the item and leaves B untouched
    await a.bringToFront()
    await userSet(b, '')
    await resetScroll(a, headerTop)
    expect(await clickRow(a, names[2]!), 'click row while off').toBe(true)
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe(names[2])
    await expect.poll(() => top(a), { message: 'switch off scrolls A to target item', timeout: 5_000 }).toBeGreaterThan(headerTop + 200)
    expect(await boxNow(b), 'switch off does not take selection in B').toBe('')

    const snoozedListState = (page: Page) =>
      page.evaluate(() => {
        const listItem = window._item('#ow_snz_list', true)
        const sup = listItem ? document.getElementById('super-container-' + listItem.id) : null
        const visible = !!sup && !sup.classList.contains('hidden') && !sup.closest('#cache-div, .column.hidden')
        const snz = window._item('#ow_snz', true)
        const row = visible && snz ? sup!.querySelector(`.todoer-widget .list-item-container[data-id="${snz.id}"]`) : null
        return { visible, hasRow: !!row, marked: !!row?.classList.contains('selected') }
      })
    const stripButtons = (page: Page) =>
      page.evaluate(() => [...document.querySelectorAll('.todoer-bin-buttons button')].map(b => [b.className.split(' ')[0], (b as HTMLElement).title]))

    // Unlinked own target: selected row frame and tint are green
    await expect.poll(() => selectedRowStyle(a), { message: 'unlinked own target marks row green', timeout: 5_000 }).toMatchObject({
      other: false,
      shadow: 'none',
      bg: GREEN_TINT,
      radii: ROUND_ALL,
      border: GREEN_FRAME,
    })

    // Under a target (names[2]), the #_todo/pin snoozed list is hidden on the page
    await expect.poll(() => snoozedListState(a), { message: 'snoozed list is hidden under a target query', timeout: 5_000 }).toEqual({
      visible: false,
      hasRow: false,
      marked: false,
    })

    // 3. List window on #todo (no target): keeps #todo in box, keeps snoozed list visible, shows mark and
    //    strip buttons for the clicked row, stays put with zero scroll events / no frame elsewhere, while B shows item
    await userSet(a, '#todo')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#todo')
    await expect.poll(() => snoozedListState(a), { message: 'snoozed list stands on the page under #todo', timeout: 5_000 }).toEqual({
      visible: true,
      hasRow: true,
      marked: false,
    })
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'w links A (#todo) and B', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(LIT_BTN)

    await resetScroll(a, headerTop)
    await startScrollWatch(a)
    expect(await clickRow(a, names[4]!), 'click row in linked #todo list window').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'B shows item clicked in A', timeout: 5_000 }).toBe(names[4])
    await expect.poll(() => top(b), { message: 'B scrolls to item selected from A', timeout: 5_000 }).toBeGreaterThan(headerTop + 200)
    await expect.poll(() => selectedRowName(a), { message: 'A marks clicked row while staying on #todo', timeout: 5_000 }).toBe(names[4])
    await a.evaluate(() => (window as any)._update_dom())
    await waitFramesAt(headerTop, 6, 'list window row click: sampled frames at headerTop', a)
    const listClickWatch = await stopScrollWatch(a)
    expect(listClickWatch.events, 'list window row click: zero scroll events').toEqual([])
    expect(
      listClickWatch.frames.filter(y => Math.abs(y - headerTop) > 2),
      'list window row click: no frame elsewhere',
    ).toEqual([])
    expect(await boxNow(a), 'list window keeps #todo in its box after row click').toBe('#todo')
    if (TASKS_SHOTS) {
      await taskShot(a, 'list_window', await listClip(a))
      await resetScroll(b, headerTop)
      await taskShot(b, 'own_target', await listClip(b))
    }
    // List window A shows cyan frame & tint; target window B shows green frame & tint on its own row
    await expect.poll(() => selectedRowStyle(a), { message: 'list window marks row cyan', timeout: 5_000 }).toMatchObject({
      other: true,
      shadow: 'none',
      bg: CYAN_TINT,
      radii: ROUND_ALL,
      border: CYAN_FRAME,
    })
    await expect.poll(() => selectedRowStyle(b), { message: 'target window marks its own row green', timeout: 5_000 }).toMatchObject({
      other: false,
      shadow: 'none',
      bg: GREEN_TINT,
      radii: ROUND_ALL,
      border: GREEN_FRAME,
    })
    // Grabbed cyan row keeps opaque cyan drag tint, transparent border, round corners, and no shadow
    await a.evaluate(() => document.querySelector('.todoer-widget .list-item-container.selected')!.classList.add('sortable-chosen'))
    expect(await selectedRowStyle(a), 'grabbed cyan row keeps opaque #1a2929 tint, transparent border, round corners, and no shadow').toMatchObject({
      other: true,
      shadow: 'none',
      bg: CYAN_DRAG,
      borderColor: TRANSPARENT,
      radii: ROUND_ALL,
    })
    await a.evaluate(() => document.querySelector('.todoer-widget .list-item-container.selected')!.classList.remove('sortable-chosen'))

    // Unfocused dimming via real window focus loss (CDP minimize -> document.hasFocus() false ->
    // app window on:blur drops .items.focused): item whose list has a selected row computes 0.95,
    // item whose list has none (#ow_snz_list) computes 0.75; with the focus back the first computes
    // 1 again (the rule is for a window without the focus alone)
    await a.bringToFront()
    await expect.poll(() => a.evaluate(() => document.querySelector('.items')!.classList.contains('focused')), { timeout: 5_000 }).toBe(true)
    const cdpDim = await context.newCDPSession(a)
    const { windowId: dimWindowId } = await cdpDim.send('Browser.getWindowForTarget')
    try {
      await cdpDim.send('Emulation.setFocusEmulationEnabled', { enabled: false })
      await cdpDim.send('Browser.setWindowBounds', { windowId: dimWindowId, bounds: { windowState: 'minimized' } })
      await expect.poll(() => a.evaluate(() => document.hasFocus()), { message: 'window A lost system focus', timeout: 5_000 }).toBe(false)
      await expect
        .poll(() => a.evaluate(() => document.querySelector('.items')!.classList.contains('focused')), {
          message: '.items drops focused class via app blur handler',
          timeout: 5_000,
        })
        .toBe(false)
      const dimmed = await a.evaluate(() => {
        const main = [...document.querySelectorAll('.todoer-widget')].find(
          (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
        )!
        const selectedListItem = main.closest('.super-container') as HTMLElement
        const unselectedListItem = document.getElementById('super-container-' + window._item('#ow_snz_list', true)!.id)!
        const isPlain = (el: HTMLElement) =>
          !el.classList.contains('target') && !el.classList.contains('target_context') && !el.classList.contains('editing')
        return {
          itemsFocused: document.querySelector('.items')!.classList.contains('focused'),
          selectedPlain: isPlain(selectedListItem),
          unselectedPlain: isPlain(unselectedListItem),
          selectedListOpacity: getComputedStyle(selectedListItem).opacity,
          unselectedListOpacity: getComputedStyle(unselectedListItem).opacity,
        }
      })
      expect([dimmed.itemsFocused, dimmed.selectedPlain, dimmed.unselectedPlain], 'unfocused page with neither list item targeted or edited').toEqual([
        false,
        true,
        true,
      ])
      expect(dimmed.selectedListOpacity, 'unfocused item whose list has a selected row computes opacity 0.95').toBe('0.95')
      expect(dimmed.unselectedListOpacity, 'unfocused item whose list has no selected row computes opacity 0.75').toBe('0.75')
    } finally {
      await cdpDim.send('Browser.setWindowBounds', { windowId: dimWindowId, bounds: { windowState: 'normal' } })
      await cdpDim.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      await cdpDim.detach()
      await a.bringToFront()
      await expect.poll(() => a.evaluate(() => document.querySelector('.items')!.classList.contains('focused')), { timeout: 5_000 }).toBe(true)
    }
    await expect
      .poll(
        () =>
          a.evaluate(() => {
            const main = [...document.querySelectorAll('.todoer-widget')].find(
              (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
            )!
            return getComputedStyle(main.closest('.super-container') as HTMLElement).opacity
          }),
        { message: 'with the focus back, the item whose list has a selected row is not dimmed', timeout: 5_000 },
      )
      .toBe('1')
    expect(await stripButtons(a), 'list window shows strip buttons for marked row').toEqual([
      ['up', 'Previous row (k; Shift+k in other window)'],
      ['down', 'Next row (j; Shift+j in other window)'],
      ['history', 'Show last change (h)'],
      ['agent', 'Delegate to the agent (a)'],
      ['done', 'Done (d)'],
      ['snooze', 'Snooze (s)'],
      ['cancel', 'Delete (x)'],
      ['dnd', 'Do not disturb (z)'],
      ['window', 'Linked with the other window. Unlink (w)'],
    ])
    expect(await snoozedListState(a), 'snoozed list stays visible on A after clicking a main row').toEqual({
      visible: true,
      hasRow: true,
      marked: false,
    })
    // Clicking the snoozed row keeps #todo and the snoozed list on the page, marks the snoozed row, and shows Unsnooze
    expect(await clickRow(a, '#ow_snz'), 'click row in #todo-only snoozed list').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'B shows snoozed item clicked in A', timeout: 5_000 }).toBe('#ow_snz')
    await expect.poll(() => snoozedListState(a), { message: 'snoozed list stays visible and marks #ow_snz', timeout: 5_000 }).toEqual({
      visible: true,
      hasRow: true,
      marked: true,
    })
    expect(await boxNow(a), 'list window keeps #todo after clicking snoozed row').toBe('#todo')
    expect(
      (await stripButtons(a)).find(([cls]) => cls == 'snooze'),
      'strip shows Unsnooze for marked snoozed row',
    ).toEqual(['snooze', 'Unsnooze (s)'])
    // Reloading A (list window) while B stays open on the snoozed item restores the visible mark and Unsnooze
    // without touching B; toggling the snoozed widget off and back on ('' -> #todo) keeps them too
    await a.reload()
    await loaded(a)
    await expect.poll(() => peers(a), { message: 'reloaded list window rediscovers B', timeout: 15_000 }).toBe(1)
    await expect.poll(() => isOn(a), { message: 'reloaded list window keeps link on', timeout: 5_000 }).toBe(true)
    if ((await boxNow(a)) !== '#todo') await userSet(a, '#todo')
    await expect.poll(() => snoozedListState(a), { message: 'reloaded list window marks #ow_snz without touching B', timeout: 10_000 }).toEqual({
      visible: true,
      hasRow: true,
      marked: true,
    })
    await expect.poll(() => selectedRowStyle(a), { message: 'reloaded list window keeps cyan mark on #ow_snz', timeout: 5_000 }).toMatchObject({
      other: true,
      shadow: 'none',
      border: CYAN_FRAME,
      bg: CYAN_TINT,
      radii: ROUND_ALL,
    })
    await expect
      .poll(async () => (await stripButtons(a)).find(([cls]) => cls == 'snooze'), {
        message: 'reloaded list window shows Unsnooze button for #ow_snz',
        timeout: 5_000,
      })
      .toEqual(['snooze', 'Unsnooze (s)'])
    await userSet(a, '')
    await expect.poll(() => snoozedListState(a), { message: 'clearing box hides #todo-only snoozed list', timeout: 5_000 }).toEqual({
      visible: false,
      hasRow: false,
      marked: false,
    })
    await userSet(a, '#todo')
    await expect.poll(() => snoozedListState(a), { message: 'returning to #todo restores #ow_snz mark without touching B', timeout: 5_000 }).toEqual({
      visible: true,
      hasRow: true,
      marked: true,
    })
    await expect
      .poll(async () => (await stripButtons(a)).find(([cls]) => cls == 'snooze'), {
        message: 'returning to #todo restores Unsnooze button for #ow_snz',
        timeout: 5_000,
      })
      .toEqual(['snooze', 'Unsnooze (s)'])
    expect(await boxNow(b), 'other window stays on #ow_snz across A reload and widget return').toBe('#ow_snz')
    await resetScroll(a, headerTop)
    // Return mark to names[4] for the following stretches
    expect(await clickRow(a, names[4]!), 'click names[4] again').toBe(true)
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[4])
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[4])

    // Second click on selected row while linked opens no editor and keeps position
    expect(await clickRow(a, names[4]!), 'second click on selected row').toBe(true)
    await a.waitForTimeout(150)
    expect(
      await a.evaluate(() => [!!document.querySelector('.container.target textarea'), Math.round(document.body.scrollTop)]),
      'second click on selected row opens no editor and holds scroll',
    ).toEqual([false, headerTop])

    // Linked last-change toggle (point 3): clicking history in list window A toggles B's view in place
    // (A keeps #todo, headerTop, and zero change views); j in A moves B's change view to names[5] while
    // holding A's scroll; clicking B's close button turns the toggle off in both B and A
    const histBtnA = a.locator('.todoer-bin-buttons button.history')
    const histBoxA = (await histBtnA.boundingBox())!
    const bId4 = await b.evaluate(n => window._item(n, true)?.id ?? null, names[4]!)
    const bId5 = await b.evaluate(n => window._item(n, true)?.id ?? null, names[5]!)
    await a.mouse.click(histBoxA.x + histBoxA.width / 2, histBoxA.y + histBoxA.height / 2)
    await expect
      .poll(() => histBtnA.evaluate(el => [getComputedStyle(el).color, el.getAttribute('title')]), {
        message: 'list window history button lights up when toggled on',
        timeout: 5_000,
      })
      .toEqual(['rgb(102, 255, 255)', 'Showing last change. Hide (h)'])
    await expect(
      b.locator(`#super-container-${bId4} .last-change-view .lc-header`),
      'item window B shows last-change view on names[4] after history click in A',
    ).toBeVisible({ timeout: 10_000 })
    await expect(a.locator('.last-change-view'), 'list window A does not open an off-screen change view').toHaveCount(0)
    expect(Math.abs((await top(a)) - headerTop) <= 2, 'list window A keeps headerTop on history click').toBe(true)

    // j moves to next row in B (change view follows to names[5]) while A stays on #todo at headerTop with no scrollTo shadow
    await unfocus(a)
    await a.keyboard.press('j')
    await expect.poll(() => boxNow(b), { message: 'B follows j in A', timeout: 5_000 }).toBe(names[5])
    await expect.poll(() => selectedRowName(a), { message: 'A marks next row on j', timeout: 5_000 }).toBe(names[5])
    await expect(
      b.locator(`#super-container-${bId5} .last-change-view .lc-header`),
      'B last-change view follows j in A onto names[5]',
    ).toBeVisible({ timeout: 10_000 })
    await expect(
      b.locator(`#super-container-${bId4} .last-change-view`),
      'B clears names[4] last-change view when selection steps to names[5]',
    ).toHaveCount(0, { timeout: 5_000 })
    await expect(a.locator('.last-change-view'), 'list window A still opens no change view after j').toHaveCount(0)
    await a.waitForTimeout(200)
    expect(
      [
        await boxNow(a),
        Math.abs((await top(a)) - headerTop) <= 2,
        await a.evaluate(() => Object.prototype.hasOwnProperty.call(document.body, 'scrollTo')),
      ],
      'list window keeps #todo, headerTop, and zero scrollTo shadow on j',
    ).toEqual(['#todo', true, false])

    // Closing the view in B turns the linked toggle off in both B and A
    await b.locator(`#super-container-${bId5} .last-change-view .lc-close`).click()
    await expect(b.locator('.last-change-view'), 'closing view in B clears B change view').toHaveCount(0, { timeout: 5_000 })
    await expect(b.locator(`#super-container-${bId5} .item > .content`), 'B returns names[5] to own drawing').toBeVisible({ timeout: 5_000 })
    await expect
      .poll(() => histBtnA.evaluate(el => [getComputedStyle(el).color, el.getAttribute('title')]), {
        message: 'closing view in B syncs toggle off back to list window A',
        timeout: 5_000,
      })
      .toEqual(['rgb(204, 204, 204)', 'Show last change (h)'])

    // Wheel moves A freely; clicking a row still in view keeps A right where it was, with zero scroll events
    await a.mouse.move(400, 300)
    await a.mouse.wheel(0, 160)
    await expect.poll(() => top(a), { message: 'wheel moves list window', timeout: 5_000 }).toBeGreaterThan(headerTop + 80)
    await expect
      .poll(
        () =>
          a.evaluate(
            () =>
              new Promise<boolean>(resolve => {
                const start = Math.round(document.body.scrollTop)
                let steady = 0
                const step = () => {
                  if (Math.round(document.body.scrollTop) != start) return resolve(false)
                  if (++steady >= 3) return resolve(true)
                  requestAnimationFrame(step)
                }
                requestAnimationFrame(step)
              }),
          ),
        { message: 'wheel scroll settles before in-view click', timeout: 5_000 },
      )
      .toBe(true)
    const scrolledTop = await top(a)
    const inViewBox = await rowBox(a, names[7]!)
    expect(
      !!inViewBox && inViewBox.top >= 8 && inViewBox.bottom <= inViewBox.footLimit,
      'clicked row is still in view after small wheel scroll',
    ).toBe(true)
    await startScrollWatch()
    expect(await clickRow(a, names[7]!), 'click row still in view after wheel').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'B follows click after wheel', timeout: 5_000 }).toBe(names[7])
    await expect.poll(() => selectedRowName(a), { message: 'A marks clicked row after wheel', timeout: 5_000 }).toBe(names[7])
    await a.evaluate(() => (window as any)._update_dom())
    await waitFrames(6, 'scrolled in-view click: animation frames sampled')
    const stayWatch = await stopScrollWatch()
    expect(stayWatch.events, 'scrolled in-view click: list window fires zero scroll events').toEqual([])
    expect(
      stayWatch.frames.filter(y => Math.abs(y - scrolledTop) > 2),
      'scrolled in-view click: every animation frame stays at scrolledTop',
    ).toEqual([])
    expect([await boxNow(a), Math.abs((await top(a)) - scrolledTop) <= 2], 'clicking in-view row after wheel keeps #todo and position').toEqual([
      '#todo',
      true,
    ])

    // 4a. Busy other window (900 ms > old 300 ms ack): two quick selections reach B, A keeps #todo and place, B is not forgotten
    await resetScroll(a, headerTop)
    const busyB = b.evaluate(() => {
      const start = Date.now()
      const t = performance.now()
      while (performance.now() - t < 900);
      return [start, Date.now()] as const
    })
    await a.waitForTimeout(80)
    expect(await clickRow(a, names[5]!), 'first click while B is busy').toBe(true)
    const clickAt = await a.evaluate(() => Date.now())
    await a.waitForTimeout(150)
    await unfocus(a)
    await a.keyboard.press('j')
    await a.waitForTimeout(380) // ~610 ms into B's busy period (past old 300 ms timeout for both selections)
    expect(
      [await boxNow(a), await selectedRowName(a), await peers(a), Math.abs((await top(a)) - headerTop) <= 2],
      'while B is busy, A keeps #todo, marks row 6, keeps B as peer, and holds position',
    ).toEqual(['#todo', names[6], 1, true])
    const [busyStart, busyEnd] = await busyB
    expect(clickAt >= busyStart && clickAt < busyEnd, 'first click happened while B was actually busy').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'busy B ends on the second quick selection', timeout: 8_000 }).toBe(names[6])
    await a.waitForTimeout(300)
    expect([await peers(a), Math.abs((await top(a)) - headerTop) <= 2], 'after busy B catches up, peer stays and A holds position').toEqual([1, true])

    // 4c. Twelve quick presses of j with NO pause: A stays in place with selected row in view, B ends on last, zero errors
    await resetScroll(a, headerTop)
    expect(await clickRow(a, names[1]!), 'select row 1 before twelve quick j presses').toBe(true)
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[1])
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[1])
    await unfocus(a)
    for (let i = 0; i < 12; i++) await a.keyboard.press('j')
    await expect.poll(() => selectedRowName(a), { message: 'A ends on row 13 after twelve quick j presses', timeout: 5_000 }).toBe(names[13])
    await expect.poll(() => boxNow(b), { message: 'B ends on row 13 after twelve quick j presses', timeout: 10_000 }).toBe(names[13])
    await expect
      .poll(
        async () => {
          const box = await selectedRowBox(a)
          return !!box && box.top >= 8 && box.bottom <= box.footLimit + 3 && box.bottom >= box.targetBottom - 4
        },
        { message: 'j walk down keeps selected row in view between 80% depth and button strip', timeout: 5_000 },
      )
      .toBe(true)
    const afterQuickTop = await top(a)
    expect(await boxNow(a), 'twelve quick j presses keep #todo in list window box').toBe('#todo')
    expect(await a.evaluate(() => !!document.querySelector('.super-container.target')), 'list window has no target item').toBe(false)
    expect(afterQuickTop, 'twelve quick j presses moved past headerTop to put row at 80% depth').toBeGreaterThan(headerTop)

    // Step a few more rows down then k back up to a row that shows from the top and is out of view wherever the
    // walk down ended: list window returns to headerTop
    for (let i = 0; i < 5; i++) await a.keyboard.press('j')
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[18])
    await expect
      .poll(
        async () => {
          const box = await selectedRowBox(a)
          return !!box && box.bottom <= box.footLimit + 3 && box.bottom >= box.targetBottom - 4
        },
        { message: 'j walk down to row 18 keeps selected row in view between 80% depth and button strip before k walk up', timeout: 5_000 },
      )
      .toBe(true)
    for (let i = 0; i < 17; i++) await a.keyboard.press('k')
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[1])
    await expect.poll(() => boxNow(b), { message: 'B follows k walk up list', timeout: 8_000 }).toBe(names[1])
    await expect
      .poll(async () => Math.abs((await top(a)) - headerTop) <= 2, {
        message: 'k walk up to a row in view from top returns list window to headerTop',
        timeout: 5_000,
      })
      .toBe(true)
    expect(await boxNow(a), 'k walk keeps #todo in list window box').toBe('#todo')

    // 4d. Target window B while A has no target (#todo): j and row click in B open there in B
    //     and move A's mark while A keeps #todo and stays at headerTop
    await b.bringToFront()
    await unfocus(b)
    await b.keyboard.press('j')
    await expect.poll(() => boxNow(b), { message: 'j in target window B opens next item in B', timeout: 5_000 }).toBe(names[2])
    await expect.poll(() => selectedRowName(a), { message: 'list window A moves mark to item opened by j in B', timeout: 5_000 }).toBe(names[2])
    expect([await boxNow(a), Math.abs((await top(a)) - headerTop) <= 2], 'A keeps #todo and headerTop on j in B').toEqual(['#todo', true])
    expect(await clickRow(b, names[3]!), 'click row in target window B while A has no target').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'row click in target window B opens there in B', timeout: 5_000 }).toBe(names[3])
    await expect.poll(() => selectedRowName(a), { message: 'list window A moves mark on row click in B', timeout: 5_000 }).toBe(names[3])
    expect([await boxNow(a), Math.abs((await top(a)) - headerTop) <= 2], 'A keeps #todo and headerTop on row click in B').toEqual(['#todo', true])

    // 5. Listed-only sync from B + flicker witness (scroll events & animation frames on A while A is in front):
    //    near row from top fires zero scroll events with one position throughout; far row fires one event straight
    //    to its 80% place with no frame at any third position; near row again fires one event back to headerTop;
    //    after the hold expires, document.body has no own scrollTo shadow
    await a.bringToFront()
    await resetScroll(a, headerTop)
    await a.waitForTimeout(150)
    const topBeforeB = await top(a)

    // 5a. Near row in view from top opened directly in B: zero scroll events, #todo kept, mark moved
    await startScrollWatch()
    await userSet(b, names[4]!, { scroll: true })
    await expect.poll(() => selectedRowName(a), { message: 'A marks row for listed selection from B', timeout: 5_000 }).toBe(names[4])
    expect(await boxNow(a), 'A keeps #todo when B opens a listed item').toBe('#todo')
    await a.evaluate(() => (window as any)._update_dom())
    await waitFramesAt(topBeforeB, 6, 'flicker witness (near row): sampled frames at headerTop')
    const nearWatch = await stopScrollWatch()
    expect(nearWatch.frames.length, 'flicker witness (near row): animation frames sampled').toBeGreaterThan(5)
    expect(nearWatch.events, 'flicker witness (near row from B): A fires zero scroll events').toEqual([])
    expect(
      nearWatch.frames.filter(y => Math.abs(y - topBeforeB) > 2),
      'flicker witness (near row from B): every animation frame stays at headerTop',
    ).toEqual([])
    expect(Math.abs((await top(a)) - topBeforeB) <= 2, 'A does not scroll for readable row of item-itself selection taken from B').toBe(true)

    // 5b. Far row down the long list opened directly in B: one scroll event straight to 80% depth and no third-position frame
    await startScrollWatch()
    await userSet(b, names[22]!, { scroll: true })
    await expect.poll(() => selectedRowName(a), { message: 'A marks far row opened in B', timeout: 5_000 }).toBe(names[22])
    expect(await boxNow(a), 'A keeps #todo for far row opened in B').toBe('#todo')
    await expect.poll(() => top(a), { message: 'A moves down for far row from B', timeout: 5_000 }).toBeGreaterThan(headerTop + 100)
    const farTop = await top(a)
    await a.evaluate(() => (window as any)._update_dom())
    await waitFramesAt(farTop, 3, 'flicker witness (far row): sampled frames at destination')
    const farWatch = await stopScrollWatch()
    const farBox = await selectedRowBox(a)
    expect(await a.evaluate(() => !!document.querySelector('.super-container.target')), 'far row from B keeps list window without target').toBe(false)
    expect(
      !!farBox && farBox.bottom <= farBox.targetBottom + 3 && farBox.bottom >= farBox.targetBottom - 4,
      'far row from B places lower edge at 80% depth (or above visible button strip)',
    ).toBe(true)
    expect(
      farWatch.events.map(y => Math.abs(y - farTop) <= 2),
      'flicker witness (far row from B): one scroll event straight to the row place',
    ).toEqual([true])
    expect(
      farWatch.frames.some(y => Math.abs(y - farTop) <= 2),
      'flicker witness (far row from B): sampled at least one frame at destination',
    ).toBe(true)
    expect(
      farWatch.frames.filter(y => Math.abs(y - topBeforeB) > 2 && Math.abs(y - farTop) > 2),
      'flicker witness (far row from B): no animation frame at any third position',
    ).toEqual([])

    // 5c. Near row again opened directly in B while A is down at farTop: one scroll event back to headerTop, no third-position frame
    await startScrollWatch()
    await userSet(b, names[4]!, { scroll: true })
    await expect.poll(() => selectedRowName(a), { message: 'A marks return to near row in B', timeout: 5_000 }).toBe(names[4])
    expect(await boxNow(a), 'A keeps #todo on return to near row in B').toBe('#todo')
    await expect.poll(async () => Math.abs((await top(a)) - headerTop) <= 2, { message: 'A returns to headerTop for near row from B', timeout: 5_000 }).toBe(true)
    await a.evaluate(() => (window as any)._update_dom())
    await waitFramesAt(headerTop, 3, 'flicker witness (near row again): sampled frames at headerTop')
    const backWatch = await stopScrollWatch()
    expect(
      backWatch.events.map(y => Math.abs(y - headerTop) <= 2),
      'flicker witness (near row again from B): one scroll event back to headerTop',
    ).toEqual([true])
    expect(
      backWatch.frames.some(y => Math.abs(y - headerTop) <= 2),
      'flicker witness (near row again from B): sampled at least one frame at headerTop',
    ).toBe(true)
    expect(
      backWatch.frames.filter(y => Math.abs(y - farTop) > 2 && Math.abs(y - headerTop) > 2),
      'flicker witness (near row again from B): no animation frame at any third position',
    ).toEqual([])

    // 5d. No hold and no body.scrollTo shadow on list window
    expect(
      await a.evaluate(() => [!(window as any)._todoer_windows?.hold, Object.prototype.hasOwnProperty.call(document.body, 'scrollTo')]),
      'list window has neither hold nor body.scrollTo shadow',
    ).toEqual([true, false])

    // Unlisted item opened in B clears A's mark while keeping A's #todo box and scroll untouched
    await b.bringToFront()
    await userSet(b, '#ow_unlisted', { scroll: true })
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#ow_unlisted')
    await expect.poll(() => selectedRowName(a), { message: 'unlisted item in B clears A mark', timeout: 5_000 }).toBeNull()
    expect([await boxNow(a), Math.abs((await top(a)) - topBeforeB) <= 2], 'unlisted item in B keeps A box #todo and place').toEqual(['#todo', true])

    // Plain search (no target) in B tells "none" -> clears A's mark and row buttons while keeping A's #todo box
    await userSet(b, names[5]!, { scroll: true })
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[5])
    await userSet(b, 'plain search words')
    await expect.poll(() => selectedRowName(a), { message: 'plain search in B tells none and clears A mark', timeout: 5_000 }).toBeNull()
    expect([await boxNow(b), await boxNow(a)], 'plain search text stays in B and #todo stays in A').toEqual(['plain search words', '#todo'])
    expect(await stripButtons(a), 'clearing partner target drops row buttons in A leaving up, down, dnd, and window buttons').toEqual([
      ['up', 'Previous row (k; Shift+k in other window)'],
      ['down', 'Next row (j; Shift+j in other window)'],
      ['dnd', 'Do not disturb (z)'],
      ['window', 'Linked with the other window. Unlink (w)'],
    ])

    // Child created under a todo in B (Shift+Enter) has no todoer row -> clears A's mark while keeping #todo and headerTop
    await userSet(b, names[5]!, { scroll: true })
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[5])
    await focusMindbox(b)
    await b.keyboard.press('Shift+Enter')
    const childB = `${names[5]}/0`
    await expect.poll(() => boxNow(b), { message: 'Shift+Enter creates child in B', timeout: 5_000 }).toBe(childB)
    await expect.poll(() => savedId(b, childB), { message: 'child created in B is saved', timeout: 15_000 }).toBeTruthy()
    await expect.poll(() => a.evaluate(n => !!window._item(n, true), childB), { message: 'child created in B arrives in A store', timeout: 15_000 }).toBe(true)
    await expect.poll(() => selectedRowName(a), { message: 'new child in B has no row so A clears mark', timeout: 5_000 }).toBeNull()
    expect([await boxNow(a), Math.abs((await top(a)) - headerTop) <= 2], 'new child in B keeps A box #todo and headerTop').toEqual(['#todo', true])
    await b.keyboard.press('Escape')
    await expect.poll(() => b.evaluate(n => !(window._item(n, true) as any)?.editing, childB), { timeout: 5_000 }).toBe(true)

    // New todo created in B (unsaved -> saved -> row renders in A): told once saved and marked in A while A keeps #todo
    await b.evaluate(() => {
      window._create('#ow_new_b\n#todo todo created in other window')
      ;(window._item('#ow_new_b', true) as any)?.select()
    })
    await expect.poll(() => boxNow(b), { message: 'new todo selected in B', timeout: 5_000 }).toBe('#ow_new_b')
    await expect.poll(() => savedId(b, '#ow_new_b'), { message: 'new todo created in B is saved', timeout: 15_000 }).toBeTruthy()
    await expect.poll(() => selectedRowName(a), { message: 'A marks row of new todo created in B once saved and rendered', timeout: 15_000 }).toBe('#ow_new_b')
    await a.waitForTimeout(200)
    expect([await boxNow(a), Math.abs((await top(a)) - headerTop) <= 2], 'list window keeps #todo and scroll position for new todo from B').toEqual([
      '#todo',
      true,
    ])

    // 6. Both windows have targets: target window ignores partner navigation; a real pointer click on a row in A
    //    gives A's target up to #todo (marking the row, keeping snoozed list visible and holding against no-target
    //    scroll-up) and shows the item in B. For a nonempty release query (#todo), giving up a finalized target
    //    adds a history step and Back returns to it, while a typed, unfinalized target is replaced with no step.
    const pointerClickRow = async (page: Page, name: string) => {
      const rect = await page.evaluate(name => {
        const id = window._item(name, true)?.id
        const row = [...document.querySelectorAll('.todoer-widget .list-item-container')].find(
          r => !r.closest('#cache-div, .column.hidden, .super-container.hidden') && r.getAttribute('data-id') == id,
        )
        const box = (row?.querySelector('.list-item') as HTMLElement | null)?.getBoundingClientRect()
        return box ? { left: box.left, top: box.top, width: box.width, height: box.height, bottom: box.bottom, inner: innerHeight } : null
      }, name)
      expect(!!rect && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= rect.inner, `row ${name} is in view for pointer click`).toBe(true)
      await page.mouse.click(rect!.left + rect!.width / 2, rect!.top + rect!.height / 2)
    }
    const historyHead = (page: Page) =>
      page.evaluate(() => {
        const w = window as any
        const idx = w._history_index as number
        const e = w._history?.[idx]
        return { index: idx, editorText: (e?.editorText ?? null) as string | null, final: !!e?.final }
      })
    const priorFinal = names[16]! // distinct prior target of this window's own history
    const priorTyped = names[17]! // distinct prior target of this window's own history
    await a.bringToFront()
    await asUser(a, n => void (window._item(n, true) as any)?.select(), priorFinal)
    await asUser(b, n => void (window._item(n, true) as any)?.select(), names[5]!)
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe(priorFinal)
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[5])
    await expect.poll(() => historyHead(a), { message: 'finalized prior target stands in A history', timeout: 5_000 }).toMatchObject({
      editorText: priorFinal,
      final: true,
    })
    await expect.poll(() => snoozedListState(a), { timeout: 5_000 }).toEqual({ visible: false, hasRow: false, marked: false })
    // Direct navigation in B leaves target window A untouched
    await userSet(b, names[6]!, { scroll: true })
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[6])
    await a.waitForTimeout(300)
    expect(await boxNow(a), 'target window A ignores unasked navigation in B').toBe(priorFinal)
    // Real pointer click on row names[8] in A while both windows have targets -> A drops finalized target to #todo as a new history step, B shows names[8]
    await resetScroll(a, headerTop)
    const idxBeforeFinalDrop = (await historyHead(a)).index
    await pointerClickRow(a, names[8]!)
    await expect.poll(() => boxNow(a), { message: 'both-targets click sets A box to #todo', timeout: 5_000 }).toBe('#todo')
    await expect.poll(() => boxNow(b), { message: 'both-targets click shows item in B', timeout: 5_000 }).toBe(names[8])
    await expect.poll(() => selectedRowName(a), { message: 'A marks clicked row after dropping target to #todo', timeout: 5_000 }).toBe(names[8])
    await expect.poll(() => snoozedListState(a), { message: 'snoozed list reappears on A after dropping target to #todo', timeout: 5_000 }).toEqual({
      visible: true,
      hasRow: true,
      marked: false,
    })
    await a.waitForTimeout(200)
    expect(Math.abs((await top(a)) - headerTop) <= 2, 'both-targets click holds A at headerTop against no-target scroll-up').toBe(true)
    await expect
      .poll(() => historyHead(a), { message: 'giving up a finalized target increments _history_index by one step', timeout: 5_000 })
      .toMatchObject({ index: idxBeforeFinalDrop + 1, editorText: '#todo' })
    // Back in A returns A to the distinct finalized prior target
    await a.goBack()
    await expect.poll(() => boxNow(a), { message: 'Back in A returns to prior finalized target item', timeout: 5_000 }).toBe(priorFinal)
    expect((await historyHead(a)).index, 'Back returns _history_index to prior finalized target').toBe(idxBeforeFinalDrop)
    // Typed, unfinalized target in A: giving it up via row click replaces that history entry (no new step, per app writeMode)
    await focusMindbox(a)
    await mindbox(a).fill(priorTyped)
    await expect.poll(() => historyHead(a), { message: 'typed unfinalized target settles in A history', timeout: 5_000 }).toMatchObject({
      editorText: priorTyped,
      final: false,
    })
    await expect.poll(() => a.evaluate(() => !!document.querySelector('.super-container.target')), { timeout: 5_000 }).toBe(true)
    await resetScroll(a, headerTop)
    const beforeTypedDrop = await historyHead(a)
    expect(beforeTypedDrop, 'typed target stays unfinalized after returning to headerTop').toMatchObject({ editorText: priorTyped, final: false })
    const idxBeforeTypedDrop = beforeTypedDrop.index
    await pointerClickRow(a, names[4]!)
    await expect.poll(() => boxNow(a), { message: 'giving up typed unfinalized target sets A box to #todo', timeout: 5_000 }).toBe('#todo')
    await expect.poll(() => boxNow(b), { message: 'giving up typed unfinalized target shows clicked row in B', timeout: 5_000 }).toBe(names[4])
    await expect.poll(() => selectedRowName(a), { message: 'A marks clicked row after giving up typed unfinalized target', timeout: 5_000 }).toBe(names[4])
    await expect
      .poll(() => historyHead(a), {
        message: 'giving up a typed unfinalized target adds no history step (replaces the unfinalized entry)',
        timeout: 5_000,
      })
      .toMatchObject({ index: idxBeforeTypedDrop, editorText: '#todo' })

    // 7. Clicking the Done button on A's strip acts on the marked row while A keeps #todo and headerTop,
    //    marks the next row in A, and shows the next row in B
    await resetScroll(a, headerTop)
    expect(await clickRow(a, names[3]!), 'select row before clicking Done strip button').toBe(true)
    await expect.poll(() => selectedRowName(a), { timeout: 5_000 }).toBe(names[3])
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[3])
    const rowsBeforeDone = (await rowNames(a)) as string[]
    const nextAfterDone = rowsBeforeDone[rowsBeforeDone.indexOf(names[3]!) + 1]!
    await a.locator('.todoer-bin-buttons button.done').click()
    await expect.poll(async () => (await rowNames(a)).length, { message: 'Done strip button removes completed row', timeout: 10_000 }).toBe(rowsBeforeDone.length - 1)
    await expect.poll(() => selectedRowName(a), { message: 'Done strip button marks next row in A', timeout: 5_000 }).toBe(nextAfterDone)
    await expect.poll(() => boxNow(b), { message: 'Done strip button sends next row to B', timeout: 5_000 }).toBe(nextAfterDone)
    await a.waitForTimeout(250)
    expect([await boxNow(a), Math.abs((await top(a)) - headerTop) <= 2], 'list window keeps #todo and headerTop after clicking Done strip button').toEqual([
      '#todo',
      true,
    ])

    // 7b. Fluid roles: with both windows on targets, a real click on an in-view row in B makes B the list
    //     (#todo at headerTopB) and shows the item inside A's viewport (even with A's own row); a second click
    //     in B (now on #todo) fires zero scroll events and every sampled frame stays at headerTopB
    await a.evaluate(n => (window._item(n, true) as any)?.select(), names[9]!)
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe(names[9])
    await b.bringToFront()
    const headerTopB = await b.evaluate(() => Math.round((document.querySelector('.header') as HTMLElement).offsetTop))
    await resetScroll(b, headerTopB)
    const bRow = names[6]!
    const bInView = await rowBox(b, bRow)
    expect(
      !!bInView && bInView.top >= 8 && bInView.bottom <= bInView.footLimit,
      'row clicked in second window B is in view at headerTopB',
    ).toBe(true)
    const bRowId = await b.evaluate(name => window._item(name, true)!.id, bRow)
    const bClickBox = await b.locator(`.todoer-widget .list-item-container[data-id="${bRowId}"] .list-item`).boundingBox()
    expect(bClickBox, 'row clicked in second window B has a bounding box').toBeTruthy()
    await b.mouse.click(bClickBox!.x + bClickBox!.width / 2, bClickBox!.y + bClickBox!.height / 2)
    await expect.poll(() => boxNow(b), { message: 'both-targets click in B sets B to #todo', timeout: 5_000 }).toBe('#todo')
    await expect.poll(() => boxNow(a), { message: 'first window A shows item clicked in second window B', timeout: 5_000 }).toBe(bRow)
    await expect
      .poll(
        () =>
          a.evaluate(name => {
            const id = window._item(name, true)?.id
            const el = id ? document.getElementById('super-container-' + id) : null
            const r = el?.getBoundingClientRect()
            return !!r && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight
          }, bRow),
        { message: 'first window A shows item clicked in B inside its viewport (even with its own row)', timeout: 5_000 },
      )
      .toBe(true)
    await expect.poll(() => selectedRowName(b), { message: 'second window B marks its clicked row', timeout: 5_000 }).toBe(bRow)
    await b.waitForTimeout(200)
    expect(Math.abs((await top(b)) - headerTopB) <= 2, 'second window B stays at headerTopB after dropping target to #todo').toBe(true)
    // Next click in B (now on #todo): zero scroll events and every sampled frame at headerTopB
    const bRow2 = names[7]!
    const bRow2Id = await b.evaluate(name => window._item(name, true)!.id, bRow2)
    const bClickBox2 = await b.locator(`.todoer-widget .list-item-container[data-id="${bRow2Id}"] .list-item`).boundingBox()
    expect(bClickBox2, 'second row clicked in B has a bounding box').toBeTruthy()
    await startScrollWatch(b)
    await b.mouse.click(bClickBox2!.x + bClickBox2!.width / 2, bClickBox2!.y + bClickBox2!.height / 2)
    await expect.poll(() => boxNow(a), { message: 'A shows second item clicked in B', timeout: 5_000 }).toBe(bRow2)
    await expect.poll(() => selectedRowName(b), { message: 'B marks second clicked row', timeout: 5_000 }).toBe(bRow2)
    await b.evaluate(() => (window as any)._update_dom())
    await waitFrames(6, 'second window row click: animation frames sampled', b)
    const bStayWatch = await stopScrollWatch(b)
    expect(bStayWatch.events, 'second window row click: B fires zero scroll events').toEqual([])
    expect(
      bStayWatch.frames.filter(y => Math.abs(y - headerTopB) > 2),
      'second window row click: every animation frame in B stays at headerTopB',
    ).toEqual([])
    expect([await boxNow(b), Math.abs((await top(b)) - headerTopB) <= 2], 'second window B keeps #todo and headerTopB').toEqual(['#todo', true])
    // After role swap: list window B is cyan and target window A is green
    await expect.poll(() => selectedRowStyle(b), { message: 'after role swap, list window B marks row cyan', timeout: 5_000 }).toMatchObject({
      other: true,
      shadow: 'none',
      border: CYAN_FRAME,
      bg: CYAN_TINT,
      radii: ROUND_ALL,
    })
    await expect.poll(() => selectedRowStyle(a), { message: 'after role swap, target window A marks row green', timeout: 5_000 }).toMatchObject({
      other: false,
      shadow: 'none',
      border: GREEN_FRAME,
      bg: GREEN_TINT,
      radii: ROUND_ALL,
    })
    // Real drag of cyan row in list window B: clone keeps opaque #1a2929 tint + transparent border + round corners,
    // ghost clears frame/tint, hovering done bin adopts #6f6 colour and #171717 background without shadow
    const mainWidgetB = b.locator('.todoer-widget').first()
    let cyanDragging = false
    for (let attempt = 0; attempt < 5 && !cyanDragging; attempt++) {
      const dragBox = (await mainWidgetB.locator('.list-item-container.selected.other').boundingBox())!
      await b.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2)
      await b.mouse.down()
      await b.waitForTimeout(400)
      await b.mouse.move(dragBox.x + dragBox.width / 2 + 10, dragBox.y + dragBox.height / 2 + 8, { steps: 5 })
      cyanDragging = /dragging/.test((await mainWidgetB.getAttribute('class')) ?? '')
      if (!cyanDragging) {
        await b.mouse.up()
        await b.waitForTimeout(400)
      }
    }
    expect(cyanDragging, 'cyan row entered real drag').toBe(true)
    const cyanClone = await selectedRowStyle(b, '.todoer-widget .list-item-container.selected.other.sortable-drag')
    const cyanGhost = await selectedRowStyle(b, '.todoer-widget .list-item-container.selected.other.sortable-ghost')
    expect(
      [cyanClone?.shadow, cyanClone?.bg, cyanClone?.borderColor, cyanClone?.radii],
      'dragged cyan clone keeps opaque #1a2929 tint, transparent border, round corners, and no shadow',
    ).toEqual(['none', CYAN_DRAG, TRANSPARENT, ROUND_ALL])
    expect(
      [cyanGhost?.border, cyanGhost?.shadow, cyanGhost?.bg, cyanGhost?.radii],
      'cyan drag ghost clears frame and tint with dashed #666 border, round corners, and no shadow',
    ).toEqual(['1px dashed rgb(102, 102, 102)', 'none', TRANSPARENT, ROUND_ALL])
    if (TASKS_SHOTS) await taskShot(b, 'list_window_drag', await listClip(b))
    const doneBinB = (await mainWidgetB.locator('.bin.done').boundingBox())!
    await b.mouse.move(doneBinB.x + doneBinB.width / 2, doneBinB.y + doneBinB.height / 2, { steps: 10 })
    await expect
      .poll(
        () =>
          selectedRowStyle(b, '.todoer-widget .list-item-container.selected.other.sortable-drag').then(s => [
            s?.border,
            s?.color,
            s?.shadow,
            s?.bg,
            s?.radii,
          ]),
        {
          message: 'cyan clone over done bin adopts #6f6 colour, #171717 background, round corners, and no shadow',
          timeout: 5_000,
        },
      )
      .toEqual(['1px solid rgb(102, 255, 102)', 'rgb(102, 255, 102)', 'none', 'rgb(23, 23, 23)', ROUND_ALL])
    const listBoxB = (await mainWidgetB.locator('.list').boundingBox())!
    await b.mouse.move(listBoxB.x + listBoxB.width / 2, listBoxB.y + listBoxB.height / 2, { steps: 10 })
    await b.mouse.up()
    await expect.poll(() => mainWidgetB.evaluate(el => el.classList.contains('dragging')), { timeout: 5_000 }).toBe(false)
    await b.waitForTimeout(300) // past todoer.js's 250 ms post-drag click guard

    // 7c. Unlink while B is list window (#todo, cyan) and A shows own target (green):
    //     B's mark clears completely (no own target); A keeps green; selecting in unlinked B opens & marks green
    await b.bringToFront()
    await unfocus(b)
    await b.keyboard.press('w')
    await expect.poll(() => on(a), { message: 'w in list window B ends link', timeout: 5_000 }).toBeNull()
    await expect.poll(() => selectedRowName(b), { message: 'unlinked list window B clears its mark', timeout: 5_000 }).toBeNull()
    expect(await selectedRowStyle(b), 'unlinked list window B has no selected row style').toBeNull()
    expect(
      await b.evaluate(() => document.querySelectorAll('.todoer-widget .list-item-container.other').length),
      'unlinked list window B leaves no .other row',
    ).toBe(0)
    await expect.poll(() => selectedRowStyle(a), { message: 'unlinked target window A keeps green mark', timeout: 5_000 }).toMatchObject({
      other: false,
      shadow: 'none',
      border: GREEN_FRAME,
      bg: GREEN_TINT,
      radii: ROUND_ALL,
    })
    await resetScroll(b, headerTopB)
    expect(await clickRow(b, names[5]!), 'click row in unlinked B').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'unlinked B opens clicked row as own target', timeout: 5_000 }).toBe(names[5])
    await expect.poll(() => selectedRowStyle(b), { message: 'unlinked B marks its own target green', timeout: 5_000 }).toMatchObject({
      other: false,
      shadow: 'none',
      border: GREEN_FRAME,
      bg: GREEN_TINT,
      radii: ROUND_ALL,
    })
    // Re-link from A before step 7d and step 8
    await a.bringToFront()
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 're-link A before step 7d', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(LIT_BTN)

    // 7d. History in the showing window for linked asks, its negatives, and the asking window's row fallback:
    //     row A then row B selected in list window A -> Back in showing window B returns to A, Forward to B,
    //     each entry final; list window A's own history stays as before; selecting row B again (already shown)
    //     adds no step; a bare timer select and a timer select through `_carry_channel_input` in B add no step
    //     and keep Forward; a non-user ask from a timer in A (`user: false`) adds no step and keeps Forward;
    //     an unasked selection from B writes nothing to A's history; and a row ask whose peer is silent falls
    //     back in A as a final user step after SEND_ACK_MS
    await userSet(a, '#todo')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#todo')
    await asUser(b, n => void (window._item(n, true) as any)?.select(), names[10]!)
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[10])
    await expect.poll(() => historyHead(b), { timeout: 5_000 }).toMatchObject({ editorText: names[10], final: true })
    await a.bringToFront()
    await resetScroll(a, headerTop)
    const histA0 = await historyHead(a)
    const histB0 = await historyHead(b)
    const rowA = names[1]!
    const rowB = names[2]!
    await pointerClickRow(a, rowA)
    await expect.poll(() => boxNow(b), { message: 'showing window B opens row A from list click', timeout: 5_000 }).toBe(rowA)
    await pointerClickRow(a, rowB)
    await expect.poll(() => boxNow(b), { message: 'showing window B opens row B from list click', timeout: 5_000 }).toBe(rowB)
    await b.goBack()
    await expect.poll(() => boxNow(b), { message: 'Back in showing window returns to row A', timeout: 5_000 }).toBe(rowA)
    expect(await historyHead(b), 'row A is a final history step in showing window').toEqual({
      index: histB0.index + 1,
      editorText: rowA,
      final: true,
    })
    await b.goForward()
    await expect.poll(() => boxNow(b), { message: 'Forward in showing window returns to row B', timeout: 5_000 }).toBe(rowB)
    expect(await historyHead(b), 'row B is a final history step in showing window').toEqual({
      index: histB0.index + 2,
      editorText: rowB,
      final: true,
    })
    expect(await historyHead(a), 'list window history stays untouched by row clicks sent to B').toEqual(histA0)

    // Selecting the row whose item is shown already adds no step (wait for matching `took` acknowledgement)
    const histBBeforeSame = await historyHead(b)
    await a.evaluate(() => {
      const w = window as any
      const ch = w._todoer_windows.channel
      const origPost = ch.postMessage.bind(ch)
      const origOnMsg = ch.onmessage
      w.__ow_same_ask_n = null
      w.__ow_same_took_n = null
      w.__ow_same_restore = () => {
        ch.postMessage = origPost
        ch.onmessage = origOnMsg
      }
      ch.postMessage = (msg: any) => {
        if (msg?.type == 'selected' && msg?.n) w.__ow_same_ask_n = msg.n
        return origPost(msg)
      }
      ch.onmessage = (ev: any) => {
        if (ev?.data?.type == 'took' && ev?.data?.n === w.__ow_same_ask_n) w.__ow_same_took_n = ev.data.n
        return origOnMsg?.(ev)
      }
    })
    await pointerClickRow(a, rowB)
    await expect
      .poll(
        () => a.evaluate(() => { const w = window as any; return !!w.__ow_same_ask_n && w.__ow_same_took_n === w.__ow_same_ask_n }),
        { message: 're-selecting already-shown row received matching took acknowledgement', timeout: 5_000 },
      )
      .toBe(true)
    await a.evaluate(() => (window as any).__ow_same_restore?.())
    expect(await historyHead(b), 'selecting already-shown row adds no history step in showing window').toEqual(histBBeforeSame)
    expect(await historyHead(a), 'selecting already-shown row leaves list window history untouched').toEqual(histA0)

    // Negatives in showing window B (with rowB ahead in Forward so any stray push would also prune it):
    await b.goBack()
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(rowA)
    const histBBeforeNeg = await historyHead(b)
    // (i) Bare timer select in B adds no step
    await b.evaluate(
      n => new Promise<void>(r => setTimeout(() => { (window._item(n, true) as any)?.select(); r() }, 0)),
      names[11]!,
    )
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[11])
    expect(await historyHead(b), 'bare timer select in showing window adds no step and keeps final').toEqual({
      index: histBBeforeNeg.index,
      editorText: names[11],
      final: true,
    })
    // (ii) Timer select calling `_carry_channel_input` outside a BroadcastChannel message adds no step
    await b.evaluate(
      n =>
        new Promise<void>(r =>
          setTimeout(() => {
            ;(window as any)._carry_channel_input(() => (window._item(n, true) as any)?.select())()
            r()
          }, 0),
        ),
      names[12]!,
    )
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[12])
    expect(await historyHead(b), 'timer select through _carry_channel_input adds no step and keeps final').toEqual({
      index: histBBeforeNeg.index,
      editorText: names[12],
      final: true,
    })
    // (iii) Ask made from a timer in A (not within user input) reports `user: false` and adds no step in B
    const nonUserFlag = await a.evaluate(
      n =>
        new Promise<boolean | undefined>(resolve => {
          const ch = (window as any)._todoer_windows.channel
          const orig = ch.postMessage.bind(ch)
          let saw: boolean | undefined
          ch.postMessage = (msg: any) => {
            if (msg?.type == 'selected' && msg?.n) saw = msg.user
            return orig(msg)
          }
          setTimeout(() => {
            void (window as any)._todoer_windows.show(n)
            ch.postMessage = orig
            resolve(saw)
          }, 0)
        }),
      names[13]!,
    )
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[13])
    expect(
      { user: nonUserFlag, head: await historyHead(b) },
      'non-user ask from asking window carries user: false and adds no step in showing window',
    ).toEqual({
      user: false,
      head: {
        index: histBBeforeNeg.index,
        editorText: names[13],
        final: true,
      },
    })
    await b.goForward()
    await expect.poll(() => boxNow(b), { message: 'Forward entry survived timer selects and non-user ask', timeout: 5_000 }).toBe(rowB)

    // (iv) Unasked selection from target window B moves list window A's mark and writes nothing to A's history
    const histABeforeUnasked = await historyHead(a)
    const histLenABeforeUnasked = await a.evaluate(() => history.length)
    await asUser(b, n => void (window._item(n, true) as any)?.select(), names[5]!)
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe(names[5])
    await expect.poll(() => selectedRowName(a), { message: 'unasked selection moves list window A mark', timeout: 5_000 }).toBe(names[5])
    expect(await historyHead(a), 'unasked selection leaves list window history head untouched').toEqual(histABeforeUnasked)
    expect(await a.evaluate(() => history.length), 'unasked selection adds no entry to list window history').toBe(histLenABeforeUnasked)
    expect(await boxNow(a), 'unasked selection keeps #todo in list window box').toBe('#todo')

    // (v) Row ask fallback when showing window is silent: asking window opens the row locally as a final step
    await b.evaluate(() => {
      const ch = (window as any)._todoer_windows.channel
      ;(window as any).__ow_orig_ch = { onmessage: ch.onmessage, postMessage: ch.postMessage.bind(ch) }
      ch.onmessage = null
      ch.postMessage = () => {}
    })
    await a.bringToFront()
    await resetScroll(a, headerTop)
    const histABeforeFallback = await historyHead(a)
    await pointerClickRow(a, names[4]!)
    await expect.poll(() => boxNow(a), { message: 'silent peer: row ask fallback opens item locally in A', timeout: 8_000 }).toBe(names[4])
    expect(await historyHead(a), 'row ask fallback pushes a final step in asking window').toEqual({
      index: histABeforeFallback.index + 1,
      editorText: names[4],
      final: true,
    })
    await a.goBack()
    await expect.poll(() => boxNow(a), { message: 'Back after row ask fallback returns A to #todo', timeout: 5_000 }).toBe('#todo')
    expect((await historyHead(a)).index, 'Back restores _history_index before row ask fallback').toBe(histABeforeFallback.index)
    await a.goForward()
    await expect.poll(() => boxNow(a), { message: 'Forward after row ask fallback returns A to item', timeout: 5_000 }).toBe(names[4])
    await b.evaluate(() => {
      const w = window as any
      const ch = w._todoer_windows.channel
      ch.onmessage = w.__ow_orig_ch.onmessage
      ch.postMessage = w.__ow_orig_ch.postMessage
      w._todoer_windows.say('hello')
    })
    await expect.poll(() => peers(a), { message: 'A rediscovers B before step 8', timeout: 5_000 }).toBe(1)
    expect(await isOn(a), 'pre-existing link stays on after row ask fallback').toBe(true)

    // 8. Close B: selection shown in A after all; button stays whole-lit while on; timestamp survives reload; w turns off & hides button
    await allSaved(a)
    const keptSwitch = await on(a)
    expect(keptSwitch && JSON.parse(keptSwitch), 'sessionStorage stores owned link record with uid and timestamp').toEqual({
      uid: WINDOW_USER.uid,
      since: expect.any(Number),
    })
    expect(JSON.parse(keptSwitch!).since, 'stored link start timestamp is positive').toBeGreaterThan(1)
    await b.close()
    await expect.poll(() => peers(a), { message: 'closing B removes peer in A', timeout: 5_000 }).toBe(0)
    expect(await windowButton(a), 'whole-lit button stays visible alone while link is on').toEqual(LIT_BTN)
    expect(await wShortcuts(a), 'alone while link on: unlink w stays active alone').toEqual(W_UNLINK)
    await resetScroll(a, headerTop)
    expect(await clickRow(a, names[14]!), 'click row after B closed').toBe(true)
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe(names[14])
    await expect.poll(() => top(a), { message: 'with B closed, row click scrolls A to item after all', timeout: 5_000 }).toBeGreaterThan(headerTop + 300)

    await allSaved(a)
    await a.reload()
    await loaded(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(N)
    expect(await on(a), 'owned link record survives reload').toBe(keptSwitch)
    await expect
      .poll(() => windowButton(a), { message: 'whole-lit button stays visible after reload while link is on', timeout: 5_000 })
      .toEqual(LIT_BTN)
    expect(await wShortcuts(a), 'after reload while link on: unlink w stays active alone').toEqual(W_UNLINK)
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => on(a), { message: 'w turns link off while alone', timeout: 5_000 }).toBeNull()
    await expect.poll(() => windowButton(a), { message: 'button hides when unlinked alone', timeout: 5_000 }).toBeNull()
    expect(await wShortcuts(a), 'after unlinking alone: w shortcuts both inactive').toEqual(W_NONE)
    await a.keyboard.press('w')
    await a.waitForTimeout(150)
    expect([await on(a), await windowButton(a)], 'w does nothing once alone and off').toEqual([null, null])
    expect(
      await a.evaluate(() => Object.prototype.hasOwnProperty.call(document.body, 'scrollTo')),
      'body has no own scrollTo shadow once unlinked',
    ).toBe(false)
    await resetScroll(a, headerTop)
    expect(await clickRow(a, names[10]!), 'click row with no link scrolls to item').toBe(true)
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe(names[10])
    await expect
      .poll(() => top(a), { message: 'selection made with no link scrolls to the item as the app always did', timeout: 5_000 })
      .toBeGreaterThan(headerTop + 300)

    expect(dialogs, 'no unexpected dialogs in two-windows row').toEqual([])
    expect(errors, 'no console errors or pageerrors in two-windows row').toEqual([])
  } finally {
    await context.close()
  }
})

// Two linked windows, empty list: completing the sole row by `d` in the list page clears and
// scrolls the viewer page to its header top (pushing a finalized history entry via channel carry,
// without `scroll_to_target: target missing!` warnings) while the list page keeps `#todo` and its
// scroll position and drops its cyan mark.
test('linked windows: completing the last row by key in the list page clears and scrolls the viewer while the list keeps its query and place', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', LINKED_EMPTY_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(LINKED_EMPTY_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, hasTouch: false })
  const errors: string[] = []
  const warningsB: string[] = []
  const dialogs: string[] = []
  const createdIds = new Set<string>()
  let undeleted = 0
  const watch = (page: Page, tag: string) => {
    page.on('dialog', dialog => {
      if (dialog.type() != 'beforeunload') dialogs.push(`${tag} ${dialog.type()}: ${dialog.message()}`)
      void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
    })
    page.on('console', msg => {
      if (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text())) errors.push(`${tag}: ${msg.text()}`)
      if (tag == 'B' && msg.type() == 'warning' && msg.text().includes('scroll_to_target')) warningsB.push(msg.text())
    })
    page.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  const recordSavedIds = async (page: Page) => {
    const ids = await page.evaluate(() =>
      ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[],
    )
    for (const id of ids) createdIds.add(id)
  }
  const saved = async (page: Page) => {
    await expect
      .poll(
        () => page.evaluate(() => window.__items.every((item: any) => item.savedId && !item.saving && !item.saveTask && !item.unackedWrites?.length)),
        { message: 'all items saved and settled', timeout: 60_000 },
      )
      .toBe(true)
    await recordSavedIds(page)
  }
  const peers = (page: Page) => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? -1)
  const mainRowNames = (page: Page) =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      )
    })
  const rowLocator = (page: Page, label: string) =>
    page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: label }).locator('.list-item')
  const tallBody = (prefix: string) => Array.from({ length: 45 }, (_, i) => `${prefix} line ${i + 1}`).join('\n')
  const scrollDown = async (page: Page, headerTop: number, offset: number, label: string) => {
    const want = headerTop + offset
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
  const itemSavedText = (page: Page, label: string) =>
    page.evaluate(name => ((window as any).__items as any[]).find(i => i.labelText == name)?.savedText ?? '', label)

  const a = await context.newPage()
  let bPage: Page | null = null
  watch(a, 'A')
  try {
    expect(await interceptMindItems(a), 'mind.items local checkout on A').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, LINKED_EMPTY_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    await saved(a)
    await a.reload()
    await loaded(a)

    // tall pinned non-todo fillers keep both `#todo` (list) and `''` (viewer) scrollable past headerTop
    for (const label of ['#lke_pad1', '#lke_pad2']) {
      await a.evaluate(t => void window._create(t), `${label} #_pin\n${tallBody(label)}`)
    }
    await a.evaluate(() => void window._create('#done completed items'))
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { message: 'both todoer widgets mounted on A', timeout: 30_000 }).toBe(2)
    await a.evaluate(t => void window._create(t), `#lke_solo\n#todo linked solo item\n${tallBody('solo')}`)
    await saved(a)
    await expect.poll(() => mainRowNames(a), { message: 'A lists only #lke_solo', timeout: 10_000 }).toEqual(['#lke_solo'])

    const baseUrl = a.url().replace(/[?#].*$/, '')
    const b = (bPage = await context.newPage())
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(baseUrl)
    await loaded(b)
    await expect.poll(() => mainRowNames(b), { message: 'B lists only #lke_solo', timeout: 30_000 }).toEqual(['#lke_solo'])
    await expect.poll(async () => [await peers(a), await peers(b)], { message: 'A and B discover each other', timeout: 15_000 }).toEqual([1, 1])
    errors.length = 0
    warningsB.length = 0

    // A is the list window (`#todo`), link on via `w`, click row in A to open `#lke_solo` in viewer B
    await userSet(a, '#todo')
    await expect(mindbox(a), 'A holds #todo list query').toHaveValue('#todo', { timeout: 10_000 })
    await a.bringToFront()
    await a.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await a.keyboard.press('w')
    await expect.poll(() => a.evaluate(() => !!sessionStorage.getItem('mindpage_todoer_send')), { message: 'link enabled on A', timeout: 5_000 }).toBe(true)

    await expect(rowLocator(a, '#lke_solo'), '#lke_solo row visible on A').toBeVisible({ timeout: 10_000 })
    await rowLocator(a, '#lke_solo').click()
    await expect(mindbox(b), 'viewer B opens #lke_solo').toHaveValue('#lke_solo', { timeout: 10_000 })
    await expect(b.locator('.container.target'), '#lke_solo target visible on B').toBeVisible({ timeout: 10_000 })
    await expect(mindbox(a), 'list A keeps #todo after row click').toHaveValue('#todo', { timeout: 5_000 })
    await expect(a.locator('.todoer-widget .list-item-container.selected.other'), 'A marks #lke_solo cyan').toHaveCount(1, { timeout: 10_000 })
    await expect(a.locator('.todoer-bin-buttons button.done'), 'done button visible on A').toBeVisible({ timeout: 10_000 })

    // scroll both pages below their header tops so neither is at top before `d`
    const headerTopB = await header(b)
    await scrollDown(b, headerTopB, 350, 'viewer B before done')
    const viewerScroll = await top(b)

    await a.bringToFront()
    const headerTopA = await header(a)
    await scrollDown(a, headerTopA, 200, 'list A before done')
    const listScroll = await top(a)

    await a.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await a.keyboard.press('d')

    await expect.poll(() => itemSavedText(a, '#lke_solo'), { message: '#lke_solo marked #done on A', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => itemSavedText(b, '#lke_solo'), { message: '#lke_solo marked #done on B', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => mainRowNames(a), { message: 'A main list emptied', timeout: 10_000 }).toEqual([])
    await expect.poll(() => a.evaluate(() => !(window as any)._todoer_bin_busy), { message: 'done press settled on A', timeout: 10_000 }).toBe(true)

    // viewer B is cleared and scrolled to its header top (without browser clamping)
    await expect(mindbox(b), 'viewer B MindBox cleared').toHaveValue('', { timeout: 10_000 })
    await at(b, () => header(b), 'viewer B scrolled to header top')
    await recorded(b)
    expect(
      await b.evaluate(() => document.body.scrollHeight - document.body.clientHeight),
      'viewer B remains scrollable past header after clear',
    ).toBeGreaterThanOrEqual(headerTopB + 350)
    const clearedEntryB = await b.evaluate(() => {
      const h = (window as any)._history
      const idx = (window as any)._history_index
      return { text: h[idx]?.editorText, final: h[idx]?.final, scroll: h[idx]?.scrollPosition }
    })
    expect([clearedEntryB.text, clearedEntryB.final], 'viewer B pushed finalized empty-query history entry').toEqual(['', true])
    expect(Math.abs(clearedEntryB.scroll - headerTopB), 'viewer B cleared entry recorded header top').toBeLessThanOrEqual(2)

    // list A keeps `#todo`, keeps its scroll place, drops its cyan mark and item bin buttons
    await expect(mindbox(a), 'list A keeps #todo').toHaveValue('#todo')
    expect(
      await a.evaluate(() => document.body.scrollHeight - document.body.clientHeight),
      'list A remains scrollable past saved scroll position',
    ).toBeGreaterThanOrEqual(listScroll)
    await at(a, async () => listScroll, 'list A stayed at its scroll position')
    await expect(a.locator('.todoer-widget').first(), 'list A main widget still visible').toBeVisible()
    await expect(a.locator('.todoer-widget .list-item-container.selected'), 'list A dropped cyan mark').toHaveCount(0)
    await expect.poll(() => a.evaluate(() => (window as any)._todoer_windows?.shown ?? null), { message: 'list A cleared windows.shown', timeout: 5_000 }).toBeNull()
    await expect(a.locator('.todoer-bin-buttons button.done'), 'list A dropped done button').toHaveCount(0)

    // Back in viewer B returns to `#lke_solo` and its pre-clear scroll position (carried channel input)
    await b.bringToFront()
    await b.goBack()
    await expect(mindbox(b), 'Back in viewer B restores #lke_solo').toHaveValue('#lke_solo', { timeout: 10_000 })
    await at(b, async () => viewerScroll, 'Back in viewer B restores pre-clear scroll position')

    // Viewer-side press: create a hidden-tagged `#_todo` result (`#lke_mover`, matched by `#todo`
    // search without entering the todoer widget) ranked below a fresh sole todo `#lke_solo2`.
    // Completing `#lke_solo2` from viewer B must clear B and keep scrolled passive list A steady
    // even as `#lke_mover` moves up above A's viewport.
    await a.evaluate(t => void window._create(t), `#lke_pad3\n#_todo bottom filler\n${tallBody('pad3')}\n${tallBody('pad3b')}`)
    await saved(a)
    await a.evaluate(t => void window._create(t), `#lke_mover\n#_todo mover result\n${tallBody('mover')}`)
    await saved(a)
    await a.evaluate(t => void window._create(t), `#lke_solo2\n#todo linked viewer solo item\n${tallBody('solo2')}`)
    await saved(a)
    await expect.poll(() => mainRowNames(a), { message: 'A lists only #lke_solo2', timeout: 10_000 }).toEqual(['#lke_solo2'])
    await expect.poll(() => mainRowNames(b), { message: 'B lists only #lke_solo2', timeout: 15_000 }).toEqual(['#lke_solo2'])
    await a.bringToFront()
    await expect(rowLocator(a, '#lke_solo2'), '#lke_solo2 row visible on A').toBeVisible({ timeout: 10_000 })
    await rowLocator(a, '#lke_solo2').click()
    await expect(mindbox(b), 'viewer B opens #lke_solo2').toHaveValue('#lke_solo2', { timeout: 10_000 })
    await expect(b.locator('.container.target'), '#lke_solo2 target visible on B').toBeVisible({ timeout: 10_000 })
    await expect(mindbox(a), 'list A keeps #todo before viewer press').toHaveValue('#todo', { timeout: 5_000 })
    await expect(a.locator('.todoer-widget .list-item-container.selected.other'), 'A marks #lke_solo2 cyan').toHaveCount(1, { timeout: 10_000 })

    const resultTopOnA = (label: string) =>
      a.evaluate(name => {
        const it = ((window as any).__items as any[]).find(i => i.labelText == name)
        const el = it ? (document.querySelector('#super-container-' + it.id) as HTMLElement | null) : null
        return el && !el.closest('#cache-div, .column.hidden') && !el.classList.contains('hidden') ? el.offsetTop : -1
      }, label)
    await expect.poll(() => resultTopOnA('#lke_solo2'), { message: '#lke_solo2 rendered in A #todo results', timeout: 10_000 }).toBeGreaterThanOrEqual(0)
    await expect.poll(() => resultTopOnA('#lke_mover'), { message: '#lke_mover rendered in A #todo results', timeout: 10_000 }).toBeGreaterThanOrEqual(0)
    const solo2TopBefore = await resultTopOnA('#lke_solo2')
    const moverTopBefore = await resultTopOnA('#lke_mover')
    expect(moverTopBefore, '#lke_mover starts below #lke_solo2 on A').toBeGreaterThan(solo2TopBefore)

    // Scroll A just above #lke_mover's initial top so #lke_mover jumps well above A's viewport when #lke_solo2 leaves `#todo`
    const targetOffsetA = Math.max(300, moverTopBefore - headerTopA - 150)
    await scrollDown(a, headerTopA, targetOffsetA, 'passive list A before viewer done')
    const listScroll2 = await top(a)
    expect(listScroll2, 'list A scrolled past #lke_solo2 slot').toBeGreaterThan(solo2TopBefore)

    await b.bringToFront()
    await scrollDown(b, headerTopB, 350, 'viewer B before viewer done')
    await b.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await b.keyboard.press('d')

    await expect.poll(() => itemSavedText(b, '#lke_solo2'), { message: '#lke_solo2 marked #done on B', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => itemSavedText(a, '#lke_solo2'), { message: '#lke_solo2 marked #done on A', timeout: 15_000 }).toContain('#done')
    await expect.poll(() => mainRowNames(b), { message: 'B main list emptied after viewer press', timeout: 10_000 }).toEqual([])
    await expect.poll(() => mainRowNames(a), { message: 'A main list emptied after viewer press', timeout: 10_000 }).toEqual([])
    await expect.poll(() => b.evaluate(() => !(window as any)._todoer_bin_busy), { message: 'viewer done press settled on B', timeout: 10_000 }).toBe(true)

    await expect(mindbox(b), 'viewer B cleared after viewer press').toHaveValue('', { timeout: 10_000 })
    await at(b, () => header(b), 'viewer B scrolled to header top after viewer press')

    // Confirm #lke_mover stayed visible and moved above both its initial top and list A's viewport in one reading
    const moverLimit = Math.min(moverTopBefore, listScroll2)
    await expect
      .poll(
        async () => {
          const y = await resultTopOnA('#lke_mover')
          return y >= 0 && y < moverLimit ? 'moved' : `top=${y}, want 0 <= top < ${moverLimit}`
        },
        { message: '#lke_mover visible and moved above both initial top and list A viewport', timeout: 10_000 },
      )
      .toBe('moved')
    await a.evaluate(() => (window as any)._update_dom?.())
    await expect
      .poll(() => a.evaluate(() => !(window as any)._todoer_windows?.hold), { message: 'list A scroll hold settled', timeout: 10_000 })
      .toBe(true)
    await expect(mindbox(a), 'passive list A keeps #todo after viewer press').toHaveValue('#todo')
    expect(
      await a.evaluate(() => document.body.scrollHeight - document.body.clientHeight),
      'passive list A remains scrollable past saved scroll position',
    ).toBeGreaterThanOrEqual(listScroll2)
    await at(a, async () => listScroll2, 'passive list A stayed at its scroll position through remote re-rank')
    await expect(a.locator('.todoer-widget .list-item-container.selected'), 'passive list A dropped cyan mark').toHaveCount(0)
    await expect.poll(() => a.evaluate(() => (window as any)._todoer_windows?.shown ?? null), { message: 'passive list A cleared windows.shown', timeout: 5_000 }).toBeNull()
    await expect(a.locator('.todoer-bin-buttons button.done'), 'passive list A dropped done button').toHaveCount(0)
    await saved(a)
  } finally {
    await bPage?.close().catch(() => {})
    const left = await a
      .evaluate(() => {
        const all = ((window as any).__items as any[]) ?? []
        const ids = all.map(i => i.savedId).filter(Boolean) as string[]
        const ordered = [...all].sort((x, y) => (x.labelText == '#done' ? 1 : 0) - (y.labelText == '#done' ? 1 : 0))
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
      .doc(LINKED_EMPTY_USER.uid)
      .delete()
      .catch(() => void undeleted++)
    await context.close()
  }
  expect(undeleted, 'known item docs and user doc deleted on the server').toBe(0)
  expect(warningsB, 'no scroll_to_target warnings on viewer B').toEqual([])
  expect(dialogs, 'no unexpected dialogs on linked empty-list row').toEqual([])
  expect(errors, 'no console errors or pageerrors on linked empty-list row').toEqual([])
})

// Three windows share one link: cyan row appears in every window without an item, a row selected
// in the third page opens in the page that shows an item with the third page's query untouched,
// and clicking the link button in the third page turns the link off for all three.
test('three windows share one link: third page marks cyan row, routes clicks to showing page, and unlinks all three', async ({ browser }) => {
  const PLAIN_D = 'M1.5 3.5h5.5v9h-5.5zM9 3.5h5.5v9H9z'
  const PLAIN_BTN = { title: 'Link with the other window (w)', d: PLAIN_D, color: 'rgba(255, 255, 255, 0.25)' }
  const LIT_BTN = { title: 'Linked with the other window. Unlink (w)', d: PLAIN_D, color: 'rgb(102, 255, 255)' }
  const GREEN_FRAME = '1px solid rgb(102, 204, 102)'
  const GREEN_TINT = 'rgba(102, 204, 102, 0.1)'
  const CYAN_FRAME = '1px solid rgb(102, 255, 255)'
  const CYAN_TINT = 'rgba(102, 255, 255, 0.1)'
  const context = await browser.newContext({ viewport: { width: 1100, height: 600 }, deviceScaleFactor: 1, hasTouch: false })
  const errors: string[] = []
  const rowDialogs: string[] = []
  const watch = (page: Page, tag: string) => {
    page.on('dialog', dialog => {
      if (dialog.type() != 'beforeunload') rowDialogs.push(`${tag} ${dialog.type()}: ${dialog.message()}`)
      void dialog.accept()
    })
    page.on('console', msg => void (msg.type() == 'error' && !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) && errors.push(`${tag}: ${msg.text()}`)))
    page.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  const boxNow = (page: Page) => page.evaluate(() => (window as any).MindBox.get().trim())
  const peers = (page: Page) => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? -1)
  const on = (page: Page) => page.evaluate(() => sessionStorage.getItem('mindpage_todoer_send'))
  const windowButton = (page: Page) =>
    page.evaluate(() => {
      const btn = document.querySelector('.todoer-bin-buttons button.window') as HTMLElement | null
      if (!btn) return null
      return { title: btn.title, d: btn.querySelector('path')?.getAttribute('d') ?? '', color: getComputedStyle(btn).color }
    })
  const clickWindowButton = (page: Page) =>
    page.evaluate(() => {
      const btn = document.querySelector('.todoer-bin-buttons button.window') as HTMLElement | null
      btn?.click()
      return !!btn
    })
  const rowNames = (page: Page) =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const selectedRow = (page: Page) =>
    page.evaluate(() => {
      const r = [...document.querySelectorAll('.todoer-widget .list-item-container.selected')].find(
        el => !el.closest('#cache-div, .column.hidden, .super-container.hidden'),
      )
      const li = r?.querySelector(':scope > .list-item') as HTMLElement | null
      if (!r || !li) return null
      const c = getComputedStyle(li)
      return {
        name: window._item(r.getAttribute('data-id')!, true)?.name ?? null,
        other: r.classList.contains('other'),
        bg: c.backgroundColor,
        border: c.border,
      }
    })
  const clickRow = (page: Page, name: string) =>
    page.evaluate(n => {
      const id = window._item(n, true)?.id
      const row = [...document.querySelectorAll('.todoer-widget .list-item-container')].find(
        r => !r.closest('#cache-div, .column.hidden, .super-container.hidden') && r.getAttribute('data-id') == id,
      )
      ;(row?.querySelector('.list-item') as HTMLElement | null)?.click()
      return !!row
    }, name)
  const allSaved = (page: Page) =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  const a = await context.newPage()
  a.setDefaultTimeout(8_000)
  watch(a, 'A')
  try {
    expect(await interceptMindItems(a), 'mind.items local checkout on A').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, THREE_WINDOW_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    await allSaved(a)
    await a.reload()
    await loaded(a)
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await a.evaluate(() => {
      for (let i = 1; i <= 3; i++) window._create(`#tw_${i}\n#todo three-window todo ${i}`)
    })
    await expect.poll(() => savedId(a, '#tw_3'), { timeout: 60_000 }).toBeTruthy()
    await allSaved(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(3)
    await a.reload()
    await loaded(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(3)
    const baseUrl = a.url().replace(/[?#].*$/, '')

    const openPeer = async (tag: string) => {
      const p = await context.newPage()
      p.setDefaultTimeout(8_000)
      watch(p, tag)
      expect(await interceptMindItems(p), `mind.items local checkout on ${tag}`).toBe(true)
      await p.goto(baseUrl)
      await loaded(p)
      await expect.poll(async () => (await rowNames(p)).length, { timeout: 30_000 }).toBe(3)
      return p
    }
    const b = await openPeer('B')
    const c = await openPeer('C')
    await expect.poll(async () => [await peers(a), await peers(b), await peers(c)], { message: 'all three pages discover each other', timeout: 15_000 }).toEqual([2, 2, 2])
    errors.length = 0

    await userSet(a, '#todo')
    await userSet(b, '#tw_1')
    await userSet(c, '#todo')
    await expect.poll(async () => [await boxNow(a), await boxNow(b), await boxNow(c)], { timeout: 5_000 }).toEqual(['#todo', '#tw_1', '#todo'])

    // Link from A -> all three buttons light cyan, A and third page C mark #tw_1 cyan while B marks #tw_1 green
    expect(await clickWindowButton(a), 'click link button in A').toBe(true)
    await expect.poll(async () => [await windowButton(a), await windowButton(b), await windowButton(c)], { message: 'link button lit in all three pages', timeout: 5_000 }).toEqual([LIT_BTN, LIT_BTN, LIT_BTN])
    await expect.poll(() => selectedRow(a), { message: 'A marks #tw_1 cyan', timeout: 5_000 }).toEqual({ name: '#tw_1', other: true, bg: CYAN_TINT, border: CYAN_FRAME })
    await expect.poll(() => selectedRow(b), { message: 'B marks #tw_1 green', timeout: 5_000 }).toEqual({ name: '#tw_1', other: false, bg: GREEN_TINT, border: GREEN_FRAME })
    await expect.poll(() => selectedRow(c), { message: 'third page C marks #tw_1 cyan', timeout: 5_000 }).toEqual({ name: '#tw_1', other: true, bg: CYAN_TINT, border: CYAN_FRAME })
    expect(await boxNow(c), 'third page C query untouched').toBe('#todo')

    // Click #tw_2 in third page C -> opens in showing page B, A and C stay on #todo and mark #tw_2 cyan
    await c.bringToFront()
    expect(await clickRow(c, '#tw_2'), 'click #tw_2 in third page C').toBe(true)
    await expect.poll(() => boxNow(b), { message: 'showing page B opens #tw_2 clicked in C', timeout: 5_000 }).toBe('#tw_2')
    expect(await boxNow(a), 'A keeps #todo').toBe('#todo')
    expect(await boxNow(c), 'third page C keeps #todo').toBe('#todo')
    await expect.poll(() => selectedRow(a), { message: 'A cyan moves to #tw_2', timeout: 5_000 }).toEqual({ name: '#tw_2', other: true, bg: CYAN_TINT, border: CYAN_FRAME })
    await expect.poll(() => selectedRow(b), { message: 'B green moves to #tw_2', timeout: 5_000 }).toEqual({ name: '#tw_2', other: false, bg: GREEN_TINT, border: GREEN_FRAME })
    await expect.poll(() => selectedRow(c), { message: 'C cyan moves to #tw_2', timeout: 5_000 }).toEqual({ name: '#tw_2', other: true, bg: CYAN_TINT, border: CYAN_FRAME })

    // Click link button in third page C (non-holder) -> turns link off for all three and clears cyan marks
    expect(await clickWindowButton(c), 'click link button in third page C to unlink all').toBe(true)
    await expect.poll(async () => [await windowButton(a), await windowButton(b), await windowButton(c)], { message: 'all three buttons return plain', timeout: 5_000 }).toEqual([PLAIN_BTN, PLAIN_BTN, PLAIN_BTN])
    await expect.poll(async () => [await on(a), await on(b), await on(c)], { message: 'stored switch cleared everywhere', timeout: 5_000 }).toEqual([null, null, null])
    await expect.poll(async () => [await selectedRow(a), await selectedRow(c)], { message: 'cyan marks cleared in A and C', timeout: 5_000 }).toEqual([null, null])
    expect(await selectedRow(b), 'B keeps own green mark #tw_2').toEqual({ name: '#tw_2', other: false, bg: GREEN_TINT, border: GREEN_FRAME })

    expect(rowDialogs, 'no unexpected dialogs in three-windows row').toEqual([])
    expect(errors, 'no console errors or pageerrors in three-windows row').toEqual([])
  } finally {
    await context.close()
  }
})

// Shift+click on tags, todoer rows, and item numbers across windows of one account:
// unlinked tag Shift+click links and opens in the other window keeping caller query & scroll;
// linked tag Shift+click (from holder and non-holder) reuses the link; a third window leaves the
// non-selected window untouched; targeted row Shift+click links if needed, switches caller to the
// todo list (even for the caller's own target), and shows the item in the other window; non-single
// tags (missing, ambiguous, search, and the log tag though one item is labelled so) open as a
// search query in the other window (linking if needed, keeping caller query & scroll, pushing
// a final history step in B like an asked item); Shift+click on an unnamed item's number opens
// it by id reference in the other window (linking if needed, keeping caller query & scroll,
// surviving a later Item mount), while plain clicks on numbers stay untouched by the todoer;
// plain/other-modifier clicks and tags inside an open editor stay regular clicks; and a silent
// peer falls back once after SEND_ACK_MS (for item/search tags, and for numbers with Shift alone
// so an already-selected item is never moved by the fallback).
test('Shift+click on a tag or todoer row opens the item or search in the other window, links if needed, leaves modifiers untouched, and falls back after silence', async ({
  browser,
}) => {
  const PLAIN_D = 'M1.5 3.5h5.5v9h-5.5zM9 3.5h5.5v9H9z'
  const PLAIN_BTN = {
    title: 'Link with the other window (w)',
    d: PLAIN_D,
    color: 'rgba(255, 255, 255, 0.25)',
  }
  const LIT_BTN = {
    title: 'Linked with the other window. Unlink (w)',
    d: PLAIN_D,
    color: 'rgb(102, 255, 255)',
  }
  const context = await browser.newContext({ viewport: { width: 1100, height: 680 }, deviceScaleFactor: 1, hasTouch: false })
  const a = await context.newPage()
  a.setDefaultTimeout(8_000)
  const errors: string[] = []
  const dialogs: string[] = []
  const watch = (page: Page, tag: string) => {
    page.on('dialog', dialog => {
      if (dialog.type() != 'beforeunload') dialogs.push(`${tag} ${dialog.type()}: ${dialog.message()}`)
      void dialog.accept()
    })
    page.on(
      'console',
      msg =>
        void (
          msg.type() == 'error' &&
          !/ERR_NAME_NOT_RESOLVED|#template\/example|\[#sc_hub\] error indication due to: 1 missing tag: #sc_missing/.test(msg.text()) &&
          errors.push(`${tag}: ${msg.text()}`)
        ),
    )
    page.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  watch(a, 'A')

  const boxRaw = (page: Page) => page.evaluate(() => (window as any).MindBox.get() as string)
  const boxNow = (page: Page) => page.evaluate(() => ((window as any).MindBox.get() as string).trim())
  const top = (page: Page) => page.evaluate(() => Math.round(document.body.scrollTop))
  const unfocus = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  const peers = (page: Page) => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? -1)
  const myId = (page: Page) => page.evaluate(() => (window as any)._todoer_windows?.me as string)
  const on = (page: Page) => page.evaluate(() => sessionStorage.getItem('mindpage_todoer_send'))
  const isOn = async (page: Page) => {
    const raw = await on(page)
    if (!raw) return false
    try {
      const p = JSON.parse(raw)
      return p?.uid === SHIFT_CLICK_USER.uid && Number(p?.since) > 0
    } catch {
      return false
    }
  }
  const windowButton = (page: Page) =>
    page.evaluate(() => {
      const btn = document.querySelector('.todoer-bin-buttons button.window') as HTMLElement | null
      if (!btn) return null
      return {
        title: btn.title,
        d: btn.querySelector('path')?.getAttribute('d') ?? '',
        color: getComputedStyle(btn).color,
      }
    })
  const rowNames = (page: Page) =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const allSaved = (page: Page) =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  // Press at horizontal fraction `frac` of a visible mark inside the current target item without auto-scrolling
  const clickMarkAt = async (page: Page, title: string, modifiers: Array<'Shift' | 'Alt' | 'Control' | 'Meta'> = [], frac = 0.5) => {
    const pt = await page.evaluate(
      ([tag, f]) => {
        const marks = [...document.querySelectorAll(`.column:not(.hidden) .container.target mark[title="${tag}"]`)] as HTMLElement[]
        const mark = marks.find(m => !m.closest('.todoer-widget, .editor') && m.getBoundingClientRect().width > 0)
        if (!mark) return null
        const r = mark.getBoundingClientRect()
        return { x: r.left + r.width * f, y: r.top + r.height / 2, top: r.top, bottom: r.bottom, ih: window.innerHeight, width: r.width }
      },
      [title, frac] as const,
    )
    expect(pt, `visible mark for ${title}`).not.toBeNull()
    expect(pt!.top >= 0 && pt!.bottom <= pt!.ih, `mark ${title} is in viewport before click`).toBe(true)
    for (const m of modifiers) await page.keyboard.down(m)
    await page.mouse.click(pt!.x, pt!.y)
    for (const m of [...modifiers].reverse()) await page.keyboard.up(m)
    return pt!
  }

  // Click the text body of a todoer row (clear of its leading marks) without auto-scrolling
  const clickRowText = async (page: Page, name: string, shift = false) => {
    const pt = await page.evaluate(label => {
      const id = window._item(label, true)?.id
      const row = [...document.querySelectorAll('.todoer-widget .list-item-container')].find(
        r => !r.closest('#cache-div, .column.hidden, .super-container.hidden') && r.getAttribute('data-id') == id,
      )
      const li = row?.querySelector('.list-item') as HTMLElement | null
      if (!li) return null
      const r = li.getBoundingClientRect()
      const marks = [...li.querySelectorAll('mark')].map(m => m.getBoundingClientRect().right)
      const left = Math.max(r.left + 8, ...(marks.length ? marks.map(x => x + 12) : []))
      const x = Math.min(r.right - 8, left + 20)
      const y = r.top + r.height / 2
      const hit = document.elementFromPoint(x, y)
      return { x, y, top: r.top, bottom: r.bottom, ih: window.innerHeight, onMark: !!hit?.closest?.('mark') }
    }, name)
    expect(pt, `visible todoer row for ${name}`).not.toBeNull()
    expect(pt!.top >= 0 && pt!.bottom <= pt!.ih, `row ${name} is in viewport before click`).toBe(true)
    expect(pt!.onMark, `row ${name} click lands on row text, not on a tag mark`).toBe(false)
    if (shift) await page.keyboard.down('Shift')
    await page.mouse.click(pt!.x, pt!.y)
    if (shift) await page.keyboard.up('Shift')
  }

  // Scroll page so #sc_hub's tag line sits comfortably inside the viewport well past headerTop
  const placeHub = async (page: Page, headerTop: number) => {
    await userSet(page, '#sc_hub')
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const m = document.querySelector('.column:not(.hidden) .container.target mark[title="#sc_one"]') as HTMLElement | null
            return !!document.querySelector('.column:not(.hidden) .container.target mark.label[title="#sc_hub"]') && !!m && m.getBoundingClientRect().width > 0
          }),
        { timeout: 5_000 },
      )
      .toBe(true)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    const targetY = await page.evaluate(hTop => {
      const mark = document.querySelector('.column:not(.hidden) .container.target mark[title="#sc_one"]') as HTMLElement | null
      if (!mark) return null
      const pageY = mark.getBoundingClientRect().top + document.body.scrollTop
      return Math.max(hTop + 140, Math.round(pageY - 220))
    }, headerTop)
    expect(targetY, '#sc_hub tag line position').not.toBeNull()
    await page.evaluate(y => void (document.body.scrollTop = y), targetY!)
    await expect.poll(() => top(page), { timeout: 3_000 }).toBe(targetY!)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    return targetY!
  }

  try {
    expect(await interceptMindItems(a), 'mind.items local checkout required').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, SHIFT_CLICK_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)
    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    await allSaved(a)
    await a.reload()
    await loaded(a)
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)

    await a.evaluate(() => {
      const pad = (label: string, n: number) => Array.from({ length: n }, (_, i) => `${label} filler line ${i + 1}`).join('\n')
      const inert = (body: string) => `<!--inert-->\n${body}\n<!--/inert-->`
      window._create(`#sc_hub\n${pad('top', 24)}\n#sc_one #sc_two #sc_three #sc_par/kid #sc_missing #sc_dup #sc_search #log\n${pad('bot', 24)}`)
      window._create('#sc_one\nfirst target item referencing #sc_search')
      window._create('#sc_two\nsecond target item referencing #sc_search and #sc_four')
      window._create('#sc_three\nthird target item')
      window._create('#sc_four\nfourth target item')
      window._create('#sc_par\nparent item of nested tag')
      window._create('#sc_par/kid\nchild item of nested tag')
      window._create(`#sc_frame\nanchor sentence above inert block\n\n${inert('see #sc_one and #sc_two here')}`)
      window._create(`#sc_tagblock\n[\n${inert('block inside outer tag link')}\n](#sc_four)`)
      window._create('#sc_dup\nfirst duplicate label item')
      window._create('#sc_dup\nsecond duplicate label item')
      window._create('#log\nthe one log entry of this account')
      window._create('#sc_t1\n#todo first todo task for shift click')
      window._create('#sc_t2\n#todo second todo task for shift click')
      window._create('#sc_t3\n#todo third todo task for shift click')
    })
    await expect.poll(() => savedId(a, '#sc_t3'), { timeout: 60_000 }).toBeTruthy()
    await allSaved(a)
    await a.reload()
    await loaded(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(3)
    errors.length = 0

    const headerTop = await a.evaluate(() => Math.round((document.querySelector('.header') as HTMLElement).offsetTop))

    // Open second window B of the same account
    const b = await context.newPage()
    b.setDefaultTimeout(8_000)
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await expect.poll(async () => (await rowNames(b)).length, { timeout: 30_000 }).toBe(3)
    await expect.poll(async () => [await peers(a), await peers(b)], { message: 'A and B discover each other', timeout: 15_000 }).toEqual([1, 1])

    // 1. Unlinked windows: Shift+click on #sc_one in A -> links A & B, B shows #sc_one, A keeps #sc_hub & its scroll place
    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')
    const histBeforeItemB = await b.evaluate(() => [(window as any)._history_index ?? 0, history.length])
    await a.bringToFront()
    const savedScroll = await placeHub(a, headerTop)
    expect(savedScroll, 'A is genuinely scrolled past headerTop').toBeGreaterThan(headerTop + 100)
    expect([await isOn(a), await isOn(b)], 'A and B start unlinked').toEqual([false, false])

    await clickMarkAt(a, '#sc_one', ['Shift'])
    await expect.poll(() => isOn(a), { message: 'unlinked Shift+click links A', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(a), { message: 'A link button turns cyan', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(b), { message: 'B link button turns cyan', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => boxNow(b), { message: 'B opens #sc_one', timeout: 5_000 }).toBe('#sc_one')
    expect(
      await b.evaluate(() => [(window as any)._history_index ?? 0, history.length, history.state?.editorText ?? null, !!history.state?.final]),
      'asked item take pushes a final step in B with #sc_one',
    ).toEqual([histBeforeItemB[0] + 1, histBeforeItemB[1] + 1, '#sc_one', true])
    await a.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await boxNow(a), 'A keeps its query on tag Shift+click').toBe('#sc_hub')
    expect(Math.abs((await top(a)) - savedScroll), 'A keeps its scroll place on tag Shift+click').toBeLessThanOrEqual(2)
    await b.goBack()
    await expect.poll(() => boxNow(b), { message: 'Back in B after Shift+click item returns to #sc_three', timeout: 5_000 }).toBe('#sc_three')
    await b.goForward()
    await expect.poll(() => boxNow(b), { message: 'Forward in B returns to #sc_one', timeout: 5_000 }).toBe('#sc_one')

    // 2. Link made a moment before: Shift+click on #sc_two in A reuses link, B opens #sc_two, A keeps query & scroll;
    //    then Shift+click on #sc_four in non-holder B opens #sc_four in A keeping B on #sc_two
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'unlink before step 2', timeout: 5_000 }).toBe(false)
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(PLAIN_BTN)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'fresh link made a moment before Shift+click', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(LIT_BTN)
    const linkRecord = await on(a)

    await clickMarkAt(a, '#sc_two', ['Shift'])
    await expect.poll(() => boxNow(b), { message: 'already-linked B opens #sc_two', timeout: 5_000 }).toBe('#sc_two')
    await a.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await boxNow(a), 'already-linked A keeps its query').toBe('#sc_hub')
    expect(Math.abs((await top(a)) - savedScroll), 'already-linked A keeps its scroll place').toBeLessThanOrEqual(2)
    expect(await on(a), 'already-linked A reuses existing link record').toBe(linkRecord)

    // Non-holder B Shift+clicks #sc_four -> A opens #sc_four, B stays on #sc_two
    await b.bringToFront()
    await expect
      .poll(
        () =>
          b.evaluate(() => {
            const m = [...document.querySelectorAll('.column:not(.hidden) .container.target mark[title="#sc_four"]')].find(
              el => !el.closest('.todoer-widget, .editor'),
            )
            return m ? m.getBoundingClientRect().width > 0 : false
          }),
        { timeout: 5_000 },
      )
      .toBe(true)
    await clickMarkAt(b, '#sc_four', ['Shift'])
    await expect.poll(() => boxNow(a), { message: 'non-holder B Shift+click opens #sc_four in A', timeout: 5_000 }).toBe('#sc_four')
    expect(await boxNow(b), 'non-holder B keeps its own query').toBe('#sc_two')

    // 3. With a third window C open: the peer the channel would use (B, used more recently than C) takes it, C does not move
    await a.bringToFront()
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'unlink before opening third window C', timeout: 5_000 }).toBe(false)
    const c = await context.newPage()
    c.setDefaultTimeout(8_000)
    watch(c, 'C')
    expect(await interceptMindItems(c), 'mind.items local checkout on C').toBe(true)
    await c.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(c)
    await expect.poll(async () => (await rowNames(c)).length, { timeout: 30_000 }).toBe(3)
    await expect.poll(async () => [await peers(a), await peers(b), await peers(c)], { message: 'all three windows discover each other', timeout: 15_000 }).toEqual([2, 2, 2])

    await userSet(b, '#sc_three')
    await userSet(c, '#sc_four')
    await expect.poll(async () => [await boxNow(b), await boxNow(c)], { timeout: 5_000 }).toEqual(['#sc_three', '#sc_four'])
    const idB = await myId(b)
    const idC = await myId(c)
    // Make B strictly more recently used than C in A's peer table (used broadcasts at most once per second)
    await c.bringToFront()
    await c.waitForTimeout(1_100)
    await b.bringToFront()
    await b.mouse.click(20, 20)
    await expect
      .poll(
        () =>
          a.evaluate(
            ([bId, cId]) => {
              const p = (window as any)._todoer_windows?.peers
              return (p?.get(bId)?.used ?? 0) > (p?.get(cId)?.used ?? 0)
            },
            [idB, idC],
          ),
        { message: 'A sees B as more recently used than C', timeout: 10_000 },
      )
      .toBe(true)

    await a.bringToFront()
    const scroll3 = await placeHub(a, headerTop)
    await clickMarkAt(a, '#sc_one', ['Shift'])
    await expect.poll(() => boxNow(b), { message: 'third window: channel peer B takes #sc_one', timeout: 5_000 }).toBe('#sc_one')
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(LIT_BTN)
    await c.waitForTimeout(250)
    expect(await boxNow(c), 'third window: non-selected window C does not move').toBe('#sc_four')
    await expect.poll(() => windowButton(c), { message: 'third window: C is linked once confirmed', timeout: 5_000 }).toEqual(LIT_BTN)
    expect(await boxNow(a), 'third window: A keeps #sc_hub').toBe('#sc_hub')
    expect(Math.abs((await top(a)) - scroll3), 'third window: A keeps its scroll').toBeLessThanOrEqual(2)
    await c.close()
    await expect.poll(async () => [await peers(a), await peers(b)], { timeout: 10_000 }).toEqual([1, 1])

    // 4. Shift+click on a row in a window that has a target:
    //    (a) unlinked, A has target #sc_one, B has NO target (#todo, known to A) -> links, A switches to #todo, B shows #sc_t2
    //    (b) linked, A has target #sc_t1 (row's own item!), B has NO target (#todo) -> no edit, A switches to #todo, B shows #sc_t1
    await userSet(b, '#todo')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#todo')
    await expect
      .poll(() => a.evaluate(bId => (window as any)._todoer_windows?.peers?.get(bId)?.target ?? null, idB), { timeout: 5_000 })
      .toBeNull()
    await a.bringToFront()
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { timeout: 5_000 }).toBe(false)
    await userSet(a, '#sc_one')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#sc_one')
    await a.evaluate(y => void (document.body.scrollTop = y), headerTop)
    await expect.poll(() => top(a), { timeout: 3_000 }).toBe(headerTop)

    await clickRowText(a, '#sc_t2', true)
    await expect.poll(() => isOn(a), { message: 'row Shift+click links unlinked windows', timeout: 5_000 }).toBe(true)
    await expect.poll(() => boxNow(a), { message: 'targeted A becomes list window (#todo) on row Shift+click', timeout: 5_000 }).toBe('#todo')
    await expect.poll(() => boxNow(b), { message: 'other window B shows row item #sc_t2', timeout: 5_000 }).toBe('#sc_t2')
    await expect
      .poll(
        () =>
          a.evaluate(() => {
            const id = window._item('#sc_t2', true)?.id
            const r = [...document.querySelectorAll('.todoer-widget .list-item-container')].find(
              el => !el.closest('#cache-div, .column.hidden, .super-container.hidden') && el.getAttribute('data-id') == id,
            )
            return r ? [r.classList.contains('selected'), r.classList.contains('other')] : null
          }),
        { message: 'A marks #sc_t2 row in cyan as other-window selection', timeout: 5_000 },
      )
      .toEqual([true, true])

    // (b) Linked, A has target #sc_t1, B has NO target (#todo): Shift+click row #sc_t1 (A's own target)
    await userSet(b, '#todo')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#todo')
    await expect
      .poll(() => a.evaluate(bId => (window as any)._todoer_windows?.peers?.get(bId)?.target ?? null, idB), { timeout: 5_000 })
      .toBeNull()
    await userSet(a, '#sc_t1')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#sc_t1')
    await a.evaluate(y => void (document.body.scrollTop = y), headerTop)
    await expect.poll(() => top(a), { timeout: 3_000 }).toBe(headerTop)
    await clickRowText(a, '#sc_t1', true)
    await expect.poll(() => boxNow(a), { message: 'own-target row Shift+click still switches A to #todo', timeout: 5_000 }).toBe('#todo')
    await expect.poll(() => boxNow(b), { message: 'own-target row Shift+click shows #sc_t1 in B', timeout: 5_000 }).toBe('#sc_t1')
    expect(await a.locator('.container.editing').count(), 'own-target row Shift+click does not open local editor').toBe(0)

    // 5. Tags that name no single item (missing, ambiguous, search) open in B as a search query,
    //    linking A & B if unlinked, keeping A's query & scroll, and pushing a final history step in B;
    //    so does the log tag, which the app never takes as an item's name: ONE item is labelled so
    //    here (window._item finds it), and B must show the tag's search, not that item
    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')
    await a.bringToFront()
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'unlink before step 5 non-single tags', timeout: 5_000 }).toBe(false)
    await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(PLAIN_BTN)
    const histBeforeQueryB = await b.evaluate(() => [(window as any)._history_index ?? 0, history.length])
    expect(await a.evaluate(() => !!window._item('#log', true)), 'one item is labelled with the log tag').toBe(true)
    const nonSingleTags = ['#sc_missing', '#sc_dup', '#sc_search', '#log']
    for (let i = 0; i < nonSingleTags.length; i++) {
      const nonSingle = nonSingleTags[i]!
      const scrollNonSingle = await placeHub(a, headerTop)
      await clickMarkAt(a, nonSingle, ['Shift'])
      await expect.poll(() => boxNow(b), { message: `non-single tag ${nonSingle} opens as search in B`, timeout: 5_000 }).toBe(nonSingle)
      await expect.poll(() => isOn(a), { message: `non-single tag ${nonSingle} links A`, timeout: 5_000 }).toBe(true)
      await expect.poll(() => windowButton(a), { message: `non-single tag ${nonSingle} lights A link button`, timeout: 5_000 }).toEqual(LIT_BTN)
      await expect.poll(() => windowButton(b), { message: `non-single tag ${nonSingle} lights B link button`, timeout: 5_000 }).toEqual(LIT_BTN)
      expect(
        await b.evaluate(() => [(window as any)._history_index ?? 0, history.length, history.state?.editorText ?? null, !!history.state?.final]),
        `non-single tag ${nonSingle} pushes a final history step in B with ${nonSingle}`,
      ).toEqual([histBeforeQueryB[0] + i + 1, histBeforeQueryB[1] + i + 1, nonSingle, true])
      await a.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
      expect(await boxNow(a), `non-single tag ${nonSingle} keeps A on #sc_hub`).toBe('#sc_hub')
      expect(Math.abs((await top(a)) - scrollNonSingle), `non-single tag ${nonSingle} keeps A scroll`).toBeLessThanOrEqual(2)
    }
    // Back walks every Shift+clicked tag search in B back to #sc_three, and Forward walks forward again
    for (const prev of ['#sc_search', '#sc_dup', '#sc_missing', '#sc_three']) {
      await b.goBack()
      await expect.poll(() => boxNow(b), { message: `Back in B walks tag searches to ${prev}`, timeout: 5_000 }).toBe(prev)
    }
    for (const next of nonSingleTags) {
      await b.goForward()
      await expect.poll(() => boxNow(b), { message: `Forward in B walks tag searches to ${next}`, timeout: 5_000 }).toBe(next)
    }
    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')

    // 6. Plain click, click with another modifier (Shift+Alt, Shift+Control), and Shift+click inside an editor:
    //    all reach the app untouched
    await placeHub(a, headerTop)
    await clickMarkAt(a, '#sc_one', [])
    await expect.poll(() => boxNow(a), { message: 'plain click on tag navigates locally', timeout: 5_000 }).toBe('#sc_one')
    expect(await boxRaw(a), 'plain click sets trailing space').toBe('#sc_one ')
    expect(await boxNow(b), 'plain click leaves B untouched').toBe('#sc_three')

    await placeHub(a, headerTop)
    await clickMarkAt(a, '#sc_one', ['Shift', 'Alt'])
    await expect.poll(() => boxNow(a), { message: 'Shift+Alt click on tag navigates locally', timeout: 5_000 }).toBe('#sc_one')
    expect(await boxNow(b), 'Shift+Alt click leaves B untouched').toBe('#sc_three')

    await placeHub(a, headerTop)
    await clickMarkAt(a, '#sc_one', ['Shift', 'Control'])
    await expect.poll(() => boxNow(a), { message: 'Shift+Control click on tag navigates locally', timeout: 5_000 }).toBe('#sc_one')
    expect(await boxNow(b), 'Shift+Control click leaves B untouched').toBe('#sc_three')

    // Shift+click on a tag inside an open item editor (unfocused backdrop) reaches the editor untouched
    await placeHub(a, headerTop)
    await a.evaluate(() => {
      const target = document.querySelector('.container.target') as HTMLElement | null
      target?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      target?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await expect.poll(() => a.locator('.container.editing .editor').count(), { timeout: 5_000 }).toBe(1)
    await unfocus(a) // expose editor backdrop with <mark>#sc_one</mark>
    const edMark = await a.evaluate(() => {
      const marks = [...document.querySelectorAll('.container.editing .editor .backdrop mark')] as HTMLElement[]
      const m = marks.find(el => el.textContent?.trim() == '#sc_one')
      if (!m) return null
      m.scrollIntoView({ block: 'center' })
      const r = m.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    expect(edMark, 'editor backdrop renders #sc_one mark').not.toBeNull()
    await a.keyboard.down('Shift')
    await a.mouse.click(edMark!.x, edMark!.y)
    await a.keyboard.up('Shift')
    await b.waitForTimeout(200)
    expect(await boxNow(b), 'Shift+click inside editor leaves B untouched').toBe('#sc_three')
    expect(await a.locator('.container.editing .editor').count(), 'editor stays open after Shift+click on its tag').toBe(1)
    await a.keyboard.press('Escape')
    await expect.poll(() => a.locator('.container.editing').count(), { timeout: 5_000 }).toBe(0)

    // 6b. Real app handlers:
    //     (i) Shift+click on PARENT part of nested tag #sc_par/kid opens #sc_par in B (child part opens #sc_par/kid)
    //     (ii) Frame code[data-tag-link]: drag and selection-ending click send nothing; completed tap sends item
    //     (iii) Inert block toggle inside uniquely named outer tag link (#sc_four): toggles block and sends nothing
    await a.bringToFront()
    const scrollNest = await placeHub(a, headerTop)
    await clickMarkAt(a, '#sc_par/kid', ['Shift'], 0.2)
    await expect.poll(() => boxNow(b), { message: 'Shift+click on parent half of #sc_par/kid opens #sc_par in B', timeout: 5_000 }).toBe('#sc_par')
    expect(await boxNow(a), 'parent-prefix Shift+click keeps A on #sc_hub').toBe('#sc_hub')
    expect(Math.abs((await top(a)) - scrollNest), 'parent-prefix Shift+click keeps A scroll').toBeLessThanOrEqual(2)
    await clickMarkAt(a, '#sc_par/kid', ['Shift'], 0.85)
    await expect.poll(() => boxNow(b), { message: 'Shift+click on child half of #sc_par/kid opens #sc_par/kid in B', timeout: 5_000 }).toBe('#sc_par/kid')

    // (ii) Frame code[data-tag-link] in #sc_frame
    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')
    await userSet(a, '#sc_frame')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#sc_frame')
    const frameSel = `.column:not(.hidden) .container.target .vault-result`
    const link1 = a.locator(`${frameSel} code.tag-link[data-tag-link="#sc_one"]`)
    const link2 = a.locator(`${frameSel} code.tag-link[data-tag-link="#sc_two"]`)
    await expect(link1, 'frame tag link #sc_one visible').toBeVisible()
    await expect(link2, 'frame tag link #sc_two visible').toBeVisible()
    const settledInViewport = async (locator: ReturnType<Page['locator']>, label: string) => {
      type Box = { x: number; y: number; width: number; height: number }
      let prev: Box | null = null
      let settled: Box | null = null
      await expect
        .poll(
          async () => {
            const box = await locator.boundingBox()
            const { iw, ih } = await a.evaluate(() => ({ iw: window.innerWidth, ih: window.innerHeight }))
            const inView =
              !!box &&
              box.width > 0 &&
              box.height > 0 &&
              box.x >= 0 &&
              box.x + box.width <= iw &&
              box.y >= 0 &&
              box.y + box.height <= ih
            if (!inView) {
              prev = null
              return false
            }
            const same =
              !!prev &&
              box.x === prev.x &&
              box.y === prev.y &&
              box.width === prev.width &&
              box.height === prev.height
            prev = box
            if (same) settled = box
            return same
          },
          { message: `${label} stands in viewport and at rest`, timeout: 5_000, intervals: [25, 50, 100] },
        )
        .toBe(true)
      return settled!
    }
    const placeFrameSelection = async (end?: number) => {
      await a.evaluate(endOffset => {
        const p = document.querySelector('.column:not(.hidden) .container.target .content p')!
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
        let node: Node | null = null
        while ((node = walker.nextNode())) if ((node.textContent ?? '').includes('anchor sentence above inert block')) break
        if (!node) throw new Error('anchor sentence text node missing')
        const r = document.createRange()
        r.setStart(node, 7)
        if (endOffset == null) r.collapse(true)
        else r.setEnd(node, endOffset)
        const s = getSelection()!
        s.removeAllRanges()
        s.addRange(r)
        ;(window as any).__sc_frame_caret = { node, offset: 7 }
      }, end)
    }
    const targetInB = (snippet: string) => b.locator('.column:not(.hidden) .container.target .content', { hasText: snippet })
    await a.evaluate(() => {
      const w = window as any
      w.__sc_tag_orig = w._handleTagClick
      w.__sc_tag_calls = 0
      w._handleTagClick = function (...args: any[]) {
        w.__sc_tag_calls++
        return w.__sc_tag_orig.apply(this, args)
      }
    })
    const resetTagCalls = () => a.evaluate(() => void ((window as any).__sc_tag_calls = 0))
    const readCaretAndCalls = () =>
      a.evaluate(() => {
        const s = getSelection()!
        const c = (window as any).__sc_frame_caret
        return {
          calls: (window as any).__sc_tag_calls as number,
          type: s.type,
          collapsed: s.isCollapsed,
          text: s.toString(),
          sameAnchor: s.anchorNode === c.node && s.anchorOffset === c.offset,
        }
      })
    const readField = (taSel: string | null) =>
      a.evaluate(sel => {
        const ta = (sel ? document.querySelector(sel) : (window as any).MindBox.elem) as HTMLTextAreaElement
        return [document.activeElement === ta, ta.value, ta.selectionStart, ta.selectionEnd, ta.selectionDirection]
      }, taSel)

    const l1Box = await settledInViewport(link1, 'frame tag link #sc_one')
    const l2Box = await settledInViewport(link2, 'frame tag link #sc_two')
    const scrollFrame = await top(a)

    // Shift-press on #sc_two from a caret placed in the sentence above: opens #sc_two once in B,
    // keeps A's query and scroll, selects nothing, and leaves the caret at its placed anchor
    await placeFrameSelection()
    await resetTagCalls()
    await a.keyboard.down('Shift')
    await a.mouse.click(l2Box.x + l2Box.width / 2, l2Box.y + l2Box.height / 2)
    await a.keyboard.up('Shift')
    await expect(targetInB('second target item'), 'Shift+press from caret above shows #sc_two on screen in B').toBeInViewport({ timeout: 5_000 })
    expect(await boxNow(a), 'Shift+press from caret above keeps A on #sc_frame').toBe('#sc_frame')
    expect(Math.abs((await top(a)) - scrollFrame), 'Shift+press from caret above keeps A scroll').toBeLessThanOrEqual(2)
    expect(await readCaretAndCalls(), 'Shift+press from caret above opens once, selects nothing, and keeps the caret').toEqual({
      calls: 1,
      type: 'Caret',
      collapsed: true,
      text: '',
      sameAnchor: true,
    })

    // Shift-press that goes on as an out-and-back drag (20px right, then back to 1px from press):
    // acts at press (nothing selected mid-drag or after release), opens #sc_one once, keeps caret
    await placeFrameSelection()
    await resetTagCalls()
    const x0 = Math.round(l1Box.x + l1Box.width / 2)
    const y0 = Math.round(l1Box.y + l1Box.height / 2)
    await a.keyboard.down('Shift')
    await a.mouse.move(x0, y0)
    await a.mouse.down()
    await a.mouse.move(x0 + 20, y0, { steps: 4 })
    expect(await readCaretAndCalls(), 'out-and-back Shift+drag acts at press and selects nothing mid-drag').toEqual({
      calls: 1,
      type: 'Caret',
      collapsed: true,
      text: '',
      sameAnchor: true,
    })
    await a.mouse.move(x0 + 1, y0, { steps: 4 })
    await a.mouse.up()
    await a.keyboard.up('Shift')
    await expect(targetInB('first target item'), 'out-and-back Shift+drag shows #sc_one on screen in B').toBeInViewport({ timeout: 5_000 })
    expect(await readCaretAndCalls(), 'out-and-back Shift+drag opens #sc_one once with nothing selected and caret intact').toEqual({
      calls: 1,
      type: 'Caret',
      collapsed: true,
      text: '',
      sameAnchor: true,
    })

    // Shift-press just inside #sc_two's right edge, released just beside it on the prose: the click goes to
    // what holds both ends (the paragraph), past the tag. The tag opened once at the press; the click that
    // slipped off it is nobody's tap, and the block around the frame stays open (its press was the tag's)
    const blockOpen = () =>
      a.evaluate(sel => document.querySelector(sel)!.closest('.inert-block')!.querySelector('.inert-toggle')!.getAttribute('aria-expanded'), frameSel)
    expect(await blockOpen(), "the frame's block is open before the slip").toBe('true')
    await placeFrameSelection()
    await resetTagCalls()
    await a.evaluate(() => {
      const w = window as any
      w.__sc_clicks = []
      w.__sc_click_note = (e: MouseEvent) => w.__sc_clicks.push(!!(e.target as Element).closest('code.tag-link'))
      window.addEventListener('click', w.__sc_click_note, true)
    })
    await a.keyboard.down('Shift')
    await a.mouse.move(l2Box.x + l2Box.width - 3, l2Box.y + l2Box.height / 2)
    await a.mouse.down()
    await a.mouse.move(l2Box.x + l2Box.width + 6, l2Box.y + l2Box.height / 2, { steps: 3 })
    await a.mouse.up()
    await a.keyboard.up('Shift')
    const slipped = await a.evaluate(() => {
      const w = window as any
      window.removeEventListener('click', w.__sc_click_note, true)
      const clicks = w.__sc_clicks
      delete w.__sc_clicks
      delete w.__sc_click_note
      return clicks
    })
    expect(slipped, 'the release beside the tag makes one click, and not on the tag').toEqual([false])
    await expect(targetInB('second target item'), 'Shift+press released beside the tag shows #sc_two on screen in B').toBeInViewport({ timeout: 5_000 })
    expect(await readCaretAndCalls(), 'Shift+press released beside the tag opens #sc_two once with nothing selected and caret intact').toEqual({
      calls: 1,
      type: 'Caret',
      collapsed: true,
      text: '',
      sameAnchor: true,
    })
    expect(await blockOpen(), 'the click that slipped off the tag leaves the block open').toBe('true')

    // Shift-press with a Range already selected extends that range natively and opens nothing
    await userSet(b, '#sc_three')
    await expect(targetInB('third target item')).toBeVisible({ timeout: 5_000 })
    await placeFrameSelection(22)
    await resetTagCalls()
    await a.keyboard.down('Shift')
    await a.mouse.click(l2Box.x + l2Box.width / 2, l2Box.y + l2Box.height / 2)
    await a.keyboard.up('Shift')
    const selAfterShiftExtend = await a.evaluate(sel => {
      const s = getSelection()!
      const c = (window as any).__sc_frame_caret
      const l2 = document.querySelector(`${sel} code.tag-link[data-tag-link="#sc_two"]`)
      return {
        calls: (window as any).__sc_tag_calls as number,
        type: s.type,
        collapsed: s.isCollapsed,
        text: s.toString(),
        sameAnchor: s.anchorNode === c.node && s.anchorOffset === c.offset,
        focusInLink2: !!l2 && l2.contains(s.focusNode),
      }
    }, frameSel)
    expect(
      [selAfterShiftExtend.calls, selAfterShiftExtend.type, selAfterShiftExtend.collapsed, selAfterShiftExtend.sameAnchor, selAfterShiftExtend.focusInLink2],
      'Shift+press with standing Range extends natively into #sc_two and dispatches nothing',
    ).toEqual([0, 'Range', false, true, true])
    expect(selAfterShiftExtend.text, 'extended standing Range spans intervening sentence through #sc_two').toContain('sentence above inert block')
    expect([await boxNow(a), await boxNow(b)], 'Shift+press with standing Range keeps both windows unchanged').toEqual(['#sc_frame', '#sc_three'])

    // Plain click on #sc_two ending the standing selection collapses it and sends nothing (as released)
    await a.mouse.click(l2Box.x + l2Box.width / 2, l2Box.y + l2Box.height / 2)
    const selAfterPlainEnd = await readCaretAndCalls()
    expect(
      [selAfterPlainEnd.calls, selAfterPlainEnd.collapsed, selAfterPlainEnd.type != 'Range'],
      'plain click ending a standing selection collapses it and dispatches nothing',
    ).toEqual([0, true, true])
    expect([await boxNow(a), await boxNow(b)], 'plain click ending standing selection sends nothing').toEqual(['#sc_frame', '#sc_three'])

    // With no selection at all: Shift-press on #sc_two opens it once in B and selects nothing
    await a.evaluate(() => getSelection()!.removeAllRanges())
    await resetTagCalls()
    await a.keyboard.down('Shift')
    await a.mouse.click(l2Box.x + l2Box.width / 2, l2Box.y + l2Box.height / 2)
    await a.keyboard.up('Shift')
    await expect(targetInB('second target item'), 'Shift+press with no selection shows #sc_two on screen in B').toBeInViewport({ timeout: 5_000 })
    expect(
      await a.evaluate(() => [(window as any).__sc_tag_calls, getSelection()!.rangeCount, getSelection()!.type]),
      'Shift+press with no selection opens once and selects nothing',
    ).toEqual([1, 0, 'None'])
    expect(await boxNow(a), 'Shift+press with no selection keeps A on #sc_frame').toBe('#sc_frame')
    await a.evaluate(() => getSelection()!.removeAllRanges())

    // Focused search box (MindBox) and focused open item editor with a draft and selection offsets:
    // Shift-press on an inert tag opens the target in B and keeps focus, draft, and selection offsets
    const scFrameId = await a.evaluate(() => window._item('#sc_frame', true)!.id)
    await userSet(a, '#sc_frame here')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#sc_frame here')
    const draftLink1 = a.locator(`.column:not(.hidden) .container[data-item-id="${scFrameId}"] .vault-result code.tag-link[data-tag-link="#sc_one"]`)
    await draftLink1.scrollIntoViewIfNeeded()
    const l1FocusedBox = await settledInViewport(draftLink1, '#sc_frame #sc_one with MindBox focused')
    await a.evaluate(() => {
      const ta = (window as any).MindBox.elem as HTMLTextAreaElement
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(1, 12, 'forward')
    })
    await resetTagCalls()
    await a.keyboard.down('Shift')
    await a.mouse.click(l1FocusedBox.x + l1FocusedBox.width / 2, l1FocusedBox.y + l1FocusedBox.height / 2)
    await a.keyboard.up('Shift')
    await expect(targetInB('first target item'), 'Shift+press with MindBox focused shows #sc_one on screen in B').toBeInViewport({ timeout: 5_000 })
    expect(await a.evaluate(() => (window as any).__sc_tag_calls), 'Shift+press with MindBox focused dispatches once').toBe(1)
    expect(await readField(null), 'MindBox keeps focus, draft, and selection offsets across Shift+press').toEqual([true, '#sc_frame here', 1, 12, 'forward'])

    // Open #sc_two's item editor while #sc_frame's matched inert block stands open below it
    await userSet(a, 'sc_two')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('sc_two')
    const scTwoId = await a.evaluate(() => window._item('#sc_two', true)!.id)
    const scTwoTargetP = a.locator(`.column:not(.hidden) .container[data-item-id="${scTwoId}"] .content p`).first()
    await expect(scTwoTargetP, '#sc_two visible before opening editor').toBeVisible()
    await scTwoTargetP.scrollIntoViewIfNeeded()
    const scTwoPlainPt = await a.evaluate(id => {
      const p = document.querySelector(`.column:not(.hidden) .container[data-item-id="${id}"] .content p`) as HTMLElement
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
      let node: Node | null = null
      while ((node = walker.nextNode())) {
        if ((node.textContent ?? '').includes('second target item') && !node.parentElement?.closest('mark')) break
      }
      if (!node) throw new Error('#sc_two plain text node missing')
      const r = document.createRange()
      r.selectNodeContents(node)
      const rect = r.getBoundingClientRect()
      return { x: rect.left + Math.min(20, rect.width / 2), y: rect.top + rect.height / 2 }
    }, scTwoId)
    await a.mouse.click(scTwoPlainPt.x, scTwoPlainPt.y)
    const editorTa = a.locator(`#textarea-${scTwoId}`)
    await expect(editorTa, '#sc_two item editor opens').toBeVisible({ timeout: 5_000 })
    const origDraft = await a.evaluate(id => {
      const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
      const orig = ta.value
      ta.focus({ preventScroll: true })
      ta.value = orig + ' draft'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.setSelectionRange(2, 9, 'forward')
      return orig
    }, scTwoId)
    const matchedTwo = a.locator(`.column:not(.hidden) .container[data-item-id="${scFrameId}"] .vault-result code.tag-link[data-tag-link="#sc_two"]`)
    await matchedTwo.scrollIntoViewIfNeeded()
    const m2Box = await settledInViewport(matchedTwo, '#sc_frame #sc_two beside open #sc_two editor')
    await resetTagCalls()
    await a.keyboard.down('Shift')
    await a.mouse.click(m2Box.x + m2Box.width / 2, m2Box.y + m2Box.height / 2)
    await a.keyboard.up('Shift')
    await expect(targetInB('second target item'), 'Shift+press with item editor focused shows #sc_two on screen in B').toBeInViewport({ timeout: 5_000 })
    expect(await a.evaluate(() => (window as any).__sc_tag_calls), 'Shift+press with item editor focused dispatches once').toBe(1)
    expect(await readField(`#textarea-${scTwoId}`), 'open item editor stays open and keeps focus, draft, and selection offsets across Shift+press').toEqual([
      true,
      origDraft + ' draft',
      2,
      9,
      'forward',
    ])
    await a.evaluate(
      ([id, orig]) => {
        const w = window as any
        w._handleTagClick = w.__sc_tag_orig
        delete w.__sc_tag_orig
        delete w.__sc_tag_calls
        const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
        ta.focus()
        ta.value = orig
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      },
      [scTwoId, origDraft] as const,
    )
    await a.keyboard.press('Escape')
    await expect.poll(() => a.locator('.container.editing').count(), { timeout: 5_000 }).toBe(0)
    await expect.poll(() => a.evaluate(id => !!(window as any).__items.find((x: any) => x.id == id)?.rendered, scTwoId), { timeout: 5_000 }).toBe(true)
    await a.evaluate(() => getSelection()!.removeAllRanges())

    // (iii) Block toggle inside uniquely named outer tag link (#sc_four)
    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')
    await userSet(a, '#sc_tagblock')
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#sc_tagblock')
    const blockState = () =>
      a.evaluate(() => {
        const block = document.querySelector('.column:not(.hidden) .container.target .inert-block')
        return block && { inTag: !!block.closest('mark.link[onmousedown][title="#sc_four"]'), closed: block.classList.contains('closed') }
      })
    await expect.poll(blockState, 'block stands open inside outer #sc_four tag link').toEqual({ inTag: true, closed: false })
    await a.keyboard.down('Shift')
    await a.locator('.column:not(.hidden) .container.target .inert-block').click({ position: { x: 3, y: 3 } })
    await a.keyboard.up('Shift')
    await expect.poll(blockState, 'Shift+click on block toggle closes the block').toEqual({ inTag: true, closed: true })
    await b.waitForTimeout(200)
    expect([await boxNow(a), await boxNow(b)], 'block toggle inside outer tag link sends nothing').toEqual(['#sc_tagblock', '#sc_three'])

    // 6c. Shift+click and plain click on an UNNAMED item's number across two live windows:
    //     creating the unnamed todo here also mounts a fresh <Item> AFTER _start_windows() wrapped
    //     window._handleNumberClick, witnessing that a later mount never replaces the wrapper.
    const readItem = (page: Page, id: string) =>
      page.evaluate(itemId => {
        const it = (window as any).__items.find((x: any) => x.id == itemId)
        return { time: it.time as number, savedTime: it.savedTime as number, saves: (it.saveSeq ?? 0) as number, saving: !!it.saving, target: !!it.target }
      }, id)
    const clickNumber = async (page: Page, id: string, shift = false) => {
      const pt = await page.evaluate(itemId => {
        const btn = document.querySelector(`.column:not(.hidden) .container[data-item-id="${itemId}"] .item-menu > .index`) as HTMLElement | null
        if (!btn) return null
        const r = btn.getBoundingClientRect()
        const x = r.left + r.width / 2
        const y = r.top + r.height / 2
        return { x, y, top: r.top, bottom: r.bottom, ih: window.innerHeight, hit: !!document.elementFromPoint(x, y)?.closest('.item-menu > .index') }
      }, id)
      expect(pt, `visible item number for ${id}`).not.toBeNull()
      expect(pt!.top >= 0 && pt!.bottom <= pt!.ih && pt!.hit, `item number ${id} is in viewport and clickable`).toBe(true)
      if (shift) await page.keyboard.down('Shift')
      await page.mouse.click(pt!.x, pt!.y)
      if (shift) await page.keyboard.up('Shift')
    }
    const placeTodoNumber = async (page: Page, id: string) => {
      await userSet(page, '#todo')
      await expect.poll(() => boxNow(page), { timeout: 5_000 }).toBe('#todo')
      await expect
        .poll(
          () =>
            page.evaluate(itemId => {
              const btn = document.querySelector(`.column:not(.hidden) .container[data-item-id="${itemId}"] .item-menu > .index`) as HTMLElement | null
              return !!btn && btn.getBoundingClientRect().width > 0 && !document.querySelector('.loading.visible')
            }, id),
          { timeout: 10_000 },
        )
        .toBe(true)
      await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
      const targetY = await page.evaluate(
        ([itemId, hTop]) => {
          const btn = document.querySelector(`.column:not(.hidden) .container[data-item-id="${itemId}"] .item-menu > .index`) as HTMLElement | null
          if (!btn) return null
          const pageY = btn.getBoundingClientRect().top + document.body.scrollTop
          const maxY = Math.max(0, document.body.scrollHeight - window.innerHeight)
          return Math.min(maxY, Math.min(Math.round(pageY - 60), Math.max(hTop + 60, Math.round(pageY - 180))))
        },
        [id, headerTop] as const,
      )
      expect(targetY, 'unnamed todo number scroll position').not.toBeNull()
      await page.evaluate(y => void (document.body.scrollTop = y), targetY!)
      await expect.poll(() => top(page), { timeout: 3_000 }).toBe(targetY!)
      await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
      return targetY!
    }

    const UNNAMED_PREFIX = 'unnamed todo for number shift click #todo'
    await a.evaluate(prefix => {
      const pad = Array.from({ length: 24 }, (_, i) => `unnamed number filler line ${i + 1}`).join('\n')
      window._create(`${prefix}\n${pad}`)
    }, UNNAMED_PREFIX)
    await expect
      .poll(
        () =>
          a.evaluate(prefix => {
            const it = (window as any).__items.find((x: any) => x.text.startsWith(prefix))
            return it && it.savedId && !it.saving ? { id: it.id as string, savedId: it.savedId as string } : null
          }, UNNAMED_PREFIX),
        { message: 'unnamed todo created and saved in A', timeout: 30_000 },
      )
      .not.toBeNull()
    const { id: unnamedId, savedId: unnamedSaved } = (await a.evaluate(prefix => {
      const it = (window as any).__items.find((x: any) => x.text.startsWith(prefix))
      return { id: it.id as string, savedId: it.savedId as string }
    }, UNNAMED_PREFIX))!
    await allSaved(a)
    await expect
      .poll(() => b.evaluate(sid => !!window._item('id:' + sid, true)?.saved_id, unnamedSaved), { message: 'unnamed todo synced to B', timeout: 15_000 })
      .toBe(true)

    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')
    await a.bringToFront()
    await unfocus(a)
    if (await isOn(a)) {
      await a.keyboard.press('w')
      await expect.poll(() => isOn(a), { message: 'unlink before number Shift+click step', timeout: 5_000 }).toBe(false)
      await expect.poll(() => windowButton(b), { timeout: 5_000 }).toEqual(PLAIN_BTN)
    }
    const histBeforeNumB = await b.evaluate(() => [(window as any)._history_index ?? 0, history.length])
    const numScroll = await placeTodoNumber(a, unnamedId)
    expect(numScroll, 'A is genuinely scrolled past headerTop on #todo').toBeGreaterThan(headerTop)
    const unnamedBefore = await readItem(a, unnamedId)
    await clickNumber(a, unnamedId, true)
    await expect.poll(() => isOn(a), { message: 'unlinked number Shift+click links A', timeout: 5_000 }).toBe(true)
    await expect.poll(() => windowButton(a), { message: 'A link button turns cyan on number Shift+click', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(b), { message: 'B link button turns cyan on number Shift+click', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => boxNow(b), { message: 'B shows unnamed item by its id reference', timeout: 5_000 }).toBe(`id:${unnamedSaved}`)
    expect(
      await b.evaluate(() => [(window as any)._history_index ?? 0, history.length, history.state?.editorText ?? null, !!history.state?.final]),
      'asked item from number Shift+click pushes a final step in B',
    ).toEqual([histBeforeNumB[0] + 1, histBeforeNumB[1] + 1, `id:${unnamedSaved}`, true])
    await a.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await boxNow(a), 'A keeps #todo on number Shift+click').toBe('#todo')
    expect(Math.abs((await top(a)) - numScroll), 'A keeps its scroll on number Shift+click').toBeLessThanOrEqual(2)
    await b.goBack()
    await expect.poll(() => boxNow(b), { message: 'Back in B after number Shift+click returns to #sc_three', timeout: 5_000 }).toBe('#sc_three')
    await b.goForward()
    await expect.poll(() => boxNow(b), { message: 'Forward in B returns to unnamed item', timeout: 5_000 }).toBe(`id:${unnamedSaved}`)
    expect(await readItem(a, unnamedId), 'number Shift+click leaves item time and saves untouched in A').toMatchObject({
      time: unnamedBefore.time,
      savedTime: unnamedBefore.savedTime,
      saves: unnamedBefore.saves,
      saving: false,
    })

    // Plain click on a number is untouched by the todoer (even while linked): selects in A immediately, B untouched
    await userSet(b, '#sc_three')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sc_three')
    await a.bringToFront()
    await placeTodoNumber(a, unnamedId)
    await clickNumber(a, unnamedId, false)
    await expect.poll(() => boxNow(a), { message: 'plain click on unselected number selects in A untouched by todoer', timeout: 5_000 }).toBe(`id:${unnamedSaved}`)
    await b.waitForTimeout(250)
    expect(await boxNow(b), 'plain click on number leaves B untouched').toBe('#sc_three')
    expect(await readItem(a, unnamedId), 'plain click select asks for no save').toMatchObject({
      savedTime: unnamedBefore.savedTime,
      saves: unnamedBefore.saves,
      saving: false,
    })

    // 7. Silent window fallback on the parent half of #sc_par/kid in all three states:
    //    (a) mark where it was, (b) mark moved so old coordinates land on child half, (c) source item drawn anew
    await a.bringToFront()
    await unfocus(a)
    await a.keyboard.press('w')
    await expect.poll(() => isOn(a), { message: 'unlink before silent-peer step', timeout: 5_000 }).toBe(false)
    await a.evaluate(() => {
      const w = window as any
      w.__sc_app_tag_clicks = 0
      const orig = w._todoer_windows.tag_orig
      w._todoer_windows.tag_orig = function (...args: any[]) {
        w.__sc_app_tag_clicks++
        return orig.apply(this, args)
      }
      w.__sc_app_num_clicks = 0
      const numOrig = w._todoer_windows.num_orig
      w._todoer_windows.num_orig = function (...args: any[]) {
        w.__sc_app_num_clicks++
        return numOrig.apply(this, args)
      }
    })
    await b.evaluate(() => {
      const ch = (window as any)._todoer_windows.channel
      ;(window as any).__sc_orig_ch = { onmessage: ch.onmessage, postMessage: ch.postMessage.bind(ch) }
    })
    const muteB = async () => {
      await b.evaluate(() => {
        const ch = (window as any)._todoer_windows.channel
        ch.onmessage = null
        ch.postMessage = () => {}
      })
    }
    const announceAndMuteB = async () => {
      await b.evaluate(() => {
        const w = window as any
        w._todoer_windows.channel.postMessage = w.__sc_orig_ch.postMessage
        w._todoer_windows.say('hello')
        w._todoer_windows.channel.onmessage = null
        w._todoer_windows.channel.postMessage = () => {}
      })
      await expect.poll(() => peers(a), { timeout: 5_000 }).toBe(1)
    }

    // (a) Mark where it was
    await muteB()
    await placeHub(a, headerTop)
    const histBeforeA = await a.evaluate(() => (window as any)._history_index ?? 0)
    const t0 = Date.now()
    await clickMarkAt(a, '#sc_par/kid', ['Shift'], 0.2)
    await a.waitForTimeout(400)
    expect(await boxNow(a), 'during SEND_ACK_MS wait, A has not navigated yet').toBe('#sc_hub')
    expect(await a.evaluate(() => (window as any).__sc_app_tag_clicks), 'during wait, app tag handler has not fired').toBe(0)
    await expect
      .poll(() => boxNow(a), { message: 'after SEND_ACK_MS silence (mark in place), fallback navigates A to #sc_par', timeout: 8_000 })
      .toBe('#sc_par')
    expect(Date.now() - t0, 'fallback waited for SEND_ACK_MS').toBeGreaterThanOrEqual(2_700)
    expect(await boxRaw(a), 'fallback ran app regular tag click (trailing space)').toBe('#sc_par ')
    expect(await a.evaluate(() => (window as any)._history_index ?? 0), 'fallback pushed a user history entry').toBe(histBeforeA + 1)
    await a.waitForTimeout(400)
    expect(await a.evaluate(() => (window as any).__sc_app_tag_clicks), 'fallback ran exactly once (mark in place)').toBe(1)
    expect(await isOn(a), 'ask-opened link is dropped after no answer').toBe(false)
    expect(await boxNow(b), 'silent B stayed on #sc_three').toBe('#sc_three')

    // (b) Mark moved during the wait so the original coordinates now sit over `kid`
    await announceAndMuteB()
    await placeHub(a, headerTop)
    const ptMoved = await clickMarkAt(a, '#sc_par/kid', ['Shift'], 0.2)
    const shiftedToKid = await a.evaluate(
      ([x, y, w]) => {
        const mark = document.querySelector('.column:not(.hidden) .container.target mark[title="#sc_par/kid"]') as HTMLElement | null
        if (!mark) return null
        mark.style.position = 'relative'
        mark.style.left = `${-Math.round(w * 0.6)}px`
        const range = document.caretRangeFromPoint(x, y)
        if (!range || !mark.contains(range.startContainer)) return false
        const before = document.createRange()
        before.setStart(mark, 0)
        before.setEnd(range.startContainer, range.startOffset)
        return before.toString().includes('/')
      },
      [ptMoved.x, ptMoved.y, ptMoved.width] as const,
    )
    expect(shiftedToKid, 'mark moved so original press coordinates now land inside child segment').toBe(true)
    await expect
      .poll(() => boxNow(a), { message: 'after SEND_ACK_MS silence (mark moved), fallback still navigates A to #sc_par', timeout: 8_000 })
      .toBe('#sc_par')
    expect(await boxRaw(a), 'moved-mark fallback keeps trailing space').toBe('#sc_par ')
    expect(await a.evaluate(() => (window as any).__sc_app_tag_clicks), 'moved-mark fallback ran exactly once').toBe(2)

    // (c) Source item drawn anew during the wait (original mark detached from document)
    await announceAndMuteB()
    await placeHub(a, headerTop)
    await a.evaluate(() => {
      ;(window as any).__sc_old_mark = document.querySelector('.column:not(.hidden) .container.target mark[title="#sc_par/kid"]')
    })
    await clickMarkAt(a, '#sc_par/kid', ['Shift'], 0.2)
    await a.evaluate(() => {
      const it = window._item('#sc_hub')!
      it.write(it.text + '\nrerendered during silent wait', '')
    })
    await expect
      .poll(
        () =>
          a.evaluate(() => ({
            detached: (window as any).__sc_old_mark?.isConnected === false,
            box: ((window as any).MindBox.get() as string).trim(),
            calls: (window as any).__sc_app_tag_clicks,
          })),
        { message: 'source item re-rendered and replaced original mark while A stayed on #sc_hub before fallback', timeout: 5_000 },
      )
      .toEqual({ detached: true, box: '#sc_hub', calls: 2 })
    await expect
      .poll(() => boxNow(a), { message: 'after SEND_ACK_MS silence (item drawn anew), fallback still navigates A to #sc_par', timeout: 8_000 })
      .toBe('#sc_par')
    expect(await boxRaw(a), 'redrawn-item fallback keeps trailing space').toBe('#sc_par ')
    await a.waitForTimeout(400)
    expect(await a.evaluate(() => (window as any).__sc_app_tag_clicks), 'redrawn-item fallback ran exactly once').toBe(3)
    expect(await isOn(a), 'ask-opened link dropped after redrawn-item silence').toBe(false)
    await allSaved(a)

    // (d) Silent window for a tag that names no single item (#sc_search): regular click here, once
    await announceAndMuteB()
    await placeHub(a, headerTop)
    const histBeforeSearchA = await a.evaluate(() => (window as any)._history_index ?? 0)
    const tSearch = Date.now()
    await clickMarkAt(a, '#sc_search', ['Shift'])
    await a.waitForTimeout(400)
    expect(await boxNow(a), 'during SEND_ACK_MS wait for search tag, A has not navigated yet').toBe('#sc_hub')
    expect(await a.evaluate(() => (window as any).__sc_app_tag_clicks), 'during wait for search tag, app tag handler has not fired').toBe(3)
    await expect
      .poll(() => boxNow(a), { message: 'after SEND_ACK_MS silence (search tag), fallback navigates A to #sc_search', timeout: 8_000 })
      .toBe('#sc_search')
    expect(Date.now() - tSearch, 'search-tag fallback waited for SEND_ACK_MS').toBeGreaterThanOrEqual(2_700)
    expect(await boxRaw(a), 'search-tag fallback ran app regular tag click (trailing space)').toBe('#sc_search ')
    expect(await a.evaluate(() => (window as any)._history_index ?? 0), 'search-tag fallback pushed a user history entry').toBe(histBeforeSearchA + 1)
    await a.waitForTimeout(400)
    expect(await a.evaluate(() => (window as any).__sc_app_tag_clicks), 'search-tag fallback ran exactly once').toBe(4)
    expect(await isOn(a), 'ask-opened link dropped after search-tag silence').toBe(false)
    expect(await boxNow(b), 'silent B stayed on #sc_three after search-tag silence').toBe('#sc_three')

    // (e) Silent window for Shift+click on an unnamed item's number (unselected in A): selects here once after wait, no save
    await announceAndMuteB()
    await placeTodoNumber(a, unnamedId)
    const histBeforeNumA = await a.evaluate(() => (window as any)._history_index ?? 0)
    const beforeSilentNum = await readItem(a, unnamedId)
    const tNum = Date.now()
    await clickNumber(a, unnamedId, true)
    await a.waitForTimeout(400)
    expect(await boxNow(a), 'during SEND_ACK_MS wait for number, A stays on #todo').toBe('#todo')
    expect(await a.evaluate(() => (window as any).__sc_app_num_clicks), 'during wait for number, app number handler has not fired').toBe(0)
    await expect
      .poll(() => boxNow(a), { message: 'after SEND_ACK_MS silence, number fallback selects unnamed item in A', timeout: 8_000 })
      .toBe(`id:${unnamedSaved}`)
    expect(Date.now() - tNum, 'number fallback waited for SEND_ACK_MS').toBeGreaterThanOrEqual(2_700)
    expect(await a.evaluate(() => (window as any)._history_index ?? 0), 'number fallback pushed a history entry').toBe(histBeforeNumA + 1)
    await a.waitForTimeout(400)
    expect(await a.evaluate(() => (window as any).__sc_app_num_clicks), 'number fallback ran app handler exactly once').toBe(1)
    expect(await isOn(a), 'ask-opened link dropped after number silence').toBe(false)
    expect(await boxNow(b), 'silent B stayed on #sc_three after number silence').toBe('#sc_three')
    expect(await readItem(a, unnamedId), 'number fallback asked for no save').toMatchObject({
      savedTime: beforeSilentNum.savedTime,
      saves: beforeSilentNum.saves,
      saving: false,
    })

    // (f) Silent window for Shift+click on the ALREADY-SELECTED item's number: fallback reaches the app
    //     with Shift alone (NEVER as a plain click, which would move the selected item and change its time)
    await announceAndMuteB()
    await expect
      .poll(
        () =>
          a.evaluate(itemId => {
            const btn = document.querySelector(`.column:not(.hidden) .container[data-item-id="${itemId}"] .item-menu > .index`) as HTMLElement | null
            if (!btn) return false
            btn.scrollIntoView({ block: 'center' })
            const r = btn.getBoundingClientRect()
            return r.width > 0 && r.top >= 0 && r.bottom <= window.innerHeight
          }, unnamedId),
        { timeout: 5_000 },
      )
      .toBe(true)
    const beforeSelectedSilent = await readItem(a, unnamedId)
    const tSel = Date.now()
    await clickNumber(a, unnamedId, true)
    await a.waitForTimeout(400)
    expect(await a.evaluate(() => (window as any).__sc_app_num_clicks), 'during wait for already-selected number, app handler has not fired again').toBe(1)
    await expect
      .poll(() => a.evaluate(() => (window as any).__sc_app_num_clicks), { message: 'after SEND_ACK_MS silence, already-selected number fallback runs app handler once', timeout: 8_000 })
      .toBe(2)
    expect(Date.now() - tSel, 'already-selected number fallback waited for SEND_ACK_MS').toBeGreaterThanOrEqual(2_700)
    await a.waitForTimeout(400)
    expect(await a.evaluate(() => (window as any).__sc_app_num_clicks), 'already-selected number fallback ran exactly once').toBe(2)
    expect(await boxNow(a), 'A stays on the already-selected item').toBe(`id:${unnamedSaved}`)
    expect(await isOn(a), 'ask-opened link dropped after already-selected number silence').toBe(false)
    expect(await readItem(a, unnamedId), 'already-selected number fallback reached app with Shift alone: time and saves unchanged').toMatchObject({
      time: beforeSelectedSilent.time,
      savedTime: beforeSelectedSilent.savedTime,
      saves: beforeSelectedSilent.saves,
      saving: false,
    })

    expect(dialogs, 'no unexpected dialogs in Shift+click row').toEqual([])
    expect(errors, 'no console errors or pageerrors in Shift+click row').toEqual([])
  } finally {
    await context.close()
  }
})

test('Shift+j and Shift+k link unlinked windows, step the other page across rows, and keep the first page list and search', async ({
  browser,
}) => {
  const PLAIN_D = 'M1.5 3.5h5.5v9h-5.5zM9 3.5h5.5v9H9z'
  const PLAIN_BTN = {
    title: 'Link with the other window (w)',
    d: PLAIN_D,
    color: 'rgba(255, 255, 255, 0.25)',
  }
  const LIT_BTN = {
    title: 'Linked with the other window. Unlink (w)',
    d: PLAIN_D,
    color: 'rgb(102, 255, 255)',
  }
  const LABELS = ['#sjk_t1', '#sjk_t2', '#sjk_t3', '#sjk_other']
  const createdIds = new Set<string>()
  let undeleted = 0

  const context = await browser.newContext({ viewport: { width: 1100, height: 680 }, deviceScaleFactor: 1, hasTouch: false })
  const a = await context.newPage()
  a.setDefaultTimeout(8_000)
  const errors: string[] = []
  const dialogs: string[] = []
  const watch = (page: Page, tag: string) => {
    page.on('dialog', dialog => {
      if (dialog.type() != 'beforeunload') dialogs.push(`${tag} ${dialog.type()}: ${dialog.message()}`)
      void dialog.accept()
    })
    page.on(
      'console',
      msg =>
        void (
          msg.type() == 'error' &&
          !/ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text()) &&
          errors.push(`${tag}: ${msg.text()}`)
        ),
    )
    page.on('pageerror', err => void errors.push(`${tag} pageerror: ${err.message}`))
  }
  watch(a, 'A')

  const boxNow = (page: Page) => page.evaluate(() => ((window as any).MindBox.get() as string).trim())
  const unfocus = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  const peers = (page: Page) => page.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? -1)
  const linkBtn = (page: Page) => page.locator('.todoer-bin-buttons button.window')
  const windowButton = (page: Page) =>
    page.evaluate(() => {
      const btn = document.querySelector('.todoer-bin-buttons button.window') as HTMLElement | null
      if (!btn) return null
      return {
        title: btn.title,
        d: btn.querySelector('path')?.getAttribute('d') ?? '',
        color: getComputedStyle(btn).color,
      }
    })
  const mainWidget = (page: Page) => page.locator('.column:not(.hidden) .todoer-widget').first()
  const rowNames = (page: Page) =>
    page.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        (w: any) => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !w._snoozed && !w._delegated,
      )
      return [...(main?.querySelectorAll('.list .list-item-container[data-id]') ?? [])].map(r => window._item(r.getAttribute('data-id')!, true)?.name ?? null)
    })
  const selectedOtherRow = (page: Page) =>
    page.evaluate(() => {
      const r = [...document.querySelectorAll('.todoer-widget .list-item-container.selected.other')].find(
        el => !el.closest('#cache-div, .column.hidden, .super-container.hidden'),
      )
      if (!r) return null
      return window._item(r.getAttribute('data-id')!, true)?.name ?? null
    })
  const targetLabel = (page: Page, label: string) =>
    page.locator(`.column:not(.hidden) .container.target mark.label[title="${label}"]`).first()
  const allSaved = (page: Page) =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  try {
    expect(await interceptMindItems(a), 'mind.items local checkout required').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, SHIFT_JK_USER)
    await enterPhrase(a, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(a, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(a)

    expect(await install(a, 'todoer'), '/_install todoer').toBeNull()
    await allSaved(a)
    await a.reload()
    await loaded(a)
    await a.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => a.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)

    await a.evaluate(() => {
      window._create('#sjk_t1\n#todo #sjk_find first shift jk task')
      window._create('#sjk_t2\n#todo #sjk_find second shift jk task')
      window._create('#sjk_t3\n#todo #sjk_find third shift jk task')
      window._create('#sjk_other\nother item shown in second window')
    })
    await expect.poll(() => savedId(a, '#sjk_other'), { timeout: 60_000 }).toBeTruthy()
    await allSaved(a)

    const initialIds = await a.evaluate(labels => {
      return ((window as any).__items as any[])
        .filter(i => labels.includes(i.label) || (i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? '')))
        .map(i => i.savedId)
        .filter(Boolean) as string[]
    }, LABELS)
    for (const id of initialIds) createdIds.add(id)
    expect(createdIds.size, 'recorded saved ids for all created fixture items').toBeGreaterThanOrEqual(5)

    await a.reload()
    await loaded(a)
    await expect(mainWidget(a), 'main todoer list is visible in A').toBeVisible({ timeout: 30_000 })
    await expect.poll(async () => (await rowNames(a)).length, { message: 'three rows rendered in A', timeout: 30_000 }).toBe(3)
    const rows = (await rowNames(a)) as string[]
    expect(rows.slice().sort(), 'all three fixture todos are listed').toEqual(['#sjk_t1', '#sjk_t2', '#sjk_t3'])
    for (let i = 0; i < 3; i++) {
      await expect(mainWidget(a).locator('.list .list-item-container[data-id]').nth(i), `row ${i} is visible in A`).toBeVisible()
    }
    errors.length = 0

    // Open second unlinked window B of the same account
    const b = await context.newPage()
    b.setDefaultTimeout(8_000)
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(a.url().replace(/[?#].*$/, ''))
    await loaded(b)
    await expect.poll(async () => [await peers(a), await peers(b)], { message: 'A and B discover each other', timeout: 15_000 }).toEqual([1, 1])

    await userSet(b, '#sjk_other')
    await expect.poll(() => boxNow(b), { timeout: 5_000 }).toBe('#sjk_other')
    await expect(targetLabel(b, '#sjk_other'), 'B initially shows #sjk_other').toBeVisible({ timeout: 5_000 })

    await a.bringToFront()
    await userSet(a, '#sjk_find')
    await expect(a.locator('.header .backdrop').first(), 'MindBox backdrop is visible in A').toBeVisible()
    await expect.poll(() => boxNow(a), { timeout: 5_000 }).toBe('#sjk_find')
    await unfocus(a)
    await expect(mindbox(a), 'MindBox is unfocused before Shift+j').not.toBeFocused()

    await expect(linkBtn(a), 'link button visible in A before Shift+j').toBeVisible({ timeout: 5_000 })
    await expect(linkBtn(b), 'link button visible in B before Shift+j').toBeVisible({ timeout: 5_000 })
    await expect.poll(() => windowButton(a), { message: 'A starts unlinked', timeout: 5_000 }).toEqual(PLAIN_BTN)
    await expect.poll(() => windowButton(b), { message: 'B starts unlinked', timeout: 5_000 }).toEqual(PLAIN_BTN)

    // First Shift+j with no row selected: links windows, opens first row in B, keeps list & search in A
    await a.keyboard.press('Shift+KeyJ')
    await expect(linkBtn(a), 'link button visible in A after first Shift+j').toBeVisible()
    await expect(linkBtn(b), 'link button visible in B after first Shift+j').toBeVisible()
    await expect.poll(() => windowButton(a), { message: 'A link button turns cyan (linked)', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(b), { message: 'B link button turns cyan (linked)', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => boxNow(b), { message: 'B opens first row on Shift+j', timeout: 5_000 }).toBe(rows[0])
    await expect(targetLabel(b, rows[0]), 'first row item is visible in B').toBeVisible({ timeout: 5_000 })
    await expect(mainWidget(a), 'A keeps its visible list after first Shift+j').toBeVisible()
    expect(await rowNames(a), 'A keeps all three rows after first Shift+j').toEqual(rows)
    expect(await boxNow(a), 'A keeps its search after first Shift+j').toBe('#sjk_find')
    await expect.poll(() => selectedOtherRow(a), { message: 'A marks first row cyan', timeout: 5_000 }).toBe(rows[0])
    await expect(mainWidget(a).locator('.list .list-item-container.selected.other').first(), 'cyan mark visible in A').toBeVisible()

    // Second Shift+j: steps B to the next row, keeping A linked with its list and search
    await a.keyboard.press('Shift+KeyJ')
    await expect.poll(() => boxNow(b), { message: 'B opens next row on Shift+j', timeout: 5_000 }).toBe(rows[1])
    await expect(targetLabel(b, rows[1]), 'second row item is visible in B').toBeVisible({ timeout: 5_000 })
    await expect.poll(() => windowButton(a), { message: 'A stays linked', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(b), { message: 'B stays linked', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect(mainWidget(a), 'A keeps its visible list after second Shift+j').toBeVisible()
    expect(await rowNames(a), 'A keeps all three rows after second Shift+j').toEqual(rows)
    expect(await boxNow(a), 'A keeps its search after second Shift+j').toBe('#sjk_find')
    await expect.poll(() => selectedOtherRow(a), { message: 'A marks second row cyan', timeout: 5_000 }).toBe(rows[1])
    await expect(mainWidget(a).locator('.list .list-item-container.selected.other').first(), 'second row cyan mark visible in A').toBeVisible()

    // Shift+k: steps B back to the row before, keeping A linked with its list and search
    await a.keyboard.press('Shift+KeyK')
    await expect.poll(() => boxNow(b), { message: 'B returns to previous row on Shift+k', timeout: 5_000 }).toBe(rows[0])
    await expect(targetLabel(b, rows[0]), 'first row item visible again in B after Shift+k').toBeVisible({ timeout: 5_000 })
    await expect.poll(() => windowButton(a), { message: 'A stays linked after Shift+k', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect.poll(() => windowButton(b), { message: 'B stays linked after Shift+k', timeout: 5_000 }).toEqual(LIT_BTN)
    await expect(mainWidget(a), 'A keeps its visible list after Shift+k').toBeVisible()
    expect(await rowNames(a), 'A keeps all three rows after Shift+k').toEqual(rows)
    expect(await boxNow(a), 'A keeps its search after Shift+k').toBe('#sjk_find')
    await expect.poll(() => selectedOtherRow(a), { message: 'A marks first row cyan again after Shift+k', timeout: 5_000 }).toBe(rows[0])
  } finally {
    const left = await a
      .evaluate(labels => {
        const mine = ((window as any).__items as any[]).filter(
          i => labels.includes(i.label) || (i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? '')),
        )
        const ids = mine.map(i => i.savedId).filter(Boolean) as string[]
        for (const i of mine) window._item(i.id, true)?.delete(false)
        return ids
      }, LABELS)
      .catch(() => [] as string[])
    for (const id of left) createdIds.add(id)
    await expect
      .poll(
        () =>
          a
            .evaluate(
              labels =>
                ((window as any).__items as any[]).some(
                  i => labels.includes(i.label) || (i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? '')),
                ),
              LABELS,
            )
            .catch(() => false),
        { timeout: 10_000 },
      )
      .toBe(false)
      .catch(() => {})
    await context.close().catch(() => {})
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => void undeleted++)
    }
  }
  expect(undeleted, 'the fixtures are deleted on the server').toBe(0)
  expect(dialogs, 'no unexpected dialogs in Shift+j/k row').toEqual([])
  expect(errors, 'no console errors or pageerrors in Shift+j/k row').toEqual([])
})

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

    const snoozeDlg = page.locator('.snooze-modal')
    const somedayBtn = snoozeDlg.locator('.notify .button', { hasText: /^someday$/ })

    // 1. Open dialog on #sp_later: "someday" is visible; even with notify checked, choosing it omits notify
    await selectRow('#sp_later')
    const beforeLater = Date.now()
    await page.keyboard.press('s')
    await expect(snoozeDlg, 's opens snooze dialog on #sp_later').toBeVisible({ timeout: 5_000 })
    await expect(somedayBtn, 'snooze dialog shows someday button').toBeVisible({ timeout: 5_000 })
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
    await somedayBtn.click()
    await expect(snoozeDlg, 'clicking someday closes snooze dialog').toBeHidden({ timeout: 5_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._todoer_bin_busy), { timeout: 5_000 }).toBe(true)
    const afterLater = Date.now()

    await expect.poll(() => mainRowNames().then(r => !r.includes('#sp_later')), { message: '#sp_later left main list', timeout: 15_000 }).toBe(true)
    await expect.poll(() => snoozedRows().then(r => r.map(x => [x.name, x.markText, x.markTitle])), { message: '#sp_later in snoozed list labelled someday', timeout: 15_000 }).toEqual([
      ['#sp_later', 'someday', 'someday'],
    ])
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
      .poll(() => page.evaluate(() => [...document.querySelectorAll('.snooze-modal .lit')].map(el => el.textContent?.trim() ?? '')), {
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
        ['#sp_later', 'someday'],
      ])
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
        { name: '#sp_later', text: 'someday', hasHistoryTitle: false },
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
      '1. new ordered step with [[https://example.test/wiki|wiki prose #lc_fb_one]] and [[docs/bare_wiki]] and `[[docs/code_wiki|in code]]`',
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
      const wikiTag = nestedBox.locator('.lc-body .lc-syntax', { hasText: '#lc_fb_one' }).first()
      const wikiCode = nestedBox.locator('.lc-body code.lc-code', { hasText: '[[docs/code_wiki|in code]]' }).first()
      for (const [desc, loc] of [
        ['double-bracket address', wikiAddr],
        ['bare double-bracket link', wikiBare],
        ['tag inside double-bracket text', wikiTag],
      ] as const) {
        await expect(loc, `${desc} is visible`).toBeVisible()
        expect(await loc.evaluate(el => getComputedStyle(el).fontFamily), `${desc} uses monospace font`).toMatch(/monospace/i)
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
          return top < 0 ? null : clip.y + (top + bot + 1) / 2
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

  const loaded = async (p: Page) => {
    await waitForApp(p)
    await expect.poll(() => p.evaluate(() => !document.querySelector('.loading.visible')), { timeout: 30_000 }).toBe(true)
  }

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
