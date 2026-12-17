// `/_rename #tag #new_tag` (index.svelte): the matching and the replacing behind the command, kept
// pure so their table runs without a browser (tests/unit/tag_rename.spec.ts). A tag is renamed
// where the item index reads a tag: the pattern is parseTags' own (src/util.js, its exclusions
// included) over the inert grammar view (src/inert.ts), the text itemTextChanged parses. The
// two agree for text whose lowercase differs from it by case alone. They can differ for a few
// non-ASCII letters (review 0 of the thread tag_rename), because the index parses the LOWERCASED
// text and this matches the text as written: an html tag named with a letter whose lowercase is
// an ASCII letter (`İ`, the Kelvin sign) is no exclusion here, so a tag inside it is renamed
// though the index reads none; and a capital sigma lowercases by its place in the whole text
// (`#ΟΣ.A` is indexed as `#οσ`), which neither argument, lowercased alone, reproduces.

// the app's tag grammar (untyped util.js, as in src/inert.ts)
// @ts-ignore
import { tagRegex, tagRegexExclusions } from './util.js'
import { editInertText, resolveRelativeTag, scanInert } from './inert.js'

// parseTags' pattern with the tag's prefix captured (to put it back) and the `i` flag: the index
// parses the LOWERCASED text, which a replacement cannot do (a text holding a character whose
// lowercase is longer, `İ`, has other offsets), so the text is matched as written and the flag
// reads the exclusions' ASCII letters (`script`, `style`, an html tag's name) as the lowercased
// text has them; a non-ASCII letter that lowercases to an ASCII one is the difference above
const TAGS = new RegExp(tagRegexExclusions + '|(^|\\s|\\()(' + tagRegex.source.slice(1, -1) + ')', 'gis')

// a tag the command takes: one tag of the app's syntax in its visible, absolute form. The hidden
// form (`#_tag`, a dependency) is the same tag and is renamed with it; a relative tag (`#/tag`)
// names a different tag in every item; a trailing slash names no level
export function renamableTag(tag: string): boolean {
  return tagRegex.test(tag) && !/^#[_\/]/.test(tag) && !tag.endsWith('/')
}

// one tag as the rename leaves it: `to` in place of `from` when the tag IS `from` or is nested
// under it, by whole levels (`#tagger` and `#tag_x` are other tags) and without case, as the index
// compares tags (item.lctext); the levels below and the hidden form are kept as written
export function renamedTag(tag: string, from: string, to: string): string {
  const hidden = tag.startsWith('#_') // parseTags: `#_tag` is the tag `#tag`, hidden
  const levels = (hidden ? '#' + tag.slice(2) : tag).split('/')
  const depth = from.split('/').length
  if (levels.slice(0, depth).join('/').toLowerCase() != from.toLowerCase()) return tag
  const renamed = [to, ...levels.slice(depth)].join('/')
  return hidden ? '#_' + renamed.slice(1) : renamed
}

// an item's text with the tag renamed at every place the index reads a tag: nothing inside an
// exclusion (code, math, html, a macro) or an inert region changes, nor a tag glued to other text
export function renameTag(text: string, from: string, to: string): string {
  return editInertText(text, grammar =>
    grammar.replace(TAGS, (match: string, prefix: string, tag?: string) =>
      tag === undefined ? match : prefix + renamedTag(tag, from, to),
    ),
  )
}

// the labels, as renamed, that more than one item would carry once the rename has given them to
// at least one of those items: the app keeps such items, but a label names an item only while it
// is unique (idsFromLabel), so none of them is found by it or resolves as a dependency any more
export function renameConflicts(labels: string[], from: string, to: string): string[] {
  const renamed = labels.filter(label => label).map(label => [label, renamedTag(label, from, to)])
  const counts = new Map<string, number>()
  for (const [, label] of renamed) counts.set(label.toLowerCase(), (counts.get(label.toLowerCase()) ?? 0) + 1)
  const shared = renamed.filter(([was, label]) => label != was && counts.get(label.toLowerCase())! > 1)
  return [...new Set(shared.map(([, label]) => label))]
}

const THREAD_ROOT = /^#thread_(0|[1-9]\d*)(?:\/|$)/
const BARE_ROOT = /^#(\d+)(?:\/|$)/
const LAND_WORD = /\/land/i

export type ThreadRenameItem = { id: string; name: string; label: string; text: string; editing?: boolean; editable?: boolean }
export type ThreadRenamePlan = {
  threads: { from: string; to: string; n: string }[]
  skipped: { from: string; to: string; n: string; reason: string }[]
  items: { id: string; name: string; relabeled: boolean }[]
  relativeRefs: number
}

const visibleTag = (tag: string) => (tag.startsWith('#_') ? '#' + tag.slice(2) : tag)
const threadNum = (tag: string) => visibleTag(tag).toLowerCase().match(THREAD_ROOT)?.[1]

// an item's text with every approved `#thread_<n>` (nested and hidden forms included) renamed to `#<n>`
export function renameThreadsText(text: string, nums: ReadonlySet<string>): string {
  if (!nums.size) return text
  return editInertText(text, grammar =>
    grammar.replace(TAGS, (match: string, prefix: string, tag?: string) => {
      const n = tag === undefined ? undefined : threadNum(tag)
      return n !== undefined && nums.has(n) ? prefix + renamedTag(tag!, `#thread_${n}`, `#${n}`) : match
    }),
  )
}

// plan `/_rename_threads`: every `#thread_<n>` root held by a label becomes `#<n>`, skipping a thread
// whole when its bare number is in use, `renameConflicts` finds duplicates, a changed line carries
// `/land`, or an affected item is being edited or not editable; counts relative refs left on old roots
export function planThreadRenames(items: readonly ThreadRenameItem[]): ThreadRenamePlan {
  const labels = items.map(item => item.label)
  const byThread = new Map<string, { items: Set<ThreadRenameItem>; land: boolean }>(), bareUsed = new Set<string>()
  for (const label of labels) {
    const low = label.toLowerCase(), tn = low.match(THREAD_ROOT)?.[1], bn = low.match(BARE_ROOT)?.[1]
    if (tn !== undefined && !byThread.has(tn)) byThread.set(tn, { items: new Set(), land: false })
    if (bn !== undefined) bareUsed.add(bn)
  }
  const relTokens: { label: string; bare: string }[] = []
  for (const item of items) {
    const grammar = scanInert(item.text).grammarText
    for (const m of grammar.matchAll(TAGS)) {
      const tag = m[2]
      if (tag === undefined) continue
      const n = threadNum(tag), entry = n !== undefined ? byThread.get(n) : undefined
      if (entry) {
        entry.items.add(item)
        const start = m.index! + m[1].length
        const lineStart = start > 0 ? grammar.lastIndexOf('\n', start - 1) + 1 : 0
        const lineEnd = grammar.indexOf('\n', start)
        if (LAND_WORD.test(grammar.slice(lineStart, lineEnd < 0 ? grammar.length : lineEnd))) entry.land = true
      } else if (item.label) {
        const bare = visibleTag(tag)
        if (bare.startsWith('#/')) relTokens.push({ label: item.label, bare })
      }
    }
  }
  const threads: ThreadRenamePlan['threads'] = [], skipped: ThreadRenamePlan['skipped'] = [], approved = new Set<string>()
  for (const n of [...byThread.keys()].sort((a, b) => Number(a) - Number(b))) {
    const from = `#thread_${n}`, to = `#${n}`, entry = byThread.get(n)!, reasons: string[] = []
    if (bareUsed.has(n)) reasons.push(`\`${to}\` is in use`)
    else {
      const conflicts = renameConflicts(labels, from, to)
      if (conflicts.length) reasons.push(`duplicate label (${conflicts.map(c => `\`${c}\``).join(', ')})`)
    }
    if (entry.land) reasons.push('changed line contains `/land` (any form, e.g. `[done]/land` or `/landing`)')
    if ([...entry.items].some(item => item.editing)) reasons.push('item is being edited')
    if ([...entry.items].some(item => item.editable === false)) reasons.push('item is not editable')
    if (reasons.length) skipped.push({ from, to, n, reason: reasons.join('; ') })
    else if (entry.items.size) { threads.push({ from, to, n }); approved.add(n) }
  }
  const plannedItems = [...new Set(threads.flatMap(t => [...byThread.get(t.n)!.items]))]
    .map(item => ({ id: item.id, name: item.name, relabeled: approved.has(item.label.toLowerCase().match(THREAD_ROOT)?.[1] ?? '') }))
    .sort((a, b) => Number(b.relabeled) - Number(a.relabeled) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  let relativeRefs = 0
  for (const { label, bare } of relTokens) {
    const tn = label.toLowerCase().match(THREAD_ROOT)?.[1]
    const newLabel = tn !== undefined && approved.has(tn) ? renamedTag(label, `#thread_${tn}`, `#${tn}`) : label
    const rn = resolveRelativeTag(newLabel, bare)?.toLowerCase().match(THREAD_ROOT)?.[1]
    if (rn !== undefined && approved.has(rn)) relativeRefs++
  }
  return { threads, skipped, items: plannedItems, relativeRefs }
}

const THREAD_BATCH_SIZE = 25

export type ThreadRenameWrite = { id: string; name: string; expectedBefore: string; nextText: string }
export type ThreadRenameStep = { n: string; from: string; to: string; writes: ThreadRenameWrite[] }
export type ThreadRenameSnapshot = {
  threads: ThreadRenameStep[]
  items: { id: string; name: string; beforeText: string; afterText: string }[]
  corpus: ReadonlyMap<string, string>
}
export type ThreadRenameLiveItem = {
  id: string
  text: string
  savedText: string
  editing: boolean
  editable: boolean
  hasLocalIntent?: boolean
}
export type ThreadRenameCorpusItem = { id: string; text: string }
export type ThreadRenameWriteResult = { accepted: boolean; save?: Promise<unknown> | null; error?: unknown }
export type ThreadRenameDeps = {
  readItem: (id: string) => ThreadRenameLiveItem | null
  writeItem: (id: string, text: string) => ThreadRenameWriteResult
  readCorpus: () => readonly ThreadRenameCorpusItem[]
  checkBoundary?: (phase: 'start' | 'boundary') => Promise<string | null> | string | null
  pause?: () => Promise<unknown>
}
export type ThreadRenameOutcome =
  | { status: 'done'; doneThreads: number; totalThreads: number; doneItems: number; totalItems: number }
  | {
      status: 'stopped'
      thread: { n: string; from: string; to: string }
      reason: string
      doneThreads: number
      remainingThreads: number
      doneItems: number
      remainingItems: number
      verified: string[]
      unverified: string[]
    }

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

// freeze a plan into an exact per-thread write sequence (items touching multiple approved threads
// are written once per thread with that thread's tags alone, so any stop leaves at most one thread
// partly renamed) plus the snapshot-time corpus texts by saved id
export function buildThreadRenameSnapshot(
  items: readonly ThreadRenameItem[],
  plan: ThreadRenamePlan,
): ThreadRenameSnapshot {
  const corpus = new Map<string, string>(), byId = new Map<string, ThreadRenameItem>()
  for (const item of items) { corpus.set(item.id, item.text); byId.set(item.id, item) }
  const approved = new Set(plan.threads.map(t => t.n))
  const byThread = new Map<string, ThreadRenameItem[]>(plan.threads.map(t => [t.n, []]))
  const runningText = new Map<string, string>()
  for (const pi of plan.items) {
    const item = byId.get(pi.id)
    if (!item) continue
    runningText.set(item.id, item.text)
    const seen = new Set<string>()
    for (const m of scanInert(item.text).grammarText.matchAll(TAGS)) {
      const n = m[2] === undefined ? undefined : threadNum(m[2])
      if (n !== undefined && approved.has(n) && !seen.has(n)) { seen.add(n); byThread.get(n)!.push(item) }
    }
  }
  const threads: ThreadRenameStep[] = []
  for (const t of plan.threads) {
    const candidates = (byThread.get(t.n) ?? []).slice().sort((a, b) => {
      const aOwn = a.label.toLowerCase().match(THREAD_ROOT)?.[1] === t.n ? 0 : 1
      const bOwn = b.label.toLowerCase().match(THREAD_ROOT)?.[1] === t.n ? 0 : 1
      return aOwn - bOwn || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    })
    const writes: ThreadRenameWrite[] = []
    for (const item of candidates) {
      const expectedBefore = runningText.get(item.id)!
      const nextText = renameTag(expectedBefore, t.from, t.to)
      if (nextText !== expectedBefore) {
        writes.push({ id: item.id, name: item.name, expectedBefore, nextText })
        runningText.set(item.id, nextText)
      }
    }
    if (writes.length) threads.push({ n: t.n, from: t.from, to: t.to, writes })
  }
  const snapshotItems = plan.items
    .filter(pi => runningText.has(pi.id) && runningText.get(pi.id) !== corpus.get(pi.id))
    .map(pi => ({ id: pi.id, name: pi.name, beforeText: corpus.get(pi.id)!, afterText: runningText.get(pi.id)! }))
  return { threads, items: snapshotItems, corpus }
}

// execute a frozen snapshot thread by thread (25 writes per batch), checking writability/sync and
// the full saved-id corpus map before every batch and after the final drain, verifying each item
// before writing it, draining every queued save (including after a write throw), and checking savedText
export async function runThreadRenames(
  snapshot: ThreadRenameSnapshot,
  deps: ThreadRenameDeps,
): Promise<ThreadRenameOutcome> {
  const totalThreads = snapshot.threads.length, totalItems = snapshot.items.length
  if (!totalThreads) return { status: 'done', doneThreads: 0, totalThreads: 0, doneItems: 0, totalItems: 0 }
  const expectedText = new Map<string, string>(snapshot.corpus)
  const remainingWrites = new Map<string, number>()
  for (const step of snapshot.threads)
    for (const w of step.writes) remainingWrites.set(w.id, (remainingWrites.get(w.id) ?? 0) + 1)
  const doneItemIds = new Set<string>()
  let doneThreads = 0

  const stop = (step: ThreadRenameStep, reason: string, verified: string[], unverified: string[]): ThreadRenameOutcome => ({
    status: 'stopped',
    thread: { n: step.n, from: step.from, to: step.to },
    reason,
    doneThreads,
    remainingThreads: totalThreads - doneThreads,
    doneItems: doneItemIds.size,
    remainingItems: totalItems - doneItemIds.size,
    verified,
    unverified,
  })

  const checkCorpus = (): string | null => {
    const seen = new Set<string>()
    for (const cur of deps.readCorpus()) {
      if (!cur.id) return 'unsaved item without saved id appeared in corpus'
      if (seen.has(cur.id)) return `duplicate saved id ${cur.id} in corpus`
      const exp = expectedText.get(cur.id)
      if (exp === undefined) return `unexpected item ${cur.id} appeared in corpus`
      if (cur.text !== exp) return `item ${cur.id} changed outside the plan`
      seen.add(cur.id)
    }
    if (seen.size !== expectedText.size) {
      for (const id of expectedText.keys()) if (!seen.has(id)) return `item ${id} is missing from corpus`
    }
    return null
  }

  const checkAt = async (phase: 'start' | 'boundary'): Promise<string | null> =>
    (await deps.checkBoundary?.(phase)) ?? checkCorpus()

  let firstBatch = true
  let lastStep = snapshot.threads[0]
  let lastVerified: string[] = []
  for (let ti = 0; ti < totalThreads; ti++) {
    const step = snapshot.threads[ti]
    const allThreadIds = step.writes.map(w => w.id)
    const verified: string[] = []
    const verifiedSet = new Set<string>()
    const unverified = () => allThreadIds.filter(id => !verifiedSet.has(id))

    for (let bi = 0; bi < step.writes.length; bi += THREAD_BATCH_SIZE) {
      const boundaryErr = await checkAt(firstBatch ? 'start' : 'boundary')
      firstBatch = false
      if (boundaryErr) return stop(step, boundaryErr, verified, unverified())

      const batch = step.writes.slice(bi, bi + THREAD_BATCH_SIZE)
      const pending: { w: ThreadRenameWrite; save: Promise<unknown>; unverifiedWrite: boolean }[] = []
      let stopReason: string | null = null
      const noteStop = (msg: string) => { stopReason = stopReason ? `${stopReason}; ${msg}` : msg }

      for (const w of batch) {
        const cur = deps.readItem(w.id)
        if (!cur) { noteStop(`item ${w.id} is missing`); break }
        if (cur.editing) { noteStop(`item ${w.id} is open in an editor`); break }
        if (!cur.editable) { noteStop(`item ${w.id} is not editable`); break }
        if (cur.hasLocalIntent) { noteStop(`item ${w.id} has a pending save`); break }
        if (cur.text !== w.expectedBefore) { noteStop(`item ${w.id} changed before write`); break }
        let res: ThreadRenameWriteResult
        try {
          res = deps.writeItem(w.id, w.nextText)
        } catch (e) {
          res = { accepted: false, error: e }
        }
        if (res.error !== undefined) {
          noteStop(`write failed for item ${w.id}: ${errMsg(res.error)}`)
          if (res.save != null) pending.push({ w, save: res.save, unverifiedWrite: true })
          break
        }
        if (!res.accepted) {
          noteStop(`write refused for item ${w.id}`)
          if (res.save != null) pending.push({ w, save: res.save, unverifiedWrite: true })
          break
        }
        if (res.save == null) { noteStop(`missing save task for item ${w.id}`); break }
        pending.push({ w, save: res.save, unverifiedWrite: false })
      }

      if (pending.length) {
        const settled = await Promise.allSettled(pending.map(p => p.save))
        for (let k = 0; k < pending.length; k++) {
          const { w, unverifiedWrite } = pending[k]
          const res = settled[k]
          if (res.status === 'rejected') {
            const after = deps.readItem(w.id)
            const detail =
              after && after.savedText === w.nextText
                ? 'item text acknowledged, history write failed'
                : 'item save did not complete'
            noteStop(`save rejected for item ${w.id} (${detail}: ${errMsg(res.reason)})`)
            continue
          }
          if (unverifiedWrite) continue
          const after = deps.readItem(w.id)
          if (!after) { noteStop(`item ${w.id} is missing after save`); continue }
          if (after.savedText !== w.nextText) { noteStop(`acknowledged text did not match planned text for item ${w.id}`); continue }
          expectedText.set(w.id, w.nextText)
          verified.push(w.id)
          verifiedSet.add(w.id)
          const left = remainingWrites.get(w.id)! - 1
          remainingWrites.set(w.id, left)
          if (left === 0) doneItemIds.add(w.id)
        }
      }
      if (stopReason !== null) return stop(step, stopReason, verified, unverified())
      if (bi + THREAD_BATCH_SIZE < step.writes.length) await deps.pause?.()
    }
    doneThreads++
    lastStep = step
    lastVerified = verified
    if (ti + 1 < totalThreads) await deps.pause?.()
  }
  const finalErr = await checkAt('boundary')
  if (finalErr) return stop(lastStep, finalErr, lastVerified, [])
  return { status: 'done', doneThreads, totalThreads, doneItems: doneItemIds.size, totalItems }
}

const plural = (n: number, word: string) => `${n} ${word}${n == 1 ? '' : 's'}`
const listedIds = (ids: readonly string[]) =>
  ids.length
    ? ids.slice(0, 10).join(', ') + (ids.length > 10 ? ` ... (+${ids.length - 10} more; first 10 shown)` : '')
    : 'none'

export function formatThreadRenameOutcome(outcome: ThreadRenameOutcome): string {
  if (outcome.status == 'done')
    return `Renamed ${plural(outcome.doneThreads, 'thread')} in ${plural(outcome.doneItems, 'item')}.`
  return (
    `/_rename_threads stopped in ${outcome.thread.from}: ${outcome.reason}.\n\n` +
    `Done: ${plural(outcome.doneThreads, 'thread')}, ${plural(outcome.doneItems, 'item')}.\n` +
    `Not done: ${plural(outcome.remainingThreads, 'thread')}, ${plural(outcome.remainingItems, 'item')}.\n\n` +
    `In ${outcome.thread.from}:\n` +
    `Verified (${outcome.verified.length}): ${listedIds(outcome.verified)}\n` +
    `Incomplete or unverified (${outcome.unverified.length}): ${listedIds(outcome.unverified)}\n\n` +
    `Read the affected items back from the server before retrying.`
  )
}
