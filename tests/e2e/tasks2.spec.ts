import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'fs'
import { resolve } from 'path'
import { encodeInert } from '../../src/inert.js'
import { asUser, focusMindbox, mindbox, restoreDone, userSet } from './editor_helpers.js'
import { firestore, install, interceptMindItems, laneProjectId, secretFor, signIn, waitForApp, type TestUser } from './helpers.js'
import { isEmulatorChannel400 } from './lifecycle_helpers.js'
import {
  PHRASE,
  TASKS_SHOTS,
  at,
  cleanupUsers,
  enterPhrase,
  header,
  loaded,
  read,
  recorded,
  savedId,
  taskShot,
  top,
  writeStore,
} from './tasks_helpers.js'

// second slice of the serial todoer suite (`admin` lane, rows 21-31; shared helpers in
// tasks_helpers.ts; run all three files with `tests/e2e/run.sh 'tests/e2e/tasks(2|3)?\.spec\.ts$'`):
// voice button & voice chat controls, phone voice pill, Shift+Enter/Shift+V/Alt+V on plain items,
// shortcuts menu, two- and three-window linked selection, linked empty-list clear, post-sleep link
// persistence, Shift+click across windows, and Shift+j/k across windows
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)
test.use({ hasTouch: true }) // preserved from tasks.spec.ts so every moved row runs under the same context defaults

// the voice button and v shortcut row's own account: #todoer + #key_buttons installed from mind.items
const VOICE_USER: TestUser = { uid: 'tasks_voice_e2e', displayName: 'Tasks Voice', email: 'tasks_voice@e2e.test' }
// the voice chat button and Shift+V shortcut row's own account: #todoer + #key_buttons installed from mind.items
const VOICE_TALK_USER: TestUser = { uid: 'tasks_voice_talk_e2e', displayName: 'Tasks Voice Talk', email: 'tasks_voice_talk@e2e.test' }
// the phone voice-panel pill row's own account: #todoer + #key_buttons installed from mind.items
const VOICE_PILL_USER: TestUser = { uid: 'tasks_voice_pill_e2e', displayName: 'Tasks Voice Pill', email: 'tasks_voice_pill@e2e.test' }
const VOICE_PILL_SECRET = secretFor(VOICE_PILL_USER, PHRASE)
// the Alt+V on plain named item row's own account: #chat/vault + #todoer installed from mind.items; stand-in window._voice_talk provider
const ALT_TALK_PLAIN_USER: TestUser = { uid: 'tasks_alt_talk_plain_e2e', displayName: 'Tasks Alt Talk Plain', email: 'tasks_alt_talk_plain@e2e.test' }
// the shortcuts-menu row's own account: #todoer + #shortcuts installed from mind.items
const SHORTCUTS_USER: TestUser = { uid: 'tasks_shortcuts_e2e', displayName: 'Tasks Shortcuts', email: 'tasks_shortcuts@e2e.test' }
// the two-windows linked-selection row's account
const WINDOW_USER: TestUser = { uid: 'tasks_window_e2e', displayName: 'Tasks Window', email: 'tasks_window@e2e.test' }
// the two-windows linked empty-list clear row's account
const LINKED_EMPTY_USER: TestUser = { uid: 'tasks_linked_empty_e2e', displayName: 'Tasks Linked Empty', email: 'tasks_linked_empty@e2e.test' }
// the three-windows linked-selection row's account
const THREE_WINDOW_USER: TestUser = { uid: 'tasks_three_window_e2e', displayName: 'Tasks Three Window', email: 'tasks_three_window@e2e.test' }
// the two-windows post-sleep linked-click row's account
const WINDOW_SLEEP_USER: TestUser = { uid: 'tasks_window_sleep_e2e', displayName: 'Tasks Window Sleep', email: 'tasks_window_sleep@e2e.test' }
// the Shift+click across windows row's account
const SHIFT_CLICK_USER: TestUser = { uid: 'tasks_shift_click_e2e', displayName: 'Tasks Shift Click', email: 'tasks_shift_click@e2e.test' }
// the Shift+j/k across windows row's account
const SHIFT_JK_USER: TestUser = { uid: 'tasks_shift_jk_e2e', displayName: 'Tasks Shift JK', email: 'tasks_shift_jk@e2e.test' }

const cleanup = () =>
  cleanupUsers([
    VOICE_USER,
    VOICE_TALK_USER,
    ALT_TALK_PLAIN_USER,
    SHORTCUTS_USER,
    WINDOW_USER,
    THREE_WINDOW_USER,
    WINDOW_SLEEP_USER,
    SHIFT_CLICK_USER,
    SHIFT_JK_USER,
    VOICE_PILL_USER,
  ])

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('voice button click starts window._voice with decoded canonical section rendered in .vault-result, v stops it, absent without _voice, hostile text inert', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', VOICE_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(VOICE_USER.uid).delete()

  const phrase = 'Ready for the owner to review the canary patch.'
  const sharedPhrase = 'Check the shared canary summary.'
  const requestPhrase = 'Focus on the timing regression in the request.'
  const treeBody = [
    phrase,
    sharedPhrase,
    '<img src=x onerror="alert(1)">',
    '<script>alert(2)</script>',
    '<<alert(3)>>',
    'Quoted closer: <!--/inert-->',
  ].join('\n')
  const treeSection = `agent\n${treeBody}`
  const requestBody = [
    requestPhrase,
    sharedPhrase,
    '<img src=x onerror="alert(1)">',
    '<script>alert(2)</script>',
    '<<alert(3)>>',
    'Quoted request closer: <!--/inert-->',
  ].join('\n')
  const requestSection = `request\n${requestBody}`
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
  const page = await context.newPage()
  let page2: Page | null = null
  const dialogs: string[] = []
  const errors: string[] = []
  const createdIds = new Set<string>()
  let undeleted = 0
  const watch = (p: Page, tag: string) => {
    p.on('dialog', dialog => {
      if (dialog.type() == 'beforeunload') void dialog.accept()
      else {
        dialogs.push(`${tag}: ${dialog.type()}: ${dialog.message()}`)
        void dialog.dismiss()
      }
    })
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    p.on('console', msg => {
      if (msg.type() != 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text())) return
      const loc = msg.location()
      if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId })) return
      errors.push(loc.url ? `${tag}: ${msg.text()} (${loc.url})` : `${tag}: ${msg.text()}`)
    })
    p.on('pageerror', err => void errors.push(`${tag}: pageerror: ${err.message}`))
  }
  watch(page, 'p1')

  const recordSavedIds = async (p: Page) => {
    const ids = await p.evaluate(() => ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[])
    for (const id of ids) createdIds.add(id)
  }
  const saved = async () => {
    await expect
      .poll(
        () => page.evaluate(() => window.__items.every((item: any) => item.savedId && !item.saving && !item.saveTask && !item.unackedWrites?.length)),
        { message: 'all items saved and settled', timeout: 60_000 },
      )
      .toBe(true)
    await recordSavedIds(page)
  }
  const assertNoHostileDom = async (p: Page, tag: string) => {
    await expect(p.locator('img[src="x"], img[onerror]'), `${tag}: no hostile img element`).toHaveCount(0)
    const badScripts = await p.evaluate(() =>
      [...document.querySelectorAll('script')].filter(s => (s.textContent ?? '').includes('alert(2)')).length,
    )
    expect(badScripts, `${tag}: no hostile script element`).toBe(0)
  }

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, VOICE_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    await saved()

    // Attach stand-in window._voice on page 1 before reload (before the list is used)
    await page.addInitScript(() => {
      const w = window as any
      const calls: any[] = []
      const settles: Array<{ resolve: (v?: unknown) => void; reject: (e?: unknown) => void }> = []
      w.__voiceCalls = calls
      w.__voiceSettles = settles
      w._voice = (arg: any) => {
        calls.push(arg)
        return new Promise((resolve, reject) => settles.push({ resolve, reject }))
      }
    })
    await page.reload()
    await loaded(page)
    errors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await expect(page.locator('.todoer-widget').first(), 'main todoer widget visible').toBeVisible({ timeout: 10_000 })

    const encodedTree = encodeInert(treeSection)
    const encodedRequest = encodeInert(requestSection)
    expect(encodedTree, 'writer escapes quoted closer in tree on the wire').toContain('<!--\\/inert-->')
    expect(encodedRequest, 'writer escapes quoted closer in request on the wire').toContain('<!--\\/inert-->')
    const itemText = `#vo_item\n#todo voice check\n${encodedTree}\n${encodedRequest}`
    await page.evaluate(t => void window._create(t), itemText)
    await saved()
    const voSavedId = await savedId(page, '#vo_item')
    expect(voSavedId, '#vo_item saved').toBeTruthy()
    createdIds.add(voSavedId!)

    const row = page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: '#vo_item' }).locator('.list-item')
    await expect(row, '#vo_item row visible').toBeVisible({ timeout: 10_000 })
    await row.locator('mark').first().click()
    await expect(mindbox(page), 'MindBox shows #vo_item').toHaveValue('#vo_item', { timeout: 10_000 })
    await expect(page.locator('.container.target'), '#vo_item target visible').toBeVisible({ timeout: 10_000 })
    const inertBlocks = page.locator('.container.target .inert-block')
    await expect(inertBlocks, 'tree and request drawn in one .inert-block').toHaveCount(1, { timeout: 10_000 })
    const vaultResults = inertBlocks.locator('.vault-result')
    await expect(vaultResults, 'one .inert-block holds two .vault-result frames').toHaveCount(2, { timeout: 10_000 })
    await expect(vaultResults.first(), 'tree .vault-result shows the distinctive tree phrase').toContainText(phrase)
    await expect(vaultResults.first(), 'tree .vault-result shows the shared phrase').toContainText(sharedPhrase)
    await expect(vaultResults.last(), 'request .vault-result shows the distinctive request phrase').toContainText(requestPhrase)
    await expect(vaultResults.last(), 'request .vault-result shows the shared phrase').toContainText(sharedPhrase)
    await expect(inertBlocks, '.inert-block is not the invalid-inert-region placeholder').not.toContainText(/invalid inert region/i)

    const voiceBtn = page.locator('.key-buttons-guests > button[data-guest="voice"]')
    await expect(voiceBtn, 'voice button visible in key_buttons strip').toBeVisible({ timeout: 10_000 })
    const btnLook = () =>
      voiceBtn.evaluate(el => ({
        title: (el as HTMLButtonElement).title,
        color: getComputedStyle(el).color,
        optional: (el as HTMLElement).dataset.optional ?? null,
        order: [...(el.parentElement?.children ?? [])].map(c => (c as HTMLElement).dataset.guest ?? ''),
      }))
    await expect
      .poll(btnLook, { message: 'voice button starts off in grey, optional, right after history', timeout: 5_000 })
      .toEqual({
        title: 'Voice (v)',
        color: 'rgb(204, 204, 204)',
        optional: '1',
        order: ['history', 'voice', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
      })

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await voiceBtn.click()

    await expect
      .poll(() => page.evaluate(() => (window as any).__voiceCalls.length), { message: 'stand-in called once on speaker click', timeout: 5_000 })
      .toBe(1)
    const callInfo = await page.evaluate(() => {
      const c = (window as any).__voiceCalls[0]
      const it = window._item('#vo_item', true) as any
      const frames = c.element ? [...c.element.querySelectorAll('.vault-result')] : []
      const lastFrame = frames.length ? frames[frames.length - 1] : null
      return {
        keys: Object.keys(c).sort(),
        item: c.item,
        expectedItem: { id: it.id, saved_id: it.saved_id, label: it.label, name: it.name },
        text: c.text,
        value: c.value,
        sections: c.sections,
        asked: c.asked,
        own: c.own,
        contextIsArray: Array.isArray(c.context),
        context: c.context,
        prompt: typeof c.prompt == 'string' ? c.prompt : null,
        elementConnected: !!c.element && c.element.isConnected === true,
        elementIsTarget: c.element === it.elem,
        sectionConnected: !!c.section && c.section.isConnected === true,
        sectionInElement: !!c.element && !!c.section && c.element.contains(c.section),
        sectionText: c.section?.textContent ?? null,
        sectionIsFirstFrame: frames.length === 2 && c.section === frames[0],
        sectionIsNotLastFrame: !!c.section && !!lastFrame && c.section !== lastFrame,
        isAbortSignal: c.signal instanceof AbortSignal,
        aborted: c.signal?.aborted ?? null,
      }
    })
    expect(callInfo.prompt, 'voice prompt is a string').not.toBeNull()
    expect(callInfo.prompt!, 'voice prompt holds the default template first line').toContain(
      'You are the voice of an agent that works for one person on their notes. Below is what the agent last wrote into one of their notes. Turn it into a short spoken message for that person, as the agent would say it to them in person.',
    )
    const askedAt = callInfo.prompt!.indexOf('What was asked for')
    const wroteAt = callInfo.prompt!.indexOf('What the agent wrote (turn THIS into speech):')
    expect(askedAt, 'voice prompt contains "What was asked for"').toBeGreaterThan(-1)
    expect(wroteAt, 'voice prompt places "What the agent wrote" after "What was asked for"').toBeGreaterThan(askedAt)
    const askedSlot = callInfo.prompt!.slice(askedAt, wroteAt)
    expect(askedSlot, 'voice prompt holds request own phrase after "What was asked for"').toContain(requestPhrase)
    expect(askedSlot, 'voice prompt holds decoded request body without wire backslash').toContain(requestBody)
    expect(callInfo.prompt!.slice(wroteAt), 'voice prompt holds decoded tree body after "What the agent wrote"').toContain(treeBody)
    expect(callInfo.text, 'decoded text drops writer backslash on quoted closer').not.toContain('<!--\\/inert-->')
    expect(callInfo.asked?.[0] ?? '', 'decoded asked drops writer backslash on quoted closer').not.toContain('<!--\\/inert-->')
    expect(callInfo.sectionText ?? '', 'section frame shows tree distinctive phrase').toContain(phrase)
    expect(callInfo.sectionText ?? '', 'section frame does not hold request distinctive phrase').not.toContain(requestPhrase)
    expect(
      { ...callInfo, prompt: undefined, sectionText: undefined },
      'voice payload matches 12 members, decoded tree text, the spoken section whole as its value, asked, sections, own, context, connected element, spoken section frame, and live signal',
    ).toEqual({
      keys: ['asked', 'background', 'context', 'element', 'item', 'own', 'prompt', 'section', 'sections', 'signal', 'text', 'value'],
      item: callInfo.expectedItem,
      expectedItem: callInfo.expectedItem,
      text: treeBody,
      value: treeSection,
      sections: [treeSection, requestSection],
      asked: [requestBody],
      own: '#vo_item\n#todo voice check',
      contextIsArray: true,
      context: [],
      prompt: undefined,
      elementConnected: true,
      elementIsTarget: true,
      sectionConnected: true,
      sectionInElement: true,
      sectionText: undefined,
      sectionIsFirstFrame: true,
      sectionIsNotLastFrame: true,
      isAbortSignal: true,
      aborted: false,
    })
    await expect(voiceBtn, 'voice button stays visible while on').toBeVisible()
    await expect
      .poll(() => voiceBtn.evaluate(el => ({ title: (el as HTMLButtonElement).title, color: getComputedStyle(el).color, optional: (el as HTMLElement).dataset.optional ?? null })), {
        message: 'voice button shows cyan non-optional on state',
        timeout: 5_000,
      })
      .toEqual({ title: 'Stop the voice (v)', color: 'rgb(102, 255, 255)', optional: null })

    await page.keyboard.press('v')
    await expect
      .poll(() => page.evaluate(() => [(window as any).__voiceCalls.length, (window as any).__voiceCalls[0].signal.aborted]), {
        message: 'v aborts signal without calling _voice again',
        timeout: 5_000,
      })
      .toEqual([1, true])
    await expect(voiceBtn, 'voice button visible after abort').toBeVisible()
    await expect
      .poll(() => voiceBtn.evaluate(el => ({ title: (el as HTMLButtonElement).title, color: getComputedStyle(el).color })), {
        message: 'voice button returns to off grey state',
        timeout: 5_000,
      })
      .toEqual({ title: 'Voice (v)', color: 'rgb(204, 204, 204)' })

    // Settle aborted promise cleanly
    await page.evaluate(() => void (window as any).__voiceSettles[0]?.resolve?.())

    // Plain Escape (held with a repeat) with voice on and no field focused stops voice and keeps #vo_item selected; fresh Escape clears MindBox
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await voiceBtn.click()
    await expect
      .poll(() => page.evaluate(() => (window as any).__voiceCalls.length), { message: 'stand-in called second time for Escape check', timeout: 5_000 })
      .toBe(2)
    await expect
      .poll(() => voiceBtn.evaluate(el => ({ title: (el as HTMLButtonElement).title, color: getComputedStyle(el).color })), {
        message: 'voice button cyan on before Escape',
        timeout: 5_000,
      })
      .toEqual({ title: 'Stop the voice (v)', color: 'rgb(102, 255, 255)' })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.down('Escape')
    try {
      await expect
        .poll(() => page.evaluate(() => [(window as any).__voiceCalls.length, (window as any).__voiceCalls[1].signal.aborted]), {
          message: 'Escape aborts voice without calling _voice again',
          timeout: 5_000,
        })
        .toEqual([2, true])
      await expect
        .poll(() => voiceBtn.evaluate(el => ({ title: (el as HTMLButtonElement).title, color: getComputedStyle(el).color })), {
          message: 'voice button returns to off grey state after Escape',
          timeout: 5_000,
        })
        .toEqual({ title: 'Voice (v)', color: 'rgb(204, 204, 204)' })
      await expect(mindbox(page), 'first Escape keeps #vo_item in MindBox while stopping voice').toHaveValue('#vo_item')
      await expect(page.locator('.container.target'), '#vo_item target stays visible after first Escape').toBeVisible()
      await page.keyboard.down('Escape')
      await expect(mindbox(page), 'held Escape repeat keeps #vo_item in MindBox').toHaveValue('#vo_item')
      await expect(page.locator('.container.target'), '#vo_item target stays visible after held Escape repeat').toBeVisible()
    } finally {
      await page.keyboard.up('Escape')
    }
    await expect(mindbox(page), 'releasing held Escape keeps #vo_item in MindBox').toHaveValue('#vo_item')
    await expect(page.locator('.container.target'), '#vo_item target stays visible after releasing held Escape').toBeVisible()
    await page.evaluate(() => void (window as any).__voiceSettles[1]?.resolve?.())

    await page.keyboard.press('Escape')
    await expect(mindbox(page), 'second Escape clears MindBox once voice is off').toHaveValue('', { timeout: 10_000 })

    // Start voice again on #vo_item, focus MindBox, press Escape: voice stops AND Escape passes through to MindBox editor
    // (onEditorDone in index.svelte blurs MindBox on Escape and keeps non-command text; a subsequent Escape clears it)
    await row.locator('mark').first().click()
    await expect(mindbox(page), 'MindBox shows #vo_item again').toHaveValue('#vo_item', { timeout: 10_000 })
    await expect(page.locator('.container.target'), '#vo_item target visible again').toBeVisible({ timeout: 10_000 })
    await expect(voiceBtn, 'voice button visible again').toBeVisible({ timeout: 10_000 })
    await voiceBtn.click()
    await expect
      .poll(() => page.evaluate(() => (window as any).__voiceCalls.length), { message: 'stand-in called third time for focused-MindBox Escape', timeout: 5_000 })
      .toBe(3)
    await focusMindbox(page)
    expect(await page.evaluate(() => (window as any).__voiceCalls[2].signal.aborted), 'voice still active after focusing MindBox').toBe(false)
    await page.keyboard.press('Escape')
    await expect
      .poll(() => page.evaluate(() => [(window as any).__voiceCalls.length, (window as any).__voiceCalls[2].signal.aborted]), {
        message: 'Escape from focused MindBox aborts voice',
        timeout: 5_000,
      })
      .toEqual([3, true])
    await expect
      .poll(() => voiceBtn.evaluate(el => ({ title: (el as HTMLButtonElement).title, color: getComputedStyle(el).color })), {
        message: 'voice button returns to off grey state after focused-MindBox Escape',
        timeout: 5_000,
      })
      .toEqual({ title: 'Voice (v)', color: 'rgb(204, 204, 204)' })
    await expect(mindbox(page), 'Escape from focused MindBox passes through to blur it').not.toBeFocused({ timeout: 5_000 })
    await expect(mindbox(page), 'app keeps non-command #vo_item on Escape inside focused MindBox').toHaveValue('#vo_item')
    await page.evaluate(() => void (window as any).__voiceSettles[2]?.resolve?.())
    await page.keyboard.press('Escape')
    await expect(mindbox(page), 'next Escape after blur clears MindBox').toHaveValue('', { timeout: 10_000 })
    await assertNoHostileDom(page, 'p1')

    // Second page without window._voice shows the strip for #vo_item with no voice button
    page2 = await context.newPage()
    watch(page2, 'p2')
    expect(await interceptMindItems(page2), 'mind.items local checkout on p2').toBe(true)
    await page2.goto(page.url().replace(/[?#].*$/, ''))
    await loaded(page2)
    expect(await page2.evaluate(() => typeof (window as any)._voice), 'p2 has no window._voice').toBe('undefined')
    const row2 = page2.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: '#vo_item' }).locator('.list-item')
    await expect(row2, 'p2 #vo_item row visible').toBeVisible({ timeout: 15_000 })
    await row2.locator('mark').first().click()
    await expect(mindbox(page2), 'p2 MindBox shows #vo_item').toHaveValue('#vo_item', { timeout: 10_000 })
    await expect(page2.locator('.container.target'), 'p2 #vo_item target visible').toBeVisible({ timeout: 10_000 })
    await expect(page2.locator('.key-buttons-guests > button[data-guest="history"]'), 'p2 strip shows history button').toBeVisible({ timeout: 10_000 })
    await expect(page2.locator('.key-buttons-guests > button[data-guest="voice"]'), 'p2 shows no voice button without window._voice').toHaveCount(0)
    await assertNoHostileDom(page2, 'p2')
    // read before the cleanup: deleting the account's documents on the server under two open
    // pages can draw the emulator's own 400 on a channel, which is no error of the row
    expect(dialogs, 'no unexpected dialogs from hostile text').toEqual([])
    expect(errors, 'no console errors or pageerrors on voice row').toEqual([])
  } finally {
    for (const p of [page2, page]) {
      if (!p) continue
      const left = await p
        .evaluate(() => {
          const all = ((window as any).__items as any[]) ?? []
          const ids = all.map(i => i.savedId).filter(Boolean) as string[]
          for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
          return ids
        })
        .catch(() => [] as string[])
      for (const id of left) createdIds.add(id)
    }
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => void undeleted++)
    }
    await firestore()
      .collection('users')
      .doc(VOICE_USER.uid)
      .delete()
      .catch(() => void undeleted++)
    await context.close()
  }
  expect(undeleted, 'known item docs and user doc deleted on the server').toBe(0)
})

test('voice chat button and Shift+V call window._voice_talk for named todo, name unnamed todo first via dialog, show globally for new chat, absent without _voice_talk', async ({ browser }) => {
  const db = firestore()
  const stale = await db.collection('items').where('user', '==', VOICE_TALK_USER.uid).get()
  for (const doc of stale.docs) await doc.ref.delete()
  await db.collection('users').doc(VOICE_TALK_USER.uid).delete()

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: false })
  const page = await context.newPage()
  let page2: Page | null = null
  const dialogs: string[] = []
  const errors: string[] = []
  const createdIds = new Set<string>()
  let undeleted = 0
  const watch = (p: Page, tag: string) => {
    p.on('dialog', dialog => {
      if (dialog.type() == 'beforeunload') void dialog.accept()
      else {
        dialogs.push(`${tag}: ${dialog.type()}: ${dialog.message()}`)
        void dialog.dismiss()
      }
    })
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    p.on('console', msg => {
      if (msg.type() != 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text())) return
      const loc = msg.location()
      if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId })) return
      errors.push(loc.url ? `${tag}: ${msg.text()} (${loc.url})` : `${tag}: ${msg.text()}`)
    })
    p.on('pageerror', err => void errors.push(`${tag}: pageerror: ${err.message}`))
  }
  watch(page, 'p1')

  const recordSavedIds = async (p: Page) => {
    const ids = await p.evaluate(() => ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[])
    for (const id of ids) createdIds.add(id)
  }
  const saved = async () => {
    await expect
      .poll(
        () => page.evaluate(() => window.__items.every((item: any) => item.savedId && !item.saving && !item.saveTask && !item.unackedWrites?.length)),
        { message: 'all items saved and settled', timeout: 60_000 },
      )
      .toBe(true)
    await recordSavedIds(page)
  }
  const installKeyProbe = async (p: Page) => {
    await p.evaluate(() => {
      const w = window as any
      w.__vtKeys = []
      window.addEventListener('keydown', e => {
        if (e.code == 'KeyV' && e.shiftKey) w.__vtKeys.push({ code: e.code, shiftKey: e.shiftKey, defaultPrevented: e.defaultPrevented })
      })
    })
  }

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, VOICE_TALK_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    await saved()

    // Attach stand-in window._voice_talk before reload (before the list is used)
    await page.addInitScript(() => {
      const w = window as any
      const calls: any[] = []
      const active: (boolean | null)[] = []
      w.__talkCalls = calls
      w.__talkActive = active
      w._voice_talk = (arg: any) => {
        calls.push(arg)
        active.push(navigator.userActivation?.isActive ?? null)
      }
    })
    await page.reload()
    await loaded(page)
    await installKeyProbe(page)
    errors.length = 0

    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'todoer widgets mounted', timeout: 30_000 }).toBe(2)
    await expect(page.locator('.todoer-widget').first(), 'main todoer widget visible').toBeVisible({ timeout: 10_000 })

    const namedText = `#vt_item\n#todo voice talk check\n${encodeInert('agent\nReady for a voice chat reply.')}`
    await page.evaluate(t => void window._create(t), namedText)
    await page.evaluate(() => void window._create('unnamed talk check #todo'))
    await page.evaluate(() => void window._create('unnamed talk cancel #todo'))
    await saved()
    const vtSavedId = await savedId(page, '#vt_item')
    expect(vtSavedId, '#vt_item saved').toBeTruthy()
    const unnamedInfo = await page.evaluate(() => {
      const find = (needle: string) => {
        const raw = ((window as any).__items as any[]).find(i => String(i.text ?? '').includes(needle))
        const it = raw ? (window._item(raw.id, true) as any) : null
        return raw ? { id: raw.id as string, savedId: raw.savedId as string, label: (it?.label ?? '') as string } : null
      }
      return { accept: find('unnamed talk check'), cancel: find('unnamed talk cancel') }
    })
    expect(unnamedInfo.accept?.savedId, 'unnamed todo saved').toBeTruthy()
    expect(unnamedInfo.accept?.label, 'unnamed todo has empty label').toBe('')
    expect(unnamedInfo.cancel?.savedId, 'second unnamed todo saved').toBeTruthy()
    expect(unnamedInfo.cancel?.label, 'second unnamed todo has empty label').toBe('')

    const namedRow = page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: '#vt_item' }).locator('.list-item')
    const unnamedRow = page.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: 'unnamed talk check' }).locator('.list-item')
    await expect(namedRow, '#vt_item row visible').toBeVisible({ timeout: 10_000 })
    await expect(unnamedRow, 'unnamed todo row visible').toBeVisible({ timeout: 10_000 })

    // Named todo: talk button visible beside the other strip controls; click calls stand-in once with the 4 item fields
    await namedRow.locator('mark').first().click()
    await expect(mindbox(page), 'MindBox shows #vt_item').toHaveValue('#vt_item', { timeout: 10_000 })
    await expect(page.locator('.container.target'), '#vt_item target visible').toBeVisible({ timeout: 10_000 })
    const talkBtn = page.locator('.key-buttons-guests > button[data-guest="talk"]')
    await expect(talkBtn, 'talk button visible in key_buttons strip').toBeVisible({ timeout: 10_000 })
    await expect
      .poll(
        () =>
          talkBtn.evaluate(el => ({
            title: (el as HTMLButtonElement).title,
            color: getComputedStyle(el).color,
            optional: (el as HTMLElement).dataset.optional ?? null,
            order: [...(el.parentElement?.children ?? [])].map(c => (c as HTMLElement).dataset.guest ?? ''),
          })),
        { message: 'talk button carries expected tooltip, grey colour, optional mark, and strip order', timeout: 5_000 },
      )
      .toEqual({
        title: 'Voice chat (Shift+v)',
        color: 'rgb(204, 204, 204)',
        optional: '1',
        order: ['history', 'talk', 'agent', 'done', 'snooze', 'cancel', 'dnd', 'up', 'down'],
      })

    const expectedItem = await page.evaluate(() => {
      const it = window._item('#vt_item', true) as any
      return { id: it.id, saved_id: it.saved_id, label: it.label, name: it.name, preview: 'voice talk check' }
    })
    expect(await page.evaluate(() => (window as any)._voice_talk_selected?.()), '_voice_talk_selected returns named todo with preview').toEqual({
      id: expectedItem.id,
      saved_id: expectedItem.saved_id,
      name: expectedItem.name,
      label: expectedItem.label,
      canAutoName: false,
      preview: 'voice talk check',
    })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await talkBtn.click()
    await expect.poll(() => page.evaluate(() => (window as any).__talkCalls.length), { message: 'click calls _voice_talk once', timeout: 5_000 }).toBe(1)
    expect(await page.evaluate(() => (window as any).__talkCalls[0]), 'click passes exact { item } with preview').toEqual({ item: expectedItem })
    expect(
      await page.evaluate(() => {
        const c = (window as any).__talkCalls[0]
        return [Object.keys(c), Object.keys(c.item).sort()]
      }),
      'click argument has only item and its five members',
    ).toEqual([['item'], ['id', 'label', 'name', 'preview', 'saved_id']])

    // Shift+V on named todo calls stand-in once more with the same argument
    await page.keyboard.press('Shift+V')
    await expect.poll(() => page.evaluate(() => (window as any).__talkCalls.length), { message: 'Shift+V calls _voice_talk on named todo', timeout: 5_000 }).toBe(2)
    expect(await page.evaluate(() => (window as any).__talkCalls[1]), 'Shift+V passes same { item }').toEqual({ item: expectedItem })
    expect(await page.evaluate(() => (window as any).__vtKeys.at(-1)?.defaultPrevented), 'Shift+V on named todo prevented').toBe(true)

    const modalInput = () =>
      page.evaluate(() => {
        const input = document.querySelector('#modal-input') as HTMLInputElement | null
        return input && { value: input.value, start: input.selectionStart, end: input.selectionEnd, focused: document.activeElement === input }
      })

    // Unnamed todo: talk button opens naming dialog with free name offered; Enter names item and starts voice chat with active user gesture
    await page.evaluate(id => (window._item(id, true) as any).select(), unnamedInfo.accept!.savedId)
    await expect(mindbox(page), 'MindBox selects unnamed todo by saved id').toHaveValue(`id:${unnamedInfo.accept!.savedId}`, { timeout: 10_000 })
    await expect(talkBtn, 'talk button visible for unnamed todo').toBeVisible({ timeout: 10_000 })
    await expect.poll(() => talkBtn.getAttribute('title'), { message: 'unnamed todo tooltip explains naming first', timeout: 5_000 }).toBe('Ask for a name, then voice chat (Shift+v)')
    await talkBtn.click()
    await expect.poll(modalInput, { message: 'naming dialog offers 0 selected', timeout: 10_000 }).toEqual({ value: '0', start: 0, end: 1, focused: true })
    await page.keyboard.press('Enter')
    await expect(page.locator('.modal'), 'naming dialog closed on Enter').toBeHidden({ timeout: 10_000 })
    await expect.poll(() => page.evaluate(() => (window as any).__talkCalls.length), { message: 'Enter invokes _voice_talk once after naming', timeout: 5_000 }).toBe(3)
    const namedAfter = await page.evaluate(id => {
      const it = window._item(id, true) as any
      return { id: it.id, saved_id: it.saved_id, label: it.label, name: it.name, text: it.text, hasChild: window._exists('#0/0') }
    }, unnamedInfo.accept!.savedId)
    expect(namedAfter, 'unnamed todo received #0 with no child created').toEqual({
      id: unnamedInfo.accept!.id,
      saved_id: unnamedInfo.accept!.savedId,
      label: '#0',
      name: '#0',
      text: '#0 unnamed talk check #todo',
      hasChild: false,
    })
    expect(await page.evaluate(() => (window as any).__talkCalls[2]), 'voice talk receives newly named item fields with preview').toEqual({
      item: { id: namedAfter.id, saved_id: namedAfter.saved_id, label: '#0', name: '#0', preview: 'unnamed talk check' },
    })
    expect(await page.evaluate(() => (window as any).__talkActive[2]), 'userActivation.isActive is true inside _voice_talk after Enter').toBe(true)

    // Second unnamed todo: unfocused Shift+V opens naming dialog; Escape writes nothing and does not call _voice_talk
    await page.evaluate(id => (window._item(id, true) as any).select(), unnamedInfo.cancel!.savedId)
    await expect(mindbox(page), 'MindBox selects second unnamed todo by saved id').toHaveValue(`id:${unnamedInfo.cancel!.savedId}`, { timeout: 10_000 })
    await expect(page.locator(`.container.target #item-${unnamedInfo.cancel!.id}`), 'second unnamed todo target visible').toBeVisible({ timeout: 10_000 })
    await expect.poll(() => page.evaluate(() => !(window as any)._mindboxDebounced), { message: 'selection settled before Shift+V', timeout: 5_000 }).toBe(true)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('Shift+V')
    await expect.poll(modalInput, { message: 'naming dialog opened by Shift+V offers 1 selected', timeout: 10_000 }).toEqual({ value: '1', start: 0, end: 1, focused: true })
    expect(await page.evaluate(() => (window as any).__vtKeys.at(-1)?.defaultPrevented), 'Shift+V on unnamed todo prevented').toBe(true)
    await page.keyboard.press('Escape')
    await expect(page.locator('.modal'), 'naming dialog closed on Escape').toBeHidden({ timeout: 10_000 })
    expect(
      await page.evaluate(id => {
        const it = window._item(id, true) as any
        return [(window as any).__talkCalls.length, it.text, it.name, window._exists('#1')]
      }, unnamedInfo.cancel!.savedId),
      'Escape leaves second unnamed todo unchanged with no _voice_talk call',
    ).toEqual([3, 'unnamed talk cancel #todo', `id:${unnamedInfo.cancel!.id}`, false])
    await saved()

    // Nothing selected: talk button visible in global view (click calls with { item: null }), and Shift+V calls stand-in once with { item: null }
    await page.keyboard.press('Escape')
    await expect(mindbox(page), 'MindBox cleared').toHaveValue('', { timeout: 10_000 })
    await expect(page.locator('.container.target'), 'no target item selected').toHaveCount(0, { timeout: 10_000 })
    await expect(talkBtn, 'talk button visible globally with no selection').toBeVisible({ timeout: 10_000 })
    await expect
      .poll(
        () =>
          talkBtn.evaluate(el => ({
            title: (el as HTMLButtonElement).title,
            optional: (el as HTMLElement).dataset.optional ?? null,
            order: [...(el.parentElement?.children ?? [])].map(c => (c as HTMLElement).dataset.guest ?? ''),
          })),
        { message: 'global talk button tooltip, optional mark, and placement before fixed buttons', timeout: 5_000 },
      )
      .toEqual({ title: 'Start a new voice chat (Shift+v)', optional: '1', order: ['talk', 'dnd', 'up', 'down'] })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await talkBtn.click()
    await expect.poll(() => page.evaluate(() => (window as any).__talkCalls.length), { message: 'global talk button calls _voice_talk once with null item', timeout: 5_000 }).toBe(4)
    expect(await page.evaluate(() => (window as any).__talkCalls[3]), 'global button passes { item: null }').toEqual({ item: null })
    expect(await page.evaluate(() => Object.keys((window as any).__talkCalls[3])), 'global button argument has only item').toEqual(['item'])
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('Shift+V')
    await expect.poll(() => page.evaluate(() => (window as any).__talkCalls.length), { message: 'Shift+V calls _voice_talk for new chat', timeout: 5_000 }).toBe(5)
    expect(await page.evaluate(() => (window as any).__talkCalls[4]), 'new chat passes { item: null }').toEqual({ item: null })
    expect(await page.evaluate(() => Object.keys((window as any).__talkCalls[4])), 'new chat argument has only item').toEqual(['item'])

    // With both voice functions present, talk stands immediately before voice; optional screenshots under TALK_SHOTS_DIR
    const shotsDir = process.env.TALK_SHOTS_DIR
    await page.evaluate(() => {
      ;(window as any)._voice = () => new Promise(() => {})
    })
    try {
      await namedRow.locator('mark').first().click()
      await expect(mindbox(page), 'MindBox shows #vt_item with both voice functions').toHaveValue('#vt_item', { timeout: 10_000 })
      await expect(talkBtn, 'talk button visible with both functions').toBeVisible({ timeout: 10_000 })
      await expect(page.locator('.key-buttons-guests > button[data-guest="voice"]'), 'voice button visible with both functions').toBeVisible({ timeout: 10_000 })
      await expect
        .poll(() => talkBtn.evaluate(el => (el.nextElementSibling as HTMLElement | null)?.dataset.guest ?? null), {
          message: 'talk button immediately precedes voice button when both show',
          timeout: 5_000,
        })
        .toBe('voice')
      // With both voice functions present, #vt_item hands 10 split buttons (w_piece(10, split) = 622) with no max field:
      // drops to two rows at 621 px, then returns to ONE row at 719 px with reload hidden and every button inside
      await page.setViewportSize({ width: 621, height: 800 })
      await expect
        .poll(() => page.evaluate(() => [window.innerWidth, document.querySelector('.key-buttons-guests')?.className ?? null]), {
          message: 'at 621 px (1 px below w_piece(10, split)=622), real todoer + key_buttons uses second row',
          timeout: 5_000,
        })
        .toEqual([621, 'key-buttons-guests floor'])
      await page.setViewportSize({ width: 719, height: 800 })
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const g = document.querySelector('.key-buttons-guests') as HTMLElement | null
              const s = document.querySelector('.key-buttons-nav') as HTMLElement | null
              const bg = document.querySelector('.key-buttons-bg') as HTMLElement | null
              const r = document.querySelector('[data-key-buttons="reload"]') as HTMLElement | null
              const vis = [...(g?.children ?? [])].filter(el => !(el as HTMLElement).hidden)
              const all = [...vis, ...(s?.children ?? [])].map(el => el.getBoundingClientRect())
              return {
                width: window.innerWidth,
                hasMax: 'max' in ((window as any)._key_buttons_guests ?? {}),
                visCount: vis.length,
                cls: g?.className ?? null,
                bgCls: bg?.className ?? null,
                reloadHidden: r?.hidden ?? null,
                sameRow: all.length > 0 && all.every(b => Math.round(b.top - all[0].top) === 0),
                allInside: all.length > 0 && all.every(b => b.left >= 0 && b.right <= window.innerWidth),
              }
            }),
          { message: 'at 719 px with both voice hooks, real todoer + key_buttons stays on one row with reload hidden and no max', timeout: 5_000 },
        )
        .toEqual({ width: 719, hasMax: false, visCount: 10, cls: 'key-buttons-guests', bgCls: 'key-buttons-bg desktop split', reloadHidden: true, sameRow: true, allInside: true })
      await page.setViewportSize({ width: 1280, height: 800 })
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true })
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        const box = await page.locator('.key-buttons-guests').boundingBox()
        expect(box, 'guest strip bounding box available').toBeTruthy()
        await page.screenshot({
          path: resolve(shotsDir, 'vt1_strip.png'),
          clip: {
            x: Math.max(0, box!.x - 20),
            y: Math.max(0, box!.y - 20),
            width: Math.min(1280 - Math.max(0, box!.x - 20), box!.width + 40),
            height: Math.min(800 - Math.max(0, box!.y - 20), box!.height + 36),
          },
        })
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(page.locator('.key-buttons-guests.floor'), 'guest strip moves to second floor at 390 px').toBeVisible({ timeout: 10_000 })
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        await page.screenshot({
          path: resolve(shotsDir, 'vt1_strip_phone.png'),
          clip: { x: 0, y: 734, width: 390, height: 110 },
        })
      }
    } finally {
      await page.evaluate(() => void delete (window as any)._voice)
      await page.setViewportSize({ width: 1280, height: 800 })
    }

    // Second page without window._voice_talk: no talk button and Shift+V is not claimed
    page2 = await context.newPage()
    watch(page2, 'p2')
    expect(await interceptMindItems(page2), 'mind.items local checkout on p2').toBe(true)
    await page2.goto(page.url().replace(/[?#].*$/, ''))
    await loaded(page2)
    await installKeyProbe(page2)
    expect(await page2.evaluate(() => typeof (window as any)._voice_talk), 'p2 has no window._voice_talk').toBe('undefined')
    const row2 = page2.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: '#vt_item' }).locator('.list-item')
    await expect(row2, 'p2 #vt_item row visible').toBeVisible({ timeout: 15_000 })
    await row2.locator('mark').first().click()
    await expect(mindbox(page2), 'p2 MindBox shows #vt_item').toHaveValue('#vt_item', { timeout: 10_000 })
    await expect(page2.locator('.key-buttons-guests > button[data-guest="history"]'), 'p2 strip shows history').toBeVisible({ timeout: 10_000 })
    await expect(page2.locator('.key-buttons-guests > button[data-guest="talk"]'), 'p2 shows no talk button').toHaveCount(0)
    await page2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page2.keyboard.press('Shift+V')
    await expect.poll(() => page2!.evaluate(() => (window as any).__vtKeys.length), { message: 'p2 Shift+V delivered on #vt_item', timeout: 5_000 }).toBe(1)
    await page2.keyboard.press('Escape')
    await expect(mindbox(page2), 'p2 MindBox cleared').toHaveValue('', { timeout: 10_000 })
    await page2.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page2.keyboard.press('Shift+V')
    await expect.poll(() => page2!.evaluate(() => (window as any).__vtKeys.length), { message: 'p2 Shift+V delivered with no selection', timeout: 5_000 }).toBe(2)
    expect(
      await page2.evaluate(() => (window as any).__vtKeys.map((k: any) => k.defaultPrevented)),
      'p2 Shift+V not prevented without window._voice_talk',
    ).toEqual([false, false])

    expect(dialogs, 'no unexpected dialogs on voice talk row').toEqual([])
    expect(errors, 'no console errors or pageerrors on voice talk row').toEqual([])
  } finally {
    for (const p of [page2, page]) {
      if (!p) continue
      const left = await p
        .evaluate(() => {
          const all = ((window as any).__items as any[]) ?? []
          const ids = all.map(i => i.savedId).filter(Boolean) as string[]
          for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
          return ids
        })
        .catch(() => [] as string[])
      for (const id of left) createdIds.add(id)
    }
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => void undeleted++)
    }
    await firestore()
      .collection('users')
      .doc(VOICE_TALK_USER.uid)
      .delete()
      .catch(() => void undeleted++)
    await context.close()
  }
  expect(undeleted, 'known item docs and user doc deleted on the server').toBe(0)
})

test('phone touch bar hides talk and ownsControls voice while the voice pill is registered and restores them on withdrawal', async ({ browser }) => {
  const db = firestore()
  for (const d of (await db.collection('items').where('user', '==', VOICE_PILL_USER.uid).get()).docs) await d.ref.delete()
  await db.collection('users').doc(VOICE_PILL_USER.uid).delete()
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  const dialogs: string[] = [], errors: string[] = [], createdIds = new Set<string>()
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080', projectId = laneProjectId()
  let undeleted = 0
  page.on('dialog', d => (d.type() == 'beforeunload' ? void d.accept() : (dialogs.push(`${d.type()}: ${d.message()}`), void d.dismiss())))
  page.on('console', m => {
    if (m.type() != 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(m.text())) return
    if (!isEmulatorChannel400({ text: m.text(), location: m.location(), argsCount: m.args().length }, { emulatorHost, projectId })) errors.push(m.text())
  })
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))
  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, VOICE_PILL_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    await expect.poll(() => page.evaluate(() => window.__items.every((i: any) => i.savedId && !i.saving && !i.saveTask && !i.unackedWrites?.length)), { timeout: 60_000 }).toBe(true)
    await page.reload()
    await loaded(page)
    errors.length = 0
    await page.evaluate(() => (window._item('#todoer') as any).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await page.evaluate(t => void window._create(t), `#vp_todo\n#todo Review phone voice toolbar\n${encodeInert('agent\nReady to read aloud on the phone.')}`)
    await expect.poll(() => savedId(page, '#vp_todo'), { timeout: 30_000 }).toBeTruthy()
    const todoId = (await savedId(page, '#vp_todo'))!
    createdIds.add('e2e-vp-todo-store')
    await writeStore('e2e-vp-todo-store', `global_store_${todoId}`, { _agent: { state: { held: 'agent', reason: 'running', epoch: 1, rev: 1, updated: Date.now() } } }, VOICE_PILL_USER, VOICE_PILL_SECRET)
    await expect.poll(() => page.locator('.todoer-widget').nth(1).locator('.list > .list-item-container', { hasText: '#vp_todo' }).count(), { timeout: 15_000 }).toBe(1)
    await page.evaluate(() => {
      const w = window as any
      w._voice = Object.assign(() => new Promise(() => {}), { ownsControls: true })
      w._voice_talk = () => {}
      w._key_buttons_pill = { name: 'voice', label: 'Voice', title: 'Open voice chat', box: 16, on: false, sheet: false, icon: 'M8 2.2a2.1 2.1 0 0 1 2.1 2.1v3.4a2.1 2.1 0 1 1-4.2 0V4.3A2.1 2.1 0 0 1 8 2.2zM4.4 7.7a3.6 3.6 0 0 0 7.2 0M8 11.3v2.5M6 13.8h4', press: () => {}, change: () => {} }
      w._key_buttons?.pill?.()
    })
    await userSet(page, '#vp_todo')
    const pill = page.locator('[data-key-buttons="pill"][data-pill="voice"]')
    const talk = page.locator('.key-buttons-guests > button[data-guest="talk"]')
    const voice = page.locator('.key-buttons-guests > button[data-guest="voice"]')
    await expect(pill, 'voice pill visible on 393 px touch bar').toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.key-buttons-guests > button[data-guest="owner"]'), 'delegated todo buttons drawn').toBeVisible({ timeout: 10_000 })
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'coarse pointer emulated').toBe(true)
    if (process.env.VOICE_DUP_SHOT) {
      mkdirSync(resolve(process.env.VOICE_DUP_SHOT, '..'), { recursive: true })
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      await page.screenshot({ path: process.env.VOICE_DUP_SHOT, clip: { x: 0, y: 852 - 288, width: 393, height: 288 } })
    }
    await expect(talk, 'talk button omitted while voice pill is registered').toHaveCount(0)
    await expect(voice, 'voice button omitted while voice pill is registered').toHaveCount(0)
    await page.evaluate(() => { delete (window as any)._key_buttons_pill; (window as any)._key_buttons?.pill?.() })
    await userSet(page, '')
    await userSet(page, '#vp_todo')
    await expect(pill, 'voice pill hidden after withdrawal').toBeHidden({ timeout: 10_000 })
    await expect(talk, 'talk button restored after pill withdrawal').toBeVisible({ timeout: 10_000 })
    await expect(voice, 'voice button restored after pill withdrawal').toBeVisible({ timeout: 10_000 })
    expect(dialogs, 'no unexpected dialogs').toEqual([])
    expect(errors, 'no console errors or pageerrors').toEqual([])
  } finally {
    const ids = await page.evaluate(() => {
      const all = [...(((window as any).__items as any[]) ?? [])]
      const saved = all.map(i => i.savedId).filter(Boolean) as string[]
      for (const i of all) window._item(i.id, true)?.delete(false)
      return saved
    }).catch(() => [] as string[])
    for (const id of ids) createdIds.add(id)
    for (const id of createdIds) await db.collection('items').doc(id).delete().catch(() => void undeleted++)
    await db.collection('users').doc(VOICE_PILL_USER.uid).delete().catch(() => void undeleted++)
    await context.close()
  }
  expect(undeleted, 'all created docs and user doc deleted on server').toBe(0)
})

// Plain named item (incl. hostile label) from every way in — owner's word of 2026-12-17:
// Shift+Enter, Alt+V, and Shift+V all create a standalone vault chat under a uniquely named plain
// item (without requiring supportsChatChild on window._voice_talk), while excluded items (#vault/...,
// #_autodep) keep plain children and top-level voice fallback.
test('Shift+Enter, Shift+V, and Alt+V on a plain named item (incl. hostile label) create standalone chat and continuation while excluded items stay plain', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: false })
  const page = await context.newPage()
  const rowDialogs: string[] = []
  const errors: string[] = []
  const createdIds = new Set<string>()
  let undeleted = 0
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  page.on('dialog', dialog => {
    if (dialog.type() == 'beforeunload') void dialog.accept()
    else {
      rowDialogs.push(`${dialog.type()}: ${dialog.message()}`)
      void dialog.dismiss()
    }
  })
  page.on('console', msg => {
    if (msg.type() != 'error' || /ERR_NAME_NOT_RESOLVED|#template\/example/.test(msg.text())) return
    const loc = msg.location()
    if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId })) return
    errors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
  })
  page.on('pageerror', err => void errors.push(`pageerror: ${err.message}`))

  const recordSavedIds = async () => {
    const ids = await page.evaluate(() => ((window as any).__items as any[]).map(i => i.savedId).filter(Boolean) as string[])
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
  const selectTarget = async (label: string) => {
    if (!(await page.evaluate(() => document.activeElement?.id === 'textarea-mindbox'))) {
      await focusMindbox(page)
    }
    await mindbox(page).fill(label)
    await expect
      .poll(
        () =>
          page.evaluate(lbl => {
            const w = window as any
            const targetId = document.querySelector('.container.target')?.getAttribute('data-item-id')
            const expectedId = window._item(lbl, true)?.id
            return (
              !w._mindboxDebounced &&
              typeof targetId === 'string' &&
              targetId.length > 0 &&
              targetId === expectedId &&
              w._server_confirmed === true &&
              w._server_current === true
            )
          }, label),
        { message: `MindBox settled on ${label} with confirmed current corpus`, timeout: 15_000 },
      )
      .toBe(true)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  }
  const altTalkAndExpect = async (targetLabel: string, childLabel: string, expectedText: string, message: string) => {
    await selectTarget(targetLabel)
    await page.keyboard.press('Alt+KeyV')
    await expect
      .poll(() => page.evaluate(lbl => (window._item(lbl, true) as any)?.text ?? null, childLabel), {
        message,
        timeout: 15_000,
      })
      .toBe(expectedText)
    await saved()
  }
  const chatVaultChildCount = () =>
    page.evaluate(() => ((window as any).__items as { label?: string }[]).filter(i => /^#chat\/vault\/\d+$/.test(i.label ?? '')).length)

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(page, ALT_TALK_PLAIN_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
    await waitForApp(page)
    expect(await install(page, 'chat/vault'), '/_install chat/vault').toBeNull()
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await saved()
    await page.reload()
    await loaded(page)
    errors.length = 0

    // Install stand-in window._voice_talk provider implementing the extension contract
    await page.evaluate(() => {
      const w = window as any
      w.__standInCalls = []
      const standIn = Object.assign(
        (arg: any) => {
          w.__standInCalls.push(arg)
          if (!arg?.item) return
          const ref = arg.item
          const live = window._item(ref.saved_id, true) as any
          if (!live || live.id !== ref.id || live.saved_id !== ref.saved_id || live.name !== ref.name) {
            throw new Error('stand-in: target item mismatch')
          }
          const base = typeof live.label === 'string' ? live.label : ''
          if (!base.startsWith('#')) throw new Error('stand-in: target has no label')
          let n = 0
          while (w._exists(`${base}/${n}`, true)) n++
          const child = `${base}/${n}`
          const header = w._voice_talk_child_header?.(live, `${child} `)
          if (typeof header !== 'string' || !header) throw new Error('stand-in: no-chat-followup')
          void window._create(`${child}${header}${arg.text ?? ''}`, { mindbox_text: child })
        },
        { supportsText: true, supportsBackgroundText: true, supportsChatChild: true },
      )
      w._voice_talk = standIn
    })

    const PLAIN = '#map/goals'
    const HOSTILE = '#map/a\\b/$name·x'
    await page.evaluate(
      ([plain, hostile]) => {
        void window._create(`${plain} Long-term goals`)
        void window._create(`${hostile}\nHostile label plain note`)
      },
      [PLAIN, HOSTILE],
    )
    await saved()

    expect(
      await page.evaluate(lbl => {
        const it = window._item(lbl, true) as any
        return it ? { label: it.label, name: it.name } : null
      }, HOSTILE),
      'hostile label parsed intact by app',
    ).toEqual({ label: HOSTILE, name: HOSTILE })

    const topChatsBefore = await chatVaultChildCount()

    // 1. Alt+V on a plain named item creates <label>/0 as a standalone vault chat with the fixed sentence and no new #chat/vault/N
    await altTalkAndExpect(
      PLAIN,
      `${PLAIN}/0`,
      `${PLAIN}/0 #_chat/vault #_autodep\n<<user>> [voice] Tell me about this`,
      'Alt+V created #map/goals/0 standalone vault chat',
    )
    expect(await chatVaultChildCount(), 'no new #chat/vault/N created for plain named item').toBe(topChatsBefore)
    await expect(mindbox(page), 'MindBox navigated to #map/goals/0').toHaveValue(`${PLAIN}/0`, { timeout: 10_000 })

    // 2. Shift+Enter on the same plain item now creates a standalone vault chat (#map/goals/1)
    // with the hook's bridge-facing header (owner's word of 2026-12-17)
    const EXPECTED_SHIFT_HDR = `${PLAIN}/1 #_chat/vault #_autodep\n<<user>> `
    await selectTarget(PLAIN)
    await focusMindbox(page)
    await page.keyboard.press('Shift+Enter')
    await expect
      .poll(() => page.evaluate(lbl => !!window._item(lbl, true), `${PLAIN}/1`), {
        message: 'Shift+Enter created #map/goals/1',
        timeout: 15_000,
      })
      .toBe(true)
    const plainChildEditorId = await page.evaluate(lbl => 'textarea-' + window._item(lbl, true)!.id, `${PLAIN}/1`)
    const plainChildArea = page.locator(`#${plainChildEditorId}`)
    await expect(plainChildArea, 'Shift+Enter opened chat child editor with standalone hook header').toHaveValue(EXPECTED_SHIFT_HDR, {
      timeout: 10_000,
    })
    expect(
      await plainChildArea.evaluate(el => {
        const ta = el as HTMLTextAreaElement
        return [ta.selectionStart, ta.selectionEnd]
      }),
      'caret collapsed at end of standalone chat header',
    ).toEqual([EXPECTED_SHIFT_HDR.length, EXPECTED_SHIFT_HDR.length])
    await page.keyboard.type('typed chat body')
    await plainChildArea.press('Shift+Enter')
    await expect(plainChildArea, 'Shift+Enter saved and closed chat child editor').toHaveCount(0, { timeout: 15_000 })
    await saved()
    expect(await read(page, `${PLAIN}/1`), 'Shift+Enter child saved bridge-facing standalone chat text').toBe(
      `${EXPECTED_SHIFT_HDR}typed chat body`,
    )

    // 2b. Excluded items (#vault/... and #_autodep carrier) keep plain children on Shift+Enter
    const EXCL_VAULT = '#vault/plain_excl'
    const EXCL_AD = '#map_ad_excl'
    await page.evaluate(
      ([ev, ea]) => {
        void window._create(`${ev}\nUnder vault excluded`)
        void window._create(`${ea} #_autodep\nAutodep carrier excluded`)
      },
      [EXCL_VAULT, EXCL_AD],
    )
    await saved()
    for (const [excl, label] of [
      [EXCL_VAULT, '#vault/...'],
      [EXCL_AD, '#_autodep carrier'],
    ] as const) {
      await selectTarget(excl)
      await focusMindbox(page)
      await page.keyboard.press('Shift+Enter')
      await expect
        .poll(() => page.evaluate(lbl => !!window._item(lbl, true), `${excl}/0`), {
          message: `Shift+Enter created ${excl}/0`,
          timeout: 15_000,
        })
        .toBe(true)
      const edId = await page.evaluate(lbl => 'textarea-' + window._item(lbl, true)!.id, `${excl}/0`)
      const edArea = page.locator(`#${edId}`)
      await expect(edArea, `${label}: Shift+Enter opened plain child editor without chat header`).toHaveValue(`${excl}/0 `, {
        timeout: 10_000,
      })
      await edArea.fill(`${excl}/0 plain note body`)
      await edArea.press('Shift+Enter')
      await expect(edArea, `${label}: Shift+Enter saved and closed plain child editor`).toHaveCount(0, { timeout: 15_000 })
      await saved()
      expect(await read(page, `${excl}/0`), `${label}: child stayed a plain note`).toBe(`${excl}/0 plain note body`)
    }

    // 2c. Table-driven check across every child-creation family in onEditorDone / Editor.svelte
    // (owner's word of 2026-12-17: all child-creation shortcuts consistent with Shift+Enter), plus
    // a non-Shift+Enter family on an excluded item and synthetic window._create with the label text.
    const KEYS_PARENT = '#map/keys'
    await page.evaluate(lbl => {
      void window._create(`${lbl} Key family parent`)
    }, KEYS_PARENT)
    await saved()
    const keyFamilies: readonly {
      name: string
      focusBox: boolean
      opensEditor: boolean
      trigger: () => Promise<void>
    }[] = [
      { name: 'Shift+Enter', focusBox: false, opensEditor: true, trigger: () => page.keyboard.press('Shift+Enter') },
      { name: 'Alt+Enter', focusBox: false, opensEditor: true, trigger: () => page.keyboard.press('Alt+Enter') },
      { name: 'Shift+Alt+Enter', focusBox: false, opensEditor: true, trigger: () => page.keyboard.press('Shift+Alt+Enter') },
      { name: 'Ctrl+Enter', focusBox: true, opensEditor: true, trigger: () => page.keyboard.press('Control+Enter') },
      { name: 'Shift+Ctrl+Enter (MindBox)', focusBox: true, opensEditor: true, trigger: () => page.keyboard.press('Shift+Control+Enter') },
      { name: 'Ctrl+S', focusBox: true, opensEditor: true, trigger: () => page.keyboard.press('Control+KeyS') },
      { name: 'MindBox Create button', focusBox: true, opensEditor: true, trigger: () => page.locator('.header .button.create').click() },
      { name: 'Ctrl+Alt+Enter (two-modifier, no editor)', focusBox: false, opensEditor: false, trigger: () => page.keyboard.press('Control+Alt+Enter') },
      { name: 'Ctrl+Alt+S (two-modifier S, no editor)', focusBox: false, opensEditor: false, trigger: () => page.keyboard.press('Control+Alt+KeyS') },
    ]
    for (let i = 0; i < keyFamilies.length; i++) {
      const fam = keyFamilies[i]
      const childLbl = `${KEYS_PARENT}/${i}`
      const expectedHdr = `${childLbl} #_chat/vault #_autodep\n<<user>> `
      await selectTarget(KEYS_PARENT)
      if (fam.focusBox) await focusMindbox(page)
      await fam.trigger()
      await expect
        .poll(() => page.evaluate(lbl => !!window._item(lbl, true), childLbl), {
          message: `${fam.name}: created ${childLbl}`,
          timeout: 15_000,
        })
        .toBe(true)
      const childInfo = await page.evaluate(lbl => {
        const it = window._item(lbl, true) as any
        const raw = ((window as any).__items as any[]).find(x => x.id === it?.id)
        return { id: it?.id ?? null, text: it?.text ?? null, editing: !!raw?.editing }
      }, childLbl)
      expect(childInfo.text, `${fam.name}: child text is standalone vault chat header`).toBe(expectedHdr)
      const edArea = page.locator(`#textarea-${childInfo.id}`)
      if (fam.opensEditor) {
        expect(childInfo.editing, `${fam.name}: opened item editor`).toBe(true)
        await expect(edArea, `${fam.name}: editor holds standalone chat header`).toHaveValue(expectedHdr, { timeout: 10_000 })
        expect(
          await edArea.evaluate(el => {
            const ta = el as HTMLTextAreaElement
            return [ta.selectionStart, ta.selectionEnd]
          }),
          `${fam.name}: caret collapsed at end of chat header`,
        ).toEqual([expectedHdr.length, expectedHdr.length])
        await saved()
        await edArea.press('Escape')
        await expect(edArea, `${fam.name}: closed editor after check`).toHaveCount(0, { timeout: 10_000 })
      } else {
        expect(childInfo.editing, `${fam.name}: two-modifier creation opens no editor`).toBe(false)
        await expect(edArea, `${fam.name}: no item textarea mounted`).toHaveCount(0)
        await saved()
      }
      expect(await read(page, childLbl), `${fam.name}: persisted standalone chat header`).toBe(expectedHdr)
    }

    // Non-Shift+Enter family (Alt+Enter) on an excluded item (#vault/plain_excl) stays plain
    await selectTarget(EXCL_VAULT)
    await page.keyboard.press('Alt+Enter')
    await expect
      .poll(() => page.evaluate(lbl => !!window._item(lbl, true), `${EXCL_VAULT}/1`), {
        message: 'Alt+Enter on excluded #vault/plain_excl created #vault/plain_excl/1',
        timeout: 15_000,
      })
      .toBe(true)
    const exclAltId = await page.evaluate(lbl => window._item(lbl, true)!.id as string, `${EXCL_VAULT}/1`)
    const exclAltArea = page.locator(`#textarea-${exclAltId}`)
    await expect(exclAltArea, 'Alt+Enter on excluded item opened plain child editor without chat header').toHaveValue(`${EXCL_VAULT}/1 `, {
      timeout: 10_000,
    })
    expect(
      await exclAltArea.evaluate(el => {
        const ta = el as HTMLTextAreaElement
        return [ta.selectionStart, ta.selectionEnd]
      }),
      'Alt+Enter on excluded item placed caret at end of plain prefix',
    ).toEqual([`${EXCL_VAULT}/1 `.length, `${EXCL_VAULT}/1 `.length])
    await saved()
    await exclAltArea.press('Escape')
    await expect(exclAltArea, 'closed excluded Alt+Enter editor').toHaveCount(0, { timeout: 10_000 })
    expect(await read(page, `${EXCL_VAULT}/1`), 'excluded Alt+Enter child persisted plain').toBe(`${EXCL_VAULT}/1 `)

    // Callers without a key (window._create with the unique label's text):
    // - with { history: true } or { emulate_button: true } (passes truthy e = {} despite no key): enters child-allocation block and hook
    // - bare window._create(label) (default history: false -> e = null): stays a plain item with no chat header
    const histIdx = keyFamilies.length
    const histResult = await page.evaluate(lbl => {
      const created = window._create(lbl, { history: true }) as any
      const raw = ((window as any).__items as any[]).find(x => x.id === created?.id)
      return { text: created?.text ?? null, editing: !!raw?.editing }
    }, KEYS_PARENT)
    expect(histResult, 'window._create(label, { history: true }) passes truthy e = {} and creates standalone chat child').toEqual({
      text: `${KEYS_PARENT}/${histIdx} #_chat/vault #_autodep\n<<user>> `,
      editing: false,
    })
    const emulIdx = histIdx + 1
    const emulResult = await page.evaluate(lbl => {
      const created = window._create(lbl, { emulate_button: true }) as any
      const raw = ((window as any).__items as any[]).find(x => x.id === created?.id)
      return { text: created?.text ?? null, editing: !!raw?.editing }
    }, KEYS_PARENT)
    expect(emulResult, 'window._create(label, { emulate_button: true }) implies history and creates standalone chat child').toEqual({
      text: `${KEYS_PARENT}/${emulIdx} #_chat/vault #_autodep\n<<user>> `,
      editing: false,
    })
    const bareResult = await page.evaluate(lbl => {
      const created = window._create(lbl) as any
      const raw = ((window as any).__items as any[]).find(x => x.id === created?.id)
      return { text: created?.text ?? null, editing: !!raw?.editing }
    }, KEYS_PARENT)
    expect(bareResult, 'bare window._create(label) passes e = null and creates plain item with no chat header').toEqual({
      text: KEYS_PARENT,
      editing: false,
    })
    await saved()

    // 3. Hostile label allowed by the app's label rule round-trips intact as a standalone child chat
    await altTalkAndExpect(
      HOSTILE,
      `${HOSTILE}/0`,
      `${HOSTILE}/0 #_chat/vault #_autodep\n<<user>> [voice] Tell me about this`,
      'Alt+V created hostile-label standalone vault chat',
    )
    expect(
      await page.evaluate(lbl => {
        const it = window._item(lbl, true) as any
        return it ? { label: it.label, name: it.name } : null
      }, `${HOSTILE}/0`),
      'hostile child chat kept its label intact',
    ).toEqual({ label: `${HOSTILE}/0`, name: `${HOSTILE}/0` })
    expect(await chatVaultChildCount(), 'no new #chat/vault/N created for hostile plain item').toBe(topChatsBefore)

    // 4. Actual continuation under the new standalone chat (#map/goals/0 -> #map/goals/0/0)
    await altTalkAndExpect(
      `${PLAIN}/0`,
      `${PLAIN}/0/0`,
      `${PLAIN}/0/0\n<<user>> [voice] Tell me about this`,
      'Alt+V on standalone chat created autodep continuation',
    )
    expect(await chatVaultChildCount(), 'still no new #chat/vault/N created').toBe(topChatsBefore)

    // 5. Stand-in provider WITHOUT supportsChatChild (owner's word of 2026-12-17: the one rule no
    // longer needs the extension flag): _voice_talk_selected and _voice_talk_target return #map/goals,
    // Alt+V and Shift+V both create child chats under #map/goals, and an excluded item (#vault/plain_excl)
    // still falls back to a top-level new chat naming it
    // Assert complete provider call log before reset so an unexpected top-level fallback fails the row
    expect(
      await page.evaluate(() =>
        ((window as any).__standInCalls as any[]).map(c => ({ name: c?.item?.name ?? null, text: c?.text ?? null })),
      ),
      'provider calls before section 5 are exactly the 3 child-chat Alt+V calls with zero top-level fallbacks',
    ).toEqual([
      { name: PLAIN, text: '[voice] Tell me about this' },
      { name: HOSTILE, text: '[voice] Tell me about this' },
      { name: `${PLAIN}/0`, text: '[voice] Tell me about this' },
    ])
    await selectTarget(PLAIN)
    const noCapSetup = await page.evaluate(lbl => {
      const w = window as any
      delete w._voice_talk.supportsChatChild
      w.__standInCalls.length = 0
      const it = w._item(lbl, true)
      return {
        id: it?.id ?? null,
        savedId: it?.saved_id ?? null,
        sel: w._voice_talk_selected?.() ?? null,
        target: w._voice_talk_target?.() ?? null,
        header: w._voice_talk_child_header?.(it, `${lbl}/2 `) ?? null,
      }
    }, PLAIN)
    expect(noCapSetup, 'without supportsChatChild: _voice_talk_selected, _voice_talk_target, and _voice_talk_child_header all cover #map/goals').toEqual({
      id: noCapSetup.id,
      savedId: noCapSetup.savedId,
      sel: { id: noCapSetup.id, saved_id: noCapSetup.savedId, name: PLAIN, label: PLAIN, canAutoName: false, preview: 'Long-term goals' },
      target: { id: noCapSetup.id, saved_id: noCapSetup.savedId, label: PLAIN, name: PLAIN },
      header: ' #_chat/vault #_autodep\n<<user>> ',
    })
    await altTalkAndExpect(
      PLAIN,
      `${PLAIN}/2`,
      `${PLAIN}/2 #_chat/vault #_autodep\n<<user>> [voice] Tell me about this`,
      'without supportsChatChild: Alt+V still creates #map/goals/2 standalone vault chat',
    )
    await selectTarget(PLAIN)
    await page.keyboard.press('Shift+KeyV')
    await expect
      .poll(() => page.evaluate(lbl => (window._item(lbl, true) as any)?.text ?? null, `${PLAIN}/3`), {
        message: 'Shift+V on plain named item created #map/goals/3 child chat',
        timeout: 15_000,
      })
      .toBe(`${PLAIN}/3 #_chat/vault #_autodep\n<<user>> `)
    await saved()
    expect(await chatVaultChildCount(), 'still no new #chat/vault/N created after Alt+V and Shift+V').toBe(topChatsBefore)

    // Assert complete provider call log for section 5 before reset (Alt+V and Shift+V only, no fallback)
    expect(
      await page.evaluate(() =>
        ((window as any).__standInCalls as any[]).map(c => ({ name: c?.item?.name ?? null, text: c?.text ?? null })),
      ),
      'provider calls in section 5 are exactly Alt+V and Shift+V on #map/goals with zero fallbacks',
    ).toEqual([
      { name: PLAIN, text: '[voice] Tell me about this' },
      { name: PLAIN, text: null },
    ])

    // 5b. B1 surviving descendant in real app index: delete #map/surv/0 leaving #map/surv/0/agent;
    // Shift+Enter allocates #map/surv/1, kept note stays plain, _voice_talk_child_header refuses /0
    // and accepts /1 (then /2), and #map/surv stays a live voice target
    const SURV = '#map/surv'
    await page.evaluate(s => {
      void window._create(`${s} Surviving parent`)
      void window._create(`${s}/0 Deleted child`)
      void window._create(`${s}/0/agent Kept plain note`)
    }, SURV)
    await saved()
    await page.evaluate(s => {
      window._item(`${s}/0`, true)?.delete(false)
    }, SURV)
    await saved()
    await selectTarget(SURV)
    expect(
      await page.evaluate(s => {
        const w = window as any
        const p = w._item(s, true)
        return {
          zeroGone: w._item(`${s}/0`, true) === null,
          keptAlive: !!w._item(`${s}/0/agent`, true),
          target: w._voice_talk_target?.()?.name ?? null,
          selected: w._voice_talk_selected?.()?.name ?? null,
          hdr0: w._voice_talk_child_header?.(p, `${s}/0 `) ?? null,
          hdr1: w._voice_talk_child_header?.(p, `${s}/1 `) ?? null,
        }
      }, SURV),
      'B1 before Shift+Enter: /0 gone, /0/agent survives, target stays live, provider header refuses /0 and accepts /1',
    ).toEqual({
      zeroGone: true,
      keptAlive: true,
      target: SURV,
      selected: SURV,
      hdr0: null,
      hdr1: ' #_chat/vault #_autodep\n<<user>> ',
    })
    await page.keyboard.press('Shift+Enter')
    await expect
      .poll(() => page.evaluate(lbl => !!window._item(lbl, true), `${SURV}/1`), {
        message: 'B1: Shift+Enter skipped /0 and created #map/surv/1',
        timeout: 15_000,
      })
      .toBe(true)
    const survNewId = await page.evaluate(lbl => window._item(lbl, true)!.id as string, `${SURV}/1`)
    const survNewArea = page.locator(`#textarea-${survNewId}`)
    await expect(survNewArea, 'B1: #map/surv/1 opened with standalone chat header').toHaveValue(
      `${SURV}/1 #_chat/vault #_autodep\n<<user>> `,
      { timeout: 10_000 },
    )
    await saved()
    await survNewArea.press('Escape')
    await expect(survNewArea, 'B1: closed #map/surv/1 editor').toHaveCount(0, { timeout: 10_000 })
    expect(
      await page.evaluate(s => {
        const w = window as any
        const kept = w._item(`${s}/0/agent`, true)
        const keptRaw = (w.__items as any[]).find(x => x.id === kept?.id)
        const p = w._item(s, true)
        return {
          zeroStillAbsent: w._item(`${s}/0`, true) === null,
          keptDeps: keptRaw?.deps ?? null,
          hdr0After: w._voice_talk_child_header?.(p, `${s}/0 `) ?? null,
          hdr1After: w._voice_talk_child_header?.(p, `${s}/1 `) ?? null,
          hdr2After: w._voice_talk_child_header?.(p, `${s}/2 `) ?? null,
        }
      }, SURV),
      'B1 after Shift+Enter: /0 stays absent, /0/agent stays plain (no deps), provider header refuses /0 & /1 and accepts /2',
    ).toEqual({
      zeroStillAbsent: true,
      keptDeps: [],
      hdr0After: null,
      hdr1After: null,
      hdr2After: ' #_chat/vault #_autodep\n<<user>> ',
    })
    // Next Alt+V on kept note starts a standalone chat under #map/surv/0/agent (not a continuation of #map/surv/1)
    await altTalkAndExpect(
      `${SURV}/0/agent`,
      `${SURV}/0/agent/0`,
      `${SURV}/0/agent/0 #_chat/vault #_autodep\n<<user>> [voice] Tell me about this`,
      'B1: Alt+V on kept note created standalone chat under kept note',
    )
    expect(
      await page.evaluate(() =>
        ((window as any).__standInCalls as any[]).map(c => ({ name: c?.item?.name ?? null, text: c?.text ?? null })),
      ),
      'provider calls after B1 kept-note Alt+V contain no unexpected fallback',
    ).toEqual([
      { name: PLAIN, text: '[voice] Tell me about this' },
      { name: PLAIN, text: null },
      { name: `${SURV}/0/agent`, text: '[voice] Tell me about this' },
    ])

    // Excluded item (#vault/plain_excl): _voice_talk_selected and _voice_talk_target are null, and
    // Alt+V falls back to a top-level new chat naming it
    await selectTarget(EXCL_VAULT)
    expect(
      await page.evaluate(() => {
        const w = window as any
        w.__standInCalls.length = 0
        return { sel: w._voice_talk_selected?.() ?? null, target: w._voice_talk_target?.() ?? null }
      }),
      'excluded #vault/plain_excl has null _voice_talk_selected and _voice_talk_target',
    ).toEqual({ sel: null, target: null })
    await page.keyboard.press('Alt+KeyV')
    await expect
      .poll(() => page.evaluate(() => (window as any).__standInCalls.length), {
        message: 'Alt+V on excluded #vault/plain_excl sent fallback call',
        timeout: 5_000,
      })
      .toBe(1)
    expect(
      await page.evaluate(() => (window as any).__standInCalls),
      'Alt+V on excluded #vault/plain_excl falls back to top-level new chat naming it',
    ).toEqual([{ item: null, text: '[voice] Tell me about this: vault/plain_excl' }])

    expect(rowDialogs, 'no unexpected dialogs on Alt+V plain item row').toEqual([])
    expect(errors, 'no console errors or pageerrors on Alt+V plain item row').toEqual([])
  } finally {
    const left = await page
      .evaluate(() => {
        const all = ((window as any).__items as any[]) ?? []
        const ids = all.map(i => i.savedId).filter(Boolean) as string[]
        for (const id of all.map(i => i.id)) window._item(id, true)?.delete(false)
        return ids
      })
      .catch(() => [] as string[])
    for (const id of left) createdIds.add(id)
    const db = firestore()
    const refs = [...createdIds].map(id => db.collection('items').doc(id))
    refs.push(db.collection('users').doc(ALT_TALK_PLAIN_USER.uid))
    for (let i = 0; i < refs.length; i += 400) {
      const slice = refs.slice(i, i + 400)
      const batch = db.batch()
      for (const ref of slice) batch.delete(ref)
      await batch.commit().catch(() => {
        undeleted += slice.length
      })
    }
    await context.close()
  }
  expect(undeleted, 'known item docs and user doc deleted on the server').toBe(0)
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
    await expect.poll(() => page.evaluate(() => ((window as any)._shortcuts?.todoer ?? []).length), { timeout: 30_000 }).toBe(28)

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
      .toEqual(['window', ['window'], null, [['todoer', 28]]])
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
      .toEqual(['all', ['all'], [['todoer', 28]]])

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
      ['todoer', 28],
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
      window._create('#ow_snz_list\n<<todoer_widget({snoozed: true, scored: true})>>\n#_todo/pin\n#_todoer')
      window._create('#ow_unlisted\nplain note outside the todoer lists')
      const snz = window._create('#ow_snz 3p\n#todo snoozed todo for list window') as any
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
    // Clicking the snoozed row's own-name mark keeps #todo and the snoozed list on the page, marks the snoozed row, and shows Unsnooze;
    // B (targeting #ow_snz) shows its upper-right snoozed+score label ('7d · +3') while A (targetless list window) shows none
    const owSnzMark = a.locator('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget .list-item-container mark[title="#ow_snz"]').first()
    await expect(owSnzMark, 'visible own-name mark for #ow_snz').toBeVisible({ timeout: 5_000 })
    await owSnzMark.click()
    await expect.poll(() => boxNow(b), { message: 'B shows snoozed item clicked via own-name mark in A', timeout: 5_000 }).toBe('#ow_snz')
    await expect.poll(() => snoozedListState(a), { message: 'snoozed list stays visible and marks #ow_snz', timeout: 5_000 }).toEqual({
      visible: true,
      hasRow: true,
      marked: true,
    })
    const owSnzIdB = (await b.evaluate(() => window._item('#ow_snz', true)?.id ?? null))!
    const owSnzMetaB = b.locator(`#super-container-${owSnzIdB} > .item-meta`)
    await expect(owSnzMetaB, 'target window B shows upper-right snoozed mark for #ow_snz').toBeVisible({ timeout: 5_000 })
    await expect(owSnzMetaB, 'target window B upper-right snoozed mark reads 7d · +3').toHaveText('7d · +3')
    await expect(a.locator('.item-meta'), 'targetless list window A shows no upper-right mark for partner snoozed target').toHaveCount(0)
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
    await restoreDone(a)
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
    await restoreDone(b)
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
    await restoreDone(b)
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
    await restoreDone(b)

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
    await restoreDone(a)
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

// Two linked windows after a 10-minute sleep: moving back the link's last observation (`tick`)
// and every peer record's `seen` by 10 minutes in both pages simulates a sleep without timer
// beats; a real pointer press and click on a row in the list opens that row in the linked
// window while the list window keeps `#todo`.
test('two linked windows keep the link across a 10-minute sleep and open a clicked row in the linked window', async ({ browser }) => {
  const PLAIN_D = 'M1.5 3.5h5.5v9h-5.5zM9 3.5h5.5v9H9z'
  const LIT_BTN = { title: 'Linked with the other window. Unlink (w)', d: PLAIN_D, color: 'rgb(102, 255, 255)' }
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
  const ageSleep = (page: Page, ms: number) =>
    page.evaluate(delta => {
      const w = (window as any)._todoer_windows
      if (!w) return
      if (typeof w.tick == 'number') w.tick -= delta
      for (const p of w.peers?.values?.() ?? []) p.seen -= delta
    }, ms)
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
  const allSaved = (page: Page) =>
    expect.poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { message: 'all items saved', timeout: 60_000 }).toBe(true)

  const a = await context.newPage()
  a.setDefaultTimeout(8_000)
  watch(a, 'A')
  try {
    expect(await interceptMindItems(a), 'mind.items local checkout on A').toBe(true)
    await a.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
    await signIn(a, WINDOW_SLEEP_USER)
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
      window._create('#ws_1\n#todo window sleep todo 1')
      window._create('#ws_2\n#todo window sleep todo 2')
    })
    await expect.poll(() => savedId(a, '#ws_2'), { timeout: 60_000 }).toBeTruthy()
    await allSaved(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(2)
    await a.reload()
    await loaded(a)
    await expect.poll(async () => (await rowNames(a)).length, { timeout: 30_000 }).toBe(2)
    const baseUrl = a.url().replace(/[?#].*$/, '')

    const b = await context.newPage()
    b.setDefaultTimeout(8_000)
    watch(b, 'B')
    expect(await interceptMindItems(b), 'mind.items local checkout on B').toBe(true)
    await b.goto(baseUrl)
    await loaded(b)
    await expect.poll(async () => (await rowNames(b)).length, { timeout: 30_000 }).toBe(2)
    await expect.poll(async () => [await peers(a), await peers(b)], { message: 'both pages discover each other', timeout: 15_000 }).toEqual([1, 1])
    errors.length = 0

    await userSet(a, '#todo')
    await userSet(b, '#ws_1')
    await expect.poll(async () => [await boxNow(a), await boxNow(b)], { timeout: 5_000 }).toEqual(['#todo', '#ws_1'])

    expect(await clickWindowButton(a), 'click link button in A').toBe(true)
    await expect.poll(async () => [await windowButton(a), await windowButton(b)], { message: 'link button lit in both windows', timeout: 5_000 }).toEqual([LIT_BTN, LIT_BTN])
    await expect.poll(() => selectedRow(a), { message: 'A marks #ws_1 cyan', timeout: 5_000 }).toEqual({ name: '#ws_1', other: true, bg: CYAN_TINT, border: CYAN_FRAME })

    // Prepare the settled target box in A before the sleep so bringToFront/scroll run pre-sleep
    await a.bringToFront()
    await a.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    const row2 = a.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: 'window sleep todo 2' }).locator('.list-item')
    await expect(row2, '#ws_2 row visible on A').toBeVisible({ timeout: 5_000 })
    await row2.scrollIntoViewIfNeeded()
    const box = (await row2.boundingBox())!
    expect(box, '#ws_2 row bounding box').not.toBeNull()

    // Simulate a 10-minute sleep in both pages, then perform a real pointer press and click on #ws_2
    await ageSleep(a, 600_000)
    await ageSleep(b, 600_000)
    await a.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await a.mouse.down()
    await a.waitForTimeout(20)
    await a.mouse.up()

    await expect
      .poll(async () => [await boxNow(a), await boxNow(b)], { message: 'list A keeps #todo and linked B opens #ws_2 after 10-minute sleep', timeout: 5_000 })
      .toEqual(['#todo', '#ws_2'])
    await expect.poll(() => selectedRow(a), { message: 'A marks #ws_2 cyan after click', timeout: 5_000 }).toEqual({ name: '#ws_2', other: true, bg: CYAN_TINT, border: CYAN_FRAME })
    await expect.poll(async () => [await windowButton(a), await windowButton(b)], { message: 'link button stays lit in both windows', timeout: 5_000 }).toEqual([LIT_BTN, LIT_BTN])

    expect(rowDialogs, 'no unexpected dialogs in window-sleep row').toEqual([])
    expect(errors, 'no console errors or pageerrors in window-sleep row').toEqual([])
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
    const ownNamePt = await a.evaluate(() => {
      const id = window._item('#sc_t1', true)?.id
      const row = [...document.querySelectorAll('.todoer-widget .list-item-container')].find(
        r => !r.closest('#cache-div, .column.hidden, .super-container.hidden') && r.getAttribute('data-id') == id,
      )
      const mark = row?.querySelector('mark[title="#sc_t1"]') as HTMLElement | null
      if (!mark) return null
      const r = mark.getBoundingClientRect()
      const x = r.left + r.width / 2, y = r.top + r.height / 2
      const hit = document.elementFromPoint(x, y)
      return { x, y, onMark: Boolean(hit && (hit === mark || mark.contains(hit))) }
    })
    expect(ownNamePt?.onMark, '#sc_t1 own-name mark visible and hit for Shift+click').toBe(true)
    await a.keyboard.down('Shift')
    await a.mouse.click(ownNamePt!.x, ownNamePt!.y)
    await a.keyboard.up('Shift')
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
