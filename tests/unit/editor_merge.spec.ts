import { expect, test } from '@playwright/test'

import { decideRemoteEditorUpdate, mergeEditorText } from '../../src/editor_merge.js'
import { applyRestoringWitness, type ReconcileItem } from '../../src/reconcile.js'

// Table tests for the open-editor three-way line merge (src/editor_merge.ts).
// Covers every case required for keeping unsaved typing on remote `modified` delivery:
// no change on one side; incoming changes before, after, and between two owner edits;
// identical changes; overlaps (same line, adjacent lines, deletion vs edit, same-point appends);
// appended block at EOF while typing in the middle vs at the very end; empty texts;
// missing vs present trailing line break; Windows CRLF line endings; multi-step merges;
// and exact caret/selection offset mapping through every clean merge.

function expectClean(base: string, ours: string, theirs: string, expectedText: string) {
  const res = mergeEditorText(base, ours, theirs)
  expect(res.conflict, 'expected clean merge').toBe(false)
  if (res.conflict) throw new Error('unreachable')
  expect(res.text).toBe(expectedText)
  // monotonicity and bounds invariant across every offset of `ours`
  let prev = 0
  for (let i = 0; i <= ours.length; i++) {
    const mapped = res.mapOffset(i)
    expect(mapped, `offset ${i} in bounds`).toBeGreaterThanOrEqual(0)
    expect(mapped, `offset ${i} <= merged length`).toBeLessThanOrEqual(res.text.length)
    expect(mapped, `offset ${i} monotonic`).toBeGreaterThanOrEqual(prev)
    prev = mapped
  }
  return res
}

function expectConflict(base: string, ours: string, theirs: string) {
  const res = mergeEditorText(base, ours, theirs)
  expect(res).toEqual({ conflict: true, text: null, mapOffset: null })
}

test('no change on one side (or neither side)', () => {
  const base = 'line 1\nline 2\nline 3'
  // neither changed
  const same = expectClean(base, base, base, base)
  expect(same.mapOffset(0)).toBe(0)
  expect(same.mapOffset(7)).toBe(7)
  expect(same.mapOffset(base.length)).toBe(base.length)

  // theirs unchanged, ours changed
  const oursOnly = 'line 1\nline 2 edited\nline 3'
  const rOurs = expectClean(base, oursOnly, base, oursOnly)
  expect(rOurs.mapOffset(oursOnly.indexOf('edited'))).toBe(oursOnly.indexOf('edited'))
  expect(rOurs.mapOffset(oursOnly.length)).toBe(oursOnly.length)

  // ours unchanged, theirs changed (incoming before and inside)
  const theirsOnly = 'prepended\nline 1\nline 2 remote\nline 3'
  const rTheirs = expectClean(base, base, theirsOnly, theirsOnly)
  // offset at 'line 1' shifts past 'prepended\n'
  expect(rTheirs.mapOffset(0)).toBe('prepended\n'.length)
  // offset at 'line 3' shifts past both prepended and ' remote'
  expect(rTheirs.mapOffset(base.indexOf('line 3'))).toBe(theirsOnly.indexOf('line 3'))
  // offset inside a line replaced by theirs stays within that replaced line
  const insideReplaced = rTheirs.mapOffset(base.indexOf('line 2') + 4)
  expect(insideReplaced).toBe(theirsOnly.indexOf('line 2 remote') + 4)
})

test('changes at different places: incoming before, after, and between two of the owner edits', () => {
  const base = 'L0\nL1\nL2\nL3\nL4\nL5\nL6'

  // incoming before owner edit
  {
    const ours = 'L0\nL1\nL2\nL3\nL4\nL5_ours\nL6'
    const theirs = 'TOP_A\nTOP_B\nL0_remote\nL1\nL2\nL3\nL4\nL5\nL6'
    const expected = 'TOP_A\nTOP_B\nL0_remote\nL1\nL2\nL3\nL4\nL5_ours\nL6'
    const res = expectClean(base, ours, theirs, expected)
    const oPos = ours.indexOf('_ours')
    const mPos = expected.indexOf('_ours')
    expect(res.mapOffset(oPos)).toBe(mPos)
    expect(res.mapOffset(oPos + '_ours'.length)).toBe(mPos + '_ours'.length)
    expect(res.text.slice(res.mapOffset(oPos), res.mapOffset(oPos + '_ours'.length))).toBe('_ours')
  }

  // incoming after owner edit
  {
    const ours = 'L0\nL1_ours\nL2\nL3\nL4\nL5\nL6'
    const theirs = 'L0\nL1\nL2\nL3\nL4\nL5_remote\nEXTRA\nL6'
    const expected = 'L0\nL1_ours\nL2\nL3\nL4\nL5_remote\nEXTRA\nL6'
    const res = expectClean(base, ours, theirs, expected)
    const oPos = ours.indexOf('_ours')
    expect(res.mapOffset(oPos)).toBe(oPos)
    expect(res.mapOffset(ours.indexOf('L2'))).toBe(expected.indexOf('L2'))
    // caret on L6 (after the incoming edit) shifts past '_remote\nEXTRA'
    expect(res.mapOffset(ours.indexOf('L6'))).toBe(expected.indexOf('L6'))
  }

  // incoming between two of the owner edits
  {
    const ours = 'L0_ours\nL1\nL2\nL3\nL4\nL5\nL6_ours'
    const theirs = 'L0\nL1\nL2\nL3_remote\nL3_extra\nL4\nL5\nL6'
    const expected = 'L0_ours\nL1\nL2\nL3_remote\nL3_extra\nL4\nL5\nL6_ours'
    const res = expectClean(base, ours, theirs, expected)
    // first owner edit: unchanged offset
    expect(res.mapOffset(ours.indexOf('L0_ours') + 7)).toBe(expected.indexOf('L0_ours') + 7)
    // second owner edit: shifted by the incoming delta between them
    const secondStart = ours.indexOf('L6_ours')
    const secondEnd = secondStart + 'L6_ours'.length
    expect(res.mapOffset(secondStart)).toBe(expected.indexOf('L6_ours'))
    expect(res.text.slice(res.mapOffset(secondStart), res.mapOffset(secondEnd))).toBe('L6_ours')
  }
})

test('same change on both sides is no conflict, alone or alongside non-overlapping edits', () => {
  const base = 'L0\nL1\nL2\nL3\nL4'
  // identical whole-text edit
  const identical = 'L0\nL1_same\nL2\nL3\nL4'
  const r1 = expectClean(base, identical, identical, identical)
  expect(r1.mapOffset(identical.indexOf('_same'))).toBe(identical.indexOf('_same'))

  // identical edit on L1 PLUS owner-only edit on L4
  const ours = 'L0\nL1_same\nL2\nL3\nL4_ours'
  const theirs = 'L0\nL1_same\nL2\nL3\nL4'
  const r2 = expectClean(base, ours, theirs, ours)
  expect(r2.mapOffset(ours.indexOf('_ours'))).toBe(ours.indexOf('_ours'))

  // identical edit on L1 PLUS incoming-only edit on L4
  const ours2 = 'L0\nL1_same\nL2\nL3\nL4'
  const theirs2 = 'L0\nL1_same\nL2\nL3\nL4_remote'
  const r3 = expectClean(base, ours2, theirs2, theirs2)
  expect(r3.mapOffset(ours2.indexOf('_same'))).toBe(theirs2.indexOf('_same'))
})

test('overlaps conflict: same line, adjacent lines, deletion vs edit, insertion inside deletion', () => {
  const base = 'L0\nL1\nL2\nL3'
  // both edit the same line differently
  expectConflict(base, 'L0\nL1_ours\nL2\nL3', 'L0\nL1_theirs\nL2\nL3')
  // adjacent lines (touching with no unchanged base line between them)
  expectConflict(base, 'L0\nL1_ours\nL2\nL3', 'L0\nL1\nL2_theirs\nL3')
  // deletion against an edit of the same line (both directions)
  expectConflict(base, 'L0\nL2\nL3', 'L0\nL1_theirs\nL2\nL3')
  expectConflict(base, 'L0\nL1_ours\nL2\nL3', 'L0\nL2\nL3')
  // different insertions at the same point
  expectConflict(base, 'L0\nOURS\nL1\nL2\nL3', 'L0\nTHEIRS\nL1\nL2\nL3')
  // insertion inside a deleted range
  expectConflict(base, 'L0\nL3', 'L0\nL1\nINSERTED\nL2\nL3')
  // partial overlap where only part matches
  expectConflict(base, 'L0\nL1_same\nL2_ours\nL3', 'L0\nL1_same\nL2\nL3')
})

test('appended block at the end: merges while typing in the middle, conflicts while typing at the very end', () => {
  const base = '#note\nfirst paragraph\nsecond paragraph\nclosing line'
  const block = '\n\n```_output\nagent reply\n```'
  const theirs = base + block

  // typing in the middle (unchanged `closing line` stands between the edit and EOF)
  const oursMiddle = '#note\nfirst paragraph with typing\nsecond paragraph\nclosing line'
  const expectedMiddle = oursMiddle + block
  const res = expectClean(base, oursMiddle, theirs, expectedMiddle)
  const caret = oursMiddle.indexOf('with typing') + 'with typing'.length
  expect(res.mapOffset(caret)).toBe(caret)
  // even a caret at the very end of `closing line` stays before the appended block
  expect(res.mapOffset(oursMiddle.length)).toBe(oursMiddle.length)

  // typing on the very last line (touches EOF where the block is appended) -> conflict
  const oursLastLine = '#note\nfirst paragraph\nsecond paragraph\nclosing line extended'
  expectConflict(base, oursLastLine, theirs)

  // appending a new line at the very end (same-point insertion at EOF) -> conflict
  const oursAppended = base + '\nmy new line at end'
  expectConflict(base, oursAppended, theirs)

  // pressing Enter at the very end (trailing newline added at EOF) -> conflict
  expectConflict(base, base + '\n', theirs)
})

test('todo tree region rewritten elsewhere while typing below the region merges cleanly', () => {
  const base = '#todo fix widget\n<!--inert-->\ntree v1\n- step 1\n<!--/inert-->'
  const ours = base + '\nfollow-up note'
  const theirs = '#todo fix widget\n<!--inert-->\ntree v2\n- step 1 done\n- step 2\n<!--/inert-->'
  const expected = theirs + '\nfollow-up note'
  const res = expectClean(base, ours, theirs, expected)
  const noteStart = ours.indexOf('follow-up note')
  const noteEnd = ours.length
  expect(res.mapOffset(noteStart)).toBe(expected.indexOf('follow-up note'))
  expect(res.mapOffset(noteEnd)).toBe(expected.length)
  expect(res.text.slice(res.mapOffset(noteStart), res.mapOffset(noteEnd))).toBe('follow-up note')
})

test('empty texts: empty base, empty ours, empty theirs', () => {
  // empty base, only ours typed
  const r1 = expectClean('', 'typed', '', 'typed')
  expect(r1.mapOffset(5)).toBe(5)
  // empty base, only theirs arrived
  const r2 = expectClean('', '', 'arrived', 'arrived')
  expect(r2.mapOffset(0)).toBe(0)
  // empty base, both typed the same
  const r3 = expectClean('', 'same\nline', 'same\nline', 'same\nline')
  expect(r3.mapOffset(4)).toBe(4)
  // empty base, both typed differently -> conflict
  expectConflict('', 'ours', 'theirs')
  // non-empty base, ours cleared all, theirs unchanged -> empty
  const r4 = expectClean('a\nb', '', 'a\nb', '')
  expect(r4.mapOffset(0)).toBe(0)
  // non-empty base, ours cleared all, theirs edited -> conflict
  expectConflict('a\nb', '', 'a\nb\nc')
  // non-empty base, theirs cleared all, ours edited -> conflict
  expectConflict('a\nb', 'a\nb edited', '')
  // non-empty base, both cleared all -> empty
  const r5 = expectClean('a\nb', '', '', '')
  expect(r5.mapOffset(0)).toBe(0)
})

test('last line break: missing vs present trailing newline handled symmetrically', () => {
  // base has no trailing newline, theirs appends block WITH trailing newline, ours edits earlier line
  {
    const base = 'a\nb\nc'
    const ours = 'a edited\nb\nc'
    const theirs = 'a\nb\nc\n\nblock\n'
    const expected = 'a edited\nb\nc\n\nblock\n'
    const res = expectClean(base, ours, theirs, expected)
    expect(res.mapOffset(ours.indexOf('edited'))).toBe(expected.indexOf('edited'))
    expect(res.mapOffset(ours.length)).toBe(ours.length)
  }

  // base HAS trailing newline, ours edits last line, theirs appends block -> conflict (same as without)
  expectConflict('a\nb\n', 'a\nb edited\n', 'a\nb\n\nblock\n')

  // base HAS trailing newline, ours edits line 0, theirs appends block without trailing newline
  {
    const base = 'a\nb\nc\n'
    const ours = 'a edited\nb\nc\n'
    const theirs = 'a\nb\nc\n\nblock'
    const expected = 'a edited\nb\nc\n\nblock'
    const res = expectClean(base, ours, theirs, expected)
    expect(res.mapOffset(ours.indexOf('edited'))).toBe(expected.indexOf('edited'))
    // caret after trailing '\n' of `c\n` stays right after `c\n`, before `\nblock`
    expect(res.mapOffset(ours.length)).toBe('a edited\nb\nc\n'.length)
  }

  // trailing-newline-only change on one side merges with non-EOF edit on the other
  {
    const base = 'a\nb'
    const ours = 'a\nb\n'
    const theirs = 'x\na\nb'
    const expected = 'x\na\nb\n'
    const res = expectClean(base, ours, theirs, expected)
    // caret on the new blank line after 'b\n' shifts past 'x\n'
    expect(res.mapOffset(ours.length)).toBe(expected.length)
  }
  {
    const base = 'a\nb'
    const ours = 'a edited\nb'
    const theirs = 'a\nb\n'
    const expected = 'a edited\nb\n'
    const res = expectClean(base, ours, theirs, expected)
    expect(res.mapOffset(ours.length)).toBe(ours.length)
  }

  // trailing-newline-only change on one side conflicts with last-line edit on the other
  expectConflict('a\nb', 'a\nb edited', 'a\nb\n')
  expectConflict('a\nb\n', 'a\nb', 'a\nb\nc\n')
  // same appended line but disagreeing trailing newline -> conflict
  expectConflict('a\nb', 'a\nb\nc\n', 'a\nb\nc')
  // same trailing-newline-only addition on both sides -> clean
  const rSame = expectClean('a\nb', 'a\nb\n', 'a\nb\n', 'a\nb\n')
  expect(rSame.mapOffset(4)).toBe(4)
})

test('Windows CRLF line endings normalize to LF without false conflicts and map offsets cleanly', () => {
  // base and theirs carry CRLF while textarea `ours` carries LF
  {
    const base = 'L0\r\nL1\r\nL2\r\nL3'
    const ours = 'L0\nL1_ours\nL2\nL3'
    const theirs = 'TOP\r\nL0\r\nL1\r\nL2\r\nL3\r\nBOT'
    const expected = 'TOP\nL0\nL1_ours\nL2\nL3\nBOT'
    const res = expectClean(base, ours, theirs, expected)
    const oPos = ours.indexOf('_ours')
    expect(res.mapOffset(oPos)).toBe(expected.indexOf('_ours'))
  }

  // `ours` itself carries CRLF (synthetic caller): mapOffset converts from CRLF offsets to LF offsets
  {
    const base = 'L0\r\nL1\r\nL2'
    const ours = 'L0\r\nL1\r\nL2_ours'
    const theirs = 'TOP\r\nL0\r\nL1\r\nL2'
    const expected = 'TOP\nL0\nL1\nL2_ours'
    const res = expectClean(base, ours, theirs, expected)
    const oStart = ours.indexOf('L2_ours')
    const oEnd = ours.length
    expect(res.text.slice(res.mapOffset(oStart), res.mapOffset(oEnd))).toBe('L2_ours')
  }

  // incoming change that only changes LF to CRLF is a no-op
  const res = expectClean('a\nb', 'a\nb_ours', 'a\r\nb', 'a\nb_ours')
  expect(res.mapOffset('a\nb_ours'.length)).toBe('a\nb_ours'.length)
})

test('incoming deletion before and after caret maps offsets cleanly', () => {
  // adjacent deletion right before an edited line conflicts
  expectConflict('del0\ndel1\nkeep\ntail0', 'del0\ndel1\nkeep_ours\ntail0', 'keep\ntail0')
  const base = 'del0\ndel1\nsep\nkeep\ntail0\ntail1'
  const ours = 'del0\ndel1\nsep\nkeep_ours\ntail0\ntail1'
  // theirs deletes lines before caret, separated by unchanged `sep`
  {
    const theirs = 'sep\nkeep\ntail0\ntail1'
    const expected = 'sep\nkeep_ours\ntail0\ntail1'
    const res = expectClean(base, ours, theirs, expected)
    expect(res.mapOffset(ours.indexOf('_ours'))).toBe(expected.indexOf('_ours'))
    // offset inside deleted prefix collapses to start of surviving line (`sep`)
    expect(res.mapOffset(2)).toBe(0)
  }
  // theirs deletes lines at end after caret
  {
    const base2 = 'head_0\nkeep\ndel_tail'
    const ours2 = 'head_ours\nkeep\ndel_tail'
    const theirs2 = 'head_0\nkeep'
    const expected2 = 'head_ours\nkeep'
    const res = expectClean(base2, ours2, theirs2, expected2)
    expect(res.mapOffset(ours2.indexOf('_ours'))).toBe(expected2.indexOf('_ours'))
    // offset inside deleted tail clamps to end of merged text
    expect(res.mapOffset(ours2.length)).toBe(expected2.length)
  }
})

test('several changes in a row merge against each incoming text as the new base', () => {
  const base0 = 'L0\nL1\nL2\nL3'
  const ours0 = 'L0\nL1_ours\nL2\nL3'
  const remote1 = 'L0\nL1\nL2\nL3\nB1'
  const m1 = expectClean(base0, ours0, remote1, 'L0\nL1_ours\nL2\nL3\nB1')
  const caret1 = m1.mapOffset(ours0.indexOf('_ours') + 5)
  expect(m1.text.slice(caret1 - 5, caret1)).toBe('_ours')

  // second change rewrites B1 and inserts at top; base is now remote1
  const remote2 = 'HDR\nL0\nL1\nL2\nL3\nB1_v2\nB2'
  // note: HDR inserts at [0,0), L0 separates it from ours's [1,2), L2+L3 separate [1,2) from [4,5)
  const m2 = expectClean(remote1, m1.text, remote2, 'HDR\nL0\nL1_ours\nL2\nL3\nB1_v2\nB2')
  const caret2 = m2.mapOffset(caret1)
  expect(m2.text.slice(caret2 - 5, caret2)).toBe('_ours')
})

test('just over the 2,000-step Myers cap: fallback treats a separated edit inside a large rewrite as an overlap', () => {
  // Replacing 1 line costs 2 Myers edit steps (1 delete + 1 insert).
  // Replacing 500 lines before the unchanged middle and 501 lines after costs 2,002 steps (> 2,000),
  // so diffLines falls back to one whole-middle hunk spanning across `mid_target`.
  const before = Array.from({ length: 500 }, (_, i) => `a_${i}`)
  const after = Array.from({ length: 501 }, (_, i) => `b_${i}`)
  const baseLines = ['top', ...before, 'mid_guard_1', 'mid_target', 'mid_guard_2', ...after, 'bottom']
  const oursLines = [...baseLines]
  oursLines[1 + 500 + 1] = 'mid_target_ours' // separated from both rewritten regions by guard lines
  const theirsLines = [
    'top',
    ...before.map(l => `r_${l}`),
    'mid_guard_1',
    'mid_target',
    'mid_guard_2',
    ...after.map(l => `r_${l}`),
    'bottom',
  ]

  const res = mergeEditorText(baseLines.join('\n'), oursLines.join('\n'), theirsLines.join('\n'))
  expect(res).toEqual({ conflict: true, text: null, mapOffset: null })
})

test('decideRemoteEditorUpdate: table of shared base, live draft, and incoming text', () => {
  const base = '#note\nheader\nkeep\nbody\n```js_input\n2 + 2\n```'
  const draftAfterRun = '#note\nheader\nkeep\nbody typed\n```js_input\n2 + 2\n```\n\n```_output\n4\n```'
  const remoteOtherLine = '#note\nheader remote\nkeep\nbody\n```js_input\n2 + 2\n```'
  const remoteSameLine = '#note\nheader\nkeep\nbody remote\n```js_input\n2 + 2\n```'
  const expectedMerged = '#note\nheader remote\nkeep\nbody typed\n```js_input\n2 + 2\n```\n\n```_output\n4\n```'

  // 1. draft equals base, incoming equals base (clean touch) -> keep
  expect(decideRemoteEditorUpdate(base, base, base)).toEqual({ kind: 'keep' })

  // 2. draft equals base, incoming changed (clean editor) -> take incoming
  expect(decideRemoteEditorUpdate(base, base, remoteOtherLine)).toEqual({
    kind: 'take',
    text: remoteOtherLine,
  })

  // 3. missing draft (null/undefined) -> keep when incoming matches base, else take incoming
  expect(decideRemoteEditorUpdate(base, null, base)).toEqual({ kind: 'keep' })
  expect(decideRemoteEditorUpdate(base, undefined, remoteOtherLine)).toEqual({
    kind: 'take',
    text: remoteOtherLine,
  })

  // 4. draft ahead of base (e.g. typed + Run output or _Item.write), incoming equals base (touch) -> keep
  expect(decideRemoteEditorUpdate(base, draftAfterRun, base)).toEqual({ kind: 'keep' })

  // 5. draft ahead of base, incoming equals draft (both made the same edit) -> keep
  expect(decideRemoteEditorUpdate(base, remoteOtherLine, remoteOtherLine)).toEqual({ kind: 'keep' })

  // 6. draft ahead of base, incoming changed elsewhere -> merge with mapped offsets
  const merged = decideRemoteEditorUpdate(base, draftAfterRun, remoteOtherLine)
  expect(merged.kind).toBe('merge')
  if (merged.kind !== 'merge') throw new Error('unreachable')
  expect(merged.text).toBe(expectedMerged)
  const typedPos = draftAfterRun.indexOf('typed')
  const mappedPos = merged.mapOffset(typedPos)
  expect(merged.text.slice(mappedPos, mappedPos + 'typed'.length)).toBe('typed')

  // 7. draft ahead of base, incoming changed the same line -> conflict
  expect(decideRemoteEditorUpdate(base, draftAfterRun, remoteSameLine)).toEqual({ kind: 'conflict' })

  // 8. CRLF incoming against LF draft: clean touch -> keep; clean edit -> take; dirty disjoint -> merge
  const crlfBase = base.replaceAll('\n', '\r\n')
  const crlfOther = remoteOtherLine.replaceAll('\n', '\r\n')
  expect(decideRemoteEditorUpdate(crlfBase, base, crlfBase)).toEqual({ kind: 'keep' })
  expect(decideRemoteEditorUpdate(crlfBase, base, crlfOther)).toEqual({ kind: 'take', text: crlfOther })
  const crlfMerged = decideRemoteEditorUpdate(crlfBase, draftAfterRun, crlfOther)
  expect(crlfMerged.kind).toBe('merge')
  if (crlfMerged.kind !== 'merge') throw new Error('unreachable')
  expect(crlfMerged.text).toBe(expectedMerged)
})

test('decideRemoteEditorUpdate: retry after partial apply + applyRestoringWitness reaches the same outcome', () => {
  type FakeItem = ReconcileItem & { text: string; editorText: string; remoteConflict: boolean }

  const runApply = (item: FakeItem, incoming: string, failBeforeEditor: boolean) => {
    let seenDecision: ReturnType<typeof decideRemoteEditorUpdate> | null = null
    applyRestoringWitness(() => {
      // Mirrors index.svelte's modified branch: capture base from item.savedText BEFORE overwriting
      const baseText = item.savedText ?? ''
      item.text = item.savedText = incoming
      if (failBeforeEditor) throw new Error('simulated downstream hook throw')
      const decision = decideRemoteEditorUpdate(baseText, item.editorText, item.text)
      seenDecision = decision
      if (decision.kind === 'take' || decision.kind === 'merge') item.editorText = decision.text
      else if (decision.kind === 'conflict') item.remoteConflict = true
    }, item)
    return seenDecision!
  }

  const base = '#item\nheader\nkeep\nbody'
  const cases: Array<{
    name: string
    liveText: string
    draft: string
    incoming: string
    expectedKind: 'keep' | 'take' | 'merge' | 'conflict'
    expectedDraft: string
    expectedConflict: boolean
  }> = [
    {
      name: 'clean editor',
      liveText: base,
      draft: base,
      incoming: '#item\nheader remote\nkeep\nbody',
      expectedKind: 'take',
      expectedDraft: '#item\nheader remote\nkeep\nbody',
      expectedConflict: false,
    },
    {
      name: 'disjoint edit after Run (item.text == draft != savedText)',
      liveText: '#item\nheader\nkeep\nbody typed\n```_output\n4\n```',
      draft: '#item\nheader\nkeep\nbody typed\n```_output\n4\n```',
      incoming: '#item\nheader remote\nkeep\nbody',
      expectedKind: 'merge',
      expectedDraft: '#item\nheader remote\nkeep\nbody typed\n```_output\n4\n```',
      expectedConflict: false,
    },
    {
      name: 'overlapping edit',
      liveText: base,
      draft: '#item\nheader\nkeep\nbody ours',
      incoming: '#item\nheader\nkeep\nbody theirs',
      expectedKind: 'conflict',
      expectedDraft: '#item\nheader\nkeep\nbody ours',
      expectedConflict: true,
    },
    {
      name: 'touch after Run',
      liveText: '#item\nheader\nkeep\nbody typed\n```_output\n4\n```',
      draft: '#item\nheader\nkeep\nbody typed\n```_output\n4\n```',
      incoming: base,
      expectedKind: 'keep',
      expectedDraft: '#item\nheader\nkeep\nbody typed\n```_output\n4\n```',
      expectedConflict: false,
    },
  ]

  for (const tc of cases) {
    // Clean first attempt (reference)
    const direct: FakeItem = {
      savedText: base,
      savedTime: 1,
      savedAttr: null,
      text: tc.liveText,
      editorText: tc.draft,
      remoteConflict: false,
    }
    const directDecision = runApply(direct, tc.incoming, false)
    expect(directDecision.kind, `${tc.name} (direct)`).toBe(tc.expectedKind)
    expect(direct.editorText, `${tc.name} (direct draft)`).toBe(tc.expectedDraft)
    expect(direct.remoteConflict, `${tc.name} (direct conflict)`).toBe(tc.expectedConflict)

    // Attempt 1 throws after assigning item.text = item.savedText = incoming; witness restores savedText only
    const retried: FakeItem = {
      savedText: base,
      savedTime: 1,
      savedAttr: null,
      text: tc.liveText,
      editorText: tc.draft,
      remoteConflict: false,
    }
    expect(() => runApply(retried, tc.incoming, true)).toThrow('simulated downstream hook throw')
    expect(retried.text, `${tc.name}: live item.text stayed at incoming after throw`).toBe(tc.incoming)
    expect(retried.savedText, `${tc.name}: witness restored savedText`).toBe(base)

    // Attempt 2 retries and reaches the exact same outcome as the clean first attempt
    const retryDecision = runApply(retried, tc.incoming, false)
    expect(retryDecision.kind, `${tc.name} (retry)`).toBe(directDecision.kind)
    expect(retried.editorText, `${tc.name} (retry draft)`).toBe(direct.editorText)
    expect(retried.remoteConflict, `${tc.name} (retry conflict)`).toBe(direct.remoteConflict)
  }
})
