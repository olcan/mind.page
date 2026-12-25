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
    const desc = Object.getOwnPropertyDescriptor(selfObj, '_warn_diagnostic')
    return {
      viewport: vpContent,
      translucent: dataset.translucent ?? null,
      diag: desc
        ? {
            fn: typeof desc.value === 'function',
            take: typeof (desc.value as { take?: unknown })?.take === 'function',
            writable: desc.writable,
            configurable: desc.configurable,
            enumerable: desc.enumerable,
          }
        : null,
    }
  }
  const activeDiag = { fn: true, take: true, writable: false, configurable: true, enumerable: false }
  expect(runCase({ marked: true, href: 'https://olcan.com/' }), 'marked root').toEqual({
    viewport: `${base},viewport-fit=cover`,
    translucent: 'active',
    diag: activeDiag,
  })
  expect(runCase({ marked: true, href: 'https://olcan.com/#item/1' }), 'marked root with fragment').toEqual({
    viewport: `${base},viewport-fit=cover`,
    translucent: 'active',
    diag: activeDiag,
  })
  expect(runCase({ marked: true, href: 'https://olcan.com/', viewport: `${base},viewport-fit=cover` }), 'idempotent cover append').toEqual({
    viewport: `${base},viewport-fit=cover`,
    translucent: 'active',
    diag: activeDiag,
  })
  for (const [label, opts] of [
    ['marked /?', { marked: true, href: 'https://olcan.com/?' }],
    ['marked /?user=anonymous', { marked: true, href: 'https://olcan.com/?user=anonymous' }],
    ['marked /t/', { marked: true, href: 'https://olcan.com/t/' }],
    ['marked iframe', { marked: true, href: 'https://olcan.com/', framed: true }],
    ['unmarked root', { marked: false, href: 'https://olcan.com/' }],
    ['build 1 handler only', { marked: false, href: 'https://olcan.com/', build1: true }],
  ] as const) {
    expect(runCase(opts), label).toEqual({ viewport: base, translucent: null, diag: null })
  }
})

test('head _warn_diagnostic stub filters inputs without coercion or logging, caps intake at 4, and detaches on one-shot take()', () => {
  const vpTag = html.match(/<meta name="viewport"(?=[\s/>])[^>]*>/)![0]
  const scriptMatch = html.slice(html.indexOf(vpTag) + vpTag.length).match(/^\s*<script>([\s\S]*?)<\/script>/)
  expect(scriptMatch).toBeTruthy()
  const code = scriptMatch![1]

  const createStub = (href = 'https://olcan.com/') => {
    const logged: unknown[][] = []
    const fakeConsole = {
      log: (...a: unknown[]) => logged.push(['log', ...a]),
      warn: (...a: unknown[]) => logged.push(['warn', ...a]),
      error: (...a: unknown[]) => logged.push(['error', ...a]),
      info: (...a: unknown[]) => logged.push(['info', ...a]),
      debug: (...a: unknown[]) => logged.push(['debug', ...a]),
    }
    const selfObj: Record<string, unknown> = {}
    runInNewContext(code, {
      self: selfObj,
      top: selfObj,
      console: fakeConsole,
      location: { href, origin: 'https://olcan.com' },
      document: {
        documentElement: { hasAttribute: (k: string) => k === 'data-mindpage-edges', dataset: {} },
        querySelector: () => null,
      },
    })
    const stub = Object.getOwnPropertyDescriptor(selfObj, '_warn_diagnostic')?.value as ((line: unknown) => unknown) & {
      take: () => unknown[]
    }
    return { selfObj, stub, logged }
  }

  // Exact iOS shell dispatch body runs cleanly and returns true against the parser stub
  const shellDispatch = (win: Record<string, unknown>, line: unknown) =>
    runInNewContext(
      `(() => { try{if(typeof window._warn_diagnostic==='function'){var r=window._warn_diagnostic(line);if(r&&typeof r.catch==='function')r.catch(function(){});}}catch(_){}return true; })()`,
      { window: win, line }
    )

  const { selfObj, stub, logged } = createStub('https://olcan.com/#frag')
  expect(Object.keys(selfObj), 'stub is non-enumerable').not.toContain('_warn_diagnostic')
  expect(Object.getOwnPropertyDescriptor(selfObj, '_warn_diagnostic')).toMatchObject({
    writable: false,
    configurable: true,
    enumerable: false,
  })

  let coerced = 0
  const coercionObj = {
    toString() {
      coerced++
      return 'wkstop1 coerced'
    },
    valueOf() {
      coerced++
      return 'wkstop1 coerced'
    },
  }
  const line200 = 'wkstop1 ' + 'a'.repeat(192)
  const line201 = 'wkstop1 ' + 'x'.repeat(193)
  expect(line200.length).toBe(200)
  expect(line201.length).toBe(201)

  const invalidInputs: unknown[] = [
    undefined,
    null,
    123,
    true,
    Symbol('wkstop1 sym'),
    new String('wkstop1 boxed'),
    coercionObj,
    ['wkstop1 arr'],
    '',
    'other diagnostic',
    'WKSTOP1 upper',
    'wkstop1',
    'wkstop1nospace',
    'wkstop1 ',
    'wkstop1    ',
    'wkstop1\tpayload',
    'wkstop1 a\nb',
    'wkstop1 a\rb',
    'wkstop1 a\tb',
    'wkstop1 a\x00b',
    'wkstop1 a\x1fb',
    'wkstop1 a\x7fb',
    'wkstop1 caf\u00e9',
    'wkstop1 a\u0080b',
    line201,
  ]
  for (const bad of invalidInputs) {
    expect(shellDispatch(selfObj, bad)).toBe(true)
  }
  expect(coerced, 'invalid inputs never coerced').toBe(0)
  expect(logged, 'invalid inputs never logged').toEqual([])

  // Direct inspection of take() on the stub catches intake cap removal even when drain also truncates
  const validLines = [line200, 'wkstop1 !~', 'wkstop1 at=2 third', 'wkstop1 at=3 fourth', 'wkstop1 at=4 fifth']
  for (const line of validLines) {
    expect(shellDispatch(selfObj, line)).toBe(true)
  }
  const taken = stub.take()
  expect(taken, 'keeps exact first four valid lines including 200-char boundary, drops 5th').toEqual(validLines.slice(0, 4))
  expect(logged, 'excess/valid calls never logged').toEqual([])

  // One-shot take(): mutating returned array, second take(), and retained old reference all do nothing
  taken.push('mutated-caller-copy')
  expect(stub.take(), 'second take() returns empty array').toEqual([])
  stub('wkstop1 after-take')
  expect(stub.take(), 'retained reference after take() drops calls').toEqual([])
  expect(logged).toEqual([])

  // Untouched stub: empty one-shot take() also detaches
  const empty = createStub()
  expect(empty.stub.take()).toEqual([])
  empty.stub('wkstop1 after-empty-take')
  expect(empty.stub.take()).toEqual([])
})
