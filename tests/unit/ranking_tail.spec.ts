import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import _ from 'lodash'
import { preserveExpandedHideIndex } from '../../src/hide_index.js'
import { comparePinTerm } from '../../src/pin_sort.js'
import { layoutItems, type LayoutConfig } from '../../src/layout.js'
import { createTargetDepartureState, resetTargetDeparture, type TargetDepartureState } from '../../src/target_departure.js'

// the REAL ranking step of onEditorChange (index.svelte, extracted by its first and last lines): the dummy
// item pushed to mark where the "tail" starts (the items ranked by time alone), the sort, and the check
// that the items from the tail on are ordered by time. The dummy must carry every attribute the comparator
// reads: without `running` its comparison with a running item skipped that criterion (a number minus
// undefined is NaN), so the dummy ranked above a running item and below the items a running item ranks
// above, and its place depended on which items the sort happened to compare it with (the console line the
// owner reported on 2026-11-16 at the scroll shortcut, whose Back re-ranks the query)
const source = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
const step = source.match(
  /\n {6}items\.push\(\{\n {8}dotted: false,\n[\s\S]*?\n {8}console\.error\('items are not ordered by time above tail index', tailIndex\)\n/,
)?.[0]
if (!step) throw new Error('the ranking step (the dummy through the tail check) not found in index.svelte')
// the step's free variables, in the order `rank` supplies them
const FREE = [
  'items',
  'now',
  'text',
  'context',
  'listing',
  '_',
  'console',
  'lastRankedQuery',
  'regroupTimeRowsPending',
  'comparePinTerm',
  'targetDeparture',
  'resetTargetDeparture',
]

const QUERY = '#t'
const NOW = 1_800_000_000_000
const HOUR = 3600 * 1000

// an item's ranking state, what the comparator and needs_prominence read, with the values the app holds
// (read off a lane's page under a query naming an item): here for an item the query does not concern
const item = (id: string, time: number, state: object = {}) => ({
  id,
  time,
  dotted: false,
  dotTerm: '',
  pinned: false,
  pinTerm: '',
  pinnedMatch: false,
  pinnedMatchTerm: '',
  log: false,
  uniqueLabel: '',
  target: false,
  target_context: false,
  editing: false,
  editingPromoted: false,
  running: 0, // a count (the _Item setter adds one per holder)
  acting: '',
  hasError: false,
  failedTests: false,
  previewable: false,
  pushable: false,
  target_nesting: -Infinity,
  target_prefix_nesting: -Infinity,
  firstTagMatch: false,
  tagMatches: 0,
  labelMatch: false,
  prefixMatch: false,
  matching: false,
  aboveFold: false,
  matchingTerms: [],
  matchingTermsSecondary: [],
  missingTags: [],
  danglingTags: [],
  ...state,
})
// the item the query names, an older item marked running (keeps its own time, 2026-12-13)
// and two items the query ranks by their depth under the named item, the deeper one the newer
const matching = { tagMatches: 1, prefixMatch: true, matchingTerms: [QUERY] }
const naming = { target: true, uniqueLabel: QUERY, target_nesting: 0, firstTagMatch: true, labelMatch: true }
const named = () => item('named', NOW + 2, { ...matching, ...naming })
const running = () => item('running', NOW - 3 * HOUR - 1000, { running: 1 })
const child = () => item('child', NOW - 48 * HOUR, { ...matching, uniqueLabel: QUERY + '/a', target_nesting: -1 })
const grandchild = () =>
  item('grandchild', NOW - 24 * HOUR, { ...matching, uniqueLabel: QUERY + '/a/b', target_nesting: -2 })

type RankOptions = { text?: string; lastRankedQuery?: string | null; context?: string[]; listing?: string[]; targetDeparture?: TargetDepartureState }

// runs the step over `items` (ranked in place) and returns the index its tail starts at, the next
// lastRankedQuery, what it logged, and the two things it made: the dummy (as pushed) and the comparator
function rank(
  items: any[],
  {
    text = QUERY,
    lastRankedQuery = text,
    context = text == '#log' ? [] : [text],
    listing = text == '#log' ? [] : [text],
    targetDeparture = createTargetDepartureState(),
  }: RankOptions = {},
) {
  const made: { dummy?: any; compare?: (a: any, b: any) => number } = {}
  const errors: string[] = []
  const log = { error: (...args: unknown[]) => void errors.push(args.join(' ')) }
  items.push = (dummy: any) => Array.prototype.push.call(items, (made.dummy = dummy))
  items.sort = (compare: any) => Array.prototype.sort.call(items, (made.compare = compare))
  const run = new Function(...FREE, `${step}\nreturn { tailIndex, lastRankedQuery }`)
  const { tailIndex, lastRankedQuery: nextRankedQuery } = run(
    items,
    NOW,
    text,
    context,
    listing,
    _,
    log,
    lastRankedQuery,
    false,
    comparePinTerm,
    targetDeparture,
    resetTargetDeparture,
  )
  return {
    tailIndex,
    lastRankedQuery: nextRankedQuery as string,
    errors,
    dummy: made.dummy,
    compare: made.compare!,
    targetDeparture,
  }
}

test('a running item ranks by its own time in the tail with no comparator rank of its own', () => {
  const { dummy, compare } = rank([running()])
  expect(compare(item('newer by time', NOW - HOUR), running()), 'below a newer item ranked by time').toBeLessThan(0)
  expect(compare(running(), item('older by time', NOW - 4 * HOUR)), 'above an older item ranked by time').toBeLessThan(0)
  expect(compare(dummy, running()), 'below the tail dummy (time now + 1000)').toBeLessThan(0)
  expect([compare(child(), running()), compare(child(), dummy)].map(Math.sign), 'below query-ranked children, no cycle').toEqual([
    -1,
    -1,
  ])
})

test('the tail starts after the items the query ranks while an older item is running', () => {
  // fourteen pinned items, the named item, the two ranked children, then the time tail with the
  // running item at its own older time (between by time 2 and by time 3)
  const pin = (i: number) => ({ pinned: true, pinTerm: `#_pin/${10 + i}` })
  const pinned = _.times(14, i => item(`pinned ${i}`, NOW - 1000 * HOUR, pin(i)))
  const byTime = _.times(46, i => item(`by time ${i}`, NOW - (i + 1) * HOUR))
  const items = [...pinned, named(), running(), child(), grandchild(), ...byTime]
  const expected = [...pinned, named(), child(), grandchild(), ...byTime.slice(0, 3), running(), ...byTime.slice(3)].map(
    it => it.id,
  )
  const { tailIndex, errors } = rank(items)
  const ranked = items.map(it => it.id)
  expect(errors).toEqual([])
  expect(ranked, 'query-ranked children precede the time tail, where the running item keeps its own time').toEqual(
    expected,
  )
  expect([tailIndex, items[tailIndex].id, items[tailIndex + 3].id]).toEqual([17, 'by time 0', 'running'])
})

test('an edited log item stays in place while the ranked query is unchanged', () => {
  const MID_TIME = NOW - 10 * HOUR
  // under #log: by time among the log items, below an edited non-log item
  const editedNonLog = item('edited-non-log', NOW, { editing: true })
  const newLog = item('new-log', NOW - HOUR, { log: true })
  const editedLog = item('edited-log', MID_TIME, { log: true, editing: true })
  const oldLog = item('old-log', NOW - 20 * HOUR, { log: true })
  const atLogItems = [oldLog, editedLog, newLog, editedNonLog]
  const atLog = rank(atLogItems, { text: '#log', lastRankedQuery: '#log' })
  expect(atLog.errors).toEqual([])
  expect(atLogItems.map(i => i.id)).toEqual(['edited-non-log', 'new-log', 'edited-log', 'old-log'])
  expect([editedLog.editingPromoted, editedLog.time]).toEqual([false, MID_TIME])

  // under another query: by time where it would rank without the edit
  const editedOther = item('edited-log', MID_TIME, { log: true, editing: true })
  const plainOther = item('edited-log', MID_TIME, { log: true, editing: false })
  const corpus = (logItem: any) => [
    item('older-by-time', NOW - 20 * HOUR),
    logItem,
    item('newer-by-time', NOW - 5 * HOUR),
    child(),
    item('edited-non-log', NOW, { editing: true }),
    named(),
  ]
  const withEdit = corpus(editedOther)
  const withoutEdit = corpus(plainOther)
  const atOther = rank(withEdit, { text: QUERY, lastRankedQuery: QUERY })
  rank(withoutEdit, { text: QUERY, lastRankedQuery: QUERY })
  expect(atOther.errors).toEqual([])
  expect(withEdit.map(i => i.id)).toEqual(['named', 'edited-non-log', 'child', 'newer-by-time', 'edited-log', 'older-by-time'])
  expect(withEdit.map(i => i.id)).toEqual(withoutEdit.map(i => i.id))
  expect([editedOther.editingPromoted, editedOther.time]).toEqual([false, MID_TIME])
})

test('an edited log item moves up with the edited items once the ranked query changes', () => {
  const OLD_TIME = NOW - 100 * HOUR
  const pinnedMatch = item('pinned-match', OLD_TIME - HOUR, { pinnedMatch: true, pinnedMatchTerm: '#_log/pin' })
  const editedNonLog = item('edited-non-log', NOW, { editing: true })
  const editedLog = item('edited-log', OLD_TIME, { log: true, editing: true })
  const newLog = item('new-log', NOW - HOUR, { log: true })
  const oldLog = item('old-log', NOW - 20 * HOUR, { log: true })
  const errItem = item('err', NOW - 2 * HOUR, { hasError: true })

  // query changes to #log: editedLog leaves its place and ranks with the edited items above the log list
  const atLogItems = [oldLog, editedLog, newLog, errItem, editedNonLog, pinnedMatch]
  const atLog = rank(atLogItems, { text: '#log', lastRankedQuery: 'old query' })
  expect(atLog.errors).toEqual([])
  expect(atLog.targetDeparture.gen, 'query change resets target departure generation').toBe(1)
  expect(atLogItems.map(i => i.id)).toEqual(['pinned-match', 'edited-log', 'edited-non-log', 'new-log', 'old-log', 'err'])
  expect(atLog.dummy.editingPromoted, 'dummy defines editingPromoted').toBe(false)
  expect(atLog.compare(editedLog, atLog.dummy), 'promoted edited log ranks above dummy').toBeLessThan(0)
  expect([editedLog.editingPromoted, editedLog.time, newLog.editingPromoted, editedNonLog.editingPromoted]).toEqual([
    true,
    OLD_TIME,
    false,
    false,
  ])

  // query changes to another query with a target: stays with edited items, below target and above running/matches/logs
  const atOtherItems = [oldLog, child(), running(), editedLog, editedNonLog, named()]
  const atOther = rank(atOtherItems, { text: QUERY, lastRankedQuery: atLog.lastRankedQuery })
  expect(atOther.errors).toEqual([])
  expect(atOther.compare(editedLog, atOther.dummy), 'promoted edited log ranks above dummy under another query').toBeLessThan(0)
  expect([editedLog.editingPromoted, editedLog.time]).toEqual([true, OLD_TIME])
  expect(atOtherItems.map(i => i.id)).toEqual(['named', 'edited-non-log', 'edited-log', 'child', 'running', 'old-log'])

  // returning to the original query (and re-ranking it): stays promoted until the edit ends
  const backItems = [newLog, running(), editedLog]
  const atBack = rank(backItems, { text: 'old query', lastRankedQuery: atOther.lastRankedQuery, context: [], listing: [] })
  expect(atBack.errors).toEqual([])
  expect(backItems.map(i => i.id)).toEqual(['edited-log', 'new-log', 'running'])
  const sameBack = [newLog, running(), editedLog]
  rank(sameBack, { text: 'old query', lastRankedQuery: atBack.lastRankedQuery, context: [], listing: [] })
  expect(sameBack.map(i => i.id)).toEqual(['edited-log', 'new-log', 'running'])
  expect([editedLog.editingPromoted, editedLog.time]).toEqual([true, OLD_TIME])

  // once the edit ends, back at its place by time under #log and never promoted while not editing
  editedLog.editing = false
  editedLog.editingPromoted = false
  const afterEnd = [editedLog, oldLog, newLog]
  const atEnd = rank(afterEnd, { text: '#log', lastRankedQuery: atBack.lastRankedQuery })
  expect(atEnd.errors).toEqual([])
  expect(afterEnd.map(i => i.id)).toEqual(['new-log', 'old-log', 'edited-log'])
  expect([editedLog.editingPromoted, editedLog.time]).toEqual([false, OLD_TIME])
})

// the REAL hideIndexMinimal floor in onEditorChange (index.svelte), anchored on code statements alone
const floorStep = source.match(
  /\n {6}hideIndexMinimal = toggles\.length == 0[\s\S]*?\n {6}if \(hideIndex < hideIndexMinimal\) hideIndex = hideIndexMinimal\n/,
)?.[0]
if (!floorStep) throw new Error('the hideIndexMinimal floor step not found in index.svelte')

function runFloor({
  items,
  toggles = [],
  target = null,
  hideIndex = 0,
  hideIndexFromRanking = toggles.at(-1)?.end ?? items.length,
  editorText = QUERY,
  keep_times = false,
  typedInput = false,
  restoredHideIndex = 0,
  editorTextModified = false,
}: {
  items: any[]
  toggles?: Array<{ start: number; end: number }>
  target?: any
  hideIndex?: number
  hideIndexFromRanking?: number
  editorText?: string
  keep_times?: boolean
  typedInput?: boolean
  restoredHideIndex?: number
  editorTextModified?: boolean
}) {
  const editingItems = items.flatMap((it, i) => (it.editing ? [i] : []))
  const run = new Function(
    'items',
    'toggles',
    'editingItems',
    'hideIndexFromRanking',
    'target',
    'hideIndex',
    '_',
    'editorText',
    'keep_times',
    'typedInput',
    'restoredHideIndex',
    'editorTextModified',
    `let hideIndexMinimal = 0
let lastEditorChangeTime = Infinity
let editorChangeInput = null
let restartTextModified = false
const remote = false
const onEditorChange = (text, keep) => ({ restarted: true, hideIndexMinimal, hideIndex, lastEditorChangeTime, editorChangeInput, restartTextModified, text, keep_times: keep })
${floorStep}
return { restarted: false, hideIndexMinimal, hideIndex, lastEditorChangeTime, editorChangeInput, restartTextModified }`,
  )
  return run(
    items,
    toggles.map(t => ({ ...t })),
    editingItems,
    hideIndexFromRanking,
    target,
    hideIndex,
    _,
    editorText,
    keep_times,
    typedInput,
    restoredHideIndex,
    editorTextModified,
  ) as {
    restarted: boolean
    hideIndexMinimal: number
    hideIndex: number
    lastEditorChangeTime: number
    editorChangeInput: string | null
    restartTextModified: boolean
    text?: string
    keep_times?: boolean
  }
}

test('the cutoff floor stops on the end of the last counting editor step', () => {
  const mk = (i: number, state: object = {}) => item(`i_${i}`, NOW - i * HOUR, state)
  const steps = [
    { start: 5, end: 15 },
    { start: 15, end: 35 },
    { start: 35, end: 52 },
  ]

  // two editors at once, with a promoted log deeper than a non-log editor: must advance to the deeper step end (52, not 35)
  const twoEditors = _.times(52, i =>
    mk(i, i == 17 ? { editing: true } : i == 40 ? { log: true, editing: true, editingPromoted: true } : {}),
  )
  expect(runFloor({ items: twoEditors, toggles: steps, target: twoEditors[6] })).toMatchObject({
    restarted: false,
    hideIndexMinimal: 52,
    hideIndex: 52,
  })

  // in-place log whose step starts at or below the prior cutoff counts in place (never promoted)
  const inPlace = _.times(52, i => mk(i, i == 36 ? { log: true, editing: true } : { log: true }))
  expect(runFloor({ items: inPlace, toggles: steps, hideIndex: 52 })).toMatchObject({
    restarted: false,
    hideIndexMinimal: 52,
    hideIndex: 52,
  })
  expect(runFloor({ items: inPlace, toggles: steps, hideIndex: 35 })).toMatchObject({
    restarted: false,
    hideIndexMinimal: 52,
    hideIndex: 52,
  })
  expect(inPlace[36].editingPromoted, 'near in-place log stays unpromoted').toBe(false)

  // in-place log whose step starts beyond the prior cutoff is promoted and restarts onEditorChange
  // (restoring debounce bypass and typedInput origin)
  const farRes = runFloor({
    items: inPlace,
    toggles: steps,
    hideIndex: 15,
    editorText: '#topic ',
    keep_times: true,
    typedInput: true,
  })
  expect(farRes, 'far in-place log restarts with debounce cleared and typedInput restored').toMatchObject({
    restarted: true,
    lastEditorChangeTime: 0,
    editorChangeInput: '#topic ',
    text: '#topic ',
    keep_times: true,
  })
  expect(inPlace[36].editingPromoted, 'far in-place log is promoted').toBe(true)

  // mixed editors: far unpromoted log is promoted and restarts while earlier non-log editor stays unaffected
  const mixed = _.times(52, i => mk(i, i == 17 ? { editing: true } : i == 40 ? { log: true, editing: true } : {}))
  const mixedRes = runFloor({ items: mixed, toggles: steps, hideIndex: 15 })
  expect(mixedRes.restarted, 'far log editor among mixed editors restarts').toBe(true)
  expect(mixed[40].editingPromoted, 'far unpromoted log is promoted').toBe(true)
  expect(mixed[17].editingPromoted, 'non-log editor does not get editingPromoted').toBe(false)

  // no-toggle branch and no-editor baseline stay untouched
  const plain = _.times(5, i => mk(i))
  expect(runFloor({ items: plain, toggles: [{ start: 1, end: 5 }], target: plain[2] })).toMatchObject({
    restarted: false,
    hideIndexMinimal: 1,
    hideIndex: 1,
  })
  const noToggle = [mk(0, { pinned: true }), mk(1, { editing: true }), mk(2)]
  expect(runFloor({ items: noToggle, toggles: [], hideIndexFromRanking: 2 })).toMatchObject({
    restarted: false,
    hideIndexMinimal: 2,
    hideIndex: 2,
  })
})

// the REAL needs_prominence + position-based toggle, cutoff, and reset-to-ideal step in onEditorChange (index.svelte)
const needsProminenceStep = source.match(
  /\n {6}const needs_prominence = item =>\n[\s\S]*?\n {8}item\.previewable\n/,
)?.[0]
if (!needsProminenceStep) throw new Error('needs_prominence not found in index.svelte')
const toggleCutoffStep = source.match(
  /\n {6}toggles = \[\]\n[\s\S]*?\n {6}if \(hideIndex < hideIndexMinimal\) hideIndex = hideIndexMinimal\n/,
)?.[0]
if (!toggleCutoffStep) throw new Error('the toggle and cutoff step not found in index.svelte')
const toggleResetStep = source.match(
  /\n {6}toggles = \[\]\n[\s\S]*?\n {6}itemIdsOnLastEditorChange = itemIds\n/,
)?.[0]
if (!toggleResetStep) throw new Error('the toggle and cutoff reset step not found in index.svelte')

function runToggles({
  items,
  target = items.find(i => i.target) ?? null,
  hideIndex = 0,
  hideIndexFromRanking = items.length,
  restoredHideIndex = 0,
}: {
  items: any[]
  target?: any
  hideIndex?: number
  hideIndexFromRanking?: number
  restoredHideIndex?: number
}) {
  const editingItems = items.flatMap((it, i) => (it.editing ? [i] : []))
  const run = new Function(
    'items',
    'editingItems',
    'hideIndexFromRanking',
    'target',
    'hideIndex',
    '_',
    'restoredHideIndex',
    `let toggles = []
let hideIndexMinimal = 0
let lastEditorChangeTime = Infinity
let editorChangeInput = null
let restartTextModified = false
const editorText = ''
const keep_times = false
const typedInput = false
const editorTextModified = false
const remote = false
const onEditorChange = () => ({ toggles, unpinnedIndex, nonmatchingIndex, belowFoldIndex, hideIndexMinimal, hideIndex, restarted: true })
${needsProminenceStep}
${toggleCutoffStep}
return { toggles, unpinnedIndex, nonmatchingIndex, belowFoldIndex, hideIndexMinimal, hideIndex, restarted: false }`,
  )
  return run(items, editingItems, hideIndexFromRanking, target, hideIndex, _, restoredHideIndex) as {
    toggles: Array<{ start: number; end: number; positionBased?: boolean; type?: string }>
    unpinnedIndex: number
    nonmatchingIndex: number
    belowFoldIndex: number
    hideIndexMinimal: number
    hideIndex: number
    restarted: boolean
  }
}

// runs the real sort + real toggle/cutoff/reset step across rankings; when the step promotes an
// unpromoted in-place log and calls onEditorChange, the stub runs the second pass over the same
// prior hideIndex and itemIdsOnLastEditorChange
function runRanking({
  items,
  text,
  lastRankedQuery = text,
  context = text == '#log' ? [] : [text],
  listing = text == '#log' ? [] : [text],
  hideIndex = 0,
  hideIndexExpanded = false,
  ignoreStateOnEditorChange = false,
  itemIdsOnLastEditorChange = [] as string[],
  editorTextModified = false,
  typedInput = false,
  keep_times = false,
  sessionTime = NOW + 1,
  restoredHideIndex = 0,
}: {
  items: any[]
  text: string
  lastRankedQuery?: string | null
  context?: string[]
  listing?: string[]
  hideIndex?: number
  hideIndexExpanded?: boolean
  ignoreStateOnEditorChange?: boolean
  itemIdsOnLastEditorChange?: string[]
  editorTextModified?: boolean
  typedInput?: boolean
  keep_times?: boolean
  sessionTime?: number
  restoredHideIndex?: number
}) {
  let passes = 0
  let restartResetTime: number | null = null
  let restartInput: string | null = null
  let restartModified: boolean | null = null
  const exec = (
    curText: string,
    curKeepTimes: boolean,
    curLastRankedQuery: string | null,
    curTypedInput: boolean,
    curEditorTextModified: boolean,
  ): {
    toggles: Array<{ start: number; end: number; positionBased?: boolean; type?: string }>
    hideIndexMinimal: number
    hideIndex: number
    hideIndexExpanded: boolean
    itemIdsOnLastEditorChange: string[]
    lastRankedQuery: string
    errors: string[]
    passes: number
    restartResetTime: number | null
    restartInput: string | null
    restartModified: boolean | null
  } => {
    passes++
    if (passes > 5) throw new Error('runRanking exceeded maximum passes')
    const r = rank(items, { text: curText, lastRankedQuery: curLastRankedQuery, context, listing })
    const editingItems = items.flatMap((it, i) => (it.editing ? [i] : []))
    const target = items.find(i => i.target) ?? null
    const run = new Function(
      'items',
      'editingItems',
      'hideIndexFromRanking',
      'target',
      'hideIndex',
      'hideIndexExpanded',
      'ignoreStateOnEditorChange',
      '_',
      'sessionTime',
      'itemIdsOnLastEditorChange',
      'editorTextModified',
      'editorText',
      'keep_times',
      'typedInput',
      'restoredHideIndex',
      'preserveExpandedHideIndex',
      'restart',
      `let toggles = []
let hideIndexMinimal = 0
let hideIndexForSession = 0
const indexFromId = new Map(items.map((it, i) => [it.id, i]))
let lastEditorChangeTime = Infinity
let editorChangeInput = null
let restartTextModified = false
const remote = false
const onEditorChange = (nextText, nextKeep) => restart(nextText, nextKeep, lastEditorChangeTime, editorChangeInput, restartTextModified)
${needsProminenceStep}
${toggleResetStep}
return { toggles, hideIndexMinimal, hideIndex, hideIndexExpanded, itemIdsOnLastEditorChange }`,
    )
    const res = run(
      items,
      editingItems,
      r.tailIndex,
      target,
      hideIndex,
      hideIndexExpanded,
      ignoreStateOnEditorChange,
      _,
      sessionTime,
      itemIdsOnLastEditorChange,
      curEditorTextModified,
      curText,
      curKeepTimes,
      curTypedInput,
      restoredHideIndex,
      preserveExpandedHideIndex,
      (nextText: string, nextKeep: boolean, resetTime: number, savedInput: string | null, carriedModified: boolean) => {
        restartResetTime = resetTime
        restartInput = savedInput
        restartModified = carriedModified
        return exec(
          nextText,
          nextKeep,
          r.lastRankedQuery,
          savedInput !== null && savedInput === nextText,
          carriedModified,
        )
      },
    )
    return {
      ...res,
      lastRankedQuery: res.lastRankedQuery ?? r.lastRankedQuery,
      errors: [...r.errors, ...(res.errors ?? [])],
      passes,
      restartResetTime,
      restartInput,
      restartModified,
    }
  }
  return exec(text, keep_times, lastRankedQuery, typedInput, editorTextModified)
}

test('target queries trim leading toggle steps past the last target without moving later boundaries or targetless queries', () => {
  const mk = (i: number, state: object = {}) =>
    item(`i_${i}`, NOW - i * HOUR, { matching: true, aboveFold: false, ...state })

  // target behind 5 global pins and 12 search-specific pins, followed by 63 ranked items:
  // leading step [5, 15) is dropped, [15, 35) is trimmed to [18, 35), and every later boundary stays identical
  const pinnedTopic = [
    ..._.times(5, i => mk(i, { pinned: true, aboveFold: true })),
    ..._.times(12, i => mk(5 + i, { pinnedMatch: true, pinnedMatchTerm: `#_topic/pin/${i}` })),
    mk(17, { target: true, uniqueLabel: '#topic' }),
    ..._.times(63, i => mk(18 + i)),
  ]
  const untrimmed = runToggles({ items: pinnedTopic, target: null }).toggles
  const trimmed = runToggles({ items: pinnedTopic })
  expect(untrimmed.map(t => [t.start, t.end]), 'untrimmed baseline steps').toEqual([
    [5, 15],
    [15, 35],
    [35, 55],
    [55, 81],
  ])
  expect(trimmed.toggles[0]?.start, 'first step starts just past the target').toBe(18)
  expect(
    trimmed.toggles.map(t => t.end),
    'every surviving step end equals the untrimmed baseline',
  ).toEqual(untrimmed.filter(t => t.end > 18).map(t => t.end))
  expect(trimmed.toggles.slice(1), 'every later step keeps its exact untrimmed boundaries').toEqual(
    untrimmed.filter(t => t.start >= 18),
  )
  expect(trimmed.hideIndexMinimal, 'cutoff hides neither pins nor target').toBe(18)

  // multiple target items (e.g. id: matches): trims past the LAST target item
  const multiTarget = [
    mk(0, { pinned: true, aboveFold: true }),
    mk(1, { pinnedMatch: true, pinnedMatchTerm: '#_t/pin' }),
    mk(2, { target: true }),
    mk(3, { target: true }),
    mk(4),
  ]
  const atMulti = runToggles({ items: multiTarget })
  expect(atMulti.toggles.map(t => [t.start, t.end]), 'trims past the last target').toEqual([[4, 5]])
  expect(atMulti.hideIndexMinimal).toBe(4)

  // no non-prominent items after the target: all position-based steps are trimmed away
  const targetOnly = [
    ..._.times(5, i => mk(i, { pinned: true, aboveFold: true })),
    mk(5, { pinnedMatch: true, pinnedMatchTerm: '#_topic/pin' }),
    mk(6, { target: true }),
  ]
  const atTargetOnly = runToggles({ items: targetOnly })
  expect(atTargetOnly.toggles, 'all position-based steps dropped past the target').toEqual([])
  expect(atTargetOnly.hideIndexMinimal, 'cutoff falls back to hideIndexFromRanking past target').toBe(7)

  // targetless prefix query with 500 pinnedMatch items (e.g. typing #a): untouched, cutoff stays 10
  const prefixPins = _.times(500, i =>
    mk(i, { pinnedMatch: true, pinnedMatchTerm: `#_alpha_${i}/pin`, aboveFold: false }),
  )
  const atPrefix = runToggles({ items: prefixPins })
  expect(atPrefix.toggles[0], 'targetless prefix query keeps the first below-fold step at 0..10').toMatchObject({
    start: 0,
    end: 10,
  })
  expect(atPrefix.hideIndexMinimal, 'targetless prefix query cutoff stays 10, not 500').toBe(10)
})

test('a retagged log edited in place under a pinned target stays visible when saved (review 5 regression)', () => {
  // 5 global pins, 12 #_topic/pin items, unique #topic target, 31 #log #topic items, 32 #log #topic/sub items
  const topicMatching = { matching: true, matchingTerms: ['#topic'], aboveFold: false }
  const globalPins = _.times(5, i =>
    item(`pin_${i}`, NOW - 1000 * HOUR, { pinned: true, pinTerm: `#_pin/${i}`, aboveFold: true }),
  )
  const searchPins = _.times(12, i =>
    item(`spin_${String(i).padStart(2, '0')}`, NOW - 900 * HOUR, {
      pinnedMatch: true,
      pinnedMatchTerm: `#_topic/pin/${String(i).padStart(2, '0')}`,
      ...topicMatching,
    }),
  )
  const targetItem = item('topic', NOW + 2, {
    target: true,
    uniqueLabel: '#topic',
    target_nesting: 0,
    firstTagMatch: true,
    tagMatches: 1,
    labelMatch: true,
    prefixMatch: true,
    ...topicMatching,
  })
  const exactLogs = _.times(31, i =>
    item(`exact_${i}`, NOW - (i + 1) * HOUR, {
      log: true,
      firstTagMatch: true,
      tagMatches: 1,
      ...topicMatching,
    }),
  )
  const subLogs = _.times(32, i =>
    item(`sub_${i}`, NOW - (100 + i) * HOUR, {
      log: true,
      firstTagMatch: false,
      tagMatches: 1, // visible #topic/sub expands to #topic in tagsVisibleExpanded
      ...topicMatching,
    }),
  )
  const all = [...globalPins, ...searchPins, targetItem, ...exactLogs, ...subLogs]

  // 1. Search #topic: initial cutoff is 18 (pins + target visible)
  const r1 = rank(all, { text: '#topic', lastRankedQuery: '' })
  expect(r1.errors).toEqual([])
  const t1 = runToggles({ items: all, hideIndexFromRanking: r1.tailIndex })
  expect(t1.hideIndexMinimal, 'initial search shows pins and target').toBe(18)

  // 2. Click Show more twice (past index 25), open log at index 25 (exact_7) in edit mode, append a space (#topic )
  const expanded = t1.toggles[1].end
  expect(expanded, 'precondition: two Show more clicks reveal index 25').toBeGreaterThan(25)
  const edited = all[25]
  expect(edited.id).toBe('exact_7')
  edited.editing = true
  const r2 = rank(all, { text: '#topic ', lastRankedQuery: r1.lastRankedQuery })
  expect(r2.errors).toEqual([])
  expect(edited.editingPromoted, 'trailing space keeps log edited in place').toBe(false)
  const t2 = runToggles({ items: all, hideIndex: expanded, hideIndexFromRanking: r2.tailIndex })
  // editorTextModified resets hideIndex to hideIndexIdeal (= hideIndexMinimal here)
  const afterSpaceHideIndex = t2.hideIndexMinimal

  // 3. Retag edited log from #topic to #topic/sub and save without closing: only firstTagMatch flips
  // (tagMatches stays 1 because #topic/sub expands to #topic); moves to index 48 in [35, 55),
  // whose start (35) <= prior cutoff (35), raising cutoff to 55 so the editor stays in view
  edited.firstTagMatch = false
  const r3 = rank(all, { text: '#topic ', lastRankedQuery: r2.lastRankedQuery })
  expect(r3.errors).toEqual([])
  const movedIdx = all.findIndex(i => i.id == edited.id)
  expect(movedIdx, 'retagged log moves behind exact matches to index 48').toBe(48)
  const t3 = runToggles({ items: all, hideIndex: afterSpaceHideIndex, hideIndexFromRanking: r3.tailIndex })
  const holdingStep = t3.toggles.find(t => movedIdx >= t.start && movedIdx < t.end)
  expect(
    holdingStep!.start,
    `step holding moved editor (${holdingStep!.start}..${holdingStep!.end}) starts at or below prior cutoff (${afterSpaceHideIndex})`,
  ).toBeLessThanOrEqual(afterSpaceHideIndex)
  expect(
    movedIdx,
    `retagged log editor (${movedIdx}) stays visible below cutoff (${t3.hideIndexMinimal})`,
  ).toBeLessThan(t3.hideIndexMinimal)
  expect(t3.hideIndexMinimal, 'post-save cutoff matches master (55)').toBe(55)
})

test('trimming after the editor loop keeps an in-place log draft visible when a target or context arrives (review 6)', () => {
  // Case 1: 3 notes in one column above the fold (#a, #p #_a/topic/pin, #log #a/topic entry).
  // Under #a/topic with the log edited in place at index 1 (2 rows shown), another tab creates unique #a/topic:
  // order becomes [pin, #a (context), #a/topic (target), log (index 3)]. Original step [0, 4) starts at 0 <= 2,
  // so all 4 rows stay visible; trimming before the editor loop shrank the step to [3, 4) (3 > 2) and hid the draft.
  const matchATopic = { matching: true, matchingTerms: ['#a/topic'], aboveFold: true }
  const aBefore = item('a', NOW - 3 * HOUR, { uniqueLabel: '#a', matching: false, aboveFold: true })
  const pinBefore = item('pin', NOW - 2 * HOUR, {
    pinnedMatch: true,
    pinnedMatchTerm: '#_a/topic/pin',
    ...matchATopic,
  })
  const logBefore = item('log', NOW - HOUR, {
    log: true,
    editing: true,
    firstTagMatch: true,
    tagMatches: 1,
    ...matchATopic,
  })
  const beforeArrival = [aBefore, pinBefore, logBefore]
  const rBefore = rank(beforeArrival, { text: '#a/topic', lastRankedQuery: '#a/topic', context: [], listing: [] })
  expect(rBefore.errors).toEqual([])
  expect(beforeArrival.map(i => i.id)).toEqual(['pin', 'log', 'a'])
  expect(logBefore.editingPromoted, 'log is edited in place').toBe(false)
  const tBefore = runToggles({ items: beforeArrival, hideIndexFromRanking: rBefore.tailIndex })
  expect(tBefore.hideIndexMinimal, 'before arrival: 2 rows shown with log at index 1').toBe(2)

  // Unique #a/topic note arrives from another tab (same query, prior hideIndex = 2)
  const topicNew = item('topic', NOW + 2, {
    target: true,
    uniqueLabel: '#a/topic',
    target_nesting: 0,
    firstTagMatch: true,
    tagMatches: 1,
    labelMatch: true,
    prefixMatch: true,
    ...matchATopic,
  })
  const afterArrival = [pinBefore, { ...aBefore, target_context: true }, topicNew, logBefore]
  const rAfter = rank(afterArrival, {
    text: '#a/topic',
    lastRankedQuery: rBefore.lastRankedQuery,
    context: ['#a/topic', '#a'],
    listing: ['#a/topic'],
  })
  expect(rAfter.errors).toEqual([])
  expect(afterArrival.map(i => i.id)).toEqual(['pin', 'a', 'topic', 'log'])
  expect(logBefore.editingPromoted, 'log stays unpromoted under unchanged query').toBe(false)
  const tAfter = runToggles({
    items: afterArrival,
    hideIndex: tBefore.hideIndexMinimal,
    hideIndexFromRanking: rAfter.tailIndex,
  })
  expect(tAfter.toggles.map(t => [t.start, t.end]), 'trimmed toggle starts past target').toEqual([[3, 4]])
  expect(tAfter.hideIndexMinimal, 'after arrival: in-place log at index 3 stays visible (minimum 4)').toBe(4)
  expect(3).toBeLessThan(tAfter.hideIndex)

  // Case 2: target present throughout; one remote edit turns #area/project into #_context for #topic,
  // moving both #area and #area/project above #topic and shifting the open log from 2 to 4 (prior cutoff 3)
  const matchTopic = { matching: true, matchingTerms: ['#topic'], aboveFold: true }
  const ctxPin = item('pin', NOW - 5 * HOUR, {
    pinnedMatch: true,
    pinnedMatchTerm: '#_topic/pin',
    ...matchTopic,
  })
  const ctxTarget = item('topic', NOW + 2, {
    target: true,
    uniqueLabel: '#topic',
    target_nesting: 0,
    firstTagMatch: true,
    tagMatches: 1,
    labelMatch: true,
    prefixMatch: true,
    ...matchTopic,
  })
  const ctxLog = item('log', NOW - 4 * HOUR, {
    log: true,
    editing: true,
    firstTagMatch: true,
    tagMatches: 1,
    ...matchTopic,
  })
  const area = item('area', NOW - 3 * HOUR, { uniqueLabel: '#area', target_context: true, matching: false, aboveFold: true })
  const proj = item('proj', NOW - 2 * HOUR, {
    uniqueLabel: '#area/project',
    target_context: true,
    ...matchTopic,
  })
  const afterCtx = [ctxPin, ctxTarget, ctxLog, area, proj]
  const rCtx = rank(afterCtx, {
    text: '#topic',
    lastRankedQuery: '#topic',
    context: ['#topic', '#area/project', '#area'],
    listing: ['#topic'],
  })
  expect(rCtx.errors).toEqual([])
  expect(afterCtx.map(i => i.id)).toEqual(['pin', 'area', 'proj', 'topic', 'log'])
  const tCtx = runToggles({ items: afterCtx, hideIndex: 3, hideIndexFromRanking: rCtx.tailIndex })
  expect(tCtx.toggles.map(t => [t.start, t.end])).toEqual([[4, 5]])
  expect(tCtx.hideIndexMinimal, 'after remote #_context edit: in-place log at index 4 stays visible (minimum 5)').toBe(5)
  expect(4).toBeLessThan(tCtx.hideIndex)

  // Editor among search pins in a step dropped by the trim: hideIndexMinimal is raised to the first surviving step start
  const mk = (i: number, state: object = {}) =>
    item(`p_${i}`, NOW - i * HOUR, { matching: true, aboveFold: false, ...state })
  const pinEdited = [
    ..._.times(5, i => mk(i, { pinned: true, aboveFold: true })),
    ..._.times(12, i => mk(5 + i, { pinnedMatch: true, pinnedMatchTerm: `#_topic/pin/${i}`, editing: i == 2 })),
    mk(17, { target: true, uniqueLabel: '#topic' }),
    ..._.times(20, i => mk(18 + i)),
  ]
  const tPinEdit = runToggles({ items: pinEdited })
  expect(tPinEdit.toggles[0]?.start, 'first surviving step starts past target').toBe(18)
  expect(tPinEdit.hideIndexMinimal, 'dropped editor step raises minimum to first surviving step start').toBe(18)
})

test('a far-moving in-place log editor is promoted and re-ranked in view across sync and save (review 7)', () => {
  // Review 7 table: #topic with 5 global pins, 12 #_topic/pin items, target, 42 exact #log #topic, 20 #log #topic/sub
  const topicMatching = { matching: true, matchingTerms: ['#topic'], aboveFold: false }
  const globalPins = _.times(5, i =>
    item(`pin_${i}`, NOW - 1000 * HOUR, { pinned: true, pinTerm: `#_pin/${i}`, aboveFold: true }),
  )
  const searchPins = _.times(12, i =>
    item(`spin_${String(i).padStart(2, '0')}`, NOW - 900 * HOUR, {
      pinnedMatch: true,
      pinnedMatchTerm: `#_topic/pin/${String(i).padStart(2, '0')}`,
      ...topicMatching,
    }),
  )
  const targetItem = item('topic', NOW + 2, {
    target: true,
    uniqueLabel: '#topic',
    target_nesting: 0,
    firstTagMatch: true,
    tagMatches: 1,
    labelMatch: true,
    prefixMatch: true,
    ...topicMatching,
  })
  const exactLogs = _.times(42, i =>
    item(`exact_${i}`, NOW - (i + 2) * HOUR, {
      log: true,
      firstTagMatch: true,
      tagMatches: 1,
      ...topicMatching,
    }),
  )
  const subLogs = _.times(20, i =>
    item(`sub_${i}`, NOW - (200 + i) * HOUR, {
      log: true,
      firstTagMatch: false,
      tagMatches: 1,
      ...topicMatching,
    }),
  )
  const all = [...globalPins, ...searchPins, targetItem, ...exactLogs, ...subLogs]

  // 1. Initial search #topic: 18 rows shown (pins + target)
  const s1 = runRanking({ items: all, text: '#topic', lastRankedQuery: '', editorTextModified: true })
  expect(s1.errors).toEqual([])
  expect(s1.passes).toBe(1)
  expect(s1.hideIndex, 'initial search shows 18 rows').toBe(18)

  // 2. Three Show more clicks (18 -> 35 -> 55 -> 80), then open exact-tag log at index 24
  expect(s1.toggles.map(t => [t.start, t.end])).toEqual([
    [18, 35],
    [35, 55],
    [55, 80],
  ])
  let shown = { hideIndex: s1.hideIndex, hideIndexExpanded: s1.hideIndexExpanded }
  for (const t of s1.toggles) shown = runToggleItems({ ...shown, hideIndexMinimal: s1.hideIndexMinimal }, t.end)
  expect(shown).toEqual({ hideIndex: 80, hideIndexExpanded: true })
  const edited = all[24]
  expect(edited.id).toBe('exact_6')
  edited.editing = true
  const s2 = runRanking({
    items: all,
    text: '#topic',
    lastRankedQuery: s1.lastRankedQuery,
    hideIndex: shown.hideIndex,
    hideIndexExpanded: shown.hideIndexExpanded,
    itemIdsOnLastEditorChange: s1.itemIdsOnLastEditorChange,
  })
  expect(s2.errors).toEqual([])
  expect(s2.passes).toBe(1)
  expect(s2.hideIndex, 'opening the log keeps all 80 expanded rows').toBe(80)
  expect(edited.editingPromoted, 'log stays edited in place when opened').toBe(false)

  // 3. Another tab creates one new #log #topic/sub note: arrives at index 60 (< 80);
  // explicit Show stays open and advances to 81 while the editor floor stays 35.
  const arrivedSub = item('sub_arrived', NOW - HOUR, {
    log: true,
    firstTagMatch: false,
    tagMatches: 1,
    ...topicMatching,
  })
  all.push(arrivedSub)
  const s3 = runRanking({
    items: all,
    text: '#topic',
    lastRankedQuery: s2.lastRankedQuery,
    hideIndex: s2.hideIndex,
    hideIndexExpanded: s2.hideIndexExpanded,
    itemIdsOnLastEditorChange: s2.itemIdsOnLastEditorChange,
  })
  expect(s3.errors).toEqual([])
  expect(s3.passes).toBe(1)
  expect(all.findIndex(i => i.id == arrivedSub.id), 'arrived subtag log lands at index 60').toBe(60)
  expect(all.findIndex(i => i.id == edited.id), 'open log remains at index 24').toBe(24)
  expect([s3.hideIndex, s3.hideIndexMinimal, s3.hideIndexExpanded], 'arrival keeps expanded list open at 81 with editor floor 35').toEqual([
    81,
    35,
    true,
  ])
  expect(edited.editingPromoted, 'arrival keeps in-place log unpromoted').toBe(false)

  // Explicitly Hide at the real toggle boundary of 35 before retagging, retaining the 2-pass promotion check.
  const hideStep = s3.toggles.find(t => t.start === 35)
  expect(hideStep?.start, 'real Hide boundary exists at 35').toBe(35)
  const afterHide = runToggleItems(
    { hideIndex: s3.hideIndex, hideIndexMinimal: s3.hideIndexMinimal, hideIndexExpanded: s3.hideIndexExpanded },
    hideStep!.start,
  )
  expect(afterHide, 'Hide at editor floor 35 clears explicit expansion').toEqual({ hideIndex: 35, hideIndexExpanded: false })

  // 4. Retag open log to #topic/sub and save without closing: would land at 60 in [55, 81) (55 > 35),
  // so the floor promotes it and restarts onEditorChange, placing it directly below target (index 18) and in view
  edited.firstTagMatch = false
  const s4 = runRanking({
    items: all,
    text: '#topic',
    lastRankedQuery: s3.lastRankedQuery,
    hideIndex: afterHide.hideIndex,
    hideIndexExpanded: afterHide.hideIndexExpanded,
    itemIdsOnLastEditorChange: s3.itemIdsOnLastEditorChange,
  })
  expect(s4.errors).toEqual([])
  const targetIdx = all.findIndex(i => i.id == targetItem.id)
  const editedIdx = all.findIndex(i => i.id == edited.id)
  expect(
    { promoted: edited.editingPromoted, editedIdx, hideIndex: s4.hideIndex, passes: s4.passes },
    'far-moving log editor is promoted directly below target and kept visible',
  ).toEqual({ promoted: true, editedIdx: targetIdx + 1, hideIndex: 35, passes: 2 })
  expect(s4.restartResetTime, 'restart clears debounce before second pass').toBe(0)
  expect(editedIdx, `promoted editor (${editedIdx}) stays below cutoff (${s4.hideIndex})`).toBeLessThan(s4.hideIndex)
})

test('an in-place log saved so it no longer matches or loses search on a leading slash is promoted, while a near move stays in place', () => {
  // 1. In-place log saved so it no longer matches (lands in non-matching tail past cutoff): promoted and in view
  const topicMatching = { matching: true, matchingTerms: ['#topic'], aboveFold: false }
  const pins = _.times(5, i => item(`p_${i}`, NOW - 1000 * HOUR, { pinned: true, aboveFold: true }))
  const target = item('topic', NOW + 2, {
    target: true,
    uniqueLabel: '#topic',
    target_nesting: 0,
    firstTagMatch: true,
    tagMatches: 1,
    labelMatch: true,
    prefixMatch: true,
    ...topicMatching,
  })
  const matchingLogs = _.times(50, i =>
    item(`m_${i}`, NOW - (i + 1) * HOUR, { log: true, firstTagMatch: true, tagMatches: 1, ...topicMatching }),
  )
  const nonMatching = _.times(15, i => item(`o_${i}`, NOW - (100 + i) * HOUR, { log: true, matching: false }))
  const corpus = [...pins, target, ...matchingLogs, ...nonMatching]

  const init = runRanking({ items: corpus, text: '#topic', lastRankedQuery: '', editorTextModified: true })
  expect(init.hideIndex).toBe(6)
  // one Show more click reveals first step [6, 15)
  const expanded = init.toggles[0].end
  const droppedLog = corpus[8]
  droppedLog.editing = true
  const opened = runRanking({
    items: corpus,
    text: '#topic',
    lastRankedQuery: init.lastRankedQuery,
    hideIndex: expanded,
    hideIndexExpanded: true,
    itemIdsOnLastEditorChange: init.itemIdsOnLastEditorChange,
  })
  expect(opened.passes).toBe(1)
  expect(droppedLog.editingPromoted).toBe(false)

  // save with #topic removed: no longer matches, would land in non-matching step past expanded cutoff
  droppedLog.matching = false
  droppedLog.firstTagMatch = false
  droppedLog.tagMatches = 0
  droppedLog.matchingTerms = []
  const afterDrop = runRanking({
    items: corpus,
    text: '#topic',
    lastRankedQuery: opened.lastRankedQuery,
    hideIndex: opened.hideIndex,
    hideIndexExpanded: opened.hideIndexExpanded,
    itemIdsOnLastEditorChange: opened.itemIdsOnLastEditorChange,
  })
  expect(afterDrop.errors).toEqual([])
  expect(
    {
      promoted: droppedLog.editingPromoted,
      idx: corpus.findIndex(i => i.id == droppedLog.id),
      visible: corpus.findIndex(i => i.id == droppedLog.id) < afterDrop.hideIndex,
      passes: afterDrop.passes,
    },
    'non-matching log saved past cutoff is promoted directly below target and kept visible',
  ).toEqual({ promoted: true, idx: 6, visible: true, passes: 2 })

  // 2. Near move: an in-place log whose step starts at or below prior cutoff stays unpromoted in place
  const subLogs = _.times(15, i =>
    item(`sub_${i}`, NOW - (50 + i) * HOUR, { log: true, firstTagMatch: false, tagMatches: 1, ...topicMatching }),
  )
  const nearCorpus = [
    ..._.times(5, i => item(`np_${i}`, NOW - 1000 * HOUR, { pinned: true, aboveFold: true })),
    item('ntopic', NOW + 2, {
      target: true,
      uniqueLabel: '#topic',
      target_nesting: 0,
      firstTagMatch: true,
      tagMatches: 1,
      labelMatch: true,
      prefixMatch: true,
      ...topicMatching,
    }),
    ..._.times(20, i =>
      item(`nm_${i}`, NOW - (i + 1) * HOUR, { log: true, firstTagMatch: true, tagMatches: 1, ...topicMatching }),
    ),
    ...subLogs,
  ]
  const nearInit = runRanking({ items: nearCorpus, text: '#topic', lastRankedQuery: '', editorTextModified: true })
  const nearLog = nearCorpus[7]
  nearLog.editing = true
  // expand to end of first step (16): next step [16, 36) starts at 16 <= 16, holding destination index 25
  const nearExpanded = nearInit.toggles[0].end
  expect(nearExpanded).toBe(16)
  nearLog.firstTagMatch = false
  const afterNear = runRanking({
    items: nearCorpus,
    text: '#topic',
    lastRankedQuery: nearInit.lastRankedQuery,
    hideIndex: nearExpanded,
    hideIndexExpanded: true,
    itemIdsOnLastEditorChange: nearInit.itemIdsOnLastEditorChange,
  })
  expect(afterNear.errors).toEqual([])
  expect(afterNear.passes, 'near move does not restart').toBe(1)
  expect(nearLog.editingPromoted, 'near move stays unpromoted').toBe(false)
  const nearIdx = nearCorpus.findIndex(i => i.id == nearLog.id)
  expect(nearIdx, 'near move stays in time order among subtag logs (not promoted to 6)').toBe(25)
  expect(nearIdx).toBeLessThan(afterNear.hideIndex)

  // 3. Leading slash (' /needle' -> '/needle') disables search while rankedQuery stays equal: promoted into view
  const slashOldLog = item('slash_old', NOW - 500 * HOUR, {
    log: true,
    editing: true,
    matching: true,
    matchingTerms: ['/needle'],
    aboveFold: false,
  })
  const slashCorpus = [
    ..._.times(5, i => item(`sp_${i}`, NOW - 1000 * HOUR, { pinned: true, aboveFold: true })),
    slashOldLog,
    ..._.times(40, i => item(`sn_${i}`, NOW - (i + 1) * HOUR, { matching: false, aboveFold: false })),
  ]
  const slashBefore = runRanking({
    items: slashCorpus,
    text: ' /needle',
    lastRankedQuery: '/needle',
    context: [],
    listing: [],
    hideIndex: 6,
    itemIdsOnLastEditorChange: slashCorpus.map(i => i.id),
  })
  expect(slashBefore.passes).toBe(1)
  expect(slashOldLog.editingPromoted).toBe(false)

  // removing the leading space disables matching (terms = []) while rankedQuery stays '/needle'
  slashOldLog.matching = false
  slashOldLog.matchingTerms = []
  const slashAfter = runRanking({
    items: slashCorpus,
    text: '/needle',
    lastRankedQuery: slashBefore.lastRankedQuery,
    context: [],
    listing: [],
    hideIndex: 6,
    itemIdsOnLastEditorChange: slashBefore.itemIdsOnLastEditorChange,
    editorTextModified: true,
  })
  expect(slashAfter.errors).toEqual([])
  expect(slashAfter.passes, 'leading-slash drop promotes and restarts').toBe(2)
  expect(slashOldLog.editingPromoted, 'old log hidden by leading slash is promoted').toBe(true)
  const slashIdx = slashCorpus.findIndex(i => i.id == slashOldLog.id)
  expect(slashIdx, 'promoted log ranks right after global pins').toBe(5)
  expect(slashIdx).toBeLessThan(slashAfter.hideIndex)
})

test('an in-place log in the same step as a counting editor stays unpromoted when that step raises the cutoff past it', () => {
  const mk = (i: number, state: object = {}) => item(`s_${i}`, NOW - i * HOUR, state)
  const steps = [
    { start: 5, end: 15 },
    { start: 15, end: 35 },
    { start: 35, end: 52 },
  ]

  // 1. Non-log editor (38) and deeper in-place log (45) in the same step [35, 52), with prior cutoff (15) below step.start:
  // the non-log editor raises hideIndexMinimal to 52, so the log at 45 is already in view and must stay unpromoted
  const withNonLog = _.times(52, i =>
    mk(i, i == 38 ? { editing: true } : i == 45 ? { log: true, editing: true } : { log: true }),
  )
  const nonLogRes = runFloor({ items: withNonLog, toggles: steps, hideIndex: 15 })
  expect(
    {
      restarted: nonLogRes.restarted,
      promoted: withNonLog[45].editingPromoted,
      hideIndexMinimal: nonLogRes.hideIndexMinimal,
      hideIndex: nonLogRes.hideIndex,
    },
    'in-place log covered by a non-log editor in the same step stays unpromoted without restarting',
  ).toEqual({ restarted: false, promoted: false, hideIndexMinimal: 52, hideIndex: 52 })

  // 2. Promoted log editor (38) and deeper in-place log (45) in the same step [35, 52), prior cutoff 15: same result
  const withPromoted = _.times(52, i =>
    mk(
      i,
      i == 38 ? { log: true, editing: true, editingPromoted: true } : i == 45 ? { log: true, editing: true } : { log: true },
    ),
  )
  const promotedRes = runFloor({ items: withPromoted, toggles: steps, hideIndex: 15 })
  expect(
    {
      restarted: promotedRes.restarted,
      promoted: withPromoted[45].editingPromoted,
      hideIndexMinimal: promotedRes.hideIndexMinimal,
      hideIndex: promotedRes.hideIndex,
    },
    'in-place log covered by a promoted editor in the same step stays unpromoted without restarting',
  ).toEqual({ restarted: false, promoted: false, hideIndexMinimal: 52, hideIndex: 52 })

  // 3. Full ranking under #log after a manual hide click lowers hideIndex below [15, 35):
  // 5 global pins (0..4), 12 #_log/pin (5..16), non-log editor (17), and 35 #log items (18..52) with log at 24 edited in place
  const logMatching = { matching: true, matchingTerms: ['#log'], aboveFold: false }
  const pins = _.times(5, i => item(`lp_${i}`, NOW - 1000 * HOUR, { pinned: true, aboveFold: true }))
  const logPins = _.times(12, i =>
    item(`lpm_${String(i).padStart(2, '0')}`, NOW - 900 * HOUR, {
      pinnedMatch: true,
      pinnedMatchTerm: `#_log/pin/${String(i).padStart(2, '0')}`,
      ...logMatching,
    }),
  )
  const nonLogEdit = item('non_log_edit', NOW, { editing: true, aboveFold: false })
  const logs = _.times(35, i =>
    item(`log_${i}`, NOW - (i + 1) * HOUR, {
      log: true,
      editing: i == 6,
      firstTagMatch: true,
      tagMatches: 1,
      ...logMatching,
    }),
  )
  const inPlaceLog = logs[6]
  const corpus = [...pins, ...logPins, nonLogEdit, ...logs]

  const res = runRanking({
    items: corpus,
    text: '#log',
    lastRankedQuery: '#log',
    hideIndex: 10,
    itemIdsOnLastEditorChange: corpus.map(i => i.id),
  })
  expect(res.errors).toEqual([])
  const logIdx = corpus.findIndex(i => i.id == inPlaceLog.id)
  expect(
    { passes: res.passes, promoted: inPlaceLog.editingPromoted, logIdx, hideIndex: res.hideIndex },
    'in-place log stays in time order at index 24 without promotion when step [15, 35) already reveals it',
  ).toEqual({ passes: 1, promoted: false, logIdx: 24, hideIndex: 35 })
  expect(logIdx).toBeLessThan(res.hideIndex)
})

test('an in-place log pinned above a newly unique target stays in time order after target trimming (review 8)', () => {
  // Review 8 finding 2: under #topic with 2 notes labeled #topic, older edited draft carries #_log #_topic/pin/a,
  // 35 notes carry #_topic/pin/b, and 16 newer logs carry #_topic/pin/z. Saving the draft as #log draft #topic #_topic/pin/z
  // makes the other #topic the unique target at index 52, so target trimming raises hideIndexMinimal to 53 and covers
  // the draft at index 51 without promoting it ahead of its 16 newer peers (index 35).
  const topicMatching = { matching: true, matchingTerms: ['#topic'], aboveFold: false }
  const draft = item('draft', NOW - 100 * HOUR, {
    log: true,
    editing: false,
    pinnedMatch: true,
    pinnedMatchTerm: '#_topic/pin/a',
    firstTagMatch: true,
    tagMatches: 1,
    ...topicMatching,
    aboveFold: true,
  })
  const other = item('other', NOW - 50 * HOUR, {
    firstTagMatch: true,
    tagMatches: 1,
    ...topicMatching,
  })
  const pinBs = _.times(35, i =>
    item(`pinb_${String(i).padStart(2, '0')}`, NOW - (60 + i) * HOUR, {
      pinnedMatch: true,
      pinnedMatchTerm: '#_topic/pin/b',
      ...topicMatching,
      aboveFold: i < 4, // first 5 rows above fold in single column (draft + pinb_00..03)
    }),
  )
  const peerZs = _.times(16, i =>
    item(`peerz_${String(i).padStart(2, '0')}`, NOW - (10 + i) * HOUR, {
      log: true,
      pinnedMatch: true,
      pinnedMatchTerm: '#_topic/pin/z',
      firstTagMatch: true,
      tagMatches: 1,
      ...topicMatching,
    }),
  )
  const all = [draft, other, ...pinBs, ...peerZs]

  // 1. Initial search #topic (2 notes labeled #topic -> no unique target yet), then open draft in place at index 0
  const s0 = runRanking({
    items: all,
    text: '#topic',
    lastRankedQuery: '',
    context: ['#topic'],
    listing: [],
    editorTextModified: true,
  })
  expect(s0.errors).toEqual([])
  expect(all.findIndex(i => i.id == draft.id), 'draft starts at index 0').toBe(0)
  expect(s0.hideIndex, 'initial search shows 15 rows').toBe(15)

  draft.editing = true
  const s1 = runRanking({
    items: all,
    text: '#topic',
    lastRankedQuery: s0.lastRankedQuery,
    context: ['#topic'],
    listing: [],
    hideIndex: s0.hideIndex,
    itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
  })
  expect(s1.errors).toEqual([])
  expect(s1.passes).toBe(1)
  expect(s1.hideIndex, 'opening draft keeps cutoff at 15').toBe(15)
  expect(draft.editingPromoted, 'draft is opened in place').toBe(false)

  // 2. Save draft as `#log draft #topic #_topic/pin/z`: other becomes the unique #topic target at index 52,
  // and draft ranks behind its 16 newer /z peers at index 51
  draft.pinnedMatchTerm = '#_topic/pin/z'
  draft.aboveFold = false
  pinBs[4].aboveFold = true // first 5 rows in single column are now pinb_00..04
  other.target = true
  other.uniqueLabel = '#topic'
  other.target_nesting = 0
  other.labelMatch = true
  other.prefixMatch = true
  const s2 = runRanking({
    items: all,
    text: '#topic',
    lastRankedQuery: s1.lastRankedQuery,
    context: ['#topic'],
    listing: ['#topic'],
    hideIndex: s1.hideIndex,
    itemIdsOnLastEditorChange: s1.itemIdsOnLastEditorChange,
  })
  expect(s2.errors).toEqual([])
  const draftIdx = all.findIndex(i => i.id == draft.id)
  const targetIdx = all.findIndex(i => i.id == other.id)
  expect(
    { passes: s2.passes, promoted: draft.editingPromoted, draftIdx, targetIdx, hideIndex: s2.hideIndex },
    'target trimming raises cutoff to 53 before filtering, leaving pinned draft unpromoted at index 51',
  ).toEqual({ passes: 1, promoted: false, draftIdx: 51, targetIdx: 52, hideIndex: 53 })
})

// --- The route's full ranking, lines and cut, and the oracle for running and acting items ---

const timeTouchStep = source.match(
  /\n {4}let now = Date\.now\(\)\n[\s\S]*?\n {6}idMatchItemIndices\.forEach\(index => \{\n {8}if \(!items\[index\]\.log\) items\[index\]\.time = now \+ 1 \/\/ prioritize\n {6}\}\)\n {4}\}\n/,
)?.[0]
if (!timeTouchStep) throw new Error('timeTouchStep not found in index.svelte')

const fullSortStep = source.match(/\n {6}items = \[\.\.\.items\]\n[\s\S]*?\n {6}hideIndexFromRanking = tailIndex\n/)?.[0]
if (!fullSortStep) throw new Error('fullSortStep not found in index.svelte')

const fullToggleStep = source.match(
  /\n {6}toggles = \[\]\n[\s\S]*?\n {8}console\.error\('invalid hideIndex', hideIndex, items\.length\)\n {6}\}\n/,
)?.[0]
if (!fullToggleStep) throw new Error('fullToggleStep not found in index.svelte')

const toggleItemsStep = source.match(/\n {2}function toggleItems\(index: number\) \{[\s\S]*?\n {2}\}\n/)?.[0]
if (!toggleItemsStep) throw new Error('toggleItems not found in index.svelte')

const toggleItemsFn = new Function(
  'hideIndex',
  'hideIndexMinimal',
  'hideIndexExpanded',
  'index',
  `const checkIfRenderingVisibleItems = () => {}
const updateState = () => {}
${toggleItemsStep.replace('index: number', 'index')}
toggleItems(index)
return { hideIndex, hideIndexExpanded }`,
)

function runToggleItems(state: { hideIndex: number; hideIndexMinimal: number; hideIndexExpanded: boolean }, index: number) {
  return toggleItemsFn(state.hideIndex, state.hideIndexMinimal, state.hideIndexExpanded, index) as {
    hideIndex: number
    hideIndexExpanded: boolean
  }
}

const popStateRestoreStep = source.match(
  /\n {4}if \(!skipScroll\) restoredScrollQuery = editorText\n[\s\S]*?\n {6}if \(record\) record\.lastVisible = i < hideIndex\n {4}\}\n/,
)?.[0]
if (!popStateRestoreStep) throw new Error('popStateRestoreStep not found in index.svelte')

const popStateRestoreFn = new Function(
  'items',
  'editorText',
  'state',
  'skipScroll',
  'hideIndex',
  'hideIndexExpanded',
  'allowNoTargetScroll',
  'targetDeparture',
  'runEditorChange',
  `let restoredScrollQuery = null
let lastEditorChangeTime = Infinity
let ignoreStateOnEditorChange = false
let restoredHideIndex = 0
let lastResult = null
const onEditorChange = (text, keep_times) => {
  lastResult = runEditorChange(text, keep_times, ignoreStateOnEditorChange, restoredHideIndex, hideIndex, hideIndexExpanded)
  items = lastResult.items
  hideIndex = lastResult.hideIndex
  hideIndexExpanded = lastResult.hideIndexExpanded
}
${popStateRestoreStep}
return { ...lastResult, items, hideIndex, hideIndexExpanded, allowNoTargetScroll }`,
)

// a closed line in words, as its (hidden) count element says it: how many items one press of it opens
const showLabel = (toggle: { start: number; end: number }, hideIndex: number) => `show ${toggle.end - hideIndex} items`

type ToggleEntry = { start: number; end: number; positionBased?: boolean; type?: string }
type FullInput = {
  items: any[]
  text: string
  context?: string[]
  listing?: string[]
  listingItemId?: string | null
  idMatchIds?: string[]
  keep_times?: boolean
  lastRankedQuery?: string | null
  targetDeparture?: TargetDepartureState
  hideIndex?: number
  hideIndexExpanded?: boolean
  ignoreStateOnEditorChange?: boolean
  itemIdsOnLastEditorChange?: string[]
  editorTextModified?: boolean
  sessionTime?: number
  restoredHideIndex?: number
  now?: number
  layoutConfig?: Omit<LayoutConfig, 'hideIndex'>
}
type FullResult = {
  items: any[]
  toggles: ToggleEntry[]
  hideIndex: number
  hideIndexExpanded: boolean
  hideIndexMinimal: number
  hideIndexFromRanking: number
  hideIndexForSession: number
  itemIdsOnLastEditorChange: string[]
  lastRankedQuery: string
  topMovers: number[]
  errors: string[]
  passes: number
}

const liveFullPass = new Function(
  'items',
  'text',
  'context',
  'listing',
  'listingItemIndex',
  'idMatchItemIndices',
  'keep_times',
  'lastRankedQuery',
  'hideIndex',
  'hideIndexExpanded',
  'ignoreStateOnEditorChange',
  'itemIdsOnLastEditorChange',
  'editorTextModified',
  'sessionTime',
  'restoredHideIndex',
  'curNow',
  'layoutConfig',
  'layoutItems',
  '_',
  'console',
  'comparePinTerm',
  'preserveExpandedHideIndex',
  'targetDeparture',
  'resetTargetDeparture',
  'restart',
  `const Date = { now: () => curNow }
let regroupTimeRowsPending = false
let hideIndexFromRanking = 0
let hideIndexMinimal = 0
let hideIndexForSession = 0
let toggles = []
let editingItems = []
let indexFromId = new Map()
let oldestTime = Infinity
let topMovers = []
let lastEditorChangeTime = Infinity
let editorChangeInput = null
let restartTextModified = false
const remote = false
const typedInput = false
const editorText = text
const target = items.find(i => i.target) ?? null
const updateItemLayout = () => {
  editingItems = []
  indexFromId = new Map()
  oldestTime = Infinity
  for (let i = 0; i < items.length; i++) {
    items[i].index = i
    indexFromId.set(items[i].id, i)
    if (items[i].editing) editingItems.push(i)
    if (items[i].time < oldestTime) oldestTime = items[i].time
  }
  if (layoutConfig) {
    const layout = layoutItems(items, { ...layoutConfig, hideIndex })
    topMovers = layout.topMovers
    oldestTime = layout.oldestTime
  }
}
const onEditorChange = (nextText, nextKeep) =>
  restart(items, nextText, nextKeep, lastRankedQuery, restartTextModified)
${timeTouchStep}
${fullSortStep}
      updateItemLayout()
${fullToggleStep}
return {
  items,
  toggles,
  hideIndex,
  hideIndexExpanded,
  hideIndexMinimal,
  hideIndexFromRanking,
  hideIndexForSession,
  itemIdsOnLastEditorChange,
  lastRankedQuery,
  topMovers,
}`,
)

function runLiveFull(state: FullInput): FullResult {
  let passes = 0
  const errors: string[] = []
  const log = { error: (...args: unknown[]) => void errors.push(args.join(' ')) }
  const curNow = state.now ?? NOW
  const context = state.context ?? (state.text == '#log' || !state.text ? [] : [state.text])
  const listing = state.listing ?? (state.text == '#log' || !state.text ? [] : [state.text])
  const targetDeparture = state.targetDeparture ?? createTargetDepartureState()
  const exec = (
    curItems: any[],
    curText: string,
    curKeep: boolean,
    curLastQ: string | null,
    curModified: boolean,
  ): Omit<FullResult, 'errors' | 'passes'> => {
    passes++
    if (passes > 5) throw new Error('runLiveFull exceeded 5 passes')
    const listingItemIndex = state.listingItemId ? curItems.findIndex(i => i.id == state.listingItemId) : -1
    const idMatchItemIndices = (state.idMatchIds ?? [])
      .map(id => curItems.findIndex(i => i.id == id))
      .filter(idx => idx >= 0)
    return liveFullPass(
      curItems,
      curText,
      context,
      listing,
      listingItemIndex,
      idMatchItemIndices,
      curKeep,
      curLastQ,
      state.hideIndex ?? 0,
      state.hideIndexExpanded ?? false,
      state.ignoreStateOnEditorChange ?? false,
      state.itemIdsOnLastEditorChange ?? [],
      curModified,
      state.sessionTime ?? curNow + 1,
      state.restoredHideIndex ?? 0,
      curNow,
      state.layoutConfig ?? null,
      layoutItems,
      _,
      log,
      comparePinTerm,
      preserveExpandedHideIndex,
      targetDeparture,
      resetTargetDeparture,
      (nextItems: any[], nextText: string, nextKeep: boolean, nextLastQ: string, carriedModified: boolean) =>
        exec(nextItems, nextText, nextKeep, nextLastQ, carriedModified),
    )
  }
  const res = exec(
    state.items,
    state.text,
    state.keep_times ?? false,
    state.lastRankedQuery ?? state.text.trim().toLowerCase(),
    state.editorTextModified ?? false,
  )
  return { ...res, errors, passes }
}

// The oracle: running and acting have no rank, prominence, or time touch of their own (2026-12-13),
// so a list ranks — keeping every item's own time, lines, and cut — identically to the same list
// with its running and acting items idle.
const cloneItems = (list: any[]) =>
  list.map(it => ({
    ...it,
    matchingTerms: [...it.matchingTerms],
    matchingTermsSecondary: [...it.matchingTermsSecondary],
    missingTags: [...it.missingTags],
    danglingTags: [...(it.danglingTags ?? [])],
  }))

const asIdle = (list: any[]) =>
  cloneItems(list).map(it => ({
    ...it,
    running: 0,
    acting: '',
  }))

const shapeOf = (res: FullResult) => ({
  order: res.items.map(i => i.id),
  times: res.items.map(i => i.time),
  toggles: res.toggles.map(t => ({
    start: t.start,
    end: t.end,
    positionBased: Boolean(t.positionBased),
    type: t.type ?? null,
  })),
  hideIndex: res.hideIndex,
  hideIndexMinimal: res.hideIndexMinimal,
  hideIndexFromRanking: res.hideIndexFromRanking,
  hideIndexForSession: res.hideIndexForSession,
  errors: res.errors,
})

const closedShowLabelOf = (res: FullResult): string | null => {
  const closed = res.toggles.find(t => t.start <= res.hideIndex && res.hideIndex < t.end)
  return closed ? showLabel(closed, res.hideIndex) : null
}

function assertMatchesOracle(input: FullInput, label: string) {
  const live = runLiveFull({ ...input, items: cloneItems(input.items) })
  const oracle = runLiveFull({ ...input, items: asIdle(input.items) })
  expect(shapeOf(live), `${label}: order, times, lines, and cut match the same list with its running and acting items idle`).toEqual(
    shapeOf(oracle),
  )
  return { live, oracle }
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const VIEW_MODES = [
  'empty',
  'search_match',
  'search_no_match',
  'target_leaf',
  'target_children',
  'target_listing',
  'multi_target',
  'log_view',
] as const

function generateViewCase(rng: () => number, mode: (typeof VIEW_MODES)[number]): FullInput {
  const DAY = 24 * HOUR
  const now = NOW + Math.floor(rng() * 100_000)
  const sessionTime = now - Math.floor(rng() * 30 * 60 * 1000)
  const count = 4 + Math.floor(rng() * 16)
  const items: any[] = []
  let text = ''
  let context: string[] = []
  let listing: string[] = []
  let listingItemId: string | null = null
  const idMatchIds: string[] = []

  const randTime = () => {
    const bucket = rng()
    if (bucket < 0.25) return sessionTime + Math.floor(rng() * Math.max(1, now - sessionTime))
    if (bucket < 0.55) return sessionTime - Math.floor(rng() * 6 * HOUR) - 1000
    if (bucket < 0.85) return now - (1 + Math.floor(rng() * 15)) * DAY
    return now - (30 + Math.floor(rng() * 180)) * DAY
  }

  for (let i = 0; i < count; i++) {
    const log = rng() < (mode == 'log_view' ? 0.55 : 0.18)
    const dotted = !log && rng() < 0.04
    const pinned = !dotted && !log && rng() < 0.12
    const editing = rng() < 0.07
    const editingPromoted = editing && log && rng() < 0.4
    const actRoll = rng()
    items.push(
      item(`i_${i}`, randTime(), {
        log,
        dotted,
        dotTerm: dotted ? `#_pin/dot/${i}` : '',
        pinned,
        pinTerm: pinned ? `#_pin/${i}` : '',
        editing,
        editingPromoted,
        hasError: rng() < 0.08,
        previewable: rng() < 0.07,
        pushable: rng() < 0.09,
        missingTags: rng() < 0.1 ? ['#missing_x'] : [],
        running: actRoll < 0.2 ? (rng() < 0.25 ? 2 : 1) : 0,
        acting: actRoll >= 0.12 && actRoll < 0.28 ? 'agent: working' : '',
        aboveFold: i < 4 ? rng() < 0.7 : rng() < 0.15,
      }),
    )
  }

  if (mode == 'search_match') {
    text = 'needle'
    for (let i = 0; i < items.length; i++) {
      if (i == 0 || rng() < 0.35) {
        const secondary = i > 0 && rng() < 0.25
        items[i].matching = !secondary
        if (secondary) items[i].matchingTermsSecondary = ['needle']
        else {
          items[i].matchingTerms = ['needle']
          items[i].prefixMatch = rng() < 0.4
          items[i].tagMatches = rng() < 0.3 ? 1 : 0
        }
      }
    }
  } else if (mode == 'search_no_match') {
    text = 'nomatch'
  } else if (mode == 'target_leaf' || mode == 'target_children') {
    text = '#t'
    context = ['#t']
    listing = ['#t']
    Object.assign(items[0], {
      pinned: false,
      dotted: false,
      target: true,
      uniqueLabel: '#t',
      target_nesting: 0,
      firstTagMatch: true,
      tagMatches: 1,
      labelMatch: true,
      prefixMatch: true,
      matching: true,
      matchingTerms: ['#t'],
    })
    listingItemId = items[0].id
    if (mode == 'target_leaf' && items.length > 1 && rng() < 0.4) {
      items[1].target_context = true
      items[1].uniqueLabel = '#ctx'
      context = ['#t', '#ctx']
    }
    if (mode == 'target_children') {
      for (let i = 1; i < items.length; i++) {
        if (i <= 2 || rng() < 0.3) {
          items[i].uniqueLabel = i % 2 == 0 ? `#t/c${i}` : `#t/c/d${i}`
          items[i].target_nesting = i % 2 == 0 ? -1 : -2
          items[i].firstTagMatch = rng() < 0.5
          items[i].tagMatches = 1
          items[i].matching = true
          items[i].matchingTerms = ['#t']
          if (rng() < 0.2) {
            items[i].pinnedMatch = true
            items[i].pinnedMatchTerm = `#_t/pin/${i}`
          }
        }
      }
    }
  } else if (mode == 'target_listing') {
    text = '#agenda'
    context = ['#agenda']
    Object.assign(items[0], {
      pinned: false,
      dotted: false,
      target: true,
      uniqueLabel: '#agenda',
      target_nesting: 0,
      firstTagMatch: true,
      tagMatches: 1,
      labelMatch: true,
      prefixMatch: true,
      matching: true,
      matchingTerms: ['#agenda'],
    })
    listingItemId = items[0].id
    const listed: string[] = []
    for (let i = 1; i < Math.min(items.length, 4); i++) {
      if (i == 1 || rng() < 0.5) {
        items[i].uniqueLabel = `#remote_${i}`
        listed.push(`#remote_${i}`)
        if (rng() < 0.3) {
          items[i].matching = true
          items[i].matchingTerms = ['#agenda']
        }
      }
    }
    listing = [...listed.reverse(), '#agenda']
  } else if (mode == 'multi_target') {
    text = 'id:i_0 id:i_1 needle'
    const numTargets = Math.min(items.length, rng() < 0.5 ? 2 : 3)
    for (let i = 0; i < numTargets; i++) {
      Object.assign(items[i], {
        pinned: false,
        dotted: false,
        target: true,
        matching: true,
        matchingTerms: rng() < 0.5 ? [`id:i_${i}`, 'needle'] : [`id:i_${i}`],
      })
      idMatchIds.push(items[i].id)
    }
    for (let i = numTargets; i < items.length; i++) {
      if (rng() < 0.25) {
        items[i].matching = true
        items[i].matchingTerms = ['needle']
      }
    }
  } else if (mode == 'log_view') {
    text = '#log'
    for (const it of items) {
      if (it.log) {
        it.matching = true
        it.firstTagMatch = true
        it.tagMatches = 1
        it.matchingTerms = ['#log']
      }
    }
  }

  if (!items.some(it => it.running || it.acting)) {
    const idx = Math.floor(rng() * items.length)
    if (rng() < 0.5) items[idx].running = 1
    else items[idx].acting = 'agent: acting'
  }

  const editorTextModified = rng() < 0.6
  const hideIndex = editorTextModified ? 0 : Math.floor(rng() * (items.length + 1))
  const priorIds = items.map(i => i.id)
  if (!editorTextModified && rng() < 0.5 && priorIds.length >= 2) {
    const a = Math.floor(rng() * priorIds.length)
    const b = Math.floor(rng() * priorIds.length)
    ;[priorIds[a], priorIds[b]] = [priorIds[b], priorIds[a]]
  }
  return {
    items,
    text,
    context,
    listing,
    listingItemId,
    idMatchIds,
    keep_times: rng() < 0.2,
    lastRankedQuery: editorTextModified ? (rng() < 0.5 ? '' : 'prev') : text.trim().toLowerCase(),
    hideIndex,
    itemIdsOnLastEditorChange: editorTextModified ? [] : priorIds,
    editorTextModified,
    sessionTime,
    now,
    restoredHideIndex: rng() < 0.15 ? Math.floor(rng() * (items.length + 1)) : 0,
  }
}

test('oracle: generated lists across all eight views rank identically with running and acting items idle', () => {
  const rng = mulberry32(20261130)
  for (const mode of VIEW_MODES) {
    for (let t = 0; t < 50; t++) {
      const c = generateViewCase(rng, mode)
      assertMatchesOracle(c, `${mode}#${t}`)
    }
  }
})

// --- The eight sequences of the three reviews (plus R0 #5 listing and R1 #2 multi-target) ---

test('review 0 #1: empty box with two runs (and folded companion) keeps times and matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const mkCorpus = () => [
    item('R', NOW - 1000, { aboveFold: true }),
    item('S', NOW - 5 * HOUR),
    item('T', NOW - 6 * HOUR),
  ]

  // Open empty box: R is touched in session, S and T are older.
  // R starts running, then older S starts running: neither changes time or order; S stays hidden with T.
  const list = mkCorpus()
  const s0 = assertMatchesOracle({ items: list, text: '', sessionTime: SESSION, editorTextModified: true, now: NOW }, 'R0#1 s0').live
  expect([s0.items.slice(0, s0.hideIndex).map(i => i.id), closedShowLabelOf(s0)]).toEqual([['R'], 'show 2 items'])

  s0.items.find(i => i.id == 'R').running = 1
  const s1 = assertMatchesOracle(
    {
      items: s0.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: s0.hideIndex,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#1 s1 (R starts)',
  ).live
  expect([s1.items.slice(0, s1.hideIndex).map(i => i.id), closedShowLabelOf(s1), s1.items.find(i => i.id == 'R').time]).toEqual([
    ['R'],
    'show 2 items',
    NOW - 1000,
  ])

  s1.items.find(i => i.id == 'S').running = 1
  const s2 = assertMatchesOracle(
    {
      items: s1.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: s1.hideIndex,
      itemIdsOnLastEditorChange: s1.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#1 s2 (older S starts)',
  ).live
  expect([s2.items.slice(0, s2.hideIndex).map(i => i.id), closedShowLabelOf(s2), s2.items.find(i => i.id == 'S').time]).toEqual([
    ['R'],
    'show 2 items',
    NOW - 5 * HOUR,
  ])

  // Even when R is idle and S starts running later (NOW + 100 > R.time), S keeps its own older time and stays behind R.
  const idleS = mkCorpus()
  const i0 = assertMatchesOracle({ items: idleS, text: '', sessionTime: SESSION, editorTextModified: true, now: NOW }, 'R0#1 idle s0').live
  i0.items.find(i => i.id == 'S').running = 1
  const i1 = assertMatchesOracle(
    {
      items: i0.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: i0.hideIndex,
      itemIdsOnLastEditorChange: i0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#1 idle s1 (older S keeps place behind idle R)',
  ).live
  expect([i1.items.slice(0, i1.hideIndex).map(i => i.id), closedShowLabelOf(i1), i1.items.find(i => i.id == 'S').time]).toEqual([
    ['R'],
    'show 2 items',
    NOW - 5 * HOUR,
  ])

  // Folded companion: user folds the session line (hideIndex = 0), then R and S start running.
  // Stays closed at 0 with `show 1 items` (only R is in the session fold; S stays in the older tail).
  const f1Items = cloneItems(s0.items)
  f1Items.find(i => i.id == 'R').running = 1
  const f1 = assertMatchesOracle(
    {
      items: f1Items,
      text: '',
      sessionTime: SESSION,
      hideIndex: 0,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#1 folded R starts',
  ).live
  f1.items.find(i => i.id == 'S').running = 1
  const f2 = assertMatchesOracle(
    {
      items: f1.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: f1.hideIndex,
      itemIdsOnLastEditorChange: f1.itemIdsOnLastEditorChange,
      now: NOW + 200,
    },
    'R0#1 folded S starts',
  ).live
  expect([f2.hideIndex, closedShowLabelOf(f2)]).toEqual([0, 'show 1 items'])
})

test('review 0 #2: leaf target with touched note, hidden run starts then finishes stays hidden and matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const list = [
    item('T', NOW, { target: true, uniqueLabel: '#t', target_nesting: 0, matching: true, aboveFold: true }),
    item('S', NOW - 1000, { aboveFold: true }),
    item('R', NOW - 5 * HOUR),
  ]
  const s0 = assertMatchesOracle(
    { items: list, text: '#t', listingItemId: 'T', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R0#2 s0',
  ).live
  expect(s0.items.slice(0, s0.hideIndex).map(i => i.id)).toEqual(['T', 'S'])

  s0.items.find(i => i.id == 'R').running = 1
  const s1 = assertMatchesOracle(
    {
      items: s0.items,
      text: '#t',
      listingItemId: 'T',
      sessionTime: SESSION,
      hideIndex: s0.hideIndex,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#2 s1 (R starts)',
  ).live
  expect([s1.items.slice(0, s1.hideIndex).map(i => i.id), s1.items.find(i => i.id == 'R').time], 'hidden older runner stays hidden at its own time').toEqual([
    ['T', 'S'],
    NOW - 5 * HOUR,
  ])

  s1.items.find(i => i.id == 'R').running = 0
  const s2 = assertMatchesOracle(
    {
      items: s1.items,
      text: '#t',
      listingItemId: 'T',
      sessionTime: SESSION,
      hideIndex: s1.hideIndex,
      itemIdsOnLastEditorChange: s1.itemIdsOnLastEditorChange,
      now: NOW + 200,
    },
    'R0#2 s2 (R finishes)',
  ).live
  expect([s2.items.slice(0, s2.hideIndex).map(i => i.id), s2.items.find(i => i.id == 'R').time], 'still hidden at its own time after run ends').toEqual([
    ['T', 'S'],
    NOW - 5 * HOUR,
  ])
})

test('review 0 #3: visible diagnostics (missing tag under leaf target, non-log error under #log) match oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  // (3a) Leaf target T + missing-tag diagnostic D + older R starts running: D stays prominent above R,
  //      and R keeps its older time in the 1-day tail with O (no session line created for R).
  const leafList = [
    item('T', NOW, { target: true, uniqueLabel: '#t', target_nesting: 0, matching: true, aboveFold: true }),
    item('D', NOW - 10 * HOUR, { missingTags: ['#missing'], aboveFold: true }),
    item('R', NOW - 5 * HOUR),
    item('O', NOW - 8 * HOUR),
  ]
  const l0 = assertMatchesOracle(
    { items: leafList, text: '#t', listingItemId: 'T', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R0#3a s0',
  ).live
  expect(l0.items.slice(0, l0.hideIndex).map(i => i.id)).toEqual(['T', 'D'])
  l0.items.find(i => i.id == 'R').running = 1
  const l1 = assertMatchesOracle(
    {
      items: l0.items,
      text: '#t',
      listingItemId: 'T',
      sessionTime: SESSION,
      hideIndex: l0.hideIndex,
      itemIdsOnLastEditorChange: l0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#3a s1 (R starts)',
  ).live
  // D stays above the first line (hideIndexFromRanking == 2), R and O share the 1-day line [2, 4).
  expect([l1.hideIndexFromRanking, l1.items.map(i => i.id), closedShowLabelOf(l1), l1.items.find(i => i.id == 'R').time]).toEqual([
    2,
    ['T', 'D', 'R', 'O'],
    'show 2 items',
    NOW - 5 * HOUR,
  ])

  // (3b) #log with running log L, non-log ERROR: E, touched note N: L precedes E; [L, E] open by default.
  const logList = [
    item('L', NOW - 2 * HOUR, { log: true, running: 1, matching: true, firstTagMatch: true, tagMatches: 1, aboveFold: true }),
    item('E', NOW - 3 * HOUR, { hasError: true, aboveFold: true }),
    item('N', NOW - 1000),
  ]
  const g0 = assertMatchesOracle(
    { items: logList, text: '#log', context: [], listing: [], sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R0#3b #log',
  ).live
  expect([g0.items.slice(0, g0.hideIndex).map(i => i.id), g0.toggles[0]]).toEqual([
    ['L', 'E'],
    { start: 0, end: 2, positionBased: true, type: 'unpinned' },
  ])
  expect(showLabel(g0.toggles[0], 0)).toBe('show 2 items')
})

test('review 0 #4: empty box with open in-place #_log editor and older item running keeps order and matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const list = [
    item('D', NOW - 1000, { log: true, editing: true, aboveFold: true }),
    item('O', NOW - 2000, { aboveFold: true }),
    item('R', NOW - 5 * HOUR),
  ]
  const s0 = assertMatchesOracle(
    { items: list, text: '', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R0#4 s0',
  ).live
  expect(s0.items.slice(0, s0.hideIndex).map(i => i.id)).toEqual(['D', 'O'])

  s0.items.find(i => i.id == 'R').running = 1
  const s1 = assertMatchesOracle(
    {
      items: s0.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: s0.hideIndex,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R0#4 s1 (R starts)',
  ).live
  // R keeps its older time (NOW - 5h) behind D and O; D stays unpromoted and visible in [0, 2).
  expect([s1.items.map(i => i.id), s1.hideIndex, s1.items.find(i => i.id == 'R').time]).toEqual([
    ['D', 'O', 'R'],
    2,
    NOW - 5 * HOUR,
  ])
  expect(s1.items.find(i => i.id == 'D').editingPromoted).toBe(false)
})

test('review 0 #5: target #agenda listing #remote with unrelated touched note matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const list = [
    item('agenda', NOW, { target: true, uniqueLabel: '#agenda', target_nesting: 0, matching: true, aboveFold: true }),
    item('remote', NOW - 5 * HOUR, { uniqueLabel: '#remote', running: 1 }),
    item('N', NOW - 1000),
    item('O', NOW - 8 * HOUR),
  ]
  const s0 = assertMatchesOracle(
    {
      items: list,
      text: '#agenda',
      context: ['#agenda'],
      listing: ['#remote', '#agenda'],
      listingItemId: 'agenda',
      sessionTime: SESSION,
      editorTextModified: true,
      now: NOW,
    },
    'R0#5 listing',
  ).live
  // Only #remote sits in the first closed line [1, 2); opening it reveals #remote alone, keeping N hidden behind [2, 3).
  expect([s0.items.slice(0, s0.hideIndex).map(i => i.id), closedShowLabelOf(s0), s0.items.find(i => i.id == 'remote').time]).toEqual([
    ['agenda'],
    'show 1 items',
    NOW - 5 * HOUR,
  ])
  expect(s0.toggles[0]).toMatchObject({ start: 1, end: 2, positionBased: true })
})

test('review 1 #1a: leaf target pushable+running P clears pushable while folded matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const list = [
    item('T', NOW, { target: true, uniqueLabel: '#t', target_nesting: 0, matching: true, aboveFold: true }),
    item('P', NOW - 2000, { pushable: true, running: 1, aboveFold: true }),
    item('R', NOW - 3000, { running: 1 }),
    item('N', NOW - 4000),
    item('O', NOW - 8 * HOUR),
  ]
  const s0 = assertMatchesOracle(
    { items: list, text: '#t', listingItemId: 'T', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R1#1a s0',
  ).live
  // Fold session toggle [2, 4) -> hideIndex = 2 ([T, P] visible, [R, N] hidden behind `show 2 items`).
  const foldedHide = 2
  expect(showLabel({ start: 2, end: 4 }, foldedHide)).toBe('show 2 items')

  s0.items.find(i => i.id == 'P').pushable = false
  const s1 = assertMatchesOracle(
    {
      items: s0.items,
      text: '#t',
      listingItemId: 'T',
      sessionTime: SESSION,
      hideIndex: foldedHide,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R1#1a s1 (P.pushable clears)',
  ).live
  // Order stays [T, P, R, N, O] by their own times, visible prefix [T, P] unchanged: cut stays 2 and N is NOT revealed.
  expect([s1.items.slice(0, s1.hideIndex).map(i => i.id), closedShowLabelOf(s1)]).toEqual([
    ['T', 'P'],
    'show 2 items',
  ])
})

test('review 1 #1b: empty box with older running R and pushable P clears pushable while folded matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const list = [
    item('P', NOW - 1000, { pushable: true, aboveFold: true }),
    item('R', NOW - 5 * HOUR, { running: 1 }),
    item('N', NOW - 2000),
    item('O', NOW - 8 * HOUR),
  ]
  const s0 = assertMatchesOracle(
    { items: list, text: '', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R1#1b s0',
  ).live
  // Session line is [1, 2) (N alone; older running R keeps its time in [2, 4)). Fold -> hideIndex = 1.
  const foldedHide = 1
  expect(showLabel({ start: 1, end: 2 }, foldedHide)).toBe('show 1 items')

  // Clear P.pushable: P (NOW - 1000) still beats N (NOW - 2000) and older running R (NOW - 5h),
  // so visible prefix ['P'] is unchanged and hideIndex stays 1.
  s0.items.find(i => i.id == 'P').pushable = false
  const s1 = assertMatchesOracle(
    {
      items: s0.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: foldedHide,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R1#1b s1 (P.pushable clears)',
  ).live
  expect([s1.items.slice(0, s1.hideIndex).map(i => i.id), closedShowLabelOf(s1)]).toEqual([['P'], 'show 1 items'])
})

test('review 1 #1c: leaf target pinned P deleted while session runner S is visible and older runner R stays hidden matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const list = [
    item('P', NOW - 10 * HOUR, { pinned: true, pinTerm: '#_pin/a', aboveFold: true }),
    item('T', NOW, { target: true, uniqueLabel: '#t', target_nesting: 0, matching: true, aboveFold: true }),
    item('S', NOW - 1000, { running: 1 }),
    item('R', NOW - 5 * HOUR, { running: 1 }),
    item('O', NOW - 8 * HOUR),
  ]
  const s0 = assertMatchesOracle(
    { items: list, text: '#t', listingItemId: 'T', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R1#1c s0',
  ).live
  expect([s0.items.slice(0, s0.hideIndex).map(i => i.id), closedShowLabelOf(s0)]).toEqual([['P', 'T', 'S'], 'show 2 items'])

  // Delete P at index 0 (route decrements hideIndex 3 -> 2 before re-ranking)
  const afterDelete = cloneItems(s0.items)
  afterDelete.splice(0, 1)
  const s1 = assertMatchesOracle(
    {
      items: afterDelete,
      text: '#t',
      listingItemId: 'T',
      sessionTime: SESSION,
      hideIndex: s0.hideIndex - 1,
      itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'R1#1c s1 (P deleted)',
  ).live
  // Reader keeps [T, S] visible (S is in session by its own time); older runner R stays hidden with O.
  expect([s1.items.slice(0, s1.hideIndex).map(i => i.id), closedShowLabelOf(s1)]).toEqual([['T', 'S'], 'show 2 items'])
})

test('review 1 #2: multi-target query id:a id:b needle keeps target order idle and with older runner hidden', () => {
  const SESSION = NOW - 10 * 60 * 1000
  const mk = (runningR: number) => [
    item('a', NOW - 5 * HOUR, { target: true, matching: true, matchingTerms: ['id:a', 'needle'], aboveFold: true }),
    item('b', NOW - 4 * HOUR, { target: true, matching: true, matchingTerms: ['id:b'], missingTags: ['#m'], aboveFold: true }),
    item('R', NOW - 8 * HOUR, { running: runningR }),
    item('O', NOW - 9 * HOUR),
  ]
  const idle = assertMatchesOracle(
    { items: mk(0), text: 'id:a id:b needle', context: [], listing: [], idMatchIds: ['a', 'b'], sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R1#2 idle',
  ).live
  expect(idle.items.slice(0, 2).map(i => i.id)).toEqual(['a', 'b'])

  const active = assertMatchesOracle(
    { items: mk(1), text: 'id:a id:b needle', context: [], listing: [], idMatchIds: ['a', 'b'], sessionTime: SESSION, editorTextModified: true, now: NOW },
    'R1#2 active',
  ).live
  expect([active.items.slice(0, active.hideIndex).map(i => i.id), closedShowLabelOf(active)]).toEqual([
    ['a', 'b'],
    'show 2 items',
  ])
})

test('review 2: Back to leaf target with saved cut 2 after 1 or 2 older runs started while away keeps them hidden and matches oracle', () => {
  const SESSION = NOW - 10 * 60 * 1000
  for (const runners of [['R1'], ['R1', 'R2']] as const) {
    const list = [
      item('T', NOW, { target: true, uniqueLabel: '#t', target_nesting: 0, matching: true, aboveFold: true }),
      item('S', NOW - 1000, { aboveFold: true }),
      item('R1', NOW - 5 * HOUR),
      item('R2', NOW - 6 * HOUR),
      item('O', NOW - 8 * HOUR),
    ]
    const beforeLeave = assertMatchesOracle(
      { items: list, text: '#t', listingItemId: 'T', sessionTime: SESSION, editorTextModified: true, now: NOW },
      `R2 (${runners.length}) before leave`,
    ).live
    const savedCut = beforeLeave.hideIndex
    expect([savedCut, beforeLeave.items.slice(0, savedCut).map(i => i.id)]).toEqual([2, ['T', 'S']])

    // Away from T, start 1 (or 2) runs on older items, then press Back to T: they keep their own times
    // and stay hidden behind the saved cut [T, S].
    const returning = cloneItems(beforeLeave.items)
    for (const id of runners) returning.find(i => i.id == id).running = 1
    const backInput: FullInput = {
      items: returning,
      text: '#t',
      listingItemId: 'T',
      sessionTime: SESSION,
      editorTextModified: true,
      now: NOW + 100,
    }
    const { live: atBack, oracle: oracleBack } = assertMatchesOracle(backInput, `R2 (${runners.length}) Back ranking`)
    atBack.hideIndex = Math.max(atBack.hideIndex, savedCut)
    oracleBack.hideIndex = Math.max(oracleBack.hideIndex, savedCut)
    expect(shapeOf(atBack)).toEqual(shapeOf(oracleBack))

    const expectedVisible = ['T', 'S']
    expect(atBack.items.slice(0, atBack.hideIndex).map(i => i.id), 'immediately after Back: older runs stay hidden').toEqual(
      expectedVisible,
    )

    // Unchanged passive ranking immediately after Back: visible list does not change.
    const afterPassive = assertMatchesOracle(
      {
        items: atBack.items,
        text: '#t',
        listingItemId: 'T',
        sessionTime: SESSION,
        hideIndex: atBack.hideIndex,
        itemIdsOnLastEditorChange: atBack.itemIdsOnLastEditorChange,
        now: NOW + 100,
      },
      `R2 (${runners.length}) passive after Back`,
    ).live
    expect(afterPassive.items.slice(0, afterPassive.hideIndex).map(i => i.id), 'unchanged after passive ranking').toEqual(
      expectedVisible,
    )
  }
})

test('fresh load with closed session fold: a newly prominent item (pushable or missing tag) rises above the fold without opening it, while a reorder within the visible prefix still opens it', () => {
  const SESSION = NOW - 1
  const openToggles = (res: FullResult) => res.toggles.filter(t => t.start < res.hideIndex)

  // 1. Fresh empty-box load: pinned A visible, welcome touches S (creating the closed session fold
  //    `show 1 items`, since running/acting no longer touch time) and marks older R running/acting
  //    (R stays behind in the older tail), then distinct unpinned X marked pushable -> X rises above
  //    the closed session fold without opening it.
  for (const active of [{ running: 1 }, { acting: 'agent: reading' }] as const) {
    const list = [
      item('A', NOW - 10 * HOUR, { pinned: true, pinTerm: '#_pin', aboveFold: true }),
      item('S', NOW - 1 * HOUR),
      item('R', NOW - 2 * HOUR),
      item('X', NOW - 3 * HOUR),
      item('O', NOW - 4 * HOUR),
    ]
    const s0 = assertMatchesOracle(
      { items: list, text: '', sessionTime: SESSION, editorTextModified: true, now: NOW },
      `fresh-fold init (${'running' in active ? 'running' : 'acting'})`,
    ).live
    expect([s0.items.slice(0, s0.hideIndex).map(i => i.id), openToggles(s0)]).toEqual([['A'], []])

    s0.items.find(i => i.id == 'S').time = NOW + 100
    Object.assign(s0.items.find(i => i.id == 'R'), active)
    const s1 = assertMatchesOracle(
      {
        items: s0.items,
        text: '',
        sessionTime: SESSION,
        hideIndex: s0.hideIndex,
        itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
        now: NOW + 100,
      },
      `fresh-fold welcome touch + active (${'running' in active ? 'running' : 'acting'})`,
    ).live
    expect([
      s1.items.slice(0, s1.hideIndex).map(i => i.id),
      closedShowLabelOf(s1),
      openToggles(s1),
      s1.items.find(i => i.id == 'R').time,
    ]).toEqual([['A'], 'show 1 items', [], NOW - 2 * HOUR])

    s1.items.find(i => i.id == 'X').pushable = true
    const s2 = assertMatchesOracle(
      {
        items: s1.items,
        text: '',
        sessionTime: SESSION,
        hideIndex: s1.hideIndex,
        itemIdsOnLastEditorChange: s1.itemIdsOnLastEditorChange,
        now: NOW + 200,
      },
      `fresh-fold X.pushable (${'running' in active ? 'running' : 'acting'})`,
    ).live
    expect([s2.items.slice(0, s2.hideIndex).map(i => i.id), closedShowLabelOf(s2), openToggles(s2)]).toEqual([
      ['A', 'X'],
      'show 1 items',
      [],
    ])

    // Contrast: a real reorder WITHIN the already-visible prefix ['A', 'X'] (error item O entering at index 1
    // ahead of X inside prevHideIndex = 2) still trips visibleRankingModified and opens the session fold.
    s2.items.find(i => i.id == 'O').hasError = true
    const s3 = assertMatchesOracle(
      {
        items: s2.items,
        text: '',
        sessionTime: SESSION,
        hideIndex: s2.hideIndex,
        itemIdsOnLastEditorChange: s2.itemIdsOnLastEditorChange,
        now: NOW + 300,
      },
      `fresh-fold visible-prefix reorder (${'running' in active ? 'running' : 'acting'})`,
    ).live
    expect(s3.items.slice(0, s3.hideIndex).map(i => i.id)).toEqual(['A', 'O', 'X', 'S'])
  }

  // 2. Startup missing tag (populated after initialize()'s first onEditorChange('') -> V19):
  //    older M with missing tag rises above the closed session fold (holding S) without opening it,
  //    while welcome runner R keeps its older time behind both.
  const listV19 = [
    item('A', NOW - 10 * HOUR, { pinned: true, pinTerm: '#_pin', aboveFold: true }),
    item('S', NOW - 1 * HOUR),
    item('R', NOW - 2 * HOUR),
    item('M', NOW - 3 * HOUR),
  ]
  const m0 = assertMatchesOracle(
    { items: listV19, text: '', sessionTime: SESSION, editorTextModified: true, now: NOW },
    'fresh-fold V19 init (before updateMissingTags)',
  ).live
  expect(m0.itemIdsOnLastEditorChange).toEqual(['A', 'S', 'R', 'M'])
  m0.items.find(i => i.id == 'M').missingTags = ['#missing']
  m0.items.find(i => i.id == 'S').time = NOW + 100
  m0.items.find(i => i.id == 'R').running = 1
  const m1 = assertMatchesOracle(
    {
      items: m0.items,
      text: '',
      sessionTime: SESSION,
      hideIndex: m0.hideIndex,
      itemIdsOnLastEditorChange: m0.itemIdsOnLastEditorChange,
      now: NOW + 100,
    },
    'fresh-fold V19 welcome touch + running + startup missing tag',
  ).live
  expect([
    m1.items.slice(0, m1.hideIndex).map(i => i.id),
    closedShowLabelOf(m1),
    openToggles(m1),
    m1.items.find(i => i.id == 'R').time,
  ]).toEqual([['A', 'M'], 'show 1 items', [], NOW - 2 * HOUR])
})

const oneColLayout: Omit<LayoutConfig, 'hideIndex'> = {
  columnCount: 1,
  headerHeight: 100,
  screenHeight: 874,
  defaultItemHeight: 200,
  separatorHeight: 80,
  fixed: false,
  timeString: time => `${Math.floor((NOW - time) / (24 * HOUR))}d`,
}

const sizedItem = (id: string, time: number, height = 200, extra: object = {}) => ({
  ...item(id, time, extra),
  height,
})

// 1-column 50-card fixture from the review table: 1 pin (464 px) + 49 older unpinned cards,
// with N0..N4 in the first 1-day fold ([1, 6)) and Show opened to 6 cards (last = N4 at idx 5).
function openSixFixture() {
  const list = [
    sizedItem('P0', NOW - 10 * 24 * HOUR, 464, { pinned: true, pinTerm: '#_pin', aboveFold: true }),
    ..._.times(5, i => sizedItem(`N${i}`, NOW - (i + 1) * HOUR)),
    ..._.times(44, i => sizedItem(`N${i + 5}`, NOW - (2 * 24 + i) * HOUR)),
  ]
  const init = runLiveFull({
    items: list,
    text: '',
    sessionTime: NOW,
    editorTextModified: true,
    now: NOW,
    layoutConfig: oneColLayout,
  })
  expect([init.hideIndex, init.toggles[0]]).toEqual([1, { start: 1, end: 6 }])
  // Settle layout at the opened cutoff 6 (as the post-Show render layout does)
  layoutItems(init.items, { ...oneColLayout, hideIndex: 6 })
  return {
    items: init.items,
    hideIndex: 6,
    hideIndexMinimal: init.hideIndexMinimal,
    hideIndexExpanded: true,
    itemIdsOnLastEditorChange: init.itemIdsOnLastEditorChange,
  }
}

test('expanded cutoff: review table (pin grows 26 px, newest unpinned card arrives, oldest card arrives)', () => {
  // Pin grows 26 px -> following card (1) is first mover, cutoff stays 6, old 6th card N4 stays at 5.
  {
    const s = openSixFixture()
    s.items[0].height = 490
    const r = runLiveFull({
      items: s.items,
      text: '',
      sessionTime: NOW,
      hideIndex: s.hideIndex,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 100,
      layoutConfig: oneColLayout,
    })
    expect([r.topMovers[0], r.hideIndex, r.items.findIndex(i => i.id == 'N4'), r.hideIndexExpanded]).toEqual([
      1,
      6,
      5,
      true,
    ])
  }

  // Newest unpinned card arrives (remote add advances sessionTime = now + 1000)
  // -> new card is first mover (1) at old cutoff 6, cutoff advances to 7 so old 6th card N4 (index 6) stays open.
  {
    const s = openSixFixture()
    const next = [sizedItem('NEW', NOW + 500, 200), ...s.items]
    const r = runLiveFull({
      items: next,
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s.hideIndex,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([r.topMovers[0], r.hideIndex, r.items.findIndex(i => i.id == 'N4'), r.hideIndexExpanded]).toEqual([
      1,
      7,
      6,
      true,
    ])
    expect(r.errors).toEqual([])
  }

  // Oldest card arrives -> no mover, cutoff stays 6, old 6th card N4 stays at 5.
  {
    const s = openSixFixture()
    const next = [...s.items, sizedItem('OLD', NOW - 1000 * HOUR, 200)]
    const r = runLiveFull({
      items: next,
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s.hideIndex,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([r.topMovers[0], r.hideIndex, r.items.findIndex(i => i.id == 'N4')]).toEqual([next.length, 6, 5])
  }
})

test('expanded cutoff: promotion, deletion, and deep demotion bound', () => {
  // Promotion of a hidden card (N30 jumps to index 1) -> cutoff advances to 7, keeping N4 at index 6 open.
  {
    const s = openSixFixture()
    s.items.find(i => i.id == 'N30').time = NOW + 500
    const r = runLiveFull({
      items: s.items,
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s.hideIndex,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([r.hideIndex, r.items.findIndex(i => i.id == 'N4'), r.items[1].id]).toEqual([7, 6, 'N30'])
  }

  // Deletion inside the opened range (N2 at index 3; route decrements hideIndex 6 -> 5 before ranking)
  // keeps [P0, N0, N1, N3, N4] open; simultaneous promotion (N30 missing tag) advances 5 -> 6 to keep N4.
  {
    const s = openSixFixture()
    s.items.splice(3, 1)
    const r = runLiveFull({
      items: s.items,
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s.hideIndex - 1,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([r.hideIndex, r.items.slice(0, r.hideIndex).map(i => i.id)]).toEqual([5, ['P0', 'N0', 'N1', 'N3', 'N4']])

    const s2 = openSixFixture()
    s2.items.splice(3, 1)
    s2.items.find(i => i.id == 'N30').missingTags = ['#missing']
    const r2 = runLiveFull({
      items: s2.items,
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s2.hideIndex - 1,
      hideIndexExpanded: s2.hideIndexExpanded,
      itemIdsOnLastEditorChange: s2.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([r2.hideIndex, r2.items.findIndex(i => i.id == 'N4'), r2.items[1].id]).toEqual([6, 5, 'N30'])
  }

  // Deep demotion bound: demoting interior N0 or last opened N4 to the bottom of a 50-item list stays bounded
  // (does not open the whole notebook), even alongside a new arrival at index 1.
  {
    for (const demotedId of ['N0', 'N4'] as const) {
      const s = openSixFixture()
      s.items.find(i => i.id == demotedId).time = NOW - 500 * 24 * HOUR
      const r = runLiveFull({
        items: s.items,
        text: '',
        sessionTime: NOW + 1500,
        hideIndex: s.hideIndex,
        hideIndexExpanded: s.hideIndexExpanded,
        itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
        now: NOW + 500,
        layoutConfig: oneColLayout,
      })
      expect(r.items.findIndex(i => i.id == demotedId), `${demotedId} fell to bottom`).toBe(49)
      expect(r.hideIndex, `${demotedId} deep demotion does not open the notebook`).toBe(6)
    }

    const s = openSixFixture()
    s.items.find(i => i.id == 'N0').time = NOW - 500 * 24 * HOUR
    const next = [sizedItem('NEW', NOW + 500, 200), ...s.items]
    const r = runLiveFull({
      items: next,
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s.hideIndex,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([r.hideIndex, r.items.findIndex(i => i.id == 'N4'), r.items.findIndex(i => i.id == 'N0')]).toEqual([
      6,
      5,
      50,
    ])
  }
})

test('expanded cutoff: non-target item under another target stays open across passive prepend', () => {
  const list = [
    sizedItem('P0', NOW - 10 * 24 * HOUR, 464, { pinned: true, pinTerm: '#_pin', aboveFold: true }),
    sizedItem('T', NOW, 200, { target: true, uniqueLabel: '#t', target_nesting: 0, matching: true, labelMatch: true, aboveFold: true }),
    ..._.times(5, i => sizedItem(`N${i}`, NOW - (i + 1) * HOUR)),
    ..._.times(10, i => sizedItem(`N${i + 5}`, NOW - (2 * 24 + i) * HOUR)),
  ]
  const init = runLiveFull({
    items: list,
    text: '#t',
    listingItemId: 'T',
    sessionTime: NOW,
    editorTextModified: true,
    now: NOW,
    layoutConfig: oneColLayout,
  })
  expect([init.hideIndex, init.toggles[0]]).toEqual([2, { start: 2, end: 7 }])
  // Remote non-matching prepend arrives at index 2 (after T, ahead of opened non-target cards N0..N4)
  const afterPrepend = runLiveFull({
    items: [sizedItem('NEW', NOW + 500, 200), ...init.items],
    text: '#t',
    listingItemId: 'T',
    sessionTime: NOW + 1500,
    hideIndex: 7,
    hideIndexExpanded: true,
    itemIdsOnLastEditorChange: init.itemIdsOnLastEditorChange,
    now: NOW + 500,
    layoutConfig: oneColLayout,
  })
  expect([afterPrepend.hideIndex, afterPrepend.items.findIndex(i => i.id == 'N4')]).toEqual([8, 7])
})

test('expanded cutoff: normal minimum and ideal increases, explicit Show/Hide retreat, and changed query', () => {
  // Normal ideal increase: 11 cards touched in session (exceeding the 10-slot shift cap so
  // preservation alone stays at 6) still raises hideIndex to hideIndexIdeal (12).
  {
    const s = openSixFixture()
    for (let i = 0; i < 11; i++) s.items.find(it => it.id == `N${i + 10}`).time = NOW + 2000 + i
    const rIdeal = runLiveFull({
      items: s.items,
      text: '',
      sessionTime: NOW + 1000,
      hideIndex: s.hideIndex,
      hideIndexExpanded: s.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 2100,
      layoutConfig: oneColLayout,
    })
    expect([rIdeal.hideIndexForSession, rIdeal.hideIndex]).toEqual([12, 12])
  }

  // Normal minimum increase: 11 newly prominent items (exceeding the 10-slot shift cap so
  // preservation alone stays at 6) still raise hideIndexMinimal and hideIndex to 12.
  {
    const sMin = openSixFixture()
    for (let i = 0; i < 11; i++) sMin.items.find(it => it.id == `N${i + 10}`).missingTags = ['#m']
    const rMin = runLiveFull({
      items: sMin.items,
      text: '',
      sessionTime: NOW,
      hideIndex: sMin.hideIndex,
      hideIndexExpanded: sMin.hideIndexExpanded,
      itemIdsOnLastEditorChange: sMin.itemIdsOnLastEditorChange,
      now: NOW + 100,
      layoutConfig: oneColLayout,
    })
    expect([rMin.hideIndexMinimal, rMin.hideIndex]).toEqual([12, 12])
  }

  // Cap boundary pin (10 vs 11): 10 prepends ahead of 6 opened cards keep all 6 open (16);
  // 11 prepends in one pass exceed MAX_EXPANDED_SHIFT (10) and stay bounded at 6.
  {
    const s10 = openSixFixture()
    const added10 = _.times(10, i => sizedItem(`NEW10_${i}`, NOW + 500 + i, 200))
    const r10 = runLiveFull({
      items: [...added10, ...s10.items],
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s10.hideIndex,
      hideIndexExpanded: s10.hideIndexExpanded,
      itemIdsOnLastEditorChange: s10.itemIdsOnLastEditorChange,
      now: NOW + 600,
      layoutConfig: oneColLayout,
    })
    expect([r10.hideIndex, r10.items.findIndex(i => i.id == 'N4')]).toEqual([16, 15])

    const s11 = openSixFixture()
    const added11 = _.times(11, i => sizedItem(`NEW11_${i}`, NOW + 500 + i, 200))
    const r11 = runLiveFull({
      items: [...added11, ...s11.items],
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: s11.hideIndex,
      hideIndexExpanded: s11.hideIndexExpanded,
      itemIdsOnLastEditorChange: s11.itemIdsOnLastEditorChange,
      now: NOW + 600,
      layoutConfig: oneColLayout,
    })
    expect([r11.hideIndex, r11.items.findIndex(i => i.id == 'N4')]).toEqual([6, 16])
  }

  // Explicit Show, intermediate Hide, full Hide back to hideIndexMinimal, and changed query
  {
    const s = openSixFixture()
    const opened1 = runToggleItems({ hideIndex: 1, hideIndexMinimal: 1, hideIndexExpanded: false }, 6)
    expect(opened1).toEqual({ hideIndex: 6, hideIndexExpanded: true })
    const opened2 = runToggleItems({ hideIndex: 6, hideIndexMinimal: 1, hideIndexExpanded: opened1.hideIndexExpanded }, 16)
    expect(opened2).toEqual({ hideIndex: 16, hideIndexExpanded: true })
    const partialHide = runToggleItems({ hideIndex: 16, hideIndexMinimal: 1, hideIndexExpanded: opened2.hideIndexExpanded }, 6)
    expect(partialHide).toEqual({ hideIndex: 6, hideIndexExpanded: true })
    const fullHide = runToggleItems({ hideIndex: 6, hideIndexMinimal: 1, hideIndexExpanded: partialHide.hideIndexExpanded }, 1)
    expect(fullHide).toEqual({ hideIndex: 1, hideIndexExpanded: false })

    // After full Hide, a passive prepend behaves like a closed list (stays at hideIndexIdeal = 1)
    const afterHidePrepend = runLiveFull({
      items: [sizedItem('NEW', NOW + 500, 200), ...s.items],
      text: '',
      sessionTime: NOW + 1500,
      hideIndex: fullHide.hideIndex,
      hideIndexExpanded: fullHide.hideIndexExpanded,
      itemIdsOnLastEditorChange: s.itemIdsOnLastEditorChange,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([afterHidePrepend.hideIndex, afterHidePrepend.hideIndexExpanded]).toEqual([1, false])

    // Changed query resets hideIndex to hideIndexIdeal and clears hideIndexExpanded
    const sQuery = openSixFixture()
    sQuery.items.find(i => i.id == 'N10').target = true
    sQuery.items.find(i => i.id == 'N10').uniqueLabel = '#other'
    sQuery.items.find(i => i.id == 'N10').target_nesting = 0
    sQuery.items.find(i => i.id == 'N10').matching = true
    sQuery.items.find(i => i.id == 'N10').labelMatch = true
    const changed = runLiveFull({
      items: sQuery.items,
      text: '#other',
      listingItemId: 'N10',
      sessionTime: NOW,
      hideIndex: sQuery.hideIndex,
      hideIndexExpanded: sQuery.hideIndexExpanded,
      itemIdsOnLastEditorChange: sQuery.itemIdsOnLastEditorChange,
      editorTextModified: true,
      now: NOW + 500,
      layoutConfig: oneColLayout,
    })
    expect([changed.hideIndex, changed.hideIndexExpanded]).toEqual([2, false])
  }
})

function runRealPopStateRestore(opts: {
  items: any[]
  editorText: string
  stateHideIndex: number
  hideIndex: number
  hideIndexExpanded: boolean
  itemIdsOnLastEditorChange: string[]
  editorTextModified: boolean
  sessionTime: number
  now: number
  skipScroll?: boolean
}) {
  const targetDeparture = createTargetDepartureState()
  return popStateRestoreFn(
    opts.items,
    opts.editorText,
    { hideIndex: opts.stateHideIndex },
    opts.skipScroll ?? false,
    opts.hideIndex,
    opts.hideIndexExpanded,
    true,
    targetDeparture,
    (
      text: string,
      keep_times: boolean,
      ignoreStateOnEditorChange: boolean,
      restoredHideIndex: number,
      curHideIndex: number,
      curExpanded: boolean,
    ) =>
      runLiveFull({
        items: opts.items,
        text,
        keep_times,
        ignoreStateOnEditorChange,
        restoredHideIndex,
        hideIndex: curHideIndex,
        hideIndexExpanded: curExpanded,
        itemIdsOnLastEditorChange: opts.itemIdsOnLastEditorChange,
        editorTextModified: opts.editorTextModified,
        sessionTime: opts.sessionTime,
        now: opts.now,
        layoutConfig: oneColLayout,
        targetDeparture,
      }),
  ) as FullResult & { allowNoTargetScroll: boolean }
}

const makeElevenFixture = () => [
  sizedItem('P0', NOW - 10 * 24 * HOUR, 464, { pinned: true, pinTerm: '#_pin', aboveFold: true }),
  ..._.times(5, i => sizedItem(`R${i}`, NOW - (i + 1) * HOUR)),
  ..._.times(5, i => sizedItem(`O${i}`, NOW - (2 * 24 + i) * HOUR)),
]

test('onPopState real restore block: Back restores saved cutoff on same-query reorder', () => {
  // Show 6, soft-touch the 6th card (R4 moves to index 1, pushing a same-query entry), show all 11,
  // then go Back restoring saved times (old order) and state.hideIndex = 6: must restore 6 (not inherit 11),
  // and stay expanded across a subsequent passive prepend (6 -> 7).
  const list = makeElevenFixture()
  const s0 = runLiveFull({
    items: list,
    text: '',
    sessionTime: NOW,
    editorTextModified: true,
    now: NOW,
    layoutConfig: oneColLayout,
  })
  expect([s0.hideIndex, s0.toggles[0]]).toEqual([1, { start: 1, end: 6 }])
  const opened6 = runToggleItems({ hideIndex: s0.hideIndex, hideIndexMinimal: s0.hideIndexMinimal, hideIndexExpanded: false }, 6)
  expect(opened6).toEqual({ hideIndex: 6, hideIndexExpanded: true })

  // Save entry A's times and hideIndex = 6, then soft-touch R4 (the 6th item)
  const savedTimesA = new Map(s0.items.map(it => [it.id, it.time]))
  s0.items.find(it => it.id == 'R4')!.time = NOW + 500
  const afterTouch = runLiveFull({
    items: s0.items,
    text: '',
    sessionTime: NOW + 1500,
    hideIndex: opened6.hideIndex,
    hideIndexExpanded: opened6.hideIndexExpanded,
    itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
    now: NOW + 500,
    layoutConfig: oneColLayout,
  })
  expect(afterTouch.items[1].id, 'soft-touched R4 moved to index 1').toBe('R4')
  const opened11 = runToggleItems(
    { hideIndex: afterTouch.hideIndex, hideIndexMinimal: afterTouch.hideIndexMinimal, hideIndexExpanded: afterTouch.hideIndexExpanded },
    11,
  )
  expect(opened11).toEqual({ hideIndex: 11, hideIndexExpanded: true })

  // Go Back to entry A: restore saved times (restoring old order) and run the REAL restore block
  for (const it of afterTouch.items) it.time = savedTimesA.get(it.id)!
  const backA = runRealPopStateRestore({
    items: afterTouch.items,
    editorText: '',
    stateHideIndex: 6,
    hideIndex: opened11.hideIndex,
    hideIndexExpanded: opened11.hideIndexExpanded,
    itemIdsOnLastEditorChange: afterTouch.itemIdsOnLastEditorChange,
    editorTextModified: false,
    sessionTime: NOW + 1500,
    now: NOW + 600,
  })
  expect([backA.hideIndex, backA.hideIndexExpanded, backA.allowNoTargetScroll, backA.errors]).toEqual([
    6,
    true,
    false,
    [],
  ])
  expect(backA.items.slice(0, backA.hideIndex).map(i => i.id)).toEqual(['P0', 'R0', 'R1', 'R2', 'R3', 'R4'])

  // Subsequent passive prepend preserves the restored 6 -> 7 (keeping R4 at index 6)
  const afterPassive = runLiveFull({
    items: [sizedItem('NEW', NOW + 700, 200), ...backA.items],
    text: '',
    sessionTime: NOW + 1700,
    hideIndex: backA.hideIndex,
    hideIndexExpanded: backA.hideIndexExpanded,
    itemIdsOnLastEditorChange: backA.itemIdsOnLastEditorChange,
    now: NOW + 700,
    layoutConfig: oneColLayout,
  })
  expect([afterPassive.hideIndex, afterPassive.items.findIndex(i => i.id == 'R4'), afterPassive.errors]).toEqual([
    7,
    6,
    [],
  ])
})

test('onPopState real restore block: Back clamps saved cutoff after deletion while away, with no invalid hideIndex on later passive update', () => {
  // Show all 11, visit another query (#other), lose one card to remote deletion (10 remain),
  // go Back with saved state.hideIndex = 11: must clamp to 10 with zero invalid-hideIndex errors,
  // including across a subsequent passive in-prefix reorder.
  const list = makeElevenFixture()
  const o0Init = list.find(i => i.id == 'O0')!
  o0Init.target = true
  o0Init.uniqueLabel = '#other'
  o0Init.target_nesting = 0
  o0Init.matching = true
  o0Init.labelMatch = true
  const s0 = runLiveFull({
    items: list,
    text: '',
    sessionTime: NOW,
    editorTextModified: true,
    now: NOW,
    layoutConfig: oneColLayout,
  })
  const opened11 = runToggleItems({ hideIndex: s0.hideIndex, hideIndexMinimal: s0.hideIndexMinimal, hideIndexExpanded: false }, 11)
  expect(opened11).toEqual({ hideIndex: 11, hideIndexExpanded: true })

  // Navigate to #other
  const away = runLiveFull({
    items: s0.items,
    text: '#other',
    listingItemId: 'O0',
    sessionTime: NOW,
    hideIndex: opened11.hideIndex,
    hideIndexExpanded: opened11.hideIndexExpanded,
    itemIdsOnLastEditorChange: s0.itemIdsOnLastEditorChange,
    editorTextModified: true,
    now: NOW + 100,
    layoutConfig: oneColLayout,
  })
  expect([away.hideIndex, away.hideIndexExpanded]).toEqual([2, false])

  // Lose one card (O4) to a remote deletion while away -> 10 items remain
  const delIdx = away.items.findIndex(i => i.id == 'O4')
  away.items.splice(delIdx, 1)
  const afterDel = runLiveFull({
    items: away.items,
    text: '#other',
    listingItemId: 'O0',
    sessionTime: NOW + 1200,
    hideIndex: delIdx < away.hideIndex ? away.hideIndex - 1 : away.hideIndex,
    hideIndexExpanded: away.hideIndexExpanded,
    itemIdsOnLastEditorChange: away.itemIdsOnLastEditorChange,
    now: NOW + 200,
    layoutConfig: oneColLayout,
  })
  expect(afterDel.items.length).toBe(10)

  // Go Back to '' with saved state.hideIndex = 11 (clear target fields for '')
  const o0 = afterDel.items.find(i => i.id == 'O0')!
  o0.target = false
  o0.target_nesting = -Infinity
  o0.matching = false
  o0.labelMatch = false
  const backB = runRealPopStateRestore({
    items: afterDel.items,
    editorText: '',
    stateHideIndex: 11,
    hideIndex: afterDel.hideIndex,
    hideIndexExpanded: afterDel.hideIndexExpanded,
    itemIdsOnLastEditorChange: afterDel.itemIdsOnLastEditorChange,
    editorTextModified: true,
    sessionTime: NOW + 1200,
    now: NOW + 300,
  })
  expect([backB.hideIndex, backB.hideIndexExpanded, backB.errors]).toEqual([10, true, []])

  // Further passive in-prefix reorder must keep 10 with zero `invalid hideIndex` errors
  backB.items.find(i => i.id == 'O3')!.time = NOW + 400
  const afterPassive = runLiveFull({
    items: backB.items,
    text: '',
    sessionTime: NOW + 1400,
    hideIndex: backB.hideIndex,
    hideIndexExpanded: backB.hideIndexExpanded,
    itemIdsOnLastEditorChange: backB.itemIdsOnLastEditorChange,
    now: NOW + 400,
    layoutConfig: oneColLayout,
  })
  expect([afterPassive.hideIndex, afterPassive.items[1].id, afterPassive.errors]).toEqual([10, 'O3', []])
})

// Model a settled query. Empty and 'notes' both leave the plain Welcome item unmatched.
const empty = source.match(/\n {16}if \(items\.length == 0\) \{[\s\S]*?\n {16}\}/)?.[0]
const welcome = source.match(/\n {8}case '\/_welcome': \{([\s\S]*?)\n {8}\}/)?.[1]
const create = source.match(/\n {2}function _create\([\s\S]*?\n {2}\}/)?.[0]
const prepend = source.match(/\n {4}items = \[item, \.\.\.items\]\n[\s\S]*?(?=\n {4}indexFromId = )/)?.[0]
if (!empty || !welcome || !create || !prepend) throw new Error('missing welcome or insertion step')

const startAccount = new Function(
  'items',
  'makeItem',
  'rank',
  'read',
  `
let hideIndex = 0
let editorText = ''
let lastRankedQuery = ''
let itemIdsOnLastEditorChange = []
let ignoreEditorChanges = false
let lastEditorChangeTime = 0
let disableScrollingOnLayout = false
const errors = []
const requests = []
const firebase = {}
const getFirestore = () => firebase
const collection = (_, name) => name
const doc = (col, id) => col + '/' + id
const getDoc = ref => {
  requests.push(ref)
  return read
}
const console = { error: e => errors.push(String(e)) }
const onEditorChange = text => {
  if (ignoreEditorChanges) return
  editorText = text
  const result = rank({
    items,
    text,
    hideIndex,
    lastRankedQuery,
    itemIdsOnLastEditorChange,
    editorTextModified: text !== lastRankedQuery,
  })
  items = result.items
  hideIndex = result.hideIndex
  lastRankedQuery = result.lastRankedQuery
  itemIdsOnLastEditorChange = result.itemIdsOnLastEditorChange
  errors.push(...result.errors)
}
const clearMindbox = () => onEditorChange('')
${create}
function onEditorDone(text) {
  editorText = text
  if (text === '/_welcome') {
    ${welcome}
  }
  if (text === '/_install todoer') return Promise.resolve()
  const item = makeItem(text)
  ${prepend}
  clearMindbox()
  return item
}
onEditorChange('')
${empty}
const state = () => [items.map(it => it.text), editorText, hideIndex, errors]
return { requests, state, onEditorChange, clearMindbox, create: _create }
`,
)

function welcomeAccount(items: any[], read?: Promise<unknown>) {
  const makeItem = (text: string) => sizedItem('new', NOW + 50, 200, { text })
  const rank = (s: FullInput) => runLiveFull({ ...s, sessionTime: NOW, now: NOW + 50, layoutConfig: oneColLayout })
  return startAccount(items, makeItem, rank, read)
}

for (const query of ['', 'notes']) {
  test(`pending welcome, then first insertion with query "${query}"`, async () => {
    let deliver!: () => void
    const read = new Promise(resolve => {
      deliver = () => resolve({ data: () => ({ text: 'Welcome' }) })
    })
    const h = welcomeAccount([], read)
    expect(h.requests).toEqual(['items/QbtH06q6y6GY4ONPzq8N'])
    if (query) {
      h.onEditorChange(query)
    } else {
      h.create('/_install todoer', { command: true })
      expect(h.state(), 'command restore while pending').toEqual([[], '', 0, []])
      h.clearMindbox()
    }
    expect(h.state()).toEqual([[], query, 0, []])
    deliver()
    await read // the route's synchronous .then callback was registered first
    expect(h.state()).toEqual([['Welcome'], query, 1, []])
  })
}

test('programmatic creation keeps a nonempty list folded at zero', () => {
  const h = welcomeAccount([sizedItem('old', NOW - 48 * HOUR, 200, { text: 'old' })])
  expect(h.requests).toEqual([])
  expect(h.state()).toEqual([['old'], '', 0, []])
  h.create('note')
  expect(h.state()).toEqual([['note', 'old'], '', 0, []])
})
