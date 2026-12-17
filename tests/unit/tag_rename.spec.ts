import { expect, test } from '@playwright/test'

import _ from 'lodash'

// parseTags (util.js: the app's own parser, which every row below is read back with) reads the
// browser globals `_` (lodash) and `window._shortcut_hosts` at call time; stub both before the calls
;(globalThis as any)._ = _
;(globalThis as any).window = { _shortcut_hosts: [] }

// @ts-expect-error util.js is plain js (the app's client lib) without a declaration file
import { parseLabel, parseTags } from '../../src/util.js'
import { encodeInert, scanInert } from '../../src/inert.js'
import {
  buildThreadRenameSnapshot,
  formatThreadRenameOutcome,
  planThreadRenames,
  renamableTag,
  renameConflicts,
  renamedTag,
  renameTag,
  renameThreadsText,
  runThreadRenames,
  type ThreadRenameDeps,
  type ThreadRenameItem,
} from '../../src/tag_rename.js'

// the matching and the replacing behind `/_rename #tag #new_tag` (src/tag_rename.ts): a tag is
// renamed where the item index reads one and nowhere else

// the tags the index reads in a text (itemTextChanged: parseTags over the lowercased grammar view)
const indexed = (text: string): string[] => parseTags(scanInert(text).grammarText.toLowerCase()).raw

// a text is renamed to exactly `expected`, and the index then reads the renamed tags it read before
function renames(text: string, expected: string, from = '#tag', to = '#new_tag') {
  const renamed = renameTag(text, from, to)
  expect(renamed, text).toBe(expected)
  const tags = indexed(text).map(tag => renamedTag(tag, from, to).toLowerCase())
  expect(indexed(renamed), text).toEqual([...new Set(tags)])
}
const kept = (text: string) => renames(text, text)

test('the whole tag is renamed wherever it stands, what delimits it kept', () => {
  renames('#tag', '#new_tag')
  renames('a #tag b', 'a #new_tag b')
  renames('#tag\n#tag\n\n\t#tag #tag', '#new_tag\n#new_tag\n\n\t#new_tag #new_tag')
  renames('(#tag) #tag, #tag. #tag! #tag: "x"', '(#new_tag) #new_tag, #new_tag. #new_tag! #new_tag: "x"')
})

test('a tag nested under it is renamed by its parent prefix, the levels below kept', () => {
  renames('#tag/x #tag/x/y #tag/', '#new_tag/x #new_tag/x/y #new_tag/')
  renames('#a/b #a/b/c #a/bc #a', '#z #z/c #a/bc #a', '#a/b', '#z') // a nested tag renamed, its parent and its look-alike not
  renames('#tag #tag/x', '#tag/new #tag/new/x', '#tag', '#tag/new') // one pass: a renamed tag is not read again
})

test('a longer tag that only starts with it, or holds it at another level, is another tag', () => {
  kept('#tagger #tag_x #tag-1 #tags #tag2/x #ta #xtag #x/tag #x/tag/y')
})

test('text the index reads no tag in is left as written', () => {
  kept('see `#tag` and $`#tag`$')
  kept('```js\nconst item = _item("#tag") // #tag\n```')
  kept('    #tag on an indented code line')
  kept('<a href="#tag">x</a> <b>#tag</b> <!-- #tag -->')
  kept('<SCRIPT>\nlet a = " #tag "\n</SCRIPT>\n<style>\n #tag { color: red }\n</style>')
  kept('<<link( #tag )>> @{ #tag }@')
  kept('https://example.com/#tag word#tag a/#tag "#tag" [#tag] ##tag')
  // an inert region (the bridge's replies) is opaque to the index: its bytes stay, the text around it is renamed
  const region = encodeInert('a reply naming #tag and #tag/x')
  renames(`#tag asks\n${region}\n#tag again`, `#new_tag asks\n${region}\n#new_tag again`)
})

test('several occurrences in one item are all renamed, each as its own form says', () => {
  renames(
    '#tag/sub #_tag the label line\nsee #tag, #tag/a and `#tag` (#tag)\n- #tagger stays',
    '#new_tag/sub #_new_tag the label line\nsee #new_tag, #new_tag/a and `#tag` (#new_tag)\n- #tagger stays',
  )
})

test('the label is renamed with the tag: the item is named by the new tag, or stays under the renamed parent', () => {
  // the label the app reads before and after (parseLabel, as /_install reads one), in the text's case
  const label = (text: string) => parseLabel(text, true /* keep_case */)
  const relabels = (text: string, expected: string, labels: [string, string]) => {
    renames(text, expected)
    expect([label(text), label(expected)], text).toEqual(labels)
  }
  relabels('#tag the label line\nbody', '#new_tag the label line\nbody', ['#tag', '#new_tag'])
  relabels('#Tag/Sub #_dep\nbody #tag', '#new_tag/Sub #_dep\nbody #new_tag', ['#Tag/Sub', '#new_tag/Sub'])
  relabels('<span class="x"></span> #tag styled', '<span class="x"></span> #new_tag styled', ['#tag', '#new_tag'])
  relabels('#other mentions #tag', '#other mentions #new_tag', ['#other', '#other']) // another item's label stays
  relabels('no label, a mention of #tag', 'no label, a mention of #new_tag', ['', ''])
})

test('case: a tag is matched without case, as the index reads it; the new tag and the levels below are kept as written', () => {
  renames('#Tag #TAG/Sub #tAg/X #Tagger', '#new_tag #new_tag/Sub #new_tag/X #Tagger')
  renames('#tag #Tag/x', '#New #New/x', '#TAG', '#New')
  renames('#tag #Tag #TAG', '#Tag #Tag #Tag', '#tag', '#Tag') // a change of case alone
  renames('İstanbul #Tag', 'İstanbul #new_tag') // a lowercase longer than its capital shifts no offset
})

test('the hidden form is the same tag and is renamed in its form', () => {
  renames('#_tag #_tag/x #_Tag', '#_new_tag #_new_tag/x #_new_tag')
  kept('#_tagger #_x/tag #__tag') // `#__tag` hides the tag `#_tag`, which is not `#tag`
})

test('a relative tag is left as written: it names another tag in every item', () => {
  kept('#/tag #//tag #///tag #_/tag')
})

test('one tag as renamed', () => {
  const renamed = (tag: string) => renamedTag(tag, '#tag', '#new_tag')
  const tags = ['#tag', '#tag/x', '#TAG/X', '#_tag', '#_tag/x']
  expect(tags.map(renamed)).toEqual(['#new_tag', '#new_tag/x', '#new_tag/X', '#_new_tag', '#_new_tag/x'])
  const others = ['#tagger', '#ta', '#x/tag', '#_tagger', '#__tag', '#/tag', '#', '']
  expect(others.map(renamed)).toEqual(others)
})

test('the command takes visible, absolute tags of the app syntax', () => {
  for (const tag of ['#tag', '#tag/x', '#new_tag', '#a-b', '#θ', '#a//b']) expect(renamableTag(tag), tag).toBe(true)
  for (const tag of ['', 'tag', '#', '#a.b', '#a,b', '#a#b', '#a b', '#_tag', '#_tag/x', '#/tag', '#//tag', '#tag/'])
    expect(renamableTag(tag), tag).toBe(false)
})

test('the labels a rename would give to more than one item', () => {
  const conflicts = (labels: string[], from = '#tag', to = '#new_tag') => renameConflicts(labels, from, to)
  expect(conflicts(['#tag', '#tag/a', '#other', '', ''])).toEqual([])
  expect(conflicts(['#tag', '#new_tag', '#tag/a', '#new_tag/a', '#new_tag/b'])).toEqual(['#new_tag', '#new_tag/a'])
  expect(conflicts(['#tag', '#tag'])).toEqual(['#new_tag']) // shared before, and still
  expect(conflicts(['#x', '#x', '#tag'])).toEqual([]) // a label the rename gives to no item
  expect(conflicts(['#tag', '#new'], '#TAG', '#New')).toEqual(['#New']) // without case, shown as renamed
  expect(conflicts(['#tag'], '#tag', '#Tag')).toEqual([]) // a change of case alone
})

// `/_rename_threads` (src/tag_rename.ts): planning and single-pass renaming of all `#thread_<n>` roots
const mkItem = (id: string, text: string, opts: Partial<ThreadRenameItem> = {}): ThreadRenameItem => {
  const label = opts.label ?? parseLabel(text)
  return { id, name: opts.name ?? (label || `id:${id}`), label, text, editing: false, editable: true, ...opts }
}
const applyPlan = (items: ThreadRenameItem[]) => {
  const plan = planThreadRenames(items)
  const snapshot = buildThreadRenameSnapshot(items, plan)
  const byId = new Map(snapshot.items.map(i => [i.id, i.afterText]))
  // apply ONLY planned IDs from the snapshot (never touch unplanned items)
  const next = items.map(item => {
    const text = byId.get(item.id)
    return text === undefined ? item : mkItem(item.id, text, { editing: item.editing, editable: item.editable })
  })
  return { plan, snapshot, next }
}

test('planThreadRenames: plain account, nested labels, mixed-case hidden child, code fence/inert untouched, and second run plans nothing', () => {
  const reply = encodeInert('reply naming #thread_0 and #thread_1/0')
  const items = [
    mkItem('a', '#thread_0 #todo fix cache'),
    mkItem('b', `#thread_0/0 #_thread_0 #_Thread_0/AbC\n${reply}\nsee \`#thread_0\` and #thread_1`),
    mkItem('c', '#thread_1/a/b #_Thread_1/A deep child'),
    mkItem('d', '#note mentions #thread_0 and #thread_1/a/b'),
    mkItem('e', '#code_only\n```js\n// #thread_0\n```'),
    mkItem('f', `#inert_only\n${reply}`),
    mkItem('g', '#thread_00 lookalike and #00 bare lookalike'),
  ]
  const { plan, next } = applyPlan(items)
  expect(plan.threads).toEqual([
    { from: '#thread_0', to: '#0', n: '0' },
    { from: '#thread_1', to: '#1', n: '1' },
  ])
  expect(plan.skipped).toEqual([])
  expect(plan.relativeRefs).toBe(0)
  // relabeled items first, then referencing items, sorted by name; code-only, inert-only and look-alikes absent
  expect(plan.items.map(i => i.id)).toEqual(['a', 'b', 'c', 'd'])
  expect(next.map(i => i.text)).toEqual([
    '#0 #todo fix cache',
    `#0/0 #_0 #_0/AbC\n${reply}\nsee \`#thread_0\` and #1`,
    '#1/a/b #_1/A deep child',
    '#note mentions #0 and #1/a/b',
    items[4].text,
    items[5].text,
    items[6].text,
  ])
  // single-pass renameThreadsText matches repeated renameTag byte for byte
  const nums = new Set(['0', '1'])
  for (const item of items) {
    const sequential = renameTag(renameTag(item.text, '#thread_0', '#0'), '#thread_1', '#1')
    expect(renameThreadsText(item.text, nums)).toBe(sequential)
  }
  // second run on the renamed account plans nothing
  expect(planThreadRenames(next)).toEqual({ threads: [], skipped: [], items: [], relativeRefs: 0 })
})

test('planThreadRenames: skips whole threads whose bare number is in use (as label or as parent), or that duplicate a label', () => {
  const items = [
    mkItem('t0', '#thread_0 root'),
    mkItem('b0', '#0 existing bare label'),
    mkItem('t1', '#thread_1 root'),
    mkItem('t1c', '#thread_1/0 child of t1'),
    mkItem('b1p', '#1/a bare parent in use without #1 itself'),
    mkItem('t2a', '#thread_2 duplicate a'),
    mkItem('t2b', '#thread_2 duplicate b'),
    mkItem('t3', '#thread_3 clean thread'),
    mkItem('date', '#2026/12/16 date child'),
    mkItem('t2026', '#thread_2026 collides with date root'),
    mkItem('ref', '#ref mentions #thread_0 #thread_1 #thread_2 #thread_3 #thread_2026'),
  ]
  const { plan, next } = applyPlan(items)
  expect(plan.threads).toEqual([{ from: '#thread_3', to: '#3', n: '3' }])
  expect(plan.skipped).toEqual([
    { from: '#thread_0', to: '#0', n: '0', reason: '`#0` is in use' },
    { from: '#thread_1', to: '#1', n: '1', reason: '`#1` is in use' },
    { from: '#thread_2', to: '#2', n: '2', reason: 'duplicate label (`#2`)' },
    { from: '#thread_2026', to: '#2026', n: '2026', reason: '`#2026` is in use' },
  ])
  expect(plan.items.map(i => i.id)).toEqual(['t3', 'ref'])
  expect(next.find(i => i.id == 'ref')!.text).toBe('#ref mentions #thread_0 #thread_1 #thread_2 #3 #thread_2026')
  expect(next.find(i => i.id == 't1')!.text).toBe('#thread_1 root')
  expect(next.find(i => i.id == 't1c')!.text).toBe('#thread_1/0 child of t1')
})

test('planThreadRenames: conservatively skips whole thread when a changed line contains /land in any form (status marker adjacent, longer word, mixed case), but not on an unchanged line', () => {
  const landReason = 'changed line contains `/land` (any form, e.g. `[done]/land` or `/landing`)'
  const items = [
    mkItem('t0', '#thread_0 #todo ship it /land'),
    mkItem('t0c', '#thread_0/0 chat under t0'),
    mkItem('t1', '#thread_1 #todo plain todo'),
    mkItem('t1ref', '#other see #thread_1 /LAND /project x'),
    mkItem('t2', '#thread_2 #todo [done]/land marker adjacent'),
    mkItem('t3', '#thread_3 #todo /landing inside longer word'),
    mkItem('t4', '#thread_4 #todo safe first line\nseparate line with /land'),
    mkItem('t5', '#thread_5 #todo ok\n`#thread_5` /land in code does not change line'),
  ]
  const { plan, next } = applyPlan(items)
  expect(plan.threads).toEqual([
    { from: '#thread_4', to: '#4', n: '4' },
    { from: '#thread_5', to: '#5', n: '5' },
  ])
  expect(plan.skipped).toEqual([
    { from: '#thread_0', to: '#0', n: '0', reason: landReason },
    { from: '#thread_1', to: '#1', n: '1', reason: landReason },
    { from: '#thread_2', to: '#2', n: '2', reason: landReason },
    { from: '#thread_3', to: '#3', n: '3', reason: landReason },
  ])
  for (const id of ['t0', 't0c', 't1', 't1ref', 't2', 't3'])
    expect(next.find(i => i.id == id)!.text).toBe(items.find(i => i.id == id)!.text)
  expect(next.find(i => i.id == 't4')!.text).toBe('#4 #todo safe first line\nseparate line with /land')
  expect(next.find(i => i.id == 't5')!.text).toBe('#5 #todo ok\n`#thread_5` /land in code does not change line')
})

test('planThreadRenames: skips whole thread when an affected item is being edited or not editable; unaffected edited items do not block', () => {
  const items = [
    mkItem('t0', '#thread_0 edited todo', { editing: true }),
    mkItem('t0c', '#thread_0/0 chat'),
    mkItem('t1', '#thread_1 plain'),
    mkItem('t1ref', '#inst mentions #thread_1', { editable: false }),
    mkItem('t2', '#thread_2 clean'),
    mkItem('ed', '#unrelated edited item with `#thread_2` in code', { editing: true }),
  ]
  const plan = planThreadRenames(items)
  expect(plan.threads).toEqual([{ from: '#thread_2', to: '#2', n: '2' }])
  expect(plan.skipped).toEqual([
    { from: '#thread_0', to: '#0', n: '0', reason: 'item is being edited' },
    { from: '#thread_1', to: '#1', n: '1', reason: 'item is not editable' },
  ])
})

test('planThreadRenames: counts relative references left pointing at renamed old roots, excluding self-children and skipped threads', () => {
  const items = [
    mkItem('t0', '#thread_0 sees #/0 and #//thread_1'), // #/0 follows #0/0 (not counted); #//thread_1 stays on old #thread_1 (1)
    mkItem('t0c', '#thread_0/0 sees #//1'), // sibling #0/1 follows (not counted)
    mkItem('t1', '#thread_1 root'),
    mkItem('t2', '#thread_2 skipped'),
    mkItem('b2', '#2 blocks thread_2'),
    mkItem('root', '#root sees #//thread_0, #_//thread_0/0, #//thread_2, and #/thread_0'), // 2 counted (#//thread_0 and #_//thread_0/0); #//thread_2 skipped, #/thread_0 -> #root/thread_0
    mkItem('two', '#a/b sees #///thread_1'), // 1 counted (#///thread_1 -> #thread_1)
  ]
  const plan = planThreadRenames(items)
  expect(plan.threads.map(t => t.n)).toEqual(['0', '1'])
  expect(plan.relativeRefs).toBe(4)
})

// fake in-memory store driving the REAL `runThreadRenames` loop
type FakeRec = { id: string; text: string; savedText: string; editing: boolean; editable: boolean; hasLocalIntent?: boolean }
const mkStore = (items: ThreadRenameItem[]) => {
  const map = new Map<string, FakeRec>(
    items.map(i => [i.id, { id: i.id, text: i.text, savedText: i.text, editing: !!i.editing, editable: i.editable !== false }]),
  )
  const writes: { id: string; text: string }[] = []
  const deps = (overrides: Partial<ThreadRenameDeps> = {}): ThreadRenameDeps => ({
    readItem: (id: string) => {
      const r = map.get(id)
      return r ? { ...r } : null
    },
    writeItem: (id: string, text: string) => {
      const r = map.get(id)
      if (!r) return { accepted: false }
      r.text = text
      writes.push({ id, text })
      const save = Promise.resolve().then(() => {
        r.savedText = text
      })
      return { accepted: true, save }
    },
    readCorpus: () => [...map.values()].map(r => ({ id: r.id, text: r.text })),
    ...overrides,
  })
  return { map, writes, deps }
}
const snapshotOf = (items: ThreadRenameItem[]) => buildThreadRenameSnapshot(items, planThreadRenames(items))

test('runThreadRenames: all saves settle completes thread by thread in numerical order and formats summary', async () => {
  const items = [
    mkItem('t10', '#thread_10 tenth'),
    mkItem('t2', '#thread_2 second'),
    mkItem('t0', '#thread_0 zero'),
    mkItem('t0c', '#thread_0/0 #_thread_0 child'),
    mkItem('ref', '#ref sees #thread_10, #thread_0 and #thread_2'),
  ]
  const store = mkStore(items)
  const outcome = await runThreadRenames(snapshotOf(items), store.deps())
  expect(outcome).toEqual({ status: 'done', doneThreads: 3, totalThreads: 3, doneItems: 5, totalItems: 5 })
  expect(formatThreadRenameOutcome(outcome)).toBe('Renamed 3 threads in 5 items.')
  // numerical order: thread 0 (t0, t0c, ref), then thread 2 (t2, ref), then thread 10 (t10, ref)
  expect(store.writes).toEqual([
    { id: 't0', text: '#0 zero' },
    { id: 't0c', text: '#0/0 #_0 child' },
    { id: 'ref', text: '#ref sees #thread_10, #0 and #thread_2' },
    { id: 't2', text: '#2 second' },
    { id: 'ref', text: '#ref sees #thread_10, #0 and #2' },
    { id: 't10', text: '#10 tenth' },
    { id: 'ref', text: '#ref sees #10, #0 and #2' },
  ])
  expect(store.map.get('ref')!.savedText).toBe('#ref sees #10, #0 and #2')
})

test('runThreadRenames: deferred save across thread and 25/26 boundaries, conflicting #0/25 insertion at pause, and stopped sync at pause', async () => {
  // deferred save across a thread boundary
  const items = [mkItem('t0', '#thread_0 zero'), mkItem('t0c', '#thread_0/0 child'), mkItem('t1', '#thread_1 one')]
  const store = mkStore(items)
  let releaseT0c!: () => void
  const deferred = new Promise<void>(resolve => {
    releaseT0c = resolve
  })
  const base = store.deps()
  const run = runThreadRenames(
    snapshotOf(items),
    store.deps({
      writeItem: (id, text) => {
        if (id != 't0c') return base.writeItem(id, text)
        const r = store.map.get(id)!
        r.text = text
        store.writes.push({ id, text })
        return {
          accepted: true,
          save: deferred.then(() => {
            r.savedText = text
          }),
        }
      },
    }),
  )
  for (let i = 0; i < 5; i++) await Promise.resolve()
  expect(store.writes.map(w => w.id)).toEqual(['t0', 't0c'])
  expect(store.map.get('t1')!.text).toBe('#thread_1 one')
  releaseT0c()
  expect(await run).toEqual({ status: 'done', doneThreads: 2, totalThreads: 2, doneItems: 3, totalItems: 3 })
  expect(store.writes.map(w => w.id)).toEqual(['t0', 't0c', 't1'])

  // 26-item thread (root + #thread_0/01..#thread_0/25): deferred save at 25/26 holds child 25
  const mkBig = () => [
    mkItem('r0', '#thread_0 root'),
    ...Array.from({ length: 25 }, (_, i) => {
      const k = String(i + 1).padStart(2, '0')
      return mkItem(`c${k}`, `#thread_0/${k} child ${k}`)
    }),
  ]
  const big = mkBig()
  const bigStore = mkStore(big)
  let release25!: () => void
  const defer25 = new Promise<void>(resolve => {
    release25 = resolve
  })
  const bigBase = bigStore.deps()
  const bigRun = runThreadRenames(
    snapshotOf(big),
    bigStore.deps({
      writeItem: (id, text) => {
        if (id != 'c24') return bigBase.writeItem(id, text)
        const r = bigStore.map.get(id)!
        r.text = text
        bigStore.writes.push({ id, text })
        return {
          accepted: true,
          save: defer25.then(() => {
            r.savedText = text
          }),
        }
      },
    }),
  )
  for (let i = 0; i < 5; i++) await Promise.resolve()
  expect(bigStore.writes.length).toBe(25)
  expect(bigStore.map.get('c25')!.text).toBe('#thread_0/25 child 25')
  release25()
  expect(await bigRun).toEqual({ status: 'done', doneThreads: 1, totalThreads: 1, doneItems: 26, totalItems: 26 })
  expect(bigStore.writes.length).toBe(26)

  // conflicting insertion at the 25/26 pause: another saved item takes #0/25 -> stops and does NOT write c25
  const bigConflict = mkBig()
  const conflictStore = mkStore(bigConflict)
  const conflictOut = await runThreadRenames(
    snapshotOf(bigConflict),
    conflictStore.deps({
      pause: async () => {
        conflictStore.map.set('ext25', {
          id: 'ext25',
          text: '#0/25 occupied label inserted at pause',
          savedText: '#0/25 occupied label inserted at pause',
          editing: false,
          editable: true,
        })
      },
    }),
  )
  expect(conflictOut.status).toBe('stopped')
  if (conflictOut.status == 'stopped') {
    expect(conflictOut.thread.from).toBe('#thread_0')
    expect(conflictOut.reason).toBe('unexpected item ext25 appeared in corpus')
    expect(conflictOut.doneThreads).toBe(0)
    expect(conflictOut.remainingThreads).toBe(1)
    expect(conflictOut.doneItems).toBe(25)
    expect(conflictOut.remainingItems).toBe(1)
    expect(conflictOut.verified.length).toBe(25)
    expect(conflictOut.unverified).toEqual(['c25'])
  }
  expect(conflictStore.writes.length).toBe(25)
  expect(conflictStore.map.get('c25')!.text).toBe('#thread_0/25 child 25')

  // stopped sync at the 25/26 pause -> stops and does NOT write c25
  const bigSync = mkBig()
  const syncStore = mkStore(bigSync)
  let syncStopped = false
  const syncOut = await runThreadRenames(
    snapshotOf(bigSync),
    syncStore.deps({
      checkBoundary: () => (syncStopped ? 'sync has stopped' : null),
      pause: async () => {
        syncStopped = true
      },
    }),
  )
  expect(syncOut.status).toBe('stopped')
  if (syncOut.status == 'stopped') {
    expect(syncOut.thread.from).toBe('#thread_0')
    expect(syncOut.reason).toBe('sync has stopped')
    expect(syncOut.doneItems).toBe(25)
    expect(syncOut.verified.length).toBe(25)
    expect(syncOut.unverified).toEqual(['c25'])
  }
  expect(syncStore.writes.length).toBe(25)
  expect(syncStore.map.get('c25')!.text).toBe('#thread_0/25 child 25')
})

test('runThreadRenames: a write refused stops in that thread, drains earlier saves, and leaves later threads untouched', async () => {
  const items = [
    mkItem('t0', '#thread_0 zero'),
    mkItem('t1', '#thread_1 one'),
    mkItem('t1c', '#thread_1/0 child'),
    mkItem('t1ref', '#ref sees #thread_1'),
    mkItem('t2', '#thread_2 two'),
  ]
  const store = mkStore(items)
  const base = store.deps()
  const outcome = await runThreadRenames(
    snapshotOf(items),
    store.deps({
      writeItem: (id, text) => (id == 't1c' ? { accepted: false } : base.writeItem(id, text)),
    }),
  )
  expect(outcome).toEqual({
    status: 'stopped',
    thread: { n: '1', from: '#thread_1', to: '#1' },
    reason: 'write refused for item t1c',
    doneThreads: 1,
    remainingThreads: 2,
    doneItems: 2,
    remainingItems: 3,
    verified: ['t1'],
    unverified: ['t1c', 't1ref'],
  })
  expect(store.map.get('t1')!.savedText).toBe('#1 one')
  expect(store.map.get('t1c')!.text).toBe('#thread_1/0 child')
  expect(store.map.get('t1ref')!.text).toBe('#ref sees #thread_1')
  expect(store.map.get('t2')!.text).toBe('#thread_2 two')
  expect(formatThreadRenameOutcome(outcome)).toBe(
    '/_rename_threads stopped in #thread_1: write refused for item t1c.\n\n' +
      'Done: 1 thread, 2 items.\nNot done: 2 threads, 3 items.\n\n' +
      'In #thread_1:\nVerified (1): t1\nIncomplete or unverified (2): t1c, t1ref\n\n' +
      'Read the affected items back from the server before retrying.',
  )
  // fresh read after the interrupted run: #thread_1 is held as a collision (repair by ID), #thread_2 remains clean
  const freshPlan = planThreadRenames([...store.map.values()].map(r => mkItem(r.id, r.savedText)))
  expect(freshPlan.threads).toEqual([{ from: '#thread_2', to: '#2', n: '2' }])
  expect(freshPlan.skipped).toEqual([{ from: '#thread_1', to: '#1', n: '1', reason: '`#1` is in use' }])
})

test('runThreadRenames: a missing save task stops cleanly', async () => {
  const items = [mkItem('t0', '#thread_0 zero'), mkItem('t1', '#thread_1 one')]
  const store = mkStore(items)
  const outcome = await runThreadRenames(
    snapshotOf(items),
    store.deps({
      writeItem: (id, text) => {
        store.map.get(id)!.text = text
        return { accepted: true, save: null }
      },
    }),
  )
  expect(outcome.status).toBe('stopped')
  if (outcome.status == 'stopped') {
    expect(outcome.thread.from).toBe('#thread_0')
    expect(outcome.reason).toBe('missing save task for item t0')
    expect(outcome.verified).toEqual([])
    expect(outcome.unverified).toEqual(['t0'])
  }
  expect(store.map.get('t1')!.text).toBe('#thread_1 one')
})

test('runThreadRenames: a save rejected stops and formats Verified vs Incomplete or unverified (history-only rejection and item save failure)', async () => {
  // case A: item update succeeded (savedText == planned), then history write rejected
  const itemsB = [mkItem('t0', '#thread_0 zero'), mkItem('t1', '#thread_1 one')]
  const storeB = mkStore(itemsB)
  const outB = await runThreadRenames(
    snapshotOf(itemsB),
    storeB.deps({
      writeItem: (id, text) => {
        const r = storeB.map.get(id)!
        r.text = text
        return {
          accepted: true,
          save: Promise.resolve().then(() => {
            r.savedText = text
            throw new Error('history-quota')
          }),
        }
      },
    }),
  )
  expect(outB.status).toBe('stopped')
  if (outB.status == 'stopped') {
    expect(outB.thread.from).toBe('#thread_0')
    expect(outB.reason).toBe('save rejected for item t0 (item text acknowledged, history write failed: history-quota)')
    expect(outB.doneThreads).toBe(0)
    expect(outB.doneItems).toBe(0)
    expect(outB.remainingItems).toBe(2)
    expect(outB.verified).toEqual([])
    expect(outB.unverified).toEqual(['t0'])
  }
  const formattedB = formatThreadRenameOutcome(outB)
  expect(formattedB).toContain('Verified (0): none')
  expect(formattedB).toContain('Incomplete or unverified (1): t0')
  expect(formattedB).toContain('Read the affected items back from the server before retrying.')
  expect(formattedB).not.toContain('Not written')
  expect(storeB.map.get('t1')!.text).toBe('#thread_1 one')

  // case B: item update failed (savedText stays old)
  const itemsA = [mkItem('t0', '#thread_0 zero'), mkItem('t0c', '#thread_0/0 child'), mkItem('t1', '#thread_1 one')]
  const storeA = mkStore(itemsA)
  const baseA = storeA.deps()
  const outA = await runThreadRenames(
    snapshotOf(itemsA),
    storeA.deps({
      writeItem: (id, text) => {
        if (id != 't0c') return baseA.writeItem(id, text)
        storeA.map.get(id)!.text = text
        return { accepted: true, save: Promise.reject(new Error('permission-denied')) }
      },
    }),
  )
  expect(outA.status).toBe('stopped')
  if (outA.status == 'stopped') {
    expect(outA.thread.from).toBe('#thread_0')
    expect(outA.reason).toBe('save rejected for item t0c (item save did not complete: permission-denied)')
    expect(outA.doneThreads).toBe(0)
    expect(outA.verified).toEqual(['t0'])
    expect(outA.unverified).toEqual(['t0c'])
  }
  expect(storeA.map.get('t1')!.text).toBe('#thread_1 one')

  // case C: save resolves, but acknowledged savedText does not match planned text
  const itemsC = [mkItem('t0', '#thread_0 zero'), mkItem('t1', '#thread_1 one')]
  const storeC = mkStore(itemsC)
  const outC = await runThreadRenames(
    snapshotOf(itemsC),
    storeC.deps({
      writeItem: (id, text) => {
        storeC.map.get(id)!.text = text
        return { accepted: true, save: Promise.resolve() } // savedText stays old
      },
    }),
  )
  expect(outC.status).toBe('stopped')
  if (outC.status == 'stopped') {
    expect(outC.reason).toBe('acknowledged text did not match planned text for item t0')
    expect(outC.verified).toEqual([])
    expect(outC.unverified).toEqual(['t0'])
  }
  expect(storeC.map.get('t1')!.text).toBe('#thread_1 one')
})

test('runThreadRenames: a save queued before write throws is drained and reported as unverified', async () => {
  const items = [
    mkItem('t0', '#thread_0 zero'),
    mkItem('t0c', '#thread_0/0 child'),
    mkItem('t0ref', '#ref sees #thread_0'),
    mkItem('t1', '#thread_1 one'),
  ]
  const store = mkStore(items)
  const base = store.deps()
  let settledLate = false
  let releaseLate!: () => void
  const lateSave = new Promise<void>(resolve => {
    releaseLate = resolve
  })
  let finished = false
  const run = runThreadRenames(
    snapshotOf(items),
    store.deps({
      writeItem: (id, text) => {
        if (id != 't0c') return base.writeItem(id, text)
        const r = store.map.get(id)!
        r.text = text
        store.writes.push({ id, text })
        // simulate route queueing saveItem before itemTextChanged throws synchronously
        return {
          accepted: false,
          save: lateSave.then(() => {
            r.savedText = text
            settledLate = true
          }),
          error: new Error('reindex failed'),
        }
      },
    }),
  ).then(out => {
    finished = true
    return out
  })
  // while the late save is still pending, runThreadRenames must wait to drain it and must not issue t0ref or t1
  for (let i = 0; i < 5; i++) await Promise.resolve()
  expect(finished).toBe(false)
  expect(store.writes.map(w => w.id)).toEqual(['t0', 't0c'])
  releaseLate()
  const out = await run
  expect(settledLate).toBe(true)
  expect(out).toEqual({
    status: 'stopped',
    thread: { n: '0', from: '#thread_0', to: '#0' },
    reason: 'write failed for item t0c: reindex failed',
    doneThreads: 0,
    remainingThreads: 2,
    doneItems: 1,
    remainingItems: 3,
    verified: ['t0'],
    unverified: ['t0c', 't0ref'],
  })
  expect(store.map.get('t0ref')!.text).toBe('#ref sees #thread_0')
  expect(store.map.get('t1')!.text).toBe('#thread_1 one')
})

test('runThreadRenames: an item text changed after confirmation stops without overwriting (both before start and mid-thread)', async () => {
  // changed during confirmation dialog (before thread 0 starts): 0 writes
  const items1 = [mkItem('t0', '#thread_0 zero'), mkItem('t1', '#thread_1 one')]
  const snap1 = snapshotOf(items1)
  const store1 = mkStore(items1)
  store1.map.get('t1')!.text = '#thread_1 one /land'
  store1.map.get('t1')!.savedText = '#thread_1 one /land'
  const out1 = await runThreadRenames(snap1, store1.deps())
  expect(out1.status).toBe('stopped')
  if (out1.status == 'stopped') {
    expect(out1.thread.from).toBe('#thread_0')
    expect(out1.reason).toBe('item t1 changed outside the plan')
    expect(out1.doneThreads).toBe(0)
    expect(out1.verified).toEqual([])
    expect(out1.unverified).toEqual(['t0'])
  }
  expect(store1.writes).toEqual([])

  // changed mid-thread right before item 2 is written (after corpus check passed): caught by pre-write check
  const items2 = [mkItem('t0', '#thread_0 zero'), mkItem('t0c', '#thread_0/0 child'), mkItem('t1', '#thread_1 one')]
  const snap2 = snapshotOf(items2)
  const store2 = mkStore(items2)
  const base2 = store2.deps()
  const out2 = await runThreadRenames(
    snap2,
    store2.deps({
      writeItem: (id, text) => {
        const res = base2.writeItem(id, text)
        if (id == 't0') {
          store2.map.get('t0c')!.text = '#thread_0/0 edited mid-thread'
          store2.map.get('t0c')!.savedText = '#thread_0/0 edited mid-thread'
        }
        return res
      },
    }),
  )
  expect(out2.status).toBe('stopped')
  if (out2.status == 'stopped') {
    expect(out2.thread.from).toBe('#thread_0')
    expect(out2.reason).toBe('item t0c changed before write')
    expect(out2.doneThreads).toBe(0)
    expect(out2.verified).toEqual(['t0'])
    expect(out2.unverified).toEqual(['t0c'])
  }
  expect(store2.map.get('t0c')!.text).toBe('#thread_0/0 edited mid-thread')
  expect(store2.map.get('t1')!.text).toBe('#thread_1 one')
})

test('runThreadRenames: an item opened in an editor meanwhile stops before writing it', async () => {
  const items = [mkItem('t0', '#thread_0 zero'), mkItem('t0c', '#thread_0/0 child'), mkItem('t1', '#thread_1 one')]
  const snap = snapshotOf(items)
  const store = mkStore(items)
  const base = store.deps()
  const out = await runThreadRenames(
    snap,
    store.deps({
      writeItem: (id, text) => {
        const res = base.writeItem(id, text)
        if (id == 't0') store.map.get('t0c')!.editing = true
        return res
      },
    }),
  )
  expect(out.status).toBe('stopped')
  if (out.status == 'stopped') {
    expect(out.thread.from).toBe('#thread_0')
    expect(out.reason).toBe('item t0c is open in an editor')
    expect(out.doneThreads).toBe(0)
    expect(out.verified).toEqual(['t0'])
    expect(out.unverified).toEqual(['t0c'])
  }
  expect(store.map.get('t0c')!.text).toBe('#thread_0/0 child')
  expect(store.map.get('t1')!.text).toBe('#thread_1 one')

  // non-editable and missing mid-thread are caught by the same pre-write check
  for (const [kind, mutate, expectedReason] of [
    ['not-editable', (s: ReturnType<typeof mkStore>) => { s.map.get('t0c')!.editable = false }, 'item t0c is not editable'],
    ['missing', (s: ReturnType<typeof mkStore>) => { s.map.delete('t0c') }, 'item t0c is missing'],
  ] as const) {
    const s = mkStore(items)
    const b = s.deps()
    const r = await runThreadRenames(
      snap,
      s.deps({
        writeItem: (id, text) => {
          const res = b.writeItem(id, text)
          if (id == 't0') mutate(s)
          return res
        },
      }),
    )
    expect(r.status, kind).toBe('stopped')
    if (r.status == 'stopped') expect(r.reason, kind).toBe(expectedReason)
  }
})

test('runThreadRenames: any corpus change during confirmation stops before thread 0 (new absolute ref, new relative ref, or any edited item)', async () => {
  const items = [mkItem('t0', '#thread_0 zero'), mkItem('other', '#unrelated note')]
  const snap = snapshotOf(items)

  // new absolute referrer arriving during the question
  const store1 = mkStore(items)
  store1.map.set('newref', {
    id: 'newref',
    text: '#late_ref sees #thread_0',
    savedText: '#late_ref sees #thread_0',
    editing: false,
    editable: true,
  })
  const out1 = await runThreadRenames(snap, store1.deps())
  expect(out1.status).toBe('stopped')
  if (out1.status == 'stopped') {
    expect(out1.thread.from).toBe('#thread_0')
    expect(out1.reason).toBe('unexpected item newref appeared in corpus')
    expect(out1.doneThreads).toBe(0)
    expect(out1.verified).toEqual([])
    expect(out1.unverified).toEqual(['t0'])
  }
  expect(store1.writes).toEqual([])
  expect(store1.map.get('newref')!.text).toBe('#late_ref sees #thread_0')

  // new relative reference (`#//thread_0` on another item) arriving during the question also stops
  const storeRel = mkStore(items)
  storeRel.map.set('relref', {
    id: 'relref',
    text: '#ref2 #//thread_0',
    savedText: '#ref2 #//thread_0',
    editing: false,
    editable: true,
  })
  const outRel = await runThreadRenames(snap, storeRel.deps())
  expect(outRel.status).toBe('stopped')
  if (outRel.status == 'stopped') expect(outRel.reason).toBe('unexpected item relref appeared in corpus')
  expect(storeRel.writes).toEqual([])

  // any edit to another item outside the plan stops too (quiet-window corpus equality)
  const store2 = mkStore(items)
  store2.map.get('other')!.text = '#unrelated updated note'
  store2.map.get('other')!.savedText = '#unrelated updated note'
  const out2 = await runThreadRenames(snap, store2.deps())
  expect(out2.status).toBe('stopped')
  if (out2.status == 'stopped') expect(out2.reason).toBe('item other changed outside the plan')
  expect(store2.writes).toEqual([])
})

test('runThreadRenames: #9/a inserted before thread 9, late old-name reference, completed root deleted between threads, and change during final batch all stop', async () => {
  // #9/a inserted before thread 9 is reached
  const items9 = [mkItem('t0', '#thread_0 zero'), mkItem('t9', '#thread_9 nine'), mkItem('t9c', '#thread_9/0 nine child')]
  const store9 = mkStore(items9)
  const base9 = store9.deps()
  const out9 = await runThreadRenames(
    snapshotOf(items9),
    store9.deps({
      writeItem: (id, text) => {
        const res = base9.writeItem(id, text)
        if (id == 't0') {
          store9.map.set('bare9', {
            id: 'bare9',
            text: '#9/a inserted before thread 9',
            savedText: '#9/a inserted before thread 9',
            editing: false,
            editable: true,
          })
        }
        return res
      },
    }),
  )
  expect(out9).toEqual({
    status: 'stopped',
    thread: { n: '9', from: '#thread_9', to: '#9' },
    reason: 'unexpected item bare9 appeared in corpus',
    doneThreads: 1,
    remainingThreads: 1,
    doneItems: 1,
    remainingItems: 2,
    verified: [],
    unverified: ['t9', 't9c'],
  })
  expect(store9.map.get('t0')!.savedText).toBe('#0 zero')
  expect(store9.map.get('t9')!.text).toBe('#thread_9 nine')

  // late reference to the already-renamed old name inserted between threads
  const itemsLate = [mkItem('t0', '#thread_0 zero'), mkItem('t1', '#thread_1 one')]
  const storeLate = mkStore(itemsLate)
  const baseLate = storeLate.deps()
  const outLate = await runThreadRenames(
    snapshotOf(itemsLate),
    storeLate.deps({
      writeItem: (id, text) => {
        const res = baseLate.writeItem(id, text)
        if (id == 't0') {
          storeLate.map.set('late0', {
            id: 'late0',
            text: '#late_note mentions #thread_0',
            savedText: '#late_note mentions #thread_0',
            editing: false,
            editable: true,
          })
        }
        return res
      },
    }),
  )
  expect(outLate.status).toBe('stopped')
  if (outLate.status == 'stopped') {
    expect(outLate.thread.from).toBe('#thread_1')
    expect(outLate.reason).toBe('unexpected item late0 appeared in corpus')
    expect(outLate.doneThreads).toBe(1)
  }
  expect(storeLate.map.get('t1')!.text).toBe('#thread_1 one')

  // completed root deleted between threads
  const itemsDel = [mkItem('t0', '#thread_0 zero'), mkItem('t1', '#thread_1 one')]
  const storeDel = mkStore(itemsDel)
  const outDel = await runThreadRenames(
    snapshotOf(itemsDel),
    storeDel.deps({
      pause: async () => {
        storeDel.map.delete('t0')
      },
    }),
  )
  expect(outDel).toEqual({
    status: 'stopped',
    thread: { n: '1', from: '#thread_1', to: '#1' },
    reason: 'item t0 is missing from corpus',
    doneThreads: 1,
    remainingThreads: 1,
    doneItems: 1,
    remainingItems: 1,
    verified: [],
    unverified: ['t1'],
  })
  expect(storeDel.map.get('t1')!.text).toBe('#thread_1 one')

  // change during the FINAL batch: no "Renamed" success message after it
  const itemsFinal = [mkItem('t0', '#thread_0 zero'), mkItem('t0c', '#thread_0/0 child')]
  const storeFinal = mkStore(itemsFinal)
  const baseFinal = storeFinal.deps()
  const outFinal = await runThreadRenames(
    snapshotOf(itemsFinal),
    storeFinal.deps({
      writeItem: (id, text) => {
        const res = baseFinal.writeItem(id, text)
        if (id == 't0c') {
          storeFinal.map.set('final_ext', {
            id: 'final_ext',
            text: '#late_ref mentions #thread_0',
            savedText: '#late_ref mentions #thread_0',
            editing: false,
            editable: true,
          })
        }
        return res
      },
    }),
  )
  expect(outFinal).toEqual({
    status: 'stopped',
    thread: { n: '0', from: '#thread_0', to: '#0' },
    reason: 'unexpected item final_ext appeared in corpus',
    doneThreads: 1,
    remainingThreads: 0,
    doneItems: 2,
    remainingItems: 0,
    verified: ['t0', 't0c'],
    unverified: [],
  })
  expect(formatThreadRenameOutcome(outFinal)).not.toContain('Renamed ')
  expect(formatThreadRenameOutcome(outFinal)).toContain('Read the affected items back from the server before retrying.')
})

test('formatThreadRenameOutcome: truncates verified and incomplete/unverified id lists to the first ten', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `id${i}`)
  const text = formatThreadRenameOutcome({
    status: 'stopped',
    thread: { n: '4', from: '#thread_4', to: '#4' },
    reason: 'write refused for item id11',
    doneThreads: 2,
    remainingThreads: 3,
    doneItems: 11,
    remainingItems: 15,
    verified: ids.slice(0, 11),
    unverified: ids,
  })
  expect(text).toContain('Verified (11): id0, id1, id2, id3, id4, id5, id6, id7, id8, id9 ... (+1 more; first 10 shown)')
  expect(text).toContain(
    'Incomplete or unverified (12): id0, id1, id2, id3, id4, id5, id6, id7, id8, id9 ... (+2 more; first 10 shown)',
  )
  expect(text).toContain('Read the affected items back from the server before retrying.')
})
