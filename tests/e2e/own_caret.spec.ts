import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { ADMIN, ALICE, firestore, interceptMindItems, loadAnonymous, secretFor, signIn, waitForApp } from './helpers.js'

test.describe.configure({ mode: 'serial' })

const ADMIN_SECRET = secretFor(ADMIN, 'own-caret-secret')
const OWN_CARET_KEY = 'mindpage_own_caret'

// Match scroller_trial.spec.ts: ignore only WebKit's synthetic Firestore WebChannel abort raised
// when reload cancels an in-flight cross-origin emulator stream.
function makeWebKitAbortFilter(browserName: string, isSettling: () => boolean) {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  return (err: Error) =>
    browserName === 'webkit' &&
    isSettling() &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
}

type AccountSnapshot = {
  uid: string
  userDoc: Record<string, unknown> | null
  itemIds: Set<string>
  instanceIds: Set<string>
}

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
  if (snapshot.userDoc) {
    await db.collection('users').doc(snapshot.uid).set(snapshot.userDoc)
  }
}

async function prepareAdminPersonal(page: Page, url = '/') {
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.goto(url)
  await page.evaluate(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, ADMIN_SECRET)
  await signIn(page, ADMIN, url)
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
}

async function waitAllSaved(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = window.__items as unknown as {
            text?: string
            savedText?: string
            saving?: boolean
            saveTask?: unknown
            unackedWrites?: unknown[]
          }[]
          return (
            Array.isArray(list) &&
            list.every(it => it.text === it.savedText && !it.saving && !it.saveTask && !it.unackedWrites?.length)
          )
        }),
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function ensureMindboxFocused(page: Page) {
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') {
    await focusMindbox(page)
  }
}

async function runMindboxCommand(page: Page, cmd: string) {
  await ensureMindboxFocused(page)
  await mindbox(page).fill(cmd)
  await page.keyboard.press('Shift+Enter')
}

async function launchScroller(page: Page) {
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    await runMindboxCommand(page, '/_scroller')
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

async function waitFrames(page: Page, count = 3) {
  await page.evaluate(
    n =>
      new Promise<void>(resolve => {
        const step = (rem: number) => (rem <= 0 ? resolve() : requestAnimationFrame(() => step(rem - 1)))
        step(n)
      }),
    count,
  )
}

type Box = { left: number; top: number; width: number; height: number; right: number; bottom: number }
const RED = 'rgb(255, 0, 0)'
const CYAN = 'rgb(0, 255, 255)'
const TRANSPARENT = 'rgba(0, 0, 0, 0)'

type BarState = {
  count: number
  visible: boolean
  paint: string | null
  display: string | null
  ariaHidden: string | null
  inert: boolean
  pointerEvents: string | null
  background: string | null
  caretColor: string | null
  bar: Box | null
  editor: Box | null
  inlineLeft: string | null
  inlineTop: string | null
}

async function readBarState(page: Page, textareaSelector: string): Promise<BarState> {
  return page.evaluate(sel => {
    const all = document.querySelectorAll('.own-caret')
    const ta = document.querySelector<HTMLTextAreaElement>(sel)
    const ed = ta?.closest<HTMLElement>('.editor') ?? null
    const bar = ed?.querySelector<HTMLElement>('.own-caret') ?? null
    const cs = bar ? getComputedStyle(bar) : null
    const tcs = ta ? getComputedStyle(ta) : null
    const toBox = (r: DOMRect): Box => ({
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.right,
      bottom: r.bottom,
    })
    const visible = Boolean(bar && cs && cs.display !== 'none')
    return {
      count: all.length,
      visible,
      paint: bar?.getAttribute('data-paint') ?? null,
      display: cs?.display ?? null,
      ariaHidden: bar?.getAttribute('aria-hidden') ?? null,
      inert: Boolean(bar?.hasAttribute('inert')),
      pointerEvents: cs?.pointerEvents ?? null,
      background: cs?.backgroundColor ?? null,
      caretColor: tcs?.caretColor ?? null,
      bar: visible && bar ? toBox(bar.getBoundingClientRect()) : null,
      editor: ed ? toBox(ed.getBoundingClientRect()) : null,
      inlineLeft: bar?.style.left ?? null,
      inlineTop: bar?.style.top ?? null,
    }
  }, textareaSelector)
}

// Independent glyph locator: locates a known character directly inside the backdrop's rendered DOM
// (never calls Editor's mapper) so we compare the actual painted .own-caret box against visible text.
async function measureKnownChar(page: Page, textareaSelector: string, charIndex: number): Promise<Box | null> {
  return page.evaluate(
    ([sel, idx]) => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)
      const hl = ta?.closest('.editor')?.querySelector('.backdrop > div')
      if (!hl) return null
      const w = document.createTreeWalker(hl, NodeFilter.SHOW_TEXT)
      let n: Text | null
      let acc = 0
      while ((n = w.nextNode() as Text | null)) {
        if (!n.length) continue
        if (idx < acc + n.length) {
          const r = document.createRange()
          r.setStart(n, idx - acc)
          r.setEnd(n, idx - acc + 1)
          const rect = r.getClientRects()[0]
          if (!rect) return null
          return {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            right: rect.right,
            bottom: rect.bottom,
          }
        }
        acc += n.length
      }
      return null
    },
    [textareaSelector, charIndex] as const,
  )
}

async function openItemEditor(page: Page, label: string): Promise<string> {
  for (let i = 0; i < 8; i++) {
    if (await page.evaluate(lbl => !!window._item(lbl, true)?.elem, label)) break
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('.toggle.show')
      if (!btn) return false
      btn.click()
      return true
    })
    if (!clicked) break
    await page.waitForTimeout(50)
  }
  await expect.poll(() => page.evaluate(lbl => !!window._item(lbl, true)?.elem, label), { timeout: 20_000 }).toBe(true)
  const id = await page.evaluate(lbl => window._item(lbl, true)!.id, label)
  const taSel = `.column:not(.hidden) #textarea-${id}`
  if ((await page.locator(taSel).count()) === 0) {
    const itemBox = page.locator(`.column:not(.hidden) #item-${id}`).first()
    await expect(itemBox).toBeVisible({ timeout: 15_000 })
    await itemBox.click({ position: { x: 12, y: 12 } })
  }
  await expect(page.locator(taSel).first()).toBeVisible({ timeout: 15_000 })
  await page
    .locator(taSel)
    .first()
    .evaluate((el: HTMLTextAreaElement) => el.focus())
  await expect(page.locator(taSel).first()).toBeFocused({ timeout: 15_000 })
  await waitFrames(page, 3)
  return taSel
}

async function closeItemEditor(page: Page, taSel: string) {
  if ((await page.locator(taSel).count()) === 0) return
  await page
    .locator(taSel)
    .first()
    .evaluate((el: HTMLTextAreaElement) => el.focus())
  await page.keyboard.press('Shift+Enter')
  await expect(page.locator(taSel)).toHaveCount(0, { timeout: 15_000 })
}

async function setCaret(page: Page, taSel: string, start: number, end = start) {
  await page.evaluate(
    ([sel, s, e]) => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.focus()
      ta.setSelectionRange(s, e)
      document.dispatchEvent(new Event('selectionchange'))
    },
    [taSel, start, end] as const,
  )
  await waitFrames(page, 3)
}

function expectInsideEditor(st: BarState, msg: string) {
  expect(st.visible, `${msg}: bar visible`).toBe(true)
  expect(st.bar, `${msg}: bar rect`).not.toBeNull()
  expect(st.editor, `${msg}: editor rect`).not.toBeNull()
  expect(st.bar!.height, `${msg}: positive height`).toBeGreaterThan(0)
  expect(st.bar!.left, `${msg}: left >= editor.left`).toBeGreaterThanOrEqual(st.editor!.left - 0.5)
  expect(st.bar!.top, `${msg}: top >= editor.top`).toBeGreaterThanOrEqual(st.editor!.top - 0.5)
  expect(st.bar!.right, `${msg}: right <= editor.right`).toBeLessThanOrEqual(st.editor!.right + 0.5)
  expect(st.bar!.bottom, `${msg}: bottom <= editor.bottom`).toBeLessThanOrEqual(st.editor!.bottom + 0.5)
}

function expectNear(actual: number, expected: number, tol: number, label: string) {
  expect(Math.abs(actual - expected), `${label}: actual=${actual} expected=${expected}`).toBeLessThanOrEqual(tol)
}

function expectSolo(st: BarState, msg: string, bg = RED) {
  expectInsideEditor(st, msg)
  expect(
    { paint: st.paint, caretColor: st.caretColor, background: st.background },
    `${msg}: solo bar + transparent native caret`,
  ).toEqual({ paint: 'solo', caretColor: TRANSPARENT, background: bg })
}

function expectPair(st: BarState, msg: string, color = RED, bg = color) {
  expectInsideEditor(st, msg)
  expect(
    { paint: st.paint, caretColor: st.caretColor, background: st.background },
    `${msg}: pair bar + visible native caret`,
  ).toEqual({ paint: 'pair', caretColor: color, background: bg })
}

function expectWithheld(st: BarState, msg: string, color = RED) {
  expect(
    { visible: st.visible, paint: st.paint, caretColor: st.caretColor },
    `${msg}: bar hidden, data-paint cleared, native caret restored`,
  ).toEqual({ visible: false, paint: null, caretColor: color })
}

function buildLongNote(): string {
  const parts: string[] = ['#caret_long_note']
  for (let i = 0; i < 78; i++) {
    if (i % 16 === 5) {
      parts.push(`\`\`\`js\nfunction step_${i}(a, b) {\n  return (a + b) * ${i + 1}\n}\n\`\`\``)
    } else {
      parts.push(
        `Paragraph ${String(i).padStart(2, '0')} with #tag_${i % 7} and \`code_${i}\` and (nested [delim ${i}]) ` +
          `plus https://example.com/path_${i}/segment_alpha/segment_beta/tail_${i} ending cleanly on line ${i}.`,
      )
    }
  }
  return parts.join('\n\n')
}

test('scope, item dispatch preservation, off invariance, reload persistence, and account exit', async ({
  browser,
  browserName,
}) => {
  const adminSnap = await snapshotAccount(ADMIN.uid)
  const aliceSnap = await snapshotAccount(ALICE.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    // 1. Anonymous visitor: /_caret on and /_caret auto are ineligible and fall through (no bar mounted)
    await loadAnonymous(page)
    const anonRes = await page.evaluate(
      () => window._create('/_caret on', { command: true, return_alerts: true }) as string,
    )
    expect(anonRes, 'anonymous /_caret on falls through').toContain('unknown command /_caret on')
    const anonAutoRes = await page.evaluate(
      () => window._create('/_caret auto', { command: true, return_alerts: true }) as string,
    )
    expect(anonAutoRes, 'anonymous /_caret auto falls through').toContain('unknown command /_caret auto')
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    expect((await readBarState(page, '#textarea-mindbox')).count, 'no bar in anonymous view').toBe(0)

    // 2. Non-owner signed-in user (ALICE): ineligible /_caret on still dispatches to item handler
    const aliceCtx = await browser.newContext()
    const alicePage = await aliceCtx.newPage()
    try {
      await alicePage.goto('/')
      await alicePage.evaluate(
        ([secret, key]) => {
          localStorage.setItem('mindpage_secret', secret)
          localStorage.setItem('mindpage_kdf', 'off')
          localStorage.setItem(key, 'on')
        },
        [secretFor(ALICE, 'alice-caret-secret'), OWN_CARET_KEY] as const,
      )
      await signIn(alicePage, ALICE, '/')
      await waitForApp(alicePage)
      await expect.poll(() => alicePage.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
      await alicePage.evaluate(() => {
        window._create(
          '#alice_caret_cmd\n```js\nfunction _on_command__caret(raw) { window.__alice_caret_arg = raw; return null }\n```\n#_listen',
        )
      })
      await waitAllSaved(alicePage)
      await expect
        .poll(() => alicePage.evaluate(() => !!window._item('#alice_caret_cmd', true)?.elem), { timeout: 15_000 })
        .toBe(true)
      await alicePage.evaluate(() => window._create('/_caret on', { command: true, return_alerts: true }))
      await expect
        .poll(() => alicePage.evaluate(() => (window as unknown as { __alice_caret_arg?: string }).__alice_caret_arg))
        .toBe('on')
      await alicePage.evaluate(() => window._create('/_caret auto', { command: true, return_alerts: true }))
      await expect
        .poll(() => alicePage.evaluate(() => (window as unknown as { __alice_caret_arg?: string }).__alice_caret_arg))
        .toBe('auto')
      await ensureMindboxFocused(alicePage)
      await waitFrames(alicePage, 2)
      expect((await readBarState(alicePage, '#textarea-mindbox')).count, 'no bar for non-owner').toBe(0)
      expect(await alicePage.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'non-owner leaves key').toBe('on')
    } finally {
      await aliceCtx.close()
    }

    // 3. Owner with URL veto (/?user=anonymous): seeded key stays inactive and untouched
    await page.evaluate(k => localStorage.setItem(k, 'auto'), OWN_CARET_KEY)
    await prepareAdminPersonal(page, '/?user=anonymous')
    const vetoRes = await page.evaluate(
      () => window._create('/_caret on', { command: true, return_alerts: true }) as string,
    )
    expect(vetoRes, 'url-vetoed /_caret on falls through').toContain('unknown command /_caret on')
    const vetoAutoRes = await page.evaluate(
      () => window._create('/_caret auto', { command: true, return_alerts: true }) as string,
    )
    expect(vetoAutoRes, 'url-vetoed /_caret auto falls through').toContain('unknown command /_caret auto')
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    expect((await readBarState(page, '#textarea-mindbox')).count, 'no bar under URL veto').toBe(0)
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'URL veto leaves key').toBe('auto')

    // 4. Owner on personal notebook (/) in Body layout: malformed key stays off and untouched
    await page.evaluate(k => localStorage.setItem(k, 'ON'), OWN_CARET_KEY)
    settling = true
    await page.goto('/')
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    expect(await page.evaluate(() => window._scroller_mode), 'row 1 runs in Body layout').toBe('body')
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'malformed key left as-is').toBe('ON')

    // Default OFF: zero .own-caret DOM nodes, and isolated compositionstart triggers zero backdrop.scrollHeight reads
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    expect((await readBarState(page, '#textarea-mindbox')).count, 'default off mounts no bar').toBe(0)
    const offCompScrollHeightReads = await page.evaluate(async () => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      const bd = ta.closest('.editor')!.querySelector('.backdrop') as HTMLElement
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!
      let reads = 0
      Object.defineProperty(Element.prototype, 'scrollHeight', {
        configurable: true,
        get() {
          if (this === bd) reads++
          return desc.get!.call(this)
        },
      })
      try {
        ta.dispatchEvent(new CompositionEvent('compositionstart'))
        await Promise.resolve()
        await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
        return reads
      } finally {
        Object.defineProperty(Element.prototype, 'scrollHeight', desc)
        ta.dispatchEvent(new CompositionEvent('compositionend'))
      }
    })
    expect(offCompScrollHeightReads, 'off-state compositionstart reads backdrop.scrollHeight zero times').toBe(0)
    await waitFrames(page, 2)

    // Unrelated args preserve item dispatch
    await page.evaluate(() => {
      window._create(
        '#caret_cmd_item\n```js\nfunction _on_command__caret(raw) {\n  window.__caret_item_args = (window.__caret_item_args || []).concat([raw])\n  return null\n}\n```\n#_listen',
      )
      window._create('#caret_exit_note\ninitial text')
    })
    await waitAllSaved(page)
    for (const arg of ['/_caret', '/_caret status', '/_caret on extra', '/_caret ON', '/_caret auto extra', '/_caret AUTO']) {
      await page.evaluate(c => window._create(c, { command: true, return_alerts: true }), arg)
    }
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __caret_item_args?: string[] }).__caret_item_args))
      .toEqual(['', 'status', 'on extra', 'ON', 'auto extra', 'AUTO'])
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    expect((await readBarState(page, '#textarea-mindbox')).count, 'unrelated args keep switch off').toBe(0)

    // Exact /_caret on: enables bar, clears MindBox, saves exact 'on', shows no modal
    await runMindboxCommand(page, '/_caret on')
    await expect.poll(() => mindbox(page).inputValue()).toBe('')
    await expect(page.locator('.background.visible .modal')).toHaveCount(0)
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), '/_caret on saves on').toBe('on')

    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    const onSt = await readBarState(page, '#textarea-mindbox')
    expectInsideEditor(onSt, 'mindbox enabled')
    expect(onSt.count, 'exactly one bar').toBe(1)
    expect(onSt.ariaHidden).toBe('true')
    expect(onSt.inert).toBe(true)
    expect(onSt.pointerEvents).toBe('none')
    expectNear(onSt.bar!.width, 2, 0.5, 'bar width 2px')
    expect(onSt.caretColor, 'native caret-color untouched').toBe('rgb(255, 0, 0)')

    // Exact /_caret off: removes bar and key cleanly
    await runMindboxCommand(page, '/_caret off')
    await expect.poll(() => mindbox(page).inputValue()).toBe('')
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), '/_caret off removes key').toBeNull()
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    expect((await readBarState(page, '#textarea-mindbox')).count, '/_caret off removes bar').toBe(0)

    // Exact /_caret auto: shows pair on entry, saves exact 'auto', shows no modal; /_caret off removes key
    await runMindboxCommand(page, '/_caret auto')
    await expect.poll(() => mindbox(page).inputValue()).toBe('')
    await expect(page.locator('.background.visible .modal')).toHaveCount(0)
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), '/_caret auto saves auto').toBe('auto')
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'entry into auto shows pair in MindBox')
    await runMindboxCommand(page, '/_caret off')
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), '/_caret off removes auto key').toBeNull()
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    const offAfterAuto = await readBarState(page, '#textarea-mindbox')
    expect(offAfterAuto.count, '/_caret off removes auto bar').toBe(0)
    expect(offAfterAuto.caretColor, '/_caret off restores native caret').toBe(RED)

    // Storage throws on OWN_CARET_KEY alone: memory applies, fixed warns, other storage works, repeat writes
    const caretWarns: string[] = []
    const onWarn = (m: { type: () => string; text: () => string }) => void (m.type() === 'warning' && caretWarns.push(m.text()))
    page.on('console', onWarn)
    const faultRes = await page.evaluate(async k => {
      const p = Storage.prototype, origSet = p.setItem, origRem = p.removeItem
      const rafs = () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
      try {
        p.setItem = function (key, val) { if (this === localStorage && key === k) throw new DOMException('quota', 'QuotaExceededError'); return origSet.call(this, key, val) }
        window._create('/_caret on', { command: true })
        ;(document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus()
        await rafs()
        const onVisible = document.querySelectorAll('.own-caret[data-paint="pair"]').length === 1
        localStorage.setItem('mindpage_caret_probe', 'ok')
        const probe = localStorage.getItem('mindpage_caret_probe')
        localStorage.removeItem('mindpage_caret_probe')
        const afterFailSave = localStorage.getItem(k)
        p.setItem = origSet
        window._create('/_caret on', { command: true })
        const afterRepeatSave = localStorage.getItem(k)
        p.removeItem = function (key) { if (this === localStorage && key === k) throw new DOMException('denied', 'SecurityError'); return origRem.call(this, key) }
        window._create('/_caret off', { command: true })
        await rafs()
        return [onVisible, probe, afterFailSave, afterRepeatSave, document.querySelectorAll('.own-caret').length, localStorage.getItem(k)]
      } finally { p.setItem = origSet; p.removeItem = origRem }
    }, OWN_CARET_KEY)
    page.off('console', onWarn)
    expect(faultRes, 'storage throw keeps memory, other storage, repeat save, and prior key').toEqual([true, 'ok', null, 'on', 0, 'on'])
    expect(caretWarns.filter(t => t.startsWith('own caret:')), 'fixed warns on throw').toEqual(['own caret: could not save mode', 'own caret: could not remove saved mode'])

    // Reload in Body layout restores /_caret auto, and typing enters solo
    await runMindboxCommand(page, '/_caret auto')
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    expect((await readBarState(page, '#textarea-mindbox')).visible, 'auto before reload').toBe(true)
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    expect(await page.evaluate(() => window._scroller_mode), 'auto reload stays in Body layout').toBe('body')
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'reload in Body restores auto pair')
    await page.keyboard.type('ab')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, '#textarea-mindbox'), 'reloaded auto typing enters solo')
    await mindbox(page).fill('')
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'auto key survives reload').toBe('auto')

    // Explicit /_signout clears the bar and removes the saved key synchronously
    const signoutCtx = await browser.newContext()
    const signoutPage = await signoutCtx.newPage()
    signoutPage.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
    try {
      await prepareAdminPersonal(signoutPage, '/')
      await runMindboxCommand(signoutPage, '/_caret on')
      await ensureMindboxFocused(signoutPage)
      await waitFrames(signoutPage, 3)
      expect((await readBarState(signoutPage, '#textarea-mindbox')).visible, 'bar visible before /_signout').toBe(true)
      expect(await signoutPage.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'key set before /_signout').toBe('on')
      settling = true
      const keyAfterSignout = await signoutPage.evaluate(k => {
        window._create('/_signout', { command: true })
        return localStorage.getItem(k)
      }, OWN_CARET_KEY)
      expect(keyAfterSignout, '/_signout removes key synchronously').toBeNull()
      await expect
        .poll(() => signoutPage.evaluate(() => document.querySelectorAll('.own-caret').length), { timeout: 15_000 })
        .toBe(0)
      settling = false
    } finally {
      await signoutCtx.close()
    }

    // Account exit (onAccountLeft while reload stalls on unsaved recovery prompt) clears, forgets, and blocks re-arming
    await runMindboxCommand(page, '/_caret on')
    const taSel = await openItemEditor(page, '#caret_exit_note')
    await page.keyboard.type(' unsaved')
    await waitFrames(page, 3)
    expect((await readBarState(page, taSel)).visible, 'bar visible before account exit').toBe(true)
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'key set before account exit').toBe('on')
    await page.evaluate(() =>
      (window.firebase.auth.getAuth(window.firebase) as { signOut: () => Promise<void> }).signOut(),
    )
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('.own-caret').length), { timeout: 15_000 })
      .toBe(0)
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'onAccountLeft removes key').toBeNull()
    // Even if page stays open (stalled reload / recovery modal), neither /_caret on nor /_caret auto can re-arm
    await page.evaluate(() => window._create('/_caret on', { command: true, return_alerts: true }))
    await page.evaluate(() => window._create('/_caret auto', { command: true, return_alerts: true }))
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __caret_item_args?: string[] }).__caret_item_args))
      .toEqual(['on', 'auto'])
    await waitFrames(page, 2)
    expect(
      await page.evaluate(() => document.querySelectorAll('.own-caret').length),
      'still 0 bars after re-arm try',
    ).toBe(0)
    expect(await page.evaluate(k => localStorage.getItem(k), OWN_CARET_KEY), 'key stays null after re-arm try').toBeNull()

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnap)
    await cleanupAccount(aliceSnap)
  }
})

test('offset table in one loaded page: actual bar vs known glyphs and typed insertion', async ({
  browser,
  browserName,
}) => {
  const adminSnap = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 900, height: 900 } })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(page, '/')
    await runMindboxCommand(page, '/_caret on')

    // Helper: assert bar matches a distinctive typed character 'Q' (where insertion doesn't reflow)
    const assertTypedMatchesBar = async (taSel: string, offset: number, label: string, char = 'Q') => {
      await setCaret(page, taSel, offset)
      const before = await readBarState(page, taSel)
      expectInsideEditor(before, `${label} before type`)
      const valBefore = await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.value, taSel)
      await page.keyboard.type(char)
      await waitFrames(page, 3)
      const valAfter = await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.value, taSel)
      expect(valAfter.length, `${label}: typed ${char} grew textarea.value`).toBe(valBefore.length + char.length)
      expect(valAfter[offset], `${label}: actual textarea.value[${offset}] holds typed ${char}`).toBe(char)
      const qRect = await measureKnownChar(page, taSel, offset)
      expect(qRect, `${label}: typed ${char} rect`).not.toBeNull()
      expectNear(before.bar!.left, qRect!.left, 1.5, `${label} x vs typed ${char}`)
      expectNear(before.bar!.top, qRect!.top, 1.5, `${label} y vs typed ${char}`)
      expectNear(before.bar!.height, qRect!.height, 1.5, `${label} h vs typed ${char}`)
      await page.keyboard.press('Backspace')
      await waitFrames(page, 2)
    }

    // 1. Empty editor (MindBox): offset 0 matches typed 'Q'
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    await assertTypedMatchesBar('#textarea-mindbox', 0, 'empty mindbox')

    // Seed one item that we edit through all offset fixtures in one loaded page
    await page.evaluate(() => {
      window._create('#caret_table\nseed')
    })
    await waitAllSaved(page)
    const taSel = await openItemEditor(page, '#caret_table')

    const setEditorValue = async (text: string) => {
      await page.evaluate(
        ([sel, val]) => {
          const ta = document.querySelector<HTMLTextAreaElement>(sel)!
          ta.focus()
          ta.value = val
          ta.setSelectionRange(0, 0)
          ta.dispatchEvent(new Event('input', { bubbles: true }))
        },
        [taSel, text] as const,
      )
      await waitFrames(page, 3)
    }

    // 2. Leading breaks (\n\nhello)
    await setEditorValue('\n\nhello')
    const hRect = (await measureKnownChar(page, taSel, 2))!
    expect(hRect, 'leading breaks h rect').not.toBeNull()
    await setCaret(page, taSel, 0)
    const lead0 = await readBarState(page, taSel)
    await setCaret(page, taSel, 1)
    const lead1 = await readBarState(page, taSel)
    await setCaret(page, taSel, 2)
    const lead2 = await readBarState(page, taSel)
    expectInsideEditor(lead0, 'leading 0')
    expectInsideEditor(lead1, 'leading 1')
    expectInsideEditor(lead2, 'leading 2')
    expectNear(lead0.bar!.left, hRect.left, 1.2, 'leading 0 x')
    expectNear(lead1.bar!.left, hRect.left, 1.2, 'leading 1 x')
    expectNear(lead2.bar!.left, hRect.left, 1.2, 'leading 2 x')
    expectNear(lead2.bar!.top, hRect.top, 1.2, 'leading 2 y')
    expectNear(lead1.bar!.top - lead0.bar!.top, 24, 1.5, 'leading 0->1 step')
    expectNear(lead2.bar!.top - lead1.bar!.top, 24, 1.5, 'leading 1->2 step')
    await assertTypedMatchesBar(taSel, 0, 'leading break 0')
    await assertTypedMatchesBar(taSel, 1, 'leading break 1')

    // 3. Repeated and terminal breaks after a soft-wrapped line
    const wrapped =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'
    await setEditorValue(`${wrapped}\n\n\n`)
    const firstWrapped = (await measureKnownChar(page, taSel, 0))!
    const lastWrapped = (await measureKnownChar(page, taSel, wrapped.length - 1))!
    expect(lastWrapped.top, 'wrapped line actually wraps').toBeGreaterThan(firstWrapped.top + 15)
    // End of wrapped line (before first \n)
    await setCaret(page, taSel, wrapped.length)
    const endWrap = await readBarState(page, taSel)
    expectInsideEditor(endWrap, 'end of wrapped line')
    expectNear(endWrap.bar!.left, lastWrapped.right, 1.5, 'end of wrapped x')
    expectNear(endWrap.bar!.top, lastWrapped.top, 1.5, 'end of wrapped y')
    // Repeated blank line 1, blank line 2, terminal blank line (EOF)
    await setCaret(page, taSel, wrapped.length + 1)
    const blank1 = await readBarState(page, taSel)
    await setCaret(page, taSel, wrapped.length + 2)
    const blank2 = await readBarState(page, taSel)
    await setCaret(page, taSel, wrapped.length + 3)
    const blankEof = await readBarState(page, taSel)
    expectNear(blank1.bar!.left, firstWrapped.left, 1.2, 'blank1 x')
    expectNear(blank1.bar!.top - lastWrapped.top, 24, 1.5, 'blank1 y')
    expectNear(blank2.bar!.top - blank1.bar!.top, 24, 1.5, 'blank2 y')
    expectNear(blankEof.bar!.top - blank2.bar!.top, 24, 1.5, 'terminal blank EOF y')
    await assertTypedMatchesBar(taSel, wrapped.length + 1, 'repeated blank after wrap')
    await assertTypedMatchesBar(taSel, wrapped.length + 3, 'terminal blank EOF after wrap')

    // Save screenshot of bar in editor with wrapped text if requested
    if (process.env.OWN_CARET_SHOT_DIR) {
      await setCaret(page, taSel, wrapped.length)
      mkdirSync(process.env.OWN_CARET_SHOT_DIR, { recursive: true })
      const shotPath = join(process.env.OWN_CARET_SHOT_DIR, `own_caret_wrapped_${browserName}.png`)
      await page.locator(taSel).first().locator('..').screenshot({ path: shotPath, caret: 'initial' })
    }

    // 4. Split tags (<mark>)
    await setEditorValue('hi #alpha/beta end')
    const markCount = await page.evaluate(
      sel => document.querySelector(sel)!.closest('.editor')!.querySelectorAll('.backdrop mark').length,
      taSel,
    )
    expect(markCount, 'split tag rendered in <mark>').toBeGreaterThanOrEqual(1)
    for (const off of [3, 9, 14, 15]) {
      const g = (await measureKnownChar(page, taSel, off))!
      await setCaret(page, taSel, off)
      const st = await readBarState(page, taSel)
      expectNear(st.bar!.left, g.left, 1.5, `split tag off=${off} x`)
      expectNear(st.bar!.top, g.top, 1.5, `split tag off=${off} y`)
    }
    await assertTypedMatchesBar(taSel, 14, 'split tag end boundary')

    // 5. Marked delimiter (<span class="highlight matched">)
    await setEditorValue('fn(abc)')
    await setCaret(page, taSel, 3)
    const delimMarks = await page.evaluate(
      sel =>
        document.querySelector(sel)!.closest('.editor')!.querySelectorAll('.backdrop span.highlight.matched').length,
      taSel,
    )
    expect(delimMarks, 'active matched delimiter highlights exist').toBe(2)
    await assertTypedMatchesBar(taSel, 3, 'after marked open delimiter')
    await setCaret(page, taSel, 6)
    const closeParen = (await measureKnownChar(page, taSel, 6))!
    const atClose = await readBarState(page, taSel)
    expectNear(atClose.bar!.left, closeParen.left, 1.5, 'before marked close delimiter x')

    // 6. Real URL breaks (actual U+200B inserted by insertZWSP on open)
    const rawUrl =
      '#caret_url\nsee https://example.com/alpha_beta_gamma/delta_epsilon_zeta/eta_theta_iota/kappa_lambda_mu/nu_xi_omicron end'
    await page.evaluate(txt => window._create(txt), rawUrl)
    await waitAllSaved(page)
    const urlTaSel = await openItemEditor(page, '#caret_url')
    const urlInfo = await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      const val = ta.value
      const zwspOffsets: number[] = []
      for (let i = 0; i < val.length; i++) if (val[i] === '\u200B') zwspOffsets.push(i)
      return { val, zwspOffsets }
    }, urlTaSel)
    expect(urlInfo.zwspOffsets.length, 'insertZWSP actually inserted U+200B into URL').toBeGreaterThanOrEqual(2)
    // Check first mid-line ZWSP: bar at ZWSP matches preceding char right edge & next char left edge (no WebKit -4.6px shift!)
    const z0 = urlInfo.zwspOffsets[0]
    const prevZ0 = (await measureKnownChar(page, urlTaSel, z0 - 1))!
    const nextZ0 = (await measureKnownChar(page, urlTaSel, z0 + 1))!
    await setCaret(page, urlTaSel, z0)
    const atZ0 = await readBarState(page, urlTaSel)
    expectInsideEditor(atZ0, 'at mid-line ZWSP')
    expectNear(atZ0.bar!.left, nextZ0.left, 1.5, 'at mid-line ZWSP x vs next glyph')
    // WebKit splits the glyph before U+200B in half (CoreText clustering), so compare with the
    // full glyph advance from prevZ0.left -> nextZ0.left rather than prevZ0.right
    expect(atZ0.bar!.left, 'at mid-line ZWSP not shifted left into preceding glyph').toBeGreaterThan(prevZ0.left + 6)
    await assertTypedMatchesBar(urlTaSel, z0 + 1, 'after mid-line ZWSP')
    // Also find a ZWSP where the URL actually wraps to the next line
    const wrapZwsp = await page.evaluate(
      ([sel, offsets]) => {
        const hl = document.querySelector(sel)!.closest('.editor')!.querySelector('.backdrop > div')!
        const rectAt = (idx: number) => {
          const w = document.createTreeWalker(hl, NodeFilter.SHOW_TEXT)
          let n: Text | null,
            acc = 0
          while ((n = w.nextNode() as Text | null)) {
            if (!n.length) continue
            if (idx < acc + n.length) {
              const r = document.createRange()
              r.setStart(n, idx - acc)
              r.setEnd(n, idx - acc + 1)
              return r.getClientRects()[0] ?? null
            }
            acc += n.length
          }
          return null
        }
        for (const z of offsets) {
          const prev = rectAt(z - 1)
          const next = rectAt(z + 1)
          if (prev && next && next.top > prev.top + 10) return z
        }
        return null
      },
      [urlTaSel, urlInfo.zwspOffsets] as const,
    )
    if (wrapZwsp !== null) {
      const nextAfterWrap = (await measureKnownChar(page, urlTaSel, wrapZwsp + 1))!
      await setCaret(page, urlTaSel, wrapZwsp + 1)
      const afterWrapSt = await readBarState(page, urlTaSel)
      expectNear(afterWrapSt.bar!.left, nextAfterWrap.left, 1.5, 'after wrap ZWSP x')
      expectNear(afterWrapSt.bar!.top, nextAfterWrap.top, 1.5, 'after wrap ZWSP y')
    }

    // 7. Emoji (surrogate pair + ZWJ family sequence)
    await page
      .locator(taSel)
      .first()
      .evaluate((el: HTMLTextAreaElement) => el.focus())
    await setEditorValue('a😀b\n👨‍👩‍👧‍👦x')
    for (const off of [0, 1, 3, 5, 16]) {
      const g = (await measureKnownChar(page, taSel, off))!
      await setCaret(page, taSel, off)
      const st = await readBarState(page, taSel)
      expectNear(st.bar!.left, g.left, 1.5, `emoji off=${off} x`)
      expectNear(st.bar!.top, g.top, 1.5, `emoji off=${off} y`)
    }
    await assertTypedMatchesBar(taSel, 3, 'after surrogate emoji')
    await assertTypedMatchesBar(taSel, 16, 'after ZWJ emoji')

    // 8. Both sides of an exact soft wrap (next visual line chosen at boundary)
    await setEditorValue('a'.repeat(120))
    const wrapOffset = await page.evaluate(sel => {
      const hl = document.querySelector(sel)!.closest('.editor')!.querySelector('.backdrop > div')!
      const n = document.createTreeWalker(hl, NodeFilter.SHOW_TEXT).nextNode() as Text
      const r0 = document.createRange()
      r0.setStart(n, 0)
      r0.setEnd(n, 1)
      const top0 = r0.getClientRects()[0].top
      for (let i = 1; i < 120; i++) {
        const r = document.createRange()
        r.setStart(n, i)
        r.setEnd(n, i + 1)
        if (r.getClientRects()[0].top > top0 + 10) return i
      }
      return -1
    }, taSel)
    expect(wrapOffset, 'found exact wrap boundary').toBeGreaterThan(20)
    const beforeWrapGlyph = (await measureKnownChar(page, taSel, wrapOffset - 1))!
    const atWrapGlyph = (await measureKnownChar(page, taSel, wrapOffset))!
    const afterWrapGlyph = (await measureKnownChar(page, taSel, wrapOffset + 1))!
    expect(atWrapGlyph.top, 'wrap moves to line 2').toBeGreaterThan(beforeWrapGlyph.top + 10)

    await setCaret(page, taSel, wrapOffset - 1)
    const stBeforeWrap = await readBarState(page, taSel)
    expectNear(stBeforeWrap.bar!.left, beforeWrapGlyph.left, 1.5, 'wrap-1 x')
    expectNear(stBeforeWrap.bar!.top, beforeWrapGlyph.top, 1.5, 'wrap-1 y (line 1)')

    await setCaret(page, taSel, wrapOffset)
    const stAtWrap = await readBarState(page, taSel)
    expectNear(stAtWrap.bar!.left, atWrapGlyph.left, 1.5, 'wrap boundary x (line 2)')
    expectNear(stAtWrap.bar!.top, atWrapGlyph.top, 1.5, 'wrap boundary y (next visual line)')

    await setCaret(page, taSel, wrapOffset + 1)
    const stAfterWrap = await readBarState(page, taSel)
    expectNear(stAfterWrap.bar!.left, afterWrapGlyph.left, 1.5, 'wrap+1 x')
    expectNear(stAfterWrap.bar!.top, afterWrapGlyph.top, 1.5, 'wrap+1 y')

    // 9. Parity lost (hidden & removed sections refuse WHOLE editor even at offset 0) and recovered
    await setEditorValue('prefix\n<!-- hidden -->\nsecret\n<!-- /hidden -->\nafter')
    await setCaret(page, taSel, 0)
    expect((await readBarState(page, taSel)).visible, 'hidden section refuses even at offset 0').toBe(false)
    await setCaret(page, taSel, 50)
    expect((await readBarState(page, taSel)).visible, 'hidden section refuses after section').toBe(false)

    await setEditorValue('prefix\n<!-- removed -->\ngone\n<!-- /removed -->\nafter')
    await setCaret(page, taSel, 0)
    expect((await readBarState(page, taSel)).visible, 'removed section refuses even at offset 0').toBe(false)

    // Recovery when parity returns
    await setEditorValue('prefix\nafter')
    await setCaret(page, taSel, 7)
    const recSt = await readBarState(page, taSel)
    const recGlyph = (await measureKnownChar(page, taSel, 7))!
    expectInsideEditor(recSt, 'recovered after parity returns')
    expectNear(recSt.bar!.left, recGlyph.left, 1.5, 'recovered x')
    expectNear(recSt.bar!.top, recGlyph.top, 1.5, 'recovered y')

    // 10. Internal textarea scroll withholds bar; clearing internal scroll restores it
    await setEditorValue('line1\nline2\nline3\nline4\nline5\nline6')
    await setCaret(page, taSel, 0)
    expect((await readBarState(page, taSel)).visible, 'visible before internal scroll').toBe(true)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.style.maxHeight = '40px'
      ta.scrollTop = 24
    }, taSel)
    await setCaret(page, taSel, 6)
    expect(
      await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.scrollTop, taSel),
      'premise: textarea is scrolled internally',
    ).toBeGreaterThan(0)
    expect((await readBarState(page, taSel)).visible, 'withheld when textarea scrolled internally').toBe(false)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.style.maxHeight = ''
      ta.scrollTop = 0
    }, taSel)
    await setCaret(page, taSel, 7)
    expect((await readBarState(page, taSel)).visible, 'restored when internal scroll cleared').toBe(true)

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnap)
  }
})

test('behaviour: both editors, Enter, redraw refresh, refocus, selection, composition, resize, zoom, themes, and scrolled Body & Page layouts', async ({
  browser,
  browserName,
}) => {
  const adminSnap = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(page, '/')
    expect(await page.evaluate(() => window._scroller_mode), 'starts in Body layout').toBe('body')

    const longText = buildLongNote()
    await page.evaluate(txt => {
      window._create(txt)
    }, longText)
    await page.waitForTimeout(25)
    await page.evaluate(() => {
      window._create('#caret_behav\nhello world')
    })
    await page.waitForTimeout(25)
    await page.evaluate(() => {
      window._create('#caret_tall\n\n<div style="height: 1200px"></div>\n#_pin')
    })
    await waitAllSaved(page)

    // Switch-off invariance in Body layout
    const taSel = await openItemEditor(page, '#caret_behav')
    expect((await readBarState(page, taSel)).count, 'Body switch-off mounts 0 bars').toBe(0)
    expect((await readBarState(page, taSel)).caretColor, 'Body switch-off native caret red').toBe('rgb(255, 0, 0)')

    // Enable in Body layout
    await runMindboxCommand(page, '/_caret on')

    // Both editors & one added mark at most
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    const mbSt = await readBarState(page, '#textarea-mindbox')
    expectInsideEditor(mbSt, 'MindBox bar')
    expect(mbSt.count, '1 mark max when MindBox focused').toBe(1)

    await page
      .locator(taSel)
      .first()
      .evaluate((el: HTMLTextAreaElement) => el.focus())
    await waitFrames(page, 3)
    const itSt = await readBarState(page, taSel)
    expectInsideEditor(itSt, 'Item editor bar')
    expect(itSt.count, '1 mark max when Item focused').toBe(1)

    // Mid-line Enter and Tail Enter (including double tail Enter)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'hello world'
      ta.setSelectionRange(5, 5)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    await page.keyboard.press('Enter')
    await waitFrames(page, 3)
    const afterMidEnter = await readBarState(page, taSel)
    const spaceAfterEnter = (await measureKnownChar(page, taSel, 6))!
    expectInsideEditor(afterMidEnter, 'after mid-line Enter')
    expectNear(afterMidEnter.bar!.left, spaceAfterEnter.left, 1.5, 'mid-line Enter x')
    expectNear(afterMidEnter.bar!.top, spaceAfterEnter.top, 1.5, 'mid-line Enter y')

    // Move to EOF and press Enter twice (tail Enter)
    const eofLen = await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.value.length, taSel)
    await setCaret(page, taSel, eofLen)
    await page.keyboard.press('Enter')
    await waitFrames(page, 3)
    await page.keyboard.press('Enter')
    await waitFrames(page, 3)
    const afterTailEnter = await readBarState(page, taSel)
    expectInsideEditor(afterTailEnter, 'after double tail Enter')
    await page.keyboard.type('Z')
    await waitFrames(page, 3)
    const zPos = await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.value.indexOf('Z'), taSel)
    const zRect = (await measureKnownChar(page, taSel, zPos))!
    expectNear(afterTailEnter.bar!.left, zRect.left, 1.5, 'tail Enter x vs typed Z')
    expectNear(afterTailEnter.bar!.top, zRect.top, 1.5, 'tail Enter y vs typed Z')

    // Redraw refresh at UNCHANGED offset AND unchanged editor width/height (pins updateTextDivs -> scheduleOwnCaret)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abc\n\ndef'
      ta.setSelectionRange(4, 4)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    const beforeRedraw = await readBarState(page, taSel)
    // Same offset (4), same 3-line height, different horizontal glyph position ('d' moves right from col 0 to col 2)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'a\nbcd\nef'
      ta.setSelectionRange(4, 4)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    const afterRedraw = await readBarState(page, taSel)
    const dGlyph = (await measureKnownChar(page, taSel, 4))!
    expect(afterRedraw.bar!.left, 'redraw at unchanged offset moved bar right').toBeGreaterThan(
      beforeRedraw.bar!.left + 10,
    )
    expectNear(afterRedraw.bar!.left, dGlyph.left, 1.5, 'redraw at unchanged offset matches glyph')

    // Focus loss clears immediately; restored focus at offset 6 re-draws at offset 6
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = '0123456789'
      ta.setSelectionRange(6, 6)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expect((await readBarState(page, taSel)).visible, 'visible before blur').toBe(true)
    await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.blur(), taSel)
    await waitFrames(page, 2)
    expect((await readBarState(page, taSel)).count, 'blur unmounts bar').toBe(0)
    await page.evaluate(sel => {
      document.querySelector<HTMLTextAreaElement>(sel)!.focus()
    }, taSel)
    await expect
      .poll(
        () =>
          page.evaluate(sel => {
            const ta = document.querySelector<HTMLTextAreaElement>(sel)!
            return [document.activeElement === ta, ta.selectionStart, ta.selectionEnd]
          }, taSel),
        { timeout: 10_000 },
      )
      .toEqual([true, 6, 6])
    await waitFrames(page, 3)
    const refocused = await readBarState(page, taSel)
    const sixGlyph = (await measureKnownChar(page, taSel, 6))!
    expectInsideEditor(refocused, 'refocused at offset 6')
    expectNear(refocused.bar!.left, sixGlyph.left, 1.5, 'refocused offset 6 x')

    // Range selection clears bar; collapsing restores it
    await page.keyboard.press('Shift+ArrowRight')
    await page.keyboard.press('Shift+ArrowRight')
    await waitFrames(page, 3)
    expect((await readBarState(page, taSel)).visible, 'range selection hides bar').toBe(false)
    await page.keyboard.press('ArrowRight')
    await waitFrames(page, 3)
    const collapsed = await readBarState(page, taSel)
    const eightGlyph = (await measureKnownChar(page, taSel, 8))!
    expectInsideEditor(collapsed, 'collapsed after selection')
    expectNear(collapsed.bar!.left, eightGlyph.left, 1.5, 'collapsed x')

    // Composition hides/unmounts bar; compositionend restores it
    await page.evaluate(sel => {
      document.querySelector<HTMLTextAreaElement>(sel)!.dispatchEvent(new CompositionEvent('compositionstart'))
    }, taSel)
    await waitFrames(page, 2)
    expect((await readBarState(page, taSel)).count, 'compositionstart unmounts bar').toBe(0)
    await page.evaluate(sel => {
      document.querySelector<HTMLTextAreaElement>(sel)!.dispatchEvent(new CompositionEvent('compositionend'))
    }, taSel)
    await waitFrames(page, 3)
    expect((await readBarState(page, taSel)).visible, 'compositionend restores bar').toBe(true)

    // Switch going on mid-composition mounts no bar until composition ends
    await page.evaluate(() => window._create('/_caret off', { command: true }))
    await waitFrames(page, 2)
    expect((await readBarState(page, taSel)).count, 'switch off before mid-composition enable').toBe(0)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.focus()
      ta.dispatchEvent(new CompositionEvent('compositionstart'))
    }, taSel)
    await waitFrames(page, 2)
    await page.evaluate(() => window._create('/_caret on', { command: true }))
    await waitFrames(page, 3)
    expect(
      await page.evaluate(sel => document.activeElement === document.querySelector(sel), taSel),
      'editor stays focused while enabling mid-composition',
    ).toBe(true)
    expect((await readBarState(page, taSel)).count, 'no bar while enabling mid-composition').toBe(0)
    await page.evaluate(sel => {
      document.querySelector<HTMLTextAreaElement>(sel)!.dispatchEvent(new CompositionEvent('compositionend'))
    }, taSel)
    await waitFrames(page, 3)
    expect((await readBarState(page, taSel)).visible, 'bar appears once mid-composition ends').toBe(true)

    // Resize across 600px font breakpoint at UNCHANGED offset
    const wrapLine = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen'
    await page.evaluate(
      ([sel, txt]) => {
        const ta = document.querySelector<HTMLTextAreaElement>(sel)!
        ta.value = txt
        ta.setSelectionRange(55, 55)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      },
      [taSel, wrapLine] as const,
    )
    await waitFrames(page, 3)
    const wideSt = await readBarState(page, taSel)
    await page.setViewportSize({ width: 390, height: 844 })
    await waitFrames(page, 5)
    const narrowSt = await readBarState(page, taSel)
    const narrowGlyph = (await measureKnownChar(page, taSel, 55))!
    expectInsideEditor(narrowSt, 'narrow viewport unchanged offset')
    expect(narrowSt.bar!.top - narrowSt.editor!.top, 'resize reflowed glyph downward').toBeGreaterThan(
      wideSt.bar!.top - wideSt.editor!.top + 5,
    )
    expectNear(narrowSt.bar!.left, narrowGlyph.left, 1.5, 'narrow resize x')
    expectNear(narrowSt.bar!.top, narrowGlyph.top, 1.5, 'narrow resize y')
    expectNear(narrowSt.bar!.height, narrowGlyph.height, 1.5, 'narrow resize h (11px font)')
    // Column remount (1 col -> 2 cols at >=1400px -> 1 col): verify real textarea remount, teardown cancels pending work, resumed focus restores bar
    await page.evaluate(sel => {
      ;(window as unknown as { __caretPreRemountTa?: Element | null }).__caretPreRemountTa = document.querySelector(sel)
    }, taSel)
    await page.setViewportSize({ width: 1500, height: 800 })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window.__items.find(i => i.labelText === '#caret_behav') as unknown as
              | { column?: number }
              | undefined
            return [document.querySelectorAll('.column:not(.hidden)').length >= 2, it?.column ?? -1]
          }),
        { timeout: 15_000 },
      )
      .toEqual([true, 1])
    await waitFrames(page, 5)
    const remountInfo = await page.evaluate(sel => {
      const pre = (window as unknown as { __caretPreRemountTa?: Element | null }).__caretPreRemountTa ?? null
      const cur = document.querySelector(sel)
      delete (window as unknown as { __caretPreRemountTa?: Element | null }).__caretPreRemountTa
      return {
        hadPre: Boolean(pre),
        hasCur: Boolean(cur),
        changed: Boolean(pre && cur && pre !== cur),
        preDisconnected: Boolean(pre && !pre.isConnected),
      }
    }, taSel)
    expect(remountInfo, 'column switch actually remounted the editor textarea').toEqual({
      hadPre: true,
      hasCur: true,
      changed: true,
      preDisconnected: true,
    })
    const twoColSt = await readBarState(page, taSel)
    const twoColGlyph = (await measureKnownChar(page, taSel, 55))!
    expectInsideEditor(twoColSt, 'after 2-column remount')
    expect(twoColSt.count, 'still at most 1 bar after column remount').toBe(1)
    expectNear(twoColSt.bar!.left, twoColGlyph.left, 1.5, '2-column remount x')
    expectNear(twoColSt.bar!.top, twoColGlyph.top, 1.5, '2-column remount y')

    await page.setViewportSize({ width: 1000, height: 800 })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window.__items.find(i => i.labelText === '#caret_behav') as unknown as
              | { column?: number }
              | undefined
            return [document.querySelectorAll('.column:not(.hidden)').length, it?.column ?? -1]
          }),
        { timeout: 15_000 },
      )
      .toEqual([1, 0])
    await waitFrames(page, 5)

    // Applied CSS zoom (/_zoom 0.85, /_zoom 1.25, /_zoom reset) at UNCHANGED offset
    await setCaret(page, taSel, 20)
    for (const [cmd, expectedZoom] of [
      ['/_zoom 0.85', 0.85],
      ['/_zoom 1.25', 1.25],
      ['/_zoom', 1],
    ] as const) {
      await page.evaluate(c => window._create(c, { command: true, return_alerts: true }), cmd)
      await expect
        .poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.items')!).zoom) || 1))
        .toBeCloseTo(expectedZoom, 2)
      // Item editor stays focused at unchanged offset 20 (no refocus, no offset change)
      expect(
        await page.evaluate(sel => {
          const ta = document.querySelector<HTMLTextAreaElement>(sel)!
          return [document.activeElement === ta, ta.selectionStart, ta.selectionEnd]
        }, taSel),
        `zoom ${expectedZoom}: stays focused at unchanged offset 20`,
      ).toEqual([true, 20, 20])
      await waitFrames(page, 4)
      const zSt = await readBarState(page, taSel)
      const zGlyph = (await measureKnownChar(page, taSel, 20))!
      expectInsideEditor(zSt, `zoom ${expectedZoom}`)
      expectNear(zSt.bar!.left, zGlyph.left, 1.5, `zoom ${expectedZoom} x`)
      expectNear(zSt.bar!.top, zGlyph.top, 1.5, `zoom ${expectedZoom} y`)
      expectNear(zSt.bar!.height, zGlyph.height, 1.5, `zoom ${expectedZoom} h`)
    }

    // Normal and inverted themes (/_invert and html.invert): native caret-color untouched, bar switches to cyan
    const normalTheme = await readBarState(page, taSel)
    expect(normalTheme.caretColor, 'normal native caret red').toBe('rgb(255, 0, 0)')
    expect(normalTheme.background, 'normal bar red').toBe('rgb(255, 0, 0)')

    await page.evaluate(() => window._create('/_invert', { command: true }))
    await waitFrames(page, 2)
    const invTheme = await readBarState(page, taSel)
    expect(invTheme.caretColor, '/_invert native caret cyan').toBe('rgb(0, 255, 255)')
    expect(invTheme.background, '/_invert bar cyan').toBe('rgb(0, 255, 255)')
    await page.evaluate(() => window._create('/_invert', { command: true }))
    await waitFrames(page, 2)

    await page.evaluate(() => document.documentElement.classList.add('invert'))
    await waitFrames(page, 2)
    const htmlInvTheme = await readBarState(page, taSel)
    expect(htmlInvTheme.background, 'html.invert bar cyan').toBe('rgb(0, 255, 255)')
    expect(htmlInvTheme.caretColor, 'html.invert native caret untouched by Editor').toBe('rgb(255, 0, 0)')
    await page.evaluate(() => document.documentElement.classList.remove('invert'))

    // Scroll an ALREADY DRAWN mark in Body layout
    const longSel = await openItemEditor(page, '#caret_long_note')
    await setCaret(page, longSel, 2000)
    const bodyBeforeScroll = await readBarState(page, longSel)
    expectInsideEditor(bodyBeforeScroll, 'Body long note before scroll')
    const scrolledBody = await page.evaluate(() => {
      const sc = window._scroller!()
      const before = sc.scrollTop
      sc.scrollTop = before + 500
      return sc.scrollTop - before
    })
    expect(scrolledBody, 'Body actually scrolled').toBeGreaterThan(200)
    await waitFrames(page, 3)
    const bodyAfterScroll = await readBarState(page, longSel)
    const bodyGlyph = (await measureKnownChar(page, longSel, 2000))!
    expect(bodyAfterScroll.inlineTop, 'already drawn bar kept same inline top across Body scroll').toBe(
      bodyBeforeScroll.inlineTop,
    )
    expectNear(bodyAfterScroll.bar!.left, bodyGlyph.left, 1.5, 'Body scrolled x')
    expectNear(bodyAfterScroll.bar!.top, bodyGlyph.top, 1.5, 'Body scrolled y')

    // Close open editors and save before switching to Page layout via /_scroller
    await closeItemEditor(page, taSel)
    await closeItemEditor(page, longSel)
    await waitAllSaved(page)

    // Switch to Page layout via real /_scroller command + tap
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    expect(await page.evaluate(() => window._scroller_mode), 'now in Page layout').toBe('page')

    // Body->Page reload restores prior /_caret on (typing keeps pair), then explicit off before Page sequence
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'Body->Page reload restores on pair')
    await page.keyboard.type('xy')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'restored on keeps pair while typing')
    await runMindboxCommand(page, '/_caret off')
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    const pageOff = await readBarState(page, '#textarea-mindbox')
    expect(pageOff.count, 'Page switch-off mounts 0 bars').toBe(0)
    expect(pageOff.caretColor, 'Page switch-off native caret red').toBe(RED)

    await runMindboxCommand(page, '/_caret auto')
    await ensureMindboxFocused(page)
    await waitFrames(page, 3)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'Page auto entry shows pair')
    await page.keyboard.type('ab')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, '#textarea-mindbox'), 'Page auto typing hides native caret')
    await page.keyboard.press('ArrowLeft')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'Page auto move restores pair')
    await page.keyboard.type('c')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, '#textarea-mindbox'), 'Page auto second edit hides native caret')
    await page.evaluate(() => window._create('/_caret on', { command: true }))
    await waitFrames(page, 2)
    expectPair(await readBarState(page, '#textarea-mindbox'), 'Page auto -> on with same field focused shows pair')
    await mindbox(page).fill('')
    await runMindboxCommand(page, '/_caret off')
    await ensureMindboxFocused(page)
    await waitFrames(page, 2)
    expect((await readBarState(page, '#textarea-mindbox')).count, 'Page /_caret off removes bar').toBe(0)

    // Re-enable /_caret on after layout reload, and scroll an ALREADY DRAWN mark in Page layout
    await runMindboxCommand(page, '/_caret on')
    const pageLongSel = await openItemEditor(page, '#caret_long_note')
    await setCaret(page, pageLongSel, 2000)
    const pageBeforeScroll = await readBarState(page, pageLongSel)
    expectInsideEditor(pageBeforeScroll, 'Page long note before scroll')
    const scrolledPage = await page.evaluate(() => {
      const sc = window._scroller!()
      const before = sc.scrollTop
      sc.scrollTop = before + 500
      return sc.scrollTop - before
    })
    expect(scrolledPage, 'Page actually scrolled').toBeGreaterThan(200)
    await waitFrames(page, 3)
    const pageAfterScroll = await readBarState(page, pageLongSel)
    const pageGlyph = (await measureKnownChar(page, pageLongSel, 2000))!
    expect(pageAfterScroll.inlineTop, 'already drawn bar kept same inline top across Page scroll').toBe(
      pageBeforeScroll.inlineTop,
    )
    expectNear(pageAfterScroll.bar!.left, pageGlyph.left, 1.5, 'Page scrolled x')
    expectNear(pageAfterScroll.bar!.top, pageGlyph.top, 1.5, 'Page scrolled y')

    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnap)
  }
})

test('costs on ~11,850-char note: extra reads and backdrop writes, off and scroll invariance', async ({
  browser,
  browserName,
}) => {
  const adminSnap = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(page, '/')
    const longText = buildLongNote()
    expect(longText.length, 'note around 11,850 chars').toBeGreaterThan(11_400)
    expect(longText.length, 'note around 11,850 chars').toBeLessThan(12_300)
    await page.evaluate(txt => window._create(txt), longText)
    await waitAllSaved(page)
    const taSel = await openItemEditor(page, '#caret_long_note')

    // Install lightweight test-only read/write counters on prototypes
    await page.evaluate(sel => {
      const w = window as unknown as Record<string, unknown>
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      const ed = ta.closest('.editor')!
      const hl = ed.querySelector('.backdrop > div')!
      const counts = { rangeRects: 0, editorRects: 0, walkerCalls: 0, taScrollReads: 0, backdropWrites: 0 }
      w.__caretCounts = counts

      const origGetClientRects = Range.prototype.getClientRects
      Range.prototype.getClientRects = function () {
        counts.rangeRects++
        return origGetClientRects.call(this)
      }

      const origGetBCR = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function () {
        if (this === ed) counts.editorRects++
        return origGetBCR.call(this)
      }

      const origTreeWalker = Document.prototype.createTreeWalker
      Document.prototype.createTreeWalker = function (root, whatToShow, filter) {
        if (root === hl) counts.walkerCalls++
        return origTreeWalker.call(this, root, whatToShow, filter)
      }

      const scrollTopDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
      Object.defineProperty(Element.prototype, 'scrollTop', {
        configurable: true,
        get() {
          if (this === ta) counts.taScrollReads++
          return scrollTopDesc.get!.call(this)
        },
        set(v) {
          return scrollTopDesc.set!.call(this, v)
        },
      })

      const innerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!
      Object.defineProperty(Element.prototype, 'innerHTML', {
        configurable: true,
        get() {
          return innerDesc.get!.call(this)
        },
        set(v) {
          if (this === hl) counts.backdropWrites++
          return innerDesc.set!.call(this, v)
        },
      })

      w.__restoreCaretCounters = () => {
        Range.prototype.getClientRects = origGetClientRects
        Element.prototype.getBoundingClientRect = origGetBCR
        Document.prototype.createTreeWalker = origTreeWalker
        Object.defineProperty(Element.prototype, 'scrollTop', scrollTopDesc)
        Object.defineProperty(Element.prototype, 'innerHTML', innerDesc)
      }
    }, taSel)

    type Counts = {
      rangeRects: number
      editorRects: number
      walkerCalls: number
      taScrollReads: number
      backdropWrites: number
    }
    const resetCounts = () =>
      page.evaluate(() => {
        const c = (window as unknown as { __caretCounts: Counts }).__caretCounts
        c.rangeRects = c.editorRects = c.walkerCalls = c.taScrollReads = c.backdropWrites = 0
      })
    const getCounts = () => page.evaluate(() => ({ ...(window as unknown as { __caretCounts: Counts }).__caretCounts }))

    const measureAction = async (fn: () => Promise<void>): Promise<Counts> => {
      await waitFrames(page, 3)
      await resetCounts()
      await fn()
      await waitFrames(page, 4)
      return getCounts()
    }

    // Find a plain text offset far away from any delimiters
    const plainOff = await page.evaluate(sel => {
      const val = document.querySelector<HTMLTextAreaElement>(sel)!.value
      return val.indexOf('Paragraph 20') + 2
    }, taSel)
    const eofOff = () => page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.value.length, taSel)

    // A. Switch OFF: zero added measurements across move, type, tail Enter, scroll
    // (Playwright's trace snapshotter reads textarea.scrollTop during API calls, so scrollTop is
    // compared as on - off delta, while range/editor/walker/backdrop counts are direct zeros.)
    await setCaret(page, taSel, plainOff)
    const offMove = await measureAction(async () => {
      await page.keyboard.press('ArrowRight')
    })
    const offType = await measureAction(async () => {
      await page.keyboard.type('x')
    })
    await page.keyboard.press('Backspace')
    await setCaret(page, taSel, await eofOff())
    const offTailEnter = await measureAction(async () => {
      await page.keyboard.press('Enter')
    })
    await page.keyboard.press('Backspace')
    const offScroll = await measureAction(async () => {
      await page.evaluate(() => {
        const sc = window._scroller!()
        sc.scrollTop += 400
        sc.scrollTop -= 200
      })
    })
    expect(
      [offMove.rangeRects, offMove.editorRects, offMove.walkerCalls, offMove.backdropWrites],
      'off plain move: 0 caret reads/walks, 0 redraws',
    ).toEqual([0, 0, 0, 0])
    expect([offType.rangeRects, offType.editorRects], 'off type: 0 caret reads').toEqual([0, 0])
    expect([offTailEnter.rangeRects, offTailEnter.editorRects], 'off tail Enter: 0 caret reads').toEqual([0, 0])
    expect(
      [offScroll.rangeRects, offScroll.editorRects, offScroll.walkerCalls, offScroll.backdropWrites],
      'off scroll: 0 reads/walks, 0 redraws',
    ).toEqual([0, 0, 0, 0])

    // B. Switch ON
    await page.evaluate(() => window._create('/_caret on', { command: true }))
    await page
      .locator(taSel)
      .first()
      .evaluate((el: HTMLTextAreaElement) => el.focus())
    await setCaret(page, taSel, plainOff)
    expect((await readBarState(page, taSel)).visible, 'bar active on long note').toBe(true)

    const onMove = await measureAction(async () => {
      await page.keyboard.press('ArrowRight')
    })
    const onType = await measureAction(async () => {
      await page.keyboard.type('x')
    })
    await page.keyboard.press('Backspace')
    await setCaret(page, taSel, await eofOff())
    const onTailEnter = await measureAction(async () => {
      await page.keyboard.press('Enter')
    })
    await page.keyboard.press('Backspace')
    const onScroll = await measureAction(async () => {
      await page.evaluate(() => {
        const sc = window._scroller!()
        sc.scrollTop += 400
        sc.scrollTop -= 200
      })
    })

    // Plain move away from delimiters: zero backdrop redraws, exactly 1 batched read phase
    expect(onMove.backdropWrites, 'plain move causes no backdrop redraw').toBe(0)
    expect(onMove.walkerCalls, 'plain move: 1 TreeWalker pass').toBe(1)
    expect(onMove.rangeRects, 'plain move: 1 range read').toBe(1)
    expect(onMove.editorRects, 'plain move: 1 editor rect read').toBe(1)
    expect(onMove.taScrollReads - offMove.taScrollReads, 'plain move: +1 scrollTop check').toBe(1)

    // Typing: same backdrop writes as off, 1 batched read phase
    expect(onType.backdropWrites, 'plain type: same backdrop writes as off').toBe(offType.backdropWrites)
    expect(onType.rangeRects, 'plain type: 1..2 range reads').toBeGreaterThanOrEqual(1)
    expect(onType.rangeRects, 'plain type: coalesced range reads').toBeLessThanOrEqual(2)
    expect(onType.editorRects, 'plain type: matches range reads').toBe(onType.rangeRects)

    // Tail Enter: same backdrop writes as off, coalesced reads (at most 1 per changed frame)
    expect(onTailEnter.backdropWrites, 'tail Enter: same backdrop writes as off').toBe(offTailEnter.backdropWrites)
    expect(onTailEnter.rangeRects, 'tail Enter: bounded range reads').toBeGreaterThanOrEqual(1)
    expect(onTailEnter.rangeRects, 'tail Enter: coalesced range reads').toBeLessThanOrEqual(3)
    expect(onTailEnter.editorRects, 'tail Enter: matches range reads').toBe(onTailEnter.rangeRects)

    // Ordinary scroll while ON: ZERO added measurements and ZERO backdrop writes
    expect(
      [onScroll.rangeRects, onScroll.editorRects, onScroll.walkerCalls, onScroll.backdropWrites],
      'on scroll: zero added measurements or redraws',
    ).toEqual([0, 0, 0, 0])
    expect(onScroll.taScrollReads - offScroll.taScrollReads, 'on scroll: zero extra scrollTop reads').toBe(0)

    // C. Switch AUTO: no extra geometry queries per key or on scroll vs ON
    await page.evaluate(() => window._create('/_caret auto', { command: true }))
    await page
      .locator(taSel)
      .first()
      .evaluate((el: HTMLTextAreaElement) => el.focus())
    await setCaret(page, taSel, plainOff)
    expectPair(await readBarState(page, taSel), 'auto active on long note')
    const autoMove = await measureAction(async () => {
      await page.keyboard.press('ArrowRight')
    })
    const autoType = await measureAction(async () => {
      await page.keyboard.type('x')
    })
    expectSolo(await readBarState(page, taSel), 'auto type on long note hides native caret')
    await page.keyboard.press('Backspace')
    const autoScroll = await measureAction(async () => {
      await page.evaluate(() => {
        const sc = window._scroller!()
        sc.scrollTop += 400
        sc.scrollTop -= 200
      })
    })
    expect(autoMove.backdropWrites, 'auto plain move: 0 backdrop redraws').toBe(0)
    expect(autoMove.walkerCalls, 'auto plain move: 1 TreeWalker pass').toBe(1)
    expect(autoMove.rangeRects, 'auto plain move: 1 range read').toBe(1)
    expect(autoMove.editorRects, 'auto plain move: 1 editor rect read').toBe(1)
    expect(autoType.backdropWrites, 'auto type: same backdrop writes as off').toBe(offType.backdropWrites)
    expect(autoType.rangeRects, 'auto type: 1..2 range reads').toBeGreaterThanOrEqual(1)
    expect(autoType.rangeRects, 'auto type: coalesced range reads').toBeLessThanOrEqual(2)
    expect(autoType.editorRects, 'auto type: matches range reads').toBe(autoType.rangeRects)
    expect(
      [autoScroll.rangeRects, autoScroll.editorRects, autoScroll.walkerCalls, autoScroll.backdropWrites],
      'auto scroll: zero added measurements or redraws',
    ).toEqual([0, 0, 0, 0])

    if (process.env.OWN_CARET_METRICS_DIR) {
      mkdirSync(process.env.OWN_CARET_METRICS_DIR, { recursive: true })
      writeFileSync(
        join(process.env.OWN_CARET_METRICS_DIR, `metrics_${browserName}.json`),
        JSON.stringify(
          {
            browserName,
            noteLength: longText.length,
            off: { move: offMove, type: offType, tailEnter: offTailEnter, scroll: offScroll },
            on: { move: onMove, type: onType, tailEnter: onTailEnter, scroll: onScroll },
          },
          null,
          2,
        ),
      )
    }

    await page.evaluate(() => (window as unknown as { __restoreCaretCounters?: () => void }).__restoreCaretCounters?.())
    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnap)
  }
})

test('auto mode in Body: edit hide, immediate move, rest, repaint guard, event races, range, composition, blur, fallback, recovery, inversion, mode switches, disable, and remount', async ({
  browser,
  browserName,
}) => {
  const adminSnap = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(page, '/')
    expect(await page.evaluate(() => window._scroller_mode), 'starts in Body layout').toBe('body')

    // Seed two items so 1-col -> 2-col remount places #caret_auto in column 1
    await page.evaluate(() => {
      window._create('#caret_auto\nhello world')
    })
    await page.waitForTimeout(25)
    await page.evaluate(() => {
      window._create('#caret_auto_pin\n\n<div style="height: 1200px"></div>\n#_pin')
    })
    await waitAllSaved(page)

    // Pass-through spy on real 750ms timeouts (no fake clock; real timing preserved)
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      const origSet = window.setTimeout.bind(window)
      const origClear = window.clearTimeout.bind(window)
      const active = new Set<number>()
      const stats = { arms: 0, clears: 0, fires: 0 }
      w.__caretTimerStats = () => ({ ...stats, active: active.size })
      w.__caretTimerReset = () => {
        stats.arms = 0
        stats.clears = 0
        stats.fires = 0
      }
      window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === 750 && typeof fn === 'function') {
          stats.arms++
          let id = 0
          id = origSet(() => {
            active.delete(id)
            stats.fires++
            fn(...args)
          }, delay)
          active.add(id)
          return id
        }
        return origSet(fn, delay, ...args)
      }) as typeof window.setTimeout
      window.clearTimeout = ((id?: number) => {
        if (typeof id === 'number' && active.delete(id)) stats.clears++
        return origClear(id)
      }) as typeof window.clearTimeout
      w.__restoreCaretTimerSpy = () => {
        window.setTimeout = origSet
        window.clearTimeout = origClear
      }
    })

    type TimerStats = { arms: number; clears: number; fires: number; active: number }
    const timerStats = () =>
      page.evaluate(() => (window as unknown as { __caretTimerStats: () => TimerStats }).__caretTimerStats())
    const resetTimerStats = () =>
      page.evaluate(() => (window as unknown as { __caretTimerReset: () => void }).__caretTimerReset())

    const taSel = await openItemEditor(page, '#caret_auto')

    // 1. First focus in auto shows both (pair) and arms one 750ms timeout
    await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.blur(), taSel)
    await waitFrames(page, 2)
    await page.evaluate(() => window._create('/_caret auto', { command: true }))
    await resetTimerStats()
    await page.locator(taSel).first().evaluate((el: HTMLTextAreaElement) => el.focus())
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'first focus in auto shows both')
    expect((await timerStats()).active, 'first focus arms 1 idle timeout').toBe(1)

    // 2. Switching on -> auto with the same field focused refreshes the mounted bar even when enabled and zoom are unchanged
    await page.evaluate(() => window._create('/_caret on', { command: true }))
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'on mode shows pair')
    expect((await timerStats()).active, 'on mode cancels idle timeout').toBe(0)
    await resetTimerStats()
    await page.evaluate(() => window._create('/_caret auto', { command: true }))
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'on -> auto entry shows pair with same field focused')
    expect((await timerStats()).active, 'on -> auto refreshes mounted bar and arms idle timeout').toBe(1)

    // 3. Typing, manual Tab/Enter edits, and an edit at an unchanged offset all hide native caret after valid paint
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = '  abcdef'
      ta.setSelectionRange(5, 5)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'initial edit hides native caret')
    expect((await timerStats()).active, 'edit cancels idle timeout').toBe(0)

    await page.keyboard.press('ArrowLeft')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'ArrowLeft restores pair')

    await page.keyboard.type('Z')
    await waitFrames(page, 3)
    const afterType = await readBarState(page, taSel)
    const afterTypeOff = await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.selectionStart, taSel)
    const afterTypeGlyph = (await measureKnownChar(page, taSel, afterTypeOff))!
    expectSolo(afterType, 'typing hides native caret immediately after paint')
    expectNear(afterType.bar!.left, afterTypeGlyph.left, 1.5, 'typed bar x')
    expectNear(afterType.bar!.top, afterTypeGlyph.top, 1.5, 'typed bar y')
    expect((await timerStats()).active, 'typing cancels idle timeout').toBe(0)

    // Manual Tab edit (calls onInput directly)
    await page.keyboard.press('ArrowLeft')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'pair before Tab')
    await page.keyboard.press('Tab')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'manual Tab edit hides native caret')

    // Manual indented Enter edit (onKeyUp calls onInput directly)
    await page.keyboard.press('ArrowLeft')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'pair before indented Enter')
    await page.keyboard.press('Enter')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'manual indented Enter edit hides native caret')

    // Edit at UNCHANGED offset (forward Delete while pair)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abcdef'
      ta.setSelectionRange(2, 2)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    await setCaret(page, taSel, 3)
    expectPair(await readBarState(page, taSel), 'pair at offset 3 before forward Delete')
    await page.keyboard.press('Delete')
    await waitFrames(page, 3)
    expect(
      await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.selectionStart, taSel),
      'forward Delete keeps offset 3',
    ).toBe(3)
    expectSolo(await readBarState(page, taSel), 'edit at unchanged offset hides native caret')

    // 4. Immediate move releases suppression synchronously BEFORE queued paint, then paints pair at new glyph
    const syncMove = await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      const bar = ta.closest('.editor')!.querySelector<HTMLElement>('.own-caret')!
      ta.setSelectionRange(4, 4)
      document.dispatchEvent(new Event('selectionchange'))
      return {
        paint: bar.getAttribute('data-paint'),
        display: getComputedStyle(bar).display,
        caretColor: getComputedStyle(ta).caretColor,
      }
    }, taSel)
    expect(syncMove, 'move releases suppression synchronously before rAF paint').toEqual({
      paint: 'pair',
      display: 'block',
      caretColor: RED,
    })
    await waitFrames(page, 3)
    const afterSyncMove = await readBarState(page, taSel)
    const moveGlyph4 = (await measureKnownChar(page, taSel, 4))!
    expectPair(afterSyncMove, 'move paints pair at new offset')
    expectNear(afterSyncMove.bar!.left, moveGlyph4.left, 1.5, 'move bar x')

    // 5. ONE real 750ms rest interval + repaint guard (repaints & duplicate notifications must NOT re-arm timeout)
    await setCaret(page, taSel, 1)
    expectPair(await readBarState(page, taSel), 'pair at offset 1 at start of rest interval')
    expect((await timerStats()).active, '1 active rest timer after move').toBe(1)
    await resetTimerStats()

    // Trigger repaints & duplicate selectionchange during rest; timer must NOT be re-armed
    await page.waitForTimeout(180)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('resize'))
      document.fonts?.dispatchEvent?.(new Event('loadingdone'))
      document.dispatchEvent(new Event('selectionchange'))
    })
    await waitFrames(page, 2)
    expect((await timerStats()).arms, 'repaints and duplicate selectionchange arm 0 new timeouts (1)').toBe(0)
    expectPair(await readBarState(page, taSel), 'still pair midway through rest')

    await page.waitForTimeout(200)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('resize'))
      document.fonts?.dispatchEvent?.(new Event('loadingdone'))
    })
    await waitFrames(page, 2)
    expect((await timerStats()).arms, 'repaints arm 0 new timeouts (2)').toBe(0)

    // Poll through the remainder of the single 750ms rest interval
    await expect
      .poll(async () => {
        const st = await readBarState(page, taSel)
        return [st.visible, st.paint, st.caretColor]
      }, { timeout: 2_500 })
      .toEqual([true, 'solo', TRANSPARENT])
    expectSolo(await readBarState(page, taSel), 'rest interval hides native caret after valid revalidation')
    expect((await timerStats()).arms, 'rest transition itself armed 0 extra timeouts').toBe(0)
    expect((await timerStats()).active, 'no timer active after rest hides').toBe(0)

    // Repaints while already solo (resize + zoom) keep solo and arm 0 timeouts
    await page.evaluate(() => window.dispatchEvent(new Event('resize')))
    await page.evaluate(() => window._create('/_zoom 0.85', { command: true, return_alerts: true }))
    await expect
      .poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.items')!).zoom) || 1))
      .toBeCloseTo(0.85, 2)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'zoom repaint while solo stays solo')
    expect((await timerStats()).arms, 'repaints while solo arm 0 timeouts').toBe(0)
    await page.evaluate(() => window._create('/_zoom', { command: true, return_alerts: true }))
    await expect
      .poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.items')!).zoom) || 1))
      .toBeCloseTo(1, 2)
    await waitFrames(page, 3)

    // 6. Controlled event-order races (no sleeping)
    // 6a. Move away AND back to old edit offset BEFORE paint invalidates the old edit
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abcdef'
      ta.setSelectionRange(2, 2)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), '6a setup solo at 2')
    const backBeforePaint = await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      const bar = ta.closest('.editor')!.querySelector<HTMLElement>('.own-caret')!
      ta.setSelectionRange(4, 4)
      document.dispatchEvent(new Event('selectionchange'))
      ta.setSelectionRange(2, 2)
      document.dispatchEvent(new Event('selectionchange'))
      return { paint: bar.getAttribute('data-paint'), caretColor: getComputedStyle(ta).caretColor }
    }, taSel)
    expect(backBeforePaint, '6a immediate release on move-away-and-back before paint').toEqual({
      paint: 'pair',
      caretColor: RED,
    })
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), '6a old edit stays invalidated even after moving back before paint')
    expect((await timerStats()).active, '6a armed idle timer after move back').toBe(1)

    // 6b. Move right after edit BEFORE the edit paint runs
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abcdefg'
      ta.setSelectionRange(3, 3)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.setSelectionRange(5, 5)
      document.dispatchEvent(new Event('selectionchange'))
    }, taSel)
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), '6b move before edit paint yields pair at new offset')

    // 6c. Reordered notification: selectionchange arrives BEFORE input (ensuing input supplies final edit offset)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abcdefgh'
      ta.setSelectionRange(6, 6)
      document.dispatchEvent(new Event('selectionchange'))
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), '6c selectionchange before input still hides on ensuing input')

    // 6d. Duplicate selectionchange at edit offset while paint is pending (start !== ownCaretOffset) and after paint
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abcdefghi'
      ta.setSelectionRange(7, 7)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
      document.dispatchEvent(new Event('selectionchange'))
    }, taSel)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), '6d duplicate selectionchange while paint pending keeps solo')
    await page.evaluate(() => document.dispatchEvent(new Event('selectionchange')))
    await waitFrames(page, 2)
    expectSolo(await readBarState(page, taSel), '6d duplicate selectionchange after paint keeps solo')

    // 6e. Missing selectionchange: selection moved without selectionchange, then paint runs and compares live offset
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.setSelectionRange(1, 1)
      window.dispatchEvent(new Event('resize'))
    }, taSel)
    await waitFrames(page, 3)
    const missingSc = await readBarState(page, taSel)
    const glyph1 = (await measureKnownChar(page, taSel, 1))!
    expectPair(missingSc, '6e missing selectionchange still shows pair on paint-time recheck')
    expectNear(missingSc.bar!.left, glyph1.left, 1.5, '6e bar moved to offset 1')

    // 6f. Missing selectionchange on edit (only input, zero selectionchange)
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'abcdefghij'
      ta.setSelectionRange(4, 4)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), '6f input without selectionchange still hides')

    // 7. Range selection clears bar, restores native, cancels timer; collapsing back to prior edit offset shows pair
    await page.keyboard.press('Shift+ArrowRight')
    await waitFrames(page, 3)
    expectWithheld(await readBarState(page, taSel), 'range clears bar and restores native caret')
    expect((await timerStats()).active, 'range cancels idle timer').toBe(0)
    await page.keyboard.press('ArrowLeft')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'collapse after range shows pair even at prior edit offset')
    expect((await timerStats()).active, 'collapse after range arms idle timer').toBe(1)

    // 8. Composition clears bar, cancels timer, restores native; compositionend restores pair
    await page.keyboard.type('m')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before composition')
    await page.evaluate(sel => {
      document.querySelector<HTMLTextAreaElement>(sel)!.dispatchEvent(new CompositionEvent('compositionstart'))
    }, taSel)
    await waitFrames(page, 2)
    const compSt = await readBarState(page, taSel)
    expect(compSt.count, 'compositionstart unmounts bar').toBe(0)
    expect(compSt.caretColor, 'compositionstart restores native caret').toBe(RED)
    expect((await timerStats()).active, 'compositionstart has 0 idle timers').toBe(0)
    await page.evaluate(sel => {
      document.querySelector<HTMLTextAreaElement>(sel)!.dispatchEvent(new CompositionEvent('compositionend'))
    }, taSel)
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'compositionend shows pair')
    expect((await timerStats()).active, 'compositionend arms idle timer').toBe(1)

    // 9. Blur unmounts bar, restores native, cancels timer; refocus shows pair
    await page.keyboard.type('n')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before blur')
    await page.evaluate(sel => document.querySelector<HTMLTextAreaElement>(sel)!.blur(), taSel)
    await waitFrames(page, 2)
    const blurSt = await readBarState(page, taSel)
    expect(blurSt.count, 'blur unmounts bar').toBe(0)
    expect(blurSt.caretColor, 'blur restores native caret').toBe(RED)
    expect((await timerStats()).active, 'blur cancels idle timer').toBe(0)
    await page.locator(taSel).first().evaluate((el: HTMLTextAreaElement) => el.focus())
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'refocus shows pair')

    // 10. Invalid geometry, lost parity, thrown measurement from solo all clear suppression; recovery works
    // 10a. Lost parity from solo
    await page.keyboard.type('p')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before parity loss')
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'prefix\n<!-- hidden -->\nsecret\n<!-- /hidden -->\nafter'
      ta.setSelectionRange(0, 0)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expectWithheld(await readBarState(page, taSel), 'lost parity hides bar and restores native caret')
    expect((await timerStats()).active, 'lost parity leaves 0 active timers').toBe(0)

    // Recovery via edit -> solo
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.value = 'line1\nline2\nline3\nline4\nline5\nline6'
      ta.setSelectionRange(5, 5)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }, taSel)
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'recovery via edit paints solo')

    // 10b. Invalid geometry (internal scroll) from solo -> withheld, then recovery -> pair
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.style.maxHeight = '40px'
      ta.scrollTop = 24
      window.dispatchEvent(new Event('resize'))
    }, taSel)
    await waitFrames(page, 3)
    expectWithheld(await readBarState(page, taSel), 'internal scroll from solo clears suppression')
    await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      ta.style.maxHeight = ''
      ta.scrollTop = 0
    }, taSel)
    await setCaret(page, taSel, 6)
    expectPair(await readBarState(page, taSel), 'recovery after internal scroll shows pair')

    // 10c. Thrown measurement from solo -> withheld, then recovery -> pair
    await page.keyboard.type('t')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before thrown measurement')
    await page.evaluate(() => {
      const w = window as unknown as { __caretThrowOrig?: typeof Range.prototype.getClientRects; __caretThrowTripped?: boolean }
      const orig = Range.prototype.getClientRects
      w.__caretThrowOrig = orig
      w.__caretThrowTripped = false
      Range.prototype.getClientRects = function () {
        if (!w.__caretThrowTripped) {
          w.__caretThrowTripped = true
          Range.prototype.getClientRects = orig
          throw new Error('injected measurement failure')
        }
        return orig.call(this)
      }
      window.dispatchEvent(new Event('resize'))
    })
    await waitFrames(page, 3)
    const throwTripped = await page.evaluate(() => {
      const w = window as unknown as { __caretThrowOrig?: typeof Range.prototype.getClientRects; __caretThrowTripped?: boolean }
      if (w.__caretThrowOrig) Range.prototype.getClientRects = w.__caretThrowOrig
      const hit = Boolean(w.__caretThrowTripped)
      delete w.__caretThrowOrig
      delete w.__caretThrowTripped
      return hit
    })
    expect(throwTripped, 'injected measurement throw actually fired').toBe(true)
    expectWithheld(await readBarState(page, taSel), 'thrown measurement clears suppression without pageerror')
    await setCaret(page, taSel, 2)
    expectPair(await readBarState(page, taSel), 'recovery after thrown measurement shows pair')

    // 11. Inversion (/_invert) while hidden (solo) and restored (pair), plus auto -> on under /_invert
    await page.keyboard.type('v')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before /_invert', RED)
    await page.evaluate(() => window._create('/_invert', { command: true }))
    await waitFrames(page, 2)
    expectSolo(await readBarState(page, taSel), 'solo under /_invert keeps native transparent and bar cyan', CYAN)
    await page.keyboard.press('ArrowLeft')
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'move under /_invert restores native cyan', CYAN, CYAN)
    await page.keyboard.type('w')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo under /_invert before auto -> on', CYAN)
    const invAutoToOn = await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      const bar = ta.closest('.editor')!.querySelector<HTMLElement>('.own-caret')!
      window._create('/_caret on', { command: true })
      return {
        paint: bar.getAttribute('data-paint'),
        display: getComputedStyle(bar).display,
        caretColor: getComputedStyle(ta).caretColor,
      }
    }, taSel)
    expect(invAutoToOn, 'auto -> on under /_invert releases synchronously to cyan').toEqual({
      paint: 'pair',
      display: 'block',
      caretColor: CYAN,
    })
    await waitFrames(page, 2)
    expectPair(await readBarState(page, taSel), 'auto -> on under /_invert stays cyan pair', CYAN, CYAN)
    await page.evaluate(() => window._create('/_invert', { command: true }))
    await waitFrames(page, 2)

    // 12. auto -> on with the same field focused in normal theme releases synchronously and cancels timer
    await page.evaluate(() => window._create('/_caret auto', { command: true }))
    await waitFrames(page, 2)
    await page.keyboard.type('k')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before normal auto -> on')
    const normAutoToOn = await page.evaluate(sel => {
      const ta = document.querySelector<HTMLTextAreaElement>(sel)!
      const bar = ta.closest('.editor')!.querySelector<HTMLElement>('.own-caret')!
      window._create('/_caret on', { command: true })
      return {
        paint: bar.getAttribute('data-paint'),
        display: getComputedStyle(bar).display,
        caretColor: getComputedStyle(ta).caretColor,
      }
    }, taSel)
    expect(normAutoToOn, 'auto -> on releases suppression synchronously with same field focused').toEqual({
      paint: 'pair',
      display: 'block',
      caretColor: RED,
    })
    await waitFrames(page, 2)
    expectPair(await readBarState(page, taSel), 'auto -> on stays pair after paint')
    expect((await timerStats()).active, 'auto -> on has 0 idle timers').toBe(0)

    // 13. Remount (1-col -> 2-col) with a pending timeout cancels old timer and resumes cleanly in pair
    await page.evaluate(() => window._create('/_caret auto', { command: true }))
    await waitFrames(page, 3)
    expectPair(await readBarState(page, taSel), 'pair with pending timeout before remount')
    expect((await timerStats()).active, 'pending timeout active before remount').toBe(1)
    const clearsBeforeRemount = (await timerStats()).clears
    await page.evaluate(sel => {
      ;(window as unknown as { __caretPreRemountTa?: Element | null }).__caretPreRemountTa = document.querySelector(sel)
    }, taSel)
    await page.setViewportSize({ width: 1500, height: 800 })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window.__items.find(i => i.labelText === '#caret_auto') as unknown as
              | { column?: number }
              | undefined
            return [document.querySelectorAll('.column:not(.hidden)').length >= 2, it?.column ?? -1]
          }),
        { timeout: 15_000 },
      )
      .toEqual([true, 1])
    await waitFrames(page, 5)
    const remountInfo = await page.evaluate(sel => {
      const pre = (window as unknown as { __caretPreRemountTa?: Element | null }).__caretPreRemountTa ?? null
      const cur = document.querySelector(sel)
      delete (window as unknown as { __caretPreRemountTa?: Element | null }).__caretPreRemountTa
      return {
        hadPre: Boolean(pre),
        hasCur: Boolean(cur),
        changed: Boolean(pre && cur && pre !== cur),
        preDisconnected: Boolean(pre && !pre.isConnected),
      }
    }, taSel)
    expect(remountInfo, 'column switch remounted editor with pending timeout').toEqual({
      hadPre: true,
      hasCur: true,
      changed: true,
      preDisconnected: true,
    })
    expect((await timerStats()).clears, 'teardown cancelled old bar pending timeout').toBeGreaterThan(clearsBeforeRemount)
    const afterRemount = await readBarState(page, taSel)
    expectPair(afterRemount, 'remounted editor resumes in pair')
    expect(afterRemount.count, '1 bar after remount').toBe(1)

    await page.setViewportSize({ width: 1000, height: 800 })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const it = window.__items.find(i => i.labelText === '#caret_auto') as unknown as
              | { column?: number }
              | undefined
            return [document.querySelectorAll('.column:not(.hidden)').length, it?.column ?? -1]
          }),
        { timeout: 15_000 },
      )
      .toEqual([1, 0])
    await waitFrames(page, 4)

    // 14. Disable (/_caret off) from solo removes bar, restores native caret, cancels timers
    await page.keyboard.type('d')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, taSel), 'solo before disable')
    await page.evaluate(() => window._create('/_caret off', { command: true }))
    await waitFrames(page, 2)
    const afterDisable = await readBarState(page, taSel)
    expect(afterDisable.count, 'disable removes bar').toBe(0)
    expect(afterDisable.caretColor, 'disable restores native caret').toBe(RED)
    expect((await timerStats()).active, 'disable leaves 0 idle timers').toBe(0)

    // Exercise Editor.setSelection via MindBox tag click while MindBox stays focused in solo
    await runMindboxCommand(page, '/_caret auto')
    await ensureMindboxFocused(page)
    await page.keyboard.type('hi')
    await waitFrames(page, 3)
    expectSolo(await readBarState(page, '#textarea-mindbox'), 'MindBox typing hides native caret')
    await page.locator('.column:not(.hidden) mark').filter({ hasText: 'caret_auto_pin' }).first().click()
    await waitFrames(page, 4)
    expect(await page.evaluate(() => document.activeElement?.id), 'MindBox stays focused on tag click').toBe('textarea-mindbox')
    expect(await mindbox(page).inputValue(), 'tag click populated MindBox').toBe('#caret_auto_pin ')
    expectPair(await readBarState(page, '#textarea-mindbox'), 'MindBox setSelection from tag click shows pair')
    await runMindboxCommand(page, '/_caret off')

    await page.evaluate(() => (window as unknown as { __restoreCaretTimerSpy?: () => void }).__restoreCaretTimerSpy?.())
    expect(pageErrors, 'no page errors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnap)
  }
})
