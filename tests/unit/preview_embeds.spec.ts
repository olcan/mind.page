import { expect, test } from '@playwright/test'
import { resolveEmbedPath, resolvePreviewEmbeds, watchRepoOnce, type EmbedEntry } from '../../src/preview_embeds.js'

const CORE_MD = [
  '#util/core defines core utilities.',
  '```js:core.js',
  'old js body',
  '```',
  '```css:core.css',
  'old css body',
  '```',
  '```js:notapath',
  'untouched block',
  '```',
].join('\n')

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('resolveEmbedPath resolves relative, absolute, and top-level embed paths', () => {
  expect(resolveEmbedPath('core.js', 'util/core.md')).toBe('util/core.js')
  expect(resolveEmbedPath('/shared.js', 'util/core.md')).toBe('/shared.js')
  expect(resolveEmbedPath('todoer.js', 'todoer.md')).toBe('todoer.js')
  expect(resolveEmbedPath('foo.js', '/top.md')).toBe('foo.js')
})

test('concurrent resolvePreviewEmbeds on shared item attr do not throw or corrupt attr.embeds across awaits', async () => {
  // Exact interleaving witnessed in dfg2_talker_455_trace.zip for #util/core (two embeds):
  // 1. Call A finishes embed 1 (util/core.js) and yields awaiting embed 2 (util/core.css).
  // 2. Call B finishes fetching util/core.md and enters embed resolution on the same live attr,
  //    yielding on embed 1 (util/core.js). With the old code mutating live `attr.embeds = null`
  //    before the await loop, Call B wipes Call A's `util/core.js` entry here!
  // 3. Call A finishes embed 2 (util/core.css), appending only `util/core.css`, and runs
  //    text.replace -> `attr.embeds.find(e => e.path == 'util/core.js').body = body`
  //    -> TypeError: Cannot set properties of undefined (setting 'body')!
  const attr: { path: string; embeds: EmbedEntry[] | null } = {
    path: 'util/core.md',
    embeds: [
      { path: 'util/core.js', sha: 'sha-js-1', body: 'prev js' },
      { path: 'util/core.css', sha: 'sha-css-1', body: 'prev css' },
    ],
  }

  const aJs = deferred<string>()
  const aCss = deferred<string>()
  const bJs = deferred<string>()
  const bCss = deferred<string>()
  let jsCalls = 0
  let cssCalls = 0

  const fetchEmbed = (p: string) => {
    if (p === 'util/core.js') return ++jsCalls === 1 ? aJs.promise : bJs.promise
    if (p === 'util/core.css') return ++cssCalls === 1 ? aCss.promise : bCss.promise
    throw new Error(`unexpected embed path: ${p}`)
  }

  const runA = resolvePreviewEmbeds(CORE_MD, attr, fetchEmbed).then(res => {
    attr.embeds = res.embeds
    return res
  })

  // Step 1: Call A finishes util/core.js and suspends on util/core.css
  aJs.resolve('new js A')
  await Promise.resolve()
  await Promise.resolve()

  // Step 2: Call B starts embed resolution on the same live attr while Call A awaits util/core.css
  const runB = resolvePreviewEmbeds(CORE_MD, attr, fetchEmbed).then(res => {
    attr.embeds = res.embeds
    return res
  })
  const midFlightPaths = attr.embeds?.map(e => e.path)

  // Step 3: Call A finishes util/core.css and enters text.replace while Call B is still on util/core.js
  aCss.resolve('new css A')
  const resA = await runA
  // While both calls were mid-flight across awaits, live attr.embeds stayed intact (not null or partial)
  expect(midFlightPaths).toEqual(['util/core.js', 'util/core.css'])
  expect(resA.embeds).toEqual([
    { path: 'util/core.js', sha: 'sha-js-1', body: 'old js body' },
    { path: 'util/core.css', sha: 'sha-css-1', body: 'old css body' },
  ])
  expect(resA.text).toContain('```js:core.js\nnew js A\n```')
  expect(resA.text).toContain('```css:core.css\nnew css A\n```')
  expect(resA.text).toContain('```js:notapath\nuntouched block\n```')

  // Step 4: Call B finishes both embeds cleanly
  bJs.resolve('new js B')
  await Promise.resolve()
  await Promise.resolve()
  bCss.resolve('new css B')
  const resB = await runB
  expect(resB.embeds).toEqual([
    { path: 'util/core.js', sha: 'sha-js-1', body: 'old js body' },
    { path: 'util/core.css', sha: 'sha-css-1', body: 'old css body' },
  ])
  expect(attr.embeds).toEqual(resB.embeds)
})

test('resolvePreviewEmbeds preserves prior attr.embeds on embed fetch failure and handles zero/repeated embeds', async () => {
  const initial: EmbedEntry[] = [{ path: 'util/core.js', sha: 'sha-1', body: 'orig' }]
  const attr: { path: string; embeds: EmbedEntry[] | null } = { path: 'util/core.md', embeds: initial }

  await expect(
    resolvePreviewEmbeds(CORE_MD, attr, async p => {
      if (p === 'util/core.css') throw new Error('404 Not Found')
      return 'ok js'
    }),
  ).rejects.toThrow("failed to embed 'util/core.css': Error: 404 Not Found")
  expect(attr.embeds, 'failed embed fetch does not clobber live attr.embeds').toBe(initial)

  // zero embeds -> embeds: null
  const plain = await resolvePreviewEmbeds('#plain\njust markdown', attr, async () => {
    throw new Error('should not fetch')
  })
  expect(plain).toEqual({ text: '#plain\njust markdown', embeds: null })

  // duplicate embed path: fetched once, last body retained
  let fetches = 0
  const dupMd = '```js:a.js\nfirst\n```\n```js:a.js\nsecond\n```'
  const dupRes = await resolvePreviewEmbeds(dupMd, { path: 'x.md', embeds: [{ path: 'a.js', sha: 's1' }] }, async () => {
    fetches++
    return 'fresh'
  })
  expect(fetches).toBe(1)
  expect(dupRes.embeds).toEqual([{ path: 'a.js', sha: 's1', body: 'second' }])
  expect(dupRes.text).toBe('```js:a.js\nfresh\n```\n```js:a.js\nfresh\n```')
})

test('watchRepoOnce deduplicates concurrent calls before awaiting initial previews and rolls back on throw', async () => {
  const watching = new Set<string>()
  const gate = deferred<void>()
  let initialCalls = 0
  let pollCalls = 0

  // 27 concurrent calls (as in /_install chat/vault): only the first runs previews and starts polling
  const calls = Array.from({ length: 27 }, () =>
    watchRepoOnce(
      watching,
      'mind.items',
      async () => {
        initialCalls++
        await gate.promise
      },
      () => {
        pollCalls++
      },
    ),
  )

  expect(watching.has('mind.items'), 'repo marked watching synchronously before await').toBe(true)
  expect(initialCalls).toBe(1)
  expect(pollCalls).toBe(0)

  gate.resolve()
  const results = await Promise.all(calls)
  expect(results.filter(Boolean).length).toBe(1)
  expect(initialCalls).toBe(1)
  expect(pollCalls).toBe(1)

  // if initial sweep throws unexpectedly, repo is removed from watching so a later call can retry
  const failingWatch = new Set<string>()
  await expect(
    watchRepoOnce(
      failingWatch,
      'mind.items',
      async () => {
        throw new Error('boom')
      },
      () => {
        pollCalls++
      },
    ),
  ).rejects.toThrow('boom')
  expect(failingWatch.has('mind.items')).toBe(false)
})
