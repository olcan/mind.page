import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  type PushTapBlockerReason,
  type PushTapCueState,
} from '../../src/native_push.js'
import {
  INPUT_EVENTS,
  PASSIVE_HISTORY_RETRY_MS,
  SessionEntries,
  UncommittedRestores,
  createPendingHistoryWriter,
  currentHistoryView,
  displayedMatchesPosition,
  isHistoryRateLimitError,
  ownEntry,
  type DisplayedView,
  type HistoryEntry,
  type HistoryPosition,
} from '../../src/history_entries.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { removeZWSP } from '../../src/zwsp.js'
import {
  TAP_CUE_NOTICE_MS,
  TAP_CUE_REASON_TEXT,
  TAP_CUE_TEXT,
  createTapCue,
  formatTapCueText,
  type TapCueBounds,
  type TapCueView,
} from '../../src/tap_cue.js'
import { createClock } from './sync_clock.js'

const ROUTE_PATH = resolve(process.cwd(), 'src/routes/index.svelte')
const OWNER = 'test-owner'

function readRouteScriptAndTemplate() {
  const full = readFileSync(ROUTE_PATH, 'utf8')
  const openTag = full.indexOf('<script lang="ts">')
  const closeTag = full.indexOf('</script>', openTag)
  if (openTag < 0 || closeTag < 0) throw new Error('script block not found in src/routes/index.svelte')
  return {
    full,
    script: full.slice(openTag + '<script lang="ts">'.length, closeTag),
    template: full.slice(closeTag + '</script>'.length),
  }
}

type BlockerPurpose = 'tap' | 'background'

function makeOwnedEntry(
  editorText: string,
  overrides: Partial<HistoryEntry> & Record<string, unknown> = {},
): HistoryEntry & Record<string, unknown> {
  return {
    owner: OWNER,
    run: 1,
    index: 3,
    editorText,
    orderHash: 'h1',
    hideIndex: 10,
    scrollPosition: 612,
    scrollBase: 612,
    final: false,
    ...overrides,
  }
}

function extractRouteBlockerEnv() {
  const { script } = readRouteScriptAndTemplate()
  const start = script.indexOf('  function mindboxBlockerReason(')
  const end = script.indexOf('  function isBgStoreVisibleOnOwner(', start)
  if (start < 0 || end < 0) throw new Error('blocker functions not found in src/routes/index.svelte')
  const blockTs = script.slice(start, end)
  const ctrlMatch = script.match(/hasDraftOrEditorOrModal:\s*([A-Za-z0-9_]+)/)
  if (!ctrlMatch) throw new Error('hasDraftOrEditorOrModal wiring not found in src/routes/index.svelte')
  const wiredName = ctrlMatch[1]
  const js = ts.transpileModule(blockTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  let itemScanCount = 0
  let ownStateCalls = 0
  let currentStateCalls = 0
  let lastOwnState: HistoryEntry | null = null
  let lastCurrentState: (HistoryEntry | { index: number; editorText: string; final?: boolean }) | null = null
  const clock = createClock(10_000)

  const env = {
    editorChangePending: false,
    mindboxComposing: false,
    editorText: 'Draft Query ',
    boxValue: 'Draft Query ' as string | null,
    win: {
      _mindboxDebounced: false,
      _mindboxApplied: 'Draft Query ' as unknown,
      _launch_fragment_done: true as unknown,
    } as Record<string, unknown>,
    browserState: makeOwnedEntry('Draft Query ') as Record<string, unknown> | null,
    sessionStateHistory: new SessionEntries(),
    historyOwner: OWNER as string | null,
    popStateDeferred: false,
    positionUnknown: false,
    sessionRun: 1,
    sessionStateHistoryIndex: 3,
    sessionEntryKey: 'k3' as string | null,
    currentKey: 'k3' as string | null,
    displayedView: {
      owner: OWNER,
      run: 1,
      index: 3,
      key: 'k3',
      editorText: 'Draft Query ',
      orderHash: 'h1',
    } as DisplayedView | null,
    launchQueryKept: false,
    fragmentPosition: false,
    narrating: false,
    stopPending: null as { key: string; forward: boolean; since: number } | null,
    scrollBackPending: false,
    skipScrollForPopState: false,
    scrollToTopOnPopState: false,
    popStateScrollPending: false,
    sessionHistory: ['Draft Query ', '/_push on'] as string[],
    sessionHistoryIndex: 0,
    editingItems: [] as number[],
    rawItems: [{}] as Array<{ editing?: boolean; composing?: boolean; remoteConflict?: boolean; pendingRemoteBase?: unknown }>,
    modalVisible: false,
    chooserPresent: false,
    pendingUnloadWork: false,
    saveTasksCount: 0,
    serverOpsInFlight: 0,
    pushProfileReadsInFlight: 0,
    deferredRemoteChanges: new Set<string>(),
    failCommits: 0,
  }

  const historyUnsettled = () => !env.historyOwner || env.popStateDeferred
  const historyOffEntry = () => historyUnsettled() || env.positionUnknown
  const historyKey = () => env.currentKey
  const readHistoryPosition = (): HistoryPosition => ({
    unsettled: historyUnsettled(),
    positionUnknown: env.positionUnknown,
    owner: env.historyOwner,
    run: env.sessionRun,
    index: env.sessionStateHistoryIndex,
    key: historyKey(),
    browserState: env.browserState,
  })
  const uncommittedRestores = new UncommittedRestores()
  const pendingHistory = createPendingHistoryWriter({
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: id => clock.clearTimer(id as number | undefined),
    now: () => clock.now(),
    readPosition: readHistoryPosition,
    commit: next => {
      if (env.failCommits > 0) {
        env.failCommits--
        throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
      }
      env.browserState = { ...next }
      uncommittedRestores.delete(next.index)
    },
    onRateLimitWarn: () => {},
  })

  const ownState = (): HistoryEntry | null => {
    ownStateCalls++
    const state = ownEntry(env.browserState, env.historyOwner) ? (env.browserState as HistoryEntry) : null
    lastOwnState = state
    return state
  }
  const currentOwnedView = (): HistoryEntry | null => {
    const pending = pendingHistory.current()
    if (pending) return pending
    const live = ownEntry(env.browserState, env.historyOwner) ? (env.browserState as HistoryEntry) : null
    if (!live) return null
    if (historyOffEntry() || live.run !== env.sessionRun || live.index !== env.sessionStateHistoryIndex) return live
    const held = uncommittedRestores.readFor(readHistoryPosition())
    return currentHistoryView(null, live, held)
  }
  const currentState = () => {
    currentStateCalls++
    const state: HistoryEntry | { index: number; editorText: string; final?: boolean } =
      currentOwnedView() ??
      env.sessionStateHistory.get(env.sessionStateHistoryIndex) ??
      { index: env.sessionStateHistoryIndex, editorText: '' }
    lastCurrentState = state
    return state
  }

  const itemsProxy = new Proxy([] as typeof env.rawItems, {
    get(_target, prop) {
      if (prop === 'some') {
        return (fn: (item: (typeof env.rawItems)[number], idx: number, arr: typeof env.rawItems) => boolean) => {
          itemScanCount++
          return env.rawItems.some(fn)
        }
      }
      return Reflect.get(env.rawItems, prop)
    },
  })

  const factory = new Function(
    'env',
    'items',
    'removeZWSP',
    'SCROLLER_CHOOSER_ID',
    'ownState',
    'currentState',
    'historyOffEntry',
    'historyKey',
    'readHistoryPosition',
    'displayedMatchesPosition',
    `
    const window = env.win
    const document = { getElementById: id => (id === SCROLLER_CHOOSER_ID && env.chooserPresent ? { id } : null) }
    const textArea = i => (i === -1 && env.boxValue !== null ? { value: env.boxValue } : null)
    const _modal_visible = () => env.modalVisible
    const hasPendingUnloadWork = () => env.pendingUnloadWork
    const saveTasks = { count: () => env.saveTasksCount }
    const returning = () => { throw new Error('probe must not call returning()') }
    const viewEntry = () => { throw new Error('probe must not call viewEntry()') }
    const get = {
      get editorChangePending() { return env.editorChangePending },
      get mindboxComposing() { return env.mindboxComposing },
      get editorText() { return env.editorText },
      get sessionHistory() { return env.sessionHistory },
      get sessionHistoryIndex() { return env.sessionHistoryIndex },
      get sessionRun() { return env.sessionRun },
      get sessionStateHistoryIndex() { return env.sessionStateHistoryIndex },
      get sessionEntryKey() { return env.sessionEntryKey },
      get displayedView() { return env.displayedView },
      get launchQueryKept() { return env.launchQueryKept },
      get fragmentPosition() { return env.fragmentPosition },
      get narrating() { return env.narrating },
      get stopPending() { return env.stopPending },
      get scrollBackPending() { return env.scrollBackPending },
      get skipScrollForPopState() { return env.skipScrollForPopState },
      get scrollToTopOnPopState() { return env.scrollToTopOnPopState },
      get popStateScrollPending() { return env.popStateScrollPending },
      get editingItems() { return env.editingItems },
      get serverOpsInFlight() { return env.serverOpsInFlight },
      get pushProfileReadsInFlight() { return env.pushProfileReadsInFlight },
      get deferredRemoteChanges() { return env.deferredRemoteChanges },
    }
    const { editorChangePending: _1 } = get
    with (get) {
      ${js}
      return {
        wiredProbe: purpose => (purpose === undefined ? ${wiredName}() : ${wiredName}(purpose)),
        hasBackgroundBlocker: () => hasBackgroundBlocker(),
      }
    }
  `,
  ) as (
    e: typeof env,
    it: typeof env.rawItems,
    rm: typeof removeZWSP,
    chooserId: string,
    own: typeof ownState,
    cur: typeof currentState,
    off: typeof historyOffEntry,
    key: typeof historyKey,
    readPos: typeof readHistoryPosition,
    dispMatch: typeof displayedMatchesPosition,
  ) => {
    wiredProbe: (purpose?: BlockerPurpose) => PushTapBlockerReason | null
    hasBackgroundBlocker: () => boolean
  }

  const fns = factory(
    env,
    itemsProxy,
    removeZWSP,
    SCROLLER_CHOOSER_ID,
    ownState,
    currentState,
    historyOffEntry,
    historyKey,
    readHistoryPosition,
    displayedMatchesPosition,
  )

  const attemptPassiveReplace = (state: HistoryEntry) => {
    try {
      if (env.failCommits > 0) {
        env.failCommits--
        throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
      }
      env.browserState = { ...state }
      uncommittedRestores.delete(state.index)
      pendingHistory.cancel()
    } catch (e) {
      if (isHistoryRateLimitError(e)) {
        if (pendingHistory.noteRefused(state, e)) {
          const pos = readHistoryPosition()
          const active = pendingHistory.current(pos)
          if (active) uncommittedRestores.record(pos, active, pendingHistory.currentBase(pos) ?? undefined, true)
        }
        return
      }
      throw e
    }
  }

  return {
    env,
    clock,
    wiredName,
    pendingHistory,
    uncommittedRestores,
    readHistoryPosition,
    attemptPassiveReplace,
    ...fns,
    resetCounts: () => {
      itemScanCount = 0
      ownStateCalls = 0
      currentStateCalls = 0
      lastOwnState = null
      lastCurrentState = null
    },
    getScans: () => itemScanCount,
    getOwnStateCalls: () => ownStateCalls,
    getCurrentStateCalls: () => currentStateCalls,
    getLastOwnState: () => lastOwnState,
    getLastCurrentState: () => lastCurrentState,
  }
}

test('tap settled (point 2): route guard admits settled nonfinal text for taps only, keeps background strict, and distinguishes live history states', async () => {
  const r = extractRouteBlockerEnv()
  expect(r.wiredName).toBe('tapBlockerReason')

  const reset = (text = 'Draft Query ', finalVal = false) => {
    r.pendingHistory.cancel()
    r.pendingHistory.resetAccount()
    r.uncommittedRestores.clear()
    r.env.failCommits = 0
    r.env.editorChangePending = false
    r.env.mindboxComposing = false
    r.env.win._mindboxDebounced = false
    r.env.win._launch_fragment_done = true
    r.env.editorText = text
    r.env.boxValue = text
    r.env.win._mindboxApplied = text
    r.env.historyOwner = OWNER
    r.env.popStateDeferred = false
    r.env.positionUnknown = false
    r.env.sessionRun = 1
    r.env.sessionStateHistoryIndex = 3
    r.env.sessionEntryKey = 'k3'
    r.env.currentKey = 'k3'
    const owned = makeOwnedEntry(text, { final: finalVal })
    r.env.browserState = owned
    r.env.sessionStateHistory = new SessionEntries()
    r.env.sessionStateHistory.set(3, { ...owned })
    r.env.displayedView = { owner: OWNER, run: 1, index: 3, key: 'k3', editorText: text, orderHash: 'h1' }
    r.env.launchQueryKept = false
    r.env.fragmentPosition = false
    r.env.narrating = false
    r.env.stopPending = null
    r.env.scrollBackPending = false
    r.env.skipScrollForPopState = false
    r.env.scrollToTopOnPopState = false
    r.env.popStateScrollPending = false
    r.env.sessionHistory = [text, '/_push on']
    r.env.sessionHistoryIndex = 0
    r.env.editingItems = []
    r.env.rawItems = [{}]
    r.env.modalVisible = false
    r.env.chooserPresent = false
    r.env.pendingUnloadWork = false
    r.env.saveTasksCount = 0
    r.env.serverOpsInFlight = 0
    r.env.pushProfileReadsInFlight = 0
    r.env.deferredRemoteChanges = new Set<string>()
  }

  const expectAbsentFinal = (state: { final?: boolean } | null, context: string) => {
    expect(state, `${context}: received non-null state`).not.toBeNull()
    expect(
      { hasFinal: 'final' in state!, final: state!.final },
      `${context}: final property absent on state received by guard`,
    ).toEqual({ hasFinal: false, final: undefined })
  }

  // 1. Paired tap pass vs background veto on settled nonblank nonfinal text (false & absent final, trailing spaces, ZWSP in textarea, two-null keys, displayedView hash/null/other-pos)
  const nonfinalPassPairs: Array<[string, () => void, boolean?]> = [
    ['final=false plain text', () => reset('#target', false)],
    [
      'absent final plain text',
      () => {
        reset('#target', false)
        delete r.env.browserState!.final
        delete r.env.sessionStateHistory.get(3)!.final
      },
      true,
    ],
    ['final=false mixed case with trailing space', () => reset('Mixed Case Draft ', false)],
    [
      'absent final mixed case with trailing space',
      () => {
        reset('Mixed Case Draft ', false)
        delete r.env.browserState!.final
        delete r.env.sessionStateHistory.get(3)!.final
      },
      true,
    ],
    [
      'editor-added U+200B in textarea only',
      () => {
        reset('Draft Query ', false)
        r.env.boxValue = '\u200BDraft Query \u200B'
      },
    ],
    [
      'two null navigation keys (WebKit)',
      () => {
        reset('Draft Query ', false)
        r.env.sessionEntryKey = null
        r.env.currentKey = null
        r.env.displayedView = { owner: OWNER, run: 1, index: 3, key: null, editorText: 'Draft Query ', orderHash: 'h1' }
      },
    ],
    [
      'displayedView at current position with different orderHash',
      () => {
        reset('Draft Query ', false)
        r.env.displayedView = { owner: OWNER, run: 1, index: 3, key: 'k3', editorText: 'Draft Query ', orderHash: 'h-reordered' }
      },
    ],
    [
      'null displayedView',
      () => {
        reset('Draft Query ', false)
        r.env.displayedView = null
      },
    ],
    [
      'displayedView from another position ignored',
      () => {
        reset('Draft Query ', false)
        r.env.displayedView = { owner: OWNER, run: 1, index: 2, key: 'k2', editorText: 'Old Query', orderHash: 'h0' }
      },
    ],
  ]
  for (const [label, setup, absentFinal] of nonfinalPassPairs) {
    setup()
    r.resetCounts()
    expect(r.wiredProbe('tap'), `tap pass (${label})`).toBeNull()
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()], `tap counts (${label})`).toEqual([1, 1, 0])
    if (absentFinal) expectAbsentFinal(r.getLastOwnState(), `tap (${label})`)
    r.resetCounts()
    expect(r.wiredProbe(), `default purpose pass (${label})`).toBeNull()
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()], `default counts (${label})`).toEqual([1, 1, 0])
    if (absentFinal) expectAbsentFinal(r.getLastOwnState(), `default (${label})`)
    r.resetCounts()
    expect(r.wiredProbe('background'), `background veto (${label})`).toBe('mindbox_text')
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()], `background counts (${label})`).toEqual([0, 0, 1])
    if (absentFinal) expectAbsentFinal(r.getLastCurrentState(), `background (${label})`)
  }

  // 2. Single-override failure table on matched nonblank nonfinal defaults (each overrides one condition; editor & modal also set to prove MindBox short-circuits with 0 scans)
  const nonfinalVetoes: Array<[string, () => void, PushTapBlockerReason]> = [
    ['pending debounce', () => { r.env.editorChangePending = true }, 'mindbox'],
    ['debounced flag', () => { r.env.win._mindboxDebounced = true }, 'mindbox'],
    ['composition', () => { r.env.mindboxComposing = true }, 'mindbox'],
    ['missing textarea', () => { r.env.boxValue = null }, 'mindbox_text'],
    ['empty textarea', () => { r.env.boxValue = '' }, 'mindbox_text'],
    ['textarea trimmed mismatch', () => { r.env.boxValue = 'Draft Query' }, 'mindbox_mismatch'],
    ['textarea case mismatch', () => { r.env.boxValue = 'draft query ' }, 'mindbox_mismatch'],
    ['non-string _mindboxApplied', () => { r.env.win._mindboxApplied = undefined }, 'mindbox_text'],
    ['_mindboxApplied has U+200B', () => { r.env.win._mindboxApplied = 'Draft Query \u200B' }, 'mindbox_text'],
    ['_mindboxApplied trimmed mismatch', () => { r.env.win._mindboxApplied = 'Draft Query' }, 'mindbox_mismatch'],
    ['pre-launch nonempty text', () => { r.env.win._launch_fragment_done = false }, 'mindbox_launch'],
    ['active recall (sessionHistoryIndex = 1)', () => { r.env.sessionHistoryIndex = 1 }, 'mindbox_text'],
    ['negative sessionHistoryIndex (-1)', () => { r.env.sessionHistoryIndex = -1 }, 'mindbox_text'],
    ['empty sessionHistory (missing slot 0)', () => { r.env.sessionHistory = [] }, 'mindbox_text'],
    ['sessionHistory[0] trimmed (no trimming)', () => { r.env.sessionHistory = ['Draft Query', '/_push on'] }, 'mindbox_text'],
    ['sessionHistory[0] case-folded (no case folding)', () => { r.env.sessionHistory = ['draft query ', '/_push on'] }, 'mindbox_text'],
    ['sessionHistory[0] has U+200B', () => { r.env.sessionHistory = ['Draft Query \u200B', '/_push on'] }, 'mindbox_text'],
    ['browser editorText has U+200B', () => { r.env.browserState!.editorText = 'Draft Query \u200B' }, 'mindbox_text'],
    [
      'model editorText has U+200B',
      () => {
        r.env.editorText = 'Draft Query \u200B'
        r.env.boxValue = 'Draft Query \u200B'
        r.env.win._mindboxApplied = 'Draft Query \u200B'
        r.env.sessionHistory = ['Draft Query \u200B', '/_push on']
        r.env.browserState!.editorText = 'Draft Query \u200B'
        r.env.displayedView!.editorText = 'Draft Query \u200B'
      },
      'mindbox_text',
    ],
    ['historyOwner missing (historyOffEntry + ownState null)', () => { r.env.historyOwner = null }, 'mindbox_mismatch'],
    ['popStateDeferred set (historyOffEntry)', () => { r.env.popStateDeferred = true }, 'mindbox_text'],
    ['positionUnknown set (historyOffEntry)', () => { r.env.positionUnknown = true }, 'mindbox_text'],
    ['launchQueryKept set', () => { r.env.launchQueryKept = true }, 'mindbox_text'],
    ['fragmentPosition set', () => { r.env.fragmentPosition = true }, 'mindbox_text'],
    ['narrating set', () => { r.env.narrating = true }, 'mindbox_text'],
    ['stopPending set', () => { r.env.stopPending = { key: 'k3', forward: false, since: 100 } }, 'mindbox_text'],
    ['scrollBackPending set', () => { r.env.scrollBackPending = true }, 'mindbox_text'],
    ['skipScrollForPopState set', () => { r.env.skipScrollForPopState = true }, 'mindbox_text'],
    ['scrollToTopOnPopState set', () => { r.env.scrollToTopOnPopState = true }, 'mindbox_text'],
    ['popStateScrollPending set', () => { r.env.popStateScrollPending = true }, 'mindbox_text'],
    ['owned run differs from sessionRun', () => { r.env.browserState!.run = 2 }, 'mindbox_text'],
    ['owned index differs from sessionStateHistoryIndex', () => { r.env.browserState!.index = 2 }, 'mindbox_text'],
    ['navigation key mismatch (k4 vs k3)', () => { r.env.currentKey = 'k4' }, 'mindbox_text'],
    ['navigation key mismatch (null vs k3)', () => { r.env.currentKey = null }, 'mindbox_text'],
    ['navigation key mismatch (k3 vs null)', () => { r.env.sessionEntryKey = null }, 'mindbox_text'],
    ['legacy defined state.id = 0', () => { r.env.browserState!.id = 0 }, 'mindbox_text'],
    ['legacy defined state.id = 1', () => { r.env.browserState!.id = 1 }, 'mindbox_text'],
    ['legacy defined state.id = empty string', () => { r.env.browserState!.id = '' }, 'mindbox_text'],
    ['legacy defined state.id = null', () => { r.env.browserState!.id = null }, 'mindbox_text'],
    [
      'displayedView matches position with different text',
      () => { r.env.displayedView = { owner: OWNER, run: 1, index: 3, key: 'k3', editorText: 'Draft Query', orderHash: 'h1' } },
      'mindbox_text',
    ],
  ]
  for (const [label, override, want] of nonfinalVetoes) {
    reset('Draft Query ', false)
    r.env.rawItems = [{ editing: true }]
    r.env.modalVisible = true
    override()
    r.resetCounts()
    expect(r.wiredProbe('tap'), `nonfinal veto (${label})`).toBe(want)
    expect(r.getScans(), `nonfinal veto (${label}) short-circuits without scanning items`).toBe(0)
  }

  // 3. Precedence, launch, whitespace, zero-width, final entries, recall on both final values
  const precedenceCases: Array<[string, () => void, PushTapBlockerReason, PushTapBlockerReason?]> = [
    [
      'pending debounce beats mismatch & launch',
      () => {
        reset('#a', false)
        r.env.editorChangePending = true
        r.env.win._launch_fragment_done = false
        r.env.boxValue = '#b'
        r.env.win._mindboxApplied = '#c'
        r.env.browserState!.editorText = '#d'
      },
      'mindbox',
    ],
    [
      'different nonempty textarea beats launch',
      () => {
        reset('#a', true)
        r.env.win._launch_fragment_done = false
        r.env.boxValue = '#b'
      },
      'mindbox_mismatch',
    ],
    [
      'space-only nonempty textarea vs empty live text',
      () => {
        reset('', true)
        r.env.win._launch_fragment_done = false
        r.env.boxValue = ' '
      },
      'mindbox_mismatch',
    ],
    [
      'different string _mindboxApplied beats launch',
      () => {
        reset('#a', true)
        r.env.win._launch_fragment_done = false
        r.env.win._mindboxApplied = '#b'
      },
      'mindbox_mismatch',
    ],
    [
      'pre-launch spaces only',
      () => {
        reset('   ', true)
        r.env.win._launch_fragment_done = false
      },
      'mindbox_launch',
    ],
    [
      'pre-launch empty textarea falls through to launch when live text present',
      () => {
        reset(' ', true)
        r.env.win._launch_fragment_done = false
        r.env.boxValue = ''
      },
      'mindbox_launch',
    ],
    [
      'after launch live empty box differs from nonempty history',
      () => {
        reset('', true)
        r.env.browserState = makeOwnedEntry('#old', { final: true })
      },
      'mindbox_mismatch',
    ],
    [
      'after launch live whitespace differs from empty history',
      () => {
        reset(' ', true)
        r.env.browserState = makeOwnedEntry('', { final: true })
      },
      'mindbox_mismatch',
    ],
    [
      'active recall blocks on settled final entry',
      () => {
        reset('#recalled', true)
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_text',
    ],
    [
      'active recall over distinct draft blocks tap and background on settled final entry',
      () => {
        reset('#recalled', true)
        r.env.sessionHistory = ['Distinct Draft ', '#recalled']
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_text',
      'mindbox_text',
    ],
    [
      'pending flag beats active recall on final entry',
      () => {
        reset('#recalled', true)
        r.env.editorChangePending = true
        r.env.sessionHistoryIndex = 1
      },
      'mindbox',
    ],
    [
      'box mismatch beats active recall on final entry',
      () => {
        reset('#recalled', true)
        r.env.boxValue = '#other'
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_mismatch',
    ],
    [
      'pre-launch text beats active recall',
      () => {
        reset('#recalled', true)
        r.env.win._launch_fragment_done = false
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_launch',
    ],
    [
      'history mismatch beats active recall on final entry',
      () => {
        reset('#recalled', true)
        r.env.browserState = makeOwnedEntry('#stale', { final: true })
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_mismatch',
    ],
  ]
  for (const [label, setup, want, wantBackground] of precedenceCases) {
    setup()
    r.env.rawItems = [{ editing: true }]
    r.env.modalVisible = true
    r.resetCounts()
    expect(r.wiredProbe('tap'), `precedence (${label})`).toBe(want)
    expect(r.getScans(), `precedence (${label}) 0 scans`).toBe(0)
    if (wantBackground !== undefined) {
      r.resetCounts()
      expect(r.wiredProbe('background'), `precedence background (${label})`).toBe(wantBackground)
      expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()], `precedence background counts (${label})`).toEqual([0, 0, 1])
    }
  }

  // 4. Blank, launch, and ordinary matching final cases keep existing behavior for both tap and background
  const sharedPassCases: Array<[string, () => void, [number, number], boolean?]> = [
    [
      'empty launch skips retained final history',
      () => {
        reset('', true)
        r.env.win._launch_fragment_done = false
        r.env.browserState = makeOwnedEntry('#retained', { final: true })
      },
      [0, 0],
    ],
    [
      'empty launch skips retained nonfinal history',
      () => {
        reset('', false)
        r.env.win._launch_fragment_done = false
        r.env.browserState = makeOwnedEntry('#retained', { final: false })
      },
      [0, 0],
    ],
    [
      'empty launch with absent textarea skips retained history',
      () => {
        reset('', true)
        r.env.win._launch_fragment_done = false
        r.env.boxValue = null
        r.env.browserState = makeOwnedEntry('#retained', { final: true })
      },
      [0, 0],
    ],
    [
      'zero-width-only text during launch counts as empty',
      () => {
        reset('\u200B', true)
        r.env.win._launch_fragment_done = false
        r.env.browserState = makeOwnedEntry('#retained', { final: true })
      },
      [0, 0],
    ],
    [
      'ordinary matching final entry',
      () => reset('#target', true),
      [1, 0],
    ],
    [
      'empty textarea falls through on final entry',
      () => {
        reset('#target', true)
        r.env.boxValue = ''
      },
      [1, 0],
    ],
    [
      'absent textarea defaults to live text on final entry',
      () => {
        reset('#target', true)
        r.env.boxValue = null
      },
      [1, 0],
    ],
    [
      'non-string _mindboxApplied ignored on final entry',
      () => {
        reset('#target', true)
        r.env.win._mindboxApplied = undefined
      },
      [1, 0],
    ],
    [
      'zero-width spaces stripped on final entry',
      () => {
        reset('#target\u200B', true)
        r.env.boxValue = '\u200B#target'
        r.env.win._mindboxApplied = '#tar\u200Bget'
        r.env.browserState = makeOwnedEntry('#target\u200B', { final: true })
      },
      [1, 0],
    ],
    [
      'matching whitespace alone passes after launch with final=false (uses currentState)',
      () => reset('   ', false),
      [0, 1],
    ],
    [
      'matching whitespace with ZWSP passes after launch with absent final (uses currentState)',
      () => {
        reset('  ', false)
        delete r.env.browserState!.final
        delete r.env.sessionStateHistory.get(3)!.final
        r.env.editorText = ' \u200B '
      },
      [0, 1],
      true,
    ],
    [
      'matching empty text passes after launch with absent history (uses currentState)',
      () => {
        reset('', false)
        r.env.browserState = null
        r.env.sessionStateHistory = new SessionEntries()
      },
      [0, 1],
    ],
  ]
  for (const [label, setup, [wantOwnTap, wantCurTap], absentFinal] of sharedPassCases) {
    setup()
    r.resetCounts()
    expect(r.wiredProbe('tap'), `tap pass (${label})`).toBeNull()
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()], `tap counts (${label})`).toEqual([1, wantOwnTap, wantCurTap])
    if (absentFinal) expectAbsentFinal(wantOwnTap ? r.getLastOwnState() : r.getLastCurrentState(), `tap (${label})`)
    r.resetCounts()
    expect(r.wiredProbe('background'), `background pass (${label})`).toBeNull()
    expect(r.getScans(), `background scan (${label})`).toBe(1)
    if (absentFinal) expectAbsentFinal(r.getLastCurrentState(), `background (${label})`)
  }

  // 5. Admitted nonfinal tap and empty launch still continue through editor and dialog checks (0 or 1 item scan)
  for (const [modeLabel, setupMode] of [
    ['settled nonfinal tap', () => reset('Draft Query ', false)],
    [
      'empty launch',
      () => {
        reset('', true)
        r.env.win._launch_fragment_done = false
        r.env.browserState = makeOwnedEntry('#retained', { final: true })
      },
    ],
  ] as const) {
    for (const [label, setup, want, wantScans] of [
      ['editingItems non-empty', () => { r.env.editingItems = [0]; r.env.modalVisible = true }, 'editor', 0],
      ['item.editing', () => { r.env.rawItems = [{ editing: true }]; r.env.modalVisible = true }, 'editor', 1],
      ['item.composing', () => { r.env.rawItems = [{ composing: true }]; r.env.modalVisible = true }, 'editor', 1],
      ['modal visible', () => { r.env.modalVisible = true }, 'dialog', 1],
      ['scroller chooser', () => { r.env.chooserPresent = true }, 'dialog', 1],
    ] as const) {
      setupMode()
      setup()
      r.resetCounts()
      expect(r.wiredProbe('tap'), `${modeLabel} -> ${label}`).toBe(want)
      expect(r.getScans(), `${modeLabel} -> ${label} scan count`).toBe(wantScans)
    }
  }

  // 6. Real history states (matching session fallback, A->B retry armed & exhausted on final and nonfinal, same-text reorder, held metadata)
  // 6a. Session fallback only (browserState foreign/null while sessionStateHistory holds matching entry)
  for (const finalVal of [true, false]) {
    reset('#target', finalVal)
    r.env.browserState = null
    r.resetCounts()
    expect(r.wiredProbe('tap'), `session fallback only (final=${finalVal}) blocks tap`).toBe('mindbox_mismatch')
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()]).toEqual([0, 1, 0])
    r.resetCounts()
    expect(r.wiredProbe('background'), `session fallback only (final=${finalVal}) preserves background`).toBe(finalVal ? null : 'mindbox_text')
  }

  // 6b. Refused A->B cross-query (reusing history_entries.spec.ts 1527-1677): retry armed AND retry exhausted block tap on BOTH final=true and final=false, leaving pending state intact
  for (const finalVal of [true, false]) {
    reset('#A', finalVal)
    const propB = makeOwnedEntry('#B', { orderHash: 'hB', hideIndex: 1, final: finalVal })
    r.env.failCommits = 2
    r.attemptPassiveReplace(propB)
    expect(r.pendingHistory.hasPending(), `A->B armed (final=${finalVal}): retry pending`).toBe(true)
    expect(r.pendingHistory.current()?.editorText).toBe('#B')
    // Live UI now shows #B while browser still holds #A
    r.env.editorText = '#B'
    r.env.boxValue = '#B'
    r.env.win._mindboxApplied = '#B'
    r.env.sessionHistory = ['#B', '/_push on']
    r.env.displayedView = { owner: OWNER, run: 1, index: 3, key: 'k3', editorText: '#B', orderHash: 'hB' }

    r.resetCounts()
    expect(r.wiredProbe('tap'), `A->B retry armed (final=${finalVal}) blocks tap`).toBe('mindbox_mismatch')
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()]).toEqual([0, 1, 0])
    expect(r.pendingHistory.hasPending(), `A->B retry armed (final=${finalVal}): pending left intact`).toBe(true)
    expect(r.pendingHistory.current()?.editorText).toBe('#B')

    // Exhaust the single delayed retry at PASSIVE_HISTORY_RETRY_MS -> hasPending() is now false, current() still returns #B, browser still holds #A
    await r.clock.advance(PASSIVE_HISTORY_RETRY_MS)
    expect(r.pendingHistory.hasPending(), `A->B exhausted (final=${finalVal}): no pending flag`).toBe(false)
    expect(r.pendingHistory.current()?.editorText, `A->B exhausted (final=${finalVal}): current() still returns #B`).toBe('#B')
    expect((r.env.browserState as HistoryEntry).editorText, `A->B exhausted (final=${finalVal}): browser still holds #A`).toBe('#A')

    r.resetCounts()
    expect(r.wiredProbe('tap'), `A->B retry exhausted (final=${finalVal}) blocks tap`).toBe('mindbox_mismatch')
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()]).toEqual([0, 1, 0])
    expect(r.pendingHistory.current()?.editorText, `A->B exhausted (final=${finalVal}): exhausted state left intact`).toBe('#B')
  }

  // 6c. Same-text passive reorder pending in pendingHistory: tap admitted, pending timer & proposal left intact
  for (const finalVal of [false, true]) {
    reset('Draft Query ', finalVal)
    const reordered = makeOwnedEntry('Draft Query ', { orderHash: 'h2', final: finalVal })
    expect(r.pendingHistory.schedule(reordered)).toBe(true)
    expect(r.pendingHistory.hasPending()).toBe(true)
    const timersBefore = r.clock.activeCount()
    r.env.displayedView = { owner: OWNER, run: 1, index: 3, key: 'k3', editorText: 'Draft Query ', orderHash: 'h2' }

    r.resetCounts()
    expect(r.wiredProbe('tap'), `same-text pending reorder (final=${finalVal}) admits tap`).toBeNull()
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()]).toEqual([1, 1, 0])
    expect(r.pendingHistory.hasPending(), `same-text pending reorder (final=${finalVal}): pending left intact`).toBe(true)
    expect(r.pendingHistory.current()?.orderHash).toBe('h2')
    expect(r.clock.activeCount()).toBe(timersBefore)
    expect(r.wiredProbe('background'), `same-text pending reorder (final=${finalVal}) background`).toBe(finalVal ? null : 'mindbox_text')
  }

  // 6d. Held uncommitted restore metadata (same text): tap admitted, sidecar left intact
  for (const finalVal of [false, true]) {
    reset('Draft Query ', finalVal)
    const proposed = makeOwnedEntry('Draft Query ', { orderHash: 'h3', hideIndex: 25, scrollPosition: 800, final: finalVal })
    expect(r.uncommittedRestores.record(r.readHistoryPosition(), proposed)).toBe(true)
    expect(r.uncommittedRestores.size()).toBe(1)

    r.resetCounts()
    expect(r.wiredProbe('tap'), `held metadata (final=${finalVal}) admits tap`).toBeNull()
    expect([r.getScans(), r.getOwnStateCalls(), r.getCurrentStateCalls()]).toEqual([1, 1, 0])
    expect(r.uncommittedRestores.size(), `held metadata (final=${finalVal}): sidecar left intact`).toBe(1)
    expect(r.uncommittedRestores.peekFor(r.readHistoryPosition())?.hideIndex).toBe(25)
    expect(r.wiredProbe('background'), `held metadata (final=${finalVal}) background`).toBe(finalVal ? null : 'mindbox_text')
  }

  // 7. hasBackgroundBlocker truth value stays untouched
  reset('', true)
  expect(r.hasBackgroundBlocker()).toBe(false)
  r.env.saveTasksCount = 1
  expect(r.hasBackgroundBlocker()).toBe(true)
  r.env.saveTasksCount = 0
  r.env.rawItems = [{ remoteConflict: true }]
  expect(r.hasBackgroundBlocker()).toBe(true)
})
function extractSelectItemAsTapEnv() {
  const { script } = readRouteScriptAndTemplate()
  const start = script.indexOf('  function selectItemAsTap(')
  const end = script.indexOf('  const pushController = createNativePushController(', start)
  if (start < 0 || end < 0) throw new Error('selectItemAsTap not found in src/routes/index.svelte')
  const blockTs = script.slice(start, end)
  const ctrlMatch = script.match(/selectTapTarget:\s*([A-Za-z0-9_]+)/)
  if (!ctrlMatch) throw new Error('selectTapTarget wiring not found in src/routes/index.svelte')
  const wiredName = ctrlMatch[1]
  const js = ts.transpileModule(blockTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  const calls: Array<{
    text: string
    keepTimes: boolean | undefined
    inputCarried: boolean
    selectingNativeTap: boolean
    lastEditorChangeTime: number
    ignoreStateOnEditorChange: boolean
    sessionStateHistoryIndex: number
  }> = []
  let historyWritesDuringRecovery = 0
  let inRecovery = false

  const env = {
    inputCarried: false,
    selectingNativeTap: false,
    sessionStateHistoryIndex: 3,
    sessionRun: 777,
    sessionEntryKey: 'k3' as string | null,
    currentKey: 'k3' as string | null,
    historyOwner: OWNER as string | null,
    browserState: {
      owner: OWNER,
      run: 777,
      index: 3,
      editorText: 'Draft Query ',
      final: false,
    } as Record<string, unknown> | null,
    editorText: 'Draft Query ',
    lastEditorChangeTime: 999,
    ignoreStateOnEditorChange: false,
    selectImpl: (_localId: string): boolean => true,
    onEditorChangeImpl: null as ((text: string, keepTimes?: boolean) => void) | null,
  }

  const factory = new Function(
    'env',
    'ownEntry',
    'calls',
    'noteWrite',
    `
    const history = {
      get state() { return env.browserState },
      pushState() { noteWrite() },
      replaceState() { noteWrite() },
      go() { noteWrite() },
      back() { noteWrite() },
      forward() { noteWrite() },
    }
    const ownState = () => (ownEntry(history.state, env.historyOwner) ? history.state : null)
    const historyKey = () => env.currentKey
    const selectItem = localId => env.selectImpl(localId)
    const onEditorChange = (text, keepTimes) => {
      calls.push({
        text,
        keepTimes,
        inputCarried: env.inputCarried,
        selectingNativeTap: env.selectingNativeTap,
        lastEditorChangeTime: env.lastEditorChangeTime,
        ignoreStateOnEditorChange: env.ignoreStateOnEditorChange,
        sessionStateHistoryIndex: env.sessionStateHistoryIndex,
      })
      if (env.onEditorChangeImpl) env.onEditorChangeImpl(text, keepTimes)
      else env.editorText = text
    }
    const state = {
      get inputCarried() { return env.inputCarried },
      set inputCarried(v) { env.inputCarried = v },
      get selectingNativeTap() { return env.selectingNativeTap },
      set selectingNativeTap(v) { env.selectingNativeTap = v },
      get sessionStateHistoryIndex() { return env.sessionStateHistoryIndex },
      set sessionStateHistoryIndex(v) { env.sessionStateHistoryIndex = v },
      get sessionRun() { return env.sessionRun },
      set sessionRun(v) { env.sessionRun = v },
      get sessionEntryKey() { return env.sessionEntryKey },
      set sessionEntryKey(v) { env.sessionEntryKey = v },
      get editorText() { return env.editorText },
      set editorText(v) { env.editorText = v },
      get lastEditorChangeTime() { return env.lastEditorChangeTime },
      set lastEditorChangeTime(v) { env.lastEditorChangeTime = v },
      get ignoreStateOnEditorChange() { return env.ignoreStateOnEditorChange },
      set ignoreStateOnEditorChange(v) { env.ignoreStateOnEditorChange = v },
    }
    with (state) {
      ${js}
      return {
        selectItemAsTap: localId => ${wiredName}(localId),
      }
    }
  `,
  ) as (
    e: typeof env,
    own: typeof ownEntry,
    c: typeof calls,
    noteWrite: () => void,
  ) => { selectItemAsTap: (localId: string) => boolean }

  const fns = factory(env, ownEntry, calls, () => {
    if (inRecovery) historyWritesDuringRecovery++
  })

  return {
    env,
    wiredName,
    calls,
    setInRecovery: (v: boolean) => { inRecovery = v },
    getHistoryWritesDuringRecovery: () => historyWritesDuringRecovery,
    resetHistoryWrites: () => { historyWritesDuringRecovery = 0 },
    selectItemAsTap: fns.selectItemAsTap,
  }
}

test('tap settled (point 1): selectItemAsTap recovers nonblank nonfinal text on refused destination push and never rolls back other failures', () => {
  const r = extractSelectItemAsTapEnv()
  expect(r.wiredName).toBe('selectItemAsTap')

  const reset = () => {
    r.calls.length = 0
    r.resetHistoryWrites()
    r.setInRecovery(false)
    r.env.inputCarried = false
    r.env.selectingNativeTap = false
    r.env.sessionStateHistoryIndex = 3
    r.env.sessionRun = 777
    r.env.sessionEntryKey = 'k3'
    r.env.currentKey = 'k3'
    r.env.historyOwner = OWNER
    r.env.browserState = {
      owner: OWNER,
      run: 777,
      index: 3,
      editorText: 'Draft Query ',
      final: false,
    }
    r.env.editorText = 'Draft Query '
    r.env.lastEditorChangeTime = 999
    r.env.ignoreStateOnEditorChange = false
    r.env.onEditorChangeImpl = null
  }

  // 1. Refused destination push on nonblank nonfinal text (matching keys, both non-null and two nulls, and absent final)
  for (const [label, key, finalVal] of [
    ['matching Navigation API key and final=false', 'k3', false],
    ['two null keys (WebKit) and final=false', null, false],
    ['absent final treated as nonfinal', 'k3', undefined],
  ] as const) {
    reset()
    r.env.sessionEntryKey = key
    r.env.currentKey = key
    if (finalVal === undefined) delete r.env.browserState!.final
    else r.env.browserState!.final = finalVal
    const boom = new DOMException('Attempt to use history.pushState() more than 100 times per 10 seconds', 'SecurityError')
    r.env.selectImpl = () => {
      // Simulates departure replace succeeding, target written to editorText, session index advancing, then pushState throwing
      expect(r.env.inputCarried).toBe(true)
      expect(r.env.selectingNativeTap).toBe(true)
      r.env.editorText = '#target'
      r.env.sessionStateHistoryIndex = 4
      r.setInRecovery(true)
      throw boom
    }
    let caught: unknown = null
    try {
      r.selectItemAsTap('local-1')
    } catch (e) {
      caught = e
    }
    expect(caught, `${label}: propagates original push error`).toBe(boom)
    expect(r.calls, `${label}: reapplies starting text once with tap flags and ignoreStateOnEditorChange`).toEqual([
      {
        text: 'Draft Query ',
        keepTimes: true,
        inputCarried: true,
        selectingNativeTap: true,
        lastEditorChangeTime: 0,
        ignoreStateOnEditorChange: true,
        sessionStateHistoryIndex: 3,
      },
    ])
    expect(r.env.sessionStateHistoryIndex, `${label}: resets session index`).toBe(3)
    expect(r.env.editorText, `${label}: restores model text`).toBe('Draft Query ')
    expect(r.env.ignoreStateOnEditorChange, `${label}: clears ignoreStateOnEditorChange`).toBe(false)
    expect(r.env.inputCarried, `${label}: restores outer inputCarried`).toBe(false)
    expect(r.env.selectingNativeTap, `${label}: restores outer selectingNativeTap`).toBe(false)
    expect(r.getHistoryWritesDuringRecovery(), `${label}: zero extra history writes or traversals`).toBe(0)
  }

  // 2. Recovery finally resets ignoreStateOnEditorChange and outer tap flags even if recovery onEditorChange throws
  reset()
  const recErr = new Error('recovery-boom')
  r.env.selectImpl = () => {
    r.env.editorText = '#target'
    r.env.sessionStateHistoryIndex = 4
    throw new Error('push-boom')
  }
  r.env.onEditorChangeImpl = () => { throw recErr }
  expect(() => r.selectItemAsTap('local-1')).toThrow(recErr)
  expect(r.env.sessionStateHistoryIndex).toBe(3)
  expect(r.env.ignoreStateOnEditorChange).toBe(false)
  expect(r.env.inputCarried).toBe(false)
  expect(r.env.selectingNativeTap).toBe(false)

  // 3. Failures that must NOT recover (never roll back a committed destination or unmatched/final/blank/departure failures)
  const noRecoverCases: Array<[string, () => void, () => void, number]> = [
    [
      'refused departure replacement before push advances index',
      () => {},
      () => { /* sessionStateHistoryIndex stays 3, text unchanged */ },
      3,
    ],
    [
      'committed destination followed by later throw',
      () => {},
      () => {
        r.env.editorText = '#target'
        r.env.sessionStateHistoryIndex = 4
        r.env.currentKey = 'k4'
        r.env.browserState = { owner: OWNER, run: 777, index: 4, editorText: '#target', final: true }
      },
      4,
    ],
    [
      'browser entry is final=true',
      () => { r.env.browserState!.final = true },
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4 },
      4,
    ],
    [
      'starting text is blank spaces',
      () => { r.env.editorText = '   '; r.env.browserState!.editorText = '   ' },
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4 },
      4,
    ],
    [
      'ownState is null (foreign owner)',
      () => { r.env.browserState!.owner = 'other-owner' },
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4 },
      4,
    ],
    [
      'browser state text differs from starting text',
      () => { r.env.browserState!.editorText = 'Different' },
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4 },
      4,
    ],
    [
      'browser state run differs from sessionRun',
      () => { r.env.browserState!.run = 776 },
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4 },
      4,
    ],
    [
      'sessionRun changed during call',
      () => {},
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4; r.env.sessionRun = 778 },
      4,
    ],
    [
      'browser state index differs from starting index',
      () => { r.env.browserState!.index = 2 },
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4 },
      4,
    ],
    [
      'navigation key mismatch',
      () => {},
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 4; r.env.currentKey = 'k4' },
      4,
    ],
    [
      'session index advanced by two instead of one',
      () => {},
      () => { r.env.editorText = '#target'; r.env.sessionStateHistoryIndex = 5 },
      5,
    ],
  ]
  for (const [label, setup, beforeThrow, wantIdx] of noRecoverCases) {
    reset()
    setup()
    const err = new Error(`fail:${label}`)
    r.env.selectImpl = () => { beforeThrow(); throw err }
    expect(() => r.selectItemAsTap('local-1'), label).toThrow(err)
    expect(r.calls.length, `${label}: zero recovery calls`).toBe(0)
    expect(r.env.sessionStateHistoryIndex, `${label}: index unchanged`).toBe(wantIdx)
    expect(r.env.ignoreStateOnEditorChange).toBe(false)
    expect(r.env.inputCarried).toBe(false)
    expect(r.env.selectingNativeTap).toBe(false)
  }

  // 4. Normal success and false return keep flags balanced with zero recovery calls
  reset()
  r.env.inputCarried = true
  r.env.selectImpl = id => {
    expect(id).toBe('local-ok')
    expect(r.env.inputCarried).toBe(true)
    expect(r.env.selectingNativeTap).toBe(true)
    return true
  }
  expect(r.selectItemAsTap('local-ok')).toBe(true)
  expect(r.calls.length).toBe(0)
  expect(r.env.inputCarried).toBe(true)
  expect(r.env.selectingNativeTap).toBe(false)

  reset()
  r.env.selectImpl = () => false
  expect(r.selectItemAsTap('local-missing')).toBe(false)
  expect(r.calls.length).toBe(0)
})

test('tap cue (point 2): every route onBlockerStateChange callback passes its fixed reason', () => {
  const { full } = readRouteScriptAndTemplate()
  const calls: Array<{ line: number; arg: string | null; context: string }> = []
  const lines = full.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/pushController\.onBlockerStateChange\(([^)]*)\)/)
    if (!m) continue
    const rawArg = m[1].trim()
    const arg = rawArg.length ? rawArg.replace(/^'|'$/g, '') : null
    const ctx = lines.slice(Math.max(0, i - 4), i + 1).join('\n')
    calls.push({ line: i + 1, arg, context: ctx })
  }
  expect(calls.length, 'all 6 route blocker callbacks found').toBe(6)
  const expectedBySite: Array<[RegExp, PushTapBlockerReason]> = [
    [/editorChangePending\s*=\s*true/, 'mindbox'],
    [/editingItems\.push\(index\)/, 'editor'],
    [/editingItems\.push\(index\)/, 'editor'],
    [/item\.composing\s*=\s*composing/, 'editor'],
    [/mindboxComposing\s*=\s*c/, 'mindbox'],
    [/<Modal\b/, 'dialog'],
  ]
  for (let i = 0; i < expectedBySite.length; i++) {
    const [pattern, want] = expectedBySite[i]
    expect(calls[i].context, `callback #${i + 1} matches expected site`).toMatch(pattern)
    expect(calls[i].arg, `callback #${i + 1} passes '${want}'`).toBe(want)
  }
})

test('tap cue (point 3): fixed words for waiting, live replacement, plain/reasoned cancellations and interruption', () => {
  expect(TAP_CUE_TEXT.waiting).toBe('Opening alert item…  Touching or typing cancels')
  expect(TAP_CUE_TEXT.waitingReplaced).toBe('Previous jump cancelled · Opening alert item…  Touch or type to cancel')
  expect(TAP_CUE_TEXT.cancelled).toBe('Alert jump cancelled')
  expect(TAP_CUE_TEXT.interrupted).toBe('Alert jump interrupted')
  expect(formatTapCueText({ state: 'waiting', generation: 1, replaced: false })).toBe(
    'Opening alert item…  Touching or typing cancels',
  )
  expect(formatTapCueText({ state: 'waiting', generation: 2, replaced: true })).toBe(
    'Previous jump cancelled · Opening alert item…  Touch or type to cancel',
  )
  expect(formatTapCueText({ state: 'cancelled', generation: 3, reason: null })).toBe('Alert jump cancelled')
  expect(formatTapCueText({ state: 'interrupted', generation: 4 })).toBe('Alert jump interrupted')

  const expectedReasons: Record<string, string> = {
    input: 'Input or navigation',
    mindbox: 'MindBox update pending',
    mindbox_mismatch: 'MindBox text didn’t match',
    mindbox_launch: 'MindBox text at startup',
    mindbox_text: 'To keep MindBox text',
    editor: 'Editor was open',
    dialog: 'Dialog was open',
    timeout: 'Timed out',
    unavailable: 'Item unavailable',
    check: 'Couldn’t verify sync',
    alerts_off: 'Alerts off',
    sync_stopped: 'Sync stopped',
  }
  expect(Object.keys(TAP_CUE_REASON_TEXT).sort()).toEqual(Object.keys(expectedReasons).sort())
  for (const [key, label] of Object.entries(expectedReasons)) {
    expect(formatTapCueText({ state: 'cancelled', generation: 5, reason: key as keyof typeof TAP_CUE_REASON_TEXT })).toBe(
      `Alert jump cancelled · ${label}`,
    )
  }
  // Hostile/unknown reason falls back to plain cancellation with zero leak
  expect(formatTapCueText({ state: 'cancelled', generation: 6, reason: 'secret-item-name' as unknown as null })).toBe('Alert jump cancelled')
})

test('tap cue (point 3): notice expiry at 2,999 vs 3,000 visible ms, hide/return and cover pausing, replacement & stale clears', async () => {
  expect(TAP_CUE_NOTICE_MS).toBe(3_000)

  const clock = createClock(10_000)
  const history: Array<TapCueView | null> = []
  const cue = createTapCue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    context: { eligible: true, visible: true, covered: false },
    onChange: v => history.push(v),
  })

  // 1. Exact 2,999 vs 3,000 visible ms expiry
  cue.onEvent({ state: 'cancelled', generation: 1, reason: 'editor' })
  expect(cue.current()).toEqual({ kind: 'cancelled', text: 'Alert jump cancelled · Editor was open', generation: 1 })
  expect(clock.activeCount()).toBe(1)
  await clock.advance(2_999)
  expect(cue.current()?.text).toBe('Alert jump cancelled · Editor was open')
  await clock.advance(1)
  expect(cue.current()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // 2. Hide pauses visible time; return resumes remaining ms (1,200 + hidden 60,000 + 1,799 = 2,999; +1 = 3,000)
  cue.onEvent({ state: 'cancelled', generation: 2, reason: 'dialog' })
  await clock.advance(1_200)
  cue.setContext({ eligible: true, visible: false, covered: false })
  expect(cue.current()).toBeNull()
  expect(clock.activeCount(), 'no timer running while hidden').toBe(0)
  await clock.advance(60_000)
  expect(cue.current()).toBeNull()
  cue.setContext({ eligible: true, visible: true, covered: false })
  expect(cue.current()?.text).toBe('Alert jump cancelled · Dialog was open')
  expect(clock.activeCount()).toBe(1)
  await clock.advance(1_799)
  expect(cue.current()?.text).toBe('Alert jump cancelled · Dialog was open')
  await clock.advance(1)
  expect(cue.current()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // 3. Notice arriving while covered (recovery/protected prompt) spends 0 time behind cover, then runs full 3,000 ms
  cue.setContext({ eligible: true, visible: true, covered: true })
  cue.onEvent({ state: 'cancelled', generation: 3, reason: null })
  expect(cue.current()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  await clock.advance(10_000)
  expect(cue.current()).toBeNull()
  cue.setContext({ eligible: true, visible: true, covered: false })
  expect(cue.current()?.text).toBe('Alert jump cancelled')
  await clock.advance(2_999)
  expect(cue.current()?.text).toBe('Alert jump cancelled')
  await clock.advance(1)
  expect(cue.current()).toBeNull()

  // 4. Replacement by waiting cancels old notice timer; replacement by newer notice resets 3,000 ms with <= 1 timer
  cue.onEvent({ state: 'cancelled', generation: 4, reason: 'input' })
  await clock.advance(2_000)
  cue.onEvent({ state: 'waiting', generation: 5, replaced: false })
  expect(cue.current()?.text).toBe('Opening alert item…  Touching or typing cancels')
  expect(clock.activeCount(), 'waiting holds no notice timer').toBe(0)
  await clock.advance(5_000)
  expect(cue.current()?.kind).toBe('waiting')

  cue.onEvent({ state: 'cancelled', generation: 6, reason: 'timeout' })
  await clock.advance(2_000)
  cue.onEvent({ state: 'interrupted', generation: 7 })
  expect(cue.current()?.text).toBe('Alert jump interrupted')
  expect(clock.activeCount(), 'at most one clear timer on replacement').toBe(1)
  await clock.advance(1_500) // past gen 6's old 3,000 ms mark
  expect(cue.current()?.text).toBe('Alert jump interrupted')
  await clock.advance(1_499) // 2,999 ms for gen 7
  expect(cue.current()?.text).toBe('Alert jump interrupted')
  await clock.advance(1) // 3,000 ms for gen 7
  expect(cue.current()).toBeNull()

  // 5. Stale generation ignored; early wakeup re-arms without premature clear
  cue.onEvent({ state: 'cancelled', generation: 8, reason: 'check' })
  cue.onEvent({ state: 'clear', generation: 7 }) // stale generation must NOT clear gen 8
  expect(cue.current()?.text).toBe('Alert jump cancelled · Couldn’t verify sync')
  await clock.jumpAndFireNext(clock.now() + 1_000) // early timer firing at +1,000 ms
  expect(cue.current()?.text).toBe('Alert jump cancelled · Couldn’t verify sync')
  expect(clock.activeCount()).toBe(1)
  await clock.advance(1_999)
  expect(cue.current()?.text).toBe('Alert jump cancelled · Couldn’t verify sync')
  await clock.advance(1)
  expect(cue.current()).toBeNull()

  // 6. Departure (eligible: false) clears immediately even when paused, and re-becoming eligible does NOT revive it
  cue.onEvent({ state: 'cancelled', generation: 9, reason: 'mindbox' })
  cue.setContext({ eligible: true, visible: false, covered: false })
  cue.setContext({ eligible: false, visible: false, covered: false })
  cue.setContext({ eligible: true, visible: true, covered: false })
  expect(cue.current(), 'cleared notice never revives after auth loss').toBeNull()
  expect(clock.activeCount()).toBe(0)

  // 7. destroy() clears active notice and ignores later events
  cue.onEvent({ state: 'waiting', generation: 10, replaced: false })
  expect(cue.current()?.kind).toBe('waiting')
  cue.destroy()
  expect(cue.current()).toBeNull()
  cue.onEvent({ state: 'waiting', generation: 11, replaced: false })
  expect(cue.current()).toBeNull()
  expect(history.length).toBeGreaterThan(0)
})


test('tap cue (point 3): route top-status-stack wiring, context, modal layering and return ordering', () => {
  const { script, template } = readRouteScriptAndTemplate()

  // 1. Extract and execute real tapCueContext and syncSignContext from index.svelte
  const ctxStart = script.indexOf('  const syncSignContext = () => ({')
  const ctxEnd = script.indexOf('  const clearSyncSignPress =', ctxStart)
  const tapCtxStart = script.indexOf('  const tapCueContext = () => ({')
  const tapCtxEnd = script.indexOf('  const tapCue = createTapCue(', tapCtxStart)
  expect(tapCtxStart, 'tapCueContext defined in index.svelte').toBeGreaterThan(-1)
  expect(tapCtxEnd, 'updateTapCue defined after tapCueContext').toBeGreaterThan(tapCtxStart)

  const combinedTs = script.slice(ctxStart, ctxEnd) + '\n' + script.slice(tapCtxStart, tapCtxEnd)
  const js = ts.transpileModule(combinedTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  const state = {
    signedin: true,
    anonymous: false,
    admin: false,
    fixed: false,
    readonly: false,
    confirmedUid: OWNER as string | null,
    user: { uid: OWNER } as { uid: string } | null,
    loadingVisible: true,
    signingIn: false,
    signingOut: false,
    signedOut: false,
    nativeGuarded: false,
    nativeNeedsReload: false,
    recovering: false,
    clearingFirestoreCache: false,
    firestore_shutdown_prompted: false,
    activationPromptActive: false,
    encryptionErrorActive: false,
    phrasePromptDepth: 0,
    visibilityState: 'visible',
    accountLeft: false,
  }
  const makeCtx = new Function(
    's',
    'PUBLISHER_UID',
    `
    const isClient = true
    const document = { get visibilityState() { return s.visibilityState } }
    const window = { get _notification_account_left() { return s.accountLeft } }
    const isNativeGuarded = () => s.nativeGuarded
    const pageRecovering = () => s.recovering
    with (s) {
      ${js}
      return { syncSignContext, tapCueContext }
    }
  `,
  ) as (s: typeof state, owner: string) => {
    syncSignContext: () => { eligible: boolean; visible: boolean; suppressed: boolean }
    tapCueContext: () => { eligible: boolean; visible: boolean; covered: boolean }
  }
  const { syncSignContext, tapCueContext } = makeCtx(state, OWNER)

  // Ordinary loading: syncSign suppressed, tapCue NOT covered and eligible
  expect(syncSignContext().suppressed).toBe(true)
  expect(tapCueContext()).toEqual({ eligible: true, visible: true, covered: false })

  // Recovery and protected prompts set covered: true while leaving eligible: true
  state.loadingVisible = false
  for (const flag of [
    'recovering',
    'nativeGuarded',
    'nativeNeedsReload',
    'signingIn',
    'clearingFirestoreCache',
    'firestore_shutdown_prompted',
    'activationPromptActive',
    'encryptionErrorActive',
  ] as const) {
    state[flag] = true
    expect(tapCueContext(), `flag ${flag} covers tapCue`).toEqual({ eligible: true, visible: true, covered: true })
    state[flag] = false
  }

  // Hidden document
  state.visibilityState = 'hidden'
  expect(tapCueContext()).toEqual({ eligible: true, visible: false, covered: false })
  state.visibilityState = 'visible'

  // Auth loss, sign-out, wrong owner, departure -> eligible: false
  for (const [label, mutate, restore] of [
    ['signed out', () => { state.signedOut = true }, () => { state.signedOut = false }],
    ['signing out', () => { state.signingOut = true }, () => { state.signingOut = false }],
    ['account left', () => { state.accountLeft = true }, () => { state.accountLeft = false }],
    ['wrong confirmedUid', () => { state.confirmedUid = 'other' }, () => { state.confirmedUid = OWNER }],
    ['wrong user uid', () => { state.user = { uid: 'other' } }, () => { state.user = { uid: OWNER } }],
    ['not signedin', () => { state.signedin = false }, () => { state.signedin = true }],
  ] as const) {
    mutate()
    expect(tapCueContext().eligible, `ineligible on ${label}`).toBe(false)
    restore()
  }

  // 2. Return order in onVisibilityChange: pushController.onVisibleReturn() runs BEFORE updateTapCue()
  const visReturnPos = script.indexOf('pushController.onVisibleReturn()')
  const visBlockEnd = script.indexOf('if (!instance) {', visReturnPos)
  const visUpdateCuePos = script.indexOf('updateTapCue()', visReturnPos)
  expect(visReturnPos).toBeGreaterThan(-1)
  expect(visUpdateCuePos, 'updateTapCue runs after pushController.onVisibleReturn').toBeGreaterThan(visReturnPos)
  expect(visUpdateCuePos).toBeLessThan(visBlockEnd + 260)

  // 3. Markup: .tap-cue is a polite atomic status row directly following .top-status-stack
  const stackStart = template.indexOf('<div class="top-status-stack"')
  const cueStart = template.indexOf('<div class="top-status-cue"', stackStart)
  const cueEnd = template.indexOf('</div>\n{/if}', cueStart)
  expect(stackStart, '.top-status-stack present').toBeGreaterThan(-1)
  expect(cueStart, '.top-status-cue follows .top-status-stack').toBeGreaterThan(stackStart)
  const cueMarkup = template.slice(cueStart, cueEnd)
  expect(cueMarkup).toContain('class="tap-cue"')
  expect(cueMarkup).toContain("role={tapCueState ? 'status' : undefined}")
  expect(cueMarkup).toContain("aria-live={tapCueState ? 'polite' : undefined}")
  expect(cueMarkup).toContain("aria-atomic={tapCueState ? 'true' : undefined}")
  expect(cueMarkup).toContain("aria-hidden={tapCueState ? undefined : 'true'}")
})

test('tap cue (point 4): held touch/pointer press keeps original bounds across 3rd-second expiry, consumes follow-up click & clears on cancel/departure', async () => {
  const clock = createClock(10_000)
  const holds: Array<TapCueBounds | null> = []
  const cue = createTapCue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    context: { eligible: true, visible: true, covered: false },
    onHoldChange: b => holds.push(b),
  })

  // 1. Stale press when row is absent is ignored
  cue.onTouchStart([1], { top: 0, height: 28 })
  expect(cue.holdBounds()).toBeNull()
  expect(cue.shieldBounds()).toBeNull()
  expect(cue.hasPress()).toBe(false)

  // 2. Touch held across 3,000 ms notice expiry keeps original {top,height} until release + click grace
  cue.onEvent({ state: 'cancelled', generation: 1, reason: 'editor' })
  await clock.advance(2_500)
  cue.onTouchStart([1], { top: 28, height: 28 })
  expect(cue.hasPress()).toBe(true)
  expect(cue.holdBounds()).toEqual({ top: 28, height: 28 })
  expect(cue.shieldBounds(), 'visible row is still active before expiry').toBeNull()
  await clock.advance(500) // reaches 3,000 ms while finger is still down
  expect(cue.current(), 'visible notice clears at 3,000 ms').toBeNull()
  expect(cue.shieldBounds(), 'shield keeps original bounds while finger is held').toEqual({ top: 28, height: 28 })
  expect(clock.activeCount(), 'no timer while finger stays down on shield').toBe(0)
  await clock.advance(1_000)
  expect(cue.shieldBounds(), 'shield remains while finger is still held').toEqual({ top: 28, height: 28 })

  // Release keeps shield through same-turn follow-up click, then onClick clears immediately
  cue.onTouchEnd([1])
  expect(cue.shieldBounds(), 'shield survives release turn to catch same-turn click').toEqual({ top: 28, height: 28 })
  expect(clock.activeCount(), 'reuses single timer slot for click grace').toBe(1)
  cue.onClick()
  expect(cue.shieldBounds(), 'follow-up click clears shield immediately').toBeNull()
  expect(cue.holdBounds()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // 3. Touch release without follow-up click clears on next tick (0 ms)
  cue.onEvent({ state: 'cancelled', generation: 2, reason: 'dialog' })
  await clock.advance(2_900)
  cue.onTouchStart([2], { top: 0, height: 32 })
  await clock.advance(100)
  expect(cue.current()).toBeNull()
  expect(cue.shieldBounds()).toEqual({ top: 0, height: 32 })
  cue.onTouchEnd([2])
  expect(cue.shieldBounds()).toEqual({ top: 0, height: 32 })
  await clock.advance(0)
  expect(cue.shieldBounds(), '0 ms fallback clears shield when no click follows').toBeNull()
  expect(clock.activeCount()).toBe(0)

  // 4. Multi-touch unions bounds and holds until last finger lifts; touchcancel drops shield immediately
  cue.onEvent({ state: 'cancelled', generation: 3, reason: 'input' })
  cue.onTouchStart([10], { top: 28, height: 28 })
  cue.onTouchStart([11], { top: 0, height: 28 })
  await clock.advance(3_000)
  expect(cue.shieldBounds()).toEqual({ top: 0, height: 56 })
  cue.onTouchEnd([10])
  expect(cue.shieldBounds(), 'second finger still holds shield').toEqual({ top: 0, height: 56 })
  expect(clock.activeCount()).toBe(0)
  cue.onTouchCancel([11])
  expect(cue.shieldBounds(), 'touchcancel drops shield immediately').toBeNull()

  // 5. Pointer press held across 3,000 ms stays through pointerup + same-turn click
  cue.onEvent({ state: 'cancelled', generation: 4, reason: 'mindbox' })
  cue.onPointerDown(1, { top: 0, height: 28 })
  await clock.advance(3_000)
  expect(cue.current()).toBeNull()
  expect(cue.shieldBounds()).toEqual({ top: 0, height: 28 })
  cue.onPointerUp(1)
  expect(cue.shieldBounds(), 'shield held across pointerup for same-turn click').toEqual({ top: 0, height: 28 })
  cue.onClick()
  expect(cue.shieldBounds()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // 6. Window blur clears held press/shield immediately; departure/cover/hide/clear() drop shield immediately
  cue.onEvent({ state: 'cancelled', generation: 5, reason: null })
  cue.onPointerDown(2, { top: 0, height: 28 })
  await clock.advance(3_000)
  expect(cue.shieldBounds()).toEqual({ top: 0, height: 28 })
  cue.onWindowBlur()
  expect(cue.shieldBounds()).toBeNull()

  for (const [label, drop] of [
    ['eligible false', () => cue.setContext({ eligible: false, visible: true, covered: false })],
    ['hidden', () => cue.setContext({ eligible: true, visible: false, covered: false })],
    ['covered', () => cue.setContext({ eligible: true, visible: true, covered: true })],
    ['clear()', () => cue.clear()],
  ] as const) {
    cue.setContext({ eligible: true, visible: true, covered: false })
    cue.onEvent({ state: 'cancelled', generation: 10 + holds.length, reason: 'timeout' })
    cue.onTouchStart([99], { top: 0, height: 28 })
    await clock.advance(3_000)
    expect(cue.shieldBounds(), `shield active before ${label}`).toEqual({ top: 0, height: 28 })
    drop()
    expect(cue.shieldBounds(), `${label} drops shield immediately`).toBeNull()
    expect(cue.hasPress(), `${label} drops press state`).toBe(false)
    expect(clock.activeCount()).toBe(0)
  }
})



test('tap cue (round 63 blocking 1): pointerdown->mousedown->pointercancel never leaks a dead strip, before or after expiry', async () => {
  const clock = createClock(10_000)
  const cue = createTapCue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    context: { eligible: true, visible: true, covered: false },
  })

  // Verify route mousedown handler does not double-register a contact in tapCue (focus prevention only)
  const { script } = readRouteScriptAndTemplate()
  expect(script, 'route mousedown must not duplicate contact ownership in tapCue').not.toContain('tapCue.onMouseDown(')
  expect(script, 'route pointerdown uses pointer capture on stable row').toContain('setPointerCapture')
  expect(script, 'route handles lostpointercapture').toContain('onTapCuePointerCancel')
  const tapHandlerStart = script.indexOf('const onTapCuePointerDown')
  const tapHandlerBlock = script.slice(tapHandlerStart, script.indexOf('const updateSyncSign', tapHandlerStart))
  expect(tapHandlerBlock, 'no second cancellation listener in alert-row press handlers').not.toContain('onUserInput')
  expect(tapHandlerBlock, 'no second cancellation listener in alert-row press handlers').not.toContain('onNavigation')

  // Replay reviewer order: pointerdown(1) -> mousedown (route focus-only) -> pointercancel(1) without mouseup
  // (a) Cancel BEFORE expiry
  cue.onEvent({ state: 'cancelled', generation: 1, reason: 'editor' })
  cue.onPointerDown(1, { top: 28, height: 28 })
  cue.onPointerCancel(1)
  await clock.advance(3_000)
  await clock.advance(60_000)
  expect(cue.current()).toBeNull()
  expect(cue.hasPress(), 'cancel before expiry leaves no stuck press after 63 s').toBe(false)
  expect(cue.holdBounds(), 'cancel before expiry leaves no dead strip').toBeNull()
  expect(cue.shieldBounds()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // (b) Cancel AFTER expiry
  cue.onEvent({ state: 'cancelled', generation: 2, reason: 'dialog' })
  cue.onPointerDown(1, { top: 28, height: 28 })
  await clock.advance(3_000)
  cue.onPointerCancel(1)
  await clock.advance(60_000)
  expect(cue.current()).toBeNull()
  expect(cue.hasPress(), 'cancel after expiry leaves no stuck press after 63 s').toBe(false)
  expect(cue.holdBounds(), 'cancel after expiry leaves no dead strip').toBeNull()
  expect(cue.shieldBounds()).toBeNull()
  expect(clock.activeCount()).toBe(0)
})

test('tap cue (round 63 blocking 1): stable target span, original {top,height} bounds kept across shift & success clear before lift', async () => {
  const { template } = readRouteScriptAndTemplate()
  expect(template, '.tap-cue-text uses pointer-events: none so stable div is target from start').toMatch(
    /\.tap-cue-text\s*\{[^}]*pointer-events:\s*none/,
  )
  expect(template, 'route attaches lostpointercapture on .tap-cue').toContain('on:lostpointercapture')

  const clock = createClock(10_000)
  const cue = createTapCue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    context: { eligible: true, visible: true, covered: false },
  })

  // 1. Finger pressed on row 2 (top: 28, height: 28) -> bounds retained while visible and across expiry
  cue.onEvent({ state: 'cancelled', generation: 1, reason: 'input' })
  cue.onTouchStart([1], { top: 28, height: 28 })
  expect(cue.holdBounds()).toEqual({ top: 28, height: 28 })
  expect(cue.shieldBounds()).toBeNull()
  await clock.advance(3_000)
  expect(cue.current()).toBeNull()
  expect(cue.holdBounds(), 'original {top: 28, height: 28} retained after expiry').toEqual({ top: 28, height: 28 })
  expect(cue.shieldBounds()).toEqual({ top: 28, height: 28 })

  // 2. Second jump arrives and SUCCEEDS (onEvent clear) BEFORE lift -> words clear, held bounds retained until lift!
  cue.onEvent({ state: 'waiting', generation: 2, replaced: false })
  expect(cue.current()?.kind).toBe('waiting')
  expect(cue.holdBounds()).toEqual({ top: 28, height: 28 })
  cue.onEvent({ state: 'clear', generation: 3 })
  expect(cue.current(), 'success clear removes words immediately').toBeNull()
  expect(cue.hasPress(), 'success clear before lift keeps press active').toBe(true)
  expect(cue.holdBounds(), 'success clear before lift retains original hit bounds').toEqual({ top: 28, height: 28 })
  expect(cue.shieldBounds()).toEqual({ top: 28, height: 28 })
  expect(clock.activeCount()).toBe(0)

  // Release -> same-turn click grace (1 timer), then onClick clears cleanly
  cue.onTouchEnd([1])
  expect(cue.shieldBounds()).toEqual({ top: 28, height: 28 })
  expect(clock.activeCount()).toBe(1)
  cue.onClick()
  expect(cue.holdBounds()).toBeNull()
  expect(cue.shieldBounds()).toBeNull()
  expect(cue.hasPress()).toBe(false)
  expect(clock.activeCount()).toBe(0)
})

test('tap cue (round 63 blocking 2): sync stays untouched behind modals, notice reserves height over tall dialogs, and swipe-cue clears stack bottom', () => {
  const { script, template } = readRouteScriptAndTemplate()

  // 1. Sync message is NEVER hidden or raised by the cue under an ordinary modal
  expect(template, 'cue must never hide .sync-sign under a modal').not.toContain('.sync-sign { display: none; }')
  expect(template, 'cue uses its own fixed container so .sync-sign stays in .top-status-stack at z-index 25').toContain(
    'class="top-status-cue"',
  )
  // 2. Ordinary modal backdrop reserves the wrapped notice height (--tap-cue-height) so full-height modal actions stay reachable
  expect(template, 'modal backdrop reserves --tap-cue-height for visible .tap-cue').toContain(
    ':global(.background.visible:has(~ .top-status-cue .tap-cue:not(.tap-cue-shield)))',
  )
  expect(template, 'modal reserves padding-top from --tap-cue-height').toContain('--tap-cue-height')
  // 3. Swipe cue top is bounded by actual stack bottom (--top-status-bottom)
  expect(template, '.swipe-cue top bounded by --top-status-bottom').toContain('--top-status-bottom')
  expect(script, 'route observes top status heights for stack/modal/swipe').toContain('observeTopStatusHeight')
})

test('tap cue (round 63 blocking 2): phrase and upgrade protected prompts pause notice and resume only for the same owner', async () => {
  const { script } = readRouteScriptAndTemplate()

  // 1. Verify phrase/upgrade prompt flows feed phrasePromptDepth into tapCueContext and reactive block
  expect(script, 'phrasePromptDepth tracked in route').toContain('let phrasePromptDepth = 0')
  expect(script, 'withPhrasePrompt wraps protected phrase/upgrade prompts').toContain('async function withPhrasePrompt')
  for (const site of ['promptNewPhraseFlow', 'promptExistingPhraseFlow', 'promptUpgrade:', 'reportWrongPhrase:']) {
    const idx = script.indexOf(site)
    expect(idx, `${site} exists in index.svelte`).toBeGreaterThan(-1)
    expect(script.slice(idx, idx + 220), `${site} wrapped with withPhrasePrompt`).toContain('withPhrasePrompt(')
  }

  // 2. Execute extracted real tapCueContext with phrasePromptDepth against real createTapCue on fake clock
  const tapCtxStart = script.indexOf('  const tapCueContext = () => ({')
  const tapCtxEnd = script.indexOf('  const tapCue = createTapCue(', tapCtxStart)
  const js = ts.transpileModule(script.slice(tapCtxStart, tapCtxEnd), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  const state = {
    signedin: true,
    anonymous: false,
    admin: false,
    fixed: false,
    readonly: false,
    confirmedUid: OWNER as string | null,
    user: { uid: OWNER } as { uid: string } | null,
    signingIn: false,
    signingOut: false,
    signedOut: false,
    nativeGuarded: false,
    nativeNeedsReload: false,
    recovering: false,
    clearingFirestoreCache: false,
    firestore_shutdown_prompted: false,
    activationPromptActive: false,
    encryptionErrorActive: false,
    phrasePromptDepth: 0,
    visibilityState: 'visible',
    accountLeft: false,
  }
  const makeTapCtx = new Function(
    's',
    'PUBLISHER_UID',
    `
    const isClient = true
    const document = { get visibilityState() { return s.visibilityState } }
    const window = { get _notification_account_left() { return s.accountLeft } }
    const isNativeGuarded = () => s.nativeGuarded
    const pageRecovering = () => s.recovering
    with (s) {
      ${js}
      return tapCueContext
    }
  `,
  ) as (s: typeof state, owner: string) => () => { eligible: boolean; visible: boolean; covered: boolean }
  const tapCueContext = makeTapCtx(state, OWNER)

  const clock = createClock(10_000)
  const cue = createTapCue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    context: tapCueContext(),
  })

  // Same owner: notice starts, phrase prompt opens at +1,000 ms (pauses for 10,000 ms), closes -> resumes remaining 2,000 ms
  cue.onEvent({ state: 'cancelled', generation: 1, reason: 'dialog' })
  await clock.advance(1_000)
  state.phrasePromptDepth = 1
  cue.setContext(tapCueContext())
  expect(cue.current(), 'notice paused during secret phrase prompt').toBeNull()
  expect(clock.activeCount()).toBe(0)
  await clock.advance(10_000)
  state.phrasePromptDepth = 0
  cue.setContext(tapCueContext())
  expect(cue.current()?.text, 'notice resumes for same owner').toBe('Alert jump cancelled · Dialog was open')
  await clock.advance(1_999)
  expect(cue.current()?.text).toBe('Alert jump cancelled · Dialog was open')
  await clock.advance(1)
  expect(cue.current()).toBeNull()

  // Different owner / sign-out during protected prompt: closing prompt must NOT revive notice
  cue.onEvent({ state: 'cancelled', generation: 2, reason: 'dialog' })
  state.phrasePromptDepth = 1
  cue.setContext(tapCueContext())
  state.confirmedUid = 'other-owner'
  state.user = { uid: 'other-owner' }
  cue.setContext(tapCueContext())
  state.phrasePromptDepth = 0
  cue.setContext(tapCueContext())
  expect(cue.current(), 'different owner never sees earlier owner notice after protected prompt ends').toBeNull()
  expect(clock.activeCount()).toBe(0)
})


function extractRoutePressEnv(opts: {
  initialRect?: { top: number; height: number }
  hasPointerEvent?: boolean
  captureMode?: 'ok' | 'throw' | 'absent'
  onUserInput?: () => void
} = {}) {
  const { script, template } = readRouteScriptAndTemplate()
  const capStart = script.indexOf('    for (const type of INPUT_EVENTS)')
  const capEnd = script.indexOf("    window.addEventListener('compositionstart'", capStart)
  const hStart = script.indexOf('  const tapCueTargetBounds =')
  const hEnd = script.indexOf('  const updateSyncSign =', hStart)
  if (capStart < 0 || capEnd < 0 || hStart < 0 || hEnd < 0) {
    throw new Error('capture or press handler block not found in src/routes/index.svelte')
  }
  const combinedTs = script.slice(hStart, hEnd) + '\n' + script.slice(capStart, capEnd)
  const js = ts.transpileModule(combinedTs, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  const clock = createClock(10_000)
  const cue = createTapCue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    context: { eligible: true, visible: true, covered: false },
  })

  let currentRect = opts.initialRect ?? { top: 28, height: 44 }
  let rectReads = 0
  let userInputCalls = 0
  let capturedIds: number[] = []
  let releasedIds: number[] = []
  const listeners = new Map<string, Array<(e: unknown) => void>>()

  class FakeElement {
    children: FakeElement[] = []
    contains(n: unknown): boolean {
      return n === this || this.children.some(c => c.contains(n))
    }
    getBoundingClientRect() {
      rectReads++
      return { top: currentRect.top, height: currentRect.height, bottom: currentRect.top + currentRect.height, left: 0, width: 320, right: 320 }
    }
    setPointerCapture?: (id: number) => void
    releasePointerCapture?: (id: number) => void
  }

  const cueEl = new FakeElement()
  const spanChild = new FakeElement()
  cueEl.children.push(spanChild)
  const outsideEl = new FakeElement()
  if ((opts.captureMode ?? 'ok') === 'ok') {
    cueEl.setPointerCapture = (id: number) => { capturedIds.push(id) }
    cueEl.releasePointerCapture = (id: number) => { releasedIds.push(id) }
  } else if (opts.captureMode === 'throw') {
    cueEl.setPointerCapture = () => { throw new Error('InvalidPointerId') }
    cueEl.releasePointerCapture = () => {}
  }

  const fakeWin = {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
  }
  const pushController = {
    onUserInput: () => {
      userInputCalls++
      opts.onUserInput?.()
    },
  }

  const factory = new Function(
    'window',
    'INPUT_EVENTS',
    'HTMLElement',
    'Node',
    'PointerEvent',
    'tapCue',
    'pushController',
    'initialTapCueEl',
    `
    let inputEvents = []
    const eventInputActive = e => !!e && e.isTrusted === true
    let tapCueEl = initialTapCueEl
    let pendingTapCuePointerDown = null
    let pendingTapCueTouchBounds = null
    ${js}
    return {
      onTapCuePointerDown,
      onTapCuePointerUp,
      onTapCuePointerCancel,
      onTapCueMouseDown: typeof onTapCueMouseDown === 'function' ? onTapCueMouseDown : () => {},
      onTapCueTouchStart,
      onTapCueTouchEnd,
      onTapCueTouchCancel,
      onTapCueClick,
      onTapCueWindowBlur,
    }
  `,
  ) as (
    win: typeof fakeWin,
    inputEvents: readonly string[],
    htmlEl: typeof FakeElement,
    nodeCtor: typeof FakeElement,
    ptrEv: unknown,
    cueArg: typeof cue,
    pushCtrl: typeof pushController,
    elArg: FakeElement,
  ) => {
    onTapCuePointerDown: (e: unknown) => void
    onTapCuePointerUp: (e: unknown) => void
    onTapCuePointerCancel: (e: unknown) => void
    onTapCueMouseDown: (e: unknown) => void
    onTapCueTouchStart: (e: unknown) => void
    onTapCueTouchEnd: (e: unknown) => void
    onTapCueTouchCancel: (e: unknown) => void
    onTapCueClick: () => void
    onTapCueWindowBlur: () => void
  }

  const handlers = factory(
    fakeWin,
    INPUT_EVENTS,
    FakeElement,
    FakeElement,
    opts.hasPointerEvent === false ? undefined : function FakePointerEvent() {},
    cue,
    pushController,
    cueEl,
  )

  const fireCapture = (type: string, ev: Record<string, unknown>) => {
    const full = { type, isTrusted: true, ...ev }
    for (const fn of listeners.get(type) ?? []) fn(full)
    return full
  }

  return {
    clock,
    cue,
    cueEl,
    spanChild,
    outsideEl,
    template,
    handlers,
    fireCapture,
    setRect: (r: { top: number; height: number }) => { currentRect = r },
    getRectReads: () => rectReads,
    resetRectReads: () => { rectReads = 0 },
    getUserInputCalls: () => userInputCalls,
    getCapturedIds: () => capturedIds,
    getReleasedIds: () => releasedIds,
  }
}

test('tap cue (round 66 blocking 1a): original down rect captured before onUserInput survives layout shrink before touchstart without re-reading', async () => {
  let gen = 1
  const env = extractRoutePressEnv({
    initialRect: { top: 28, height: 44 },
    onUserInput: () => {
      // Simulate controller cancelling live wrapped replacement wait AND Svelte flushing shorter 28px layout before target/touchstart runs
      if (env.cue.current()?.kind === 'waiting') {
        env.cue.onEvent({ state: 'cancelled', generation: ++gen, reason: 'input' })
        env.setRect({ top: 28, height: 28 })
      }
    },
  })

  // Wrapped replacement wait occupies 28..72 (top: 28, height: 44)
  env.cue.onEvent({ state: 'waiting', generation: gen, replaced: true })
  expect(env.cue.current()?.kind).toBe('waiting')

  // 1. Touch on bottom line (y=62): trusted pointerdown(touch) hits capture first -> shrinks layout to 28..56 -> touchstart runs after shrink
  const pd = env.fireCapture('pointerdown', { pointerType: 'touch', pointerId: 11, target: env.cueEl, currentTarget: env.cueEl })
  env.handlers.onTapCuePointerDown(pd)
  expect(env.cue.current()?.text).toBe('Alert jump cancelled · Input or navigation')
  const tsEv = env.fireCapture('touchstart', { target: env.cueEl, currentTarget: env.cueEl, changedTouches: [{ identifier: 11 }] })
  env.handlers.onTapCueTouchStart(tsEv)

  expect(env.getRectReads(), 'bounds read once at capture start, not re-read at touchstart').toBe(1)
  expect(env.cue.holdBounds(), 'retained bounds cover original 28..72 (including y=62) despite shrink before touchstart').toEqual({ top: 28, height: 44 })

  // After 3s expiry, shield still covers original 28..72; lift + click cleans up completely
  await env.clock.advance(3_000)
  expect(env.cue.current()).toBeNull()
  expect(env.cue.shieldBounds(), 'shield covers original 28..72 through expiry').toEqual({ top: 28, height: 44 })
  env.handlers.onTapCueTouchEnd({ changedTouches: [{ identifier: 11 }] })
  env.handlers.onTapCueClick()
  expect(env.cue.hasPress()).toBe(false)
  expect(env.cue.holdBounds()).toBeNull()
  expect(env.cue.shieldBounds()).toBeNull()
  expect(env.clock.activeCount()).toBe(0)

  // 2. Touchstart-only path (no preceding pointerdown) also captures original 28..72 before onUserInput shrinks layout
  env.setRect({ top: 28, height: 44 })
  env.resetRectReads()
  env.cue.onEvent({ state: 'waiting', generation: ++gen, replaced: true })
  const tsOnly = env.fireCapture('touchstart', { target: env.cueEl, currentTarget: env.cueEl, changedTouches: [{ identifier: 12 }] })
  env.handlers.onTapCueTouchStart(tsOnly)
  expect(env.getRectReads(), 'touchstart-only path reads bounds once before onUserInput').toBe(1)
  expect(env.cue.holdBounds(), 'touchstart-only path preserves pre-shrink 28..72 bounds').toEqual({ top: 28, height: 44 })
  env.handlers.onTapCueTouchCancel({ changedTouches: [{ identifier: 12 }] })
  expect(env.cue.hasPress()).toBe(false)

  // 3. Start outside the cue never reads cue bounds while still calling onUserInput
  env.resetRectReads()
  const beforeInputs = env.getUserInputCalls()
  env.fireCapture('pointerdown', { pointerType: 'touch', pointerId: 13, target: env.outsideEl })
  env.fireCapture('touchstart', { target: env.outsideEl, changedTouches: [{ identifier: 13 }] })
  expect(env.getRectReads(), 'presses outside .tap-cue never read cue bounds').toBe(0)
  expect(env.getUserInputCalls()).toBe(beforeInputs + 2)
})

test('tap cue (round 66 blocking 1b): mouse/pen press captures pre-shrink bounds and cleans up via mousedown + lostpointercapture', async () => {
  // 1. Capture succeeds: pre-shrink bounds kept, mousedown does not double-own, lostpointercapture cleans up with no mouseup
  let gen = 1
  const ok = extractRoutePressEnv({
    initialRect: { top: 28, height: 44 },
    captureMode: 'ok',
    onUserInput: () => {
      if (ok.cue.current()?.kind === 'waiting') {
        ok.cue.onEvent({ state: 'cancelled', generation: ++gen, reason: 'input' })
        ok.setRect({ top: 28, height: 28 })
      }
    },
  })
  ok.cue.onEvent({ state: 'waiting', generation: gen, replaced: true })
  const pdOk = ok.fireCapture('pointerdown', { pointerType: 'mouse', pointerId: 7, target: ok.cueEl, currentTarget: ok.cueEl })
  ok.handlers.onTapCuePointerDown(pdOk)
  ok.handlers.onTapCueMouseDown({ currentTarget: ok.cueEl })
  expect(ok.getCapturedIds()).toEqual([7])
  expect(ok.getRectReads(), 'mouse pointerdown reads bounds once before onUserInput').toBe(1)
  expect(ok.cue.holdBounds(), 'mouse press retains pre-shrink 28..72 bounds').toEqual({ top: 28, height: 44 })
  await ok.clock.advance(3_000)
  expect(ok.cue.shieldBounds()).toEqual({ top: 28, height: 44 })
  // lostpointercapture is wired to onTapCuePointerCancel (no mouseup delivered)
  ok.handlers.onTapCuePointerCancel({ pointerType: 'mouse', pointerId: 7 })
  await ok.clock.advance(60_000)
  expect(ok.cue.hasPress(), 'lostpointercapture clears press even without mouseup').toBe(false)
  expect(ok.cue.holdBounds()).toBeNull()
  expect(ok.cue.shieldBounds()).toBeNull()
  expect(ok.clock.activeCount()).toBe(0)
})

test('tap cue (round 66 blocking 1c): throwing or absent setPointerCapture and legacy mousedown never acquire an unreleasable hold', async () => {
  // 1. setPointerCapture throws -> no hold acquired (dragging off with no blur cannot leak a shield after 63 s)
  const throwing = extractRoutePressEnv({ initialRect: { top: 28, height: 28 }, captureMode: 'throw' })
  throwing.cue.onEvent({ state: 'cancelled', generation: 1, reason: 'editor' })
  const pdThrow = throwing.fireCapture('pointerdown', { pointerType: 'mouse', pointerId: 8, target: throwing.cueEl, currentTarget: throwing.cueEl })
  throwing.handlers.onTapCuePointerDown(pdThrow)
  throwing.handlers.onTapCueMouseDown({ currentTarget: throwing.cueEl })
  await throwing.clock.advance(63_000)
  expect(throwing.cue.hasPress(), 'throwing setPointerCapture acquires no unreleasable press').toBe(false)
  expect(throwing.cue.holdBounds()).toBeNull()
  expect(throwing.cue.shieldBounds()).toBeNull()
  expect(throwing.clock.activeCount()).toBe(0)

  // 3. setPointerCapture absent -> no hold acquired
  const absent = extractRoutePressEnv({ initialRect: { top: 28, height: 28 }, captureMode: 'absent' })
  absent.cue.onEvent({ state: 'cancelled', generation: 1, reason: 'editor' })
  const pdAbsent = absent.fireCapture('pointerdown', { pointerType: 'mouse', pointerId: 9, target: absent.cueEl, currentTarget: absent.cueEl })
  absent.handlers.onTapCuePointerDown(pdAbsent)
  absent.handlers.onTapCueMouseDown({ currentTarget: absent.cueEl })
  await absent.clock.advance(63_000)
  expect(absent.cue.hasPress(), 'absent setPointerCapture acquires no unreleasable press').toBe(false)
  expect(absent.cue.holdBounds()).toBeNull()
  expect(absent.clock.activeCount()).toBe(0)

  // 4. Legacy PointerEvent-undefined mousedown -> focus prevention only, no unbalanced hold when mouseup happens outside
  const legacy = extractRoutePressEnv({ initialRect: { top: 28, height: 28 }, hasPointerEvent: false, captureMode: 'absent' })
  legacy.cue.onEvent({ state: 'cancelled', generation: 1, reason: 'editor' })
  legacy.fireCapture('mousedown', { target: legacy.cueEl, currentTarget: legacy.cueEl })
  legacy.handlers.onTapCueMouseDown({ currentTarget: legacy.cueEl })
  await legacy.clock.advance(63_000)
  expect(legacy.cue.hasPress(), 'legacy mousedown without PointerEvent acquires no unreleasable hold').toBe(false)
  expect(legacy.cue.holdBounds()).toBeNull()
  expect(legacy.clock.activeCount()).toBe(0)
})
