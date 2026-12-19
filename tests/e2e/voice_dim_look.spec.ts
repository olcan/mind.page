// Cross-engine (Chromium + WebKit) pixel check for voice reading dimming (`talker.js`).
// Drives real summarized (hard, 25%) and direct (soft, 50%) readings through #talker's own UI
// path over an inert reply containing a first paragraph, bullets with and without sub-bullets
// down to level 4, a quoted paragraph inside a bullet, a link, a tag link, a tag pill <mark>,
// and an inline search mark. Verifies two-sided pixel brightness bounds while a passage is read,
// after moving to other passages (including a quoted <p> and a multi-bullet span), and after Stop,
// in both Chromium (regular gate) and WebKit (`E2E_WEBKIT=1`).
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { encodeInert } from '../../src/inert.js'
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

const USER: TestUser = {
  uid: 'voice_dim_look_e2e',
  displayName: 'Voice Dim Look Test',
  email: 'voice_dim_look@e2e.test',
}
const SECRET = secretFor(USER, 'voice dim look phrase')
const FAKE_XAI_KEY = 'e2e-fake-xai-key'
const FAKE_GEMINI_KEY = 'e2e-fake-gemini-key'
// iPhone Safari UA (triggers isIOS() alongside hasTouch: true in both engines, matching line_light_look.spec.ts)
const PHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1'
const VIEWPORT = { width: 420, height: 912 }

const SHOTS_DIR =
  process.env.VOICE_DIM_SHOTS ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../tmp/gates')

const BODY_LINES = [
  'first line with words.',
  '',
  '- level one parent alpha.',
  '    - level two leaf alpha.',
  '    - level two parent beta.',
  '        - level three leaf beta.',
  '    - level two target parent.',
  '        - level three parent gamma.',
  '            - level four leaf gamma.',
  '        - level three leaf target.',
  '- level one leaf plain.',
  '- level one parent delta.',
  '    - level two with [example link](https://example.com/doc).',
  '    - level two with #vd_tag link and #/child pill.',
  '    - level two with marked phrase inside.',
  '    - level two parent epsilon.',
  '        > quoted child paragraph.',
] as const

// Brightest channel bounds over .vault-result dark background:
// undimmed ~221; hard dim (25%) ~76-77; soft dim (50%) ~125-126; dark bg ~25.
// Two-sided bounds reject both missing ink/background and the wrong dimming strength.
const BRIGHT_MIN = 180
const HARD_DIM_MIN = 60
const HARD_DIM_MAX = 95
const SOFT_DIM_MIN = 108
const SOFT_DIM_MAX = 145

interface LineSpec {
  id: string
  match: string
  hasChildren: boolean
  level: number
}

const LINE_SPECS: readonly LineSpec[] = [
  { id: 'first_words', match: 'first line with words.', hasChildren: false, level: 0 },
  { id: 'l1_parent_alpha', match: 'level one parent alpha.', hasChildren: true, level: 1 },
  { id: 'l2_leaf_alpha', match: 'level two leaf alpha.', hasChildren: false, level: 2 },
  { id: 'l2_parent_beta', match: 'level two parent beta.', hasChildren: true, level: 2 },
  { id: 'l3_leaf_beta', match: 'level three leaf beta.', hasChildren: false, level: 3 },
  { id: 'l2_target_parent', match: 'level two target parent.', hasChildren: true, level: 2 },
  { id: 'l3_parent_gamma', match: 'level three parent gamma.', hasChildren: true, level: 3 },
  { id: 'l4_leaf_gamma', match: 'level four leaf gamma.', hasChildren: false, level: 4 },
  { id: 'l3_leaf_target', match: 'level three leaf target.', hasChildren: false, level: 3 },
  { id: 'l1_leaf_plain', match: 'level one leaf plain.', hasChildren: false, level: 1 },
  { id: 'l1_parent_delta', match: 'level one parent delta.', hasChildren: true, level: 1 },
  { id: 'l2_link_line', match: 'level two with', hasChildren: false, level: 2 },
  { id: 'l2_tag_line', match: 'pill.', hasChildren: false, level: 2 },
  { id: 'l2_mark_line', match: 'phrase inside.', hasChildren: false, level: 2 },
  { id: 'l2_parent_epsilon', match: 'level two parent epsilon.', hasChildren: true, level: 2 },
  { id: 'quoted_para', match: 'quoted child paragraph.', hasChildren: false, level: 3 },
]

interface BoxStats {
  maxCh: number
  maxR: number
  maxG: number
  maxB: number
  minCh: number
  top: number
  bottom: number
  width: number
  height: number
}

interface SnapshotReport {
  headerBottom: number
  bottomBound: number
  dimAttr: string | null
  hlSize: number
  litCount: number
  lines: Record<string, BoxStats>
  link: BoxStats
  tagLink: BoxStats
  tagMark: { box: BoxStats; text: BoxStats; dimAttr: string | null }
  searchMark: { box: BoxStats; text: BoxStats; dimAttr: string | null }
  markers: Record<string, BoxStats>
}

function makeSilentMp3Base64(frames = 960): string {
  const frame = new Uint8Array(104)
  frame[0] = 0xff
  frame[1] = 0xfb
  frame[2] = 0x10
  frame[3] = 0xc4
  const buf = new Uint8Array(frame.length * frames)
  for (let i = 0; i < frames; i++) buf.set(frame, i * frame.length)
  return Buffer.from(buf).toString('base64')
}

function makeCharTimings(spoken: string, duration = 25.0) {
  const chars = Array.from(spoken)
  const step = chars.length ? duration / chars.length : 0
  const times = chars.map((_, i) => [
    Math.round(i * step * 1000) / 1000,
    Math.round((i + 1) * step * 1000) / 1000,
  ])
  return { graph_chars: chars, graph_times: times, duration }
}

async function cleanup() {
  const db = firestore()
  for (const col of ['items', 'history']) {
    const snap = await db.collection(col).where('user', '==', USER.uid).get()
    for (let i = 0; i < snap.docs.length; i += 400) {
      const batch = db.batch()
      for (const doc of snap.docs.slice(i, i + 400)) batch.delete(doc.ref)
      await batch.commit()
    }
  }
  await db.collection('users').doc(USER.uid).delete()
}

async function measureShot(page: Page, pngBuf: Buffer, itemId: string, hlName: string): Promise<SnapshotReport> {
  const b64 = pngBuf.toString('base64')
  return page.evaluate(
    async ([imgB64, specs, id, hlKey]) => {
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
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * img.width + x) * 4
            const r = data[idx]!
            const g = data[idx + 1]!
            const b = data[idx + 2]!
            const hi = Math.max(r, g, b)
            const lo = Math.min(r, g, b)
            if (hi > maxCh) maxCh = hi
            if (r > maxR) maxR = r
            if (g > maxG) maxG = g
            if (b > maxB) maxB = b
            if (lo < minCh) minCh = lo
          }
        }
        return {
          maxCh,
          maxR,
          maxG,
          maxB,
          minCh,
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          width: Math.max(0, x1 - x0),
          height: Math.max(0, y1 - y0),
        }
      }

      const root = document.querySelector(`.column:not(.hidden) #item-${id} .vault-result > .inert-markdown`)
      if (!root) throw new Error(`inert-markdown root not found for ${id}`)

      const header = document.querySelector('.header') as HTMLElement | null
      const headerBottom = header ? Math.max(0, Math.round(header.getBoundingClientRect().bottom)) : 0
      const panel = document.querySelector('.talker-panel') as HTMLElement | null
      const kb = document.querySelector('.key-buttons-bg-pane, .key-buttons-bg-floor, .key-buttons') as HTMLElement | null
      const pTop = panel && !panel.hidden ? Math.round(panel.getBoundingClientRect().top) : window.innerHeight
      const kbTop = kb && !kb.hidden && kb.getBoundingClientRect().height > 0 ? Math.round(kb.getBoundingClientRect().top) : window.innerHeight
      const bottomBound = Math.min(pTop, kbTop)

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
          if (tn.parentElement?.closest('mark, a, code, span.highlight')) return false
          return (tn.nodeValue ?? '').trim() === needle
        })
        if (matches.length === 1) return matches[0]!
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
        if (spec.level > 0 && spec.id !== 'quoted_para') {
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

      const tagLinkEl = root.querySelector('code.tag-link')
      if (!tagLinkEl) throw new Error('expected code.tag-link in item')
      const tagLinkText = textNodes.find(tn => tagLinkEl.contains(tn))
      if (!tagLinkText) throw new Error('expected text inside code.tag-link')
      const tagLink = sampleRect(rangeBox(tagLinkText))

      const sampleMark = (el: HTMLElement | null, name: string) => {
        if (!el) throw new Error(`expected ${name}`)
        const mTn = textNodes.find(tn => el.contains(tn))
        if (!mTn) throw new Error(`expected text inside ${name}`)
        const mb = el.getBoundingClientRect()
        const tb = rangeBox(mTn)
        const inter = {
          left: Math.max(mb.left + 1, tb.left),
          right: Math.min(mb.right - 1, tb.right),
          top: Math.max(mb.top + 1, tb.top),
          bottom: Math.min(mb.bottom - 1, tb.bottom),
        }
        return {
          box: sampleRect({ left: mb.left + 1, right: mb.right - 1, top: mb.top + 1, bottom: mb.bottom - 1 }),
          text: sampleRect(inter),
          dimAttr: el.getAttribute('data-talker-voice-dim-mark'),
        }
      }

      const tagMark = sampleMark(root.querySelector('mark[data-tag]') as HTMLElement | null, 'mark[data-tag]')
      const searchMark = sampleMark(root.querySelector('span.highlight') as HTMLElement | null, 'span.highlight')

      const hl = typeof CSS !== 'undefined' && CSS?.highlights ? CSS.highlights.get(hlKey) : null
      return {
        headerBottom,
        bottomBound,
        dimAttr: root.getAttribute('data-talker-voice-dim'),
        hlSize: hl ? hl.size : 0,
        litCount: root.querySelectorAll('[data-talker-voice-lit]').length,
        lines,
        link,
        tagLink,
        tagMark,
        searchMark,
        markers,
      }
    },
    [b64, LINE_SPECS, itemId, hlName] as const,
  )
}

function assertVisibleBoxes(report: SnapshotReport, label: string) {
  for (const spec of LINE_SPECS) {
    const b = report.lines[spec.id]!
    expect(b.width, `${label} ${spec.id} non-empty width`).toBeGreaterThan(0)
    expect(b.height, `${label} ${spec.id} non-empty height`).toBeGreaterThan(0)
    expect(b.top, `${label} ${spec.id} below header`).toBeGreaterThanOrEqual(report.headerBottom)
    expect(b.bottom, `${label} ${spec.id} above bottom chrome`).toBeLessThanOrEqual(report.bottomBound)
  }
}

function assertDimSnapshot(
  report: SnapshotReport,
  litIds: readonly string[],
  mode: 'hard' | 'soft',
  label: string,
) {
  assertVisibleBoxes(report, label)
  const litSet = new Set(litIds)
  const dimMin = mode === 'hard' ? HARD_DIM_MIN : SOFT_DIM_MIN
  const dimMax = mode === 'hard' ? HARD_DIM_MAX : SOFT_DIM_MAX
  expect(report.dimAttr, `${label} dim attr`).toBe(mode)
  expect(report.hlSize, `${label} highlight non-empty`).toBeGreaterThan(0)
  for (const spec of LINE_SPECS) {
    const val = report.lines[spec.id]!.maxCh
    if (litSet.has(spec.id)) {
      expect(val, `${label} ${spec.id} stays bright`).toBeGreaterThanOrEqual(BRIGHT_MIN)
    } else {
      expect(val, `${label} ${spec.id} (L${spec.level}, hasChildren=${spec.hasChildren}) dimmed`).toBeLessThanOrEqual(dimMax)
      expect(val, `${label} ${spec.id} (L${spec.level}, hasChildren=${spec.hasChildren}) not missing or wrong strength`).toBeGreaterThanOrEqual(dimMin)
    }
  }
  const [linkMin, linkMax] = mode === 'hard' ? [75, 115] : [120, 165]
  const [tlMin, tlMax] = mode === 'hard' ? [90, 130] : [135, 180]
  const [tmMin, tmMax] = mode === 'hard' ? [45, 78] : [72, 112]
  const [smMin, smMax] = mode === 'hard' ? [42, 75] : [68, 106]
  expect(report.link.maxB, `${label} link dimmed upper`).toBeLessThanOrEqual(linkMax)
  expect(report.link.maxB, `${label} link dimmed lower`).toBeGreaterThanOrEqual(linkMin)
  expect(report.tagLink.maxB, `${label} tag-link dimmed upper`).toBeLessThanOrEqual(tlMax)
  expect(report.tagLink.maxB, `${label} tag-link dimmed lower`).toBeGreaterThanOrEqual(tlMin)
  expect(report.tagMark.dimAttr, `${label} tag mark dim-mark attr`).toBe('')
  expect(report.tagMark.box.maxCh, `${label} tag mark pill upper`).toBeLessThanOrEqual(tmMax)
  expect(report.tagMark.box.maxCh, `${label} tag mark pill lower`).toBeGreaterThanOrEqual(tmMin)
  expect(report.tagMark.text.minCh, `${label} tag mark text stays dark`).toBeLessThanOrEqual(35)
  expect(report.searchMark.dimAttr, `${label} search mark dim-mark attr`).toBe('')
  expect(report.searchMark.box.maxCh, `${label} search mark pill upper`).toBeLessThanOrEqual(smMax)
  expect(report.searchMark.box.maxCh, `${label} search mark pill lower`).toBeGreaterThanOrEqual(smMin)
  expect(report.searchMark.text.minCh, `${label} search mark text stays dark`).toBeLessThanOrEqual(35)
  for (const id of ['l1_parent_alpha', 'l2_leaf_alpha', 'l2_target_parent', 'l3_leaf_target', 'l1_leaf_plain'] as const) {
    expect(report.markers[id]!.maxCh, `${label} marker ${id} dimmed upper`).toBeLessThanOrEqual(dimMax)
    expect(report.markers[id]!.maxCh, `${label} marker ${id} dimmed lower`).toBeGreaterThanOrEqual(dimMin)
  }
}

function assertUndimmedSnapshot(report: SnapshotReport, label: string) {
  assertVisibleBoxes(report, label)
  expect(report.dimAttr, `${label} no dim attr`).toBeNull()
  expect(report.hlSize, `${label} highlight empty`).toBe(0)
  expect(report.litCount, `${label} no lit attr left`).toBe(0)
  for (const spec of LINE_SPECS) {
    expect(report.lines[spec.id]!.maxCh, `${label} ${spec.id} bright`).toBeGreaterThanOrEqual(BRIGHT_MIN)
  }
  expect(report.link.maxB, `${label} link bright`).toBeGreaterThanOrEqual(200)
  expect(report.tagLink.maxB, `${label} tag-link bright`).toBeGreaterThanOrEqual(220)
  expect(report.tagMark.dimAttr, `${label} tag mark unmarked`).toBeNull()
  expect(report.tagMark.box.maxCh, `${label} tag mark bright`).toBeGreaterThanOrEqual(130)
  expect(report.searchMark.dimAttr, `${label} search mark unmarked`).toBeNull()
  expect(report.searchMark.box.maxCh, `${label} search mark bright`).toBeGreaterThanOrEqual(120)
}

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('voice reading dims every non-lit line (including parent bullets with sub-bullets), moves cleanly across passages, and clears on stop in Chromium and WebKit (hard and soft)', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000)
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

  await context.addInitScript(
    ([tok, secret]) => {
      localStorage.setItem('mindpage_github_token', tok)
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
      const origPlay = HTMLMediaElement.prototype.play
      const log: string[] = []
      ;(window as unknown as { __playLog: string[] }).__playLog = log
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        const src = (this.src || '').slice(0, 30)
        const p = origPlay.call(this)
        if (p && typeof p.then === 'function') {
          p.then(
            () => log.push('ok:' + src),
            err => log.push('err:' + src + ':' + String(err)),
          )
        }
        return p
      }
    },
    [FAKE_GITHUB_TOKEN, SECRET] as const,
  )

  const page = await context.newPage()
  page.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('pageerror', err => {
    if (!isWebKitReloadAbort(err)) pageErrors.push(err.message)
  })

  try {
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)

    const mp3Base64 = makeSilentMp3Base64(960)
    await page.route('https://generativelanguage.googleapis.com/v1beta/models/*', async route => {
      const script = [
        'SHOW: level two target parent.',
        'Target parent bullet is read first.',
        'SHOW: quoted child paragraph.',
        'Quoted paragraph inside epsilon bullet is read second.',
        'SHOW: level two parent beta. ... level three leaf beta.',
        'Beta parent and child bullet are read together third.',
      ].join('\n')
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: script }] } }],
        }),
      })
    })
    await page.route('https://api.x.ai/v1/tts', async route => {
      const body = JSON.parse(route.request().postData() || '{}') as { text?: string }
      const spoken = String(body.text ?? '')
      const ts = makeCharTimings(spoken, 25.0)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          audio: mp3Base64,
          duration: ts.duration,
          audio_timestamps: { graph_chars: ts.graph_chars, graph_times: ts.graph_times },
        }),
      })
    })

    reloading = true
    try {
      await loadUser(page, USER)
      await waitForApp(page)
    } finally {
      reloading = false
    }

    expect(await install(page, 'chat/vault'), '/_install chat/vault').toBeNull()
    expect(await install(page, 'key_buttons'), '/_install key_buttons').toBeNull()
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(page, 'talker'), '/_install talker').toBeNull()
    await waitWritesSettled(page, '#chat/vault')
    await waitWritesSettled(page, '#key_buttons')
    await waitWritesSettled(page, '#todoer')
    await waitWritesSettled(page, '#talker')

    const bodyMd = BODY_LINES.join('\n')
    const plainText = [
      '#vd_plain #todo #_agent/vault',
      '<<user>> check the notes',
      "<<agent('vault/default · run cd34ef56 · $0.01 · 1s')>>",
      encodeInert(bodyMd),
    ].join('\n')
    const voiceText = [
      '#vd_voice #_agent/vault',
      '<<user>> [voice] summarize the notes',
      "<<agent('vault/default · run ab12cd34 · $0.01 · 1s')>>",
      encodeInert(bodyMd),
    ].join('\n')

    await page.evaluate(
      ([pText, vText]) => {
        window._create('#vd_tag\nExisting tag target', { command: false, edit: false, save: true })
        window._create('#vd_plain/child\nChild target plain', { command: false, edit: false, save: true })
        window._create('#vd_voice/child\nChild target voice', { command: false, edit: false, save: true })
        window._create(pText, { command: false, edit: false, save: true })
        window._create(vText, { command: false, edit: false, save: true })
      },
      [plainText, voiceText] as const,
    )
    for (const lbl of ['#vd_tag', '#vd_plain/child', '#vd_voice/child', '#vd_plain', '#vd_voice']) {
      await waitWritesSettled(page, lbl)
    }
    await expect
      .poll(() => page.evaluate(() => window.__items.every(i => Boolean(i.savedId) && !i.saving)), { timeout: 60_000 })
      .toBe(true)

    reloading = true
    try {
      await page.reload({ timeout: 60_000 })
      await waitForApp(page)
    } finally {
      reloading = false
    }

    const ids = await page.evaluate(
      ([xai, gem]) => {
        localStorage.setItem('mindpage_xai_api_key', xai)
        localStorage.setItem('mindpage_gemini_api_key', gem)
        return {
          plainId: window._item('#vd_plain', true)?.id ?? '',
          voiceId: window._item('#vd_voice', true)?.id ?? '',
        }
      },
      [FAKE_XAI_KEY, FAKE_GEMINI_KEY] as const,
    )
    expect(ids.plainId).toBeTruthy()
    expect(ids.voiceId).toBeTruthy()

    const tapLoc = async (loc: ReturnType<Page['locator']>) => {
      await expect(loc).toBeVisible({ timeout: 10_000 })
      const box = await loc.boundingBox()
      expect(box).not.toBeNull()
      await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2)
    }
    const waitStable = async (itemId: string) => {
      await page.evaluate(async id => {
        await document.fonts?.ready
        const scroller = document.body?.scrollHeight > document.body?.clientHeight + 1 ? document.body : document.scrollingElement
        const getState = () => {
          const r = document.querySelector(`.column:not(.hidden) #item-${id} .vault-result > .inert-markdown`)
          return `${Math.round(scroller?.scrollTop ?? 0)}:${Math.round(r?.getBoundingClientRect().top ?? -9999)}`
        }
        let prev = getState()
        let stableFrames = 0
        const deadline = performance.now() + 2500
        while (stableFrames < 10 && performance.now() < deadline) {
          await new Promise<void>(res => requestAnimationFrame(() => res()))
          const cur = getState()
          if (cur === prev) stableFrames++
          else {
            prev = cur
            stableFrames = 0
          }
        }
        const root = document.querySelector(`.column:not(.hidden) #item-${id} .vault-result > .inert-markdown`)
        const header = document.querySelector('.header') as HTMLElement | null
        if (root && scroller) {
          const hBot = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0
          const rRect = root.getBoundingClientRect()
          if (rRect.top < hBot + 8 || rRect.bottom > 800) {
            const wantTop = (header ? header.getBoundingClientRect().height : 0) + 24
            scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + rRect.top - wantTop), behavior: 'instant' as ScrollBehavior })
            for (let i = 0; i < 4; i++) await new Promise<void>(res => requestAnimationFrame(() => res()))
          }
        }
      }, itemId)
      await settled(page)
    }

    const pill = page.locator('[data-key-buttons="pill"]')
    const panel = page.locator('.talker-panel')
    const phase = panel.locator('.talker-phase')
    const playBtn = panel.getByRole('button', { name: 'Play', exact: true })
    const pauseBtn = panel.getByRole('button', { name: 'Pause', exact: true })
    const resumeBtn = panel.getByRole('button', { name: 'Resume', exact: true })
    const nextBtn = panel.getByRole('button', { name: 'Next', exact: true })
    const stopBtn = panel.getByRole('button', { name: 'Stop', exact: true })
    const closeBtn = panel.locator('.talker-head').getByRole('button', { name: 'Close', exact: true })

    mkdirSync(SHOTS_DIR, { recursive: true })
    const snap = async (tag: string, itemId: string, hlName: string) => {
      await waitStable(itemId)
      const geom = () =>
        page.evaluate(id => {
          const scroller = document.body?.scrollHeight > document.body?.clientHeight + 1 ? document.body : document.scrollingElement
          const r = document.querySelector(`.column:not(.hidden) #item-${id} .vault-result > .inert-markdown`)
          return [Math.round(scroller?.scrollTop ?? 0), Math.round(r?.getBoundingClientRect().top ?? -9999)]
        }, itemId)
      const before = await geom()
      const png = await page.screenshot({ animations: 'disabled' })
      const after = await geom()
      expect(after, `${browserName} ${tag} geometry stable across screenshot`).toEqual(before)
      writeFileSync(resolve(SHOTS_DIR, `voice_dim_${tag}_${browserName}.png`), png)
      return measureShot(page, png, itemId, hlName)
    }

    // --- 1. HARD DIM (25%, summarized reading on #vd_plain) ---
    await page.evaluate(() => {
      ;(window as unknown as { MindBox: { set: (q: string) => void } }).MindBox.set('#vd_plain marked')
    })
    await expect(page.locator(`.column:not(.hidden) #item-${ids.plainId} .vault-result > .inert-markdown span.highlight`)).toHaveCount(1, { timeout: 10_000 })
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _voice_ready?: () => boolean })._voice_ready?.() === true))
      .toBe(true)

    const hardBase = await snap('hard_base', ids.plainId, 'talker-voice-dim')
    assertUndimmedSnapshot(hardBase, `${browserName} hard baseline`)

    await tapLoc(pill)
    await expect(panel).toBeVisible()
    await tapLoc(playBtn)
    await expect(phase).toHaveText('Reading', { timeout: 15_000 })
    await expect
      .poll(
        () =>
          page.evaluate(id => {
            const md = document.querySelector(`.column:not(.hidden) #item-${id} .vault-result > .inert-markdown`)
            const hl = CSS.highlights?.get('talker-voice-dim')
            return [md?.getAttribute('data-talker-voice-dim') ?? null, hl ? hl.size : 0]
          }, ids.plainId),
        { timeout: 15_000 },
      )
      .toEqual(['hard', 2])
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __playLog: string[] }).__playLog.some(s => s.startsWith('ok:blob:'))), {
        timeout: 10_000,
      })
      .toBe(true)
    await tapLoc(pauseBtn)
    await expect(resumeBtn).toBeVisible()
    await tapLoc(pill)
    await expect(panel).toBeHidden()

    // Passage 1: parent bullet `level two target parent.`
    const hardLit1 = await snap('hard_lit1', ids.plainId, 'talker-voice-dim')
    assertDimSnapshot(hardLit1, ['l2_target_parent'], 'hard', `${browserName} hard cue 1 (parent bullet)`)

    // Move to Passage 2: `quoted child paragraph.` inside blockquote inside `level two parent epsilon.`
    await tapLoc(pill)
    await expect(panel).toBeVisible()
    await tapLoc(nextBtn)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const hl = CSS.highlights?.get('talker-voice-dim')
            return hl ? Array.from(hl).map(r => (r as Range).toString()).join('') : ''
          }),
        { timeout: 10_000 },
      )
      .toContain('level two target parent.')
    await tapLoc(pill)
    await expect(panel).toBeHidden()

    const hardLit2 = await snap('hard_lit2', ids.plainId, 'talker-voice-dim')
    assertDimSnapshot(hardLit2, ['quoted_para'], 'hard', `${browserName} hard cue 2 (quoted paragraph in bullet)`)

    // Move to Passage 3: multi-bullet span `level two parent beta.` + `level three leaf beta.`
    await tapLoc(pill)
    await expect(panel).toBeVisible()
    await tapLoc(nextBtn)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const hl = CSS.highlights?.get('talker-voice-dim')
            return hl ? Array.from(hl).map(r => (r as Range).toString()).join('') : ''
          }),
        { timeout: 10_000 },
      )
      .not.toContain('level two parent beta.')
    await tapLoc(pill)
    await expect(panel).toBeHidden()

    const hardLit3 = await snap('hard_lit3', ids.plainId, 'talker-voice-dim')
    assertDimSnapshot(hardLit3, ['l2_parent_beta', 'l3_leaf_beta'], 'hard', `${browserName} hard cue 3 (multi-bullet span)`)

    // Stop hard reading -> all dimming & lit attrs cleared, pixels return to bright
    await tapLoc(pill)
    await expect(panel).toBeVisible()
    await tapLoc(stopBtn)
    await expect(phase).toHaveText('Voice')
    await tapLoc(closeBtn)
    await expect(panel).toBeHidden()

    const hardStop = await snap('hard_stop', ids.plainId, 'talker-voice-dim')
    assertUndimmedSnapshot(hardStop, `${browserName} hard after stop`)

    // --- 2. SOFT DIM (50%, direct voice reading on #vd_voice) ---
    await page.evaluate(() => {
      ;(window as unknown as { MindBox: { set: (q: string) => void } }).MindBox.set('#vd_voice marked')
    })
    await expect(page.locator(`.column:not(.hidden) #item-${ids.voiceId} .vault-result > .inert-markdown span.highlight`)).toHaveCount(1, { timeout: 10_000 })
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _voice_ready?: () => boolean })._voice_ready?.() === true))
      .toBe(true)

    await tapLoc(pill)
    await expect(panel).toBeVisible()
    await tapLoc(playBtn)
    await expect(phase).toHaveText('Reading', { timeout: 15_000 })
    await expect
      .poll(
        () =>
          page.evaluate(id => {
            const md = document.querySelector(`.column:not(.hidden) #item-${id} .vault-result > .inert-markdown`)
            const hl = CSS.highlights?.get('talker-voice-dim-soft')
            return [md?.getAttribute('data-talker-voice-dim') ?? null, hl ? hl.size : 0]
          }, ids.voiceId),
        { timeout: 15_000 },
      )
      .toEqual(['soft', 1])
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __playLog: string[] }).__playLog.filter(s => s.startsWith('ok:blob:')).length), {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(2)
    await tapLoc(pauseBtn)
    await expect(resumeBtn).toBeVisible()
    await tapLoc(pill)
    await expect(panel).toBeHidden()

    // Soft Cue 0: `first line with words.` (all parent bullets dimmed at 50%)
    const softLit0 = await snap('soft_lit0', ids.voiceId, 'talker-voice-dim-soft')
    assertDimSnapshot(softLit0, ['first_words'], 'soft', `${browserName} soft cue 0 (first line)`)

    // Move to Soft Cue 5: `level two target parent.`
    await tapLoc(pill)
    await expect(panel).toBeVisible()
    for (let i = 0; i < 5; i++) await tapLoc(nextBtn)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const hl = CSS.highlights?.get('talker-voice-dim-soft')
            return hl ? Array.from(hl).map(r => (r as Range).toString()).join('') : ''
          }),
        { timeout: 10_000 },
      )
      .not.toContain('level two target parent.')
    await tapLoc(pill)
    await expect(panel).toBeHidden()

    const softLit5 = await snap('soft_lit5', ids.voiceId, 'talker-voice-dim-soft')
    assertDimSnapshot(softLit5, ['l2_target_parent'], 'soft', `${browserName} soft cue 5 (parent bullet)`)

    // Stop soft reading -> all dimming & lit attrs cleared, pixels return to bright
    await tapLoc(pill)
    await expect(panel).toBeVisible()
    await tapLoc(stopBtn)
    await expect(phase).toHaveText('Voice')
    await tapLoc(closeBtn)
    await expect(panel).toBeHidden()

    const softStop = await snap('soft_stop', ids.voiceId, 'talker-voice-dim-soft')
    assertUndimmedSnapshot(softStop, `${browserName} soft after stop`)

    expect(pageErrors, `${browserName}: no pageerrors`).toEqual([])
  } finally {
    await context.close()
  }
})
