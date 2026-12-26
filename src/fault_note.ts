// Closed-vocabulary pre-reload fault notes persisted in one bounded sessionStorage key.
export const FAULT_NOTE_KEY = 'mindpage_fault_notes'
export const MAX_FAULT_TOKENS = 24
export const MAX_SHAPE_LINE_CHARS = 256
const MAX_RAW_CHARS = 8192

export type FaultEntry = { count: number; first: number; last: number }
export type FaultRecord = Record<string, FaultEntry>
export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
export type DialogErrorKind = 'dlg:save-new' | 'dlg:save-hidden' | 'dlg:rejection'

const FS = new Set(
  'cancelled unknown invalid-argument deadline-exceeded not-found already-exists permission-denied resource-exhausted failed-precondition aborted out-of-range unimplemented internal unavailable data-loss unauthenticated'.split(
    ' '
  )
)

const STD_ERR = new Set(
  (
    'TypeError RangeError ReferenceError SyntaxError URIError EvalError AggregateError ' +
    'UnknownError InvalidStateError AbortError QuotaExceededError TransactionInactiveError ' +
    'TimeoutError NotFoundError DataError VersionError ConstraintError ReadOnlyError ' +
    'DataCloneError SecurityError NetworkError InvalidAccessError OperationError'
  ).split(' ')
)

const BARE = new Set('pagehide return dlg:shutdown dlg:restore dlg:probe dlg:queue dlg:listener sdk:other vis:none'.split(' '))
const PREF = new Set('dlg:save-new dlg:save-hidden dlg:rejection sdk:unhandled sdk:assert sdk:lease sdk:idb sdk:other'.split(' '))
const VIS_SINCE = new Set(['hidden', '0-5s', '5-30s', '30s-2m', '2-10m', '10m+'])
const VIS_HID = new Set(['0-10s', '10-60s', '1-5m', '5-30m', '30m+'])
const IDB = /indexed\s*db|indexed\s+database|\bidb(?:database|transaction|request|factory|objectstore|index|cursor|keyrange)\b/i
// the one assertion id that is ever recorded, as a literal, and only from the SDK's own assertion line: the failed async
// queue's. any other id, and id-like text anywhere else, is `other` (such text can come from an item's name or text)
const QUEUE_FAILED = 'b815'
const ASSERT_HEAD = /^Firestore \([^)]*\): FIRESTORE \([^)]*\) INTERNAL ASSERTION FAILED: /
const UNHANDLED_MARK = 'INTERNAL UNHANDLED ERROR'
const UNHANDLED_HEAD = /^Firestore \([^)]+\): INTERNAL UNHANDLED ERROR:\s*$/
const NULL_TARGET = 'null-target'
const NULL_TARGET_CHROMIUM = "TypeError: Cannot read properties of null (reading 'isCorePipeline')"
const NULL_TARGET_WEBKIT =
  /^null is not an object \(evaluating '[$_\p{ID_Start}][$_\p{ID_Continue}\u200C\u200D]*\.isCorePipeline'\)$/u
// Closed set of detail first-line shapes for Firestore's fatal unhandled-error line.
// Fixed closed-vocabulary words only: nothing from the detail (and no hash of it) is ever stored or logged.
const QUEUE_ERROR_NAMES: ReadonlyMap<string, string> = new Map([
  ['UnknownError', 'n-unknown'],
  ['AbortError', 'n-abort'],
  ['QuotaExceededError', 'n-quota'],
  ['ConstraintError', 'n-constraint'],
  ['InvalidStateError', 'n-state'],
  ['TransactionInactiveError', 'n-inactive'],
  ['SecurityError', 'n-security'],
  ['TypeError', 'n-type'],
  ['SyntaxError', 'n-syntax'],
  ['FirebaseError', 'n-firebase'],
  ['Error', 'n-error'],
])
// Closed in-place refinements for `n-unknown` (`UnknownError` on `queue.jc`), verified on Playwright WebKit 27.2.
const UNKNOWN_ERROR_WORDS = new Set(['u-set', 'u-open', 'u-txop', 'u-empty', 'u-store', 'u-cursor'])
const UNKNOWN_TXOP_FRAME =
  /^(?:objectStore|index|get|put|add|delete|getAll|openCursor|openKeyCursor|count|commit)@\[native code\]$/
const UNKNOWN_STORE_MSG =
  /object store|database file|unable to (?:open cursor|count records|lookup index record)|object info table|database version in database/i
const UNKNOWN_CURSOR_MSG =
  /^Attempt to (?:iterate a cursor (?:that doesn't exist|without an in-progress transaction)|(?:iterate|advance) cursor failed)\b/
const SHAPE_CLASSES = new Set([
  'null-core',
  'undef-core',
  'null',
  'undef',
  'notfn',
  'str',
  'empty',
  'nonstr',
  'excl-access',
  ...QUEUE_ERROR_NAMES.values(),
  ...UNKNOWN_ERROR_WORDS,
])
// Exact 263/278-unit exclusive-access message from installed @firebase/firestore@4.17.1 (common-DgYLOK_k.esm.js:21342).
const EXCL_ACCESS_MSG =
  'Failed to obtain exclusive access to the persistence layer. To allow shared access, multi-tab synchronization has to be enabled in all tabs. If you are using `experimentalForceOwningTab:true`, make sure that only one tab has persistence enabled at any given time.'
const EXCL_ACCESS_CR = `FirebaseError: ${EXCL_ACCESS_MSG}`
const JS_IDENT = '[$_\\p{ID_Start}][$_\\p{ID_Continue}\\u200C\\u200D]*'
const SHAPE_NULL_CORE_WEBKIT = new RegExp(
  `^null is not an object \\(evaluating '${JS_IDENT}(?:\\.${JS_IDENT})*\\.isCorePipeline'\\)$`,
  'u'
)
const SHAPE_UNDEF_CORE_WEBKIT = new RegExp(
  `^undefined is not an object \\(evaluating '${JS_IDENT}(?:\\.${JS_IDENT})*\\.isCorePipeline'\\)$`,
  'u'
)
const SHAPE_UNDEF_CORE_CHROMIUM = "TypeError: Cannot read properties of undefined (reading 'isCorePipeline')"
const SHAPE_NULL_WEBKIT = /^null is not an object \(evaluating '.+'\)$/
const SHAPE_UNDEF_WEBKIT = /^undefined is not an object \(evaluating '.+'\)$/
const SHAPE_NULL_CHROMIUM =
  /^TypeError: (?:Cannot read properties of null \(reading '.*'\)|Cannot set properties of null \(setting '.*'\))$/
const SHAPE_UNDEF_CHROMIUM =
  /^TypeError: (?:Cannot read properties of undefined \(reading '.*'\)|Cannot set properties of undefined \(setting '.*'\))$/
const SHAPE_NOTFN_CHROMIUM = /^TypeError: \S.* is not a function$/
const SHAPE_NOTFN_WEBKIT = /^(?![A-Za-z][A-Za-z0-9]*:\s)\S.* is not a function(?:\. \(In '.+', '.+' is .+\))?$/

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

const isLineTerm = (c: number): boolean => c === 10 || c === 13 || c === 0x2028 || c === 0x2029

function firstLineOf(s: string): string {
  const end = Math.min(s.length, MAX_SHAPE_LINE_CHARS + 1)
  for (let i = 0; i < end; i++) {
    if (isLineTerm(s.charCodeAt(i))) return s.slice(0, i)
  }
  return s
}

function isExactFirstLine(s: string, expected: string): boolean {
  if (!s.startsWith(expected)) return false
  return s.length === expected.length || isLineTerm(s.charCodeAt(expected.length))
}

function isNullTargetDetail(detail: unknown): boolean {
  if (typeof detail !== 'string') return false
  const firstLine = detail.split(/\r?\n/, 1)[0]
  return firstLine === NULL_TARGET_CHROMIUM || NULL_TARGET_WEBKIT.test(firstLine)
}

function isTok(s: string): boolean {
  if (BARE.has(s)) return true
  if (s.startsWith('vis:')) {
    const parts = s.split(':')
    return parts.length === 3 && VIS_SINCE.has(parts[1]) && VIS_HID.has(parts[2])
  }
  const i = s.lastIndexOf(':')
  if (i <= 0) return false
  const p = s.slice(0, i)
  const u = s.slice(i + 1)
  if (!PREF.has(p)) return false
  if (FS.has(u)) return true
  if (u === 'other' && p !== 'sdk:other') return true
  if (p === 'sdk:assert' && u === QUEUE_FAILED) return true
  if (p === 'sdk:unhandled' && (u === 'idb' || u === NULL_TARGET || STD_ERR.has(u) || SHAPE_CLASSES.has(u))) return true
  return false
}

export const isQueueFailureToken = (tok: string): boolean =>
  tok === `sdk:assert:${QUEUE_FAILED}` || tok.startsWith('sdk:unhandled:')

function sinceBucket(ms: number): string {
  const n = Math.max(0, ms)
  if (n < 5_000) return '0-5s'
  if (n < 30_000) return '5-30s'
  if (n < 120_000) return '30s-2m'
  if (n < 600_000) return '2-10m'
  return '10m+'
}

function hidBucket(ms: number): string {
  const n = Math.max(0, ms)
  if (n < 10_000) return '0-10s'
  if (n < 60_000) return '10-60s'
  if (n < 300_000) return '1-5m'
  if (n < 1_800_000) return '5-30m'
  return '30m+'
}

export function visibilityFaultToken(sinceVisibleMs: number | null, hiddenMs: number | null, isHidden = false): string {
  if (isHidden && hiddenMs !== null) return `vis:hidden:${hidBucket(hiddenMs)}`
  if (sinceVisibleMs !== null && hiddenMs !== null) return `vis:${sinceBucket(sinceVisibleMs)}:${hidBucket(hiddenMs)}`
  return 'vis:none'
}

function prop(v: unknown, k: string): unknown {
  try {
    return v != null && (typeof v === 'object' || typeof v === 'function') ? (v as Record<string, unknown>)[k] : undefined
  } catch {
    return undefined
  }
}

function code(v: unknown): string | null {
  const c = typeof v === 'string' ? (v.startsWith('firestore/') ? v.slice(10) : v) : ''
  return FS.has(c) ? c : null
}

function text(v: unknown): string {
  if (typeof v === 'string') return v
  return [prop(v, 'name'), prop(v, 'message')].filter((x): x is string => typeof x === 'string').join(' ')
}

function suffix(vals: unknown[], t: string): string {
  for (const v of vals) {
    const c = code(prop(v, 'code'))
    if (c) return c
  }
  return code(t.match(/\[code=([a-z-]+)\]|\(firestore\/([a-z-]+)\)/)?.slice(1).find(Boolean)) ?? 'other'
}

function stdErrFromString(s: string): string | null {
  const m = s.match(/^\s*([A-Za-z][A-Za-z0-9]*)\s*:/)
  return m && STD_ERR.has(m[1]) ? m[1] : null
}

function unhandledErrorName(msg: unknown, args: unknown[]): string | null {
  for (const v of [msg, ...args]) {
    const n = prop(v, 'name')
    if (typeof n === 'string' && STD_ERR.has(n)) return n
  }
  const idxArg = args.findIndex(v => typeof v === 'string' && v.includes(UNHANDLED_MARK))
  if (idxArg >= 0) {
    const head = args[idxArg] as string
    const after = head.slice(head.indexOf(UNHANDLED_MARK) + UNHANDLED_MARK.length).replace(/^\s*:?\s*/, '')
    const fromHead = stdErrFromString(after)
    if (fromHead) return fromHead
    const next = args[idxArg + 1]
    if (typeof next === 'string') {
      const fromNext = stdErrFromString(next)
      if (fromNext) return fromNext
    }
  }
  if (typeof msg === 'string') {
    const i = msg.indexOf(UNHANDLED_MARK)
    if (i >= 0) {
      const after = msg.slice(i + UNHANDLED_MARK.length).replace(/^\s*:?\s*/, '')
      const fromMsg = stdErrFromString(after)
      if (fromMsg) return fromMsg
    }
  }
  return null
}

export function faultToken(kind: DialogErrorKind, err: unknown): string {
  const v = [prop(err, 'reason'), prop(err, 'error'), err]
  return `${kind}:${suffix(v, v.map(text).join(' '))}`
}

export function sdkFaultToken(msg: unknown, args?: unknown[], type?: unknown): string {
  const a = Array.isArray(args) ? args : []
  const head = a[0]
  if (type === '@firebase/firestore' && typeof head === 'string' && ASSERT_HEAD.test(head)) {
    return `sdk:assert:${head.split(' CONTEXT:')[0].endsWith(` (ID: ${QUEUE_FAILED})`) ? QUEUE_FAILED : 'other'}`
  }
  const v = [msg, ...a]
  const t = v.map(text).join(' ')
  const s = suffix(v, t)
  // from the Firestore logger only the SDK's own fatal header counts (it passes the header as the first argument,
  // apart from the detail): the same words inside a payload, for example a quoted path or another client's
  // state, are not the queue's failure. other inputs keep the plain test
  const fsUnhandledHead = type === '@firebase/firestore' && typeof head === 'string' && UNHANDLED_HEAD.test(head)
  const unhandled = type === '@firebase/firestore' ? fsUnhandledHead : t.includes(UNHANDLED_MARK)
  const k = unhandled
    ? 'sdk:unhandled'
    : t.includes('INTERNAL ASSERTION FAILED')
      ? 'sdk:assert'
      : t.includes('Failed to obtain primary lease')
        ? 'sdk:lease'
        : IDB.test(t)
          ? 'sdk:idb'
          : 'sdk:other'
  if (k === 'sdk:unhandled') {
    const u =
      s !== 'other'
        ? s
        : fsUnhandledHead && isNullTargetDetail(a[1])
          ? NULL_TARGET
          : IDB.test(t)
            ? 'idb'
            : (unhandledErrorName(msg, a) ?? 'other')
    return `sdk:unhandled:${u}`
  }
  return k === 'sdk:other' && s === 'other' ? 'sdk:other' : `${k}:${s}`
}

function classifyUnknownQueueError(failure: unknown): string {
  const stack = prop(failure, 'stack')
  if (typeof stack === 'string') {
    const frame = firstLineOf(stack.slice(0, MAX_SHAPE_LINE_CHARS))
    if (frame === 'setItem@[native code]') return 'u-set'
    if (frame === 'open@[native code]') return 'u-open'
    if (UNKNOWN_TXOP_FRAME.test(frame)) return 'u-txop'
  }
  const message = prop(failure, 'message')
  if (typeof message === 'string') {
    const prefix = message.slice(0, MAX_SHAPE_LINE_CHARS)
    if (message.length <= MAX_SHAPE_LINE_CHARS && prefix.trim() === '') return 'u-empty'
    const line = firstLineOf(prefix)
    if (UNKNOWN_STORE_MSG.test(line)) return 'u-store'
    if (UNKNOWN_CURSOR_MSG.test(line)) return 'u-cursor'
  }
  return 'UnknownError'
}

// Private, version-specific one-shot observation of the pinned @firebase/firestore@4.17.1 default queue
// (`db._queue.jc`, dist/common-DgYLOK_k.esm.js:27314, 27518-27523, 27581). Not a public API and not
// per-client attribution across multiple Firestore instances; every miss falls back unchanged.
export function createQueueErrorNameReader(db: unknown): (args?: unknown[], type?: unknown) => string | null {
  let queue: Record<string, unknown> | null = null
  let armed = false
  try {
    if (db != null && (typeof db === 'object' || typeof db === 'function')) {
      const q = (db as Record<string, unknown>)._queue
      if (q != null && (typeof q === 'object' || typeof q === 'function') && (q as Record<string, unknown>).jc === null) {
        queue = q as Record<string, unknown>
        armed = true
      }
    }
  } catch {
    queue = null
    armed = false
  }

  return (args?: unknown[], type?: unknown): string | null => {
    const head = Array.isArray(args) ? args[0] : undefined
    if (type !== '@firebase/firestore' || typeof head !== 'string' || !UNHANDLED_HEAD.test(head)) return null
    if (!armed || !queue) return null
    armed = false
    try {
      if ((db as Record<string, unknown>)._queue !== queue) return null
      const failure = queue.jc
      if (failure == null || (typeof failure !== 'object' && typeof failure !== 'function')) return null
      const name = prop(failure, 'name')
      if (typeof name !== 'string' || name.length > MAX_SHAPE_LINE_CHARS || !QUEUE_ERROR_NAMES.has(name)) return null
      return name === 'UnknownError' ? classifyUnknownQueueError(failure) : name
    } catch {
      return null
    }
  }
}

function unhandledDetailToken(tok: string, detail: unknown, queueErrorName?: string | null): string | null {
  if (tok === 'sdk:unhandled:TypeError') {
    if (typeof detail !== 'string') return null
    const line = firstLineOf(detail)
    if (line.length > MAX_SHAPE_LINE_CHARS) return null
    const cls =
      line === SHAPE_UNDEF_CORE_CHROMIUM
        ? 'undef-core'
        : SHAPE_NULL_CHROMIUM.test(line)
          ? 'null'
          : SHAPE_UNDEF_CHROMIUM.test(line)
            ? 'undef'
            : SHAPE_NOTFN_CHROMIUM.test(line)
              ? 'notfn'
              : null
    return cls ? `sdk:unhandled:${cls}` : null
  }
  if (tok !== 'sdk:unhandled:other') return null
  if (typeof detail !== 'string') return 'sdk:unhandled:nonstr'
  const line = firstLineOf(detail)
  if (!line) return 'sdk:unhandled:empty'
  const named =
    typeof queueErrorName === 'string'
      ? (QUEUE_ERROR_NAMES.get(queueErrorName) ?? (UNKNOWN_ERROR_WORDS.has(queueErrorName) ? queueErrorName : undefined))
      : undefined
  if (line.length > MAX_SHAPE_LINE_CHARS) {
    if (isExactFirstLine(line, EXCL_ACCESS_MSG) || isExactFirstLine(line, EXCL_ACCESS_CR)) {
      return 'sdk:unhandled:excl-access'
    }
    return `sdk:unhandled:${named ?? 'str'}`
  }
  const shape = SHAPE_NULL_CORE_WEBKIT.test(line)
    ? 'null-core'
    : SHAPE_UNDEF_CORE_WEBKIT.test(line)
      ? 'undef-core'
      : SHAPE_NULL_WEBKIT.test(line)
        ? 'null'
        : SHAPE_UNDEF_WEBKIT.test(line)
          ? 'undef'
          : SHAPE_NOTFN_WEBKIT.test(line)
            ? 'notfn'
            : null
  return `sdk:unhandled:${shape ?? named ?? 'str'}`
}

export function sdkFaultTokens(
  msg: unknown,
  args?: unknown[],
  type?: unknown,
  queueErrorName?: string | null
): string[] {
  const tok = sdkFaultToken(msg, args, type)
  const a = Array.isArray(args) ? args : []
  const head = a[0]
  if (type === '@firebase/firestore' && typeof head === 'string' && UNHANDLED_HEAD.test(head)) {
    const detail = unhandledDetailToken(tok, a[1], queueErrorName)
    if (detail) return [tok, detail]
  }
  return [tok]
}

function parse(raw: string | null): FaultRecord {
  const out: FaultRecord = Object.create(null)
  if (!raw || raw.length > MAX_RAW_CHARS) return out
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        const { count, first, last } = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
        if (Object.keys(out).length < MAX_FAULT_TOKENS && isTok(k) && num(count) && count >= 1 && num(first) && num(last)) {
          out[k] = { count: Math.floor(count), first, last: Math.max(first, last) }
        }
      }
    }
  } catch {}
  return out
}

export function formatFaultNotes(rec: FaultRecord, now: number): string | null {
  // dialogs first, then the SDK's fatal lines, then queue-failure timing, then the rest:
  // the published console record cuts a line at 200 characters
  const rank = (k: string) =>
    k.startsWith('dlg:') ? 0 : k.startsWith('sdk:assert') || k.startsWith('sdk:unhandled') ? 1 : k.startsWith('vis:') ? 2 : 3
  const rows = Object.entries(rec)
    .filter(([k]) => isTok(k))
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1].first - b[1].first || a[1].last - b[1].last || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const age = (t: number) => `${Math.max(0, Math.round((now - t) / 1000))}s`
  if (!rows.length) return null
  return `app: prior faults: ${rows
    .map(([k, { count, first, last }]) => {
      const a = age(first)
      const b = age(last)
      return `${k} x${count} (${a === b ? a : `${a}..${b}`})`
    })
    .join(', ')}`
}

export function createFaultNotes(
  get?: () => StorageLike | null | undefined,
  now: () => number = Date.now,
  initialHidden = false
) {
  let hidden: FaultEntry | null = null
  let awaitingReturn = false
  let visHiddenAt: number | null = initialHidden ? now() : null
  let visVisibleAt: number | null = null
  let visLastHiddenMs: number | null = null
  let queueFailedNoted = false

  function put(tok: string, first: number, last = first, count = 1) {
    if (!isTok(tok)) return
    try {
      const s = get?.()
      if (!s) return
      const rec = parse(s.getItem(FAULT_NOTE_KEY))
      const cur = rec[tok]
      const keys = Object.keys(rec)
      if (!cur && keys.length >= MAX_FAULT_TOKENS) {
        delete rec[keys.reduce((a, b) => (rec[b].last < rec[a].last ? b : a))]
      }
      rec[tok] = cur
        ? { count: cur.count + count, first: Math.min(cur.first, first), last: Math.max(cur.last, last) }
        : { count, first, last: Math.max(first, last) }
      s.setItem(FAULT_NOTE_KEY, JSON.stringify(rec))
    } catch {}
  }

  function flush() {
    if (!hidden) return
    const h = hidden
    hidden = null
    put('pagehide', h.first, h.last, h.count)
  }

  return {
    note(tok: string) {
      flush()
      put(tok, now())
    },
    pagehide() {
      const t = now()
      awaitingReturn = true
      hidden = hidden ? { count: hidden.count + 1, first: hidden.first, last: t } : { count: 1, first: t, last: t }
    },
    hidden() {
      if (visHiddenAt === null) visHiddenAt = now()
    },
    visible() {
      const t = now()
      if (visHiddenAt !== null) {
        visLastHiddenMs = Math.max(0, t - visHiddenAt)
        visVisibleAt = t
        visHiddenAt = null
      }
      if (!awaitingReturn) return
      awaitingReturn = false
      flush()
      put('return', t)
    },
    queueFailed() {
      if (queueFailedNoted) return
      queueFailedNoted = true
      const t = now()
      const tok =
        visHiddenAt !== null
          ? visibilityFaultToken(null, Math.max(0, t - visHiddenAt), true)
          : visVisibleAt !== null && visLastHiddenMs !== null
            ? visibilityFaultToken(Math.max(0, t - visVisibleAt), visLastHiddenMs, false)
            : visibilityFaultToken(null, null, false)
      flush()
      put(tok, t)
    },
    take(): FaultRecord {
      try {
        const s = get?.()
        const raw = s?.getItem(FAULT_NOTE_KEY) ?? null
        if (s && raw != null) s.removeItem(FAULT_NOTE_KEY)
        return parse(raw)
      } catch {
        return Object.create(null)
      }
    },
  }
}
