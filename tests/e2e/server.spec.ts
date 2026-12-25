import { expect, test, type BrowserContext, type CDPSession, type Page } from '@playwright/test'
import { createHmac } from 'crypto'
import { execSync, spawn } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { createServer, type Server } from 'http'
import { delimiter, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { ADMIN, ALICE, PROFILE_ONLY, firestore, secretFor, signIn, waitForApp } from './helpers.js'
import { SCROLLER_PREF_KEY } from '../../src/scroller_trial.js'
import { E2E_LANES, lanePort, laneProject } from '../../src/e2e_lanes.js'
import { REWRITER, VENDOR_HOSTS } from '../../src/server/vendor_shell.js'
import { getApps, initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'

// server.ts contract over http (no browser): the ssr shell and its session fields, pwa scopes and
// manifests, host-dependent icons, /user, webhooks, the cors proxy and the localhost-only dev routes

const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..')

// the local proxy's per-host secret (vault design mind_task_agents 9.7 and 9.9): the lane servers
// run under the run's THROWAWAY home (playwright.config.ts, E2E_HOME) and created their secret
// there, so it is this run's own, never the owner's: sending it, and a retained failure trace
// holding it, disclose nothing reusable. read when a test needs it, never at import (a fresh
// home has none until a server started)
function laneSecret(): string {
  const home = process.env.E2E_HOME
  if (!home) throw new Error('E2E_HOME is unset: the lane servers run under a throwaway home (playwright.config.ts)')
  return readFileSync(resolve(home, '.mindpage', 'proxy_secret'), 'utf8').trim()
}

// session fields serialized into the page by the server load (see +page.server.js)
function preloaded(html: string): Record<string, string> {
  const fields = [...html.matchAll(/(server_name|server_ip|client_ip)\s*:\s*"((?:[^"\\]|\\.)*)"/g)]
  expect(fields.length, 'serialized session fields').toBeGreaterThan(0)
  return Object.fromEntries(fields.map(([, k, v]) => [k, v]))
}

test.describe('ssr shell', () => {
  test('serves the app with session fields, honoring the proxy-forwarded client ip', async ({ request }) => {
    const res = await request.get('/', { headers: { 'X-Forwarded-For': '203.0.113.7', 'Accept-Encoding': 'gzip' } })
    expect(res.status()).toBe(200)
    // name charset=utf-8 on the page response header so the document's encoding does not depend on
    // the parser reaching <meta charset> (a stylesheet of this app was once decoded as windows-1252
    // on the owner's page, 2026-11-22; a Link-header preload before the tag is read is suspected,
    // not established); a non-HTML response through the same hook (/__data.json) keeps its type
    expect(
      res.headers()['content-type']?.toLowerCase(),
      'page response names charset=utf-8 in content-type',
    ).toMatch(/^text\/html\s*;.*\bcharset=utf-8\b/)
    expect(res.headers()['content-encoding'], 'compression').toBe('gzip')
    const dataRes = await request.get('/__data.json')
    expect(dataRes.status(), 'kit data response is 200').toBe(200)
    expect(
      dataRes.headers()['content-type'],
      'hook leaves non-HTML responses (/__data.json) unchanged',
    ).toBe('application/json')
    const html = await res.text()
    expect(html).toMatch(/<div id="?sapper"?[ >]/) // app root (attributes may follow, or be unquoted by a minifier)
    expect(html).toContain('<title>localhost</title>') // hostname, canonicalized (see util.js)
    expect(html).toContain('<link rel="manifest" href="manifest.json?v=') // relative, so scoped (see below)
    expect(html).toContain('href="other/favicon.ico?v=') // icons from the host directory under static/
    const session = preloaded(html)
    expect(session.client_ip).toBe('203.0.113.7') // trust proxy (firebase hosting)
    expect(session.server_name).toBeTruthy()
    expect(session.server_ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
  })

  test('renders for the product host and canonicalizes local hosts', async ({ request }) => {
    const product = await (await request.get('/', { headers: { Host: 'mind.page' } })).text()
    expect(product).toContain('<title>mind.page</title>')
    expect(product).toContain('href="mind.page/favicon.ico?v=')
    const local = await (await request.get('/', { headers: { Host: '127.0.0.1:3100' } })).text()
    expect(local).toContain('<title>localhost</title>')
  })

  test('unknown paths are 404', async ({ request }) => {
    const res = await request.get('/no-such-page')
    expect(res.status()).toBe(404)
    expect(await res.text()).toMatch(/Not [Ff]ound/)
    // except the chrome devtools probe, whose 404 would be noise in dev logs
    expect((await request.get('/.well-known/appspecific/com.chrome.devtools.json')).status()).toBe(204)
  })
})

test.describe('crawlable public pages', () => {
  // public (anonymous) and shared pages carry server-rendered content and meta tags for crawlers
  // and link unfurlers (see $lib/server/content); the app replaces the content on mount
  test('the public account serves its items without javascript', async ({ request }) => {
    const html = await (await request.get('/', { headers: { Host: 'mindbox.io' } })).text()
    expect(html).toMatch(/<meta name="description" content="[^"]+"/)
    expect(html).toContain('#load function for loading external libraries') // item text in the body
  })

  test('a shared page serves its item without javascript', async ({ request }) => {
    const html = await (
      await request.get('/?shared=crawl_e2e/public', { headers: { 'X-Forwarded-Host': 'mind.page' } })
    ).text()
    expect(html).toMatch(/<meta property="og:title" content="public @ mind.page"/) // forwarded host, not the function's
    expect(html).toContain('a shared item for crawlers')
  })

  test('a browser without javascript sees the content, not the spinner', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false })
    try {
      const page = await context.newPage()
      await page.goto('/?shared=crawl_e2e/public')
      await expect(page.getByText('a shared item for crawlers')).toBeVisible()
      await expect(page.locator('.loading')).toBeHidden() // the noscript style hides the overlay
    } finally {
      await context.close()
    }
  })

  test('a frozen render replaces the markdown fallback once captured, keeping math and canvas', async ({ request }) => {
    test.setTimeout(180_000) // captures in a real browser; the content cache is pinned to 100ms in tests
    // the frozen render's contract includes charts drawn and math typeset (see prerender.mjs):
    // seed an item whose capture must carry a mathjax svg equation and a canvas husk through the
    // final sanitizer (its constrained svg profile, see $lib/server/content.js)
    await firestore()
      .collection('items')
      .doc('e2e-frozen-math')
      .set({
        user: 'anonymous',
        time: Date.now(),
        text: '#e2e_frozen_math #_pin typeset $`e=mc^2`$ and keep <canvas width="80" height="40"></canvas>',
      })
    // capture the app's default view from the running server into the emulator (see prerender.mjs)
    try {
      // the capture's own browser (a separate launch, not a lane) resolves loopback only under the
      // gate (E2E_OFFLINE, tests/e2e/run.sh): prerender.mjs says so
      const captured = execSync('node prerender.mjs http://localhost:3100', { cwd: repo, stdio: 'pipe', timeout: 120_000 })
      expect(captured.toString(), 'the capture browser is offline').toContain('prerender: browser offline (loopback only)')
      await expect
        .poll(async () => (await request.get('/')).text(), { timeout: 30_000, intervals: [250] })
        .toMatch(/ssr-content[^]*class="items/) // the captured items region, not the markdown fallback
      const html = await (await request.get('/')).text()
      // the injected block is sanitized: no scripts or handlers from item content (the page's own
      // kit scripts live outside the block)
      const block = html.slice(html.indexOf('class="ssr-content"'), html.indexOf('id="sapper"'))
      expect(block.length).toBeGreaterThan(1000)
      expect(block).not.toContain('<script')
      expect(block).not.toContain('onclick')
      expect(block).not.toContain('onmousedown')
      // the equation survives as mathjax svg (fontCache 'local': glyph defs + fragment <use>),
      // and the canvas husk survives (its pixels never serialize; layout is preserved)
      const item = block.slice(block.indexOf('e2e_frozen_math'))
      expect(item).toMatch(/<svg[^>]*viewbox=/i)
      expect(item).toMatch(/<use[^>]*href="#/)
      expect(item).toMatch(/<path[^>]*d="/)
      expect(item).toContain('<canvas width="80" height="40">')
    } finally {
      await firestore().collection('items').doc('e2e-frozen-math').delete()
      await firestore().collection('prerender').doc('anonymous').delete() // restore the markdown fallback
    }
  })

  test('item-authored html cannot execute in the injected page content', async ({ request, browser }) => {
    // a shared page renders ANOTHER user's items into this origin, ahead of the app container: a
    // surviving script or event handler would run before client boot could remove it, with access
    // to the secret in localStorage. item text is therefore rendered as markdown with its html
    // ESCAPED (see renderMarkdown in $lib/server/content.js). the payload is written and removed
    // here, under its own shared key, so no other test sees it
    await firestore()
      .collection('items')
      .doc('e2e-hostile')
      .set({
        user: 'crawl_e2e',
        time: Date.now(),
        text: [
          '#e2e_hostile payload follows',
          '<script>window.__XSS_RAN = 1</script>',
          '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onerror="window.__XSS_RAN = 1">',
          '<a href="javascript:window.__XSS_RAN = 1">click</a>',
          '<div onclick="window.__XSS_RAN = 1" style="background:url(javascript:1)">styled</div>',
          // markdown-AUTHORED forms: raw html is escaped, but marked GENERATES anchors from link
          // syntax with the url scheme passed through — these must be dropped by the sanitizer
          '[md link](javascript:window.__XSS_RAN%20=%201)',
          '![md image](javascript:window.__XSS_RAN%20=%201)',
          '[md ref][1]',
          '',
          '[1]: javascript:window.__XSS_RAN=1',
          '',
          '> a blockquote that must still render as one',
          '',
          // regex substitution patterns: as a string replacement these would splice page markup
          // into the block (see transformPageChunk in hooks.server.js)
          'patterns: $& and $\' and $` must stay literal',
        ].join('\n'),
        attr: { shared: { keys: ['hostile'], indices: { hostile: 0 } } },
      })
    try {
      const html = await (await request.get('/?shared=crawl_e2e/hostile')).text()
      const block = html.slice(html.indexOf('class="ssr-content"'), html.indexOf('id="sapper"'))
      expect(block).toContain('payload follows') // the item IS rendered
      expect(block).toContain('&lt;script&gt;') // ... with its html inert, as text
      expect(block).toContain('<blockquote>') // ... and markdown itself still renders
      // item text cannot splice page markup: exactly ONE app container, and the page ends normally
      expect(html.match(/id="sapper"/g) ?? []).toHaveLength(1)
      expect(block).toContain('patterns: $&amp; and $\' and $` must stay literal')
      expect(block).not.toMatch(/<script/i) // no active markup of any kind
      expect(block).not.toMatch(/<[a-z]+[^>]*\son\w+\s*=/i) // no event-handler attributes
      // no ACTIVE javascript: url on any tag (the escaped raw payload legitimately contains the
      // characters 'href="javascript:' as inert text) — markdown-authored links included
      expect(block).not.toMatch(/<[a-z][^>]*\s(href|src)\s*=\s*["']?javascript:/i)
      expect(block).toContain('<a>md link</a>') // the link parsed, and its href was dropped
      expect(block).not.toMatch(/<(iframe|object|embed|form)/i)
      // nothing in the injected block executes with javascript enabled: the app's own bundle is
      // blocked so only server-injected content can run (once the app boots it evaluates item
      // code by design — visiting a shared page runs that page owner's items, as on the app's own
      // pages; the server block must not be a second, pre-boot execution path)
      const context = await browser.newContext()
      try {
        const page = await context.newPage()
        await page.route(/_app\/immutable/, route => route.abort())
        await page.goto('/?shared=crawl_e2e/hostile')
        // no settle wait: an injected inline script executes during PARSING, so it would already
        // have run by the time goto() resolves. waiting 3s afterwards proved nothing it did not
        expect(await page.evaluate(() => (window as any).__XSS_RAN ?? null)).toBeNull()
        await expect(page.getByText('payload follows')).toBeVisible() // and the text is readable
      } finally {
        await context.close()
      }
    } finally {
      await firestore().collection('items').doc('e2e-hostile').delete()
    }
  })

  test('a signed-in session gets no server-rendered content', async ({ request }) => {
    const html = await (await request.get('/', { headers: { Cookie: '__session=some-id-token' } })).text()
    expect(html).not.toContain('#load function for loading external libraries')
    expect(html).not.toMatch(/<meta property="og:title"/) // note the template carries a static description meta
    // the <!--ssr-content--> placeholder comment stays on every page (see hooks.server.js); only
    // the injected content div must be absent
    expect(html).not.toContain('class="ssr-content"')
  })
})

test.describe('pwa scopes', () => {
  // numeric prefixes allow multiple installs of the app on one device, with an optional display mode
  // letter (f: fullscreen, s: standalone, m: minimal-ui, b: browser, t: standalone with translucent
  // iOS status bar), see src/server/app.mjs and src/hooks.server.js
  for (const [prefix, display] of [
    ['/', 'standalone'],
    ['/2f/', 'fullscreen'],
    ['/3m/', 'minimal-ui'],
    ['/b/', 'browser'],
    ['/9/', 'standalone'],
    ['/t/', 'standalone'],
  ]) {
    test(`${prefix} serves the app with a ${display} manifest scoped to it`, async ({ request }) => {
      const page = await request.get(prefix)
      expect(page.status()).toBe(200)
      expect(await page.text()).toMatch(/<div id="?sapper"?[ >]/) // served in place, not redirected
      const manifest = await (await request.get(prefix + 'manifest.json')).json()
      expect(manifest).toMatchObject({
        scope: prefix,
        start_url: prefix,
        display,
        name: 'localhost' + prefix.replace(/\/$/, ''),
        theme_color: '#111',
      })
      expect(manifest.icons.map((i: { src: string }) => i.src)).toContain('other/apple-touch-icon.png')
    })
  }

  test('t prefixes add data-translucent, viewport-fit=cover and black-translucent status bar; other prefixes stay unchanged; combined letters are 404', async ({
    request,
  }) => {
    const baseViewport = 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0'
    const coverViewport = `${baseViewport},viewport-fit=cover`
    const statusBarTag = '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />'
    // restrict raw mark checks to the opening <html> tag (app.html's early script names the attribute)
    const openHtmlTag = (html: string, label: string) => {
      const match = html.match(/<html\b[^>]*>/i)
      expect(match, `${label} has an opening <html> tag`).not.toBeNull()
      return match![0]
    }

    for (const prefix of ['/t/', '/3t/']) {
      const res = await request.get(prefix)
      expect(res.status(), prefix).toBe(200)
      const html = await res.text()
      const htmlTag = openHtmlTag(html, prefix)
      expect(html, `${prefix} serves the app shell`).toMatch(/<div id="?sapper"?[ >]/)
      expect(htmlTag, `${prefix} marks opening <html> with bare data-translucent`).toMatch(
        /^<html\b[^>]*\bdata-translucent(?=[\s>])/,
      )
      expect(htmlTag, `${prefix} server mark is bare, not active`).not.toMatch(/\bdata-translucent=/)
      expect(html.match(/<meta name="viewport"/g) ?? [], `${prefix} has one viewport tag`).toHaveLength(1)
      expect(html, `${prefix} adds viewport-fit=cover`).toContain(`<meta name="viewport" content="${coverViewport}" />`)
      expect(html, `${prefix} adds black-translucent status bar tag`).toContain(statusBarTag)
      expect((await request.get(prefix + 'apple-touch-icon.png')).status(), `${prefix} scoped icon`).toBe(200)
    }

    for (const prefix of ['/', '/s/', '/f/', '/3/']) {
      const res = await request.get(prefix)
      expect(res.status(), prefix).toBe(200)
      const html = await res.text()
      expect(openHtmlTag(html, prefix), `${prefix} opening <html> has no translucent mark`).not.toContain(
        'data-translucent',
      )
      expect(html.match(/<meta name="viewport"(?=[\s/>])[^>]*>/g) ?? [], `${prefix} has exact single non-cover viewport tag`).toEqual([
        `<meta name="viewport" content="${baseViewport}" />`,
      ])
      expect(html, `${prefix} has no status bar style tag`).not.toContain('apple-mobile-web-app-status-bar-style')
    }

    const manifest = await (await request.get('/t/manifest.json')).json()
    expect(manifest).toMatchObject({
      scope: '/t/',
      start_url: '/t/',
      display: 'standalone',
    })

    for (const invalid of ['/tt/', '/ft/']) {
      const res = await request.get(invalid, { failOnStatusCode: false })
      expect(res.status(), `${invalid} is not a start address`).toBe(404)
    }
  })

  test('browser loads the app under /t/ with bare mark and head tags and stays under /t/ across reload', async ({
    page,
  }) => {
    const readHead = () =>
      page.evaluate(() => ({
        pathname: location.pathname,
        // bare server mark on opening <html>; browser tab does NOT promote it to 'active'
        translucent: document.documentElement.getAttribute('data-translucent'),
        viewportCount: document.querySelectorAll('meta[name="viewport"]').length,
        viewport: document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? null,
        statusBarCount: document.querySelectorAll('meta[name="apple-mobile-web-app-status-bar-style"]').length,
        statusBar:
          document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.getAttribute('content') ?? null,
      }))
    const expected = {
      pathname: '/t/',
      translucent: '',
      viewportCount: 1,
      viewport: 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0,viewport-fit=cover',
      statusBarCount: 1,
      statusBar: 'black-translucent',
    }
    await page.goto('/t/')
    await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
    await waitForApp(page)
    expect(await readHead(), 'initial load under /t/ in a tab').toEqual(expected)
    await page.reload()
    await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
    await waitForApp(page)
    expect(await readHead(), 'reloaded tab stays under /t/ with bare mark and head tags').toEqual(expected)
  })

  test('/t/ rules (100vh heights, safe-area padding, the padding behind the strip with its taps, the buttons cut at the bar, veil, no top edge) act only in the installed app, track inset, and never activate on /', async ({
    browser,
  }) => {
    // two height probes by live cascade (no stylesheet walk):
    // 1. a temporary last `html { height: 400px !important }` rule beats static/global.css (0,0,1)
    //    by order but loses to `html[data-translucent='active']` (0,1,1) by specificity;
    // 2. an inline `!important` height on <html> forces <html> to 400 px so a `body` of 100% follows
    //    it while `html[data-translucent='active'] body { height: 100vh !important }` keeps innerHeight
    const read = () => {
      const probeStyle = document.createElement('style')
      probeStyle.textContent = 'html { height: 400px !important; }'
      document.head.appendChild(probeStyle)
      const rootHeight = document.documentElement.offsetHeight
      probeStyle.remove()

      document.documentElement.style.setProperty('height', '400px', 'important')
      const bodyHeight = document.body.offsetHeight
      document.documentElement.style.removeProperty('height')

      const header = document.querySelector('.header') as HTMLElement
      const box = document.querySelector('.header-container') as HTMLElement
      const veil = document.querySelector('.top-veil') as HTMLElement | null
      const veilStyle = veil ? getComputedStyle(veil) : null
      const veilRect = veil ? veil.getBoundingClientRect() : null
      const hitAtBar = document.elementFromPoint(Math.floor(window.innerWidth / 2), 20)
      const buttons = document.querySelector('.header .editor .buttons') as HTMLElement
      return {
        mark: document.documentElement.getAttribute('data-translucent'),
        rootHeight,
        bodyHeight,
        inner: window.innerHeight,
        pad: getComputedStyle(header).paddingTop,
        padColor: getComputedStyle(header).backgroundColor,
        boxTop: Math.round(box.getBoundingClientRect().top),
        topEdges: document.querySelectorAll('.top-edge').length,
        veils: document.querySelectorAll('.top-veil').length,
        veilRect: veilRect
          ? {
              top: Math.round(veilRect.top),
              left: Math.round(veilRect.left),
              width: Math.round(veilRect.width),
              height: Math.round(veilRect.height),
            }
          : null,
        veilStyle: veilStyle
          ? {
              position: veilStyle.position,
              bg: veilStyle.backgroundColor,
              blur: veilStyle.backdropFilter,
              pointerEvents: veilStyle.pointerEvents,
              zIndex: veilStyle.zIndex,
            }
          : null,
        veilCatchesPointer: !!veil && (hitAtBar === veil || !!hitAtBar?.closest('.top-veil')),
        // the bar's strip: the column padding reaches behind the header's own padding and takes the
        // taps there (the header lets them through); the history hangs from the frame's top; the
        // editor's buttons are cut where they reach above the bar's lower edge (px, rounded)
        hitUnderVeilIsPadding: !!hitAtBar?.classList.contains('column-padding'),
        headerPointer: getComputedStyle(header).pointerEvents,
        historyTop: getComputedStyle(document.querySelector('.header .history') as HTMLElement).top,
        // the strip behind the header's padding is the column padding's own ::after, in its color
        strip: (() => {
          const pad = document.querySelector('.column .column-padding') as HTMLElement
          const after = getComputedStyle(pad, '::after')
          return after.content == 'none' ? null : { height: after.height, sameColor: after.backgroundColor == getComputedStyle(pad).backgroundColor }
        })(),
        // the cut is a share of the row's rendered height (px here, rounded); what is cut takes no
        // hit, and the Create button's label, below the cut, does
        buttonsCut: Math.round(
          (parseFloat((buttons.style.clipPath.match(/inset\(([\d.]+)%/) || [])[1] ?? '0') / 100) * buttons.getBoundingClientRect().height,
        ),
        createHits: (() => {
          const r = (document.querySelector('.header .editor .buttons .create') as HTMLElement).getBoundingClientRect()
          const at = (y: number) => !!document.elementFromPoint(r.left + r.width / 2, y)?.classList.contains('create')
          return { cutPart: at(r.top + 4), label: at(r.bottom - 6) }
        })(),
      }
    }

    const openInMode = async (standalone: boolean, path: string, insetTop: number) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
      await context.addInitScript(isStandalone => {
        Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
        // (an explicit false in a tab: a check of the property's mere presence would activate there)
        Object.defineProperty(Navigator.prototype, 'standalone', { get: () => isStandalone })
      }, standalone)
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: insetTop } })
      await page.goto(path)
      await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
      await waitForApp(page)
      return { context, page, cdp }
    }

    // 1. /t/ in a browser tab (standalone false) with 82 px top inset set BEFORE boot: stays ordinary
    const tabRun = await openInMode(false, '/t/', 82)
    try {
      const tab = await tabRun.page.evaluate(read)
      expect(tab.inner, 'window is taller than probe height').toBeGreaterThan(400)
      expect(tab, '/t/ in a browser tab keeps bare mark, normal heights, zero padding, top edge, and no veil').toEqual({
        mark: '',
        rootHeight: 400,
        bodyHeight: 400,
        inner: tab.inner,
        pad: '0px',
        padColor: 'rgba(0, 0, 0, 0)',
        boxTop: 0,
        topEdges: 1,
        veils: 0,
        veilRect: null,
        veilStyle: null,
        veilCatchesPointer: false,
        hitUnderVeilIsPadding: false,
        headerPointer: 'auto',
        historyTop: '0px',
        strip: null,
        buttonsCut: 0,
        createHits: { cutPart: false, label: true }, // (in a tab the screen's own edge hides the row's top 16 px)
      })
    } finally {
      await tabRun.context.close()
    }

    // 2. /t/ as an installed Home Screen app (standalone === true) with 82 px inset set BEFORE boot
    const iconRun = await openInMode(true, '/t/', 82)
    try {
      const icon = await iconRun.page.evaluate(read)
      expect(icon, '/t/ installed app activates 100vh heights, 82 px header padding, no strip, and 82 px passive veil').toEqual({
        mark: 'active',
        rootHeight: icon.inner,
        bodyHeight: icon.inner,
        inner: icon.inner,
        pad: '82px',
        padColor: 'rgba(0, 0, 0, 0)',
        boxTop: 82,
        topEdges: 0,
        veils: 1,
        veilRect: { top: 0, left: 0, width: 390, height: 82 },
        veilStyle: {
          position: 'fixed',
          bg: 'rgba(255, 255, 255, 0.08)',
          blur: 'blur(3px)',
          pointerEvents: 'none',
          zIndex: '20',
        },
        veilCatchesPointer: false,
        hitUnderVeilIsPadding: true,
        headerPointer: 'none',
        historyTop: '82px',
        strip: { height: '82px', sameColor: true },
        buttonsCut: 16,
        createHits: { cutPart: false, label: true },
      })

      // a tap received in the bar's strip lands on the column padding and is told once per page. a
      // click that is no press (the route dispatches bare click events itself; an item may call
      // click()) is not told and does not spend the notice
      const frames = () => iconRun.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      const shown = () => iconRun.page.evaluate(() => document.querySelectorAll('.background.visible').length)
      await iconRun.page.evaluate(() => {
        document.body.dispatchEvent(new Event('click', { bubbles: true }))
        document.body.click()
      })
      await frames()
      expect(await shown(), 'a click made by code is not told').toBe(0)
      await iconRun.page.touchscreen.tap(195, 40)
      await expect(iconRun.page.locator('.background.visible .modal')).toContainText(
        "a tap was received in the status bar's strip, 40 px from the top",
      )
      await iconRun.page.locator('.background.visible').click({ position: { x: 4, y: 700 } }) // an alert has no buttons
      await expect(iconRun.page.locator('.background.visible')).toHaveCount(0)
      // a second tap, with the page pulled down by 30 px first: the padding's own handler takes it (the
      // page returns to the header), the box takes no focus, and nothing is told again
      const off = () =>
        iconRun.page.evaluate(() => Math.round(document.body.scrollTop) - (document.querySelector('.header') as HTMLElement).offsetTop)
      await iconRun.page.evaluate(() => document.body.scrollBy(0, -30))
      await frames()
      expect(await off(), 'pulled down before the tap').toBe(-30)
      await iconRun.page.touchscreen.tap(195, 60)
      await expect.poll(off, { message: 'the padding takes the tap: back at the header' }).toBe(0)
      expect(
        await iconRun.page.evaluate(() => ({ told: document.querySelectorAll('.background.visible').length, active: document.activeElement?.tagName })),
        'the second tap is not told and leaves the focus alone',
      ).toEqual({ told: 0, active: 'BODY' })

      // the bar's lower edge cuts the buttons wherever they are: whole when the page is pulled down
      // by 30 px, deeper when it is 10 px past its rest, and as before back at rest
      const cutNow = () =>
        iconRun.page.evaluate(() => {
          const row = document.querySelector('.header .editor .buttons') as HTMLElement
          return Math.round((parseFloat((row.style.clipPath.match(/inset\(([\d.]+)%/) || [])[1] ?? '0') / 100) * row.getBoundingClientRect().height)
        })
      const cutAfter = async (by: number) => {
        await iconRun.page.evaluate(by => document.body.scrollBy(0, by), by)
        await frames()
        return cutNow()
      }
      expect([await cutAfter(-30), await cutAfter(40), await cutAfter(-10)], 'the cut follows the scroll').toEqual([0, 26, 16])

      // a window that grows moves the row with no scroll at all (the padding above the header is 85vh
      // high): 30 px past its rest the row is cut whole; grown by 256 px at the same width, with the
      // browser's scroll anchoring off, it stands clear of the bar and must come out whole and tappable
      expect(await cutAfter(30), 'the whole row is under the bar').toBe(38)
      const before = await iconRun.page.evaluate(() => {
        document.body.style.overflowAnchor = 'none'
        return Math.round(document.body.scrollTop)
      })
      await iconRun.page.setViewportSize({ width: 390, height: 1100 })
      await expect.poll(cutNow, { message: 'the cut is refreshed at the resize' }).toBe(0)
      expect(
        await iconRun.page.evaluate(() => {
          const r = (document.querySelector('.header .editor .buttons .create') as HTMLElement).getBoundingClientRect()
          return {
            scrolled: Math.round(document.body.scrollTop),
            belowBar: r.top > 82,
            createTakesHit: !!document.elementFromPoint(r.left + r.width / 2, r.top + 4)?.classList.contains('create'),
          }
        }),
        'no scroll happened; the row stands below the bar and takes a hit at its top',
      ).toEqual({ scrolled: before, belowBar: true, createTakesHit: true })
      await iconRun.page.setViewportSize({ width: 390, height: 844 })
      await iconRun.page.evaluate(() => {
        document.body.style.overflowAnchor = ''
        document.body.scrollTo(0, (document.querySelector('.header') as HTMLElement).offsetTop)
      })
      await expect.poll(cutNow, { message: 'back at rest in the first window' }).toBe(16)

      // under the zoom command the header, its history and the padding's strip live inside the zoomed
      // container, and the veil does not: the inset is converted once, so that at 0.75 the box still
      // starts at the veil's lower edge, the strip is as high as the veil, and the Create button's
      // label, below the bar, takes a hit (unconverted, the whole button row sat under the bar)
      const zoomTo = async (z: string) => {
        await iconRun.page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
        await iconRun.page.locator('#textarea-mindbox').fill(z ? `/_zoom ${z}` : '/_zoom')
        await iconRun.page.locator('#textarea-mindbox').press('Shift+Enter')
        await expect
          .poll(() => iconRun.page.evaluate(() => getComputedStyle(document.querySelector('.items')!).zoom), { message: `zoom ${z || 'cleared'}` })
          .toBe(z || '1')
        await iconRun.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      }
      const outer = (px: string, z: number) => Math.round(parseFloat(px) * z)
      await zoomTo('0.75')
      await expect.poll(async () => (await iconRun.page.evaluate(read)).boxTop, { message: 'at 0.75 the box rests at the bar\'s lower edge' }).toBe(82)
      const zoomed = await iconRun.page.evaluate(read)
      expect(
        {
          veil: zoomed.veilRect?.height,
          pad: outer(zoomed.pad, 0.75),
          history: outer(zoomed.historyTop, 0.75),
          strip: outer(zoomed.strip!.height, 0.75),
          cut: zoomed.buttonsCut,
          createHits: zoomed.createHits,
        },
        'at 0.75 the inset inside the zoomed container still renders as the veil\'s 82 px, and Create is usable below the bar',
      ).toEqual({ veil: 82, pad: 82, history: 82, strip: 82, cut: 12, createHits: { cutPart: false, label: true } })
      await zoomTo('')
      await expect.poll(cutNow, { message: 'the zoom cleared: back at rest' }).toBe(16)
      expect((await iconRun.page.evaluate(read)).pad, 'the zoom cleared: the padding is the inset again').toBe('82px')

      // the inset drops from 82 to 0 on the same page (a change of the CSS inset alone, not a turn of
      // the window): the box returns to 0, the veil to 0 height
      await iconRun.cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0 } })
      const cleared = await iconRun.page.evaluate(() => {
        const header = document.querySelector('.header') as HTMLElement
        const box = document.querySelector('.header-container') as HTMLElement
        const veil = document.querySelector('.top-veil') as HTMLElement
        return {
          pad: getComputedStyle(header).paddingTop,
          boxTop: Math.round(box.getBoundingClientRect().top),
          veilHeight: Math.round(veil.getBoundingClientRect().height),
        }
      })
      expect(cleared, 'at zero inset the header box returns to 0 and the veil collapses to 0 height').toEqual({
        pad: '0px',
        boxTop: 0,
        veilHeight: 0,
      })

      // 3. unmarked page (/) running in standalone mode must NOT activate
      await iconRun.cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 82 } })
      await iconRun.page.goto('/')
      await iconRun.page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
      await waitForApp(iconRun.page)
      const unmarked = await iconRun.page.evaluate(read)
      expect(unmarked, 'unmarked / in standalone mode never activates translucent rules').toMatchObject({
        mark: null,
        rootHeight: 400,
        bodyHeight: 400,
        pad: '0px',
        boxTop: 0,
        topEdges: 1,
        veils: 0,
      })
    } finally {
      await iconRun.context.close()
    }
  })

  test('active /t/ icon clears the loading overlay and lands at the header when innerHeight starts 82 short at boot', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    try {
      await context.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
        Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true })
        const own = Object.getOwnPropertyDescriptor(window, 'innerHeight')!
        Object.defineProperty(window, 'innerHeight', {
          configurable: true,
          get: () => (own.get!.call(window) as number) - 82,
        })
      })
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 82 } })
      await page.goto('/t/')
      await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
      await expect.poll(() => page.evaluate(() => window.__rendered), { timeout: 60_000 }).toBe(true)
      await expect(
        page.locator('#sapper > .loading'),
        'loading overlay clears after __rendered despite innerHeight starting 82 short',
      ).not.toHaveClass(/visible/, { timeout: 5_000 })

      const state = await page.evaluate(() => {
        const header = document.querySelector('.header') as HTMLElement
        return {
          mark: document.documentElement.getAttribute('data-translucent'),
          innerHeight: window.innerHeight,
          bodyHeight: document.body.offsetHeight,
          gap: Math.abs(document.body.scrollTop - header.offsetTop),
        }
      })
      expect(state.mark).toBe('active')
      expect(state.bodyHeight - state.innerHeight, 'innerHeight was held 82 px shorter than body during boot').toBe(82)
      expect(state.gap, 'first scroll landed within 2 px of header.offsetTop').toBeLessThanOrEqual(2)
    } finally {
      await context.close()
    }
  })

  const routeMarkEdges = async (ctx: BrowserContext, browserName: string, pred: (u: URL) => boolean) => {
    if (browserName === 'chromium') await ctx.grantPermissions(['local-network-access'])
    await ctx.route('**/*', async route => {
      const req = route.request()
      if (req.resourceType() === 'document' && pred(new URL(req.url()))) {
        const res = await route.fetch()
        await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
        return
      }
      await route.fallback()
    })
  }

  // Shared geometry snapshot and clip-observer check for Body and Page
  const geom = () => {
    const rnd = (n: number) => Math.round(n) || 0
    const items = document.querySelector('.items') as HTMLElement
    const col = document.querySelector('.column:not(.hidden)') as HTMLElement
    const cols = [...document.querySelectorAll<HTMLElement>('.column:not(.hidden)')].map(c => {
      const r = c.getBoundingClientRect()
      return { left: rnd(r.left), right: rnd(r.right), width: rnd(r.width) }
    })
    const boxR = document.querySelector('.header-container')!.getBoundingClientRect()
    const padR = document.querySelector('.column:first-child .column-padding')!.getBoundingClientRect()
    const edR = document.querySelector('.header .editor')!.getBoundingClientRect()
    const userR = document.querySelector('.header .user')!.getBoundingClientRect()
    const veilEl = document.querySelector('.top-veil') as HTMLElement | null
    const veilR = veilEl?.getBoundingClientRect()
    const veilCs = veilEl ? getComputedStyle(veilEl) : null
    const sc = document.documentElement.getAttribute('data-scroller') === 'page' ? document.documentElement : document.body
    return {
      mode: window._scroller_mode,
      initTime: window._init_time,
      overflowX: sc.scrollWidth - sc.clientWidth,
      cols,
      boxRect: { left: rnd(boxR.left), right: rnd(boxR.right), top: rnd(boxR.top) },
      padRect: { left: rnd(padR.left), right: rnd(padR.right) },
      edLeft: rnd(edR.left),
      userRight: rnd(userR.right),
      veilRect: veilR ? { left: rnd(veilR.left), right: rnd(veilR.right), height: rnd(veilR.height) } : null,
      veilStyle: veilCs
        ? {
            bg: veilCs.backgroundColor,
            blur: veilCs.backdropFilter || veilCs.getPropertyValue('-webkit-backdrop-filter') || 'none',
            pointerEvents: veilCs.pointerEvents,
          }
        : null,
      topEdges: document.querySelectorAll('.top-edge').length,
      topBand: items.style.getPropertyValue('--top-band'),
      multiCol: items.classList.contains('multi-column'),
      colLeft: rnd(col.getBoundingClientRect().left),
      colRight: rnd(col.getBoundingClientRect().right),
      colMinHeight: getComputedStyle(col).minHeight,
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      bodyOverflow: getComputedStyle(document.body).overflow,
    }
  }

  const readEnvInsets = (target: Page) =>
    target.evaluate(() => {
      const p = document.createElement('div')
      p.style.cssText =
        'position:fixed;visibility:hidden;pointer-events:none;' +
        'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)'
      document.body.appendChild(p)
      const cs = getComputedStyle(p)
      const out = {
        top: Math.round(parseFloat(cs.paddingTop)),
        right: Math.round(parseFloat(cs.paddingRight)),
        bottom: Math.round(parseFloat(cs.paddingBottom)),
        left: Math.round(parseFloat(cs.paddingLeft)),
      }
      p.remove()
      return out
    })

  const assertClipRefreshOnTopInsetOnly = async (
    target: Page,
    cdp: CDPSession,
    isPageMode: boolean,
    baseInsets: { top: number; left: number; right: number; bottom: number },
    nextTop: number,
    label: string,
  ) => {
    await target.evaluate(pm => {
      const sc = pm ? document.documentElement : document.body
      sc.scrollTo(0, (document.querySelector('.header') as HTMLElement).offsetTop)
      return new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
    }, isPageMode)
    const hitCreate = () =>
      target.evaluate(() => {
        const r = (document.querySelector('.header .editor .buttons .create') as HTMLElement).getBoundingClientRect()
        return {
          cutPart: !!document.elementFromPoint(r.left + r.width / 2, r.top + 4)?.classList.contains('create'),
          label: !!document.elementFromPoint(r.left + r.width / 2, r.bottom - 4)?.classList.contains('create'),
        }
      })
    await target.evaluate(() => {
      ;(document.querySelector('.header .editor .buttons') as HTMLElement).style.clipPath = 'inset(99% 0px 0px)'
    })
    expect(await hitCreate(), `${label}: sentinel blocks Create label before top inset changes`).toEqual({ cutPart: false, label: false })
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { ...baseInsets, top: nextTop } })
    await expect
      .poll(hitCreate, { message: `${label}: veil observer refreshes clip on top-only inset change` })
      .toEqual({ cutPart: false, label: true })
  }

  const assertSharedBottomPaddingAndLastItem = async (
    target: Page,
    cdp: CDPSession,
    isPageMode: boolean,
    label: string,
  ) => {
    const readPadBottom = () => target.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.items')!).paddingBottom))
    await expect.poll(() => readEnvInsets(target), `${label}: bottom 34 env live`).toEqual({ top: 59, right: 0, bottom: 34, left: 0 })
    const padWith34 = await readPadBottom()
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, right: 0, bottom: 0, left: 0 } })
    await expect.poll(() => readEnvInsets(target), `${label}: bottom 0 env live`).toEqual({ top: 59, right: 0, bottom: 0, left: 0 })
    const padWith0 = await readPadBottom()
    expect(Math.round(padWith34 - padWith0), `${label}: bottom padding ignores bottom safe-area inset`).toBe(0)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, right: 0, bottom: 34, left: 0 } })
    await expect.poll(() => readEnvInsets(target), `${label}: bottom 34 env restored`).toEqual({ top: 59, right: 0, bottom: 34, left: 0 })
    const lastRect = await target.evaluate(pm => {
      const sc = pm ? document.documentElement : document.body
      const vis = [...document.querySelectorAll<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden)')]
      const last = vis[vis.length - 1]
      const cur = last.getBoundingClientRect()
      const wantTop = Math.max(0, Math.min(sc.scrollHeight - sc.clientHeight, sc.scrollTop + cur.bottom - (844 - 88)))
      sc.scrollTo(0, wantTop)
      const r = last.getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom) }
    }, isPageMode)
    expect(lastRect.bottom, `${label}: last item reachable above ordinary bottom area`).toBeLessThanOrEqual(844 - 88)
    expect(lastRect.bottom, `${label}: last item stays visible below 59 px top bar`).toBeGreaterThan(59)
  }

  test('marked shell activates on exact root (with fragment) only, shares icon layout, clears top veil, keeps 1450 2-col, zoom, top-only clip, recovery, and modals in Body', async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'CDP Emulation.setSafeAreaInsetsOverride runs in Chromium; WebKit coverage is in the row below')
    const baseViewport = 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0'
    const coverViewport = `${baseViewport},viewport-fit=cover`
    const readHead = () => ({
      marked: document.documentElement.hasAttribute('data-mindpage-edges'),
      translucent: document.documentElement.getAttribute('data-translucent'),
      viewport: [...document.querySelectorAll('meta[name="viewport"]')].map(m => m.getAttribute('content')),
      statusBar: document.querySelectorAll('meta[name="apple-mobile-web-app-status-bar-style"]').length,
      standalone: (navigator as Navigator & { standalone?: boolean }).standalone ?? null,
    })

    // 1. Negatives: build 1 (handler only, no marker), marked /?, and marked iframe stay dormant
    const negCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    try {
      await negCtx.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
        Object.defineProperty(window, 'webkit', { value: { messageHandlers: { mindPageAuthV1: { postMessage: () => Promise.resolve({}) } } }, configurable: true })
      })
      await routeMarkEdges(negCtx, browserName, u => u.href.endsWith('/?'))
      const negPage = await negCtx.newPage()
      await negPage.goto('/')
      await negPage.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
      await waitForApp(negPage)
      expect(await negPage.evaluate(readHead), 'build 1 with handler only stays unmarked and dormant').toEqual({
        marked: false,
        translucent: null,
        viewport: [baseViewport],
        statusBar: 0,
        standalone: null,
      })
      expect([await negPage.locator('.top-veil').count(), await negPage.locator('.top-edge').count()]).toEqual([0, 1])

      await negPage.goto('/?')
      await negPage.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
      await waitForApp(negPage)
      expect(await negPage.evaluate(readHead), 'marked /? never activates').toEqual({
        marked: true,
        translucent: null,
        viewport: [baseViewport],
        statusBar: 0,
        standalone: null,
      })

      const frameCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
      try {
        await routeMarkEdges(frameCtx, browserName, u => u.pathname === '/')
        await frameCtx.route('**/_frame_host', route =>
          route.fulfill({ contentType: 'text/html', body: '<!doctype html><iframe id="f" src="/"></iframe>' }),
        )
        const fp = await frameCtx.newPage()
        await fp.goto('/_frame_host')
        await expect
          .poll(() =>
            fp.frameLocator('#f').locator('html').evaluate(el => ({
              m: el.hasAttribute('data-mindpage-edges'),
              t: el.getAttribute('data-translucent'),
              vp: el.ownerDocument.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? null,
            })),
          )
          .toEqual({ m: true, t: null, vp: baseViewport })
      } finally {
        await frameCtx.close()
      }
    } finally {
      await negCtx.close()
    }

    // 2. Body scroller: portrait + clear veil + padding press -> shared bottom/last item -> 1450 2-col -> ordinary zoom -> clip -> zero -> recovery & short-screen modal
    const bodyCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    try {
      await bodyCtx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
      await routeMarkEdges(bodyCtx, browserName, u => u.pathname === '/')
      const page = await bodyCtx.newPage()
      const cdp = await bodyCtx.newCDPSession(page)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, right: 0, bottom: 34, left: 0 } })
      await page.goto('/#shell_frag')
      await waitForApp(page)

      expect(await page.evaluate(readHead), 'marked /#shell_frag activates with cover and no status meta').toEqual({
        marked: true,
        translucent: 'active',
        viewport: [coverViewport],
        statusBar: 0,
        standalone: null,
      })
      const initTime = await page.evaluate(() => window._init_time)
      expect(await page.evaluate(geom), 'portrait Body geometry and clear shell veil at positive top').toMatchObject({
        mode: 'body',
        overflowX: 0,
        boxRect: { left: 0, right: 390, top: 59 },
        padRect: { left: 0, right: 390 },
        veilRect: { left: 0, right: 390, height: 59 },
        veilStyle: { bg: 'rgba(0, 0, 0, 0)', blur: 'none', pointerEvents: 'none' },
        topEdges: 0,
      })
      const off = () =>
        page.evaluate(() => Math.round(document.body.scrollTop) - (document.querySelector('.header') as HTMLElement).offsetTop)
      await page.evaluate(() => document.body.scrollBy(0, -30))
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      expect(await off(), 'pulled down before top-strip tap').toBe(-30)
      await page.touchscreen.tap(195, 25)
      await expect.poll(off, { message: 'padding receives press in clear top strip and returns to header' }).toBe(0)
      expect(
        await page.evaluate(() => ({ told: document.querySelectorAll('.background.visible').length, active: document.activeElement?.tagName })),
        'shell omits /t/ top-strip alert and keeps focus off MindBox',
      ).toEqual({ told: 0, active: 'BODY' })
      await page.locator('.header .backdrop').first().tap()
      await expect(page.locator('#textarea-mindbox')).toBeFocused()
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await assertSharedBottomPaddingAndLastItem(page, cdp, false, 'Body')

      // 1450x600 zoom 1 with 59/21 side insets: no side subtraction -> 2 columns with ordinary 8px gutters
      await page.setViewportSize({ width: 1450, height: 600 })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 59, right: 21, bottom: 0 } })
      await expect.poll(() => readEnvInsets(page), 'Body 1450x600 side insets live').toEqual({ top: 0, left: 59, right: 21, bottom: 0 })
      await expect.poll(() => page.evaluate(() => document.querySelectorAll('.column:not(.hidden)').length)).toBe(2)
      const mc = await page.evaluate(geom)
      expect(mc.initTime, 'Body 1450x600 keeps same document').toBe(initTime)
      expect(mc.multiCol, 'multi-column active at 1450 even with 59/21 side insets').toBe(true)
      expect(mc.cols[0].left, 'multi-column keeps ordinary 8px left gutter').toBe(8)
      expect(mc.cols[1].right, 'multi-column keeps ordinary 8px right gutter').toBe(1442)
      expect(mc.overflowX, 'multi-column no overflow').toBe(0)

      // /_zoom 0.75 at 669x844 (ordinary unshifted geometry), then top-inset-only clip refresh, then zero inset
      await page.setViewportSize({ width: 669, height: 844 })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 59, right: 21, bottom: 34 } })
      await expect.poll(() => readEnvInsets(page), 'Body 669x844 insets live').toEqual({ top: 59, left: 59, right: 21, bottom: 34 })
      await page.evaluate(() => document.body.scrollTo(0, (document.querySelector('.header') as HTMLElement).offsetTop))
      const runZoom = async (cmd: string, expected: string) => {
        await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
        await page.locator('#textarea-mindbox').fill(cmd)
        await page.locator('#textarea-mindbox').press('Shift+Enter')
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('.items')!).zoom)).toBe(expected)
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      }
      await runZoom('/_zoom 0.75', '0.75')
      await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.header-container')!.getBoundingClientRect().top))).toBe(59)
      const zg = await page.evaluate(geom)
      expect(zg, 'zoomed Body keeps ordinary full width with no side insets').toMatchObject({
        overflowX: 0,
        boxRect: { left: 0, top: 59 },
        padRect: { left: 0 },
        veilRect: { left: 0, right: 669, height: 59 },
        colLeft: 0,
      })
      expect(zg.colRight, 'zoomed Body column reaches right edge without right inset').toBeGreaterThanOrEqual(668)
      expect(
        await page.evaluate(() => {
          const r = (document.querySelector('.header .editor .buttons .create') as HTMLElement).getBoundingClientRect()
          return !!document.elementFromPoint(r.left + r.width / 2, r.bottom - 4)?.classList.contains('create')
        }),
        'zoomed Create button hit below veil',
      ).toBe(true)
      await runZoom('/_zoom', '1')

      await assertClipRefreshOnTopInsetOnly(page, cdp, false, { top: 59, left: 59, right: 21, bottom: 34 }, 40, 'Body')
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 0 } })
      await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.header-container')!.getBoundingClientRect().top))).toBe(0)
      expect(await page.evaluate(geom), 'zero inset returns to edge').toMatchObject({ initTime, overflowX: 0, colLeft: 0, veilRect: { left: 0, right: 669, height: 0 } })

      // Short-screen modal + recovery banner (.pagehide-note) actual bounds, button hit, keyboard clearance & live bottom inset change
      await page.setViewportSize({ width: 844, height: 340 })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 59, right: 21, bottom: 34 } })
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
      })
      const modal = page.locator('.background.visible .modal')
      await expect(modal).toBeVisible({ timeout: 5_000 })
      const mBox = await page.evaluate(() => {
        const bg = document.querySelector('.background.visible')!.getBoundingClientRect()
        const m = document.querySelector('.background.visible .modal')!.getBoundingClientRect()
        return { bg: { left: Math.round(bg.left), top: Math.round(bg.top), width: Math.round(bg.width), height: Math.round(bg.height) }, m: { left: Math.round(m.left), right: Math.round(m.right), top: Math.round(m.top), bottom: Math.round(m.bottom) } }
      })
      expect(mBox.bg, 'Body modal backdrop spans full screen').toEqual({ left: 0, top: 0, width: 844, height: 340 })
      expect(mBox.m.top >= 59 && mBox.m.bottom <= 340 - 34 && mBox.m.left >= 59 && mBox.m.right <= 844 - 21, 'Body modal inside safe rect').toBe(true)
      await modal.getByText('Later', { exact: true }).click()
      await expect(page.locator('.pagehide-note')).toBeVisible({ timeout: 5_000 })

      const readRecovery = () =>
        page.evaluate(() => {
          const note = document.querySelector<HTMLElement>('.pagehide-note')!
          const btn = note.querySelector<HTMLElement>('button')!
          const nr = note.getBoundingClientRect()
          const br = btn.getBoundingClientRect()
          const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)
          return {
            left: Math.round(nr.left),
            right: Math.round(nr.right),
            bottom: Math.round(nr.bottom),
            fromBottom: Math.round(window.innerHeight - nr.bottom),
            btnTop: Math.round(br.top),
            btnBottom: Math.round(br.bottom),
            btnLeft: Math.round(br.left),
            btnRight: Math.round(br.right),
            btnHit: hit === btn || !!hit?.closest('.pagehide-note button'),
          }
        })
      // Short landscape 844x340 recovery button itself is inside safe area and hittable
      const shortRec = await readRecovery()
      expect(shortRec.btnHit, 'short-landscape recovery button hittable').toBe(true)
      expect(shortRec.btnTop >= 59 && shortRec.btnBottom <= 340 - 34 && shortRec.btnLeft >= 59 && shortRec.btnRight <= 844 - 21, 'short-landscape recovery button in safe rect').toBe(true)

      await page.setViewportSize({ width: 390, height: 844 })
      await expect.poll(async () => (await readRecovery()).fromBottom).toBe(130)
      const noteDown = await readRecovery()
      expect(noteDown.bottom, 'recovery note clears two 44px rows + 34px bottom inset (122px)').toBeLessThanOrEqual(844 - 122)
      expect(noteDown.left >= 59 && noteDown.right <= 390 - 21 && noteDown.btnHit, 'portrait recovery note & button in safe sides').toBe(true)
      // Simulated keyboard 300px: greater obstruction wins (344px from bottom, NOT 344 + 34)
      await page.evaluate(() => {
        const v = window.visualViewport!
        Object.defineProperty(v, 'height', { configurable: true, get: () => 544 })
        Object.defineProperty(v, 'offsetTop', { configurable: true, get: () => 0 })
        v.dispatchEvent(new Event('resize'))
      })
      await expect.poll(async () => (await readRecovery()).fromBottom, 'keyboard uses greater obstruction with no double home gap').toBe(344)
      await page.evaluate(() => {
        const v = window.visualViewport!
        delete (v as any).height
        delete (v as any).offsetTop
        v.dispatchEvent(new Event('resize'))
      })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 0 } })
      await expect.poll(async () => (await readRecovery()).fromBottom, 'bottom inset 0 drops floor back to 96px without resize').toBe(96)
    } finally {
      await bodyCtx.close()
    }

  })

  test('marked shell clears loading on an initially short notebook in Body and Page, shares icon layout, keeps top-only clip, ordinary zoom cap, and measured modal cover', async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'CDP Emulation.setSafeAreaInsetsOverride runs in Chromium; WebKit coverage is in the row below')
    const db = firestore()
    const [origUser, origItems, origInst] = await Promise.all([
      db.collection('users').doc(ADMIN.uid).get(),
      db.collection('items').where('user', '==', ADMIN.uid).get(),
      db.collection('instances').where('user', '==', ADMIN.uid).get(),
    ])
    const keepItems = new Set(origItems.docs.map(d => d.id))
    const keepInst = new Set(origInst.docs.map(d => d.id))
    const pageCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    try {
      const adminSecret = secretFor(ADMIN, 'shell-edges-page')
      await pageCtx.addInitScript(
        ([uid, sec]) => {
          Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
          if (window === window.top && location.protocol.startsWith('http')) {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_kdf', 'off')
            localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
          }
        },
        [ADMIN.uid, adminSecret] as const,
      )
      await routeMarkEdges(pageCtx, browserName, u => u.pathname === '/')
      const p = await pageCtx.newPage()
      const cdp = await pageCtx.newCDPSession(p)

      const now = Date.now()
      // Initially short notebook (1 short item) reaches header and clears loading in Body and Page with no forced 100vh first-column minimum
      await db.collection('items').doc('shell-edges-short').set({ user: ADMIN.uid, text: '#shell_short hi', time: now + 1000 })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, right: 0, bottom: 34, left: 0 } })
      await signIn(p, ADMIN, '/')
      await waitForApp(p)
      expect(await p.evaluate(geom), 'short Body notebook reaches header, clears loading, and keeps ordinary min-height').toMatchObject({
        mode: 'body',
        boxRect: { left: 0, right: 390, top: 59 },
        veilRect: { left: 0, right: 390, height: 59 },
        veilStyle: { bg: 'rgba(0, 0, 0, 0)', blur: 'none', pointerEvents: 'none' },
        colMinHeight: '100%',
      })

      // Same initially short notebook reaches header and clears loading in Page mode with no forced 100vh first-column minimum
      await p.evaluate(
        prefKey => localStorage.setItem(prefKey, JSON.stringify({ v: 1, hideTopEdge: true, hideModalBackdrop: false, attempt: null })),
        SCROLLER_PREF_KEY,
      )
      await p.reload()
      await waitForApp(p)

      const pg0 = await p.evaluate(geom)
      expect(pg0, 'short Page notebook reaches header, keeps html/body scroll owners, no top-band, clear veil, ordinary min-height').toMatchObject({
        mode: 'page',
        htmlOverflow: 'auto',
        bodyOverflow: 'visible',
        topBand: '',
        topEdges: 0,
        overflowX: 0,
        boxRect: { left: 0, right: 390, top: 59 },
        veilRect: { left: 0, right: 390, height: 59 },
        veilStyle: { bg: 'rgba(0, 0, 0, 0)', blur: 'none', pointerEvents: 'none' },
        colMinHeight: '100%',
      })
      await Promise.all([
        db.collection('items').doc('shell-edges-pg-1').set({ user: ADMIN.uid, text: '#_pin #shell_pg_1\n<div style="height:400px">page item 1</div>', time: now }),
        db.collection('items').doc('shell-edges-pg-2').set({ user: ADMIN.uid, text: '#_pin #shell_pg_2\n<div style="height:400px">page item 2</div>', time: now - 1000 }),
      ])
      await expect.poll(() => p.locator('.column:not(.hidden) .super-container:not(.hidden)').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

      const pInit = pg0.initTime
      await p.locator('.header .backdrop').first().tap()
      await expect(p.locator('#textarea-mindbox')).toBeFocused()
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await assertSharedBottomPaddingAndLastItem(p, cdp, true, 'Page')

      // Page clip refresh on top-inset-only change (left/right/bottom held fixed at 59/21/34)
      await p.setViewportSize({ width: 844, height: 340 })
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 59, right: 21, bottom: 34 } })
      await expect.poll(() => readEnvInsets(p), 'Page 844x340 insets live').toEqual({ top: 59, left: 59, right: 21, bottom: 34 })
      await assertClipRefreshOnTopInsetOnly(p, cdp, true, { top: 59, left: 59, right: 21, bottom: 34 }, 40, 'Page')

      // Page 844x340 zoom 0.75: ordinary 1000 local px (750 screen px) cap starting at left 0 with no side shift or forced bleed
      await p.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
      await p.locator('#textarea-mindbox').fill('/_zoom 0.75')
      await p.locator('#textarea-mindbox').press('Shift+Enter')
      await expect.poll(() => p.evaluate(() => getComputedStyle(document.querySelector('.items')!).zoom)).toBe('0.75')
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      const pgZoom = await p.evaluate(geom)
      expect(pgZoom, 'Page 844x340 zoom 0.75 keeps ordinary 750px capped column from left 0').toMatchObject({
        initTime: pInit,
        overflowX: 0,
        cols: [{ left: 0, right: 750, width: 750 }],
        boxRect: { left: 0, right: 750 },
        padRect: { left: 0, right: 750 },
      })
      await p.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
      await p.locator('#textarea-mindbox').fill('/_zoom')
      await p.locator('#textarea-mindbox').press('Shift+Enter')
      await expect.poll(() => p.evaluate(() => getComputedStyle(document.querySelector('.items')!).zoom)).toBe('1')
      await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 0 } })
      await expect.poll(() => p.evaluate(() => Math.round(document.querySelector('.header-container')!.getBoundingClientRect().top))).toBe(0)
      expect((await p.evaluate(geom)).initTime, 'Page zero inset keeps same document').toBe(pInit)
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 59, right: 21, bottom: 34 } })

      // Long modal in scrolled Page mode on short screen (844x340): full measured cover, zero scrollHeight growth, bounded scrollable modal
      const beforeScrollH = await p.evaluate(() => {
        document.documentElement.scrollTo(0, (document.querySelector('.header') as HTMLElement).offsetTop + 40)
        return document.documentElement.scrollHeight
      })
      await p.evaluate(() => {
        const lines = Array.from({ length: 40 }, (_, i) => `Short-screen modal line ${i + 1}`).join('\n\n')
        ;(window as any)._modal(lines, { confirm: 'Done', cancel: 'Cancel', style: 'max-height: calc(100dvh - 20px); overflow-y: auto' })
      })
      await expect(p.locator('.background.visible .modal')).toBeVisible({ timeout: 5_000 })
      const pm = await p.evaluate(() => {
        const bg = document.querySelector<HTMLElement>('.background.visible')!
        const m = document.querySelector<HTMLElement>('.background.visible .modal')!
        m.scrollTop = m.scrollHeight
        const bgR = bg.getBoundingClientRect()
        const mR = m.getBoundingClientRect()
        const btnR = m.querySelector('.button.confirm')!.getBoundingClientRect()
        return {
          pos: getComputedStyle(bg).position,
          scrollH: document.documentElement.scrollHeight,
          bg: { left: Math.round(bgR.left), top: Math.round(bgR.top), width: Math.round(bgR.width), height: Math.round(bgR.height) },
          m: { top: Math.round(mR.top), bottom: Math.round(mR.bottom), scrollable: m.scrollHeight > m.clientHeight },
          btnInSafe: btnR.top >= 59 && btnR.bottom <= 340 - 34,
        }
      })
      expect(pm.pos, 'Page cover stays position:absolute').toBe('absolute')
      expect(pm.scrollH, 'Page cover does not extend scrollHeight').toBeLessThanOrEqual(beforeScrollH + 1)
      expect(pm.bg, 'Page modal backdrop stays full screen').toEqual({ left: 0, top: 0, width: 844, height: 340 })
      expect(pm.m.scrollable && pm.m.top >= 59 && pm.m.bottom <= 340 - 34 && pm.btnInSafe, 'Page modal bounded, scrollable, actionable').toBe(true)
      await p.locator('.background.visible .modal .button.confirm').click()
      await expect(p.locator('.background.visible')).toHaveCount(0)
    } finally {
      await pageCtx.close()
      const [curItems, curInst] = await Promise.all([
        db.collection('items').where('user', '==', ADMIN.uid).get(),
        db.collection('instances').where('user', '==', ADMIN.uid).get(),
      ])
      await Promise.all([
        ...curItems.docs.filter(d => !keepItems.has(d.id)).map(d => d.ref.delete()),
        ...curInst.docs.filter(d => !keepInst.has(d.id)).map(d => d.ref.delete()),
        origUser.exists ? db.collection('users').doc(ADMIN.uid).set(origUser.data()!) : Promise.resolve(),
      ])
    }
  })

  test('focused WebKit shell-edges activation, negatives, and short-screen modal without Chromium emulation', async ({
    browser,
    browserName,
  }) => {
    const baseViewport = 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0'
    const coverViewport = `${baseViewport},viewport-fit=cover`
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
    try {
      await routeMarkEdges(context, browserName, u => u.pathname === '/')
      const page = await context.newPage()
      await page.goto('/#wk')
      await waitForApp(page)
      expect(
        await page.evaluate(() => ({
          marked: document.documentElement.hasAttribute('data-mindpage-edges'),
          translucent: document.documentElement.getAttribute('data-translucent'),
          viewport: [...document.querySelectorAll('meta[name="viewport"]')].map(m => m.getAttribute('content')),
          statusBar: document.querySelectorAll('meta[name="apple-mobile-web-app-status-bar-style"]').length,
          veil: document.querySelectorAll('.top-veil').length,
          veilBg: getComputedStyle(document.querySelector('.top-veil')!).backgroundColor,
          veilBlur: getComputedStyle(document.querySelector('.top-veil')!).backdropFilter || getComputedStyle(document.querySelector('.top-veil')!).getPropertyValue('-webkit-backdrop-filter') || 'none',
          probe: document.querySelectorAll('.edge-probe').length,
          overflowX: document.body.scrollWidth - document.body.clientWidth,
        })),
        'WebKit marked root activates head, clear veil, no probe, and zero overflow',
      ).toEqual({
        marked: true,
        translucent: 'active',
        viewport: [coverViewport],
        statusBar: 0,
        veil: 1,
        veilBg: 'rgba(0, 0, 0, 0)',
        veilBlur: 'none',
        probe: 0,
        overflowX: 0,
      })
      await page.locator('.header .backdrop').first().tap()
      await expect(page.locator('#textarea-mindbox')).toBeFocused()
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await page.setViewportSize({ width: 669, height: 320 })
      await page.evaluate(() => {
        const lines = Array.from({ length: 30 }, (_, i) => `WebKit modal line ${i + 1}`).join('\n\n')
        ;(window as any)._modal(lines, { confirm: 'OK', cancel: 'Cancel', style: 'max-height: 90vh; overflow-y: auto' })
      })
      await expect(page.locator('.background.visible .modal')).toBeVisible({ timeout: 5_000 })
      const wkModal = await page.evaluate(() => {
        const m = document.querySelector<HTMLElement>('.background.visible .modal')!
        const r = m.getBoundingClientRect()
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), scrollable: m.scrollHeight > m.clientHeight }
      })
      expect(wkModal.scrollable && wkModal.top >= 0 && wkModal.bottom <= 320, 'WebKit short-screen modal bounded and scrollable').toBe(true)
      await page.locator('.background.visible .modal .button.confirm').click()
      await expect(page.locator('.background.visible')).toHaveCount(0)

      await page.goto('/?')
      await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
      await waitForApp(page)
      expect(
        await page.evaluate(() => ({
          marked: document.documentElement.hasAttribute('data-mindpage-edges'),
          translucent: document.documentElement.getAttribute('data-translucent'),
          viewport: document.querySelector('meta[name="viewport"]')?.getAttribute('content'),
        })),
        'WebKit marked /? stays dormant',
      ).toEqual({ marked: true, translucent: null, viewport: baseViewport })
    } finally {
      await context.close()
    }
  })
})

test.describe('icons', () => {
  for (const host of ['localhost', 'mind.page']) {
    test(`are served for ${host}`, async ({ request }) => {
      const headers: Record<string, string> = host == 'localhost' ? {} : { Host: host }
      for (const [path, type] of [
        ['/favicon.ico', /image\/(x-icon|vnd\.microsoft\.icon)/], // express 5 serves the iana type
        ['/icon.png', /image\/(x-icon|vnd\.microsoft\.icon)/], // favicon.ico under another name
        ['/apple-touch-icon.png', /image\/png/],
      ] as [string, RegExp][]) {
        const res = await request.get(path, { headers })
        expect(res.status(), path).toBe(200)
        expect(res.headers()['content-type'], path).toMatch(type)
        expect((await res.body()).length, path).toBeGreaterThan(100)
      }
    })
  }
})

test('/server_id identifies the server process', async ({ request }) => {
  const a = await request.get('/server_id')
  expect(a.status()).toBe(200)
  expect(a.headers()['content-type']).toContain('text/plain')
  const id = await a.text()
  expect(id).toMatch(/^\w{8,}$/)
  expect(await (await request.get('/server_id')).text()).toBe(id)
})

test("every cdn loader precedes kit's bootstrap in the BUILT shell, vendored by the lane", async ({ request }) => {
  // tests/unit/app_html.spec.ts pins the exact loader list and their classic/parser-blocking
  // properties in the SOURCE shell. what it cannot see is kit's bootstrap moving above them —
  // %sveltekit.head% precedes those tags, and the bootstrap is generated, not written by hand.
  // this reads the built response and is the whole remaining guarantee: it replaces a browser test
  // that intercepted the c3 request and waited 1.5s to prove the app had not started.
  // a lane server serves the shell VENDORED (src/hooks.server.js under VENDOR_DIR, see
  // src/server/vendor_shell.js): every cdn loader of the source shell as its /vendor/<host>/ copy,
  // none of the vendored origins left, and the rewriter once before the first loader
  const source = readFileSync(resolve(repo, 'src/app.html'), 'utf8')
  const loader = /<script\b[^>]*\bsrc="(https:\/\/[^/"]+\/[^"]+|\/vendor\/[^/"]+\/[^"]+)"[^>]*>/g
  const expected = [...source.matchAll(loader)].map(m => m[1].replace(/^https:\/\/([^/]+)\//, '/vendor/$1/'))
  expect(expected.length, 'the source shell loads cdn scripts').toBeGreaterThan(0)
  expect(
    expected.every(src => src.startsWith('/vendor/')),
    'every source loader is vendored',
  ).toBe(true)
  const html = await (await request.get('/')).text()
  const bootstrap = html.search(/\/_app\/immutable\/entry\/start\.[^"']+/)
  expect(bootstrap, "kit's generated bootstrap is present").toBeGreaterThan(-1)
  // the built external scripts must be EXACTLY the source ones — comparing the lists catches a
  // dropped loader and a build-injected extra alike, where a per-source lookup would miss the
  // second — and every one of them must still be classic, parser-blocking and above the bootstrap
  const built = [...html.matchAll(loader)]
  expect(built.map(m => m[1])).toEqual(expected)
  for (const host of VENDOR_HOSTS) expect(html, `${host} is vendored`).not.toContain(`https://${host}/`)
  expect(html.split(REWRITER).length - 1, 'the rewriter once').toBe(1)
  expect(html.indexOf(REWRITER), 'the rewriter precedes the loaders').toBeLessThan(built[0].index!)
  for (const tag of built) {
    expect(tag[0], `${tag[1]} is still parser-blocking`).not.toMatch(/\basync\b|\bdefer\b/)
    expect(tag[0], `${tag[1]} is still a classic script`).not.toMatch(/type="module"/)
    expect(tag.index, `${tag[1]} precedes the bootstrap`).toBeLessThan(bootstrap)
  }
})

test('a plain server without VENDOR_DIR serves the shell as written', async () => {
  // a throwaway `node server.mjs` on a free port under the LANE'S environment minus the vendoring
  // (the run's throwaway home, the same scoped roots, the explicit loopback bind; the config
  // gives the lane servers these, not the worker process): the cdn loaders verbatim, no /vendor/
  // route named, no rewriter (a production build and the owner's local server are this case),
  // and still a scoped, authenticated fixture server (a file route refuses the bare request)
  test.setTimeout(60_000)
  const home = process.env.E2E_HOME
  expect(home, 'the run home (playwright.config.ts)').toBeTruthy()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    LOCAL_ROUTES_SCOPE: [repo, resolve(process.env.MIND_ITEMS_DIR ?? join(repo, '../mind.items'))].join(delimiter),
    HOST: '127.0.0.1',
    NO_HTTPS: '1',
    PORT: '0',
    NODE_ENV: 'production',
  }
  delete env.VENDOR_DIR
  delete env.VENDOR_UNLISTED
  delete env.FIREBASE_CONFIG
  const child = spawn('node', ['server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
  // one close promise for the startup failure and the teardown alike (a closed child never
  // emits again; a failed launch closes without exiting); a spawn error rejects the startup too
  const exited = new Promise<number | null>(done => child.once('close', code => done(code)))
  try {
    const port = await new Promise<number>((resolvePort, reject) => {
      let out = ''
      const seen = (chunk: Buffer) => {
        out += chunk
        const m = out.match(/listening on http:\/\/[^:\s]+:(\d+)/)
        if (m) resolvePort(Number(m[1]))
      }
      child.stdout.on('data', seen)
      child.stderr.on('data', seen)
      child.once('error', reject)
      void exited.then(code => reject(new Error(`the server exited ${code}: ${out}`)))
      setTimeout(() => reject(new Error(`no listening line in 30s: ${out}`)), 30_000).unref()
    })
    const base = `http://127.0.0.1:${port}`
    const html = await (await fetch(`${base}/`)).text()
    const source = readFileSync(resolve(repo, 'src/app.html'), 'utf8')
    const loader = /<script\b[^>]*\bsrc="(https:\/\/[^"]+)"[^>]*>/g
    const expected = [...source.matchAll(loader)].map(m => m[1])
    expect(expected.length).toBeGreaterThan(0)
    expect([...html.matchAll(loader)].map(m => m[1])).toEqual(expected)
    expect(html).not.toContain('/vendor/')
    expect(html).not.toContain('data-vendor-rewriter')
    expect((await fetch(`${base}/file/mind.page/package.json`)).status, 'authenticated').toBe(403)
    const outside = await fetch(`${base}/file_abs${resolve(repo, '..')}`, { headers: { 'x-mindpage-local-proxy': laneSecret() } })
    expect(outside.status, 'scoped: the checkouts\' parent is refused even to the secret').toBe(403)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
})

test('/file names a sibling checkout by its scope root when the cwd has none', async () => {
  // the file and watch routes map `/file/<name>/...` to the cwd's sibling `<name>` (the owner's
  // layout); under the scoped mode a scope root of that name wins, so a lane server started in
  // a checkout whose sibling is absent (a worktree with mind.page alone, the gate given
  // MIND_ITEMS_DIR) serves the previews of installed items instead of refusing them, which
  // raised a modal that blocked a tasks row (2026-09-21). A throwaway server: its PWD a path
  // beside no mind.items, its scope this checkout plus a temporary mind.items
  test.setTimeout(60_000)
  const home = process.env.E2E_HOME
  expect(home, 'the run home (playwright.config.ts)').toBeTruthy()
  const scratch = mkdtempSync(join(tmpdir(), 'lane-sibling-'))
  const items = join(scratch, 'mind.items')
  mkdirSync(items)
  writeFileSync(join(items, 'probe.md'), 'served from the scope root\n')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PWD: join(scratch, 'elsewhere', 'mind.page'), // the cwd-derived sibling does not exist
    LOCAL_ROUTES_SCOPE: [repo, items].join(delimiter),
    HOST: '127.0.0.1',
    NO_HTTPS: '1',
    PORT: '0',
    NODE_ENV: 'production',
  }
  delete env.VENDOR_DIR
  delete env.VENDOR_UNLISTED
  delete env.FIREBASE_CONFIG
  const child = spawn('node', ['server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = new Promise<number | null>(done => child.once('close', code => done(code)))
  try {
    const port = await new Promise<number>((resolvePort, reject) => {
      let out = ''
      const seen = (chunk: Buffer) => {
        out += chunk
        const m = out.match(/listening on http:\/\/[^:\s]+:(\d+)/)
        if (m) resolvePort(Number(m[1]))
      }
      child.stdout.on('data', seen)
      child.stderr.on('data', seen)
      child.once('error', reject)
      void exited.then(code => reject(new Error(`the server exited ${code}: ${out}`)))
      setTimeout(() => reject(new Error(`no listening line in 30s: ${out}`)), 30_000).unref()
    })
    const base = `http://127.0.0.1:${port}`
    const local = { 'x-mindpage-local-proxy': laneSecret() }
    const sibling = await fetch(`${base}/file/mind.items/probe.md`, { headers: local })
    expect(sibling.status, 'the sibling by its scope root').toBe(200)
    expect(await sibling.text()).toBe('served from the scope root\n')
    const own = await fetch(`${base}/file/mind.page/package.json`, { headers: local })
    expect(own.status, 'this checkout by its scope root').toBe(200)
    expect((await fetch(`${base}/file/mind.items/probe.md`)).status, 'still authenticated').toBe(403)
    expect((await fetch(`${base}/file/elsewhere/mind.items/probe.md`, { headers: local })).status, 'no other name').toBe(403)
  } finally {
    child.kill('SIGTERM')
    await exited
  }
})

test('item-style cdn loads reach the vendored route in the lane browser; a remote host fails', async ({ page }) => {
  // the runtime rewriter (src/server/vendor_shell.js) turns the absolute cdn urls item code
  // assigns (`script.src = ...` as in mind.items' load.js and todoer.js, a fetch) into the lane's
  // route; the browser's resolver refuses every remote host (playwright.config.ts), so a load can
  // only succeed through the route, and a script from a non-vendored host fails
  await page.goto('/')
  // the refusal reason of the remote load, from the browser: the resolver rule, not an http
  // error or an unsuitable response (which would also fire onerror with networking unrestricted)
  const failures: Record<string, string> = {}
  page.on('requestfailed', request => (failures[request.url()] = request.failure()?.errorText ?? ''))
  const result = await page.evaluate(async () => {
    const load = (src: string) =>
      new Promise<string>(done => {
        const script = document.createElement('script')
        script.src = src
        script.onload = () => done('loaded ' + script.getAttribute('src'))
        script.onerror = () => done('failed ' + script.getAttribute('src'))
        document.head.appendChild(script)
      })
    const jstat = await load('https://cdn.jsdelivr.net/npm/jstat/dist/jstat.min.js')
    const d3 = await fetch('https://cdn.jsdelivr.net/npm/d3@5.16.0/dist/d3.min.js')
    const remote = await load('https://example.com/nothing.js')
    return { jstat, jstatType: typeof (window as any).jStat, d3: [d3.ok, new URL(d3.url).pathname], remote }
  })
  expect(result.jstat).toBe('loaded /vendor/cdn.jsdelivr.net/npm/jstat/dist/jstat.min.js')
  expect(['function', 'object']).toContain(result.jstatType)
  expect(result.d3).toEqual([true, '/vendor/cdn.jsdelivr.net/npm/d3@5.16.0/dist/d3.min.js'])
  expect(result.remote).toBe('failed https://example.com/nothing.js')
  expect(failures['https://example.com/nothing.js'], 'refused by the resolver rule').toBe('net::ERR_NAME_NOT_RESOLVED')
})

// LANES (src/e2e_lanes.js): every lane's server reads its own project. two lane projects hold
// different values under the same ids; each server (its port) must serve its own for both the
// profile endpoint and the crawler page content — the default admin app is bound to the lane at
// the server bootstrap (src/server/app.mjs), and a first version bound only the content module
test('lanes: each server reads its own project, for profiles and for page content', async ({ request }) => {
  const lanes = E2E_LANES.slice(0, 2).map(lane => {
    const port = lanePort(lane)
    const project = laneProject(port, 'olcanswiki')
    const app = getApps().find(a => a.name == project) ?? initializeApp({ projectId: project }, project)
    return { port, project, db: getFirestore(app) }
  })
  expect(new Set(lanes.map(l => l.project)).size, 'two distinct lane projects').toBe(2)
  try {
    for (const [i, lane] of lanes.entries()) {
      await lane.db.collection('users').doc('e2e_lane_witness').set({ displayName: `lane witness ${i}` })
      await lane.db
        .collection('items')
        .doc('e2e-lane-witness')
        .set({
          user: 'lane_witness',
          time: Date.now(),
          text: `#e2e_lane_witness shared text of lane ${i}`,
          attr: { shared: { keys: ['public'], indices: { public: 0 } } },
        })
    }
    for (const [i, lane] of lanes.entries()) {
      expect(await (await request.get(`http://localhost:${lane.port}/user/e2e_lane_witness`)).text(), `lane ${i} profile`).toBe(`lane witness ${i}`)
      const html = await (
        await request.get(`http://localhost:${lane.port}/?shared=lane_witness/public`, { headers: { 'X-Forwarded-Host': 'mind.page' } })
      ).text()
      expect(html, `lane ${i} page content`).toContain(`shared text of lane ${i}`)
      expect(html, `lane ${i} never serves the other lane's content`).not.toContain(`shared text of lane ${1 - i}`)
    }
  } finally {
    for (const lane of lanes) {
      await lane.db.collection('users').doc('e2e_lane_witness').delete()
      await lane.db.collection('items').doc('e2e-lane-witness').delete()
    }
  }
})

test.describe('/user/<uid>', () => {
  test('returns the display name, preferring the custom one', async ({ request }) => {
    expect(await (await request.get(`/user/${ADMIN.uid}`)).text()).toBe('Olcan (seeded)')
    // a profile-only uid (see the fixture boundary note in seed.mjs)
    expect(await (await request.get(`/user/${PROFILE_ONLY.uid}`)).text()).toBe(PROFILE_ONLY.custom)
  })

  test('returns an empty name for unknown users and 400 for invalid paths', async ({ request }) => {
    const unknown = await request.get('/user/nosuchuser')
    expect(unknown.status()).toBe(200)
    expect(await unknown.text()).toBe('')
    const invalid = await request.get('/user/not-a-uid!')
    expect(invalid.status()).toBe(400)
    expect(await invalid.text()).toContain('invalid user path')
  })
})

test.describe('webhooks', () => {
  test('/webhooks stores the payload for the user', async ({ request }) => {
    const body = { event: 'e2e', n: 1 }
    const res = await request.post(`/webhooks?user=${ALICE.uid}&source=e2e`, { data: body })
    expect(res.status()).toBe(200)
    await expect
      .poll(async () => {
        const snap = await firestore().collection('webhooks').where('user', '==', ALICE.uid).get()
        return snap.docs.map((d: any) => d.data())
      })
      .toMatchObject([{ user: ALICE.uid, source: 'e2e', body }])
  })

  test('/webhooks requires a user and answers crc challenges', async ({ request }) => {
    const missing = await request.post('/webhooks', { data: {} })
    expect(missing.status()).toBe(400)
    expect(await missing.text()).toContain('missing user')
    const crc = await request.get('/webhooks?crc_token=token123&crc_key=key456')
    expect(crc.status()).toBe(200)
    expect(await crc.json()).toEqual({
      response_token: 'sha256=' + createHmac('sha256', 'key456').update('token123').digest('base64'),
    })
  })

  test('/github_webhooks stores the payload', async ({ request }) => {
    const body = { ref: 'refs/heads/e2e', repository: { full_name: 'olcan/e2e' } }
    expect((await request.post('/github_webhooks', { data: body })).status()).toBe(200)
    await expect
      .poll(async () => (await firestore().collection('github_webhooks').get()).docs.map((d: any) => d.data().body))
      .toContainEqual(body)
  })
})

test.describe('cors proxy', () => {
  // /proxy/<backend>/<path> forwards to the backend (following redirects there), see server.ts
  let backend: Server
  let origin: string
  test.beforeAll(async () => {
    backend = createServer((req, res) => {
      let body = ''
      req.on('data', chunk => (body += chunk))
      req.on('end', () => {
        if (req.url == '/redirect') {
          res.writeHead(302, { Location: '/echo?from=redirect' })
          return res.end()
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            type: req.headers['content-type'] ?? null,
            body,
            secret_header: req.headers['x-mindpage-local-proxy'] ?? null, // must never arrive
          }),
        )
      })
    })
    await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve))
    const address = backend.address()
    origin = `http://127.0.0.1:${typeof address == 'object' && address ? address.port : 0}`
  })
  test.afterAll(() => new Promise<void>(resolve => backend.close(() => resolve())))

  // these are NON-BROWSER callers (playwright's request context sends no Origin and no fetch
  // metadata); every caller, browser or not, presents the lane's secret, which the gate consumes:
  // the backend never sees it
  let local: Record<string, string>
  test.beforeAll(() => {
    local = { 'x-mindpage-local-proxy': laneSecret() }
  })

  test('forwards requests with their path, query and body, the secret consumed', async ({ request }) => {
    const get = await request.get(`/proxy/${origin}/echo?x=1`, { headers: local })
    expect(get.status()).toBe(200)
    expect(await get.json()).toMatchObject({ method: 'GET', url: '/echo?x=1', secret_header: null })
    const post = await request.post(`/proxy/${origin}/echo`, { data: { a: 1 }, headers: local })
    expect(await post.json()).toMatchObject({ method: 'POST', url: '/echo', type: 'application/json', body: '{"a":1}' })
  })

  test('returns a backend redirect unfollowed (the scoped lane) and tolerates a collapsed scheme slash', async ({
    request,
  }) => {
    // the lane servers are SCOPED (playwright.config.ts): a redirect is returned to the caller
    // rather than followed (it could leave the loopback backends the scope allows); the
    // owner's unscoped servers keep following redirects
    const redirected = await request.get(`/proxy/${origin}/redirect`, { maxRedirects: 0, headers: local })
    expect(redirected.status()).toBe(302)
    expect(redirected.headers()['location']).toBe('/echo?from=redirect')
    const collapsed = await request.get(`/proxy/${origin.replace('://', ':/')}/echo`, { headers: local })
    expect(await collapsed.json()).toMatchObject({ url: '/echo' })
  })

  test('refuses an absent or wrong secret whatever the headers say', async ({ request }) => {
    // vault design mind_task_agents 9.9: forged browser metadata does not authorize forwarding
    const cases: Record<string, string>[] = [
      {},
      { 'x-mindpage-local-proxy': '1' }, // the pre-secret opt-in value
      { 'x-mindpage-local-proxy': 'wrong' },
      { 'x-mindpage-local-proxy': local['x-mindpage-local-proxy'] + 'x' },
      { 'sec-fetch-site': 'same-origin' },
      { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' },
    ]
    for (const headers of cases) {
      const refused = await request.get(`/proxy/${origin}/echo`, { headers, failOnStatusCode: false })
      expect(refused.status(), JSON.stringify(Object.keys(headers))).toBe(403)
    }
  })
})

test.describe('localhost-only dev routes', () => {
  // the routes that serve HOST FILES take the proxy's secret (design 9.9; the alias and
  // credential cases run over the actual middleware in tests/unit/file_routes.spec.ts)
  let local: Record<string, string>
  test.beforeAll(() => {
    local = { 'x-mindpage-local-proxy': laneSecret() }
  })

  test('/file_abs serves local files to the secret and /preview a localStorage viewer', async ({ request }) => {
    const refused = await request.get(`/file_abs${resolve(repo, 'package.json')}`, { failOnStatusCode: false })
    expect(refused.status(), 'no secret').toBe(403)
    const abs = await request.get(`/file_abs${resolve(repo, 'package.json')}`, { headers: local })
    expect(abs.status()).toBe(200)
    expect(await abs.text()).toBe(readFileSync(resolve(repo, 'package.json'), 'utf8'))
    const preview = await request.get('/preview')
    expect(preview.status()).toBe(200)
    expect(await preview.text()).toContain('localStorage.getItem(')
  })

  test('/file serves the sibling mind.items checkout to the secret in the scoped lane, never the parent', async ({ request }) => {
    // the lane server's scope has two roots (playwright.config.ts): its own checkout and the
    // sibling mind.items checkout, the gate's install and preview seam (the app fetches the
    // previews of installed items through /file/mind.items/...); their parent is not a root
    const sibling = resolve(repo, '../mind.items/tester.md')
    test.skip(!existsSync(sibling), 'no ../mind.items checkout')
    expect((await request.get('/file/mind.items/tester.md', { failOnStatusCode: false })).status()).toBe(403)
    const file = await request.get('/file/mind.items/tester.md', { headers: local })
    expect(file.status()).toBe(200)
    expect(await file.text()).toBe(readFileSync(sibling, 'utf8'))
    const own = await request.get('/file/mind.page/package.json', { headers: local })
    expect(own.status()).toBe(200)
    expect((await request.get(`/file_abs${resolve(repo, '..')}`, { headers: local, failOnStatusCode: false })).status()).toBe(403)
  })

  test("the app's own fetch carries the lane secret: the preview seam works in a lane browser", async ({ page }) => {
    // the lane's browser origin is provisioned with the run's secret (playwright.config.ts, the
    // storage state), and the app's fetch wrapper attaches it to the file routes, so the app's
    // preview fetches of installed items (/file/mind.items/<name>.md) succeed as they did before
    // the routes were authenticated (a refused preview raises a modal that blocked a tasks row)
    test.skip(!existsSync(resolve(repo, '../mind.items/tester.md')), 'no ../mind.items checkout')
    await page.goto('/')
    await waitForApp(page) // the wrapper is installed by the app's boot, not by the load event
    const statuses = await page.evaluate(async () => [
      (await fetch('/file/mind.items/tester.md')).status,
      (await fetch('/file/mind.page/package.json')).status,
    ])
    expect(statuses).toEqual([200, 200])
  })

  test('are not available on other hosts', async ({ request }) => {
    const res = await request.get(`/file_abs${resolve(repo, 'package.json')}`, {
      headers: { Host: 'mind.page', ...local },
    })
    expect(res.status()).toBe(404)
  })

  test('never serve the proxy secret, secret or not', async ({ request }) => {
    const secretPath = resolve(process.env.E2E_HOME!, '.mindpage', 'proxy_secret')
    for (const headers of [{}, local]) {
      const res = await request.get(`/file_abs${secretPath}`, { headers, failOnStatusCode: false })
      expect(res.status()).toBe(403)
      expect((await res.text()).includes(local['x-mindpage-local-proxy'])).toBe(false)
    }
  })
})

test('a rejected WebSocket upgrade never reaches the backend', async () => {
  // round-18 finding 1: destroying the CLIENT socket does not stop the proxy — node keeps calling
  // its listener, so the outbound connection was still made and cookies forwarded (blind SSRF).
  // the question is therefore what the BACKEND saw, and it must be asked after a settling delay:
  // an earlier version checked the counter immediately, before the outbound request could land.
  // round-19 finding 5: a loopback ADDRESS only identifies the browser process. any page on any
  // origin can open a WebSocket to 127.0.0.1, and a WebSocket has no CORS response gate, so the
  // hostile-origin case below completed its handshake and made the outbound request
  const http = await import('http')
  const os = await import('os')
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find(i => i && i.family == 'IPv4' && !i.internal)?.address
  const seen: string[] = []
  const sockets: any[] = []
  const secret = laneSecret()
  const backend = http.createServer((_req, res) => res.end('ok'))
  backend.on('upgrade', (req, socket) => {
    // the header the gate consumed must never arrive (recorded by name, asserted below)
    seen.push(`${req.url} cookie=${req.headers.cookie ?? 'none'} secret=${req.headers['x-mindpage-local-proxy'] ?? 'none'}`)
    sockets.push(socket)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  })
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', () => resolve()))
  const port = (backend.address() as any).port // dynamic: a fixed port collides across runs
  const upgrade = (host: string, origin?: string, withSecret = true) =>
    new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve('timeout'), 4_000)
      const done = (outcome: string) => {
        clearTimeout(timer) // otherwise the run is held open by an armed timer
        resolve(outcome)
      }
      const req = http.request({
        host,
        port: 3100,
        path: `/proxy/ws://127.0.0.1:${port}/mutate?q=1`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Cookie: '__session=victim-cookie',
          ...(origin ? { Origin: origin } : {}),
          ...(withSecret ? { 'x-mindpage-local-proxy': secret } : {}),
        },
      })
      req.on('upgrade', (_res, socket) => {
        sockets.push(socket)
        done('upgraded')
      })
      req.on('error', e => done(`refused:${(e as any).code}`))
      req.on('response', res => done(`http:${res.statusCode}`))
      req.end()
    })
  try {
    // ALLOWED: the request's OWN origin — same scheme, same host, same port. the previous version
    // connected to 127.0.0.1 while sending Origin: http://localhost:3100 and asserted that this
    // MISMATCH upgrades, so what it pinned was a cross-origin request being accepted
    expect(await upgrade('127.0.0.1', 'http://127.0.0.1:3100'), 'same-origin loopback keeps proxying').toBe(
      'upgraded'
    )
    expect(seen.length, 'the backend served the allowed upgrade').toBe(1)
    expect(seen[0], 'the secret header was consumed before the upgrade').toContain(' secret=none')
    // same-origin WITHOUT the secret: refused (vault design mind_task_agents 9.9)
    expect(await upgrade('127.0.0.1', 'http://127.0.0.1:3100', false), 'no secret').toMatch(/^refused:/)
    // REFUSED, all from a loopback process: a hostile page, and two origins that differ from the
    // request's own only by host or by port. comparing hostnames alone accepted both of the latter.
    // a timeout is NOT accepted as equivalent to a refusal — it cannot tell "gate closed" from
    // "still connecting"
    expect(await upgrade('127.0.0.1', 'https://attacker.example'), 'foreign origin').toMatch(/^refused:/)
    expect(await upgrade('127.0.0.1', 'http://localhost:3100'), 'host mismatch').toMatch(/^refused:/)
    expect(await upgrade('127.0.0.1', 'http://127.0.0.1:9999'), 'port mismatch').toMatch(/^refused:/)
    // a browser can omit Origin entirely (GET/HEAD navigations, no-cors): without the secret,
    // absence fails closed; with it, the caller is a local tool and the upgrade proxies
    expect(await upgrade('127.0.0.1', undefined, false), 'no origin, no secret').toMatch(/^refused:/)
    expect(await upgrade('127.0.0.1'), 'no origin, the secret: a local tool').toBe('upgraded')
    if (lan) expect(await upgrade(lan, 'http://127.0.0.1:3100'), 'non-loopback caller').toMatch(/^refused:/)
    // ONE quiet window for every rejected probe above, rather than one per probe
    await new Promise(resolve => setTimeout(resolve, 1_500))
    expect(seen, 'the backend saw nothing from any rejected caller').toHaveLength(2)
    expect(seen.every(line => line.endsWith(' secret=none')), 'no upgrade carried the header').toBe(true)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => backend.close(() => resolve()))
  }
})

test('the generic proxy refuses every caller that is not a same-origin local one', async () => {
  // an earlier version made two LOOPBACK requests and saw two 200s, so despite its name it never
  // observed a refusal. round-20 finding 4 then showed the address is not the only question: a
  // browser omits Origin on GET/HEAD navigations and no-cors requests, and review reproduced a
  // cross-site request with no Origin being proxied, cookie and all. a canary backend answers what
  // actually reached it
  const http = await import('http')
  const os = await import('os')
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find(i => i && i.family == 'IPv4' && !i.internal)?.address
  const seen: string[] = []
  const backend = http.createServer((req, res) => {
    seen.push(`${req.url} cookie=${req.headers.cookie ?? 'none'}`)
    res.end('canary')
  })
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', () => resolve()))
  const port = (backend.address() as any).port
  const proxied = (host: string, headers: Record<string, string>) =>
    new Promise<number>(resolve => {
      const req = http.get(
        { host, port: 3100, path: `/proxy/http://127.0.0.1:${port}/probe`, headers },
        res => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', () => resolve(0))
    })
  try {
    // ALLOWED: a same-origin browser request and a local tool, each with the lane's secret
    const auth = { 'x-mindpage-local-proxy': laneSecret() }
    expect(await proxied('127.0.0.1', { 'sec-fetch-site': 'same-origin', ...auth }), 'same-origin').toBe(200)
    expect(await proxied('127.0.0.1', auth), 'a local tool with the secret').toBe(200)
    expect(seen).toHaveLength(2)
    seen.length = 0
    // REFUSED: the secret missing or the pre-secret opt-in value, whatever else is claimed
    expect(await proxied('127.0.0.1', { 'sec-fetch-site': 'same-origin' }), 'same-origin, no secret').toBe(403)
    expect(await proxied('127.0.0.1', { 'x-mindpage-local-proxy': '1' }), 'the old opt-in value').toBe(403)
    // REFUSED: THE reproduced exploit — cross-site, no Origin, carrying our cookie. a top-level
    // navigation of this shape would serve attacker html under our own local origin
    expect(
      await proxied('127.0.0.1', { 'sec-fetch-site': 'cross-site', cookie: '__session=victim' }),
      'cross-site with no origin'
    ).toBe(403)
    expect(await proxied('127.0.0.1', { 'sec-fetch-site': 'none' }), 'user-initiated navigation').toBe(403)
    expect(await proxied('127.0.0.1', {}), 'neither origin nor fetch metadata: fail closed').toBe(403)
    expect(await proxied('127.0.0.1', { origin: 'https://attacker.example' }), 'foreign origin').toBe(403)
    if (lan)
      // a non-loopback caller cannot even connect: the lane server binds 127.0.0.1 alone
      // (vault design mind_task_agents 9.7); the gate's own address check is the unit table's
      expect(
        await proxied(lan, {
          'x-forwarded-for': '127.0.0.1',
          'x-forwarded-host': 'localhost',
          host: 'localhost',
          'sec-fetch-site': 'same-origin',
          ...auth,
        }),
        'a non-loopback caller, whatever it claims in headers'
      ).toBe(0)
    expect(seen, 'the backend saw nothing from any refused caller').toEqual([])
  } finally {
    await new Promise<void>(resolve => backend.close(() => resolve()))
  }
})
