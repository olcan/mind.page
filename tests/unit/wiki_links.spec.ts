import { expect, test } from '@playwright/test'
import { Marked } from 'marked'
import { renderInertMarkdown } from '../../src/inert_markdown.js'
import {
  WIKI_LINK_UNAVAILABLE_ATTR,
  WIKI_LINK_UNAVAILABLE_MESSAGE,
  WIKI_LINK_UNAVAILABLE_SELECTOR,
  WIKI_LINK_UNAVAILABLE_VALUE,
  handleUnavailableWikiLinkClick,
  isMobileWikiLinkDevice,
  parseWikiLinksConfig,
  shouldFallbackWikiLink,
  wikiLinkDevicePolicy,
  wikiLinkExtension,
  wikiLinkHtml,
  wikiLinkRegExp,
  wikiLinkTarget,
  wikiLinkUrl,
  wikiLinkView,
  wikiLinkWebUrl,
  type WikiLinkDevice,
  type WikiLinkPolicy,
  type WikiLinksConfig,
} from '../../src/wiki_links.js'
// @ts-expect-error the vendored table extension is plain js without a declaration file
import markedExtendedTables from '../../src/vendor/marked-extended-tables.js'

// wiki links (src/wiki_links.ts; design: the vault's notes/design/wiki_links.md): the grammar
// (the vault's bin/extract_links.py pattern), the target rule, the view a fragment selects
// (`#diff`), the handler url in its two forms (packed into the setting's `{link}` placeholder,
// else a query), the one anchor form under both carriers, the config validation,
// and the Marked extension over a real instance with the app's table extension. the browser
// witness (tests/e2e/bridge.spec.ts) checks the dom the app builds, the owner's pipeline and
// the inert frames alike.

const config = { url: 'vscode-insiders://olcan.auto-open-obsidian/file', root: '/Users/o c/v' }
const HREF = 'vscode-insiders://olcan.auto-open-obsidian/file?path=docs%2Fx&root=%2FUsers%2Fo%20c%2Fv'
const ANCHOR = `<a href="${HREF.replace(/&/g, '&amp;')}" title="docs/x" data-wiki-link>docs/x</a>`
// the vault's setting: its url holds the placeholder, which takes a link's values packed into
// ONE text (the unpadded base64url of their JSON; `pack` is node's own encoder, not the
// module's) with no query after it. The diff view of a path travels in that form alone
const packed = { url: 'vscode-insiders://olcan.auto-open-obsidian/link/{link}', root: '/Users/o c/v' }
const pack = (link: object) => Buffer.from(JSON.stringify(link)).toString('base64url')
const PACKED = (link: object) => 'vscode-insiders://olcan.auto-open-obsidian/link/' + pack(link)
const DIFF_ANCHOR = `<a href="${PACKED({ v: 1, path: 'worktrees/t', root: '/Users/o c/v', view: 'diff' })}" title="diff of worktrees/t" data-wiki-link>worktrees/t#diff</a>`
// the same reference under a url without the placeholder (the query form): a plain file link
const PLAIN_ANCHOR = `<a href="${HREF.replace('docs%2Fx', 'worktrees%2Ft').replace(/&/g, '&amp;')}" title="worktrees/t" data-wiki-link>worktrees/t#diff</a>`

// every match of the grammar in `text`: [embed, target, text]
const matches = (text: string) => [...text.matchAll(wikiLinkRegExp())].map(m => [m[1], m[2], m[3]])

test('the grammar: target, display text, embed, a lone bracket, no newline', () => {
  expect(matches('see [[docs/x]] and [[a/b|shown]]')).toEqual([
    ['', 'docs/x', undefined],
    ['', 'a/b', 'shown'],
  ])
  expect(matches('![[agents/worker]]')).toEqual([['!', 'agents/worker', undefined]])
  expect(matches('[[a]b]] [[a|b|c]]')).toEqual([
    ['', 'a]b', undefined],
    ['', 'a', 'b|c'],
  ])
  expect(matches('[[]] [[a\nb]] [[[x]]] [[a|]]')).toEqual([['', '[x', undefined]])
})

test('the target rule: paths only, fragments dropped, everything else refused', () => {
  for (const [target, path] of [
    ['docs/x', 'docs/x'],
    ['docs/x.md', 'docs/x.md'],
    [' dot/editorconfig ', 'dot/editorconfig'],
    ['a b/c d', 'a b/c d'],
    ['notes/x#heading', 'notes/x'],
    ['x#^block', 'x'],
    ['worktrees/t#diff', 'worktrees/t'], // the view's fragment is no part of the path
    ['bin/tool', 'bin/tool'],
    ['notes/A&B', 'notes/A&B'],
  ])
    expect(wikiLinkTarget(target), target).toBe(path)
  for (const target of [
    '',
    ' ',
    '#heading',
    '../x',
    'a/../b',
    './x',
    'a//b',
    'docs/',
    '/etc/passwd',
    'https://x.y/z',
    'mailto:x',
    'javascript:x',
    'C:\\x',
    'a\\b',
    '<b>',
    'a"b',
    'a\u0001b',
  ])
    expect(wikiLinkTarget(target), JSON.stringify(target)).toBeNull()
})

test('the view: a fragment that is exactly `diff`; any other is dropped; a refused target has none', () => {
  for (const target of ['worktrees/t#diff', ' worktrees/t/AGENTS#diff ', 'worktrees/t #diff', 'a b/c d.md#diff'])
    expect(wikiLinkView(target), target).toBe('diff')
  for (const target of [
    'worktrees/t',
    'x#Diff',
    'x#diffs',
    'x# diff',
    'x#diff#y',
    'x#y#diff',
    'x#^diff',
    'x#heading',
    'x#',
    // a refused path selects nothing, whatever its fragment
    '#diff',
    '../x#diff',
    'a/../b#diff',
    'docs/#diff',
    '/abs#diff',
    'https://h/x#diff',
    'a\\b#diff',
    'a<b#diff',
  ])
    expect(wikiLinkView(target), JSON.stringify(target)).toBeNull()
})

test('the url and the anchor: encoding, the root optional, no target, rel or handler', () => {
  expect(wikiLinkUrl(config, 'docs/x')).toBe(HREF)
  expect(wikiLinkUrl({ url: 'x://h/f' }, 'a b/c&d+e%f.md')).toBe('x://h/f?path=a%20b%2Fc%26d%2Be%25f.md')
  expect(wikiLinkHtml(config, 'docs/x')).toBe(ANCHOR)
  expect(wikiLinkHtml(config, 'docs/x.md', ' shown "text" ')).toBe(
    `<a href="${HREF.replace('docs%2Fx', 'docs%2Fx.md').replace(/&/g, '&amp;')}" title="docs/x.md" data-wiki-link>shown &quot;text&quot;</a>`
  ) // an explicit suffix stays: the handler resolves the path as given
  expect(wikiLinkHtml(config, 'docs/x#h', '')).toContain('>docs/x#h</a>') // an empty text shows the target as written
  // the inert carrier: letters, digits and spaces literal, everything else a reference, so a
  // consumer's tag or url pass over the html finds nothing inside the anchor
  const refs = wikiLinkHtml({ url: 'x://h/f' }, 'a b', 'see #tag <x>', { refs: true })
  expect(refs).toBe(
    '<a href="x&#58;&#47;&#47;h&#47;f&#63;path&#61;a&#37;20b" title="a b" data-wiki-link>see &#35;tag &#60;x&#62;</a>'
  )
  for (const html of [ANCHOR, refs]) expect(html).not.toMatch(/target=|rel=|\son\w+=/)
  expect(wikiLinkHtml(null, 'docs/x')).toBeNull()
  expect(wikiLinkHtml(config, '../x')).toBeNull()
})

test('the packed form: a link as one text in the placeholder, no query, the view there alone', () => {
  // the keys in this order, the root and the view only when there are any
  expect(wikiLinkUrl(packed, 'docs/x')).toBe(PACKED({ v: 1, path: 'docs/x', root: '/Users/o c/v' }))
  expect(wikiLinkUrl(packed, 'worktrees/t', 'diff')).toBe(PACKED({ v: 1, path: 'worktrees/t', root: '/Users/o c/v', view: 'diff' }))
  expect(wikiLinkUrl({ url: 'x://h/{link}/open' }, 'a')).toBe('x://h/' + pack({ v: 1, path: 'a' }) + '/open')
  // whatever the path holds (every length of the last group, text a query would read as
  // fields, a literal escape, non-ASCII), the url is the setting's with letters, digits, `-`
  // and `_` in the placeholder's place: nothing for a decoder to change or to read a field in
  for (const path of ['a', 'ab', 'abc', 'x&root=/somewhere&view=diff&windowId=_blank', 'a b/c+d=e%2e/\u00fc\u2192\u{1F600}.md', '??>>~~']) {
    const url = wikiLinkUrl(packed, path, 'diff')
    const text = url.slice('vscode-insiders://olcan.auto-open-obsidian/link/'.length)
    expect(url, path).toBe(PACKED({ v: 1, path, root: '/Users/o c/v', view: 'diff' }))
    expect(text, path).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')), path).toEqual({ v: 1, path, root: '/Users/o c/v', view: 'diff' })
  }
  // the anchor: the view on its url and in its tooltip; any other fragment selects nothing
  expect(wikiLinkHtml(packed, 'worktrees/t#diff')).toBe(DIFF_ANCHOR)
  expect(wikiLinkHtml(packed, ' worktrees/t/a b.md#diff ', 'the change')).toBe(
    `<a href="${PACKED({ v: 1, path: 'worktrees/t/a b.md', root: '/Users/o c/v', view: 'diff' })}" title="diff of worktrees/t/a b.md" data-wiki-link>the change</a>`
  )
  expect(wikiLinkHtml(packed, 'docs/x#Diff')).toBe(
    `<a href="${PACKED({ v: 1, path: 'docs/x', root: '/Users/o c/v' })}" title="docs/x" data-wiki-link>docs/x#Diff</a>`
  )
  // the inert carrier over the packed url: its `-` and `_` are references like every other sign
  const text = pack({ v: 1, path: 'worktrees/t', root: '/r', view: 'diff' })
  const refs = wikiLinkHtml({ url: 'x://h/{link}', root: '/r' }, 'worktrees/t#diff', 'the proposal', { refs: true })
  expect(refs).toBe(
    `<a href="x&#58;&#47;&#47;h&#47;${text.replace(/-/g, '&#45;').replace(/_/g, '&#95;')}" title="diff of worktrees&#47;t" data-wiki-link>the proposal</a>`
  )
  for (const html of [DIFF_ANCHOR, refs]) expect(html).not.toMatch(/target=|rel=|\son\w+=/)
  expect(wikiLinkHtml(packed, '../x#diff')).toBeNull() // a refused target stays the caller's text
  expect(wikiLinkHtml(null, 'worktrees/t#diff')).toBeNull()
})

test('the query form carries no view: a `#diff` reference is a plain file link there', () => {
  expect(wikiLinkUrl(config, 'worktrees/t', 'diff')).toBe(HREF.replace('docs%2Fx', 'worktrees%2Ft'))
  expect(wikiLinkUrl({ url: 'x://h/f' }, 'worktrees/t', 'diff')).toBe('x://h/f?path=worktrees%2Ft')
  expect(wikiLinkHtml(config, 'worktrees/t#diff')).toBe(PLAIN_ANCHOR) // the tooltip the path's too
  expect(wikiLinkHtml({ url: 'x://h/f', root: '/r' }, 'worktrees/t#diff', 'the proposal', { refs: true })).toBe(
    '<a href="x&#58;&#47;&#47;h&#47;f&#63;path&#61;worktrees&#37;2Ft&#38;root&#61;&#37;2Fr" title="worktrees&#47;t" data-wiki-link>the proposal</a>'
  )
})

test('the config: a handler url with a scheme and no query, an optional root', () => {
  expect(parseWikiLinksConfig(config)).toEqual(config)
  expect(parseWikiLinksConfig({ url: 'vscode://olcan.auto-open-obsidian/file', root: '', extra: 1 })).toEqual({
    url: 'vscode://olcan.auto-open-obsidian/file',
  })
  expect(parseWikiLinksConfig({ url: 'x+y.z-1://h', root: null })).toEqual({ url: 'x+y.z-1://h' })
  // the editor's zero-width spaces (U+200B, inserted into long url runs after `.`, `-` and `/`)
  // are dropped from both values, so the url an account stored before the command path stripped
  // them (the live one of 2026-09-26) still resolves; every other character is the value's own,
  // a zero-width joiner (a joined emoji in a directory name), a non-joiner or a byte-order mark
  // included (review 3: deleting those would select a different directory)
  expect(
    parseWikiLinksConfig({ url: 'vscode-insiders://olcan.\u200bauto-open-\u200bobsidian/\u200bfile', root: '/Users/olcan/\u200bvault' })
  ).toEqual({ url: 'vscode-insiders://olcan.auto-open-obsidian/file', root: '/Users/olcan/vault' })
  for (const root of ['/Users/olcan/dev\u{1F469}\u200D\u{1F4BB}', '/Users/olcan/a\u200cb', '/Users/olcan/\ufeffvault'])
    expect(parseWikiLinksConfig({ url: 'x://h/f', root }), JSON.stringify(root)).toEqual({ url: 'x://h/f', root })
  // the placeholder: once, in the path, wherever there; any other brace is a character of the
  // url like every other and selects nothing (the query form, the brace written out)
  for (const url of ['x://h/link/{link}', 'x://h/{link}/open', 'x://h/a{link}b', 'x://h/{x}/f', 'x://h/{LINK}', 'x://h/{'])
    expect(parseWikiLinksConfig({ url, root: '/r' }), url).toEqual({ url, root: '/r' })
  expect(wikiLinkUrl({ url: 'x://h/{x}/f' }, 'a')).toBe('x://h/{x}/f?path=a')
  for (const value of [
    null,
    'x://h',
    {},
    { url: 'h/f' },
    { url: 'x://h/{link}/{link}' },
    { url: 'x://{link}/f' },
    { url: 'x://{link}' },
    { url: 'x://h/f?q=1' },
    { url: 'x://h/f#a' },
    { url: 'x://h/f g' },
    { url: 'javascript:alert(1)' },
    { url: 'x://h/f', root: 7 },
    { url: 'x://h/f', root: '/a\u0000b' },
  ])
    expect(parseWikiLinksConfig(value), JSON.stringify(value)).toBeNull()
})

test('the Marked extension: links in prose, cells and items; code untouched; refused spans literal', () => {
  let current: { url: string; root?: string } | null = config
  const marked = new Marked({ gfm: true })
  marked.use(markedExtendedTables())
  marked.use({ extensions: [wikiLinkExtension(() => current)] })
  const html = (text: string) => marked.parse(text, { async: false }) as string
  expect(html('see [[docs/x]] now')).toBe(`<p>see ${ANCHOR} now</p>\n`)
  expect(html('![[docs/x]]')).toBe(`<p>${ANCHOR}</p>\n`) // the embed's mark is consumed
  expect(html('[[docs/x|shown]]')).toContain('data-wiki-link>shown</a>')
  expect(html('- [[docs/x]]\n')).toContain(`<li>${ANCHOR}</li>`)
  // a table cell: the standard escaped pipe spells the alias (the table splits cells first)
  expect(html('| a |\n| - |\n| [[docs/x]] |\n')).toContain(`<td>${ANCHOR}</td>`)
  expect(html('| a |\n| - |\n| [[docs/x\\|shown]] |\n')).toContain('<td><a href="' + HREF.replace(/&/g, '&amp;') + '" title="docs/x" data-wiki-link>shown</a></td>')
  expect(html('`[[docs/x]]` and\n\n```\n[[docs/x]]\n```\n')).not.toContain('<a ')
  // a refused span is consumed and shown as written (never other grammar), an unmatched one is Marked's
  expect(html('[[../x]] [[/abs]] [[a<b]] [[]]')).toBe('<p>[[../x]] [[/abs]] [[a&lt;b]] [[]]</p>\n')
  expect(html('[[../foo]]\n\n[../foo]: https://example.com')).toBe('<p>[[../foo]]</p>\n')
  expect(html('[x][y]\n\n[y]: https://h/')).toBe('<p><a href="https://h/">x</a></p>\n') // Marked's own reference link
  // a `#diff` reference: a plain file link under this setting (the query form), the diff view
  // under a url with the placeholder, in prose and under an alias; a refused target is text
  expect(html('see [[worktrees/t#diff]] now')).toBe(`<p>see ${PLAIN_ANCHOR} now</p>\n`)
  current = packed
  expect(html('see [[worktrees/t#diff]] now')).toBe(`<p>see ${DIFF_ANCHOR} now</p>\n`)
  expect(html('[[worktrees/t#diff|the proposal]]')).toBe(`<p>${DIFF_ANCHOR.replace('>worktrees/t#diff<', '>the proposal<')}</p>\n`)
  expect(html('[[../x#diff]] [[/abs#diff|shown]]')).toBe('<p>[[../x#diff]] [[/abs#diff|shown]]</p>\n')
  // unconfigured: inert, Marked's grammar as before (the reference link included)
  current = null
  expect(html('see [[docs/x]] now')).toBe('<p>see [[docs/x]] now</p>\n')
  expect(html('[[../foo]]\n\n[../foo]: https://example.com')).toBe('<p>[<a href="https://example.com">../foo</a>]</p>\n')
})

const WEB_TEMPLATE = 'https://example.test/org/repo/blob/main/{path}'

const IPHONE_DEVICE: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  platform: 'iPhone',
  maxTouchPoints: 5,
}
const IPAD_CLASSIC_DEVICE: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
  platform: 'iPad',
  maxTouchPoints: 5,
}
const IPAD_DESKTOP_UA_DEVICE: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 5,
}
const ANDROID_PHONE_DEVICE: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
}
const ANDROID_TABLET_DEVICE: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  platform: 'Linux aarch64',
  maxTouchPoints: 5,
}
const MAC_DEVICE: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 0,
}
const WINDOWS_TOUCH_LAPTOP: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  platform: 'Win32',
  maxTouchPoints: 10,
}
const LINUX_TOUCH_LAPTOP: WikiLinkDevice = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  platform: 'Linux x86_64',
  maxTouchPoints: 10,
}

test('the web config field: strict HTTPS validation, preserved with and without root, U+200B-only cleanup', () => {
  // accepted with root, without root, and with empty/null root
  expect(parseWikiLinksConfig({ url: packed.url, root: packed.root, web: WEB_TEMPLATE, extra: 1 })).toEqual({
    url: packed.url,
    root: packed.root,
    web: WEB_TEMPLATE,
  })
  expect(parseWikiLinksConfig({ url: packed.url, web: WEB_TEMPLATE })).toEqual({
    url: packed.url,
    web: WEB_TEMPLATE,
  })
  expect(parseWikiLinksConfig({ url: packed.url, root: '', web: WEB_TEMPLATE })).toEqual({
    url: packed.url,
    web: WEB_TEMPLATE,
  })
  expect(parseWikiLinksConfig({ url: packed.url, root: null, web: WEB_TEMPLATE })).toEqual({
    url: packed.url,
    web: WEB_TEMPLATE,
  })
  // empty/null/undefined web is normalized away
  expect(parseWikiLinksConfig({ url: packed.url, root: packed.root, web: '' })).toEqual(packed)
  expect(parseWikiLinksConfig({ url: packed.url, web: null })).toEqual({ url: packed.url })
  // other valid fixed-host HTTPS shapes
  for (const web of [
    'https://example.test/{path}',
    'https://example.test:8443/org/repo/blob/main/{path}',
    'https://example.test/org/repo/blob/main/{path}/raw',
    'https://[::1]/org/repo/blob/main/{path}',
    'HTTPS://example.test/org/repo/blob/main/{path}',
  ]) {
    expect(parseWikiLinksConfig({ url: packed.url, web }), web).toEqual({ url: packed.url, web })
  }
  // U+200B is stripped from web (as from url and root); other invisible chars are NOT stripped
  expect(
    parseWikiLinksConfig({
      url: packed.url,
      web: 'https://example.\u200btest/org/\u200brepo/blob/main/{path}',
    })
  ).toEqual({ url: packed.url, web: WEB_TEMPLATE })
  const webWithZwj = 'https://example.test/org/r\u200depo/blob/main/{path}'
  expect(parseWikiLinksConfig({ url: packed.url, web: webWithZwj })).toEqual({
    url: packed.url,
    web: webWithZwj,
  })
  // refused web templates: non-HTTPS, missing/empty/dynamic host, credentials, query, fragment,
  // whitespace, controls, quotes, angle brackets, backslashes, missing/duplicate/bad placeholder
  for (const badWeb of [
    'http://example.test/org/repo/blob/main/{path}',
    'vscode://example.test/org/repo/{path}',
    'javascript:alert(1)//{path}',
    'file:///tmp/{path}',
    'https:///{path}',
    'https:///example.test/org/repo/blob/main/{path}',
    'https:////example.test/org/repo/blob/main/{path}',
    'https://{path}',
    'https://{path}/org/repo',
    'https://{path}.example.test/blob/main',
    'https://example.test:{path}/blob/main',
    'https://:443/org/repo/{path}',
    'https://example.test',
    'https://user@example.test/org/repo/blob/main/{path}',
    'https://user:pass@example.test/org/repo/blob/main/{path}',
    'https://:pass@example.test/org/repo/blob/main/{path}',
    'https://@example.test/org/repo/blob/main/{path}',
    'https://:@example.test/org/repo/blob/main/{path}',
    'https://example.test/org/repo/blob/main/{path}?raw=1',
    'https://example.test/org/repo/blob/main/{path}?',
    'https://example.test/org/repo/blob/main/{path}#L1',
    'https://example.test/org/repo/blob/main/{path}#',
    ' https://example.test/org/repo/blob/main/{path}',
    'https://example.test/org/repo/blob/main/{path} ',
    'https://example.test/org/repo/blob/main/ {path}',
    'https://example.test/org/repo/blob/main/\t{path}',
    'https://example.test/org/repo/blob/main/\n{path}',
    'https://example.test/org/repo/blob/main/\u0000{path}',
    'https://example.test/org/repo/blob/main/\u007f{path}',
    'https://example.test/org/repo/blob/main/\u0085{path}',
    'https://example.test/org/repo/blob/main/"{path}"',
    "https://example.test/org/repo/blob/main/'{path}'",
    'https://example.test/org/repo/blob/main/<{path}>',
    'https://example.test\\org\\repo\\{path}',
    'https://\\{path}',
    'https://example.test/org/repo/blob/main/',
    'https://example.test/org/repo/blob/main/{PATH}',
    'https://example.test/org/repo/blob/main/{link}',
    'https://example.test/org/repo/blob/main/{path}/{path}',
    'https://example.test/org/repo/blob/main/{{path}}',
    'https://example.test/org/repo/blob/main/{other}/{path}',
    'https://example.test/org/repo/blob/main/{path}/..',
    'https://example.test/org/repo/blob/main/{path}/../x',
    7,
    true,
    {},
  ]) {
    expect(parseWikiLinksConfig({ url: packed.url, root: packed.root, web: badWeb }), JSON.stringify(badWeb)).toBeNull()
    expect(parseWikiLinksConfig({ url: packed.url, web: badWeb }), 'rootless ' + JSON.stringify(badWeb)).toBeNull()
  }
})

test('the web url builder: segment encoding, literal percent once, .md heuristic, worktree prefix kept, no root leak', () => {
  const withWeb: WikiLinksConfig = {
    url: 'vscode-insiders://editor.example/link/{link}',
    root: '/Users/dev/local-secret-root',
    web: WEB_TEMPLATE,
  }
  // the three .md pins: bare name gets .md; explicit .md and .py stay unchanged
  expect(wikiLinkWebUrl(withWeb, 'docs/x')).toBe('https://example.test/org/repo/blob/main/docs/x.md')
  expect(wikiLinkWebUrl(withWeb, 'docs/x.md')).toBe('https://example.test/org/repo/blob/main/docs/x.md')
  expect(wikiLinkWebUrl(withWeb, 'bin/tool.py')).toBe('https://example.test/org/repo/blob/main/bin/tool.py')
  // a dot in a parent segment does not suppress .md on a dotless final segment
  expect(wikiLinkWebUrl(withWeb, 'a.b/c')).toBe('https://example.test/org/repo/blob/main/a.b/c.md')
  // accepted best-effort heuristic limits pinned explicitly
  expect(wikiLinkWebUrl(withWeb, 'notes/v1.2')).toBe('https://example.test/org/repo/blob/main/notes/v1.2')
  expect(wikiLinkWebUrl(withWeb, 'bin/co')).toBe('https://example.test/org/repo/blob/main/bin/co.md')
  expect(wikiLinkWebUrl(withWeb, 'dot/editorconfig')).toBe('https://example.test/org/repo/blob/main/dot/editorconfig.md')
  // a worktree prefix is never stripped to substitute main
  expect(wikiLinkWebUrl(withWeb, 'worktrees/demo/docs/x')).toBe(
    'https://example.test/org/repo/blob/main/worktrees/demo/docs/x.md'
  )
  expect(wikiLinkWebUrl(withWeb, 'worktrees/demo/bin/tool.py')).toBe(
    'https://example.test/org/repo/blob/main/worktrees/demo/bin/tool.py'
  )
  // segment-wise encoding: literal `%` encoded once (never decoded first); `/` preserved between segments
  expect(wikiLinkWebUrl(withWeb, 'a b/c&d+e%f')).toBe(
    'https://example.test/org/repo/blob/main/a%20b/c%26d%2Be%25f.md'
  )
  expect(wikiLinkWebUrl(withWeb, 'notes/100%25')).toBe(
    'https://example.test/org/repo/blob/main/notes/100%2525.md'
  )
  expect(wikiLinkWebUrl(withWeb, 'notes/a%2eb.md')).toBe(
    'https://example.test/org/repo/blob/main/notes/a%252eb.md'
  )
  expect(wikiLinkWebUrl(withWeb, 'notes/caf\u00e9')).toBe(
    'https://example.test/org/repo/blob/main/notes/caf%C3%A9.md'
  )
  // never contains local root or packed payload
  const expanded = wikiLinkWebUrl(withWeb, 'docs/x')!
  expect(expanded).not.toContain('local-secret-root')
  expect(expanded).not.toContain('vscode-insiders')
  // absent or malformed web returns null
  expect(wikiLinkWebUrl({ url: withWeb.url, root: withWeb.root }, 'docs/x')).toBeNull()
  expect(wikiLinkWebUrl({ url: withWeb.url, web: 'https:///{path}' }, 'docs/x')).toBeNull()
})

test('the device policy predicate: iPhone, iPad (including desktop UA), Android vs Mac and Windows touch laptop; vscode schemes only', () => {
  for (const [name, device, expected] of [
    ['iPhone', IPHONE_DEVICE, true],
    ['iPad classic', IPAD_CLASSIC_DEVICE, true],
    ['iPad desktop-class UA with touch points', IPAD_DESKTOP_UA_DEVICE, true],
    [
      'iPad desktop-class UA without platform field',
      { userAgent: IPAD_DESKTOP_UA_DEVICE.userAgent, maxTouchPoints: 5 },
      true,
    ],
    ['Android phone', ANDROID_PHONE_DEVICE, true],
    ['Android tablet', ANDROID_TABLET_DEVICE, true],
    ['Mac desktop', MAC_DEVICE, false],
    ['Mac single touch point', { ...MAC_DEVICE, maxTouchPoints: 1 }, false],
    ['Windows touch laptop', WINDOWS_TOUCH_LAPTOP, false],
    ['Linux touch laptop', LINUX_TOUCH_LAPTOP, false],
    ['empty device', {}, false],
    ['null device', null, false],
  ] as const) {
    expect(isMobileWikiLinkDevice(device), name).toBe(expected)
    expect(shouldFallbackWikiLink(device, 'vscode:'), `${name} vscode:`).toBe(expected)
    expect(shouldFallbackWikiLink(device, 'vscode-insiders:'), `${name} vscode-insiders:`).toBe(expected)
    expect(
      shouldFallbackWikiLink(device, 'vscode-insiders://editor.example/link/{link}'),
      `${name} vscode-insiders url`
    ).toBe(expected)
  }
  // scheme scope: ONLY vscode: and vscode-insiders: trigger fallback on mobile; other handlers stay unchanged
  for (const [scheme, expected] of [
    ['vscode:', true],
    ['vscode-insiders:', true],
    ['VSCODE:', true],
    ['VSCODE-INSIDERS://editor.example/link/{link}', true],
    ['vscode', true],
    ['vscode-insiders', true],
    ['obsidian:', false],
    ['obsidian://open', false],
    ['cursor://file/open', false],
    ['vscode-other://editor.example/file', false],
    ['https://example.test/org/repo/blob/main/{path}', false],
    ['x://h/f', false],
    ['', false],
    [null, false],
  ] as const) {
    expect(shouldFallbackWikiLink(IPHONE_DEVICE, scheme), String(scheme)).toBe(expected)
  }
})

test('the three anchor forms under both carriers, packed vs query diff semantics, and Marked extension with getPolicy', () => {
  const mobile = wikiLinkDevicePolicy(IPHONE_DEVICE)
  const desktop = wikiLinkDevicePolicy(MAC_DEVICE)
  const packedWithWeb: WikiLinksConfig = {
    url: 'vscode-insiders://editor.example/link/{link}',
    root: '/Users/dev/repo',
    web: WEB_TEMPLATE,
  }
  const packedNoWeb: WikiLinksConfig = {
    url: 'vscode-insiders://editor.example/link/{link}',
    root: '/Users/dev/repo',
  }
  const queryWithWeb: WikiLinksConfig = {
    url: 'vscode://editor.example/file',
    root: '/Users/dev/repo',
    web: WEB_TEMPLATE,
  }
  const customWithWeb: WikiLinksConfig = {
    url: 'obsidian://open',
    web: WEB_TEMPLATE,
  }
  const expectedPackedHref = (p: string, view?: 'diff') =>
    'vscode-insiders://editor.example/link/' +
    pack({ v: 1, path: p, root: '/Users/dev/repo', ...(view ? { view } : {}) })

  // 1. Existing editor form: no policy, desktop policy, or non-vscode handler on mobile -> byte-for-byte existing anchor
  const expectedEditor = `<a href="${expectedPackedHref('docs/x')}" title="docs/x" data-wiki-link>docs/x</a>`
  const ipadDesktop = wikiLinkDevicePolicy(IPAD_DESKTOP_UA_DEVICE)
  const windowsTouch = wikiLinkDevicePolicy(WINDOWS_TOUCH_LAPTOP)
  expect(wikiLinkHtml(packedWithWeb, 'docs/x')).toBe(expectedEditor)
  expect(wikiLinkHtml(packedWithWeb, 'docs/x', null, { policy: desktop })).toBe(expectedEditor)
  expect(wikiLinkHtml(packedWithWeb, 'docs/x', null, { policy: windowsTouch })).toBe(expectedEditor)
  expect(wikiLinkHtml(packedNoWeb, 'docs/x', null, { policy: desktop })).toBe(expectedEditor)
  expect(wikiLinkHtml(customWithWeb, 'docs/x', null, { policy: mobile })).toBe(
    '<a href="obsidian://open?path=docs%2Fx" title="docs/x" data-wiki-link>docs/x</a>'
  )
  expect(wikiLinkHtml(customWithWeb, 'docs/x', 'note', { refs: true, policy: mobile })).toBe(
    '<a href="obsidian&#58;&#47;&#47;open&#63;path&#61;docs&#37;2Fx" title="docs&#47;x" data-wiki-link>note</a>'
  )

  // 2. Web fallback form: mobile + vscode/vscode-insiders + web + non-diff file reference (both carriers)
  const webHtml = wikiLinkHtml(packedWithWeb, 'docs/x', 'the guide', { policy: mobile })
  expect(webHtml).toBe(
    '<a href="https://example.test/org/repo/blob/main/docs/x.md" title="docs/x" data-wiki-link target="_blank" rel="noopener">the guide</a>'
  )
  expect(wikiLinkHtml(packedWithWeb, 'docs/x', 'the guide', { policy: ipadDesktop })).toBe(webHtml)
  expect(webHtml).not.toMatch(/\son\w+=|data-wiki-link-action=/)
  expect(wikiLinkHtml(packedWithWeb, 'bin/tool.py', null, { policy: mobile })).toBe(
    '<a href="https://example.test/org/repo/blob/main/bin/tool.py" title="bin/tool.py" data-wiki-link target="_blank" rel="noopener">bin/tool.py</a>'
  )
  const webRefs = wikiLinkHtml(packedWithWeb, 'docs/x', 'see #tag <x>', { refs: true, policy: mobile })
  expect(webRefs).toBe(
    '<a href="https&#58;&#47;&#47;example&#46;test&#47;org&#47;repo&#47;blob&#47;main&#47;docs&#47;x&#46;md" title="docs&#47;x" data-wiki-link target="_blank" rel="noopener">see &#35;tag &#60;x&#62;</a>'
  )
  expect(webRefs).not.toMatch(/\son\w+=|data-wiki-link-action=/)
  // legacy query handler drops #diff -> plain file link -> uses web fallback on mobile
  expect(wikiLinkHtml(queryWithWeb, 'worktrees/t#diff', 'proposal', { policy: mobile })).toBe(
    '<a href="https://example.test/org/repo/blob/main/worktrees/t.md" title="worktrees/t" data-wiki-link target="_blank" rel="noopener">proposal</a>'
  )
  expect(wikiLinkHtml(queryWithWeb, 'worktrees/t#diff', 'proposal', { refs: true, policy: mobile })).toBe(
    '<a href="https&#58;&#47;&#47;example&#46;test&#47;org&#47;repo&#47;blob&#47;main&#47;worktrees&#47;t&#46;md" title="worktrees&#47;t" data-wiki-link target="_blank" rel="noopener">proposal</a>'
  )
  // non-diff fragments under packed config still resolve to file web fallback
  expect(wikiLinkHtml(packedWithWeb, 'docs/x#heading', null, { policy: mobile })).toBe(
    '<a href="https://example.test/org/repo/blob/main/docs/x.md" title="docs/x" data-wiki-link target="_blank" rel="noopener">docs/x#heading</a>'
  )

  // 3. Unavailable form: mobile + vscode/vscode-insiders when web is absent OR effective diff view (both carriers)
  const unavailNoWeb = wikiLinkHtml(packedNoWeb, 'docs/x', null, { policy: mobile })
  expect(unavailNoWeb).toBe(
    `<a href="${expectedPackedHref('docs/x')}" title="docs/x" data-wiki-link ${WIKI_LINK_UNAVAILABLE_ATTR}="${WIKI_LINK_UNAVAILABLE_VALUE}">docs/x</a>`
  )
  expect(unavailNoWeb).not.toMatch(/target=|rel=|\son\w+=/)
  const unavailDiff = wikiLinkHtml(packedWithWeb, 'worktrees/t#diff', 'the proposal', { policy: mobile })
  expect(unavailDiff).toBe(
    `<a href="${expectedPackedHref('worktrees/t', 'diff')}" title="diff of worktrees/t" data-wiki-link ${WIKI_LINK_UNAVAILABLE_ATTR}="${WIKI_LINK_UNAVAILABLE_VALUE}">the proposal</a>`
  )
  expect(unavailDiff).not.toMatch(/target=|rel=|\son\w+=/)
  const diffPackedText = pack({ v: 1, path: 'worktrees/t', root: '/Users/dev/repo', view: 'diff' })
  const unavailDiffRefs = wikiLinkHtml(packedWithWeb, 'worktrees/t#diff', 'see #tag', { refs: true, policy: mobile })
  expect(unavailDiffRefs).toBe(
    `<a href="vscode&#45;insiders&#58;&#47;&#47;editor&#46;example&#47;link&#47;${diffPackedText.replace(/-/g, '&#45;').replace(/_/g, '&#95;')}" title="diff of worktrees&#47;t" data-wiki-link ${WIKI_LINK_UNAVAILABLE_ATTR}="${WIKI_LINK_UNAVAILABLE_VALUE}">see &#35;tag</a>`
  )
  expect(unavailDiffRefs).not.toMatch(/target=|rel=|\son\w+=/)
  // legacy query handler without web -> unavailable (retaining query href and plain file tooltip)
  const queryNoWeb: WikiLinksConfig = { url: 'vscode://editor.example/file', root: '/Users/dev/repo' }
  expect(wikiLinkHtml(queryNoWeb, 'worktrees/t#diff', null, { policy: mobile })).toBe(
    `<a href="vscode://editor.example/file?path=worktrees%2Ft&amp;root=%2FUsers%2Fdev%2Frepo" title="worktrees/t" data-wiki-link ${WIKI_LINK_UNAVAILABLE_ATTR}="${WIKI_LINK_UNAVAILABLE_VALUE}">worktrees/t#diff</a>`
  )
  // fixed modal message and selector constants pinned
  expect(WIKI_LINK_UNAVAILABLE_SELECTOR).toBe('a[data-wiki-link][data-wiki-link-action="unavailable"]')
  expect(WIKI_LINK_UNAVAILABLE_MESSAGE).toBe(
    'This link opens a file in the editor on a computer. It cannot open on this device.'
  )

  // Marked extension passes transient getPolicy through across prose, cells, and inert carrier
  let current: WikiLinksConfig | null = packedWithWeb
  let currentPolicy: WikiLinkPolicy | null = mobile
  const markedPlain = new Marked({ gfm: true })
  markedPlain.use(markedExtendedTables())
  markedPlain.use({ extensions: [wikiLinkExtension(() => current, { getPolicy: () => currentPolicy })] })
  const markedRefs = new Marked({ gfm: true })
  markedRefs.use({ extensions: [wikiLinkExtension(() => current, { refs: true, getPolicy: () => currentPolicy })] })
  const renderPlain = (src: string) => markedPlain.parse(src, { async: false }) as string
  const renderRefs = (src: string) => markedRefs.parse(src, { async: false }) as string

  expect(renderPlain('see [[docs/x|the guide]] and [[worktrees/t#diff|the proposal]]')).toBe(
    `<p>see ${webHtml} and ${unavailDiff}</p>\n`
  )
  expect(renderRefs('see [[docs/x|see #tag <x>]] and [[worktrees/t#diff|see #tag]]')).toBe(
    `<p>see ${webRefs} and ${unavailDiffRefs}</p>\n`
  )
  // switching web off without changing policy flips file link to unavailable
  current = packedNoWeb
  expect(renderPlain('[[docs/x]]')).toBe(`<p>${unavailNoWeb}</p>\n`)
  // switching policy back to desktop restores the exact editor anchor
  current = packedWithWeb
  currentPolicy = desktop
  expect(renderPlain('[[docs/x]]')).toBe(`<p>${expectedEditor}</p>\n`)
  // refused targets and code stay untouched under mobile policy
  currentPolicy = mobile
  expect(renderPlain('[[../x]] `[[docs/x]]`')).toBe('<p>[[../x]] <code>[[docs/x]]</code></p>\n')
})

test('adapters: inert_markdown reads window._wiki_link_policy alongside window._wiki_links for all three forms', () => {
  const g = globalThis as unknown as { window?: Record<string, unknown> }
  const prevWindow = g.window
  const packedWithWeb: WikiLinksConfig = {
    url: 'vscode-insiders://editor.example/link/{link}',
    root: '/Users/dev/repo',
    web: WEB_TEMPLATE,
  }
  const packedNoWeb: WikiLinksConfig = {
    url: 'vscode-insiders://editor.example/link/{link}',
    root: '/Users/dev/repo',
  }
  const queryWithWeb: WikiLinksConfig = {
    url: 'vscode://editor.example/file',
    root: '/Users/dev/repo',
    web: WEB_TEMPLATE,
  }
  const mobile = wikiLinkDevicePolicy(IPHONE_DEVICE)
  const desktop = wikiLinkDevicePolicy(MAC_DEVICE)
  try {
    // mobile + packed + web: file link becomes web fallback (refs carrier), diff link becomes unavailable
    g.window = { _wiki_links: packedWithWeb, _wiki_link_policy: mobile }
    const mobileWithWeb = renderInertMarkdown('see [[docs/x|guide]] and [[worktrees/t#diff|proposal]]')
    expect(mobileWithWeb).toContain(
      '<a href="https&#58;&#47;&#47;example&#46;test&#47;org&#47;repo&#47;blob&#47;main&#47;docs&#47;x&#46;md" title="docs&#47;x" data-wiki-link target="_blank" rel="noopener">guide</a>'
    )
    expect(mobileWithWeb).toContain(
      `title="diff of worktrees&#47;t" data-wiki-link ${WIKI_LINK_UNAVAILABLE_ATTR}="${WIKI_LINK_UNAVAILABLE_VALUE}">proposal</a>`
    )
    expect(mobileWithWeb).not.toMatch(/\son\w+=/)

    // mobile + packed without web: file link becomes unavailable (no target/rel)
    g.window = { _wiki_links: packedNoWeb, _wiki_link_policy: mobile }
    const mobileNoWeb = renderInertMarkdown('see [[docs/x|guide]]')
    expect(mobileNoWeb).toContain(
      `title="docs&#47;x" data-wiki-link ${WIKI_LINK_UNAVAILABLE_ATTR}="${WIKI_LINK_UNAVAILABLE_VALUE}">guide</a>`
    )
    expect(mobileNoWeb).not.toMatch(/target=|rel=|\son\w+=/)

    // mobile + legacy query + web: #diff drops fragment -> plain file link -> web fallback
    g.window = { _wiki_links: queryWithWeb, _wiki_link_policy: mobile }
    const mobileLegacyDiff = renderInertMarkdown('see [[worktrees/t#diff|proposal]]')
    expect(mobileLegacyDiff).toContain(
      '<a href="https&#58;&#47;&#47;example&#46;test&#47;org&#47;repo&#47;blob&#47;main&#47;worktrees&#47;t&#46;md" title="worktrees&#47;t" data-wiki-link target="_blank" rel="noopener">proposal</a>'
    )

    // desktop policy (or absent policy): existing editor anchor unchanged
    g.window = { _wiki_links: packedWithWeb, _wiki_link_policy: desktop }
    const desktopOut = renderInertMarkdown('see [[docs/x|guide]]')
    expect(desktopOut).not.toMatch(/target=|rel=|data-wiki-link-action=|\son\w+=/)
    expect(desktopOut).toContain('data-wiki-link>guide</a>')
  } finally {
    if (prevWindow === undefined) delete g.window
    else g.window = prevWindow
  }
})

test('unavailable click delegate helper: cancels and stops before opening fixed modal; ignores editor and web links', () => {
  const unavailableAnchor = { tagName: 'A', selector: WIKI_LINK_UNAVAILABLE_SELECTOR }
  const makeTarget = (matchesUnavailable: boolean, asTextNode = false) => {
    const el = {
      closest: (sel: string) => (matchesUnavailable && sel === WIKI_LINK_UNAVAILABLE_SELECTOR ? unavailableAnchor : null),
    }
    return (asTextNode ? { parentElement: el } : el) as unknown as EventTarget
  }

  // unavailable anchor: preventDefault -> stopPropagation -> showModal(fixed message), in order
  const order: string[] = []
  let shownMessage: string | null = null
  const handled = handleUnavailableWikiLinkClick(
    {
      defaultPrevented: false,
      button: 0,
      target: makeTarget(true),
      preventDefault: () => order.push('preventDefault'),
      stopPropagation: () => order.push('stopPropagation'),
    },
    msg => {
      order.push('showModal')
      shownMessage = msg
    }
  )
  expect(handled).toBe(true)
  expect(order).toEqual(['preventDefault', 'stopPropagation', 'showModal'])
  expect(shownMessage).toBe(WIKI_LINK_UNAVAILABLE_MESSAGE)

  // text node inside unavailable anchor resolves via parentElement.closest
  const textOrder: string[] = []
  const handledText = handleUnavailableWikiLinkClick(
    {
      defaultPrevented: false,
      target: makeTarget(true, true),
      preventDefault: () => textOrder.push('preventDefault'),
      stopPropagation: () => textOrder.push('stopPropagation'),
    },
    () => textOrder.push('showModal')
  )
  expect(handledText).toBe(true)
  expect(textOrder).toEqual(['preventDefault', 'stopPropagation', 'showModal'])

  // editor link, web fallback link, non-primary button, or already prevented event: untouched
  for (const [label, ev] of [
    ['non-unavailable anchor (editor or web link)', { defaultPrevented: false, button: 0, target: makeTarget(false) }],
    ['null target', { defaultPrevented: false, button: 0, target: null }],
    ['non-primary button', { defaultPrevented: false, button: 2, target: makeTarget(true) }],
    ['already defaultPrevented', { defaultPrevented: true, button: 0, target: makeTarget(true) }],
  ] as const) {
    const calls: string[] = []
    const out = handleUnavailableWikiLinkClick(
      {
        ...ev,
        preventDefault: () => calls.push('preventDefault'),
        stopPropagation: () => calls.push('stopPropagation'),
      },
      () => calls.push('showModal')
    )
    expect(out, label).toBe(false)
    expect(calls, label).toEqual([])
  }
})
