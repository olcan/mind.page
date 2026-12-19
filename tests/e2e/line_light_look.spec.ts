// Cross-engine (Chromium + WebKit) pixel check for the linked-window lit line (`_light_line`).
// Opens an item with a label + words first line, three bullet levels (each level with and without
// sub-bullets), a link, a tag pill, and an inline <mark>, then lights a second-level bullet that
// has sub-bullets through the real linked-window BroadcastChannel receiver path (`_todoer_windows.show`
// -> `_send_take` -> `_open_here` -> `_light_line`), then switches to a second line without reload.
// Measures actual rendered pixels from viewport screenshots in both Chromium (regular gate) and
// WebKit (`E2E_WEBKIT=1`).
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { settled } from './editor_helpers.js'
import {
  FAKE_GITHUB_TOKEN,
  firestore,
  install,
  interceptMindItems,
  loadUser,
  secretFor,
  waitForApp,
  waitWritesSettled,
  type TestUser,
} from './helpers.js'

const USER: TestUser = { uid: 'line_light_look_e2e', displayName: 'Line Light Look Test', email: 'line_light_look@e2e.test' }
const SECRET = secretFor(USER, 'line light look phrase')
// iPhone Safari UA (triggers isIOS() alongside hasTouch: true in both engines, matching toolbar_look.spec.ts)
const PHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1'

const VIEWPORT = { width: 469, height: 649 }

const SHOTS_DIR =
  process.env.LINE_LIGHT_SHOTS ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../tmp/gates')

const MAP_LINES = [
  '#ll_map first line with words',
  '- level one parent alpha',
  '    - level two leaf alpha',
  '    - level two parent beta',
  '        - level three leaf beta',
  '    - level two target parent',
  '        - level three parent gamma',
  '            - level four leaf gamma',
  '        - level three leaf target',
  '- level one leaf plain',
  '- level one parent delta',
  '    - level two with [example link](https://example.com/doc)',
  '    - level two with #ll_tag pill',
  '    - level two with <mark>marked phrase</mark> inside',
  '    - level two parent epsilon',
  '        - level three leaf epsilon',
] as const

// a dimmed line's brightest channel: about 113 at the dimming's 50% (a quarter read about 64, an undimmed line 209)
const DIM_LINE_MIN = 95
const DIM_LINE_MAX = 135

const TARGET_1 = '    - level two target parent'
const TARGET_2 = '    - level two leaf alpha'
const TARGET_3 = '    - level two parent beta'

interface LineSpec {
  id: string
  match: string
  hasChildren: boolean
  level: number
}

const LINE_SPECS: readonly LineSpec[] = [
  { id: 'first_words', match: 'first line with words', hasChildren: false, level: 0 },
  { id: 'l1_parent_alpha', match: 'level one parent alpha', hasChildren: true, level: 1 },
  { id: 'l2_leaf_alpha', match: 'level two leaf alpha', hasChildren: false, level: 2 },
  { id: 'l2_parent_beta', match: 'level two parent beta', hasChildren: true, level: 2 },
  { id: 'l3_leaf_beta', match: 'level three leaf beta', hasChildren: false, level: 3 },
  { id: 'l2_target_parent', match: 'level two target parent', hasChildren: true, level: 2 },
  { id: 'l3_parent_gamma', match: 'level three parent gamma', hasChildren: true, level: 3 },
  { id: 'l4_leaf_gamma', match: 'level four leaf gamma', hasChildren: false, level: 4 },
  { id: 'l3_leaf_target', match: 'level three leaf target', hasChildren: false, level: 3 },
  { id: 'l1_leaf_plain', match: 'level one leaf plain', hasChildren: false, level: 1 },
  { id: 'l1_parent_delta', match: 'level one parent delta', hasChildren: true, level: 1 },
  { id: 'l2_link_line', match: 'level two with', hasChildren: false, level: 2 },
  { id: 'l2_tag_line', match: 'pill', hasChildren: false, level: 2 },
  { id: 'l2_mark_line', match: 'inside', hasChildren: false, level: 2 },
  { id: 'l2_parent_epsilon', match: 'level two parent epsilon', hasChildren: true, level: 2 },
  { id: 'l3_leaf_epsilon', match: 'level three leaf epsilon', hasChildren: false, level: 3 },
]

interface BoxStats {
  maxCh: number
  maxR: number
  maxG: number
  maxB: number
  minCh: number
  minLuma: number
  maxLuma: number
  width: number
  height: number
}

interface SnapshotReport {
  dimAttr: string | null
  hlSize: number
  lines: Record<string, BoxStats>
  link: BoxStats
  marks: Record<string, { box: BoxStats; text: BoxStats; dimAttr: string | null }>
  markers: Record<string, BoxStats>
}

async function cleanup() {
  const db = firestore()
  const docs = (await db.collection('items').where('user', '==', USER.uid).get()).docs
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch()
    for (const doc of docs.slice(i, i + 400)) batch.delete(doc.ref)
    await batch.commit()
  }
  await db.collection('users').doc(USER.uid).delete()
}

async function measureShot(page: Page, pngBuf: Buffer): Promise<SnapshotReport> {
  const b64 = pngBuf.toString('base64')
  return page.evaluate(
    async ([imgB64, specs]) => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + imgB64
      await img.decode()
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height })
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      const data = ctx.getImageData(0, 0, img.width, img.height).data
      const sx = img.width / window.innerWidth
      const sy = img.height / window.innerHeight

      const sampleRect = (rect: { left: number; top: number; right: number; bottom: number }) => {
        const x0 = Math.max(0, Math.floor(rect.left * sx))
        const x1 = Math.min(img.width, Math.ceil(rect.right * sx))
        const y0 = Math.max(0, Math.floor(rect.top * sy))
        const y1 = Math.min(img.height, Math.ceil(rect.bottom * sy))
        let maxCh = 0
        let maxR = 0
        let maxG = 0
        let maxB = 0
        let minCh = 255
        let minLuma = 255
        let maxLuma = 0
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * img.width + x) * 4
            const r = data[idx]!
            const g = data[idx + 1]!
            const b = data[idx + 2]!
            const hi = Math.max(r, g, b)
            const lo = Math.min(r, g, b)
            const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
            if (hi > maxCh) maxCh = hi
            if (r > maxR) maxR = r
            if (g > maxG) maxG = g
            if (b > maxB) maxB = b
            if (lo < minCh) minCh = lo
            if (luma < minLuma) minLuma = luma
            if (luma > maxLuma) maxLuma = luma
          }
        }
        return {
          maxCh,
          maxR,
          maxG,
          maxB,
          minCh,
          minLuma: Math.round(minLuma),
          maxLuma: Math.round(maxLuma),
          width: Math.max(0, x1 - x0),
          height: Math.max(0, y1 - y0),
        }
      }

      const root =
        document.querySelector('.column:not(.hidden) .container.target .item > .content') ??
        document.querySelector('.container.target .item > .content')
      if (!root) throw new Error('target content root not found')

      const textNodes: Text[] = []
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (/\S/.test(n.nodeValue ?? '')) textNodes.push(n as Text)
      }

      const rangeBox = (tn: Text) => {
        const s = tn.nodeValue ?? ''
        const start = s.search(/\S/)
        const end = s.trimEnd().length
        const r = document.createRange()
        r.setStart(tn, start)
        r.setEnd(tn, end)
        return r.getBoundingClientRect()
      }

      const findPlainText = (needle: string) => {
        const matches = textNodes.filter(tn => {
          if (tn.parentElement?.closest('mark, a')) return false
          return (tn.nodeValue ?? '').trim() === needle
        })
        if (matches.length === 1) return matches[0]!
        // Fallback for `level two with` which appears before link, tag, and mark: pick the one whose nextSibling is <a>
        const beforeLink = matches.find(tn => tn.nextSibling instanceof HTMLElement && tn.nextSibling.tagName === 'A')
        if (needle === 'level two with' && beforeLink) return beforeLink
        throw new Error(`expected unique plain text node for "${needle}", got ${matches.length}`)
      }

      const lines: Record<string, BoxStats> = {}
      const markers: Record<string, BoxStats> = {}
      for (const spec of specs) {
        const tn = findPlainText(spec.match)
        const box = rangeBox(tn)
        lines[spec.id] = sampleRect(box)
        if (spec.level > 0) {
          const li = tn.parentElement?.closest('li')
          if (li) {
            const firstTn = textNodes.find(t => li.contains(t) && t.parentElement?.closest('li') === li)
            const tb = firstTn ? rangeBox(firstTn) : box
            markers[spec.id] = sampleRect({ left: tb.left - 18, right: tb.left - 3, top: tb.top, bottom: tb.bottom })
          }
        }
      }

      const aEl = root.querySelector('a')
      if (!aEl) throw new Error('expected <a> link in item')
      const linkText = textNodes.find(tn => aEl.contains(tn))
      if (!linkText) throw new Error('expected text inside <a>')
      const link = sampleRect(rangeBox(linkText))

      const markEls: [string, HTMLElement | null][] = [
        ['label', root.querySelector('mark.label')],
        ['tag', root.querySelector('mark[title="#ll_tag"]')],
        ['inline_mark', [...root.querySelectorAll<HTMLElement>('mark')].find(m => (m.textContent ?? '').trim() === 'marked phrase') ?? null],
      ]
      const marks: Record<string, { box: BoxStats; text: BoxStats; dimAttr: string | null }> = {}
      for (const [name, el] of markEls) {
        if (!el) throw new Error(`expected mark "${name}"`)
        const mTn = textNodes.find(tn => el.contains(tn))
        if (!mTn) throw new Error(`expected text inside mark "${name}"`)
        const tb = rangeBox(mTn)
        const mb = el.getBoundingClientRect()
        marks[name] = {
          box: sampleRect({ left: mb.left + 1, right: mb.right - 1, top: mb.top + 1, bottom: mb.bottom - 1 }),
          text: sampleRect(tb),
          dimAttr: el.getAttribute('data-todoer-line-dim-mark'),
        }
      }

      const hl = typeof CSS !== 'undefined' && CSS?.highlights ? CSS.highlights.get('todoer-line') : null
      return {
        dimAttr: root.getAttribute('data-todoer-line-dim'),
        hlSize: hl ? hl.size : 0,
        lines,
        link,
        marks,
        markers,
      }
    },
    [b64, LINE_SPECS] as const,
  )
}

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('lit line dims every non-lit line (bullets with and without sub-bullets), links, marks, and markers in Chromium and WebKit, and switches cleanly without reload', async ({
  browser,
  browserName,
}) => {
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: PHONE_UA,
  })
  const pageErrors: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  let reloading = false
  const isWebKitReloadAbort = (err: Error) =>
    browserName === 'webkit' &&
    reloading &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)

  const attachListeners = (p: Page) => {
    p.on('dialog', dialog => void (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()))
    p.on('pageerror', err => {
      if (!isWebKitReloadAbort(err)) pageErrors.push(err.message)
    })
  }

  await context.addInitScript(
    ([tok, secret]) => {
      localStorage.setItem('mindpage_github_token', tok)
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
    },
    [FAKE_GITHUB_TOKEN, SECRET] as const,
  )

  const receiver = await context.newPage()
  attachListeners(receiver)

  try {
    expect(await interceptMindItems(receiver), 'mind.items local checkout required').toBe(true)
    reloading = true
    try {
      await loadUser(receiver, USER)
      await waitForApp(receiver)
    } finally {
      reloading = false
    }

    expect(await install(receiver, 'todoer'), '/_install todoer').toBeNull()
    await receiver.evaluate(
      ([tagText, mapText]) => {
        window._create(tagText)
        window._create(mapText)
      },
      ['#ll_tag\nExisting tag target', MAP_LINES.join('\n')] as const,
    )
    await waitWritesSettled(receiver, '#ll_tag')
    await waitWritesSettled(receiver, '#ll_map')
    await expect
      .poll(() => receiver.evaluate(() => window.__items.every(i => Boolean(i.savedId) && !i.saving)), {
        message: 'installed and test items saved',
        timeout: 60_000,
      })
      .toBe(true)

    reloading = true
    try {
      await receiver.reload()
      await waitForApp(receiver)
    } finally {
      reloading = false
    }

    const sender = await context.newPage()
    attachListeners(sender)
    expect(await interceptMindItems(sender), 'mind.items local checkout on sender').toBe(true)
    await sender.goto(receiver.url().replace(/[?#].*$/, ''))
    await waitForApp(sender)

    await expect
      .poll(() => sender.evaluate(() => (window as any)._todoer_windows?.peers?.size ?? 0), {
        message: 'sender discovers receiver over BroadcastChannel',
        timeout: 15_000,
      })
      .toBe(1)
    await sender.evaluate(() => (window as any)._todoer_windows.toggle())
    await expect
      .poll(() => sender.evaluate(() => Boolean((window as any)._todoer_windows?.linked?.())), {
        message: 'sender linked with receiver',
        timeout: 10_000,
      })
      .toBe(true)
    await expect
      .poll(() => receiver.evaluate(() => Boolean((window as any)._todoer_windows?.linked?.())), {
        message: 'receiver linked with sender',
        timeout: 10_000,
      })
      .toBe(true)

    // Keep receiver in front so rAF / paint run promptly while sender posts over BroadcastChannel.
    await receiver.bringToFront()
    await settled(receiver)

    // Baseline: open #ll_map without lighting a line via real linked-window show()
    expect(
      await sender.evaluate(() => (window as any)._todoer_windows.show('#ll_map')),
      'linked show(#ll_map) without line acknowledged',
    ).toBe(true)
    await expect
      .poll(
        () =>
          receiver.evaluate(() => {
            const t = document.querySelector('.column:not(.hidden) .container.target')
            return t ? window._item(t.getAttribute('data-item-id')!, true)?.name ?? null : null
          }),
        { timeout: 10_000 },
      )
      .toBe('#ll_map')
    await settled(receiver)

    mkdirSync(SHOTS_DIR, { recursive: true })
    const basePng = await receiver.screenshot({ animations: 'disabled' })
    writeFileSync(resolve(SHOTS_DIR, `line_light_base_${browserName}.png`), basePng)
    const baseReport = await measureShot(receiver, basePng)

    const waitLitLine = async (expectedStart: string) => {
      await expect
        .poll(
          () =>
            receiver.evaluate(() => {
              const root =
                document.querySelector('.column:not(.hidden) .container.target .item > .content') ??
                document.querySelector('.container.target .item > .content')
              const hl = typeof CSS !== 'undefined' && CSS?.highlights ? CSS.highlights.get('todoer-line') : null
              const before = hl ? ([...hl][0] as Range | undefined) : undefined
              const nextNode = before?.endContainer?.childNodes?.[before.endOffset]
              return [root?.getAttribute('data-todoer-line-dim') ?? null, (nextNode?.nodeValue ?? '').trim()]
            }),
          { message: `${browserName}: highlight settled on "${expectedStart}"`, timeout: 10_000 },
        )
        .toEqual(['', expectedStart])
      await settled(receiver)
    }

    // Selection 1: light the second-level bullet that has sub-bullets through the real BroadcastChannel receiver path
    expect(
      await sender.evaluate(line => (window as any)._todoer_windows.show('#ll_map', line), TARGET_1),
      'linked show(#ll_map, TARGET_1) acknowledged',
    ).toBe(true)
    await waitLitLine('level two target parent')

    const lit1Png = await receiver.screenshot({ animations: 'disabled' })
    writeFileSync(resolve(SHOTS_DIR, `line_light_lit1_${browserName}.png`), lit1Png)
    const lit1Report = await measureShot(receiver, lit1Png)

    // Selection 2 without reload: switch from a parent bullet to a leaf bullet
    expect(
      await sender.evaluate(line => (window as any)._todoer_windows.show('#ll_map', line), TARGET_2),
      'linked show(#ll_map, TARGET_2) acknowledged',
    ).toBe(true)
    await waitLitLine('level two leaf alpha')

    const lit2Png = await receiver.screenshot({ animations: 'disabled' })
    writeFileSync(resolve(SHOTS_DIR, `line_light_lit2_${browserName}.png`), lit2Png)
    const lit2Report = await measureShot(receiver, lit2Png)

    // Selection 3 without reload: switch from a leaf bullet to another parent bullet
    expect(
      await sender.evaluate(line => (window as any)._todoer_windows.show('#ll_map', line), TARGET_3),
      'linked show(#ll_map, TARGET_3) acknowledged',
    ).toBe(true)
    await waitLitLine('level two parent beta')

    const lit3Png = await receiver.screenshot({ animations: 'disabled' })
    writeFileSync(resolve(SHOTS_DIR, `line_light_lit3_${browserName}.png`), lit3Png)
    const lit3Report = await measureShot(receiver, lit3Png)

    if (process.env.LINE_LIGHT_LOG === '1') {
      console.log(`LINE_LIGHT_REPORT_${browserName.toUpperCase()}=${JSON.stringify({ baseReport, lit1Report, lit2Report, lit3Report }, null, 2)}`)
    }

    // Baseline sanity: every line bright, link bright blue, marks bright with dark text, markers visible
    for (const spec of LINE_SPECS) {
      expect(baseReport.lines[spec.id]!.maxCh, `${browserName} baseline ${spec.id} bright`).toBeGreaterThanOrEqual(170)
    }
    expect(baseReport.link.maxB, `${browserName} baseline link bright`).toBeGreaterThanOrEqual(190)
    expect(baseReport.marks.label!.box.maxCh, `${browserName} baseline label bright`).toBeGreaterThanOrEqual(170)
    expect(baseReport.marks.tag!.box.maxCh, `${browserName} baseline tag bright`).toBeGreaterThanOrEqual(130)
    expect(baseReport.marks.inline_mark!.box.maxCh, `${browserName} baseline inline mark bright`).toBeGreaterThanOrEqual(130)

    // Selection 1: ONLY l2_target_parent stays bright; every other line (including every bullet with sub-bullets) dims
    expect(lit1Report.dimAttr, `${browserName} lit1 dim attr`).toBe('')
    expect(lit1Report.hlSize, `${browserName} lit1 highlight non-empty`).toBeGreaterThan(0)
    for (const spec of LINE_SPECS) {
      const val = lit1Report.lines[spec.id]!.maxCh
      if (spec.id === 'l2_target_parent') {
        expect(val, `${browserName} lit1 ${spec.id} stays bright`).toBeGreaterThanOrEqual(170)
      } else {
        expect(val, `${browserName} lit1 ${spec.id} (L${spec.level}, hasChildren=${spec.hasChildren}) dimmed`).toBeLessThanOrEqual(DIM_LINE_MAX)
        expect(val, `${browserName} lit1 ${spec.id} (L${spec.level}, hasChildren=${spec.hasChildren}) dimmed to a half, not a quarter`).toBeGreaterThanOrEqual(DIM_LINE_MIN)
      }
    }
    // Link dimmed
    expect(lit1Report.link.maxB, `${browserName} lit1 link dimmed`).toBeLessThanOrEqual(150)
    expect(lit1Report.link.maxB, `${browserName} lit1 link dimmed to a half, not a quarter`).toBeGreaterThanOrEqual(105)
    // Marks dimmed as a whole (opacity 0.5: a pill reads about half its baseline) with dark text inside
    for (const name of ['label', 'tag', 'inline_mark'] as const) {
      const m = lit1Report.marks[name]!
      expect(m.dimAttr, `${browserName} lit1 mark ${name} has dim-mark attr`).toBe('')
      const half = baseReport.marks[name]!.box.maxCh / 2
      expect(m.box.maxCh, `${browserName} lit1 mark ${name} pill dimmed`).toBeLessThanOrEqual(half + 25)
      expect(m.box.maxCh, `${browserName} lit1 mark ${name} pill dimmed to a half, not a quarter`).toBeGreaterThanOrEqual(half - 15)
      expect(m.text.minCh, `${browserName} lit1 mark ${name} text stays dark`).toBeLessThanOrEqual(25)
    }
    // List markers dimmed
    for (const id of ['l1_parent_alpha', 'l2_leaf_alpha', 'l2_target_parent', 'l3_leaf_target', 'l1_leaf_plain'] as const) {
      expect(baseReport.markers[id]!.maxCh, `${browserName} baseline marker ${id} visible`).toBeGreaterThanOrEqual(110)
      expect(lit1Report.markers[id]!.maxCh, `${browserName} lit1 marker ${id} dimmed`).toBeLessThanOrEqual(128)
      expect(lit1Report.markers[id]!.maxCh, `${browserName} lit1 marker ${id} dimmed to a half, not a quarter`).toBeGreaterThanOrEqual(DIM_LINE_MIN)
    }

    // Selection 2 without reload (parent -> leaf): l2_leaf_alpha is now bright, l2_target_parent and all others dimmed
    for (const spec of LINE_SPECS) {
      const val = lit2Report.lines[spec.id]!.maxCh
      if (spec.id === 'l2_leaf_alpha') {
        expect(val, `${browserName} lit2 ${spec.id} now bright`).toBeGreaterThanOrEqual(170)
      } else {
        expect(val, `${browserName} lit2 ${spec.id} dimmed after switch`).toBeLessThanOrEqual(DIM_LINE_MAX)
        expect(val, `${browserName} lit2 ${spec.id} dimmed after switch to a half, not a quarter`).toBeGreaterThanOrEqual(DIM_LINE_MIN)
      }
    }

    // Selection 3 without reload (leaf -> parent): l2_parent_beta is now bright, l2_leaf_alpha and all others dimmed
    for (const spec of LINE_SPECS) {
      const val = lit3Report.lines[spec.id]!.maxCh
      if (spec.id === 'l2_parent_beta') {
        expect(val, `${browserName} lit3 ${spec.id} now bright`).toBeGreaterThanOrEqual(170)
      } else {
        expect(val, `${browserName} lit3 ${spec.id} dimmed after switch`).toBeLessThanOrEqual(DIM_LINE_MAX)
        expect(val, `${browserName} lit3 ${spec.id} dimmed after switch to a half, not a quarter`).toBeGreaterThanOrEqual(DIM_LINE_MIN)
      }
    }

    // A tap on the lit item's text takes the light away and opens no editor; the same selection sent
    // again lights the line again; a tap on an unlit item edits as before (the owner, 2026-12-19)
    const lightState = () =>
      receiver.evaluate(() => {
        const t = document.querySelector('.column:not(.hidden) .container.target') ?? document.querySelector('.container.target')
        const root = t?.querySelector('.item > .content')
        return [
          root?.getAttribute('data-todoer-line-dim') ?? null,
          root?.hasAttribute('_clickable') ?? null,
          document.querySelectorAll('.container.editing').length,
          CSS.highlights.has('todoer-line'),
        ]
      })
    const plainLine = receiver.locator('.container.target .item > .content').getByText('level one leaf plain')
    expect(await lightState(), `${browserName} lit before the tap`).toEqual(['', true, 0, true])
    await plainLine.click()
    await settled(receiver)
    expect(await lightState(), `${browserName} first tap: the light is gone and no editor opened`).toEqual([null, false, 0, false])
    expect(
      await sender.evaluate(line => (window as any)._todoer_windows.show('#ll_map', line), TARGET_3),
      'linked show(#ll_map, TARGET_3) acknowledged again after the tap',
    ).toBe(true)
    await waitLitLine('level two parent beta')
    await plainLine.tap() // a touch this time; the first clear above was a mouse click
    await settled(receiver)
    expect(await lightState(), `${browserName} tap after the second light: gone again, no editor`).toEqual([null, false, 0, false])
    await plainLine.click()
    await expect(receiver.locator('.container.editing'), `${browserName} the next tap edits as before`).toBeVisible()

    expect(pageErrors, `${browserName}: no pageerrors`).toEqual([])
  } finally {
    await context.close()
  }
})
