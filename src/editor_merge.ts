// Line-based three-way merge for an item's open editor when a remote `modified` document arrives
// while the editor holds unsaved text (index.svelte's `applyRemoteToOpenEditor`). Kept pure so
// every case and its offset mapping are table-tested without a browser (tests/unit/editor_merge.spec.ts).
//
// Rules:
// - Line endings: Windows CRLF (`\r\n`) and standalone CR (`\r`) are normalized to LF (`\n`) on
//   all three inputs (matching HTML textarea values and mind.page items). `mapOffset` maps offsets
//   from the caller's `ours` string (adjusting for any `\r\n` it carried) into the normalized
//   merged string.
// - Trailing line break: each normalized text is represented as `{ lines, trailingNewline }` (an
//   exact bijection: `""` -> `{ [], false }`, `"a"` -> `{ ["a"], false }`, `"a\n"` -> `{ ["a"], true }`),
//   so a missing final `\n` does not turn an append after the last line into a modification of
//   that line. A change to `trailingNewline` alone counts as touching the end of `base`
//   (`base.lines.length`), so editing the last line or appending at EOF still conflicts with an
//   incompatible end-of-file change on the other side, while editing an earlier line merges cleanly.
// - Non-overlapping hunks: two hunks `[a0, a1)` and `[b0, b1)` in `base` line coordinates do not
//   touch iff `a1 < b0 || b1 < a0` (at least one unchanged base line stands between them).
//   Touching or overlapping hunks on both sides are grouped into one cluster; identical output
//   (lines, and `trailingNewline` when the cluster touches EOF) on both sides is no conflict,
//   otherwise the merge reports `{ conflict: true }` and the caller keeps `ours` verbatim.
// - Offset mapping: every surviving line of `ours` maps 1-to-1 to its exact line in `merged`, so
//   a caret or selection on the owner's text stays on the exact same characters (shifted by
//   incoming changes before it, unchanged by incoming changes after it). Offsets inside lines
//   replaced or deleted by an incoming-only hunk clamp cleanly within that replacement (or the
//   deletion point), keeping `mapOffset` monotonically non-decreasing and within `[0, text.length]`.

export type EditorMergeResult =
  | { conflict: false; text: string; mapOffset: (offset: number) => number }
  | { conflict: true; text: null; mapOffset: null }

export type RemoteEditorDecision =
  | { kind: 'keep' }
  | { kind: 'take'; text: string }
  | { kind: 'merge'; text: string; mapOffset: (offset: number) => number }
  | { kind: 'conflict' }

type SplitText = { lines: string[]; trailingNewline: boolean }

type Hunk = {
  baseStart: number
  baseEnd: number
  sideStart: number
  sideEnd: number
  lines: string[]
}

type OffsetSpan = {
  oursStart: number
  oursEnd: number
  mergedStart: number
  mergedEnd: number
}

const MAX_MYERS_D = 2000

function normalizeNewlines(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

function mapRawToNormalized(raw: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, raw.length))
  if (!raw.includes('\r')) return clamped
  let crlf = 0
  for (let i = 0; i < clamped; i++) {
    if (raw[i] === '\r' && raw[i + 1] === '\n') crlf++
  }
  return clamped - crlf
}

function splitText(text: string): SplitText {
  if (text === '') return { lines: [], trailingNewline: false }
  const trailingNewline = text.endsWith('\n')
  const body = trailingNewline ? text.slice(0, -1) : text
  return { lines: body.split('\n'), trailingNewline }
}

function joinText(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return ''
  return lines.join('\n') + (trailingNewline ? '\n' : '')
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function lineStarts(lines: string[]): number[] {
  const starts = new Array<number>(lines.length)
  let pos = 0
  for (let i = 0; i < lines.length; i++) {
    starts[i] = pos
    pos += lines[i].length + 1
  }
  return starts
}

// Shortest line-edit script from `a` to `b` as non-touching base-indexed hunks.
// Strips common prefix first (then common suffix) so duplicate appended lines anchor at EOF.
function diffLines(a: string[], b: string[]): Hunk[] {
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++

  let suffix = 0
  const maxSuffix = Math.min(a.length - prefix, b.length - prefix)
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const n = a.length - prefix - suffix
  const m = b.length - prefix - suffix
  if (n === 0 && m === 0) return []
  if (n === 0 || m === 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + n,
        sideStart: prefix,
        sideEnd: prefix + m,
        lines: b.slice(prefix, prefix + m),
      },
    ]
  }

  const maxD = Math.min(n + m, MAX_MYERS_D)
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice(maxD - d, maxD + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[maxD + k - 1] < v[maxD + k + 1])) {
        x = v[maxD + k + 1]
      } else {
        x = v[maxD + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[prefix + x] === b[prefix + y]) {
        x++
        y++
      }
      v[maxD + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD >= 0) break
  }

  if (foundD < 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + n,
        sideStart: prefix,
        sideEnd: prefix + m,
        lines: b.slice(prefix, prefix + m),
      },
    ]
  }

  const equals: Array<{ ax: number; by: number; len: number }> = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d]
    const k = x - y
    const prevK = k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d]) ? k + 1 : k - 1
    const prevX = prevV[prevK + d]
    const prevY = prevX - prevK
    const snakeStartX = prevK === k + 1 ? prevX : prevX + 1
    const snakeStartY = prevK === k + 1 ? prevY + 1 : prevY
    if (x > snakeStartX) {
      equals.push({ ax: snakeStartX, by: snakeStartY, len: x - snakeStartX })
    }
    x = prevX
    y = prevY
  }
  if (x > 0) equals.push({ ax: 0, by: 0, len: x })
  equals.reverse()

  const hunks: Hunk[] = []
  let curA = 0
  let curB = 0
  for (const eq of equals) {
    if (curA < eq.ax || curB < eq.by) {
      hunks.push({
        baseStart: prefix + curA,
        baseEnd: prefix + eq.ax,
        sideStart: prefix + curB,
        sideEnd: prefix + eq.by,
        lines: b.slice(prefix + curB, prefix + eq.by),
      })
    }
    curA = eq.ax + eq.len
    curB = eq.by + eq.len
  }
  if (curA < n || curB < m) {
    hunks.push({
      baseStart: prefix + curA,
      baseEnd: prefix + n,
      sideStart: prefix + curB,
      sideEnd: prefix + m,
      lines: b.slice(prefix + curB, prefix + m),
    })
  }
  return hunks
}

function applyCluster(baseLines: string[], cStart: number, cEnd: number, hunks: Hunk[]): string[] {
  const out: string[] = []
  let pos = cStart
  for (const h of hunks) {
    for (let i = pos; i < h.baseStart; i++) out.push(baseLines[i])
    for (const line of h.lines) out.push(line)
    pos = h.baseEnd
  }
  for (let i = pos; i < cEnd; i++) out.push(baseLines[i])
  return out
}

export function mergeEditorText(base: string, ours: string, theirs: string): EditorMergeResult {
  const baseNorm = normalizeNewlines(base)
  const oursNorm = normalizeNewlines(ours)
  const theirsNorm = normalizeNewlines(theirs)

  if (theirsNorm === baseNorm || oursNorm === theirsNorm) {
    return {
      conflict: false,
      text: oursNorm,
      mapOffset: offset => mapRawToNormalized(ours, offset),
    }
  }

  const baseSplit = splitText(baseNorm)
  const oursSplit = splitText(oursNorm)
  const theirsSplit = splitText(theirsNorm)

  const baseLines = baseSplit.lines
  const oursLines = oursSplit.lines
  const theirsLines = theirsSplit.lines
  const baseLen = baseLines.length

  const oursHunks = diffLines(baseLines, oursLines)
  const theirsHunks = diffLines(baseLines, theirsLines)
  const oursChangedTN = oursSplit.trailingNewline !== baseSplit.trailingNewline
  const theirsChangedTN = theirsSplit.trailingNewline !== baseSplit.trailingNewline

  const mergedLines: string[] = []
  const oursToMerged: Array<number | null> = new Array(oursLines.length).fill(null)
  const replacedSpans: Array<OffsetSpan | null> = new Array(oursLines.length).fill(null)

  let oi = 0
  let ti = 0
  let basePos = 0
  let oursPos = 0
  let eofHandled = false
  let mergedTN = baseSplit.trailingNewline

  const emitUnchanged = (untilBase: number) => {
    const count = untilBase - basePos
    for (let i = 0; i < count; i++) {
      oursToMerged[oursPos + i] = mergedLines.length
      mergedLines.push(baseLines[basePos + i])
    }
    basePos = untilBase
    oursPos += count
  }

  while (oi < oursHunks.length || ti < theirsHunks.length) {
    const nextO = oi < oursHunks.length ? oursHunks[oi] : null
    const nextT = ti < theirsHunks.length ? theirsHunks[ti] : null
    let cStart: number
    let cEnd: number
    const clusterOurs: Hunk[] = []
    const clusterTheirs: Hunk[] = []

    if (nextO && (!nextT || nextO.baseStart <= nextT.baseStart)) {
      cStart = nextO.baseStart
      cEnd = nextO.baseEnd
      clusterOurs.push(nextO)
      oi++
    } else {
      cStart = nextT!.baseStart
      cEnd = nextT!.baseEnd
      clusterTheirs.push(nextT!)
      ti++
    }

    let grew = true
    while (grew) {
      grew = false
      while (oi < oursHunks.length && oursHunks[oi].baseStart <= cEnd) {
        cEnd = Math.max(cEnd, oursHunks[oi].baseEnd)
        clusterOurs.push(oursHunks[oi])
        oi++
        grew = true
      }
      while (ti < theirsHunks.length && theirsHunks[ti].baseStart <= cEnd) {
        cEnd = Math.max(cEnd, theirsHunks[ti].baseEnd)
        clusterTheirs.push(theirsHunks[ti])
        ti++
        grew = true
      }
    }

    emitUnchanged(cStart)

    const oursSlice = applyCluster(baseLines, cStart, cEnd, clusterOurs)
    const theirsSlice = applyCluster(baseLines, cStart, cEnd, clusterTheirs)
    const touchesEof = cEnd === baseLen
    const oursTouches = clusterOurs.length > 0 || (touchesEof && oursChangedTN)
    const theirsTouches = clusterTheirs.length > 0 || (touchesEof && theirsChangedTN)

    if (oursTouches && theirsTouches) {
      const tnMatch = !touchesEof || oursSplit.trailingNewline === theirsSplit.trailingNewline
      if (!arraysEqual(oursSlice, theirsSlice) || !tnMatch) {
        return { conflict: true, text: null, mapOffset: null }
      }
      for (let i = 0; i < oursSlice.length; i++) {
        oursToMerged[oursPos + i] = mergedLines.length
        mergedLines.push(oursSlice[i])
      }
      if (touchesEof) {
        mergedTN = oursSplit.trailingNewline
        eofHandled = true
      }
    } else if (oursTouches) {
      for (let i = 0; i < oursSlice.length; i++) {
        oursToMerged[oursPos + i] = mergedLines.length
        mergedLines.push(oursSlice[i])
      }
      if (touchesEof) {
        mergedTN = oursSplit.trailingNewline
        eofHandled = true
      }
    } else {
      const mStart = mergedLines.length
      for (const line of theirsSlice) mergedLines.push(line)
      const mEnd = mergedLines.length
      const span: OffsetSpan = {
        oursStart: oursPos,
        oursEnd: oursPos + oursSlice.length,
        mergedStart: mStart,
        mergedEnd: mEnd,
      }
      for (let i = 0; i < oursSlice.length; i++) {
        replacedSpans[oursPos + i] = span
      }
      if (touchesEof) {
        mergedTN = theirsSplit.trailingNewline
        eofHandled = true
      }
    }

    basePos = cEnd
    oursPos += oursSlice.length
  }

  emitUnchanged(baseLen)

  if (!eofHandled) {
    if (oursChangedTN) mergedTN = oursSplit.trailingNewline
    else if (theirsChangedTN) mergedTN = theirsSplit.trailingNewline
  }
  if (mergedLines.length === 0) mergedTN = false

  const mergedText = joinText(mergedLines, mergedTN)
  const oursStarts = lineStarts(oursLines)
  const mergedStarts = lineStarts(mergedLines)

  const mapOffset = (rawOffset: number): number => {
    const pos = mapRawToNormalized(ours, rawOffset)
    if (oursLines.length === 0) return 0
    if (oursSplit.trailingNewline && pos === oursNorm.length) {
      const last = oursLines.length - 1
      const mk = oursToMerged[last]
      if (mk !== null) {
        return Math.min(mergedStarts[mk] + mergedLines[mk].length + 1, mergedText.length)
      }
      return mergedText.length
    }

    // Binary search for the line `k` containing `pos`:
    // line `k` spans `[oursStarts[k], oursStarts[k] + oursLines[k].length]`.
    let lo = 0
    let hi = oursLines.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (oursStarts[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    const k = lo
    const col = Math.min(pos - oursStarts[k], oursLines[k].length)
    const mk = oursToMerged[k]
    if (mk !== null) {
      return mergedStarts[mk] + col
    }

    const span = replacedSpans[k]!
    if (span.mergedStart < span.mergedEnd) {
      const oChunkStart = oursStarts[span.oursStart]
      const mChunkStart = mergedStarts[span.mergedStart]
      const lastM = span.mergedEnd - 1
      const mChunkEnd = mergedStarts[lastM] + mergedLines[lastM].length
      return Math.min(mChunkStart + (pos - oChunkStart), mChunkEnd)
    }
    return span.mergedStart < mergedLines.length ? mergedStarts[span.mergedStart] : mergedText.length
  }

  return { conflict: false, text: mergedText, mapOffset }
}

// Decides how an incoming remote document affects an open item editor, comparing the editor's
// live draft against the last text shared with the server (`base`, i.e. `item.savedText` before
// the incoming snapshot is applied — not `item.text`, which Run or `_Item.write` can advance
// locally without saving):
// - `keep`: nothing to change in the editor (incoming equals base, or merge already matches draft)
// - `take`: editor has nothing unsaved against `base`, so replace it with `incoming`
// - `merge`: non-overlapping edits merged, with raw-offset mapper for caret/selection
// - `conflict`: overlapping edits; caller keeps the whole draft verbatim and raises the sign
export function decideRemoteEditorUpdate(
  base: string,
  draft: string | null | undefined,
  incoming: string
): RemoteEditorDecision {
  const baseNorm = normalizeNewlines(base)
  const incomingNorm = normalizeNewlines(incoming)
  if (incomingNorm === baseNorm) return { kind: 'keep' }
  if (draft == null) return { kind: 'take', text: incoming }
  const draftNorm = normalizeNewlines(draft)
  if (draftNorm === baseNorm) return { kind: 'take', text: incoming }
  const result = mergeEditorText(base, draft, incoming)
  if (result.conflict) return { kind: 'conflict' }
  if (result.text === draftNorm) return { kind: 'keep' }
  return { kind: 'merge', text: result.text, mapOffset: result.mapOffset }
}
