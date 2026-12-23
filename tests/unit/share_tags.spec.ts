import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  SHARE_TAG_REGEX,
  beginFixedWithdrawal,
  canReleaseHold,
  consumeFixedWithdrawal,
  departedShareKeys,
  invalidateFixedWithdrawal,
  isOwnPendingAdded,
  pruneShareKeys,
  shareTagKeys,
  shouldClearShareLostToken,
  submitWithFixedWithdrawal,
  type FixedWithdrawalState,
} from '../../src/share_tags.js'
import { childTagRegions, encodeInert, resolveRelativeTag, scanInert } from '../../src/inert.js'
import { inertChildTags } from '../../src/inert_markdown.js'
import _ from 'lodash'
// @ts-expect-error util.js is plain js without a declaration file
import { parseTags } from '../../src/util.js'

;(globalThis as any)._ = _

// Mirrors _itemTextChanged's effective-tag pipeline (index.svelte) for parity testing only
function effectiveTagsOf(text: string): string[] {
  const clean = text.replaceAll('\u200B', '')
  const scan = scanInert(clean)
  const lctext = scan.grammarText.toLowerCase()
  const parsed = parseTags(lctext)
  let tags: string[] = parsed.all
  const header = scan.grammarText.match(/^(?:\s*<.*>\s*)*([^\n]*)/)!.pop()!.trim()
  const label = parsed.visible[0] && header.toLowerCase().startsWith(parsed.visible[0]) ? parsed.visible[0] : ''
  if (label) {
    const bodies = new Map<string, string>(
      scan.candidates.filter(c => typeof c.value === 'string').map(c => [c.marker, c.value as string])
    )
    const childTags: string[] = []
    for (const marker of childTagRegions(scan)) {
      const body = bodies.get(marker)
      if (body !== undefined) {
        for (const t of inertChildTags(body)) if (!childTags.includes(t)) childTags.push(t)
      }
    }
    const resolvedChild = childTags
      .map(t => resolveRelativeTag(label, t))
      .filter((t): t is string => !!t && !t.startsWith('#_'))
    if (resolvedChild.length) tags = Array.from(new Set(tags.concat(resolvedChild)))
    tags = tags.map(t => resolveRelativeTag(label, t)).filter((t): t is string => !!t)
  }
  return tags
}

test('departedShareKeys: departure, duplicates, index variants, partial removal, rekey and no additions', () => {
  expect(departedShareKeys(['#a', '#share/k1/0'], ['#a'])).toEqual(['k1'])
  expect(departedShareKeys(['#a', '#share/k1/0', '#share/k2/0'], ['#a', '#share/k1/0'])).toEqual(['k2'])
  expect(departedShareKeys(['#a', '#share/old/0'], ['#a', '#share/new/0'])).toEqual(['old'])
  // Duplicates and retained-key index variants do NOT count as key departure
  expect(departedShareKeys(['#a', '#share/k1/0', '#share/k1/1'], ['#a', '#share/k1/1'])).toEqual([])
  expect(departedShareKeys(['#a', '#share/k1/0'], ['#a', '#share/k1/2'])).toEqual([])
  expect(departedShareKeys(['#a', '#share/k1/0'], ['#a', '#share/k1'])).toEqual([])
  expect(departedShareKeys(['#a', '#share/k1'], ['#a', '#share/k1/0'])).toEqual([])
  // Pure additions never depart
  expect(departedShareKeys(['#a'], ['#a', '#share/k1/0'])).toEqual([])
  expect(departedShareKeys(null, ['#share/k1/0'])).toEqual([])
  expect(departedShareKeys(['#share/k1'], null)).toEqual(['k1'])
})

test('pruneShareKeys: clears last map, drops empty indices, preserves unrelated/tagless grants and extras, no additions', () => {
  // Single key removed -> null
  expect(pruneShareKeys({ keys: ['k1'], indices: { k1: 0 } }, ['k1'])).toEqual({ shared: null, changed: true })
  // Partial removal keeps surviving key, index and extra properties (labels)
  expect(
    pruneShareKeys({ keys: ['k1', 'k2'], indices: { k1: 0, k2: 1 }, labels: true }, ['k2'])
  ).toEqual({
    shared: { keys: ['k1'], indices: { k1: 0 }, labels: true },
    changed: true,
  })
  // Tagless dependency / manual grant preserved and empty indices dropped
  expect(
    pruneShareKeys({ keys: ['k_dep', 'k_drop'], indices: { k_drop: 0 }, labels: true }, ['k_drop'])
  ).toEqual({
    shared: { keys: ['k_dep'], labels: true },
    changed: true,
  })
  // Unrelated / tagless grant alone: untouched by reference
  const tagless = { keys: ['k_manual'], indices: { k_manual: 0 } }
  const noOp = pruneShareKeys(tagless, ['k_other'])
  expect(noOp.changed).toBe(false)
  expect(noOp.shared).toBe(tagless)
  // Null / unshared item: never adds grants
  expect(pruneShareKeys(null, ['k1'])).toEqual({ shared: null, changed: false })
  expect(pruneShareKeys(undefined, ['k1'])).toEqual({ shared: null, changed: false })
  expect(pruneShareKeys({ keys: [] }, ['k1'])).toEqual({ shared: { keys: [] }, changed: false })
  // Rekey removes old key and does NOT add new key
  const departedRekey = departedShareKeys(['#a', '#share/old/0'], ['#a', '#share/new/0'])
  expect(pruneShareKeys({ keys: ['old'], indices: { old: 0 } }, departedRekey)).toEqual({ shared: null, changed: true })
})

test('divergent maps and intermediate transitions: independent pruning and single consumption', () => {
  // Divergent staged attr.shared vs live shared (live holds k_prog behind server-confirm guard)
  const attrShared = { keys: ['k1'], indices: { k1: 0 } }
  const liveShared = { keys: ['k1', 'k_prog'], indices: { k1: 0, k_prog: 0 } }
  const dep = departedShareKeys(['#a', '#share/k1/0'], ['#a'])
  expect(pruneShareKeys(attrShared, dep)).toEqual({ shared: null, changed: true })
  expect(pruneShareKeys(liveShared, dep)).toEqual({
    shared: { keys: ['k_prog'], indices: { k_prog: 0 } },
    changed: true,
  })
  // Null attr.shared with pending live grant: attr stays null (no-op), live pruned
  expect(pruneShareKeys(null, dep)).toEqual({ shared: null, changed: false })
  expect(pruneShareKeys({ keys: ['k1'], indices: { k1: 0 } }, dep)).toEqual({ shared: null, changed: true })

  // Intermediate transition v0 -> v1(#share/k1/0) -> v2(private): departed detected on v1 -> v2
  const t0 = ['#a']
  const t1 = ['#a', '#share/k1/0']
  const t2 = ['#a']
  expect(departedShareKeys(t0, t1)).toEqual([])
  expect(departedShareKeys(t1, t2)).toEqual(['k1'])

  // Single consumption: once k1 is consumed on t1 -> t2, a restored dependency { keys: ['k1'] }
  // is not pruned again because t2 -> t2 has no newly departed keys
  expect(departedShareKeys(t2, t2)).toEqual([])
})

test('real effective tags: case, hidden, relative, inert child and excluded code', () => {
  // Case folding
  expect([...shareTagKeys(effectiveTagsOf('#Note #Share/My-Key/0'))]).toEqual(['my-key'])
  // Hidden tag
  expect([...shareTagKeys(effectiveTagsOf('#note #_share/k_hid/2'))]).toEqual(['k_hid'])
  // Relative tags: child, sibling, parent-sibling, hidden relative, label itself
  expect([...shareTagKeys(effectiveTagsOf('#share #/k_child/0'))]).toEqual(['k_child'])
  expect([...shareTagKeys(effectiveTagsOf('#share/old #//k_sib/1'))]).toEqual(['old', 'k_sib'])
  expect([...shareTagKeys(effectiveTagsOf('#a/b #///share/k_up/0'))]).toEqual(['k_up'])
  expect([...shareTagKeys(effectiveTagsOf('#a #_//share/k_hrel/0'))]).toEqual(['k_hrel'])
  expect([...shareTagKeys(effectiveTagsOf('#share/k_lbl/0 body'))]).toEqual(['k_lbl'])
  // Inert child-tag region inside a #share item (agent reply child tags resolve; plain inert body is excluded)
  const inertChildItem = `#share\n<<agent>>\n${encodeInert('see #/k_inert')}`
  expect([...shareTagKeys(effectiveTagsOf(inertChildItem))]).toEqual(['k_inert'])
  const inertExcludedItem = `#note\n${encodeInert('see #share/k_inert_ignored/0')}`
  expect([...shareTagKeys(effectiveTagsOf(inertExcludedItem))]).toEqual([])
  // Excluded code: inline code, fenced code, HTML attribute, HTML comment, macro
  const excluded = [
    '#note',
    '`#share/k_inline/0`',
    '```js\nconst x = "#share/k_fence/0"\n```',
    '<div title="#share/k_attr/0"></div>',
    '<!-- #share/k_comment/0 -->',
    '<< "#share/k_macro/0" >>',
  ].join('\n')
  expect([...shareTagKeys(effectiveTagsOf(excluded))]).toEqual([])
})

test('SHARE_TAG_REGEX agrees with external/mind.items/sharer.js consolidated regex on examples', () => {
  const examples: Array<[string, [string, string | undefined] | null]> = [
    ['#share/abc', ['abc', undefined]],
    ['#share/a-b_1/0', ['a-b_1', '0']],
    ['#share/key123/42', ['key123', '42']],
    ['#share/k/bad', null],
    ['#share/', null],
    ['#share/k/', null],
    ['#share/k/0/extra', null],
    ['#other/k/0', null],
    ['x#share/k/0', null],
    ['#share/k/0 ', null],
  ]
  const sharerPath = resolve(process.cwd(), '../mind.items/sharer.js')
  let itemRegex: RegExp | null = null
  if (existsSync(sharerPath)) {
    const src = readFileSync(sharerPath, 'utf8')
    const matches = src.match(/\/\^#share\\\/[^\n]+\//g) ?? []
    expect(matches.length, 'sharer.js consolidates share regex to one pattern').toBe(1)
    const m = src.match(/const _share_tag_regex = \/(.+)\//)
    expect(m, '_share_tag_regex declared in sharer.js').toBeTruthy()
    itemRegex = new RegExp(m![1])
  }
  for (const [tag, expected] of examples) {
    const mApp = SHARE_TAG_REGEX.exec(tag)
    const appPair = mApp ? [mApp[1], mApp[2]] : null
    expect(appPair, `app regex on ${tag}`).toEqual(expected)
    if (itemRegex) {
      const mItem = itemRegex.exec(tag)
      const itemPair = mItem ? [mItem[1], mItem[2]] : null
      expect(itemPair, `sharer.js regex agrees on ${tag}`).toEqual(appPair)
    }
  }
})

test('isOwnPendingAdded: shared-cache fixed-page re-entry distinguishes genuine own echo from another tab', () => {
  // Own creates (tempIdFromSavedId) are always skipped in every mode
  expect(
    isOwnPendingAdded({ fixed: false, hasTempId: true, present: false, retainedRemoval: false, matchesUnacked: false, matchesSaved: false })
  ).toBe(true)
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: true, present: true, retainedRemoval: true, matchesUnacked: false, matchesSaved: false })
  ).toBe(true)

  // Non-fixed mode keeps existing presence-based creation check intact
  expect(
    isOwnPendingAdded({ fixed: false, hasTempId: false, present: true, retainedRemoval: false, matchesUnacked: false, matchesSaved: false })
  ).toBe(true)
  expect(
    isOwnPendingAdded({ fixed: false, hasTempId: false, present: false, retainedRemoval: false, matchesUnacked: false, matchesSaved: false })
  ).toBe(false)

  // Fixed page: brand-new row is never skipped
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: false, present: false, retainedRemoval: false, matchesUnacked: false, matchesSaved: false })
  ).toBe(false)

  // Fixed page retained row: another tab sharing the cache re-adds with new payload -> MUST NOT skip
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: false, present: true, retainedRemoval: true, matchesUnacked: false, matchesSaved: false })
  ).toBe(false)
  // Fixed page retained row under deferred/remote removal: another tab restores identical prior payload -> MUST NOT skip
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: false, present: true, retainedRemoval: true, matchesUnacked: false, matchesSaved: true })
  ).toBe(false)
  // Fixed page retained row: genuine own in-flight echo (matches unackedWrites) -> skip
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: false, present: true, retainedRemoval: true, matchesUnacked: true, matchesSaved: false })
  ).toBe(true)
  // Fixed page settled row (no pending removal): exact settled echo -> skip, differing payload -> apply
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: false, present: true, retainedRemoval: false, matchesUnacked: false, matchesSaved: true })
  ).toBe(true)
  expect(
    isOwnPendingAdded({ fixed: true, hasTempId: false, present: true, retainedRemoval: false, matchesUnacked: false, matchesSaved: false })
  ).toBe(false)
})

test('shouldClearShareLostToken: only matching local non-dependency callback clears a loss token', () => {
  // Controlled callback ordering: older queued remote callback runs after local loss token 1 is set
  let currentToken: number | undefined = 1
  const runCallback = (callbackToken: number, opts: { remote?: boolean; dependency?: boolean } = {}) => {
    if (shouldClearShareLostToken(currentToken, callbackToken, opts)) currentToken = undefined
  }
  // 1. Remote non-dependency callback cannot clear token 1 (even if a token were passed)
  runCallback(0, { remote: true, dependency: false })
  expect(currentToken, 'remote callback with token 0 leaves shareLostToken intact').toBe(1)
  runCallback(1, { remote: true, dependency: false })
  expect(currentToken, 'remote callback never clears shareLostToken').toBe(1)
  // 2. Older local callback (token 0) and dependency callback cannot clear token 1
  runCallback(0, { remote: false, dependency: false })
  expect(currentToken, 'older local callback (token 0) leaves shareLostToken intact').toBe(1)
  runCallback(1, { remote: false, dependency: true })
  expect(currentToken, 'dependency callback leaves shareLostToken intact').toBe(1)
  // 3. Fallback timer from older loss (token 1) cannot clear newer loss (token 2)
  currentToken = 2
  runCallback(1, { remote: false, dependency: false })
  expect(currentToken, 'stale fallback timer (token 1) cannot clear newer loss (token 2)').toBe(2)
  // 4. Matching local non-dependency callback clears token 2
  runCallback(2, { remote: false, dependency: false })
  expect(currentToken, 'matching local callback clears shareLostToken').toBeUndefined()
})

test('canReleaseHold: older delivery receiptSeq cannot release a newer removal hold', () => {
  expect(canReleaseHold(undefined, 1), 'no hold to release').toBe(false)
  expect(canReleaseHold(1, undefined), 'missing receiptSeq never releases hold').toBe(false)
  expect(canReleaseHold(2, 1), 'older delivery receiptSeq cannot release a newer removal hold').toBe(false)
  expect(canReleaseHold(2, 2), 'matching delivery receiptSeq releases hold').toBe(true)
  expect(canReleaseHold(2, 3), 'newer delivery receiptSeq releases older hold').toBe(true)
})

test('fixed-page writer withdrawal exemption: prepared, issued, ack/receipt orders, consumed, failed, and rejoined', async () => {
  // 1. Prepared (before submitWithFixedWithdrawal / during encryption): no token recorded yet -> NOT exempted
  const prepared: FixedWithdrawalState = {}
  expect(consumeFixedWithdrawal(prepared), 'prepared save before submission is not exempted').toBe(false)

  // 2. Non-transitions record no exemption (non-fixed, saved already lacked key, or outgoing still carries key)
  const nonFixed: FixedWithdrawalState = {}
  await submitWithFixedWithdrawal(nonFixed, { fixed: false, savedHasKey: true, outgoingHasKey: false, token: 1 }, async () => {})
  expect(consumeFixedWithdrawal(nonFixed), 'non-fixed submission records no exemption').toBe(false)

  const alreadyKeyless: FixedWithdrawalState = {}
  await submitWithFixedWithdrawal(alreadyKeyless, { fixed: true, savedHasKey: false, outgoingHasKey: false, token: 2 }, async () => {})
  expect(consumeFixedWithdrawal(alreadyKeyless), 'second withdrawal from keyless savedAttr is not exempted').toBe(false)

  const stillShared: FixedWithdrawalState = {}
  await submitWithFixedWithdrawal(stillShared, { fixed: true, savedHasKey: true, outgoingHasKey: true, token: 3 }, async () => {})
  expect(consumeFixedWithdrawal(stillShared), 'shared write carrying key is not exempted').toBe(false)

  // 3. Issued + received before acknowledgment -> single-use consumption; second removal is NOT exempted
  const rxFirst: FixedWithdrawalState = {}
  let resolveRx!: () => void
  const rxPromise = submitWithFixedWithdrawal(
    rxFirst,
    { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 4 },
    () => new Promise<void>(resolve => (resolveRx = resolve))
  )
  expect(consumeFixedWithdrawal(rxFirst), 'first matching removal consumes issued exemption before ACK').toBe(true)
  expect(consumeFixedWithdrawal(rxFirst), 'consumed exemption cannot excuse a second removal').toBe(false)
  resolveRx()
  await rxPromise
  expect(consumeFixedWithdrawal(rxFirst), 'ACK after consumption does not re-arm exemption').toBe(false)

  // 4. Issued + acknowledged before receipt -> ACK keeps token alive until first removal consumes it once
  const ackFirst: FixedWithdrawalState = {}
  await submitWithFixedWithdrawal(ackFirst, { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 5 }, async () => {})
  expect(consumeFixedWithdrawal(ackFirst), 'exemption survives server ACK until first matching removal').toBe(true)
  expect(consumeFixedWithdrawal(ackFirst), 'second removal after ACK+consume is not exempted').toBe(false)

  // 5. Failed submission -> invalidates its own token and leaves no exemption; stale failure cannot clear newer token
  const failed: FixedWithdrawalState = {}
  await expect(
    submitWithFixedWithdrawal(
      failed,
      { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 6 },
      async () => {
        throw new Error('permission-denied')
      }
    )
  ).rejects.toThrow('permission-denied')
  expect(consumeFixedWithdrawal(failed), 'failed submission leaves no exemption for a later removal').toBe(false)

  const superseded: FixedWithdrawalState = {}
  let rejectOld!: (e: Error) => void
  const oldPromise = submitWithFixedWithdrawal(
    superseded,
    { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 7 },
    () => new Promise<void>((_res, rej) => (rejectOld = rej))
  )
  await submitWithFixedWithdrawal(superseded, { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 8 }, async () => {})
  rejectOld(new Error('stale-failure'))
  await expect(oldPromise).rejects.toThrow('stale-failure')
  expect(consumeFixedWithdrawal(superseded), 'newer submission token survives stale failure invalidation').toBe(true)

  // 6. Intervening re-entry (rejoined) -> invalidates any unconsumed exemption
  const rejoined: FixedWithdrawalState = {}
  await submitWithFixedWithdrawal(rejoined, { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 9 }, async () => {})
  expect(invalidateFixedWithdrawal(rejoined), 'intervening re-entry invalidates unconsumed exemption').toBe(true)
  expect(consumeFixedWithdrawal(rejoined), 'removal after intervening re-entry is not exempted').toBe(false)

  // 7. Follow-up keyless write while prior withdrawal's token is unconsumed preserves existing token
  const followUp: FixedWithdrawalState = {}
  await submitWithFixedWithdrawal(followUp, { fixed: true, savedHasKey: true, outgoingHasKey: false, token: 10 }, async () => {})
  await submitWithFixedWithdrawal(followUp, { fixed: true, savedHasKey: false, outgoingHasKey: false, token: 11 }, async () => {})
  expect(consumeFixedWithdrawal(followUp), 'unconsumed withdrawal token survives follow-up keyless save').toBe(true)
  expect(beginFixedWithdrawal(followUp, { savedHasKey: false, outgoingHasKey: false, token: 12 })).toBe(0)
})
