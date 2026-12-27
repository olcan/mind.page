import { expect, test } from '@playwright/test'
import {
  HAPTICS_MESSAGES,
  HAPTICS_STORAGE_KEY,
  HAPTIC_TAP,
  NATIVE_HAPTIC_HANDLER,
  createHapticGlobal,
  createTapRecognizer,
  installHaptics,
  parseHapticsCommand,
  postHaptic,
  readHapticsPreference,
  readNativeHapticHandler,
  resolveHapticControl,
  writeHapticsPreference,
  type HapticKind,
  type ResolvedControl,
} from '../../src/haptics.js'

class FakeTarget {
  listeners = new Map<string, { fn: EventListener; capture: boolean }[]>()
  addEventListener(type: string, fn: EventListener, opt?: boolean | AddEventListenerOptions) {
    const capture = typeof opt === 'boolean' ? opt : !!opt?.capture
    const list = this.listeners.get(type) ?? []
    list.push({ fn, capture })
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: EventListener, opt?: boolean | AddEventListenerOptions) {
    const capture = typeof opt === 'boolean' ? opt : !!opt?.capture
    const list = this.listeners.get(type)
    if (!list) return
    const next = list.filter(x => x.fn !== fn || x.capture !== capture)
    if (next.length) this.listeners.set(type, next)
    else this.listeners.delete(type)
  }
  emit(type: string, event: Record<string, unknown> = {}) {
    const ev = { type, target: this, ...event } as unknown as Event
    for (const item of [...(this.listeners.get(type) ?? [])]) item.fn(ev)
  }
  count() {
    let n = 0
    for (const list of this.listeners.values()) n += list.length
    return n
  }
}

type FakeEl = {
  nodeType: number
  tagName: string
  parentElement: FakeEl | null
  isConnected: boolean
  disabled?: boolean
  hidden?: boolean
  inert?: boolean
  classes: Set<string>
  attrs: Map<string, string>
  classList: { contains: (c: string) => boolean }
  hasAttribute: (k: string) => boolean
  getAttribute: (k: string) => string | null
  closest: (sel: string) => FakeEl | null
  contains: (node: unknown) => boolean
}

function matchesSimple(el: FakeEl, sel: string): boolean {
  const s = sel.trim()
  if (s === '.vault-result[data-child-tags-wired]') return el.classes.has('vault-result') && el.attrs.has('data-child-tags-wired')
  if (s.startsWith('.')) return el.classes.has(s.slice(1))
  return el.tagName.toLowerCase() === s.toLowerCase()
}

function makeEl(
  tag: string,
  opts: {
    classes?: string[]
    attrs?: Record<string, string>
    parent?: FakeEl | null
    isConnected?: boolean
    disabled?: boolean
    hidden?: boolean
    inert?: boolean
  } = {},
): FakeEl {
  const classes = new Set(opts.classes ?? [])
  const attrs = new Map(Object.entries(opts.attrs ?? {}))
  const el: FakeEl = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    parentElement: opts.parent ?? null,
    isConnected: opts.isConnected ?? true,
    disabled: opts.disabled,
    hidden: opts.hidden,
    inert: opts.inert,
    classes,
    attrs,
    classList: { contains: c => classes.has(c) },
    hasAttribute: k => attrs.has(k),
    getAttribute: k => attrs.get(k) ?? null,
    closest: sel => {
      for (let cur: FakeEl | null = el; cur; cur = cur.parentElement) if (matchesSimple(cur, sel)) return cur
      return null
    },
    contains: node => {
      for (let cur = node as FakeEl | null; cur; cur = cur.parentElement ?? null) if (cur === el) return true
      return false
    },
  }
  return el
}

function makeFakeWin(opts: {
  href?: string
  top?: boolean
  attached?: boolean
  visible?: boolean
  handler?: unknown
  hasHandler?: boolean
  throwStorage?: boolean
  throwPost?: boolean
  storage?: Map<string, string>
} = {}) {
  const posts: unknown[] = []
  const store = opts.storage ?? new Map<string, string>()
  let storageReads = 0
  let wrongReceiver = false
  const win = new FakeTarget() as unknown as FakeTarget & Record<string, unknown>
  const doc = new FakeTarget() as unknown as FakeTarget & Record<string, unknown>
  const vv = new FakeTarget()
  const url = new URL(opts.href ?? 'https://olcan.com/')
  const body = makeEl('body')
  const de = makeEl('html')
  let hitEl: FakeEl | null = null
  let hitCalls = 0
  doc.visibilityState = opts.visible === false ? 'hidden' : 'visible'
  doc.defaultView = opts.attached === false ? {} : win
  doc.body = body
  doc.documentElement = de
  doc.elementFromPoint = () => {
    hitCalls++
    return hitEl
  }
  const defaultHandler = {
    postMessage(this: unknown, word: unknown) {
      if (this !== defaultHandler) wrongReceiver = true
      if (opts.throwPost) throw new Error('post boom')
      posts.push(word)
    },
  }
  const handler = opts.hasHandler === false ? undefined : 'handler' in opts ? opts.handler : defaultHandler
  win.self = win
  win.top = opts.top === false ? {} : win
  win.location = { href: url.href, hostname: url.hostname }
  win.document = doc
  win.visualViewport = vv
  win.webkit = handler === undefined ? undefined : { messageHandlers: { [NATIVE_HAPTIC_HANDLER]: handler } }
  if (opts.throwStorage) {
    Object.defineProperty(win, 'localStorage', {
      get() {
        storageReads++
        throw new Error('storage denied')
      },
      configurable: true,
    })
  } else {
    win.localStorage = {
      getItem: (k: string) => {
        storageReads++
        return store.get(k) ?? null
      },
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    }
  }
  return {
    win: win as unknown as Window & FakeTarget,
    doc: doc as unknown as Document & FakeTarget,
    vv,
    body,
    de,
    posts,
    store,
    setHit: (el: FakeEl | null) => { hitEl = el },
    getHitCalls: () => hitCalls,
    getStorageReads: () => storageReads,
    hadWrongReceiver: () => wrongReceiver,
  }
}

test('helper checks handler before storage, preserves receiver, enforces root/visibility/mute, and swallows errors', () => {
  expect(postHaptic('light', undefined)).toBe(false)

  // Missing handler does not touch localStorage
  const noBridge = makeFakeWin({ hasHandler: false })
  expect(postHaptic('light', noBridge.win)).toBe(false)
  expect(noBridge.getStorageReads()).toBe(0)
  expect(readNativeHapticHandler(noBridge.win)).toBeNull()

  // Allowed words vs reserved/invalid words (invalid words do not touch storage)
  const ok = makeFakeWin()
  for (const bad of ['selection', 'warning', 'error', 'heavy', '', null, undefined, 42, {}]) {
    expect(postHaptic(bad, ok.win)).toBe(false)
  }
  expect(ok.getStorageReads()).toBe(0)
  expect(ok.posts).toEqual([])
  expect(postHaptic('light', ok.win)).toBe(true)
  expect(postHaptic('medium', ok.win)).toBe(true)
  expect(postHaptic('success', ok.win)).toBe(true)
  expect(ok.posts).toEqual(['light', 'medium', 'success'])
  expect(ok.hadWrongReceiver()).toBe(false)

  // Mute preference read at each event
  ok.store.set(HAPTICS_STORAGE_KEY, 'off')
  expect(postHaptic('light', ok.win)).toBe(false)
  ok.store.delete(HAPTICS_STORAGE_KEY)
  expect(postHaptic('light', ok.win)).toBe(true)
  expect(ok.posts).toEqual(['light', 'medium', 'success', 'light'])

  // Storage failure fails silent
  const badStore = makeFakeWin({ throwStorage: true })
  expect(postHaptic('light', badStore.win)).toBe(false)
  expect(badStore.posts).toEqual([])
  const throwingGet = makeFakeWin()
  ;(throwingGet.win as unknown as { localStorage: { getItem: () => string } }).localStorage.getItem = () => {
    throw new Error('read boom')
  }
  expect(postHaptic('light', throwingGet.win)).toBe(false)
  expect(throwingGet.posts).toEqual([])

  // Throwing handler and throwing webkit getter fail silent
  const throwPost = makeFakeWin({ throwPost: true })
  expect(postHaptic('light', throwPost.win)).toBe(false)
  const throwGetter = makeFakeWin()
  Object.defineProperty(throwGetter.win, 'webkit', { get() { throw new Error('wk boom') }, configurable: true })
  expect(postHaptic('light', throwGetter.win)).toBe(false)
  const nonCallable = makeFakeWin({ handler: { postMessage: 'nope' } })
  expect(postHaptic('light', nonCallable.win)).toBe(false)
  expect(nonCallable.getStorageReads()).toBe(0)

  // Frame, detached doc, visibility, fixed, shared origin, and URL vetoes
  expect(postHaptic('light', makeFakeWin({ top: false }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ attached: false }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ visible: false }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin().win, true)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'https://shared.mind.page/' }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'http://shared.localhost:3100/' }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'https://mind.page/' }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'https://olcan.com/?' }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'https://olcan.com/t/' }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'http://localhost:9999/' }).win)).toBe(false)
  expect(postHaptic('light', makeFakeWin({ href: 'https://olcan.com/#todo' }).win)).toBe(true)
  expect(postHaptic('light', makeFakeWin({ href: 'http://localhost:3100/#todo' }).win)).toBe(true)
  expect(postHaptic('light', makeFakeWin({ href: 'http://127.0.0.1:3105/' }).win)).toBe(true)
})

test('command parser and preference read/write cover on, off, bare status, invalid syntax, and storage failures', () => {
  expect(parseHapticsCommand('/_haptics')).toBe('status')
  expect(parseHapticsCommand('  /_haptics  ')).toBe('status')
  expect(parseHapticsCommand('/_haptics on')).toBe('on')
  expect(parseHapticsCommand('/_haptics   off ')).toBe('off')
  expect(parseHapticsCommand('/_haptics status')).toBe('invalid')
  expect(parseHapticsCommand('/_haptics ON')).toBe('invalid')
  expect(parseHapticsCommand('/_haptics off extra')).toBe('invalid')
  expect(parseHapticsCommand('/_haptics2')).toBeNull()
  expect(parseHapticsCommand('/_push off')).toBeNull()
  expect(HAPTICS_MESSAGES.invalidSyntax).toContain('/_haptics')

  const ok = makeFakeWin()
  expect(readHapticsPreference(ok.win)).toBe('on')
  expect(writeHapticsPreference(ok.win, 'off')).toBe(true)
  expect(ok.store.get(HAPTICS_STORAGE_KEY)).toBe('off')
  expect(readHapticsPreference(ok.win)).toBe('off')
  expect(writeHapticsPreference(ok.win, 'on')).toBe(true)
  expect(ok.store.has(HAPTICS_STORAGE_KEY)).toBe(false)
  expect(readHapticsPreference(ok.win)).toBe('on')

  const bad = makeFakeWin({ throwStorage: true })
  expect(readHapticsPreference(bad.win)).toBeNull()
  expect(writeHapticsPreference(bad.win, 'off')).toBe(false)
  expect(writeHapticsPreference(bad.win, 'on')).toBe(false)
  expect(readHapticsPreference(undefined)).toBeNull()
  expect(writeHapticsPreference(undefined, 'off')).toBe(false)
})

test('resolveHapticControl covers semantic defaults, data-haptic tap/own/off, disabled/inert/hidden, and app marks', () => {
  const btn = makeEl('button')
  const svg = makeEl('svg', { parent: btn })
  const path = makeEl('path', { parent: svg })
  expect(resolveHapticControl(path)).toEqual({ control: btn, mode: 'tap' })
  expect(resolveHapticControl({ nodeType: 3, parentElement: btn })).toEqual({ control: btn, mode: 'tap' })

  const link = makeEl('a', { attrs: { href: 'https://example.com' } })
  const bareA = makeEl('a')
  expect(resolveHapticControl(link)).toEqual({ control: link, mode: 'tap' })
  expect(resolveHapticControl(bareA)).toBeNull()

  for (const t of ['button', 'submit', 'reset', 'image']) {
    const inp = makeEl('input', { attrs: { type: t } })
    expect(resolveHapticControl(inp)).toEqual({ control: inp, mode: 'tap' })
  }
  for (const t of ['', 'text', 'password', 'datetime-local', 'checkbox', 'radio', 'file']) {
    const inp = makeEl('input', { attrs: t ? { type: t } : {} })
    expect(resolveHapticControl(inp)).toBeNull()
  }
  expect(resolveHapticControl(makeEl('textarea'))).toBeNull()
  expect(resolveHapticControl(makeEl('select'))).toBeNull()
  expect(resolveHapticControl(makeEl('div', { attrs: { contenteditable: 'true' }, parent: link }))).toBeNull()

  const roleBtn = makeEl('div', { attrs: { role: 'button' } })
  const roleLink = makeEl('span', { attrs: { role: 'link' } })
  expect(resolveHapticControl(roleBtn)).toEqual({ control: roleBtn, mode: 'tap' })
  expect(resolveHapticControl(roleLink)).toEqual({ control: roleLink, mode: 'tap' })

  // Never infer from bare mark, _clickable, .button, or handler string
  expect(resolveHapticControl(makeEl('mark'))).toBeNull()
  expect(resolveHapticControl(makeEl('div', { attrs: { _clickable: '' } }))).toBeNull()
  expect(resolveHapticControl(makeEl('div', { classes: ['button'], attrs: { onclick: 'foo()' } }))).toBeNull()

  // Explicit data-haptic tap/own/off and nearer veto winning over enclosing link
  const customTap = makeEl('div', { attrs: { 'data-haptic': 'tap' } })
  const customOwn = makeEl('button', { attrs: { 'data-haptic': 'own' } })
  const vetoInsideLink = makeEl('span', { attrs: { 'data-haptic': 'off' }, parent: link })
  const innerOfVeto = makeEl('em', { parent: vetoInsideLink })
  const offBox = makeEl('div', { attrs: { 'data-haptic': 'off' } })
  const btnInOffBox = makeEl('button', { parent: offBox })
  expect(resolveHapticControl(customTap)).toEqual({ control: customTap, mode: 'tap' })
  expect(resolveHapticControl(customOwn)).toEqual({ control: customOwn, mode: 'own' })
  expect(resolveHapticControl(innerOfVeto)).toBeNull()
  expect(resolveHapticControl(btnInOffBox)).toBeNull()

  // Disabled, aria-disabled, hidden, inert, detached (self and ancestor)
  expect(resolveHapticControl(makeEl('button', { attrs: { disabled: '' } }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { attrs: { 'aria-disabled': 'true' } }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { hidden: true }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { inert: true }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { isConnected: false }))).toBeNull()
  const inertWrap = makeEl('div', { attrs: { inert: '' } })
  const hiddenWrap = makeEl('div', { attrs: { hidden: '' } })
  const ariaDisWrap = makeEl('div', { attrs: { 'aria-disabled': 'true' } })
  const fieldDisWrap = makeEl('fieldset', { attrs: { disabled: '' } })
  expect(resolveHapticControl(makeEl('button', { parent: inertWrap }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { parent: hiddenWrap }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { parent: ariaDisWrap }))).toBeNull()
  expect(resolveHapticControl(makeEl('button', { parent: fieldDisWrap }))).toBeNull()

  // App live marks, dangling marks, wired vs inert-status vault-result links
  const itemDiv = makeEl('div', { classes: ['item'] })
  const tagMark = makeEl('mark', { attrs: { title: '#todo' }, parent: itemDiv })
  const missingMark = makeEl('mark', { classes: ['missing'], attrs: { title: '#missing' }, parent: itemDiv })
  const danglingInLink = makeEl('mark', { classes: ['dangling'], attrs: { title: '#/bad' }, parent: link })
  const linkMark = makeEl('mark', { classes: ['link'], attrs: { title: '#chat/1' } })
  const depsBox = makeEl('div', { classes: ['deps-and-dependents'], parent: itemDiv })
  const depMark = makeEl('mark', { attrs: { title: 'abc123' }, parent: depsBox })
  const lcHeader = makeEl('div', { classes: ['lc-header'] })
  const lcLabel = makeEl('mark', { classes: ['label'], attrs: { title: '#doc' }, parent: lcHeader })
  const editorBox = makeEl('div', { classes: ['editor'] })
  const editorMark = makeEl('mark', { attrs: { title: '#tag' }, parent: editorBox })
  const ageMark = makeEl('mark', { classes: ['age'], attrs: { title: '2h' }, parent: itemDiv })
  const scoreMark = makeEl('mark', { classes: ['score'], attrs: { title: 'score: 1' }, parent: itemDiv })
  expect(resolveHapticControl(tagMark)).toEqual({ control: tagMark, mode: 'tap' })
  expect(resolveHapticControl(missingMark)).toEqual({ control: missingMark, mode: 'tap' })
  expect(resolveHapticControl(danglingInLink)).toBeNull()
  expect(resolveHapticControl(linkMark)).toEqual({ control: linkMark, mode: 'tap' })
  expect(resolveHapticControl(depMark)).toEqual({ control: depMark, mode: 'tap' })
  expect(resolveHapticControl(lcLabel)).toEqual({ control: lcLabel, mode: 'tap' })
  expect(resolveHapticControl(editorMark)).toBeNull()
  expect(resolveHapticControl(ageMark)).toBeNull()
  expect(resolveHapticControl(scoreMark)).toBeNull()

  const wiredVr = makeEl('div', { classes: ['vault-result'], attrs: { 'data-child-tags-wired': '' }, parent: itemDiv })
  const unwiredVr = makeEl('div', { classes: ['vault-result'], parent: itemDiv })
  const statusLine = makeEl('span', { classes: ['inert-status'], parent: itemDiv })
  const vrTag = makeEl('mark', { attrs: { 'data-tag': '#x', title: '#x' }, parent: wiredVr })
  const vrDangling = makeEl('mark', { classes: ['dangling'], attrs: { 'data-tag': '#/x' }, parent: wiredVr })
  const vrTagLink = makeEl('code', { attrs: { 'data-tag-link': '#x' }, parent: wiredVr })
  const vrCmdLink = makeEl('code', { attrs: { 'data-command-link': '/todo' }, parent: wiredVr })
  const unwiredCmd = makeEl('code', { attrs: { 'data-command-link': '/todo' }, parent: unwiredVr })
  const closedCmd = makeEl('code', { attrs: { 'data-command-link': '/todo' }, parent: statusLine })
  const closedTag = makeEl('code', { attrs: { 'data-tag-link': '#x' }, parent: statusLine })
  expect(resolveHapticControl(vrTag)).toEqual({ control: vrTag, mode: 'tap' })
  expect(resolveHapticControl(vrDangling)).toBeNull()
  expect(resolveHapticControl(vrTagLink)).toEqual({ control: vrTagLink, mode: 'tap' })
  expect(resolveHapticControl(vrCmdLink)).toEqual({ control: vrCmdLink, mode: 'tap' })
  expect(resolveHapticControl(unwiredCmd)).toBeNull()
  expect(resolveHapticControl(closedCmd)).toBeNull()
  expect(resolveHapticControl(closedTag)).toBeNull()

  // Todo row (.list-item[data-haptic=tap]) & DND row (.dnd-row[data-haptic=tap]): innermost control wins
  const rowBox = makeEl('div', { classes: ['list-item-container'], parent: itemDiv })
  const rowItem = makeEl('div', { classes: ['list-item'], attrs: { 'data-haptic': 'tap' }, parent: rowBox })
  const rowText = makeEl('span', { classes: ['ltr-text'], parent: rowItem })
  const rowAge = makeEl('mark', { classes: ['age'], attrs: { title: '2h' }, parent: rowItem })
  const rowScore = makeEl('mark', { classes: ['score'], attrs: { title: 'score: +5' }, parent: rowItem })
  const rowTag = makeEl('mark', { attrs: { title: '#work', 'data-haptic': 'tap' }, parent: rowItem })
  const rowBell = makeEl('mark', { classes: ['waits'], attrs: { 'data-haptic': 'tap' }, parent: rowItem })
  const rowLink = makeEl('a', { attrs: { href: 'https://example.invalid/r' }, parent: rowItem })
  const dndRow = makeEl('div', { classes: ['dnd-row'], attrs: { 'data-haptic': 'tap' }, parent: itemDiv })
  const dndInner = makeEl('div', { classes: ['list-item'], parent: dndRow })
  const dndMark = makeEl('mark', { classes: ['dnd'], parent: dndInner })
  expect(resolveHapticControl(rowBox)).toBeNull()
  expect(resolveHapticControl(rowText)).toEqual({ control: rowItem, mode: 'tap' })
  expect(resolveHapticControl(rowAge)).toEqual({ control: rowItem, mode: 'tap' })
  expect(resolveHapticControl(rowScore)).toEqual({ control: rowItem, mode: 'tap' })
  expect(resolveHapticControl(rowTag)).toEqual({ control: rowTag, mode: 'tap' })
  expect(resolveHapticControl(rowBell)).toEqual({ control: rowBell, mode: 'tap' })
  expect(resolveHapticControl(rowLink)).toEqual({ control: rowLink, mode: 'tap' })
  expect(resolveHapticControl(dndMark)).toEqual({ control: dndRow, mode: 'tap' })

  // Part 3 marks: .column-padding, .inert-block (innermost wins; dangling stops walk), item footer toggles, Select Images label, talker head/target
  const colPad = makeEl('div', { classes: ['column-padding'], attrs: { 'data-haptic': 'tap' } })
  const inertBlock = makeEl('span', { classes: ['inert-block'], attrs: { 'data-haptic': 'tap' }, parent: itemDiv })
  const inertLine = makeEl('span', { classes: ['inert-line'], parent: inertBlock })
  const inertStatus = makeEl('span', { classes: ['inert-status'], parent: inertLine })
  const closedCmdInBlock = makeEl('code', { attrs: { 'data-command-link': '/_haptics' }, parent: inertStatus })
  const openVrInBlock = makeEl('div', { classes: ['vault-result'], attrs: { 'data-child-tags-wired': '' }, parent: inertBlock })
  const openPlainInBlock = makeEl('p', { parent: openVrInBlock })
  const openCmdInBlock = makeEl('code', { attrs: { 'data-command-link': '/_haptics' }, parent: openVrInBlock })
  const openDanglingInBlock = makeEl('mark', { classes: ['dangling'], attrs: { 'data-tag': '#/gone' }, parent: openVrInBlock })
  const logSummary = makeEl('div', { classes: ['log-summary'], attrs: { 'data-haptic': 'tap' }, parent: itemDiv })
  const logDot = makeEl('span', { classes: ['log-dot'], parent: logSummary })
  const depsSummary = makeEl('div', { classes: ['deps-summary'], attrs: { 'data-haptic': 'tap' }, parent: itemDiv })
  const depTitle = makeEl('span', { classes: ['deps-title'], attrs: { 'data-haptic': 'tap' }, parent: depsBox })
  const imgLabel = makeEl('label', { classes: ['button'], attrs: { 'data-haptic': 'tap' } })
  const talkerHead = makeEl('div', { classes: ['talker-head'], attrs: { 'data-haptic': 'tap' } })
  const talkerPhase = makeEl('span', { classes: ['talker-phase'], parent: talkerHead })
  const talkerTargetOn = makeEl('span', { classes: ['talker-target'], attrs: { 'data-haptic': 'tap' }, parent: talkerHead })
  const talkerTargetOff = makeEl('span', { classes: ['talker-target'], attrs: { 'data-haptic': 'off' }, parent: talkerHead })
  expect(resolveHapticControl(colPad)).toEqual({ control: colPad, mode: 'tap' })
  expect(resolveHapticControl(closedCmdInBlock)).toEqual({ control: inertBlock, mode: 'tap' })
  expect(resolveHapticControl(openPlainInBlock)).toEqual({ control: inertBlock, mode: 'tap' })
  expect(resolveHapticControl(openCmdInBlock)).toEqual({ control: openCmdInBlock, mode: 'tap' })
  expect(resolveHapticControl(openDanglingInBlock)).toBeNull()
  expect(resolveHapticControl(logDot)).toEqual({ control: logSummary, mode: 'tap' })
  expect(resolveHapticControl(depsSummary)).toEqual({ control: depsSummary, mode: 'tap' })
  expect(resolveHapticControl(depTitle)).toEqual({ control: depTitle, mode: 'tap' })
  expect(resolveHapticControl(imgLabel)).toEqual({ control: imgLabel, mode: 'tap' })
  expect(resolveHapticControl(talkerPhase)).toEqual({ control: talkerHead, mode: 'tap' })
  expect(resolveHapticControl(talkerTargetOn)).toEqual({ control: talkerTargetOn, mode: 'tap' })
  expect(resolveHapticControl(talkerTargetOff)).toBeNull()
})

test('pure tap recognizer enforces distance, duration, slide-off/back, replacement, overlap lift orders, cancel, scroll, and owned claims', () => {
  const A = { name: 'A' }, B = { name: 'B' }, OWN = { name: 'OWN' }
  const map = new Map<unknown, ResolvedControl<object>>([
    [A, { control: A, mode: 'tap' }],
    [B, { control: B, mode: 'tap' }],
    [OWN, { control: OWN, mode: 'own' }],
  ])
  let clock = 1000
  let hitResult: ResolvedControl<object> | null = null
  let hitCount = 0
  const emitted: HapticKind[] = []
  const rec = createTapRecognizer<object>({
    resolveTarget: t => map.get(t) ?? null,
    hitTest: () => { hitCount++; return hitResult },
    isScrollRelevant: (target, ctrl) => target === 'doc' || target === ctrl,
    now: () => clock,
    emit: kind => { emitted.push(kind); return true },
  })
  const down = (target: unknown, opts: Record<string, unknown> = {}) =>
    rec.onPointerDown({ isTrusted: true, pointerType: 'touch', pointerId: 1, isPrimary: true, button: 0, clientX: 100, clientY: 100, timeStamp: clock, target, ...opts })
  const move = (x: number, y: number, opts: Record<string, unknown> = {}) =>
    rec.onPointerMove({ isTrusted: true, pointerType: 'touch', pointerId: 1, clientX: x, clientY: y, timeStamp: clock, ...opts })
  const up = (x = 100, y = 100, opts: Record<string, unknown> = {}) =>
    rec.onPointerUp({ isTrusted: true, pointerType: 'touch', pointerId: 1, button: 0, clientX: x, clientY: y, timeStamp: clock, ...opts })
  const take = () => emitted.splice(0, emitted.length)

  // Boundaries: 7.99 px & 499 ms pass; 8 px & 500 ms reject; zero hitTest calls on move
  hitResult = { control: A, mode: 'tap' }
  down(A)
  move(105, 106) // hypot = 7.81 < 8
  expect(hitCount).toBe(0)
  clock += HAPTIC_TAP.maxMs - 1
  up(107.99, 100)
  expect(take()).toEqual(['light'])
  expect(hitCount).toBe(1)

  // Exact 500 ms fails
  down(A)
  clock += HAPTIC_TAP.maxMs
  up(100, 100)
  expect(take()).toEqual([])

  // Exact 8 px on move, then return to origin (never rearms)
  down(A)
  move(108, 100)
  move(100, 100)
  clock += 20
  up(100, 100)
  expect(take()).toEqual([])

  // Exact 8 px at final point with no move
  down(A)
  clock += 20
  up(108, 100)
  expect(take()).toEqual([])

  // Release hit test on different control or replaced control object fails
  down(A)
  hitResult = { control: B, mode: 'tap' }
  clock += 20
  up(102, 100)
  expect(take()).toEqual([])
  down(A)
  hitResult = { control: { name: 'A' }, mode: 'tap' } // replaced identity
  clock += 20
  up(100, 100)
  expect(take()).toEqual([])

  // Synthetic pointer events ignored without changing active tap state
  hitResult = { control: A, mode: 'tap' }
  down(A)
  rec.onPointerMove({ isTrusted: false, pointerType: 'touch', pointerId: 1, clientX: 500, clientY: 500 })
  rec.onPointerCancel({ isTrusted: false, pointerType: 'touch', pointerId: 1 })
  rec.onPointerDown({ isTrusted: false, pointerType: 'touch', pointerId: 2, isPrimary: false, button: 0, clientX: 20, clientY: 20 })
  clock += 30
  up(100, 100)
  expect(take()).toEqual(['light'])

  // Overlap in BOTH lift orders (and starting outside a control)
  // Order 1: primary down on A, secondary down on prose, secondary up, primary up -> silent
  down(A, { pointerId: 1, isPrimary: true })
  down(null, { pointerId: 2, isPrimary: false })
  clock += 30
  up(20, 20, { pointerId: 2 })
  up(100, 100, { pointerId: 1 })
  expect(take()).toEqual([])

  // Order 2: primary down on A, secondary down on prose, primary up, secondary up -> silent
  down(A, { pointerId: 1, isPrimary: true })
  down(null, { pointerId: 2, isPrimary: false })
  clock += 30
  up(100, 100, { pointerId: 1 })
  up(20, 20, { pointerId: 2 })
  expect(take()).toEqual([])

  // Prose primary down + secondary down on A -> silent; fresh tap after all lift -> passes
  down(null, { pointerId: 1, isPrimary: true })
  down(A, { pointerId: 2, isPrimary: false })
  clock += 30
  up(100, 100, { pointerId: 2 })
  up(20, 20, { pointerId: 1 })
  expect(take()).toEqual([])
  down(A, { pointerId: 3, isPrimary: true })
  clock += 30
  up(100, 100, { pointerId: 3 })
  expect(take()).toEqual(['light'])

  // pointercancel, relevant vs irrelevant scroll, onCancel
  down(A, { pointerId: 4 })
  rec.onPointerCancel({ isTrusted: true, pointerType: 'touch', pointerId: 4 })
  up(100, 100, { pointerId: 4 })
  expect(take()).toEqual([])

  down(A, { pointerId: 5 })
  rec.onScroll('other', false) // irrelevant container does not cancel
  clock += 20
  up(100, 100, { pointerId: 5 })
  expect(take()).toEqual(['light'])

  down(A, { pointerId: 6 })
  rec.onScroll('doc', false) // relevant scroll cancels
  clock += 20
  up(100, 100, { pointerId: 6 })
  expect(take()).toEqual([])

  down(A, { pointerId: 7 })
  rec.onCancel() // e.g. contextmenu / dragstart / todo drag start
  clock += 20
  up(100, 100, { pointerId: 7 })
  expect(take()).toEqual([])

  // Owned control: pointerup claim, touch click claim, synthetic click between release and real click,
  // delayed click expiry, non-pointer click rejection, next press expiry
  hitResult = { control: OWN, mode: 'own' }
  down(OWN, { pointerId: 10 })
  clock += 30
  up(100, 100, { pointerId: 10 })
  expect(take()).toEqual([]) // release alone stays silent
  // Synthetic click does not emit and does not consume owned slot
  expect(rec.claim(OWN, { isTrusted: false, type: 'click', pointerType: 'touch', pointerId: 10, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  // Non-pointer keyboard click does not emit and does not consume
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: '', pointerId: -1, detail: 0, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', detail: 0, timeStamp: clock }, 'light')).toBe(false)
  // Wrong pointerId or wrong control rejected
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 11, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(A, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 10, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  // Real matching touch click succeeds ONCE (e.g. Done upgrading to 'success')
  clock += 25
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 10, detail: 1, timeStamp: clock }, 'success')).toBe(true)
  expect(take()).toEqual(['success'])
  // Second claim on same release returns false
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 10, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Legacy MouseEvent click (no pointerType/pointerId, detail: 1) also claims
  down(OWN, { pointerId: 12 })
  clock += 20
  up(100, 100, { pointerId: 12 })
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])

  // Matching pointerup claim (typing row)
  down(OWN, { pointerId: 13 })
  clock += 20
  up(100, 100, { pointerId: 13 })
  expect(rec.claim(OWN, { isTrusted: true, type: 'pointerup', pointerType: 'touch', pointerId: 13, button: 0, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])

  // Delayed click past deadline expires
  down(OWN, { pointerId: 14 })
  clock += 20
  up(100, 100, { pointerId: 14 })
  clock += HAPTIC_TAP.claimMs
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 14, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Claim expires against live clock at use even when click's own event timestamp is fixed near release (499 ms passes, 500 ms fails and drops state)
  down(OWN, { pointerId: 17 })
  clock += 20
  const relTs499 = clock
  up(100, 100, { pointerId: 17 })
  clock += HAPTIC_TAP.claimMs - 1
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 17, detail: 1, timeStamp: relTs499 + 10 }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])

  down(OWN, { pointerId: 18 })
  clock += 20
  const relTs500 = clock
  up(100, 100, { pointerId: 18 })
  clock += HAPTIC_TAP.claimMs
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 18, detail: 1, timeStamp: relTs500 + 10 }, 'light')).toBe(false)
  expect(take()).toEqual([])
  // Expired owned state was dropped: even rewinding clock cannot claim it
  clock = relTs500 + 20
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 18, detail: 1, timeStamp: relTs500 + 10 }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Next press expires unconsumed owned release
  down(OWN, { pointerId: 15 })
  clock += 20
  up(100, 100, { pointerId: 15 })
  clock += 10
  down(null, { pointerId: 16 })
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 15, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])
})

test('installHaptics skips absent bridge, ignores element blur, cancels on scrolls/blur/hide, and never double-posts on second mount', () => {
  // No native handler -> zero listeners installed
  const noBridge = makeFakeWin({ hasHandler: false })
  const noopCtrl = installHaptics(noBridge.win, noBridge.doc)
  expect(noBridge.win.count()).toBe(0)
  expect(noBridge.doc.count()).toBe(0)
  expect(noBridge.vv.count()).toBe(0)
  noopCtrl.destroy()

  // With native handler: mount, double-mount, blur, scroll (Body/Page/viewport/container), mute, cancel
  let clock = 500
  const env = makeFakeWin()
  const btn = makeEl('button', { parent: env.body })
  const otherBox = makeEl('div', { parent: env.body })
  const ownBtn = makeEl('button', { attrs: { 'data-haptic': 'own' }, parent: env.body })
  const helper = createHapticGlobal(env.win, false)

  const m1 = installHaptics(env.win, env.doc, { now: () => clock })
  // Second overlapping mount replaces the first so one tap posts ONCE
  const m2 = installHaptics(env.win, env.doc, { now: () => clock })
  const tap = (el: FakeEl, id: number, between?: () => void) => {
    env.setHit(el)
    env.win.emit('pointerdown', { isTrusted: true, pointerType: 'touch', pointerId: id, isPrimary: true, button: 0, clientX: 50, clientY: 50, timeStamp: clock, target: el })
    between?.()
    clock += 40
    env.win.emit('pointerup', { isTrusted: true, pointerType: 'touch', pointerId: id, button: 0, clientX: 50, clientY: 50, timeStamp: clock, target: el })
  }

  tap(btn, 1)
  expect(env.posts.splice(0)).toEqual(['light'])

  // Destroying stale m1 leaves m2 active and still posting once
  m1.destroy()
  tap(btn, 2)
  expect(env.posts.splice(0)).toEqual(['light'])

  // Element blur is ignored; trusted window blur cancels; synthetic window blur does not
  tap(btn, 3, () => env.win.emit('blur', { isTrusted: true, target: btn }))
  expect(env.posts.splice(0)).toEqual(['light'])
  tap(btn, 4, () => env.win.emit('blur', { isTrusted: true, target: env.win }))
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 40, () => env.win.emit('blur', { isTrusted: false, target: env.win }))
  expect(env.posts.splice(0)).toEqual(['light'])

  // Scroll cancellation: trusted Body/Page/viewport/container cancel; unrelated box and synthetic scroll/vv.scroll do not
  tap(btn, 5, () => env.win.emit('scroll', { isTrusted: true, target: otherBox }))
  expect(env.posts.splice(0)).toEqual(['light'])
  tap(btn, 6, () => env.win.emit('scroll', { isTrusted: true, target: env.body }))
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 7, () => env.win.emit('scroll', { isTrusted: true, target: env.win }))
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 8, () => env.win.emit('scroll', { isTrusted: true, target: env.de }))
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 9, () => env.vv.emit('scroll', { isTrusted: true }))
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 41, () => env.win.emit('scroll', { isTrusted: false, target: env.body }))
  expect(env.posts.splice(0)).toEqual(['light'])
  tap(btn, 42, () => env.vv.emit('scroll', { isTrusted: false }))
  expect(env.posts.splice(0)).toEqual(['light'])

  // Hide and trusted pagehide cancel; synthetic pagehide does not
  tap(btn, 10, () => {
    ;(env.doc as unknown as { visibilityState: string }).visibilityState = 'hidden'
    env.doc.emit('visibilitychange', {})
    ;(env.doc as unknown as { visibilityState: string }).visibilityState = 'visible'
  })
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 11, () => env.win.emit('pagehide', { isTrusted: true }))
  expect(env.posts.splice(0)).toEqual([])
  tap(btn, 43, () => env.win.emit('pagehide', { isTrusted: false }))
  expect(env.posts.splice(0)).toEqual(['light'])

  // Explicit cancel (todo drag start) retires pending tap even when muted
  env.store.set(HAPTICS_STORAGE_KEY, 'off')
  tap(btn, 12, () => {
    helper.cancel()
    env.store.delete(HAPTICS_STORAGE_KEY)
  })
  expect(env.posts.splice(0)).toEqual([])

  // Nested control inside a marked todo row emits exactly one light; drag cancel or scroll on row emits zero
  const todoRow = makeEl('div', { classes: ['list-item'], attrs: { 'data-haptic': 'tap' }, parent: env.body })
  const todoTag = makeEl('mark', { attrs: { title: '#todo', 'data-haptic': 'tap' }, parent: todoRow })
  const todoPlain = makeEl('span', { parent: todoRow })
  tap(todoPlain, 21)
  expect(env.posts.splice(0)).toEqual(['light'])
  tap(todoTag, 22)
  expect(env.posts.splice(0)).toEqual(['light'])
  tap(todoPlain, 23, () => { helper.cancel(); helper('medium') })
  expect(env.posts.splice(0)).toEqual(['medium'])
  tap(todoPlain, 24, () => env.win.emit('scroll', { isTrusted: true, target: env.body }))
  expect(env.posts.splice(0)).toEqual([])

  // Owned control claimed through createHapticGlobal.claim
  tap(ownBtn, 13)
  expect(env.posts.splice(0)).toEqual([])
  expect(helper.claim(ownBtn, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 13, detail: 1, timeStamp: clock + 10 }, 'success')).toBe(true)
  expect(env.posts.splice(0)).toEqual(['success'])

  // Pointermove does zero hit tests and zero storage reads
  const hitsBefore = env.getHitCalls()
  const readsBefore = env.getStorageReads()
  env.win.emit('pointerdown', { isTrusted: true, pointerType: 'touch', pointerId: 14, isPrimary: true, button: 0, clientX: 50, clientY: 50, timeStamp: clock, target: btn })
  for (let i = 1; i <= 5; i++) {
    env.win.emit('pointermove', { isTrusted: true, pointerType: 'touch', pointerId: 14, clientX: 50 + i, clientY: 50, timeStamp: clock + i })
  }
  expect(env.getHitCalls()).toBe(hitsBefore)
  expect(env.getStorageReads()).toBe(readsBefore)
  env.win.emit('pointercancel', { isTrusted: true, pointerType: 'touch', pointerId: 14 })

  // Unmount tears down all listeners; remounting posts once
  m2.destroy()
  expect(env.win.count()).toBe(0)
  expect(env.doc.count()).toBe(0)
  expect(env.vv.count()).toBe(0)
  tap(btn, 15)
  expect(env.posts.splice(0)).toEqual([])

  const m3 = installHaptics(env.win, env.doc, { now: () => clock })
  tap(btn, 16)
  expect(env.posts.splice(0)).toEqual(['light'])
  m3.destroy()
})

test('claim honours phone mouse-shaped click once with requested kind, plus touch and legacy clicks', () => {
  const OWN = { name: 'OWN' }
  const map = new Map<unknown, ResolvedControl<object>>([[OWN, { control: OWN, mode: 'own' }]])
  let clock = 2000
  const emitted: HapticKind[] = []
  const rec = createTapRecognizer<object>({
    resolveTarget: t => map.get(t) ?? null,
    hitTest: () => ({ control: OWN, mode: 'own' }),
    now: () => clock,
    emit: kind => { emitted.push(kind); return true },
  })
  const releaseOwned = (pointerId: number) => {
    rec.onPointerDown({ isTrusted: true, pointerType: 'touch', pointerId, isPrimary: true, button: 0, clientX: 40, clientY: 40, timeStamp: clock, target: OWN })
    clock += 25
    rec.onPointerUp({ isTrusted: true, pointerType: 'touch', pointerId, button: 0, clientX: 40, clientY: 40, timeStamp: clock, target: OWN })
  }
  const take = () => emitted.splice(0, emitted.length)

  // Phone engine shape (WebKit compatibility mouse click: pointerType 'mouse', pointerId 1, detail 1) honoured ONCE with requested kind
  releaseOwned(10)
  clock += 12
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  releaseOwned(11)
  clock += 12
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'success')).toBe(true)
  expect(take()).toEqual(['success'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'success')).toBe(false)
  expect(take()).toEqual([])

  // Still honoured: test browser touch click (same pointerId) and older shape without pointer fields (detail 1)
  releaseOwned(20)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 20, detail: 1, timeStamp: clock }, 'medium')).toBe(true)
  expect(take()).toEqual(['medium'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 20, detail: 1, timeStamp: clock }, 'medium')).toBe(false)
  expect(take()).toEqual([])

  releaseOwned(21)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Negative pointerIds other than -1 (W3C signed long; -1 reserved for non-pointing input)
  releaseOwned(-7)
  clock += 12
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -7, detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -7, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  releaseOwned(7)
  clock += 12
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -9, detail: 0, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: NaN, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: Infinity, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -Infinity, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -9, detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -9, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  releaseOwned(-12)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: -13, detail: 1, timeStamp: clock }, 'medium')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: NaN, detail: 1, timeStamp: clock }, 'medium')).toBe(false)
  expect(take()).toEqual([])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: -12, detail: 1, timeStamp: clock }, 'medium')).toBe(true)
  expect(take()).toEqual(['medium'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: -12, detail: 1, timeStamp: clock }, 'medium')).toBe(false)
  expect(take()).toEqual([])

  releaseOwned(-14)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerId: -15, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerId: Infinity, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerId: -14, detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(take()).toEqual(['light'])
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerId: -14, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Matching -1 is still refused across mouse, touch, and absent-type clicks
  releaseOwned(-1)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: -1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerId: -1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Phone engine shape through installHaptics + createHapticGlobal.claim
  const env = makeFakeWin()
  const ownBtn = makeEl('button', { attrs: { 'data-haptic': 'own' }, parent: env.body })
  const helper = createHapticGlobal(env.win, false)
  const mounted = installHaptics(env.win, env.doc, { now: () => clock })
  env.setHit(ownBtn)
  env.win.emit('pointerdown', { isTrusted: true, pointerType: 'touch', pointerId: 22, isPrimary: true, button: 0, clientX: 50, clientY: 50, timeStamp: clock, target: ownBtn })
  clock += 30
  env.win.emit('pointerup', { isTrusted: true, pointerType: 'touch', pointerId: 22, button: 0, clientX: 50, clientY: 50, timeStamp: clock, target: ownBtn })
  expect(env.posts.splice(0)).toEqual([])
  clock += 10
  expect(helper.claim(ownBtn, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(true)
  expect(env.posts.splice(0)).toEqual(['light'])
  expect(helper.claim(ownBtn, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(env.posts.splice(0)).toEqual([])
  mounted.destroy()
})

test('claim still refuses other control, expiry past 500 ms, untrusted, other touch, pen, non-pointer mouse, and no prior owned release', () => {
  const OWN = { name: 'OWN' }, OTHER = { name: 'OTHER' }
  const map = new Map<unknown, ResolvedControl<object>>([
    [OWN, { control: OWN, mode: 'own' }],
    [OTHER, { control: OTHER, mode: 'own' }],
  ])
  let clock = 3000
  const emitted: HapticKind[] = []
  const rec = createTapRecognizer<object>({
    resolveTarget: t => map.get(t) ?? null,
    hitTest: () => ({ control: OWN, mode: 'own' }),
    now: () => clock,
    emit: kind => { emitted.push(kind); return true },
  })
  const releaseOwned = (pointerId: number) => {
    rec.onPointerDown({ isTrusted: true, pointerType: 'touch', pointerId, isPrimary: true, button: 0, clientX: 40, clientY: 40, timeStamp: clock, target: OWN })
    clock += 25
    rec.onPointerUp({ isTrusted: true, pointerType: 'touch', pointerId, button: 0, clientX: 40, clientY: 40, timeStamp: clock, target: OWN })
  }
  const take = () => emitted.splice(0, emitted.length)

  // Click on another control
  releaseOwned(30)
  clock += 10
  expect(rec.claim(OTHER, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Untrusted click
  releaseOwned(31)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: false, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Click naming another touch (different pointerId)
  releaseOwned(32)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 33, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Pen's click (both matching and differing pointerId)
  releaseOwned(34)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'pen', pointerId: 34, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'pen', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Non-pointer mouse click (detail 0 or pointerId -1)
  releaseOwned(35)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 0, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: -1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // After 500 ms (wall-clock expiry and event-age expiry)
  releaseOwned(36)
  clock += HAPTIC_TAP.claimMs
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  releaseOwned(37)
  const relTs = clock
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: relTs + HAPTIC_TAP.claimMs }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Unsupported event type (neither click nor pointerup)
  releaseOwned(39)
  clock += 10
  expect(rec.claim(OWN, { isTrusted: true, type: 'mouseup', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])

  // Live owned release cleared by real desktop mouse press+release (and bare clicks with no owned release)
  releaseOwned(38)
  rec.onPointerDown({ isTrusted: true, pointerType: 'mouse', pointerId: 1, isPrimary: true, button: 0, clientX: 40, clientY: 40, timeStamp: clock, target: OWN })
  clock += 20
  rec.onPointerUp({ isTrusted: true, pointerType: 'mouse', pointerId: 1, button: 0, clientX: 40, clientY: 40, timeStamp: clock, target: OWN })
  clock += 5
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'mouse', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', pointerType: 'touch', pointerId: 1, detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(rec.claim(OWN, { isTrusted: true, type: 'click', detail: 1, timeStamp: clock }, 'light')).toBe(false)
  expect(take()).toEqual([])
})
