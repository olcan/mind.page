// In-place last-change view for MindPage items:
// - Reads server-ordered `saved_at DESC` history copies (pages 2, 6, 10; at most 18), falling back
//   to one legacy `time DESC` read (6 copies, no timestamp shown; marked approximate only when
//   save order is genuinely ambiguous).
// - Computes a minimal line diff (Myers with prefix/suffix trimming and bounded fallback), folds
//   unchanged stretches, caps drawn lines at 2,000, and renders line by line inside one inert HTML
//   block (pre-scanning code fences across full texts before folding).
// - Coordinates target state (item, link, close callback) separately from completed results so
//   callback-only redraws render nothing and pending reads keep the last coherent comparison.

import { Marked, type Tokens } from 'marked'
import { decodeEntities, grammarRefs } from './inert_markdown.js'

const STAMPED_PAGE_SIZES = [2, 6, 10]
const LEGACY_LIMIT = 6
const DEFAULT_FOLD_CONTEXT = 2
const MAX_MYERS_D = 1000
const MAX_DRAWN_LINES = 2000
const MAX_INDENT_SPACES = 24
const MAX_CACHE_ENTRIES = 100
const PREFETCH_CONCURRENCY = 2
const PREFETCH_CAP = 60
// eslint-disable-next-line no-control-regex
const C0_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g
const REPLACEMENT = '\uFFFD'

export const NEW_ITEM_STATUS = 'new item'
export const NO_RECENT_CHANGE_STATUS = 'no change in recent copies'
export const APPROXIMATE_NOTE = 'Save order is uncertain for this comparison.'
export const UNKNOWN_TIME_LABEL = 'save time unknown'
export const UNKNOWN_TIME_TITLE = 'The save time of the earlier version is unavailable for this comparison.'

// Exact shape of static/external-link.svg drawn inline with currentColor so the glyph shares
// the link's blue styling in both dark and inverted light themes without an extra asset fetch.
const EXTERNAL_LINK_SVG =
  '<svg class="lc-ext" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path fill="currentColor" d="M 9 2 L 9 3 L 12.292969 3 L 6.023438 9.273438 L 6.726563 9.976563 L 13 3.707031 L 13 7 L 14 7 L 14 2 Z M 4 4 C 2.894531 4 2 4.894531 2 6 L 2 12 C 2 13.105469 2.894531 14 4 14 L 10 14 C 11.105469 14 12 13.105469 12 12 L 12 7 L 11 8 L 11 12 C 11 12.550781 10.550781 13 10 13 L 4 13 C 3.449219 13 3 12.550781 3 12 L 3 6 C 3 5.449219 3.449219 5 4 5 L 8 5 L 9 4 Z"/>' +
  '</svg>'

export interface HistoryEntry<TDoc = unknown> {
  doc: TDoc
  time?: number
  saved_at?: unknown
}

export interface HistoryReader<TDoc = unknown> {
  readStampedPage(pageSize: number, after: TDoc | null): Promise<HistoryEntry<TDoc>[]>
  readLegacy(limitCount: number): Promise<HistoryEntry<TDoc>[]>
  decryptText(entry: HistoryEntry<TDoc>): Promise<string | null>
  onStampedError?(error: unknown): void
  cancelled?(): boolean
  speculativeLegacy?: boolean
}

export type PreviousCopy =
  | { text: string; storedAt: number | null; approximate: boolean }
  | { text: null; exhausted: boolean }
  | { cancelled: true }

export interface DiffLine {
  kind: 'kept' | 'removed' | 'added'
  text: string
  beforeIndex?: number
  afterIndex?: number
}

export type DiffEntry =
  | { kind: 'line'; line: DiffLine }
  | { kind: 'fold'; count: number; start: number; end: number }

export interface LastChangeLabel {
  text: string
  unique?: boolean
  selected?: 'primary' | 'secondary' | null
}

export interface RenderLastChangeOptions {
  storedAt?: number | null
  status?: string | null
  historyUrl?: string | null
  approximate?: boolean
  context?: number
  locale?: string
  label?: LastChangeLabel | null
  expandedFolds?: ReadonlySet<number> | readonly number[]
}

export type FenceLineKind = 'none' | 'fence' | 'code'

export interface PreparedLastChangeDiff {
  lines: DiffLine[]
  beforeFence: FenceLineKind[]
  afterFence: FenceLineKind[]
  entries: DiffEntry[]
  foldCount: number
}

export interface LastChangeItem {
  id: string
  savedId: string | null | undefined
  text: string
  label?: LastChangeLabel | null
}

export interface LastChangeView {
  id: string
  html: string
  showNormal: boolean
}

export interface LastChangeControllerDeps {
  canShow(): boolean
  resolveItem(id: string): LastChangeItem | null
  findPrevious(
    savedId: string,
    currentText: string,
    cancelled: () => boolean,
    options?: { background?: boolean }
  ): Promise<PreviousCopy | null>
  onChange(view: LastChangeView | null): void
  isHidden?: () => boolean
  locale?: () => string | undefined
  onError?: (error: unknown) => void
}

function finiteNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function savedAtMillis(raw: unknown): number | null {
  if (raw == null) return null
  if (typeof raw === 'number') return finiteNum(raw)
  if (raw instanceof Date) return finiteNum(raw.getTime())
  if (typeof raw === 'object') {
    const obj = raw as { seconds?: unknown; nanoseconds?: unknown; toMillis?: unknown }
    if (typeof obj.toMillis === 'function') {
      try {
        return finiteNum((obj.toMillis as () => unknown)())
      } catch {
        return null
      }
    }
    if (finiteNum(obj.seconds) !== null && finiteNum(obj.nanoseconds) !== null) {
      return Math.floor((obj.seconds as number) * 1000 + (obj.nanoseconds as number) / 1e6)
    }
  }
  return null
}

// Starts the first stamped page (`saved_at DESC`) and the legacy `time DESC` read concurrently so
// unstamped or single-stamped items take one server round trip instead of two; the legacy read's
// result is used ONLY when the stamped pages (2, 6, 10; at most 18) find no differing copy or fail.
// Only the stamped query itself is caught for missing/building-index fallback; decryption errors
// propagate. A legacy hit is marked approximate only when its order is genuinely in doubt:
// missing/non-finite `time`, another copy in the page sharing that `time` with a third text
// (differing from both hit and current), or a full page whose last copy is the hit (or shares the
// hit's `time`, so the tie may continue past the page). No item `time` is ever substituted for a
// stored `saved_at`.
export async function findPreviousCopy<TDoc>(
  currentText: string,
  reader: HistoryReader<TDoc>
): Promise<PreviousCopy> {
  if (reader.cancelled?.()) return { cancelled: true }

  // Foreground comparisons (`speculativeLegacy !== false`) start page 1 of stamped copies FIRST
  // and the legacy `time DESC` read right beside it in the same synchronous turn so unstamped
  // items take one round trip. Background comparisons pass `speculativeLegacy: false` and issue
  // queries sequentially so no orphaned legacy reads outlive a prefetch slot.
  const speculativeLegacy = reader.speculativeLegacy !== false
  let firstStampedRaw: Promise<HistoryEntry<TDoc>[]>
  try {
    firstStampedRaw = reader.readStampedPage(STAMPED_PAGE_SIZES[0], null)
  } catch (error) {
    firstStampedRaw = Promise.reject(error)
  }
  let legacyPromise: Promise<{ ok: boolean; entries?: HistoryEntry<TDoc>[]; error?: unknown }> | null = null
  if (speculativeLegacy) {
    let legacyRaw: Promise<HistoryEntry<TDoc>[]>
    try {
      legacyRaw = reader.readLegacy(LEGACY_LIMIT)
    } catch (error) {
      legacyRaw = Promise.reject(error)
    }
    legacyPromise = legacyRaw.then(
      entries => ({ ok: true, entries }),
      error => ({ ok: false, error })
    )
  }

  let stampedWorked = true
  let stampedExhausted = false
  let sawUnreadable = false
  let cursor: TDoc | null = null
  for (let pageIdx = 0; pageIdx < STAMPED_PAGE_SIZES.length; pageIdx++) {
    const pageSize = STAMPED_PAGE_SIZES[pageIdx]
    if (reader.cancelled?.()) return { cancelled: true }
    let entries: HistoryEntry<TDoc>[]
    try {
      entries = await (pageIdx === 0 ? firstStampedRaw : reader.readStampedPage(pageSize, cursor))
    } catch (error) {
      stampedWorked = false
      reader.onStampedError?.(error)
      break
    }
    if (reader.cancelled?.()) return { cancelled: true }
    for (const entry of entries) {
      const text = await reader.decryptText(entry)
      if (reader.cancelled?.()) return { cancelled: true }
      if (text === null) {
        sawUnreadable = true
      } else if (text !== currentText) {
        return {
          text,
          storedAt: savedAtMillis(entry.saved_at),
          approximate: false,
        }
      }
    }
    if (entries.length < pageSize) {
      stampedExhausted = true
      break
    }
    cursor = entries[entries.length - 1].doc
  }

  if (reader.cancelled?.()) return { cancelled: true }
  let legacy: HistoryEntry<TDoc>[]
  if (legacyPromise) {
    const legacyOutcome = await legacyPromise
    if (reader.cancelled?.()) return { cancelled: true }
    if (!legacyOutcome.ok) throw legacyOutcome.error
    legacy = legacyOutcome.entries ?? []
  } else {
    legacy = await reader.readLegacy(LEGACY_LIMIT)
    if (reader.cancelled?.()) return { cancelled: true }
  }
  const decrypted = new Map<number, string | null>()
  let hitIndex = -1
  let hitText = ''
  for (let i = 0; i < legacy.length; i++) {
    const entry = legacy[i]
    if (stampedWorked && entry.saved_at != null) continue
    const text = await reader.decryptText(entry)
    if (reader.cancelled?.()) return { cancelled: true }
    decrypted.set(i, text)
    if (text === null) {
      sawUnreadable = true
    } else if (text !== currentText) {
      hitIndex = i
      hitText = text
      break
    }
  }
  if (hitIndex < 0) {
    return { text: null, exhausted: stampedExhausted && legacy.length < LEGACY_LIMIT && !sawUnreadable }
  }

  const hitTime = finiteNum(legacy[hitIndex].time)
  let approximate = hitTime === null
  if (!approximate) {
    for (let j = 0; j < legacy.length; j++) {
      if (j === hitIndex) continue
      const other = legacy[j]
      if (finiteNum(other.time) !== hitTime) continue
      if (stampedWorked && stampedExhausted && other.saved_at != null) continue
      let otherText: string | null
      if (decrypted.has(j)) {
        otherText = decrypted.get(j) ?? null
      } else {
        otherText = await reader.decryptText(other)
        if (reader.cancelled?.()) return { cancelled: true }
        decrypted.set(j, otherText)
      }
      if (otherText !== null && otherText !== hitText && otherText !== currentText) {
        approximate = true
        break
      }
    }
  }
  if (!approximate && legacy.length >= LEGACY_LIMIT) {
    const lastTime = finiteNum(legacy[legacy.length - 1].time)
    if (hitIndex === legacy.length - 1 || lastTime === hitTime) approximate = true
  }
  return { text: hitText, storedAt: null, approximate }
}

function splitLines(text: string): string[] {
  return text ? text.replace(/\r\n?/g, '\n').split('\n') : []
}

function normalizeHunks(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = []
  let removed: DiffLine[] = []
  let added: DiffLine[] = []
  const flush = () => {
    for (const l of removed) out.push(l)
    for (const l of added) out.push(l)
    removed = []
    added = []
  }
  for (const line of lines) {
    if (line.kind === 'kept') {
      flush()
      out.push(line)
    } else if (line.kind === 'removed') removed.push(line)
    else added.push(line)
  }
  flush()
  return out
}

export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const out: DiffLine[] = []
  for (let i = 0; i < prefix; i++) out.push({ kind: 'kept', text: a[i], beforeIndex: i, afterIndex: i })

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  const n = aMid.length
  const m = bMid.length

  if (n === 0) {
    for (let j = 0; j < m; j++) out.push({ kind: 'added', text: bMid[j], afterIndex: prefix + j })
  } else if (m === 0) {
    for (let i = 0; i < n; i++) out.push({ kind: 'removed', text: aMid[i], beforeIndex: prefix + i })
  } else {
    const maxD = Math.min(n + m, MAX_MYERS_D)
    const offset = maxD
    const v = new Int32Array(2 * maxD + 1)
    const trace: Int32Array[] = []
    let foundD = -1
    for (let d = 0; d <= maxD; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x =
          k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
            ? v[offset + k + 1]
            : v[offset + k - 1] + 1
        let y = x - k
        while (x < n && y < m && aMid[x] === bMid[y]) {
          x++
          y++
        }
        v[offset + k] = x
        if (x >= n && y >= m) {
          foundD = d
          break
        }
      }
      trace.push(v.slice(offset - d, offset + d + 1))
      if (foundD >= 0) break
    }
    if (foundD < 0) {
      for (let i = 0; i < n; i++) out.push({ kind: 'removed', text: aMid[i], beforeIndex: prefix + i })
      for (let j = 0; j < m; j++) out.push({ kind: 'added', text: bMid[j], afterIndex: prefix + j })
    } else {
      const midOps: DiffLine[] = []
      let x = n
      let y = m
      for (let step = foundD; step > 0; step--) {
        const prev = trace[step - 1]
        const prevOff = step - 1
        const k = x - y
        const prevK = k === -step || (k !== step && prev[k - 1 + prevOff] < prev[k + 1 + prevOff]) ? k + 1 : k - 1
        const prevX = prev[prevK + prevOff]
        const prevY = prevX - prevK
        while (x > prevX && y > prevY) {
          midOps.push({ kind: 'kept', text: aMid[x - 1], beforeIndex: prefix + x - 1, afterIndex: prefix + y - 1 })
          x--
          y--
        }
        if (x === prevX) {
          midOps.push({ kind: 'added', text: bMid[prevY], afterIndex: prefix + prevY })
          y--
        } else {
          midOps.push({ kind: 'removed', text: aMid[prevX], beforeIndex: prefix + prevX })
          x--
        }
      }
      while (x > 0 && y > 0) {
        midOps.push({ kind: 'kept', text: aMid[x - 1], beforeIndex: prefix + x - 1, afterIndex: prefix + y - 1 })
        x--
        y--
      }
      midOps.reverse()
      for (const op of midOps) out.push(op)
    }
  }

  for (let i = 0; i < suffix; i++) {
    const bi = a.length - suffix + i
    const ai = b.length - suffix + i
    out.push({ kind: 'kept', text: a[bi], beforeIndex: bi, afterIndex: ai })
  }
  return normalizeHunks(out)
}

export function foldDiff(lines: readonly DiffLine[], context = DEFAULT_FOLD_CONTEXT): DiffEntry[] {
  const ctx = Math.max(0, Math.floor(context))
  const len = lines.length
  if (len === 0) return []
  const visible = new Uint8Array(len)
  let anyChanged = false
  for (let i = 0; i < len; i++) {
    if (lines[i].kind !== 'kept') {
      anyChanged = true
      for (let k = Math.max(0, i - ctx); k <= Math.min(len - 1, i + ctx); k++) visible[k] = 1
    }
  }
  if (!anyChanged) return lines.map(line => ({ kind: 'line', line }))

  const out: DiffEntry[] = []
  let i = 0
  while (i < len) {
    if (visible[i]) {
      out.push({ kind: 'line', line: lines[i++] })
    } else {
      let end = i
      while (end < len && !visible[end]) end++
      if (end - i < 2) {
        for (let k = i; k < end; k++) out.push({ kind: 'line', line: lines[k] })
      } else {
        out.push({ kind: 'fold', count: end - i, start: i, end })
      }
      i = end
    }
  }
  return out
}

function scanCodeFenceKinds(lines: readonly string[]): FenceLineKind[] {
  const kinds = new Array<FenceLineKind>(lines.length).fill('none')
  let openChar = ''
  let openLen = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!openChar) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(line)
      if (m && (m[1][0] === '~' || !line.includes('`', m[0].length))) {
        openChar = m[1][0]
        openLen = m[1].length
        kinds[i] = 'fence'
      }
    } else {
      const m = (openChar === '`' ? /^ {0,3}(`{3,})/ : /^ {0,3}(~{3,})/).exec(line)
      if (m && m[1].length >= openLen && /^[ \t]*$/.test(line.slice(m[0].length))) {
        kinds[i] = 'fence'
        openChar = ''
        openLen = 0
      } else {
        kinds[i] = 'code'
      }
    }
  }
  return kinds
}

export function scanCodeFences(lines: readonly string[]): boolean[] {
  return scanCodeFenceKinds(lines).map(kind => kind !== 'none')
}

function safeHistoryUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url.trim()) return null
  try {
    const parsed = new URL(url.trim())
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? parsed.href : null
  } catch {
    return null
  }
}

function formatStoredAt(millis: number | null | undefined, locale?: string): string {
  if (typeof millis !== 'number' || !Number.isFinite(millis)) return ''
  try {
    return new Date(millis)
      .toLocaleString(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      .replace(/,\s*/g, ' ')
  } catch {
    return new Date(millis).toISOString().slice(0, 16).replace('T', ' ')
  }
}

// Tag characters mirror `tagRegex` in src/util.js; scanning post-lex inside text tokens adds zero
// `start(src)` callbacks to Marked so long lines with unclosed brackets or many tags stay linear.
const TAG_CHAR = '[^#\\s<>&?!,.;:"\'`(){}\\[\\]]'
const TAG_START_RE = new RegExp(`(^|[\\s(])(#${TAG_CHAR}+)`, 'g')
const TAG_MID_RE = new RegExp(`([\\s(])(#${TAG_CHAR}+)`, 'g')

function syntaxSpan(text: string): string {
  return '<span class="lc-syntax">' + grammarRefs(text) + '</span>'
}

const INLINE_ENTITY_RE = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g
const CHG_OPEN = '<span class="lc-chg">'
const CHG_CLOSE = '</span>'
let chgMatched = false

type TextPiece = { tag: boolean; start: number; end: number; text: string }
type InlineParser = { parseInline(tokens: Tokens.Generic[]): string }
const escPlain = (t: string) => grammarRefs(decodeEntities(t))
const wrapSlice = (t: string, s: number, e: number, esc: (x: string) => string) =>
  esc(t.slice(0, s)) + CHG_OPEN + esc(t.slice(s, e)) + CHG_CLOSE + esc(t.slice(e))

function plainTouchesEntity(seg: string, s: number, e: number): boolean {
  if (!seg.includes('&')) return false
  INLINE_ENTITY_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = INLINE_ENTITY_RE.exec(seg)) !== null) {
    if (m.index >= e) break
    if (s < e ? m.index + m[0].length > s : m.index < s && s < m.index + m[0].length) return true
  }
  return false
}

function splitTextTags(raw: string, startBoundary: boolean): TextPiece[] {
  if (!raw.includes('#')) return [{ tag: false, start: 0, end: raw.length, text: raw }]
  const re = startBoundary ? TAG_START_RE : TAG_MID_RE
  re.lastIndex = 0
  const pieces: TextPiece[] = []
  let at = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const tagStart = m.index + m[1].length
    const tagEnd = tagStart + m[2].length
    if (raw[tagEnd] === '#') continue
    if (tagStart > at) pieces.push({ tag: false, start: at, end: tagStart, text: raw.slice(at, tagStart) })
    pieces.push({ tag: true, start: tagStart, end: tagEnd, text: m[2] })
    at = tagEnd
  }
  if (at < raw.length) pieces.push({ tag: false, start: at, end: raw.length, text: raw.slice(at) })
  return pieces
}

const renderPieces = (pieces: TextPiece[], innerTag?: TextPiece, s = 0, e = 0) =>
  pieces
    .map(p =>
      p === innerTag
        ? '<span class="lc-syntax">' + wrapSlice(p.text, s - p.start, e - p.start, grammarRefs) + '</span>'
        : p.tag ? syntaxSpan(p.text) : escPlain(p.text)
    )
    .join('')

function renderTextMarked(raw: string, startBoundary: boolean, openAt: number, closeAt: number): string | null {
  const pieces = splitTextTags(raw, startBoundary)
  if (openAt >= 0 && openAt === closeAt) {
    for (const p of pieces) {
      if (openAt === p.start || openAt === p.end) return renderPieces(pieces)
      if (openAt < p.end) return p.tag || !plainTouchesEntity(p.text, openAt - p.start, openAt - p.start) ? renderPieces(pieces) : null
    }
    return null
  }
  if (openAt >= 0 && closeAt >= 0) {
    const innerTag = pieces.find(p => p.tag && openAt >= p.start && closeAt <= p.end && (openAt > p.start || closeAt < p.end))
    if (innerTag) return renderPieces(pieces, innerTag, openAt, closeAt)
  }
  const rs = openAt >= 0 ? openAt : 0
  const re = closeAt >= 0 ? closeAt : raw.length
  for (const p of pieces) {
    if (p.tag && ((openAt > p.start && openAt < p.end) || (closeAt > p.start && closeAt < p.end))) return null
    const os = Math.max(rs, p.start)
    const oe = Math.min(re, p.end)
    if (!p.tag && os < oe && plainTouchesEntity(p.text, os - p.start, oe - p.start)) return null
  }
  let out = ''
  for (const p of pieces) {
    if (openAt === p.start) out += CHG_OPEN
    if (p.tag) out += syntaxSpan(p.text)
    else {
      const o = openAt > p.start && openAt < p.end ? openAt - p.start : -1
      const c = closeAt > p.start && closeAt < p.end ? closeAt - p.start : -1
      if (o >= 0 && c >= 0) out += wrapSlice(p.text, o, c, escPlain)
      else if (o >= 0) out += escPlain(p.text.slice(0, o)) + CHG_OPEN + escPlain(p.text.slice(o))
      else if (c >= 0) out += escPlain(p.text.slice(0, c)) + CHG_CLOSE + escPlain(p.text.slice(c))
      else out += escPlain(p.text)
    }
    if (closeAt === p.end) out += CHG_CLOSE
  }
  return out
}

const renderKids = (parser: InlineParser, token: Tokens.Generic) => {
  const sub = token.lcStretch as readonly [number, number] | undefined
  const kids = token.tokens as Tokens.Generic[]
  return sub ? renderMarked(parser, kids, sub) : parser.parseInline(kids)
}

function annotateTagBoundaries(tokens: Tokens.Generic[], parentBoundary: boolean): void {
  let boundary = parentBoundary
  for (const t of tokens) {
    if (t.type === 'text' && !t.tokens) {
      t.lcTagBoundary = boundary
    } else if (Array.isArray(t.tokens)) {
      annotateTagBoundaries(t.tokens, t.type === 'link' || t.type === 'wikilink' ? true : boundary)
    }
    const raw = String(t.raw ?? '')
    if (raw.length > 0) {
      const last = raw[raw.length - 1]
      boundary = last === '(' || /\s/.test(last)
    }
  }
}

function isHtmlCommentLine(rest: string): boolean {
  if (!rest.startsWith('<!--')) return false
  const close = rest.indexOf('-->', 4)
  return close >= 4 && rest.slice(close + 3).trim() === ''
}

let inlineMarked: Marked | null = null
let macroEnabled = false
let noCloseTokens = new WeakSet<object>()
let wikiEnabled = false

function getInlineMarked(): Marked {
  if (inlineMarked) return inlineMarked
  const marked = new Marked({ gfm: true, breaks: false, pedantic: false })
  marked.use({
    extensions: [
      {
        name: 'macro',
        level: 'inline',
        // Marked's built-in inline text rule already stops at `\` and `<`, so no `start` scan is
        // needed; per-line `macroEnabled` and per-token-list `noCloseTokens` keep unclosed `<<`
        // runs strictly linear instead of rescanning the tail at every opening pair.
        tokenizer(src: string, tokens: Tokens.Generic[]) {
          if (!macroEnabled || noCloseTokens.has(tokens)) return undefined
          const openLen = src.startsWith('<<') ? 2 : src.startsWith('\\<<') ? 3 : 0
          if (!openLen) return undefined
          const close = src.indexOf('>>', openLen)
          if (close < 0) {
            noCloseTokens.add(tokens)
            return undefined
          }
          const inner = src.slice(openLen, close)
          if (inner.includes('\n')) return undefined
          return {
            type: 'macro',
            raw: src.slice(0, close + 2),
            text: '<<' + inner + '>>',
          }
        },
        renderer(token: Tokens.Generic) {
          return syntaxSpan(String(token.text ?? ''))
        },
      },
      {
        name: 'wikilink',
        level: 'inline',
        // Marked's built-in inline text rule already stops at `[`, so no `start` scan is needed.
        // Give Marked's own inline link tokenizer first chance so links with bracketed labels
        // (e.g. `[[PDF] guide](/guide)`) keep precedence; otherwise skip `[[[` and stop at the
        // first `[[`, `]]`, or newline so the scan stays linear in the line's length.
        tokenizer(src: string) {
          if (!wikiEnabled || !src.startsWith('[[') || src[2] === '[') {
            return undefined
          }
          const mdLink = this.lexer.options.tokenizer?.link(src)
          if (mdLink) return mdLink
          let close = -1
          for (let i = 2; i < src.length - 1; i++) {
            const ch = src[i]
            if (ch === '\n' || ch === '\r') return undefined
            if (ch === '[' && src[i + 1] === '[') return undefined
            if (ch === ']' && src[i + 1] === ']') {
              close = i
              break
            }
          }
          if (close < 0) return undefined
          const inner = src.slice(2, close)
          if (!inner) return undefined
          const pipe = inner.indexOf('|')
          if (pipe === 0 || pipe === inner.length - 1) return undefined
          const raw = src.slice(0, close + 2)
          if (pipe < 0) {
            return {
              type: 'wikilink',
              raw,
              address: inner,
            }
          }
          const address = inner.slice(0, pipe)
          const label = inner.slice(pipe + 1)
          return {
            type: 'wikilink',
            raw,
            address,
            tokens: this.lexer.inlineTokens(label),
          }
        },
        renderer(token: Tokens.Generic) {
          const address = String(token.address ?? '')
          if (Array.isArray(token.tokens)) {
            return syntaxSpan('[[' + address + '|') + renderKids(this.parser, token) + syntaxSpan(']]')
          }
          return syntaxSpan('[[' + address + ']]')
        },
      },
    ],
    renderer: {
      text(token: Tokens.Text | Tokens.Escape) {
        const inner = (token as Tokens.Text).tokens
        if (inner) return this.parser.parseInline(inner)
        const raw = token.text ?? token.raw ?? ''
        if (token.type !== 'text') return grammarRefs(decodeEntities(raw))
        return raw.includes('#') ? renderPieces(splitTextTags(raw, (token as Tokens.Generic).lcTagBoundary !== false)) : escPlain(raw)
      },
      strong(token: Tokens.Strong) {
        return '<strong>' + renderKids(this.parser, token) + '</strong>'
      },
      em(token: Tokens.Em) {
        return '<em>' + renderKids(this.parser, token) + '</em>'
      },
      del(token: Tokens.Del) {
        return '<del>' + renderKids(this.parser, token) + '</del>'
      },
      codespan(token: Tokens.Codespan) {
        const chg = (token as Tokens.Generic).lcChg as readonly [number, number] | undefined
        return '<code class="lc-code">' + (chg ? wrapSlice(token.text, chg[0], chg[1], grammarRefs) : grammarRefs(token.text)) + '</code>'
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return grammarRefs(token.raw ?? token.text ?? '')
      },
      link(token: Tokens.Link) {
        const raw = token.raw ?? ''
        const href = decodeEntities(token.href ?? '')
        const rawText = decodeEntities(token.text ?? '')
        if (raw.startsWith('<') && raw.endsWith('>')) {
          return syntaxSpan(rawText || decodeEntities(raw.slice(1, -1)))
        }
        if (!raw.startsWith('[')) {
          return syntaxSpan(rawText || decodeEntities(raw))
        }
        if (!token.tokens?.length) return syntaxSpan(href)
        return renderKids(this.parser, token) + ' ' + syntaxSpan('(' + href + ')')
      },
      image(token: Tokens.Image) {
        return '<span class="lc-img">&#91;image&#58; ' + grammarRefs(decodeEntities(token.text || token.href || '')) + '&#93;</span>'
      },
      br() {
        return ' '
      },
    },
  })
  return (inlineMarked = marked)
}

function renderInertInline(text: string, stretch?: readonly [number, number]): string {
  const clean = text.replace(C0_CONTROLS, REPLACEMENT)
  if (!clean) return ''
  const prevEnabled = macroEnabled
  const prevNoClose = noCloseTokens
  const prevWikiEnabled = wikiEnabled
  macroEnabled = clean.includes('<<') && clean.includes('>>')
  noCloseTokens = new WeakSet<object>()
  wikiEnabled = clean.includes('[[') && clean.includes(']]')
  try {
    const marked = getInlineMarked()
    const tokens = marked.Lexer.lexInline(clean, marked.defaults) as Tokens.Generic[]
    if (clean.includes('#')) annotateTagBoundaries(tokens, true)
    const parser = new marked.Parser(marked.defaults)
    if (stretch) {
      chgMatched = false
      if (sumRawLen(tokens) === clean.length) return renderMarked(parser, tokens, stretch)
    }
    return parser.parseInline(tokens)
  } finally {
    macroEnabled = prevEnabled
    noCloseTokens = prevNoClose
    wikiEnabled = prevWikiEnabled
  }
}

type ParsedLine = { kind: string; indent: number; staticHtml?: string; bodyStart: number; body: string; open: string; close: string; empty?: string; checked?: boolean; statePos?: number; task?: string; taskStart?: number }

function parseInertLine(line: string, kind: FenceLineKind): ParsedLine {
  const clean = line.replace(C0_CONTROLS, REPLACEMENT)
  const stat = (indent: number, staticHtml: string): ParsedLine => ({ kind: 's', indent, staticHtml, bodyStart: 0, body: '', open: '', close: '' })
  if (kind === 'code') return stat(0, '<code class="lc-code-line">' + (clean ? grammarRefs(clean) : '&#160;') + '</code>')
  if (kind === 'fence') return stat(0, syntaxSpan(clean))
  let spaces = 0
  let pos = 0
  while (pos < clean.length && (clean[pos] === ' ' || clean[pos] === '\t')) spaces += clean[pos++] === '\t' ? 4 : 1
  const indent = Math.min(spaces, MAX_INDENT_SPACES)
  const rest = clean.slice(pos)
  if (!rest) return stat(0, '<span class="lc-empty">&#160;</span>')
  if (isHtmlCommentLine(rest)) return stat(indent, syntaxSpan(rest))
  if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(rest)) return stat(indent, '<span class="lc-hr"></span>')
  const h = /^(#{1,6})(\s+)(.*)$/.exec(rest)
  if (h) return { kind: 'h', indent, bodyStart: pos + h[1].length + h[2].length, body: h[3], open: `<span class="lc-h lc-h${h[1].length}">`, close: '</span>', empty: '&#160;' }
  const q = /^(>(?:\s*>)*)(\s?)(.*)$/.exec(rest)
  if (q) return { kind: 'q', indent, bodyStart: pos + q[1].length + q[2].length, body: q[3], open: '<span class="lc-quote">', close: '</span>', empty: '&#160;' }
  const t = /^([-*+])(\s+)\[([ xX])\](?:(\s+)(.*))?$/.exec(rest)
  if (t) {
    const checked = t[3] !== ' '
    const statePos = pos + t[1].length + t[2].length + 1
    return { kind: 't', indent, bodyStart: statePos + 2 + (t[4]?.length ?? 0), body: t[5] ?? '', open: `<span class="${checked ? 'lc-check checked' : 'lc-check'}" aria-hidden="true"></span>`, close: '', checked, statePos, task: t[5] ?? '' }
  }
  const b = /^([-*+])(\s+)(.*)$/.exec(rest)
  if (b) return { kind: 'b', indent, bodyStart: pos + b[1].length + b[2].length, body: b[3], open: '<span class="lc-bullet" aria-hidden="true">&#8226;</span>', close: '' }
  const o = /^(\d+[.)])(\s+)(.*)$/.exec(rest)
  if (o) {
    // a numbered box as the item toggles it (a period marker): drawn as text here, as before. its
    // state's place and the text after it are for toggledBox, and where that text starts is where
    // the lead ends for the comparison of two lines (the box is marker, not text)
    const box = o[1].endsWith('.') ? /^\[([ xX])\](?:(\s+)(.*))?$/.exec(o[3]) : null
    const boxAt = pos + o[1].length + o[2].length
    const boxed = box ? { checked: box[1] !== ' ', statePos: boxAt + 1, task: box[3] ?? '', taskStart: boxAt + 3 + (box[2]?.length ?? 0) } : {}
    return { kind: 'o', indent, bodyStart: pos + o[1].length + o[2].length, body: o[3], open: `<span class="lc-ol" aria-hidden="true">${grammarRefs(o[1])}</span>`, close: '', ...boxed }
  }
  return { kind: 'p', indent, bodyStart: pos, body: rest, open: '', close: '' }
}

export function renderInertLine(
  line: string,
  fence: FenceLineKind | boolean = 'none'
): { indent: number; html: string } {
  const p = parseInertLine(line, typeof fence === 'boolean' ? (fence ? 'code' : 'none') : fence)
  return { indent: p.indent, html: p.staticHtml ?? p.open + (p.body ? renderInertInline(p.body) : (p.empty ?? '')) + p.close }
}

// Shared label shortening rule used by both Item.svelte's tag rendering and the last-change
// header: shortens a selected label to its contextLabel (matching the released normal-item rule)
// and a prefix-matching label to its firstTerm, keeping short (2-digit or less) numeric suffixes
// while collapsing leading /0 chains.
export function shortenLabelTag(
  tag: string,
  options: {
    contextLabel?: string | null
    selected?: boolean
    firstTerm?: string | null
    fallback?: string
  } = {}
): string {
  const lctag = tag.toLowerCase()
  const shortened = (base: string) =>
    '#…' + tag.substring(base.replace(/(?:\/\d\d?)+$/, '').length).replace(/^(?:\/0)+(?=\/)/, '')
  let reltag = options.fallback ?? tag
  const contextLabel = options.contextLabel ?? ''
  if (contextLabel && options.selected) reltag = shortened(contextLabel)
  const lcFirst = options.firstTerm?.toLowerCase() ?? ''
  if (lcFirst && lctag.length > lcFirst.length && lctag[lcFirst.length] === '/' && lctag.startsWith(lcFirst)) {
    reltag = shortened(lcFirst)
  }
  return reltag
}

function displayLabel(raw: string): string {
  return raw.replace(/^#_?\/*(?=[^/])/, '')
}

// Only label presence and text affect the emitted `<mark>` identity; `unique`, `selected`, and
// context/prefix shortening are updated live in place by `Item.svelte`'s `afterUpdate`, so a
// highlight or uniqueness change alone must not re-emit HTML (which tears down and remounts
// `.last-change-view` via `{@html}`). `target.label` is still updated for any later `render()`.
function sameLabel(a: LastChangeLabel | null | undefined, b: LastChangeLabel | null | undefined): boolean {
  return (a?.text || null) === (b?.text || null)
}

function renderHeader(options: {
  storedAt?: number | null
  status?: string | null
  historyUrl?: string | null
  approximate?: boolean
  locale?: string
  label?: LastChangeLabel | null
  showUnknownTime?: boolean
}): string {
  const when = options.status || options.approximate ? '' : formatStoredAt(options.storedAt, options.locale)
  const github = safeHistoryUrl(options.historyUrl)
  const parts: string[] = []
  if (options.label?.text) {
    const cls = ['label']
    if (options.label.unique) cls.push('unique')
    if (options.label.selected === 'primary') cls.push('selected')
    else if (options.label.selected === 'secondary') cls.push('secondary-selected')
    parts.push(
      `<mark class="${cls.join(' ')}" title="${grammarRefs(options.label.text)}">${grammarRefs(displayLabel(options.label.text))}</mark>`
    )
  }
  parts.push('<span class="lc-title">Last change</span>')
  if (options.status) {
    parts.push(`<span class="lc-when">${grammarRefs(options.status)}</span>`)
  } else if (when) {
    const fullTitle =
      finiteNum(options.storedAt) !== null ? grammarRefs(new Date(options.storedAt as number).toLocaleString(options.locale)) : ''
    parts.push(`<span class="lc-when"${fullTitle ? ` title="${fullTitle}"` : ''}>since ${grammarRefs(when)}</span>`)
  } else if (options.showUnknownTime && !options.approximate) {
    parts.push(
      `<span class="lc-when lc-when-unknown" title="${grammarRefs(UNKNOWN_TIME_TITLE)}">${grammarRefs(UNKNOWN_TIME_LABEL)}</span>`
    )
  }
  const actions: string[] = []
  if (github) {
    actions.push(
      `<a class="lc-github" href="${grammarRefs(github)}" target="_blank" rel="noopener noreferrer" aria-label="History (shift+h)" title="History (shift+h)">${EXTERNAL_LINK_SVG}</a>`
    )
  }
  actions.push('<button type="button" class="lc-close" aria-label="Close last change" title="Close last change (h)">&#215;</button>')
  parts.push(`<span class="lc-actions">${actions.join('')}</span>`)
  const note = options.approximate ? `<div class="lc-uncertain">${APPROXIMATE_NOTE}</div>` : ''
  return `<div class="lc-header">${parts.join('')}</div>${note}`
}

// Banner header drawn above the item's own normal view (`showNormal: true`): keeps the item's
// name tag as a fallback so Item.svelte can suppress it only when the mounted body visibly shows
// a matching label mark.
export function renderLastChangeHeaderHtml(
  options: { status?: string | null; historyUrl?: string | null; label?: LastChangeLabel | null } = {}
): string {
  return `<div class="last-change-view">${renderHeader(options)}</div>`
}

export function renderLastChangeMessageHtml(
  message: string,
  options: { historyUrl?: string | null; isError?: boolean; label?: LastChangeLabel | null } = {}
): string {
  const cls = options.isError ? 'lc-message lc-error' : 'lc-message'
  return `<div class="last-change-view">${renderHeader({ historyUrl: options.historyUrl, label: options.label })}<div class="${cls}">${grammarRefs(message)}</div></div>`
}

export function prepareLastChangeDiff(
  before: string,
  after: string,
  context = DEFAULT_FOLD_CONTEXT
): PreparedLastChangeDiff {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  const beforeFence = scanCodeFenceKinds(beforeLines)
  const afterFence = scanCodeFenceKinds(afterLines)
  const lines = diffLines(before, after)
  const entries = foldDiff(lines, context)
  let foldCount = 0
  for (const entry of entries) if (entry.kind === 'fold') foldCount++
  return { lines, beforeFence, afterFence, entries, foldCount }
}

const isPairAt = (s: string, i: number) =>
  i > 0 && i < s.length && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff && s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff

function cpLen(s: string, start: number, end: number): number {
  let n = 0
  for (let i = start; i < end; i++) {
    if (i + 1 < end && isPairAt(s, i + 1)) i++
    n++
  }
  return n
}

type Stretch = readonly [number, number, number]
const WORD_CHAR = /[\p{L}\p{N}_]/u

// Same-line rule: common prefix + suffix >= 2 code points, and either one stretch is empty or
// common >= max(removed, added) in code points; never cuts a UTF-16 surrogate pair. A one-sided
// stretch that does not begin at a word start has a second placement where sliding it left (while
// it stays the same change) reaches one (after white space or at index 0): both are returned, the
// one to try first in front. The computed placement goes first where it begins with white space
// and does not end inside a word (` second draft`); else the slid one (`#new ` before `#tag`,
// `bar ` before `barcode`). No such slide, or a surrogate in it: the computed placement alone.
function changedStretch(a: string, b: string): [Stretch, Stretch?] | null {
  const minLen = Math.min(a.length, b.length)
  let p = 0
  while (p < minLen && a.charCodeAt(p) === b.charCodeAt(p)) p++
  if (isPairAt(a, p) || isPairAt(b, p)) p--
  let q = 0
  while (q < minLen - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++
  if (q > 0 && (isPairAt(a, a.length - q) || isPairAt(b, b.length - q))) q--
  const ae = a.length - q
  const be = b.length - q
  if (p === ae && p === be) return null
  const common = cpLen(a, 0, p) + cpLen(a, ae, a.length)
  const al = cpLen(a, p, ae)
  const bl = cpLen(b, p, be)
  if (common < 2 || (al > 0 && bl > 0 && common < Math.max(al, bl))) return null
  const raw: Stretch = [p, ae, be]
  if (p === ae || p === be) {
    const s = p === ae ? b : a
    const e = p === ae ? be : ae
    let sp = p
    let se = e
    if (sp > 0 && !/\s/.test(s[sp - 1])) {
      while (sp > 0 && s.charCodeAt(sp - 1) === s.charCodeAt(se - 1)) {
        const ch = s.charCodeAt(sp - 1)
        if (ch >= 0xd800 && ch <= 0xdfff) return [raw]
        sp--
        se--
        if (sp === 0 || /\s/.test(s[sp - 1])) {
          const slid: Stretch = p === ae ? [sp, sp, se] : [sp, se, sp]
          const rawFirst = /\s/.test(s[p]) && !(e < s.length && WORD_CHAR.test(s[e - 1]) && WORD_CHAR.test(String.fromCodePoint(s.codePointAt(e)!)))
          return rawFirst ? [raw, slid] : [slid, raw]
        }
      }
    }
  }
  return [raw]
}

const sumRawLen = (tokens: Tokens.Generic[]) => tokens.reduce((n, c) => n + String(c.raw ?? '').length, 0)
const isPlainText = (t: Tokens.Generic) => t.type === 'text' && !t.tokens && String(t.raw ?? '') === String(t.text ?? '')

function isPlainCodespan(t: Tokens.Generic): boolean {
  if (t.type !== 'codespan') return false
  const raw = String(t.raw ?? '')
  const text = String(t.text ?? '')
  return raw.length >= 2 && raw[0] === '`' && raw[raw.length - 1] === '`' && raw[1] !== '`' && raw[raw.length - 2] !== '`' && text.length === raw.length - 2 && raw.startsWith(text, 1)
}

function innerRange(t: Tokens.Generic): [number, number, Tokens.Generic[]] | null {
  const kids = t.tokens
  if (!Array.isArray(kids)) return null
  const raw = String(t.raw ?? '')
  const text = String(t.text ?? '')
  const pair = (m: string) => raw.length >= m.length * 2 && raw.startsWith(m) && raw.endsWith(m) && text.length === raw.length - m.length * 2
  if (t.type === 'strong') return pair('**') || pair('__') ? [2, raw.length - 2, kids] : null
  if (t.type === 'em') return pair('*') || pair('_') ? [1, raw.length - 1, kids] : null
  if (t.type === 'del') return pair('~~') ? [2, raw.length - 2, kids] : pair('~') ? [1, raw.length - 1, kids] : null
  if (t.type === 'link') return kids.length > 0 && raw.startsWith('[') && raw.startsWith(text, 1) && raw.startsWith('](', 1 + text.length) ? [1, 1 + text.length, kids] : null
  if (t.type === 'wikilink') {
    const start = 3 + String(t.address ?? '').length
    return raw.startsWith('[[') && raw.endsWith(']]') && start <= raw.length - 2 && raw[start - 1] === '|' ? [start, raw.length - 2, kids] : null
  }
  return null
}

function renderMarked(parser: InlineParser, tokens: Tokens.Generic[], stretch: readonly [number, number]): string {
  const [s, e] = stretch
  if (s === e && s === 0) {
    chgMatched = true
    return parser.parseInline(tokens)
  }
  let pos = 0
  let fi = -1
  let fp = 0
  let li = -1
  let lp = 0
  for (let i = 0; i < tokens.length; i++) {
    const end = pos + String(tokens[i].raw ?? '').length
    if (s === e && s === end) {
      chgMatched = true
      return parser.parseInline(tokens)
    }
    if (fi < 0 && end > s) {
      fi = i
      fp = pos
    }
    if (end >= e) {
      li = i
      lp = pos
      break
    }
    pos = end
  }
  if (fi < 0 || li < 0) return parser.parseInline(tokens)
  const first = tokens[fi]
  const fRaw = String(first.raw ?? '')
  const slice = (a: number, b: number) => (a < b ? parser.parseInline(tokens.slice(a, b)) : '')
  if (fi === li) {
    const rs = s - fp
    const re = e - fp
    if (isPlainText(first)) {
      const marked = renderTextMarked(fRaw, first.lcTagBoundary !== false, rs, re)
      if (marked === null) return parser.parseInline(tokens)
      chgMatched = true
      return slice(0, fi) + marked + slice(fi + 1, tokens.length)
    }
    if (rs === 0 && re === fRaw.length) {
      chgMatched = true
      return slice(0, fi) + CHG_OPEN + parser.parseInline([first]) + CHG_CLOSE + slice(fi + 1, tokens.length)
    }
    if (isPlainCodespan(first) && rs >= 1 && re <= fRaw.length - 1) {
      if (rs < re) first.lcChg = [rs - 1, re - 1]
      chgMatched = true
    } else {
      const inner = innerRange(first)
      if (inner && rs >= inner[0] && re <= inner[1] && sumRawLen(inner[2]) === inner[1] - inner[0]) {
        first.lcStretch = [rs - inner[0], re - inner[0]]
      }
    }
    return parser.parseInline(tokens)
  }
  const last = tokens[li]
  const lRaw = String(last.raw ?? '')
  const firstHtml = isPlainText(first)
    ? renderTextMarked(fRaw, first.lcTagBoundary !== false, s - fp, -1)
    : s === fp ? CHG_OPEN + parser.parseInline([first]) : null
  if (firstHtml === null) return parser.parseInline(tokens)
  for (let i = fi + 1; i < li; i++) {
    const mid = tokens[i]
    if (isPlainText(mid) && plainTouchesEntity(String(mid.raw ?? ''), 0, String(mid.raw ?? '').length)) return parser.parseInline(tokens)
  }
  const lastHtml = isPlainText(last)
    ? renderTextMarked(lRaw, last.lcTagBoundary !== false, -1, e - lp)
    : e === lp + lRaw.length ? parser.parseInline([last]) + CHG_CLOSE : null
  if (lastHtml === null) return parser.parseInline(tokens)
  chgMatched = true
  return slice(0, fi) + firstHtml + slice(fi + 1, li) + lastHtml + slice(li + 1, tokens.length)
}

function cutChg(html: string, keepInner: boolean): [number, string] {
  const open = html.indexOf(CHG_OPEN)
  if (open < 0) return [-1, html]
  let depth = 1
  let i = open + CHG_OPEN.length
  while (depth > 0) {
    const no = html.indexOf('<span', i)
    const nc = html.indexOf(CHG_CLOSE, i)
    if (nc < 0) return [-1, html]
    if (no >= 0 && no < nc) {
      if (html[no + 5] === ' ' || html[no + 5] === '>') depth++
      i = no + 5
    } else if (--depth === 0) {
      return [open, html.slice(0, open) + (keepInner ? html.slice(open + CHG_OPEN.length, nc) : '') + html.slice(nc + CHG_CLOSE.length)]
    } else {
      i = nc + CHG_CLOSE.length
    }
  }
  return [-1, html]
}

function fenceKindFor(line: DiffLine, prepared: PreparedLastChangeDiff): FenceLineKind {
  const isRemoved = line.kind === 'removed'
  const idx = isRemoved ? line.beforeIndex : line.afterIndex
  return idx !== undefined ? ((isRemoved ? prepared.beforeFence : prepared.afterFence)[idx] ?? 'none') : 'none'
}

function pairAt(prepared: PreparedLastChangeDiff, i: number): [DiffLine, DiffLine] | null {
  const entries = prepared.entries
  if (i + 1 >= entries.length) return null
  const a = entries[i]
  const b = entries[i + 1]
  if (a.kind !== 'line' || a.line.kind !== 'removed' || b.kind !== 'line' || b.line.kind !== 'added') return null
  if (i > 0 && entries[i - 1].kind === 'line' && (entries[i - 1] as { kind: 'line'; line: DiffLine }).line.kind !== 'kept') return null
  if (i + 2 < entries.length && entries[i + 2].kind === 'line' && (entries[i + 2] as { kind: 'line'; line: DiffLine }).line.kind !== 'kept') return null
  return fenceKindFor(a.line, prepared) === 'none' && fenceKindFor(b.line, prepared) === 'none' ? [a.line, b.line] : null
}

function toggledBox(a: DiffLine, b: DiffLine, ra: ParsedLine, rb: ParsedLine): ParsedLine | null {
  if (ra.statePos === undefined || ra.kind !== rb.kind || ra.checked === rb.checked || ra.statePos !== rb.statePos) return null
  const p = ra.statePos
  return a.text.length === b.text.length && a.text.slice(0, p) === b.text.slice(0, p) && a.text.slice(p + 1) === b.text.slice(p + 1) ? rb : null
}

function lineDiv(kind: DiffLine['kind'], indent: number, html: string, sr?: string, extra = ''): string {
  const label = sr ?? (kind === 'added' ? '<span class="lc-sr">Added: </span>' : kind === 'removed' ? '<span class="lc-sr">Removed: </span>' : '')
  return `<div class="lc-line lc-${kind}${extra}" style="--lc-indent:${indent}">${label}<span class="lc-text">${html}</span></div>`
}

function renderDiffLineHtml(line: DiffLine, prepared: PreparedLastChangeDiff, extraClass = ''): string {
  const rendered = renderInertLine(line.text, fenceKindFor(line, prepared))
  return lineDiv(line.kind, rendered.indent, rendered.html, undefined, extraClass)
}

export function renderPreparedLastChangeHtml(
  prepared: PreparedLastChangeDiff,
  options: RenderLastChangeOptions = {}
): string {
  const expanded =
    options.expandedFolds instanceof Set
      ? options.expandedFolds
      : options.expandedFolds
        ? new Set(options.expandedFolds)
        : null

  let totalLines = 0
  let countFoldIdx = 0
  for (let i = 0; i < prepared.entries.length; i++) {
    const entry = prepared.entries[i]
    if (entry.kind === 'line') {
      const pair = pairAt(prepared, i)
      if (pair && pair[0].text.length === pair[1].text.length && pair[0].text.includes('[') && toggledBox(pair[0], pair[1], parseInertLine(pair[0].text, 'none'), parseInertLine(pair[1].text, 'none'))) i++
      totalLines++
    } else {
      const idx = countFoldIdx++
      if (expanded?.has(idx)) totalLines += entry.count
    }
  }

  let drawn = 0
  let foldIdx = 0
  const bodyParts: string[] = []
  for (let i = 0; i < prepared.entries.length; i++) {
    if (totalLines > MAX_DRAWN_LINES && drawn >= MAX_DRAWN_LINES) break
    const entry = prepared.entries[i]
    if (entry.kind === 'fold') {
      const idx = foldIdx++
      const noun = entry.count === 1 ? 'line' : 'lines'
      if (!expanded?.has(idx)) {
        bodyParts.push(
          `<button type="button" class="lc-fold" data-lc-fold="${idx}" aria-expanded="false">${entry.count} unchanged ${noun}</button>`
        )
        continue
      }
      bodyParts.push(
        `<button type="button" class="lc-fold lc-fold-open" data-lc-fold="${idx}" aria-expanded="true">Hide ${entry.count} unchanged ${noun}</button>`
      )
      for (let k = entry.start; k < entry.end; k++) {
        if (totalLines > MAX_DRAWN_LINES && drawn >= MAX_DRAWN_LINES) break
        drawn++
        bodyParts.push(renderDiffLineHtml(prepared.lines[k], prepared, ' lc-unfolded'))
      }
      continue
    }
    const pair = pairAt(prepared, i)
    if (pair) {
      const [removedLine, addedLine] = pair
      const removed = parseInertLine(removedLine.text, 'none')
      const added = parseInertLine(addedLine.text, 'none')
      const box = toggledBox(removedLine, addedLine, removed, added)
      if (box) {
        const sr = box.checked ? '<span class="lc-sr">Ticked: </span>' : '<span class="lc-sr">Unticked: </span>'
        const cls = box.checked ? 'lc-check checked lc-check-added' : 'lc-check lc-check-removed'
        const number = box.kind === 'o' ? box.open : '' // a numbered box keeps its number before the box
        bodyParts.push(lineDiv('kept', box.indent, `${number}<span class="${cls}" aria-hidden="true"></span>${box.task ? renderInertInline(box.task) : ''}`, sr))
        drawn++
        i++
        continue
      }
      // the same lead: one kind of line, with the same indentation and marker before its text (on a
      // numbered task line through the box and its spacing, though its body keeps the box as text)
      const leadEnd = removed.taskStart ?? removed.bodyStart
      const sameLead =
        removed.kind !== 's' &&
        removed.kind === added.kind &&
        leadEnd === (added.taskStart ?? added.bodyStart) &&
        removedLine.text.slice(0, leadEnd) === addedLine.text.slice(0, leadEnd)
      if (sameLead && (totalLines <= MAX_DRAWN_LINES || drawn + 2 <= MAX_DRAWN_LINES)) {
        const st = changedStretch(removedLine.text.slice(leadEnd), addedLine.text.slice(leadEnd))
        if (st) {
          const inBody = leadEnd - removed.bodyStart // the box's width in a numbered task's body, else 0
          const tryStretch = (s: Stretch): [boolean, string, string] => {
            const aHtml = renderInertInline(removed.body, [s[0] + inBody, s[1] + inBody])
            const aOk = chgMatched
            const bHtml = renderInertInline(added.body, [s[0] + inBody, s[2] + inBody])
            const bOk = chgMatched
            const [aOpen, aStrip] = cutChg(aHtml, false)
            const [bOpen, bStrip] = cutChg(bHtml, false)
            const keep = aOk && bOk && aStrip === bStrip && (aOpen < 0 || bOpen < 0 || aOpen === bOpen)
            return [keep, aHtml, bHtml]
          }
          let [keep, aHtml, bHtml] = tryStretch(st[0])
          if (!keep && st[1]) [keep, aHtml, bHtml] = tryStretch(st[1])
          bodyParts.push(lineDiv('removed', removed.indent, removed.open + (keep ? aHtml : cutChg(aHtml, true)[1]) + removed.close))
          bodyParts.push(lineDiv('added', added.indent, added.open + (keep ? bHtml : cutChg(bHtml, true)[1]) + added.close))
          drawn += 2
          i++
          continue
        }
      }
    }
    drawn++
    bodyParts.push(renderDiffLineHtml(entry.line, prepared))
  }
  if (totalLines > MAX_DRAWN_LINES) {
    const more = totalLines - MAX_DRAWN_LINES
    bodyParts.push(`<div class="lc-fold">${more} more ${more === 1 ? 'line' : 'lines'} not shown</div>`)
  }
  return `<div class="last-change-view">${renderHeader({ ...options, showUnknownTime: true })}<div class="lc-body">${bodyParts.join('')}</div></div>`
}

export function renderLastChangeHtml(before: string, after: string, options: RenderLastChangeOptions = {}): string {
  const prepared = prepareLastChangeDiff(before, after, options.context ?? DEFAULT_FOLD_CONTEXT)
  return renderPreparedLastChangeHtml(prepared, options)
}

interface ComparisonFields {
  afterText: string
  beforeText: string | null
  storedAt: number | null
  approximate: boolean
  status: string | null
  showNormal: boolean
}

interface CachedComparison extends ComparisonFields {
  savedId: string
  prepared: PreparedLastChangeDiff | null
  globalGen: number
}

interface InFlightRead {
  savedId: string
  text: string
  gen: number
  globalGen: number
  promise: Promise<PreviousCopy | null>
  aborted: boolean
  cancelled: boolean
  showReqId: number | null
  prefetchRun: number | null
}

function sameComparison(a: ComparisonFields, b: ComparisonFields): boolean {
  return (
    a.afterText === b.afterText &&
    a.beforeText === b.beforeText &&
    a.storedAt === b.storedAt &&
    a.approximate === b.approximate &&
    a.status === b.status &&
    a.showNormal === b.showNormal
  )
}

function comparisonFromFound(found: PreviousCopy, currentText: string): ComparisonFields | null {
  if ('storedAt' in found) {
    return {
      afterText: currentText,
      beforeText: found.text,
      storedAt: found.storedAt,
      approximate: found.approximate,
      status: null,
      showNormal: false,
    }
  }
  if ('exhausted' in found) {
    return {
      afterText: currentText,
      beforeText: null,
      storedAt: null,
      approximate: false,
      status: found.exhausted ? NEW_ITEM_STATUS : NO_RECENT_CHANGE_STATUS,
      showNormal: true,
    }
  }
  return null
}

interface FailedBackgroundRead {
  savedId: string
  text: string
  gen: number
}

// Separates the target (item, link, close callback) from the completed comparison result, with an
// in-page per-item cache and bounded background prefetch while the view is on:
// - callback-only updates replace `onClose` without rendering or fetching;
// - a cached hit for an item's current text renders immediately with no "Loading" frame; an entry
//   from an earlier sitting is re-read in the background and replaced only if it differs;
// - cache entries survive close/target loss (each beginning a new sitting), are dropped on EVERY
//   text change or stored history copy of that item, and are emptied only on reset, leave, or
//   when the page may not show the view at all;
// - while the view is on (and allowed and visible), list rows supplied via `prefetch(ids)` warm
//   the cache up to 60 items at concurrency 2, re-warming a tracked row when it changes;
// - in-flight refreshes keep the last completed comparison (its own two texts) or loading line;
// - leaving the document's account clears the view and cache, voids reads in flight, and
//   permanently refuses future opens in that document.
export function createLastChangeController(deps: LastChangeControllerDeps) {
  let target: {
    id: string
    savedId: string
    text: string
    label: LastChangeLabel | null
    historyUrl: string | null
    onClose: (() => void) | null
  } | null = null
  let result: {
    itemId: string
    afterText: string
    beforeText: string | null
    prepared: PreparedLastChangeDiff | null
    expandedFolds: Set<number>
    storedAt: number | null
    approximate: boolean
    status: string | null
    showNormal: boolean
    message: string | null
    isError: boolean
  } | null = null
  let view: LastChangeView | null = null
  let requestId = 0
  let leftAccount = false
  let globalGen = 0
  const itemGens = new Map<string, number>()
  const cache = new Map<string, CachedComparison>()
  const inFlight = new Map<string, InFlightRead>()
  const failedBg = new Map<string, FailedBackgroundRead>()
  let prefetchList: string[] = []
  let prefetchSet = new Set<string>()
  let prefetchQueue: string[] = []
  let prefetchActive = 0
  let prefetchRunId = 0

  const publish = (next: LastChangeView | null) => {
    view = next
    deps.onChange(next)
  }

  const getCached = (item: LastChangeItem): CachedComparison | null => {
    const entry = cache.get(item.id)
    if (!entry || entry.savedId !== item.savedId || entry.afterText !== item.text) return null
    cache.delete(item.id)
    cache.set(item.id, entry)
    return entry
  }

  const isFreshCached = (item: LastChangeItem): boolean => {
    const entry = cache.get(item.id)
    return (
      !!entry &&
      entry.savedId === item.savedId &&
      entry.afterText === item.text &&
      entry.globalGen === globalGen
    )
  }

  const putCache = (itemId: string, entry: CachedComparison) => {
    cache.delete(itemId)
    cache.set(itemId, entry)
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  const isFailedBg = (item: LastChangeItem): boolean => {
    const fail = failedBg.get(item.id)
    if (!fail) return false
    return fail.savedId === item.savedId && fail.text === item.text && fail.gen === (itemGens.get(item.id) ?? 0)
  }

  const bumpItem = (itemId: string) => {
    const tracked = cache.has(itemId) || inFlight.has(itemId) || failedBg.has(itemId) || itemGens.has(itemId)
    if (tracked) itemGens.set(itemId, (itemGens.get(itemId) ?? 0) + 1)
    cache.delete(itemId)
    failedBg.delete(itemId)
    const flight = inFlight.get(itemId)
    if (flight) {
      flight.aborted = true
      inFlight.delete(itemId)
    }
  }

  const invalidateItem = (itemId: string, savedId?: string | null) => {
    if (itemId) bumpItem(itemId)
    if (savedId) {
      for (const [key, entry] of cache) {
        if (entry.savedId === savedId && key !== itemId) bumpItem(key)
      }
      for (const [key, flight] of inFlight) {
        if (flight.savedId === savedId && key !== itemId) bumpItem(key)
      }
      for (const [key, fail] of failedBg) {
        if (fail.savedId === savedId && key !== itemId) bumpItem(key)
      }
    }
  }

  const fetchItem = (
    itemId: string,
    savedId: string,
    currentText: string,
    opts: { showReqId?: number; prefetchRun?: number; background?: boolean }
  ): Promise<PreviousCopy | null> => {
    const gen = itemGens.get(itemId) ?? 0
    const gGen = globalGen
    const existing = inFlight.get(itemId)
    const existingLive =
      !!existing &&
      !existing.aborted &&
      !existing.cancelled &&
      existing.savedId === savedId &&
      existing.text === currentText &&
      existing.gen === gen &&
      existing.globalGen === gGen &&
      ((existing.showReqId !== null && existing.showReqId === requestId) ||
        (existing.prefetchRun !== null && existing.prefetchRun === prefetchRunId && !deps.isHidden?.()))
    if (existingLive && existing) {
      if (opts.showReqId !== undefined) existing.showReqId = opts.showReqId
      if (opts.prefetchRun !== undefined) existing.prefetchRun = opts.prefetchRun
      return existing.promise
    }
    if (existing) existing.aborted = true

    const entry: InFlightRead = {
      savedId,
      text: currentText,
      gen,
      globalGen: gGen,
      promise: Promise.resolve({ cancelled: true }),
      aborted: false,
      cancelled: false,
      showReqId: opts.showReqId ?? null,
      prefetchRun: opts.prefetchRun ?? null,
    }
    const isCancelled = () => {
      const activeShow = entry.showReqId !== null && entry.showReqId === requestId
      const activePrefetch = entry.prefetchRun !== null && entry.prefetchRun === prefetchRunId && !deps.isHidden?.()
      if (
        leftAccount ||
        entry.aborted ||
        globalGen !== entry.globalGen ||
        (itemGens.get(itemId) ?? 0) !== entry.gen ||
        (!activeShow && !activePrefetch)
      ) {
        entry.cancelled = true
        return true
      }
      return false
    }

    let rawPromise: Promise<PreviousCopy | null>
    try {
      rawPromise = deps.findPrevious(savedId, currentText, isCancelled, {
        background: opts.background ?? opts.showReqId === undefined,
      })
    } catch (error) {
      rawPromise = Promise.reject(error)
    }
    const promise = rawPromise
      .then(found => {
        if (inFlight.get(itemId) === entry) inFlight.delete(itemId)
        if (!found || 'cancelled' in found) return { cancelled: true as const }
        const stillValid =
          !leftAccount &&
          !entry.aborted &&
          !entry.cancelled &&
          globalGen === entry.globalGen &&
          (itemGens.get(itemId) ?? 0) === entry.gen
        if (stillValid) {
          const live = deps.resolveItem(itemId)
          if (live && live.savedId === savedId && live.text === currentText) {
            failedBg.delete(itemId)
            const nextBase = comparisonFromFound(found, currentText)
            if (nextBase) {
              const prev = cache.get(itemId)
              if (prev && prev.savedId === savedId && sameComparison(prev, nextBase)) {
                prev.globalGen = entry.globalGen
                putCache(itemId, prev)
              } else {
                const prepared =
                  nextBase.beforeText !== null ? prepareLastChangeDiff(nextBase.beforeText, currentText) : null
                putCache(itemId, {
                  savedId,
                  ...nextBase,
                  prepared,
                  globalGen: entry.globalGen,
                })
              }
            }
          }
        }
        return found
      })
      .catch(error => {
        if (inFlight.get(itemId) === entry) inFlight.delete(itemId)
        if (
          entry.prefetchRun !== null &&
          !leftAccount &&
          !entry.aborted &&
          !entry.cancelled &&
          globalGen === entry.globalGen &&
          (itemGens.get(itemId) ?? 0) === entry.gen
        ) {
          failedBg.set(itemId, { savedId, text: currentText, gen: entry.gen })
        }
        throw error
      })

    entry.promise = promise
    inFlight.set(itemId, entry)
    return promise
  }

  const render = () => {
    if (!target) {
      publish(null)
      return
    }
    if (result && result.itemId === target.id && result.showNormal) {
      publish({
        id: target.id,
        html: renderLastChangeHeaderHtml({
          status: result.status,
          historyUrl: target.historyUrl,
          label: target.label,
        }),
        showNormal: true,
      })
      return
    }
    const html =
      result && result.itemId === target.id
        ? result.message !== null
          ? renderLastChangeMessageHtml(result.message, {
              historyUrl: target.historyUrl,
              isError: result.isError,
              label: target.label,
            })
          : renderPreparedLastChangeHtml(
              result.prepared ?? prepareLastChangeDiff(result.beforeText ?? '', result.afterText),
              {
                storedAt: result.storedAt,
                historyUrl: target.historyUrl,
                approximate: result.approximate,
                locale: deps.locale?.(),
                label: target.label,
                expandedFolds: result.expandedFolds,
              }
            )
        : renderLastChangeMessageHtml('Loading last change...', {
            historyUrl: target.historyUrl,
            label: target.label,
          })
    publish({ id: target.id, html, showNormal: false })
  }

  const stopPrefetch = () => {
    prefetchRunId++
    prefetchList = []
    prefetchSet = new Set()
    prefetchQueue = []
  }

  const clear = () => {
    requestId++
    globalGen++
    stopPrefetch()
    failedBg.clear()
    itemGens.clear()
    for (const flight of inFlight.values()) flight.aborted = true
    inFlight.clear()
    target = null
    result = null
    if (view !== null) publish(null)
  }

  const reset = () => {
    clear()
    cache.clear()
  }

  const pumpPrefetch = () => {
    // Wait until the visible target has a completed result so background prefetch never competes
    // with the item the user is actively waiting to see on screen.
    if (leftAccount || !target || !result || result.itemId !== target.id || !deps.canShow() || deps.isHidden?.()) return
    while (prefetchActive < PREFETCH_CONCURRENCY && prefetchQueue.length > 0) {
      const nextId = prefetchQueue.shift()!
      if (target && nextId === target.id) continue
      const item = deps.resolveItem(nextId)
      if (!item || !item.savedId || !item.text || isFreshCached(item) || isFailedBg(item)) continue
      const existing = inFlight.get(item.id)
      if (
        existing &&
        !existing.aborted &&
        !existing.cancelled &&
        existing.savedId === item.savedId &&
        existing.text === item.text
      ) {
        continue
      }
      prefetchActive++
      const runId = prefetchRunId
      void fetchItem(item.id, item.savedId, item.text, { prefetchRun: runId })
        .catch(() => {})
        .finally(() => {
          prefetchActive--
          pumpPrefetch()
        })
    }
  }

  const enqueuePrefetchId = (itemId: string) => {
    if (leftAccount || !target || !deps.canShow()) return
    if (itemId === target.id || !prefetchSet.has(itemId)) return
    if (!prefetchQueue.includes(itemId)) prefetchQueue.push(itemId)
    pumpPrefetch()
  }

  const startRead = async (itemId: string, savedId: string, currentText: string, revalidate = false) => {
    const reqId = ++requestId
    try {
      const found = await fetchItem(itemId, savedId, currentText, {
        showReqId: reqId,
        background: revalidate,
      })
      if (reqId !== requestId || leftAccount || !target || target.id !== itemId) return
      if (!found || 'cancelled' in found) return
      const nextBase = comparisonFromFound(found, currentText)
      if (!nextBase) return
      if (
        revalidate &&
        result &&
        result.itemId === itemId &&
        result.message === null &&
        sameComparison(result, nextBase)
      ) {
        pumpPrefetch()
        return
      }
      const cached = cache.get(itemId)
      const prepared =
        nextBase.beforeText !== null
          ? cached &&
            cached.savedId === savedId &&
            cached.afterText === currentText &&
            cached.beforeText === nextBase.beforeText
            ? cached.prepared
            : prepareLastChangeDiff(nextBase.beforeText, currentText)
          : null
      result = {
        itemId,
        ...nextBase,
        prepared,
        expandedFolds: new Set(),
        message: null,
        isError: false,
      }
      render()
      pumpPrefetch()
    } catch (error) {
      deps.onError?.(error)
      if (reqId !== requestId || leftAccount || !target || target.id !== itemId) return
      if (revalidate) {
        pumpPrefetch()
        return
      }
      result = {
        itemId,
        afterText: currentText,
        beforeText: null,
        prepared: null,
        expandedFolds: new Set(),
        storedAt: null,
        approximate: false,
        status: null,
        showNormal: false,
        message: 'Could not load last change.',
        isError: true,
      }
      render()
      pumpPrefetch()
    }
  }

  const show = (
    id: string | null | undefined,
    options?: { history_url?: string | null; on_close?: (() => void) | null }
  ): boolean => {
    if (leftAccount || !deps.canShow()) {
      reset()
      return false
    }
    const item = typeof id === 'string' && id ? deps.resolveItem(id) : null
    if (!item || !item.savedId) {
      clear()
      return false
    }
    const historyUrl = typeof options?.history_url === 'string' ? options.history_url : null
    const onClose = typeof options?.on_close === 'function' ? options.on_close : null
    const label = item.label?.text ? { ...item.label } : null
    if (target && target.id === item.id && target.savedId === item.savedId && target.text === item.text) {
      const urlChanged = target.historyUrl !== historyUrl
      const labelChanged = !sameLabel(target.label, label)
      target.historyUrl = historyUrl
      target.label = label
      target.onClose = onClose
      if (urlChanged || labelChanged) render()
      return true
    }
    const cached = getCached(item)
    if (cached) {
      const stale = cached.globalGen !== globalGen
      requestId++
      target = { id: item.id, savedId: item.savedId, text: item.text, label, historyUrl, onClose }
      result = {
        itemId: item.id,
        afterText: cached.afterText,
        beforeText: cached.beforeText,
        prepared: cached.prepared,
        expandedFolds: new Set(),
        storedAt: cached.storedAt,
        approximate: cached.approximate,
        status: cached.status,
        showNormal: cached.showNormal,
        message: null,
        isError: false,
      }
      render()
      if (stale) void startRead(item.id, item.savedId, item.text, true)
      else pumpPrefetch()
      return true
    }
    const sameItem = target?.id === item.id
    const textChanged = target?.text !== item.text
    const urlChanged = target?.historyUrl !== historyUrl
    const labelChanged = !sameLabel(target?.label, label)
    target = { id: item.id, savedId: item.savedId, text: item.text, label, historyUrl, onClose }
    if (!sameItem || (textChanged && result?.showNormal)) {
      result = null
      render()
    } else if (urlChanged || labelChanged) {
      render()
    }
    void startRead(item.id, item.savedId, item.text)
    return true
  }

  return {
    show,
    clear,
    reset,
    prefetch(ids: readonly string[]) {
      if (leftAccount || !deps.canShow()) {
        reset()
        return
      }
      if (!target) {
        stopPrefetch()
        return
      }
      const nextList: string[] = []
      const nextSet = new Set<string>()
      for (const raw of ids) {
        if (nextList.length >= PREFETCH_CAP) break
        if (typeof raw !== 'string' || !raw) continue
        const resolved = deps.resolveItem(raw)
        if (!resolved || !resolved.savedId || !resolved.text || nextSet.has(resolved.id)) continue
        nextSet.add(resolved.id)
        nextList.push(resolved.id)
      }
      prefetchList = nextList
      prefetchSet = nextSet
      prefetchQueue = nextList.filter(id => {
        if (target && id === target.id) return false
        const item = deps.resolveItem(id)
        return !!item && !!item.savedId && !!item.text && !isFreshCached(item) && !isFailedBg(item)
      })
      pumpPrefetch()
    },
    onVisibilityChange() {
      if (leftAccount || !deps.canShow()) {
        reset()
        return
      }
      if (!target || deps.isHidden?.()) return
      for (const id of prefetchList) {
        if (id === target.id || prefetchQueue.includes(id)) continue
        const item = deps.resolveItem(id)
        if (item && item.savedId && item.text && !isFreshCached(item) && !isFailedBg(item)) prefetchQueue.push(id)
      }
      pumpPrefetch()
    },
    toggleFold(foldIndex: number): boolean {
      if (leftAccount || !target || !result || result.itemId !== target.id || !result.prepared) return false
      if (!Number.isInteger(foldIndex) || foldIndex < 0 || foldIndex >= result.prepared.foldCount) return false
      if (result.expandedFolds.has(foldIndex)) result.expandedFolds.delete(foldIndex)
      else result.expandedFolds.add(foldIndex)
      render()
      return true
    },
    leaveAccount() {
      leftAccount = true
      reset()
    },
    close() {
      const onClose = target?.onClose ?? null
      clear()
      if (typeof onClose === 'function') {
        try {
          onClose()
        } catch (error) {
          deps.onError?.(error)
        }
      }
    },
    onItemText(itemId: string, text: string, remote = false) {
      if (leftAccount) return
      if (!remote) {
        if (target && target.id === itemId) {
          if (!text) {
            invalidateItem(itemId)
            clear()
            return
          }
          if (target.text === text) return
          invalidateItem(itemId)
          show(itemId, { history_url: target.historyUrl, on_close: target.onClose })
          return
        }
        if (
          text &&
          (cache.get(itemId)?.afterText === text ||
            inFlight.get(itemId)?.text === text ||
            failedBg.get(itemId)?.text === text)
        ) {
          return
        }
        invalidateItem(itemId)
        if (target && text) enqueuePrefetchId(itemId)
        return
      }
      invalidateItem(itemId)
      if (!target || target.id !== itemId) {
        if (target && text) enqueuePrefetchId(itemId)
        return
      }
      if (!text) {
        clear()
        return
      }
      this.onHistoryStored(itemId, target.savedId)
    },
    onHistoryStored(itemId: string, savedId?: string | null) {
      invalidateItem(itemId, savedId)
      if (leftAccount || !target) return
      if (target.id !== itemId && (!savedId || target.savedId !== savedId)) {
        const liveOther = (itemId && deps.resolveItem(itemId)) || (savedId && deps.resolveItem(savedId)) || null
        if (liveOther && liveOther.text) enqueuePrefetchId(liveOther.id)
        return
      }
      if (!deps.canShow()) {
        reset()
        return
      }
      const live = deps.resolveItem(target.id)
      if (!live || !live.savedId || !live.text) {
        clear()
        return
      }
      const textChanged = target.text !== live.text
      target.savedId = live.savedId
      target.text = live.text
      target.label = live.label?.text ? { ...live.label } : null
      if (textChanged && result?.showNormal) {
        result = null
        render()
      }
      void startRead(live.id, live.savedId, live.text)
    },
    current: () => view,
  }
}
