import { expect, test, type Page } from '@playwright/test'
import { createServer } from 'http'
import { loadAnonymous } from './helpers.js'

// Cross-origin script errors without CORS (e.g. scripts injected by a third-party browser such as
// HalfSheet on iOS, extensions, or libraries loaded without crossorigin) arrive at window `error`
// masked as bare `'Script error.'` with empty filename, lineno 0, colno 0, and error === null.
// `onError` in index.svelte counts them per page load, logs one console.warn at 1, 10, 100 and
// 1000, and returns without console.error or opening a modal while the loading spinner is up.
//
// Offline cross-origin seam: the lane serves the app on `http://localhost:<lanePort>`, and this
// spec starts a loopback script server on `http://127.0.0.1:<ephemeralPort>` (different host and
// port -> cross-origin, while both localhost and 127.0.0.1 are excluded from Chromium's offline
// host-resolver rule and work identically in WebKit).

const SCRIPT_BODY = "throw new Error('cross-origin probe boom');\n"

type ErrorShape = {
  type: string
  message: string
  filename: string
  lineno: number
  colno: number
  errorIsNull: boolean
  hasError: boolean
}

const warnLine = (n: number) =>
  `${n} script error${n == 1 ? '' : 's'} w/o details so far, from a script outside this page (the browser's own, an extension, or a library loaded w/o crossorigin)`

async function startScriptServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/boom.js') return void res.writeHead(404).end('not found')
    const headers: Record<string, string> = {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
    }
    if (url.searchParams.get('cors') === '1') headers['access-control-allow-origin'] = '*'
    res.writeHead(200, headers).end(SCRIPT_BODY)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

async function loadScript(page: Page, src: string, crossOrigin?: string) {
  return page.evaluate(
    ({ src, crossOrigin }) =>
      new Promise<'load' | 'error'>(resolve => {
        const script = document.createElement('script')
        if (crossOrigin) script.crossOrigin = crossOrigin
        script.src = src
        script.onload = () => resolve('load')
        script.onerror = () => resolve('error')
        document.head.appendChild(script)
      }),
    { src, crossOrigin },
  )
}

async function flushConsole(page: Page) {
  const marker = `__script_errors_flush_${Math.random().toString(36).slice(2)}`
  const seen = page.waitForEvent('console', msg => msg.text() === marker)
  await page.evaluate(m => console.log(m), marker)
  await seen
}

const modalVisible = (page: Page) =>
  page.evaluate(() => Boolean((window as unknown as { _modal_visible?: () => boolean })._modal_visible?.()))

test('masked cross-origin script errors warn at 1 and 10 without console.error or modal; CORS errors stay detailed', async ({
  page,
}) => {
  const scripts = await startScriptServer()
  try {
    await loadAnonymous(page)
    expect(await page.evaluate(() => location.hostname)).toBe('localhost')

    // Capture the raw ErrorEvent shape as the page sees it, alongside browser console output.
    await page.evaluate(() => {
      const seen: ErrorShape[] = []
      ;(window as unknown as { __seenErrors: ErrorShape[] }).__seenErrors = seen
      window.addEventListener('error', e => {
        seen.push({
          type: e.type,
          message: e.message,
          filename: e.filename,
          lineno: e.lineno,
          colno: e.colno,
          errorIsNull: e.error === null,
          hasError: Boolean(e.error),
        })
      })
    })
    const warns: string[] = []
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'warning') warns.push(msg.text())
      if (msg.type() === 'error') errors.push(msg.text())
    })
    const beforeConsole = await page.evaluate(() => ({
      warns: document.querySelectorAll('.console .console-warn').length,
      errors: document.querySelectorAll('.console .console-error').length,
    }))

    for (let i = 1; i <= 12; i++) {
      expect(await loadScript(page, `${scripts.origin}/boom.js?i=${i}`), `masked load ${i}`).toBe('load')
    }
    await flushConsole(page)

    const maskedEvents = await page.evaluate(
      () => (window as unknown as { __seenErrors: ErrorShape[] }).__seenErrors.slice(),
    )
    expect(maskedEvents).toHaveLength(12)
    for (const ev of maskedEvents) {
      expect(ev).toEqual({
        type: 'error',
        message: 'Script error.',
        filename: '',
        lineno: 0,
        colno: 0,
        errorIsNull: true,
        hasError: false,
      })
    }

    expect(warns).toEqual([warnLine(1), warnLine(10)])
    expect(errors).toEqual([])
    expect(await modalVisible(page)).toBe(false)
    await expect(page.locator('.background.visible .modal')).toHaveCount(0)

    const afterMaskedConsole = await page.evaluate(
      ({ beforeWarns, beforeErrors }) => ({
        warns: [...document.querySelectorAll('.console .console-warn')].slice(beforeWarns).map(n => n.textContent ?? ''),
        errors: [...document.querySelectorAll('.console .console-error')].slice(beforeErrors).map(n => n.textContent ?? ''),
      }),
      { beforeWarns: beforeConsole.warns, beforeErrors: beforeConsole.errors },
    )
    expect(afterMaskedConsole.warns).toEqual([warnLine(1), warnLine(10)])
    expect(afterMaskedConsole.errors).toEqual([])

    // Same throwing script loaded with crossorigin="anonymous" and an allowing ACAO header:
    // its details survive and reach console.error unchanged.
    const corsUrl = `${scripts.origin}/boom.js?cors=1`
    expect(await loadScript(page, corsUrl, 'anonymous'), 'cors load').toBe('load')
    await flushConsole(page)

    const allEvents = await page.evaluate(
      () => (window as unknown as { __seenErrors: ErrorShape[] }).__seenErrors.slice(),
    )
    expect(allEvents).toHaveLength(13)
    const detailed = allEvents[12]
    expect(detailed.type).toBe('error')
    expect(detailed.message).toContain('cross-origin probe boom')
    expect(detailed.filename).toBe(corsUrl)
    expect(detailed.lineno).toBe(1)
    expect(detailed.colno).toBeGreaterThan(0)
    expect(detailed.errorIsNull).toBe(false)
    expect(detailed.hasError).toBe(true)

    expect(warns).toEqual([warnLine(1), warnLine(10)])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('cross-origin probe boom')
    expect(errors[0]).toContain('(line:1, col:')
    expect(await modalVisible(page)).toBe(false)
  } finally {
    await scripts.close()
  }
})

test('while the loading spinner is up, a masked script error opens no modal and a detailed one still does', async ({
  page,
}) => {
  const scripts = await startScriptServer()
  try {
    // Hold the first scroll to the header (`headerScrolled` stays false in index.svelte) so
    // consolediv is mounted and initialized while the loading spinner remains visible. Navigating
    // with a hash suppresses the anonymous welcome dialog.
    await page.addInitScript(() => {
      const scrollTo = Element.prototype.scrollTo as (this: Element, ...args: unknown[]) => void
      Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
        if (this === document.body) return
        return scrollTo.apply(this, args)
      }
    })

    await page.goto('/#spinner_check')
    await expect.poll(() => page.evaluate(() => window._init_time > 0), { timeout: 60_000 }).toBe(true)
    await expect(page.locator('.console')).toBeAttached()
    await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
    expect(await modalVisible(page)).toBe(false)
    await expect(page.locator('.background.visible .modal')).toHaveCount(0)

    const warns: string[] = []
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'warning') warns.push(msg.text())
      if (msg.type() === 'error') errors.push(msg.text())
    })

    expect(await loadScript(page, `${scripts.origin}/boom.js?spinner=masked`)).toBe('load')
    await flushConsole(page)
    await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
    expect(await modalVisible(page), 'masked error opens no modal while spinner is up').toBe(false)
    await expect(page.locator('.background.visible .modal')).toHaveCount(0)
    expect(warns).toEqual([warnLine(1)])
    expect(errors).toEqual([])

    const corsUrl = `${scripts.origin}/boom.js?cors=1&spinner=detailed`
    expect(await loadScript(page, corsUrl, 'anonymous')).toBe('load')
    await flushConsole(page)
    await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
    expect(await modalVisible(page), 'detailed error still opens a modal while spinner is up').toBe(true)
    await expect(page.locator('.background.visible .modal')).toBeVisible()
    await expect(page.locator('.background.visible .modal')).toContainText('cross-origin probe boom')
    expect(warns).toEqual([warnLine(1)])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('cross-origin probe boom')
    expect(errors[0]).toContain('(line:1, col:')
  } finally {
    await scripts.close()
  }
})
