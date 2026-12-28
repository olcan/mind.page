import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  PUSH_TAP_TTL_MS,
  createNativePushController,
  type NativePushRequest,
  type PushTapBlockerReason,
  type PushTapCueState,
} from '../../src/native_push.js'
import type { KdfSessionKeys } from '../../src/kdf_session.js'
import { INPUT_EVENTS, writeMode } from '../../src/history_entries.js'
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

function extractRouteBlockerEnv() {
  const { script } = readRouteScriptAndTemplate()
  const start = script.indexOf('  function mindboxBlockerReason(): PushTapBlockerReason | null {')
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
  const env = {
    editorChangePending: false,
    mindboxComposing: false,
    editorText: '',
    boxValue: '' as string | null,
    win: {
      _mindboxDebounced: false,
      _mindboxApplied: '' as string | undefined,
      _launch_fragment_done: true,
    } as Record<string, unknown>,
    curState: { editorText: '', final: true } as { editorText?: string; final?: boolean } | null,
    sessionHistoryIndex: 0,
    editingItems: [] as number[],
    rawItems: [] as Array<{ editing?: boolean; composing?: boolean; remoteConflict?: boolean; pendingRemoteBase?: unknown }>,
    modalVisible: false,
    chooserPresent: false,
    pendingUnloadWork: false,
    saveTasksCount: 0,
    serverOpsInFlight: 0,
    pushProfileReadsInFlight: 0,
    deferredRemoteChanges: new Set<string>(),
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
    `
    const window = env.win
    const document = { getElementById: id => (id === SCROLLER_CHOOSER_ID && env.chooserPresent ? { id } : null) }
    const textArea = i => (i === -1 && env.boxValue !== null ? { value: env.boxValue } : null)
    const currentState = () => env.curState
    const _modal_visible = () => env.modalVisible
    const hasPendingUnloadWork = () => env.pendingUnloadWork
    const saveTasks = { count: () => env.saveTasksCount }
    const get = {
      get editorChangePending() { return env.editorChangePending },
      get mindboxComposing() { return env.mindboxComposing },
      get editorText() { return env.editorText },
      get sessionHistoryIndex() { return env.sessionHistoryIndex },
      get editingItems() { return env.editingItems },
      get serverOpsInFlight() { return env.serverOpsInFlight },
      get pushProfileReadsInFlight() { return env.pushProfileReadsInFlight },
      get deferredRemoteChanges() { return env.deferredRemoteChanges },
    }
    const { editorChangePending: _1 } = get
    with (get) {
      ${js}
      return {
        wiredProbe: () => ${wiredName}(),
        hasBackgroundBlocker: () => hasBackgroundBlocker(),
      }
    }
  `,
  ) as (
    e: typeof env,
    it: typeof env.rawItems,
    rm: typeof removeZWSP,
    chooserId: string,
  ) => {
    wiredProbe: () => PushTapBlockerReason | null
    hasBackgroundBlocker: () => boolean
  }

  const fns = factory(env, itemsProxy, removeZWSP, SCROLLER_CHOOSER_ID)
  return {
    env,
    wiredName,
    ...fns,
    resetScans: () => { itemScanCount = 0 },
    getScans: () => itemScanCount,
  }
}


test('tap cue (point 2): route tap check derives mindbox/editor/dialog directly without rescanning and keeps background blocker truth value', () => {
  const r = extractRouteBlockerEnv()
  expect(r.wiredName).toBe('tapBlockerReason')

  const reset = () => {
    r.env.editorChangePending = false
    r.env.mindboxComposing = false
    r.env.win._mindboxDebounced = false
    r.env.win._launch_fragment_done = true
    r.env.editorText = ''
    r.env.boxValue = ''
    r.env.win._mindboxApplied = ''
    r.env.curState = { editorText: '', final: true }
    r.env.sessionHistoryIndex = 0
    r.env.editingItems = []
    r.env.rawItems = [{}]
    r.env.modalVisible = false
    r.env.chooserPresent = false
  }

  // 1. Quiet / settled final search -> null with 1 scan
  reset()
  r.env.editorText = '#done'
  r.env.boxValue = '#done'
  r.env.win._mindboxApplied = '#done'
  r.env.curState = { editorText: '#done', final: true }
  r.resetScans()
  expect(r.wiredProbe()).toBeNull()
  expect(r.getScans(), 'single items.some scan when unblocked').toBe(1)

  // 2. MindBox variants -> exact fixed reason with 0 item scans (precedence preserved over later MindBox checks, editor and dialog)
  const mindboxCases: Array<[string, () => void, PushTapBlockerReason]> = [
    // Pending flags win first, even with empty box and even when mismatch/launch/history/editor/dialog also hold
    ['pending debounce (empty box)', () => { r.env.editorChangePending = true }, 'mindbox'],
    [
      'pending debounce beats mismatch & launch',
      () => {
        r.env.editorChangePending = true
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#a'
        r.env.boxValue = '#b'
        r.env.win._mindboxApplied = '#c'
        r.env.curState = { editorText: '#d', final: false }
      },
      'mindbox',
    ],
    ['debounced flag (empty box)', () => { r.env.win._mindboxDebounced = true }, 'mindbox'],
    [
      'debounced flag beats mismatch & launch',
      () => {
        r.env.win._mindboxDebounced = true
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#a'
        r.env.boxValue = '#b'
      },
      'mindbox',
    ],
    ['composition (empty box)', () => { r.env.mindboxComposing = true }, 'mindbox'],
    [
      'composition beats mismatch & launch',
      () => {
        r.env.mindboxComposing = true
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#a'
        r.env.win._mindboxApplied = '#b'
      },
      'mindbox',
    ],
    // Mismatch before launch: different nonempty textarea or string _mindboxApplied
    [
      'different nonempty textarea beats launch',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#a'
        r.env.boxValue = '#b'
        r.env.win._mindboxApplied = '#a'
        r.env.curState = { editorText: '#a', final: true }
      },
      'mindbox_mismatch',
    ],
    [
      'space-only nonempty textarea vs empty live text',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = ''
        r.env.boxValue = ' '
        r.env.win._mindboxApplied = ''
      },
      'mindbox_mismatch',
    ],
    [
      'different string _mindboxApplied beats launch',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#a'
        r.env.boxValue = '#a'
        r.env.win._mindboxApplied = '#b'
        r.env.curState = { editorText: '#a', final: true }
      },
      'mindbox_mismatch',
    ],
    [
      'empty live/box vs nonempty string _mindboxApplied',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = ''
        r.env.boxValue = ''
        r.env.win._mindboxApplied = '#stale'
      },
      'mindbox_mismatch',
    ],
    // Startup / unfinished launch with live or box text present (even spaces)
    [
      'pre-launch nonempty matching everywhere',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#retained'
        r.env.boxValue = '#retained'
        r.env.win._mindboxApplied = '#retained'
        r.env.curState = { editorText: '#retained', final: true }
      },
      'mindbox_launch',
    ],
    [
      'pre-launch spaces only',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = '   '
        r.env.boxValue = '   '
        r.env.win._mindboxApplied = '   '
        r.env.curState = { editorText: '   ', final: true }
      },
      'mindbox_launch',
    ],
    [
      'pre-launch empty textarea falls through box check to launch when live text present',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = ' '
        r.env.boxValue = ''
        r.env.win._mindboxApplied = ' '
      },
      'mindbox_launch',
    ],
    [
      'pre-launch undefined flag with live text',
      () => {
        r.env.win._launch_fragment_done = undefined
        r.env.editorText = '#target'
        r.env.boxValue = '#target'
        r.env.win._mindboxApplied = '#target'
      },
      'mindbox_launch',
    ],
    // After launch: live text differs from history (including live empty box)
    [
      'after launch live differs from final history',
      () => {
        r.env.editorText = '#a'
        r.env.boxValue = '#a'
        r.env.win._mindboxApplied = '#a'
        r.env.curState = { editorText: '#b', final: true }
      },
      'mindbox_mismatch',
    ],
    [
      'after launch live empty box differs from nonempty history',
      () => {
        r.env.editorText = ''
        r.env.boxValue = ''
        r.env.win._mindboxApplied = ''
        r.env.curState = { editorText: '#old', final: true }
      },
      'mindbox_mismatch',
    ],
    [
      'after launch live nonempty vs missing history state',
      () => {
        r.env.editorText = '#a'
        r.env.boxValue = '#a'
        r.env.win._mindboxApplied = '#a'
        r.env.curState = null
      },
      'mindbox_mismatch',
    ],
    [
      'after launch live whitespace differs from empty history',
      () => {
        r.env.editorText = ' '
        r.env.boxValue = ' '
        r.env.win._mindboxApplied = ' '
        r.env.curState = { editorText: '', final: true }
      },
      'mindbox_mismatch',
    ],
    // Settled matching nonblank text with final !== true (false or absent)
    [
      'settled matching nonblank text with final false',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = '#target'
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target', final: false }
      },
      'mindbox_text',
    ],
    [
      'settled matching nonblank text with absent final',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = '#target'
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target' }
      },
      'mindbox_text',
    ],
    [
      'empty textarea falls through to settled nonfinal text',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = ''
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target', final: false }
      },
      'mindbox_text',
    ],
    [
      'absent textarea defaults to live text and hits settled nonfinal text',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = null
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target', final: false }
      },
      'mindbox_text',
    ],
    // Active recall blocks even on a settled matching final entry, while still yielding to earlier conditions
    [
      'active recall on settled final entry',
      () => {
        r.env.editorText = '#recalled'
        r.env.boxValue = '#recalled'
        r.env.win._mindboxApplied = '#recalled'
        r.env.curState = { editorText: '#recalled', final: true }
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_text',
    ],
    [
      'pending flag beats active recall on final entry',
      () => {
        r.env.editorChangePending = true
        r.env.editorText = '#recalled'
        r.env.boxValue = '#recalled'
        r.env.win._mindboxApplied = '#recalled'
        r.env.curState = { editorText: '#recalled', final: true }
        r.env.sessionHistoryIndex = 1
      },
      'mindbox',
    ],
    [
      'box mismatch beats active recall on final entry',
      () => {
        r.env.editorText = '#recalled'
        r.env.boxValue = '#other'
        r.env.win._mindboxApplied = '#recalled'
        r.env.curState = { editorText: '#recalled', final: true }
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_mismatch',
    ],
    [
      'pre-launch text beats active recall',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = '#recalled'
        r.env.boxValue = '#recalled'
        r.env.win._mindboxApplied = '#recalled'
        r.env.curState = { editorText: '#recalled', final: true }
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_launch',
    ],
    [
      'history mismatch beats active recall on final entry',
      () => {
        r.env.editorText = '#recalled'
        r.env.boxValue = '#recalled'
        r.env.win._mindboxApplied = '#recalled'
        r.env.curState = { editorText: '#stale', final: true }
        r.env.sessionHistoryIndex = 1
      },
      'mindbox_mismatch',
    ],
  ]
  for (const [label, setup, want] of mindboxCases) {
    reset()
    r.env.rawItems = [{ editing: true }]
    r.env.modalVisible = true
    setup()
    r.resetScans()
    expect(r.wiredProbe(), `mindbox (${label})`).toBe(want)
    expect(r.getScans(), `mindbox (${label}) short-circuits without scanning items`).toBe(0)
  }

  // 2b. MindBox pass-through cases -> null (1 scan), including empty launch over retained history, zero-width, empty/absent box, spaces after launch
  const passCases: Array<[string, () => void]> = [
    [
      'empty launch skips retained final history',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.curState = { editorText: '#retained', final: true }
      },
    ],
    [
      'empty launch skips retained nonfinal history',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.curState = { editorText: '#retained', final: false }
      },
    ],
    [
      'empty launch with absent textarea skips retained history',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.boxValue = null
        r.env.curState = { editorText: '#retained', final: true }
      },
    ],
    [
      'zero-width-only text during launch counts as empty',
      () => {
        r.env.win._launch_fragment_done = false
        r.env.editorText = '\u200B'
        r.env.boxValue = '\u200B'
        r.env.win._mindboxApplied = '\u200B'
        r.env.curState = { editorText: '#retained', final: true }
      },
    ],
    [
      'same settled target after launch with final true passes',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = '#target'
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target', final: true }
      },
    ],
    [
      'empty textarea differs from live text alone and falls through on final entry',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = ''
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target', final: true }
      },
    ],
    [
      'absent textarea defaults to live text on final entry',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = null
        r.env.win._mindboxApplied = '#target'
        r.env.curState = { editorText: '#target', final: true }
      },
    ],
    [
      'non-string _mindboxApplied is ignored',
      () => {
        r.env.editorText = '#target'
        r.env.boxValue = '#target'
        r.env.win._mindboxApplied = undefined
        r.env.curState = { editorText: '#target', final: true }
      },
    ],
    [
      'zero-width spaces stripped on every comparison',
      () => {
        r.env.editorText = '#target\u200B'
        r.env.boxValue = '\u200B#target'
        r.env.win._mindboxApplied = '#tar\u200Bget'
        r.env.curState = { editorText: '#target\u200B', final: true }
      },
    ],
    [
      'matching whitespace alone passes after launch even when final is false',
      () => {
        r.env.editorText = '   '
        r.env.boxValue = '   '
        r.env.win._mindboxApplied = '   '
        r.env.curState = { editorText: '   ', final: false }
      },
    ],
    [
      'matching whitespace with zero-width space passes after launch with absent final',
      () => {
        r.env.editorText = ' \u200B '
        r.env.boxValue = '  '
        r.env.win._mindboxApplied = '  '
        r.env.curState = { editorText: '  ' }
      },
    ],
    [
      'matching empty text passes after launch with absent history',
      () => {
        r.env.curState = null
      },
    ],
  ]
  for (const [label, setup] of passCases) {
    reset()
    setup()
    r.resetScans()
    expect(r.wiredProbe(), `pass (${label})`).toBeNull()
    expect(r.getScans(), `pass (${label}) falls through to single item scan`).toBe(1)
  }

  // 2c. Empty launch falls through on null to editor and dialog checks even during launch
  reset()
  r.env.win._launch_fragment_done = false
  r.env.curState = { editorText: '#retained', final: true }
  r.env.rawItems = [{ editing: true }]
  r.env.modalVisible = true
  r.resetScans()
  expect(r.wiredProbe(), 'empty launch falls through to editor').toBe('editor')
  expect(r.getScans()).toBe(1)

  reset()
  r.env.win._launch_fragment_done = false
  r.env.curState = { editorText: '#retained', final: true }
  r.env.modalVisible = true
  r.resetScans()
  expect(r.wiredProbe(), 'empty launch falls through to dialog').toBe('dialog')
  expect(r.getScans()).toBe(1)

  // 3. Editor open variants -> 'editor' with 0 or 1 scan (never rescans)
  for (const [label, setup, expectedScans] of [
    ['editingItems non-empty', () => { r.env.editingItems = [0]; r.env.rawItems = [{}] }, 0],
    ['item.editing', () => { r.env.editingItems = []; r.env.rawItems = [{ editing: true }] }, 1],
    ['item.composing', () => { r.env.editingItems = []; r.env.rawItems = [{ composing: true }] }, 1],
  ] as const) {
    reset()
    r.env.modalVisible = true // editor beats dialog in existing predicate order
    setup()
    r.resetScans()
    expect(r.wiredProbe(), `editor (${label})`).toBe('editor')
    expect(r.getScans(), `editor (${label}) never rescans items`).toBe(expectedScans)
  }

  // 4. Dialog open variants -> 'dialog' with 1 scan
  for (const [label, modalVis, chooser] of [
    ['modal visible', true, false],
    ['scroller chooser', false, true],
  ] as const) {
    reset()
    r.env.modalVisible = modalVis
    r.env.chooserPresent = chooser
    r.resetScans()
    expect(r.wiredProbe(), `dialog (${label})`).toBe('dialog')
    expect(r.getScans(), `dialog (${label}) scans items once`).toBe(1)
  }

  // 5. hasBackgroundBlocker truth value stays untouched
  reset()
  expect(r.hasBackgroundBlocker()).toBe(false)
  r.env.saveTasksCount = 1
  expect(r.hasBackgroundBlocker()).toBe(true)
  r.env.saveTasksCount = 0
  r.env.rawItems = [{ remoteConflict: true }]
  expect(r.hasBackgroundBlocker()).toBe(true)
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


test('tap cue (point 3 recall): active recall over draft D pushed final by Ctrl+Alt+Up blocks jump with settled-text wording so Next still retrieves D', async () => {
  const { script } = readRouteScriptAndTemplate()
  const sliceBlock = (fromAnchor: string, toAnchor: string, label: string) => {
    const s = script.indexOf(fromAnchor)
    const e = script.indexOf(toAnchor, s)
    if (s < 0 || e < 0) throw new Error(`${label} not found in src/routes/index.svelte`)
    return script.slice(s, e)
  }

  const scrollTs = sliceBlock(
    '  function scrollToTopWithHistory({',
    '  // clear the MindBox and scroll to the header as ONE history step',
    'scrollToTopWithHistory',
  )
  const recordTs = sliceBlock(
    '  function recordSessionHistory(text: string, replaceFrom?: string) {',
    '  // invoke a MindBox listener hook',
    'recordSessionHistory',
  )
  const blockerTs = sliceBlock(
    '  function mindboxBlockerReason(): PushTapBlockerReason | null {',
    '  function isBgStoreVisibleOnOwner(',
    'mindboxBlockerReason/tapBlockerReason',
  )
  const navTs = sliceBlock(
    '  function onPrevItem(inc = -1) {',
    '  let lastScrollTime = 0',
    'onPrevItem/onNextItem',
  )
  const js = ts.transpileModule([scrollTs, recordTs, blockerTs, navTs].join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  type HistEntry = { editorText: string; final: boolean; scrollPosition?: number; scrollBase?: number; scrolledToTop?: boolean }
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }

  let itemScanCount = 0
  const rawItems: Array<{ editing?: boolean; composing?: boolean }> = [{}]
  const itemsProxy = new Proxy(rawItems, {
    get(_target, prop) {
      if (prop === 'some') {
        return (fn: (item: (typeof rawItems)[number], idx: number, arr: typeof rawItems) => boolean) => {
          itemScanCount++
          return rawItems.some(fn)
        }
      }
      return Reflect.get(rawItems, prop)
    },
  })

  const historyStack: HistEntry[] = [{ editorText: '', final: true, scrollPosition: 100 }]
  let historyIndex = 0
  const box = { value: '', selectionStart: 0, selectionEnd: 0, focused: true, focus() { this.focused = true }, blur() { this.focused = false } }
  const scroller = { scrollTop: 100, scrollHeight: 2000, clientHeight: 700 }
  const win: Record<string, unknown> = {
    _mindboxDebounced: false,
    _mindboxApplied: '',
    _launch_fragment_done: true,
  }

  const factory = new Function(
    'items',
    'removeZWSP',
    'SCROLLER_CHOOSER_ID',
    'writeMode',
    'historyStack',
    'getHistIdx',
    'setHistIdx',
    'box',
    'scroller',
    'win',
    `
    const window = win
    const document = {
      get activeElement() { return box.focused ? box : null },
      getElementById: () => null,
    }
    const _ = { cloneDeep: v => structuredClone(v) }
    const headerdiv = {}
    let editorText = ''
    let editorChangePending = false
    let mindboxComposing = false
    let editingItems = []
    let focusedItem = -1
    let hideIndex = 0
    let sessionHistory = []
    let sessionHistoryIndex = 0
    let lastEditorChangeTime = Infinity
    let explicitScrollQuery = null
    let forceNewStateOnEditorChange = false
    let finalizeStateOnEditorChange = false
    let replaceStateOnEditorChange = false
    let headerScrolled = true
    const textArea = i => (i === -1 ? box : null)
    const _modal_visible = () => false
    const hasPendingUnloadWork = () => false
    const saveTasks = { count: () => 0 }
    const serverOpsInFlight = 0
    const pushProfileReadsInFlight = 0
    const deferredRemoteChanges = new Set()
    const pageTop = () => 100
    const scrolledToTop = () => scroller.scrollTop <= pageTop()
    const scrollTo = top => { scroller.scrollTop = top }
    const noteReaderScroll = () => {}
    const forgetMindboxRestore = () => {}
    const historyOffEntry = () => false
    const launchKeeps = () => false
    const scrollStamp = pos => ({ scrollPosition: pos, scrollBase: pageTop() })
    const updatedEntry = (base, patch) => ({ ...base, ...patch })
    const currentState = () => historyStack[getHistIdx()]
    const replaceState = next => { historyStack[getHistIdx()] = structuredClone(next) }
    const pushState = next => {
      const nextIdx = getHistIdx() + 1
      historyStack.length = nextIdx
      historyStack.push(structuredClone(next))
      setHistIdx(nextIdx)
    }
    const updateState = patch => replaceState(updatedEntry(currentState(), patch))
    const tick = () => Promise.resolve()
    const editItem = () => {}
    let nextChangeUser = true
    function onEditorChange(text) {
      editorText = text
      box.value = text
      if (text != sessionHistory[sessionHistoryIndex]) {
        recordSessionHistory(text)
      }
      window['_mindboxDebounced'] = false
      window['_mindboxApplied'] = text
      const shown = currentState()
      const mode = writeMode({
        user: nextChangeUser,
        launch: false,
        force: forceNewStateOnEditorChange,
        replace: replaceStateOnEditorChange,
        same: text === shown?.editorText,
        final: !!shown?.final,
        first: false,
        unknown: false,
        fragment: false,
      })
      const next = { editorText: text, final: finalizeStateOnEditorChange, scrollPosition: scroller.scrollTop }
      if (mode === 'push') pushState(next)
      else if (mode === 'replace') replaceState(next)
      else if (mode === 'update') replaceState({ ...next, final: !!shown?.final })
      forceNewStateOnEditorChange = false
      finalizeStateOnEditorChange = false
      replaceStateOnEditorChange = false
    }
    ${js}
    function submitSubmission(text) {
      sessionHistoryIndex = 0
      const trimmed = text.trim()
      if (sessionHistory[0] != trimmed) {
        if (sessionHistory.length === 0) sessionHistory = [trimmed]
        else sessionHistory[0] = trimmed
      }
      if (sessionHistory[0].trim() && (sessionHistory.length === 1 || sessionHistory[0] != sessionHistory[1])) {
        sessionHistory.unshift(sessionHistory[0])
      }
    }
    function selectTargetQuery(query) {
      box.blur()
      forceNewStateOnEditorChange = true
      finalizeStateOnEditorChange = true
      nextChangeUser = true
      onEditorChange(query)
      return true
    }
    function goBack() {
      const idx = getHistIdx()
      if (idx <= 0) return false
      setHistIdx(idx - 1)
      nextChangeUser = false
      onEditorChange(historyStack[idx - 1].editorText)
      nextChangeUser = true
      return true
    }
    return {
      submitSubmission,
      typeDraft: text => { nextChangeUser = true; onEditorChange(text) },
      onPrevItem: () => { nextChangeUser = true; onPrevItem() },
      onNextItem: () => { nextChangeUser = true; onNextItem() },
      scrollToTopWithHistory: () => scrollToTopWithHistory(),
      tapBlockerReason: () => tapBlockerReason(),
      selectTargetQuery,
      goBack,
      snap: () => ({
        editorText,
        boxValue: box.value,
        applied: window['_mindboxApplied'],
        curState: structuredClone(currentState()),
        historyIndex: getHistIdx(),
        sessionHistory: [...sessionHistory],
        sessionHistoryIndex,
      }),
    }
  `,
  ) as (...args: unknown[]) => {
    submitSubmission: (text: string) => void
    typeDraft: (text: string) => void
    onPrevItem: () => void
    onNextItem: () => void
    scrollToTopWithHistory: () => boolean
    tapBlockerReason: () => PushTapBlockerReason | null
    selectTargetQuery: (query: string) => boolean
    goBack: () => boolean
    snap: () => {
      editorText: string
      boxValue: string
      applied: unknown
      curState: HistEntry
      historyIndex: number
      sessionHistory: string[]
      sessionHistoryIndex: number
    }
  }

  const replay = factory(
    itemsProxy,
    removeZWSP,
    SCROLLER_CHOOSER_ID,
    writeMode,
    historyStack,
    () => historyIndex,
    (n: number) => { historyIndex = n },
    box,
    scroller,
    win,
  )

  const R = '#recalled'
  const D = 'unsaved recall draft'
  const T = '#alert_target'
  const TAP1_ID = '00000000-0000-4000-8000-000000000051'
  const TAP2_ID = '00000000-0000-4000-8000-000000000052'
  const ENROLL_ID = '00000000-0000-4000-8000-000000000001'
  const BG_ID = '00000000-0000-4000-8000-000000000053'

  // 1. Previous submission R, then type draft D -> recall is [D, R] at index 0
  replay.submitSubmission(R)
  replay.typeDraft(D)
  expect(replay.snap().sessionHistory).toEqual([D, R])
  expect(replay.snap().sessionHistoryIndex).toBe(0)

  // 2. Press Cmd+Up at start of MindBox -> recall R over D ([D, R] at index 1, nonfinal entry)
  replay.onPrevItem()
  await flushMicrotasks()
  expect(replay.snap().editorText).toBe(R)
  expect(replay.snap().curState.final).toBe(false)
  expect(replay.snap().sessionHistory).toEqual([D, R])
  expect(replay.snap().sessionHistoryIndex).toBe(1)

  // 3. Scroll down and press Ctrl+Alt+Up -> pushes a FINAL copy at the top while recall stays [D, R] at index 1
  scroller.scrollTop = 420
  expect(replay.scrollToTopWithHistory(), 'Ctrl+Alt+Up scrolls to top and pushes final copy').toBe(true)
  const beforeTap = replay.snap()
  expect(beforeTap.editorText).toBe(R)
  expect(beforeTap.boxValue).toBe(R)
  expect(beforeTap.applied).toBe(R)
  expect(beforeTap.curState.editorText).toBe(R)
  expect(beforeTap.curState.final).toBe(true)
  expect(beforeTap.curState.scrolledToTop).toBe(true)
  expect(beforeTap.sessionHistory).toEqual([D, R])
  expect(beforeTap.sessionHistoryIndex).toBe(1)

  // Wire real createNativePushController with extracted tapBlockerReason and selectItem
  const clock = createClock(1_800_000_010_000)
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), 'AES-GCM', false, ['encrypt', 'decrypt'])
  const kdfKeys: KdfSessionKeys = { uid: OWNER, salt: 'test-salt', key, v0Secret: 'v0' }
  const docObj = { tag: 'doc-recall' }
  const userObj = { uid: OWNER }
  const authObj = { currentUser: userObj }
  const cueEvents: PushTapCueState[] = []
  let serverChecks = 0
  let claimCalls = 0
  let bgTakes = 0
  const selectedIds: string[] = []
  let pageHidden = false
  let pendingTapId = TAP1_ID
  const bridge = Object.freeze({
    version: 2 as const,
    handler: {
      postMessage: (req: NativePushRequest) => {
        if (req.op === 'takeTap') {
          const nowMs = clock.now()
          return Promise.resolve({
            tap: {
              tapId: pendingTapId,
              id: 'todo-target',
              enrollmentId: ENROLL_ID,
              tappedAtMs: nowMs,
              expiresAtMs: nowMs + PUSH_TAP_TTL_MS,
            },
          })
        }
        if (req.op === 'claimTap') {
          claimCalls++
          return Promise.resolve({ claimed: true })
        }
        if (req.op === 'takeBackgroundTarget') {
          bgTakes++
          return Promise.resolve({ id: 'todo-target' })
        }
        return Promise.resolve({ error: 'denied' })
      },
    },
  })
  const ctrl = createNativePushController({
    ownerUid: OWNER,
    now: clock.now,
    monoNow: clock.now,
    setTimer: clock.setTimer,
    clearTimer: id => clock.clearTimer(id as number | undefined),
    document: () => docObj,
    bridge: () => bridge,
    auth: () => authObj,
    authStateReceived: () => true,
    confirmedUid: () => OWNER,
    actingUid: () => OWNER,
    signedIn: () => true,
    isWritablePersonal: () => true,
    pageReady: () => true,
    inBlockedLifecycle: () => false,
    inSignOutOrDeparture: () => false,
    kdfEnabled: () => true,
    kdfGeneration: () => 1,
    kdfCurrent: () => kdfKeys,
    profileStore: {
      readServer: () => Promise.resolve({ exists: false, data: undefined, fromCache: false, hasPendingWrites: false }),
      runTransaction: () => Promise.reject(new Error('unused')),
      deleteSentinel: () => null,
    },
    notebookReady: () => true,
    launchDone: () => win._launch_fragment_done === true,
    serverConfirmed: () => true,
    serverCurrent: () => true,
    pageVisible: () => !pageHidden,
    pageHidden: () => pageHidden,
    online: () => true,
    syncActive: () => true,
    serverCheck: () => {
      serverChecks++
      return Promise.resolve(true)
    },
    hasDraftOrEditorOrModal: () => replay.tapBlockerReason(),
    hasBackgroundBlocker: () => false,
    resolveTapTarget: id => ({ kind: 'ready', localId: `local-${id}` }),
    selectTapTarget: localId => {
      selectedIds.push(localId)
      return replay.selectTargetQuery(T)
    },
    onTapCue: ev => cueEvents.push(ev),
    watchItemDoc: () => () => {},
  })

  // 4. Alert tap arrives for different item T; without recall veto, jump + Back turns [D, R]@1 -> [T, R]@0 -> [R, R]@0
  itemScanCount = 0
  ctrl.onPushTapEvent()
  await flushMicrotasks()
  const afterTapSnap = replay.snap()
  const jumped = afterTapSnap.historyIndex > beforeTap.historyIndex
  if (jumped) replay.goBack()
  const afterBackSnap = replay.snap()

  // 5. Press Next (Cmd+Down): must still retrieve draft D
  replay.onNextItem()
  await flushMicrotasks()
  const afterNext = replay.snap()
  expect(
    afterNext.editorText,
    `Next must still retrieve draft D (jumped=${jumped}, afterTap=${JSON.stringify(afterTapSnap.sessionHistory)}@${afterTapSnap.sessionHistoryIndex}, afterBack=${JSON.stringify(afterBackSnap.sessionHistory)}@${afterBackSnap.sessionHistoryIndex}, claims=${claimCalls}, selected=${JSON.stringify(selectedIds)})`,
  ).toBe(D)
  expect(afterNext.boxValue).toBe(D)
  expect(afterNext.applied).toBe(D)
  expect(afterNext.sessionHistory).toEqual([D, R])
  expect(afterNext.sessionHistoryIndex).toBe(0)
  expect(afterTapSnap.historyIndex, 'cancelled jump never pushed a history entry').toBe(beforeTap.historyIndex)
  expect([serverChecks, claimCalls, selectedIds.length, itemScanCount]).toEqual([0, 0, 0, 0])
  expect(cueEvents.map(ev => (ev.state === 'cancelled' ? { state: ev.state, reason: ev.reason } : { state: ev.state }))).toEqual([
    { state: 'cancelled', reason: 'mindbox_text' },
  ])
  const lastCue = cueEvents[0]
  expect(lastCue.state === 'cancelled' ? formatTapCueText(lastCue) : '').toBe('Alert jump cancelled · To keep MindBox text')

  // 6. Background refresh stays strict when active recall holds on a settled final entry
  replay.onPrevItem()
  await flushMicrotasks()
  scroller.scrollTop = 420
  expect(replay.scrollToTopWithHistory()).toBe(true)
  expect(replay.snap().curState.final).toBe(true)
  expect(replay.snap().sessionHistoryIndex).toBe(1)
  pageHidden = true
  itemScanCount = 0
  const bgRes = await ctrl.runBackgroundRefresh(BG_ID, { expiresAtMs: clock.now() + 3_000, budgetMs: 3_000 }, 0)
  pageHidden = false
  expect(bgRes.outcome, 'background refresh skips when active recall holds on final entry').toBe('skip')
  expect([bgTakes, itemScanCount]).toEqual([0, 0])

  // 7. Control: once user leaves recall and settles on a final target (index 0), a fresh alert tap opens T
  replay.selectTargetQuery('#settled_other')
  expect(replay.snap().sessionHistoryIndex).toBe(0)
  expect(replay.snap().curState.final).toBe(true)
  pendingTapId = TAP2_ID
  ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect([serverChecks, claimCalls, selectedIds]).toEqual([1, 1, ['local-todo-target']])
  expect(replay.snap().editorText).toBe(T)
})
