import { expect, test } from '@playwright/test'
import { readFileSync } from 'fs'
import { runInNewContext } from 'vm'

// the app shell's script ORDER is what stops item code evaluating before the globals it uses exist:
// kit's bootstrap is an inline import(), which unlike sapper's classic bundle tag is not
// parser-ordered, so the cdn tags must sit ABOVE the app container.
//
// this pins the EXACT loaders. an earlier version searched broad substrings, and review's mutation
// testing showed that removing mathjax, d3, c3, graphviz or the core highlight loader individually
// still left it green — comments, css, configuration and auxiliary language scripts satisfied the
// tokens, and d3 was not checked at all.
//
// it cannot see kit's BOOTSTRAP, which is generated rather than written here and sits after
// %sveltekit.head% — above these tags in the source. that half is asserted against the built
// response in tests/e2e/server.spec.ts
const html = readFileSync(new URL('../../src/app.html', import.meta.url), 'utf8')

// every global the item runtime reaches for, by exact url: removing or downgrading one is then a
// deliberate edit to this list rather than something a substring search can absorb
const REQUIRED_LOADERS = [
  'https://cdnjs.cloudflare.com/ajax/libs/mathjax/3.1.2/es5/tex-svg.min.js',
  'https://cdn.jsdelivr.net/npm/d3@5.16.0/dist/d3.min.js',
  'https://cdn.jsdelivr.net/npm/c3@0.7.2/c3.min.js',
  'https://unpkg.com/@hpcc-js/wasm@0.3.11/dist/index.min.js',
  'https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11.9.0/build/highlight.min.js',
]

test('every required cdn loader is present, classic, parser-blocking, and above the app container', () => {
  const body = html.indexOf('%sveltekit.body%')
  expect(body, '%sveltekit.body% is present').toBeGreaterThan(-1)
  for (const src of REQUIRED_LOADERS) {
    const tag = html.match(new RegExp(`<script\\b[^>]*\\bsrc="${src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`))
    expect(tag, `${src} is loaded by the shell`).toBeTruthy()
    expect(tag!.index, `${src} precedes the app container`).toBeLessThan(body)
    // async/defer or type=module would release the parser and reopen exactly this race
    expect(tag![0], `${src} is parser-blocking`).not.toMatch(/\basync\b|\bdefer\b/)
    expect(tag![0], `${src} is a classic script`).not.toMatch(/type="module"/)
  }
  // and nothing ELSE that loads over https may sit below the container either; every remote
  // script carries crossorigin="anonymous" so errors inside it keep their file and line
  for (const script of html.matchAll(/<script\b[^>]*\bsrc="(https:\/\/[^"]+)"[^>]*>/g)) {
    expect(script.index, `${script[1]} precedes the app container`).toBeLessThan(body)
    expect(script[0], `${script[1]} loads with CORS`).toMatch(/\bcrossorigin="anonymous"/)
  }
})

test('shell-edges head script follows the single viewport tag, precedes styles and width probe, and activates only on marked top-level exact root', () => {
  const vpMatch = html.match(/<meta name="viewport"(?=[\s/>])[^>]*>/g) ?? []
  expect(vpMatch, 'single viewport meta tag').toHaveLength(1)
  const vpTag = vpMatch[0]!
  const vpEnd = html.indexOf(vpTag) + vpTag.length
  const afterVp = html.slice(vpEnd)
  const scriptMatch = afterVp.match(/^\s*<script>([\s\S]*?)<\/script>/)
  expect(scriptMatch, 'inline shell-edges script immediately follows viewport tag').toBeTruthy()
  const scriptEnd = vpEnd + scriptMatch![0].length
  const noComments = html.replace(/<!--[\s\S]*?-->/g, m => ' '.repeat(m.length))
  const firstStylesheet = noComments.search(/<link\b[^>]*\brel="stylesheet"[^>]*>/)
  expect(firstStylesheet, 'first actual stylesheet link exists').toBeGreaterThan(-1)
  expect(scriptEnd, 'precedes first actual stylesheet').toBeLessThan(firstStylesheet)
  expect(scriptEnd, 'precedes width probe').toBeLessThan(html.indexOf('classic-scrollbars'))
  const code = scriptMatch![1]
  const base = 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0'
  const runCase = (opts: { marked?: boolean; href: string; origin?: string; framed?: boolean; build1?: boolean; viewport?: string }) => {
    const attrs = new Map<string, string>()
    if (opts.marked) attrs.set('data-mindpage-edges', '')
    let vpContent = opts.viewport ?? base
    const vpEl = { getAttribute: (k: string) => (k === 'content' ? vpContent : null), setAttribute: (k: string, v: string) => { if (k === 'content') vpContent = v } }
    const dataset: Record<string, string> = {}
    const selfObj: Record<string, unknown> = opts.build1 ? { webkit: { messageHandlers: { mindPageAuthV1: { postMessage() {} } } } } : {}
    runInNewContext(code, {
      self: selfObj,
      top: opts.framed ? {} : selfObj,
      location: { href: opts.href, origin: opts.origin ?? 'https://olcan.com' },
      document: {
        documentElement: { hasAttribute: (k: string) => attrs.has(k), dataset },
        querySelector: (s: string) => (s === 'meta[name="viewport"]' ? vpEl : null),
      },
    })
    return { viewport: vpContent, translucent: dataset.translucent ?? null }
  }
  expect(runCase({ marked: true, href: 'https://olcan.com/' }), 'marked root').toEqual({ viewport: `${base},viewport-fit=cover`, translucent: 'active' })
  expect(runCase({ marked: true, href: 'https://olcan.com/#item/1' }), 'marked root with fragment').toEqual({ viewport: `${base},viewport-fit=cover`, translucent: 'active' })
  expect(runCase({ marked: true, href: 'https://olcan.com/', viewport: `${base},viewport-fit=cover` }), 'idempotent cover append').toEqual({ viewport: `${base},viewport-fit=cover`, translucent: 'active' })
  for (const [label, opts] of [
    ['marked /?', { marked: true, href: 'https://olcan.com/?' }],
    ['marked /?user=anonymous', { marked: true, href: 'https://olcan.com/?user=anonymous' }],
    ['marked /t/', { marked: true, href: 'https://olcan.com/t/' }],
    ['marked iframe', { marked: true, href: 'https://olcan.com/', framed: true }],
    ['unmarked root', { marked: false, href: 'https://olcan.com/' }],
    ['build 1 handler only', { marked: false, href: 'https://olcan.com/', build1: true }],
  ] as const) {
    expect(runCase(opts), label).toEqual({ viewport: base, translucent: null })
  }
})
