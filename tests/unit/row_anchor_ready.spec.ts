import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'

const ROUTE_PATH = resolve(process.cwd(), 'src/routes/index.svelte')

function extractRowAnchorBlocks() {
  const full = readFileSync(ROUTE_PATH, 'utf8')
  const openTag = full.indexOf('<script lang="ts">')
  const closeTag = full.indexOf('</script>', openTag)
  if (openTag < 0 || closeTag < 0) throw new Error('script block not found in src/routes/index.svelte')
  const script = full.slice(openTag + '<script lang="ts">'.length, closeTag)

  const wheelIdx = script.indexOf("for (const type of ['wheel', 'touchmove'])")
  if (wheelIdx < 0) throw new Error('wheel/touchmove listener loop not found')
  const wheelEnd = script.indexOf('\n    window[\'_user_input\'] = userInput', wheelIdx)
  if (wheelEnd < 0) throw new Error('end of row-anchor listener block not found')
  const wheelClose = script.indexOf('      )\n', wheelIdx)
  if (wheelClose < 0 || wheelClose >= wheelEnd) throw new Error('wheel listener close not found')
  const listenerTs = script.slice(wheelClose + '      )\n'.length, wheelEnd)

  const carryEnd = script.indexOf("window['_carry_channel_input'] = carryChannelInput\n  }\n", wheelEnd)
  if (carryEnd < 0) throw new Error('carry_channel_input end not found')
  const launchComment = script.indexOf('\n  // THE LAUNCH\'S QUERY', carryEnd)
  if (launchComment < 0) throw new Error('THE LAUNCH\'S QUERY marker not found')
  const predTs = script.slice(carryEnd + "window['_carry_channel_input'] = carryChannelInput\n  }\n".length, launchComment)

  const combinedTs = `${predTs}\nif (isClient) {\n${listenerTs}\n}\n`
  const js = ts.transpileModule(combinedTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
  return { listenerTs, predTs, js }
}

type ListenerRec = { fn: (e: unknown) => void; opts: unknown }

function createRouteReadyHarness({ pageScrollMode = false }: { pageScrollMode?: boolean } = {}) {
  const { js } = extractRowAnchorBlocks()
  let now = 10_000
  const RealDate = Date
  class FakeDate extends RealDate {
    static now() {
      return now
    }
  }
  const winListeners = new Map<string, ListenerRec[]>()
  const docListeners = new Map<string, ListenerRec[]>()
  const add = (map: Map<string, ListenerRec[]>, type: string, fn: (e: unknown) => void, opts: unknown) => {
    const arr = map.get(type) ?? []
    arr.push({ fn, opts })
    map.set(type, arr)
  }

  const body = { id: 'body' }
  const altScroller = { id: 'docEl' }
  let itemsSomeCalls = 0
  let docWidthCalls = 0

  const env = {
    isClient: true,
    pageScrollMode,
    scroller: pageScrollMode ? altScroller : body,
    visibilityState: 'visible',
    initialized: true,
    processed: true,
    rendered: true,
    headerScrolled: true,
    loadingVisible: false,
    renderingVisibleItems: false,
    disableScrollingOnLayout: false,
    modalVisible: false,
    deleteConfirmPending: false,
    chooserPresent: false,
    signingIn: false,
    signInRecovery: false,
    nativeSignIn: null as unknown,
    nativeSignInPhase: null as unknown,
    signingOut: false,
    signedOut: false,
    reloading: false,
    reloading_after_restore: false,
    nativeNeedsReload: false,
    nativeGuarded: false,
    pageRecovering: false,
    recoveryPrompt: null as unknown,
    clearingFirestoreCache: false,
    firestore_shutdown_prompted: false,
    ingressStopped: false,
    notificationAccountLeft: false,
    historyOwner: 'owner-1' as string | null,
    popStateDeferred: false,
    positionUnknown: false,
    scrollBackPending: false,
    popStateScrollPending: false,
    skipScrollForPopState: false,
    scrollToTopOnPopState: false,
    historyUpdatePending: false,
    pendingHistoryHasPending: false,
    stopPending: null as unknown,
    stopWork: [] as unknown[],
    editorChangePending: false,
    launchQueryPending: false,
    launchQueryKept: false,
    collapsedToggle: null as unknown,
    editingItems: [] as number[],
    focusedItem: -1,
    rawItems: [{ editing: false, composing: false }] as Array<{ editing?: boolean; composing?: boolean }>,
    totalItemHeight: 1200,
    lastDocumentWidth: 430,
    currentDocumentWidth: 430,
    appliedZoom: 1,
    zoom: null as { text: string; factor: number } | null,
    lastAppliedZoom: '',
    lastReaderScrollTime: 0,
    lastScrollTime: 0,
    lastEditTime: 0,
    lastResizeTime: 0,
  }

  const win: Record<string, unknown> = {
    addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => add(winListeners, type, fn, opts),
  }
  Object.defineProperty(win, '_notification_account_left', {
    get: () => env.notificationAccountLeft,
  })
  const doc = {
    body,
    get visibilityState() {
      return env.visibilityState
    },
    getElementById: (id: string) => (id === SCROLLER_CHOOSER_ID && env.chooserPresent ? { id } : null),
    addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => add(docListeners, type, fn, opts),
  }
  const itemsProxy = {
    some(fn: (it: { editing?: boolean; composing?: boolean }) => boolean) {
      itemsSomeCalls++
      return env.rawItems.some(fn)
    },
  }
  const historyUnsettled = () => !env.historyOwner || env.popStateDeferred
  const historyOffEntry = () => historyUnsettled() || env.positionUnknown

  const factory = new Function(
    'env',
    'Date',
    'window',
    'document',
    'SCROLLER_CHOOSER_ID',
    'items',
    'historyUnsettled',
    'historyOffEntry',
    'getDocumentWidth',
    `
    const modal = { visible: () => env.modalVisible }
    const pendingHistory = { hasPending: () => env.pendingHistoryHasPending }
    const isNativeGuarded = () => env.nativeGuarded
    const pageRecovering = () => env.pageRecovering
    const scope = {
      get isClient() { return env.isClient },
      get pageScrollMode() { return env.pageScrollMode },
      get scroller() { return env.scroller },
      get initialized() { return env.initialized },
      get processed() { return env.processed },
      get rendered() { return env.rendered },
      get headerScrolled() { return env.headerScrolled },
      get loadingVisible() { return env.loadingVisible },
      get renderingVisibleItems() { return env.renderingVisibleItems },
      get disableScrollingOnLayout() { return env.disableScrollingOnLayout },
      get deleteConfirmPending() { return env.deleteConfirmPending },
      get signingIn() { return env.signingIn },
      get signInRecovery() { return env.signInRecovery },
      get nativeSignIn() { return env.nativeSignIn },
      get nativeSignInPhase() { return env.nativeSignInPhase },
      get signingOut() { return env.signingOut },
      get signedOut() { return env.signedOut },
      get reloading() { return env.reloading },
      get reloading_after_restore() { return env.reloading_after_restore },
      get nativeNeedsReload() { return env.nativeNeedsReload },
      get recoveryPrompt() { return env.recoveryPrompt },
      get clearingFirestoreCache() { return env.clearingFirestoreCache },
      get firestore_shutdown_prompted() { return env.firestore_shutdown_prompted },
      get ingressStopped() { return env.ingressStopped },
      get scrollBackPending() { return env.scrollBackPending },
      get popStateScrollPending() { return env.popStateScrollPending },
      get skipScrollForPopState() { return env.skipScrollForPopState },
      get scrollToTopOnPopState() { return env.scrollToTopOnPopState },
      get historyUpdatePending() { return env.historyUpdatePending },
      get stopPending() { return env.stopPending },
      get stopWork() { return env.stopWork },
      get editorChangePending() { return env.editorChangePending },
      get launchQueryPending() { return env.launchQueryPending },
      get launchQueryKept() { return env.launchQueryKept },
      get collapsedToggle() { return env.collapsedToggle },
      get editingItems() { return env.editingItems },
      get focusedItem() { return env.focusedItem },
      get totalItemHeight() { return env.totalItemHeight },
      get lastDocumentWidth() { return env.lastDocumentWidth },
      get appliedZoom() { return env.appliedZoom },
      get zoom() { return env.zoom },
      get lastAppliedZoom() { return env.lastAppliedZoom },
      get lastReaderScrollTime() { return env.lastReaderScrollTime },
      get lastScrollTime() { return env.lastScrollTime },
      get lastEditTime() { return env.lastEditTime },
      get lastResizeTime() { return env.lastResizeTime },
    }
    with (scope) {
      ${js}
      return { bodyRowAnchorReady }
    }
    `,
  ) as (
    e: typeof env,
    d: typeof FakeDate,
    w: typeof win,
    dc: typeof doc,
    cid: string,
    it: typeof itemsProxy,
    hu: typeof historyUnsettled,
    ho: typeof historyOffEntry,
    gdw: () => number,
  ) => { bodyRowAnchorReady: () => boolean }

  const { bodyRowAnchorReady } = factory(
    env,
    FakeDate,
    win,
    doc,
    SCROLLER_CHOOSER_ID,
    itemsProxy,
    historyUnsettled,
    historyOffEntry,
    () => {
      docWidthCalls++
      return env.currentDocumentWidth
    },
  )

  const dispatchWin = (type: string, event: unknown = {}) => {
    for (const rec of winListeners.get(type) ?? []) rec.fn(event)
  }
  const dispatchDoc = (type: string, event: unknown = {}) => {
    for (const rec of docListeners.get(type) ?? []) rec.fn(event)
  }

  return {
    env,
    win,
    winListeners,
    docListeners,
    ready: () => bodyRowAnchorReady(),
    dispatchWin,
    dispatchDoc,
    setNow: (t: number) => {
      now = t
    },
    advance: (ms: number) => {
      now += ms
    },
    counts: () => ({ itemsSomeCalls, docWidthCalls }),
    resetCounts: () => {
      itemsSomeCalls = 0
      docWidthCalls = 0
    },
  }
}

test('point 1: stationary finger held past 10 s without touchend stays blocked until end or cancel plus quiet window', () => {
  const h = createRouteReadyHarness()
  expect(h.ready(), 'at rest before touch').toBe(true)

  h.dispatchWin('touchstart', { touches: [{ identifier: 1 }] })
  expect(h.ready(), 'blocked immediately on touchstart').toBe(false)

  h.advance(9_999)
  expect(h.ready(), 'still blocked at 9,999 ms').toBe(false)

  h.advance(1)
  expect(h.ready(), 'still blocked at 10,000 ms while finger remains down').toBe(false)

  h.advance(30_000)
  expect(h.ready(), 'still blocked at 40,000 ms without end event').toBe(false)

  h.dispatchWin('touchend', { touches: [] })
  expect(h.ready(), 'quiet window holds immediately after touchend').toBe(false)
  h.advance(499)
  expect(h.ready(), 'quiet window holds at 499 ms after touchend').toBe(false)
  h.advance(1)
  expect(h.ready(), 'ready at 500 ms after touchend').toBe(true)

  // touchcancel also clears the contact and preserves the 500 ms quiet window
  h.dispatchWin('touchstart', { touches: [{ identifier: 2 }] })
  h.advance(12_000)
  expect(h.ready(), 'still blocked at 12,000 ms before touchcancel').toBe(false)
  h.dispatchWin('touchcancel', { touches: [] })
  h.advance(499)
  expect(h.ready(), 'quiet window holds after touchcancel').toBe(false)
  h.advance(1)
  expect(h.ready(), 'ready 500 ms after touchcancel').toBe(true)
})

test('point 1: held pointer stays blocked at 10,000 ms until release plus quiet window', () => {
  const h = createRouteReadyHarness()
  expect(h.ready(), 'at rest before pointerdown').toBe(true)

  h.dispatchWin('pointerdown', { pointerId: 1, isPrimary: true, isTrusted: true })
  h.advance(9_999)
  expect(h.ready(), 'held pointer blocked at 9,999 ms').toBe(false)
  h.advance(1)
  expect(h.ready(), 'held pointer stays blocked at 10,000 ms').toBe(false)
  h.dispatchWin('pointerup', { pointerId: 1, isPrimary: true, isTrusted: true })
  h.advance(499)
  expect(h.ready(), 'quiet window holds after pointerup').toBe(false)
  h.advance(1)
  expect(h.ready(), 'ready 500 ms after pointerup').toBe(true)
})

test('point 1: pointer 2 up while pointer 1 stays down keeps readiness false at +501 ms', () => {
  const h = createRouteReadyHarness()
  expect(h.ready(), 'at rest before multi-pointer sequence').toBe(true)

  // Pointer 2 up while pointer 1 stays down, then +501 ms
  h.dispatchWin('pointerdown', { pointerId: 1, isPrimary: true, isTrusted: true })
  h.advance(100)
  h.dispatchWin('pointerdown', { pointerId: 2, isPrimary: false, isTrusted: true })
  h.advance(100)
  h.dispatchWin('pointerup', { pointerId: 2, isPrimary: false, isTrusted: true })
  h.advance(501)
  expect(h.ready(), 'pointer 1 still down 501 ms after pointer 2 up').toBe(false)

  // Reverse: pointer 1 up while pointer 3 stays down
  h.dispatchWin('pointerdown', { pointerId: 3, isPrimary: false, isTrusted: true })
  h.dispatchWin('pointerup', { pointerId: 1, isPrimary: true, isTrusted: true })
  h.advance(501)
  expect(h.ready(), 'pointer 3 still down 501 ms after pointer 1 up').toBe(false)

  h.dispatchWin('pointercancel', { pointerId: 3, isPrimary: false, isTrusted: true })
  h.advance(499)
  expect(h.ready(), 'quiet window holds after last pointercancel').toBe(false)
  h.advance(1)
  expect(h.ready(), 'ready 500 ms after last pointer released').toBe(true)
})

test('point 1: lifecycle loss clears stuck contacts while non-window blur does not', () => {
  const h = createRouteReadyHarness()

  // Child blur does not clear held touch or pointer
  h.dispatchWin('touchstart', { touches: [{ identifier: 1 }] })
  h.dispatchWin('pointerdown', { pointerId: 7, isPrimary: true, isTrusted: true })
  h.dispatchWin('blur', { target: { tagName: 'BUTTON' } })
  h.advance(1_000)
  expect(h.ready(), 'non-window blur keeps contacts active').toBe(false)

  // Window blur clears contacts
  h.dispatchWin('blur', { target: h.win })
  expect(h.ready(), 'window blur clears stuck contacts after quiet window elapsed').toBe(true)

  // pagehide clears contacts
  h.dispatchWin('touchstart', { touches: [{ identifier: 2 }] })
  h.dispatchWin('pointerdown', { pointerId: 8, isPrimary: true, isTrusted: true })
  h.advance(1_000)
  expect(h.ready()).toBe(false)
  h.dispatchWin('pagehide', {})
  expect(h.ready(), 'pagehide clears stuck contacts').toBe(true)

  // visibilitychange hidden clears contacts
  h.dispatchWin('touchstart', { touches: [{ identifier: 3 }] })
  h.dispatchWin('pointerdown', { pointerId: 9, isPrimary: true, isTrusted: true })
  h.advance(1_000)
  h.env.visibilityState = 'hidden'
  h.dispatchDoc('visibilitychange', {})
  expect(h.ready(), 'hidden page stays false').toBe(false)
  h.env.visibilityState = 'visible'
  expect(h.ready(), 'returning visible after hidden lifecycle loss clears stuck contacts').toBe(true)
})

for (const flag of ['positionUnknown', 'skipScrollForPopState', 'scrollToTopOnPopState'] as const) {
  test(`point 2: navigation gap blocks readiness while ${flag} is set with otherwise quiet state`, () => {
    const h = createRouteReadyHarness()
    expect(h.ready(), `quiet baseline ready before ${flag}`).toBe(true)

    h.env[flag] = true
    expect(h.ready(), `blocked while ${flag} is true`).toBe(false)

    h.env[flag] = false
    expect(h.ready(), `ready again once ${flag} clears`).toBe(true)
  })
}

test('point 6: row-anchor listeners install only in Body mode, all passive/capture, and none on scroll', () => {
  const pageH = createRouteReadyHarness({ pageScrollMode: true })
  expect(pageH.winListeners.size, 'Page mode installs zero window listeners').toBe(0)
  expect(pageH.docListeners.size, 'Page mode installs zero document listeners').toBe(0)
  expect(pageH.ready(), 'Page mode always reports false').toBe(false)

  const bodyH = createRouteReadyHarness({ pageScrollMode: false })
  expect(bodyH.winListeners.size, 'Body mode installs window listeners').toBeGreaterThan(0)
  expect(bodyH.docListeners.size, 'Body mode installs visibilitychange listener').toBeGreaterThan(0)
  expect(bodyH.winListeners.has('scroll'), 'no window scroll listener added').toBe(false)
  expect(bodyH.docListeners.has('scroll'), 'no document scroll listener added').toBe(false)
  for (const map of [bodyH.winListeners, bodyH.docListeners]) {
    for (const [type, recs] of map) {
      for (const rec of recs) {
        expect(rec.opts, `${type} listener is capture+passive`).toEqual({ capture: true, passive: true })
      }
    }
  }
})

test('point 6: cheap contact and time checks short-circuit before items.some and getDocumentWidth reads', () => {
  const scenarios: Array<[string, (h: ReturnType<typeof createRouteReadyHarness>) => void]> = [
    ['active touch', h => h.dispatchWin('touchstart', { touches: [{ identifier: 1 }] })],
    ['active pointer', h => h.dispatchWin('pointerdown', { pointerId: 1, isPrimary: true })],
    ['recent touch release', h => {
      h.dispatchWin('touchstart', { touches: [{ identifier: 1 }] })
      h.dispatchWin('touchend', { touches: [] })
      h.advance(100)
    }],
    ['recent keydown', h => { h.dispatchWin('keydown', {}); h.advance(100) }],
    ['recent reader scroll', h => { h.env.lastReaderScrollTime = 9_800 }],
    ['recent scroll', h => { h.env.lastScrollTime = 9_800 }],
    ['recent edit', h => { h.env.lastEditTime = 9_800 }],
    ['recent resize', h => { h.env.lastResizeTime = 9_800 }],
  ]
  for (const [name, setup] of scenarios) {
    const h = createRouteReadyHarness()
    setup(h)
    h.resetCounts()
    expect(h.ready(), `${name}: returns false`).toBe(false)
    expect(h.counts(), `${name}: zero items.some and zero getDocumentWidth calls`).toEqual({
      itemsSomeCalls: 0,
      docWidthCalls: 0,
    })
  }
})
