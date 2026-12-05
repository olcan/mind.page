// In-place last-change view for MindPage items:
// - Reads server-ordered `saved_at DESC` history copies (pages 2, 6, 10; at most 18), falling back
//   to one legacy `time DESC` read (6 copies, always marked approximate with no timestamp shown).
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
// eslint-disable-next-line no-control-regex
const C0_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g
const REPLACEMENT = '\uFFFD'

export const NO_DIFF_MESSAGE = 'No different version found in recent history.'
export const APPROXIMATE_NOTE = 'Save order is uncertain for this comparison.'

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
}

export interface PreviousCopy {
  text: string
  storedAt: number | null
  approximate: boolean
}

export interface DiffLine {
  kind: 'kept' | 'removed' | 'added'
  text: string
  beforeIndex?: number
  afterIndex?: number
}

export type DiffEntry = { kind: 'line'; line: DiffLine } | { kind: 'fold'; count: number }

export interface RenderLastChangeOptions {
  storedAt?: number | null
  historyUrl?: string | null
  approximate?: boolean
  context?: number
  locale?: string
}

export interface LastChangeItem {
  id: string
  savedId: string | null | undefined
  text: string
}

export interface LastChangeView {
  id: string
  html: string
}

export interface LastChangeControllerDeps {
  canShow(): boolean
  resolveItem(id: string): LastChangeItem | null
  findPrevious(savedId: string, currentText: string, cancelled: () => boolean): Promise<PreviousCopy | null>
  onChange(view: LastChangeView | null): void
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

// Reads stamped copies newest-first (pages 2, 6, 10; at most 18). Only the stamped query itself
// is caught for missing/building-index fallback; decryption errors propagate. If no stamped copy
// differs (or the stamped query failed), reads one legacy `time DESC` page of 6, skipping stamped
// copies when the stamped query worked, and always marks a legacy hit approximate with no time.
export async function findPreviousCopy<TDoc>(
  currentText: string,
  reader: HistoryReader<TDoc>
): Promise<PreviousCopy | null> {
  let stampedWorked = true
  let cursor: TDoc | null = null
  for (const pageSize of STAMPED_PAGE_SIZES) {
    if (reader.cancelled?.()) return null
    let entries: HistoryEntry<TDoc>[]
    try {
      entries = await reader.readStampedPage(pageSize, cursor)
    } catch (error) {
      stampedWorked = false
      reader.onStampedError?.(error)
      break
    }
    if (reader.cancelled?.()) return null
    for (const entry of entries) {
      const text = await reader.decryptText(entry)
      if (reader.cancelled?.()) return null
      if (text !== null && text !== currentText) {
        return {
          text,
          storedAt: savedAtMillis(entry.saved_at),
          approximate: false,
        }
      }
    }
    if (entries.length < pageSize) break
    cursor = entries[entries.length - 1].doc
  }

  if (reader.cancelled?.()) return null
  const legacy = await reader.readLegacy(LEGACY_LIMIT)
  if (reader.cancelled?.()) return null
  for (const entry of legacy) {
    if (stampedWorked && entry.saved_at != null) continue
    const text = await reader.decryptText(entry)
    if (reader.cancelled?.()) return null
    if (text !== null && text !== currentText) {
      return { text, storedAt: null, approximate: true }
    }
  }
  return null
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
        out.push({ kind: 'fold', count: end - i })
      }
      i = end
    }
  }
  return out
}

export function scanCodeFences(lines: readonly string[]): boolean[] {
  const flags = new Array<boolean>(lines.length).fill(false)
  let openChar = ''
  let openLen = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!openChar) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (m && (m[1][0] === '~' || !m[2].includes('`'))) {
        openChar = m[1][0]
        openLen = m[1].length
        flags[i] = true
      }
    } else {
      flags[i] = true
      const m = (openChar === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/).exec(line)
      if (m && m[1].length >= openLen) {
        openChar = ''
        openLen = 0
      }
    }
  }
  return flags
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

let inlineMarked: Marked | null = null

function getInlineMarked(): Marked {
  if (inlineMarked) return inlineMarked
  const marked = new Marked({ gfm: true, breaks: false, pedantic: false })
  marked.use({
    renderer: {
      text(token: Tokens.Text | Tokens.Escape) {
        const inner = (token as Tokens.Text).tokens
        return inner ? this.parser.parseInline(inner) : grammarRefs(decodeEntities(token.text ?? token.raw ?? ''))
      },
      strong(token: Tokens.Strong) {
        return '<strong>' + this.parser.parseInline(token.tokens) + '</strong>'
      },
      em(token: Tokens.Em) {
        return '<em>' + this.parser.parseInline(token.tokens) + '</em>'
      },
      del(token: Tokens.Del) {
        return '<del>' + this.parser.parseInline(token.tokens) + '</del>'
      },
      codespan(token: Tokens.Codespan) {
        return '<code class="lc-code">' + grammarRefs(token.text) + '</code>'
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        return '<span class="lc-html">' + grammarRefs(token.raw ?? token.text ?? '') + '</span>'
      },
      link(token: Tokens.Link) {
        const href = decodeEntities(token.href ?? '')
        const rawText = decodeEntities(token.text ?? '')
        if (!token.tokens?.length || rawText === href || token.raw === href) return grammarRefs(href || rawText)
        return this.parser.parseInline(token.tokens) + ' &#40;' + grammarRefs(href) + '&#41;'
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

function renderInertInline(text: string): string {
  const clean = text.replace(C0_CONTROLS, REPLACEMENT)
  return clean ? (getInlineMarked().parseInline(clean) as string) : ''
}

export function renderInertLine(line: string, inFence: boolean): { indent: number; html: string } {
  const clean = line.replace(C0_CONTROLS, REPLACEMENT)
  if (inFence) {
    return { indent: 0, html: '<code class="lc-code-line">' + (clean ? grammarRefs(clean) : '&#160;') + '</code>' }
  }
  let spaces = 0
  let pos = 0
  while (pos < clean.length && (clean[pos] === ' ' || clean[pos] === '\t')) {
    spaces += clean[pos++] === '\t' ? 4 : 1
  }
  const indent = Math.min(spaces, MAX_INDENT_SPACES)
  const rest = clean.slice(pos)
  if (!rest) return { indent: 0, html: '<span class="lc-empty">&#160;</span>' }
  if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(rest)) return { indent, html: '<span class="lc-hr"></span>' }

  const heading = /^(#{1,6})\s+(.*)$/.exec(rest)
  if (heading) {
    return { indent, html: `<span class="lc-h lc-h${heading[1].length}">${heading[2] ? renderInertInline(heading[2]) : '&#160;'}</span>` }
  }
  const quote = /^(>(?:\s*>)*)\s?(.*)$/.exec(rest)
  if (quote) return { indent, html: `<span class="lc-quote">${quote[2] ? renderInertInline(quote[2]) : '&#160;'}</span>` }

  const task = /^[-*+]\s+\[([ xX])\](?:\s+(.*))?$/.exec(rest)
  if (task) {
    const cls = task[1] !== ' ' ? 'lc-check checked' : 'lc-check'
    return { indent, html: `<span class="${cls}" aria-hidden="true"></span>${task[2] ? renderInertInline(task[2]) : ''}` }
  }
  const bullet = /^[-*+]\s+(.*)$/.exec(rest)
  if (bullet) return { indent, html: '<span class="lc-bullet" aria-hidden="true">&#8226;</span>' + renderInertInline(bullet[1]) }

  const ordered = /^(\d+[.)])\s+(.*)$/.exec(rest)
  if (ordered) {
    return { indent, html: `<span class="lc-ol" aria-hidden="true">${grammarRefs(ordered[1])}</span>${renderInertInline(ordered[2])}` }
  }
  return { indent, html: renderInertInline(rest) }
}

function renderHeader(options: {
  storedAt?: number | null
  historyUrl?: string | null
  approximate?: boolean
  locale?: string
}): string {
  const when = options.approximate ? '' : formatStoredAt(options.storedAt, options.locale)
  const github = safeHistoryUrl(options.historyUrl)
  const parts: string[] = ['<span class="lc-title">Last change</span>']
  if (when) {
    const fullTitle =
      finiteNum(options.storedAt) !== null ? grammarRefs(new Date(options.storedAt as number).toLocaleString(options.locale)) : ''
    parts.push(`<span class="lc-when"${fullTitle ? ` title="${fullTitle}"` : ''}>since ${grammarRefs(when)}</span>`)
  }
  if (github) {
    parts.push(`<a class="lc-github" href="${grammarRefs(github)}" target="_blank" rel="noopener noreferrer">GitHub history</a>`)
  }
  parts.push('<button type="button" class="lc-close" aria-label="Close last change" title="Close last change (h)">&#215;</button>')
  const note = options.approximate ? `<div class="lc-uncertain">${APPROXIMATE_NOTE}</div>` : ''
  return `<div class="lc-header">${parts.join('')}</div>${note}`
}

export function renderLastChangeMessageHtml(
  message: string,
  options: { historyUrl?: string | null; isError?: boolean } = {}
): string {
  const cls = options.isError ? 'lc-message lc-error' : 'lc-message'
  return `<div class="last-change-view">${renderHeader({ historyUrl: options.historyUrl })}<div class="${cls}">${grammarRefs(message)}</div></div>`
}

export function renderLastChangeHtml(before: string, after: string, options: RenderLastChangeOptions = {}): string {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  const beforeFence = scanCodeFences(beforeLines)
  const afterFence = scanCodeFences(afterLines)
  const entries = foldDiff(diffLines(before, after), options.context ?? DEFAULT_FOLD_CONTEXT)

  const totalLines = entries.reduce((n, e) => n + (e.kind === 'line' ? 1 : 0), 0)
  let drawn = 0
  const bodyParts: string[] = []
  for (const entry of entries) {
    if (totalLines > MAX_DRAWN_LINES && drawn >= MAX_DRAWN_LINES) break
    if (entry.kind === 'fold') {
      bodyParts.push(`<div class="lc-fold">${entry.count} unchanged ${entry.count === 1 ? 'line' : 'lines'}</div>`)
      continue
    }
    drawn++
    const { line } = entry
    const inFence =
      line.kind === 'removed'
        ? line.beforeIndex !== undefined && !!beforeFence[line.beforeIndex]
        : line.afterIndex !== undefined && !!afterFence[line.afterIndex]
    const rendered = renderInertLine(line.text, inFence)
    const gutter = line.kind === 'added' ? '+' : line.kind === 'removed' ? '&#8722;' : ' '
    bodyParts.push(
      `<div class="lc-line lc-${line.kind}" style="--lc-indent:${rendered.indent}"><span class="lc-gutter" aria-hidden="true">${gutter}</span><span class="lc-text">${rendered.html}</span></div>`
    )
  }
  if (totalLines > MAX_DRAWN_LINES) {
    const more = totalLines - MAX_DRAWN_LINES
    bodyParts.push(`<div class="lc-fold">${more} more ${more === 1 ? 'line' : 'lines'} not shown</div>`)
  }
  return `<div class="last-change-view">${renderHeader(options)}<div class="lc-body">${bodyParts.join('')}</div></div>`
}

// Separates the target (item, link, close callback) from the completed comparison result so that:
// - callback-only updates replace `onClose` without rendering or fetching;
// - in-flight refreshes keep the last completed comparison (its own two texts) or loading line;
// - HTML is built only when a result arrives, a new target starts loading, or `historyUrl` changes;
// - history writes settling for the shown item force a fresh read even when `text` is unchanged;
// - leaving the document's account clears the view, voids reads in flight, and permanently refuses
//   future opens in that document.
export function createLastChangeController(deps: LastChangeControllerDeps) {
  let target: {
    id: string
    savedId: string
    text: string
    historyUrl: string | null
    onClose: (() => void) | null
  } | null = null
  let result: {
    itemId: string
    afterText: string
    beforeText: string | null
    storedAt: number | null
    approximate: boolean
    message: string | null
    isError: boolean
  } | null = null
  let view: LastChangeView | null = null
  let requestId = 0
  let leftAccount = false

  const publish = (next: LastChangeView | null) => {
    view = next
    deps.onChange(next)
  }

  const render = () => {
    if (!target) {
      publish(null)
      return
    }
    const html =
      result && result.itemId === target.id
        ? result.message !== null
          ? renderLastChangeMessageHtml(result.message, { historyUrl: target.historyUrl, isError: result.isError })
          : renderLastChangeHtml(result.beforeText ?? '', result.afterText, {
              storedAt: result.storedAt,
              historyUrl: target.historyUrl,
              approximate: result.approximate,
              locale: deps.locale?.(),
            })
        : renderLastChangeMessageHtml('Loading last change...', { historyUrl: target.historyUrl })
    publish({ id: target.id, html })
  }

  const clear = () => {
    requestId++
    target = null
    result = null
    if (view !== null) publish(null)
  }

  const startRead = async (itemId: string, savedId: string, currentText: string) => {
    const reqId = ++requestId
    try {
      const found = await deps.findPrevious(savedId, currentText, () => reqId !== requestId)
      if (reqId !== requestId || leftAccount || !target || target.id !== itemId) return
      result = {
        itemId,
        afterText: currentText,
        beforeText: found?.text ?? null,
        storedAt: found?.storedAt ?? null,
        approximate: found?.approximate ?? false,
        message: found ? null : NO_DIFF_MESSAGE,
        isError: false,
      }
      render()
    } catch (error) {
      deps.onError?.(error)
      if (reqId !== requestId || leftAccount || !target || target.id !== itemId) return
      result = {
        itemId,
        afterText: currentText,
        beforeText: null,
        storedAt: null,
        approximate: false,
        message: 'Could not load last change.',
        isError: true,
      }
      render()
    }
  }

  const show = (
    id: string | null | undefined,
    options?: { history_url?: string | null; on_close?: (() => void) | null }
  ): boolean => {
    if (leftAccount || !deps.canShow()) {
      clear()
      return false
    }
    const item = typeof id === 'string' && id ? deps.resolveItem(id) : null
    if (!item || !item.savedId) {
      clear()
      return false
    }
    const historyUrl = typeof options?.history_url === 'string' ? options.history_url : null
    const onClose = typeof options?.on_close === 'function' ? options.on_close : null
    if (target && target.id === item.id && target.savedId === item.savedId && target.text === item.text) {
      const urlChanged = target.historyUrl !== historyUrl
      target.historyUrl = historyUrl
      target.onClose = onClose
      if (urlChanged) render()
      return true
    }
    const sameItem = target?.id === item.id
    const urlChanged = target?.historyUrl !== historyUrl
    target = { id: item.id, savedId: item.savedId, text: item.text, historyUrl, onClose }
    if (!sameItem) {
      result = null
      render()
    } else if (urlChanged) {
      render()
    }
    void startRead(item.id, item.savedId, item.text)
    return true
  }

  return {
    show,
    clear,
    leaveAccount() {
      leftAccount = true
      clear()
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
      if (leftAccount || !target || target.id !== itemId) return
      if (!text) {
        clear()
        return
      }
      if (remote) this.onHistoryStored(itemId, target.savedId)
      else if (target.text !== text) show(itemId, { history_url: target.historyUrl, on_close: target.onClose })
    },
    onHistoryStored(itemId: string, savedId?: string | null) {
      if (leftAccount || !target) return
      if (target.id !== itemId && (!savedId || target.savedId !== savedId)) return
      if (!deps.canShow()) {
        clear()
        return
      }
      const live = deps.resolveItem(target.id)
      if (!live || !live.savedId || !live.text) {
        clear()
        return
      }
      target.savedId = live.savedId
      target.text = live.text
      void startRead(live.id, live.savedId, live.text)
    },
    current: () => view,
  }
}
