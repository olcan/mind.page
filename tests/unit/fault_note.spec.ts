import { expect, test } from '@playwright/test'
import {
  FAULT_NOTE_KEY,
  MAX_FAULT_TOKENS,
  MAX_SHAPE_LINE_CHARS,
  createFaultNotes,
  createQueueErrorNameReader,
  faultToken,
  formatFaultNotes,
  isQueueFailureToken,
  sdkFaultToken,
  sdkFaultTokens,
  visibilityFaultToken,
  type FaultRecord,
  type StorageLike,
} from '../../src/fault_note.js'
import { sanitizeText } from '../../src/console_record.js'

const ALL_FS_CODES = [
  'cancelled',
  'unknown',
  'invalid-argument',
  'deadline-exceeded',
  'not-found',
  'already-exists',
  'permission-denied',
  'resource-exhausted',
  'failed-precondition',
  'aborted',
  'out-of-range',
  'unimplemented',
  'internal',
  'unavailable',
  'data-loss',
  'unauthenticated',
] as const

function memStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: k => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: k => void data.delete(k),
  }
}

test('faultToken maps all dialog error kinds, all 16 Firestore codes, assertion ids, event wrappers, and falls back to other', () => {
  for (const code of ALL_FS_CODES) {
    expect(faultToken('dlg:save-new', { code, message: 'secret item text' })).toBe(`dlg:save-new:${code}`)
    expect(faultToken('dlg:save-hidden', { code: `firestore/${code}` })).toBe(`dlg:save-hidden:${code}`)
    expect(faultToken('dlg:rejection', { reason: new Error(`FirebaseError: [code=${code}]: secret`) })).toBe(
      `dlg:rejection:${code}`
    )
    expect(faultToken('dlg:save-new', new Error(`FirebaseError: fail (firestore/${code}).`))).toBe(
      `dlg:save-new:${code}`
    )
  }

  // a dialog's token never carries an assertion id: id-like text in a thrown value can come from an item
  expect(
    faultToken('dlg:rejection', {
      error: new Error('FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)'),
    })
  ).toBe('dlg:rejection:other')
  expect(
    faultToken('dlg:save-new', new Error('FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: CA9)'))
  ).toBe('dlg:save-new:other')
  expect(faultToken('dlg:save-hidden', 'INTERNAL ASSERTION FAILED: bad ID: 0a1f')).toBe('dlg:save-hidden:other')
  // the reviewer's two crafted cases (fb_diag review 0): hex-like text from an item's name or a date
  expect(faultToken('dlg:save-hidden', new Error('INTERNAL ASSERTION FAILED: item ID: cafe-lunch (ID: b815)'))).toBe(
    'dlg:save-hidden:other'
  )
  expect(
    faultToken('dlg:rejection', { reason: { name: 'INTERNAL ASSERTION FAILED', message: 'item ID: 1999-08-01' } })
  ).toBe('dlg:rejection:other')
  expect(
    faultToken(
      'dlg:rejection',
      new Error('FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: bad (ID: b815) CONTEXT: {"item":"ID: cafe"}')
    )
  ).toBe('dlg:rejection:other')
  expect(
    faultToken(
      'dlg:rejection',
      new Error('FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: bad (ID: zzzz) CONTEXT: {"item":"ID: cafe"}')
    )
  ).toBe('dlg:rejection:other')
  expect(faultToken('dlg:rejection', new Error('INTERNAL ASSERTION FAILED: bad (ID: deadbeef)'))).toBe(
    'dlg:rejection:other'
  )
  // ID: without INTERNAL ASSERTION FAILED is never extracted
  expect(faultToken('dlg:save-new', new Error('my item ID: b815'))).toBe('dlg:save-new:other')
  // Event wrapper fallback when error is null and message holds the detail
  expect(
    faultToken('dlg:rejection', {
      error: null,
      message: 'Uncaught Error: FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: 986a)',
    })
  ).toBe('dlg:rejection:other')
  // Non-Firestore codes and plain English words become other
  expect(faultToken('dlg:save-new', { code: 'auth/popup-closed-by-user' })).toBe('dlg:save-new:other')
  expect(faultToken('dlg:save-new', { code: 'custom-secret-code' })).toBe('dlg:save-new:other')
  expect(faultToken('dlg:save-new', new Error('doctor is unavailable for internal notes'))).toBe('dlg:save-new:other')
})

test('sdkFaultToken classifies every SDK error category and suffix', () => {
  expect(sdkFaultToken('INTERNAL UNHANDLED ERROR: FirebaseError: [code=unavailable]: x')).toBe(
    'sdk:unhandled:unavailable'
  )
  expect(
    sdkFaultToken('INTERNAL UNHANDLED ERROR:', [
      'INTERNAL UNHANDLED ERROR:',
      new Error('FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: ca9)'),
    ])
  ).toBe('sdk:unhandled:other')
  expect(sdkFaultToken('INTERNAL UNHANDLED ERROR: TypeError: bad state')).toBe('sdk:unhandled:TypeError')

  // an assertion id is recorded only from the SDK's own assertion line (the logger's type and its first argument's
  // header), and only the failed queue's, as a literal
  const FS_LOG = '@firebase/firestore'
  const head = 'Firestore (12.18.0): FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: '
  expect(sdkFaultToken('x', [`${head}AsyncQueue is already failed: Error: boom (ID: b815)`], FS_LOG)).toBe('sdk:assert:b815')
  expect(
    sdkFaultToken(
      'x',
      [`${head}AsyncQueue is already failed: INTERNAL UNHANDLED ERROR: item ID: cafe-lunch (ID: b815) CONTEXT: {"n":"(ID: beef)"}`],
      FS_LOG
    )
  ).toBe('sdk:assert:b815')
  expect(sdkFaultToken('x', [`${head}Unexpected state (ID: ca9)`], FS_LOG)).toBe('sdk:assert:other')
  expect(sdkFaultToken('x', [`${head}item ID: cafe (ID: beef) CONTEXT: {"n":"(ID: b815)"}`], FS_LOG)).toBe('sdk:assert:other')
  // the same text from another logger, or outside the first argument's header, never yields an id
  const line = `${head}boom (ID: b815)`
  expect(sdkFaultToken(line, [line], '@firebase/app')).toBe('sdk:assert:other')
  expect(sdkFaultToken('FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: Unexpected state (ID: b815)')).toBe('sdk:assert:other')
  expect(sdkFaultToken(`note ${line}`, ['note', line], FS_LOG)).toBe('sdk:assert:other')
  // an id-like ending without the assertion header is no assertion at all (pins the header check)
  const plain = 'Firestore (12.18.0): other failure (ID: b815)'
  expect(sdkFaultToken(plain, [plain], FS_LOG)).toBe('sdk:other')

  expect(sdkFaultToken("Failed to obtain primary lease for action 'Collect garbage'.")).toBe('sdk:lease:other')
  expect(
    sdkFaultToken("Failed to obtain primary lease for action 'x'.", [{ code: 'failed-precondition' }])
  ).toBe('sdk:lease:failed-precondition')

  expect(sdkFaultToken("AsyncQueue IndexedDB transaction 'Get' failed: InvalidStateError")).toBe('sdk:idb:other')
  expect(
    sdkFaultToken('AsyncQueue', [
      { name: 'IndexedDbTransactionError', code: 'unavailable', message: 'IndexedDB transaction failed' },
    ])
  ).toBe('sdk:idb:unavailable')
  expect(sdkFaultToken('IOS_INDEXEDDB_BUG1: IndexedDb has thrown error')).toBe('sdk:idb:other')
  expect(sdkFaultToken('Connection to Indexed Database server lost')).toBe('sdk:idb:other')
  expect(sdkFaultToken('IDBDatabase closed unexpectedly')).toBe('sdk:idb:other')

  expect(
    sdkFaultToken('Uncaught Error in snapshot listener: FirebaseError: [code=permission-denied]: secret')
  ).toBe('sdk:other:permission-denied')
  expect(sdkFaultToken('Uncaught Error in snapshot listener:', [{ code: 'aborted', message: 'secret' }])).toBe(
    'sdk:other:aborted'
  )
  expect(sdkFaultToken('LocalStorage is unavailable. As a result, persistence may not work reliably.')).toBe(
    'sdk:other'
  )
})

test('hostile inputs never throw and never leak any character into the token', () => {
  const secret = 'PRIVATE_ITEM_TEXT_99182736'
  const throwingMsg = {
    get message(): string {
      throw new Error(secret)
    },
  }
  const throwingMsgWithCode = {
    code: 'unavailable',
    get message(): string {
      throw new Error(secret)
    },
  }
  const throwingAll = {
    get code(): string {
      throw new Error(secret)
    },
    get name(): string {
      throw new Error(secret)
    },
    get message(): string {
      throw new Error(secret)
    },
    get reason(): unknown {
      throw new Error(secret)
    },
    get error(): unknown {
      throw new Error(secret)
    },
  }
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error(secret)
      },
    }
  )
  const sym = Symbol(secret)

  const hostile: unknown[] = [
    new Error(`Could not save #secret: ${secret}`),
    `bare string with ${secret}`,
    throwingMsg,
    throwingAll,
    throwingProxy,
    sym,
    { reason: sym },
    { error: sym },
    { message: sym },
    { code: secret, message: secret },
    null,
    undefined,
    42,
    true,
    Object.create(null),
  ]

  for (const h of hostile) {
    for (const kind of ['dlg:save-new', 'dlg:save-hidden', 'dlg:rejection'] as const) {
      const tok = faultToken(kind, h)
      expect(tok).toBe(`${kind}:other`)
      expect(tok).not.toContain(secret)
    }
    const sdkTok = sdkFaultToken(h, [h])
    expect(sdkTok).toBe('sdk:other')
    expect(sdkTok).not.toContain(secret)
  }

  expect(faultToken('dlg:save-new', throwingMsgWithCode)).toBe('dlg:save-new:unavailable')
})

test('record tracks counts, first/last times, 24-token bound, pagehide deferral, and guards storage errors', () => {
  let t = 10_000
  const s = memStorage()
  const notes = createFaultNotes(() => s, () => t)

  // Bare pagehide without return/fault does not write sessionStorage (normal reload stays silent)
  notes.pagehide()
  expect(s.data.has(FAULT_NOTE_KEY)).toBe(false)

  // Returning visible flushes pagehide with its original timestamp + records return
  t = 25_000
  notes.visible()
  expect(s.data.size).toBe(1)
  expect(s.data.has(FAULT_NOTE_KEY)).toBe(true)
  // Second visible without another pagehide does not increment return
  t = 30_000
  notes.visible()

  // Repeated notes update count and last while keeping first
  t = 32_000
  notes.note('sdk:assert:b815')
  t = 38_000
  notes.note('sdk:assert:b815')
  t = 40_000
  notes.note('dlg:save-new:unavailable')
  // Non-vocabulary free text is ignored
  notes.note('free text #secret')

  // Subsequent reload's own pagehide stays buffered and does not inflate counts
  t = 45_000
  notes.pagehide()

  const rec = notes.take()
  expect(s.data.has(FAULT_NOTE_KEY)).toBe(false)
  expect(notes.take()).toEqual({})
  expect(rec).toEqual({
    pagehide: { count: 1, first: 10_000, last: 10_000 },
    return: { count: 1, first: 25_000, last: 25_000 },
    'sdk:assert:b815': { count: 2, first: 32_000, last: 38_000 },
    'dlg:save-new:unavailable': { count: 1, first: 40_000, last: 40_000 },
  })
  expect(formatFaultNotes(rec, 50_000)).toBe(
    'app: prior faults: dlg:save-new:unavailable x1 (10s), sdk:assert:b815 x2 (18s..12s), pagehide x1 (40s), return x1 (25s)'
  )

  // pagehide -> dialog before visible -> visible: flushes pagehide at dialog, still records return once
  const s2 = memStorage()
  let t2 = 1_000
  const n2 = createFaultNotes(() => s2, () => t2)
  n2.pagehide()
  t2 = 3_000
  n2.note('dlg:restore')
  t2 = 4_000
  n2.visible()
  t2 = 5_000
  n2.visible()
  expect(n2.take()).toEqual({
    pagehide: { count: 1, first: 1_000, last: 1_000 },
    'dlg:restore': { count: 1, first: 3_000, last: 3_000 },
    return: { count: 1, first: 4_000, last: 4_000 },
  })

  // Bound at 24 tokens: updating an existing token keeps all 24; adding a 25th evicts the one seen longest ago
  expect(MAX_FAULT_TOKENS).toBe(24)
  const CODES = ['unavailable', 'aborted', 'internal', 'unknown', 'cancelled', 'not-found', 'already-exists', 'data-loss']
  const many = ['dlg:save-new', 'dlg:save-hidden', 'dlg:rejection'].flatMap(k => CODES.map(c => `${k}:${c}`))
  const s3 = memStorage()
  let t3 = 1_000
  const n3 = createFaultNotes(() => s3, () => t3)
  for (let i = 0; i < MAX_FAULT_TOKENS; i++) {
    t3 = 1_000 + i * 1_000
    n3.note(many[i])
  }
  // Bump the oldest token so the second becomes the one seen longest ago
  t3 = 50_000
  n3.note(many[0])
  // Add a 25th distinct token -> evicts the second, keeping 24 total
  t3 = 60_000
  n3.note('dlg:probe')
  const rec3 = n3.take()
  expect(Object.keys(rec3).length).toBe(24)
  expect(rec3[many[0]]).toEqual({ count: 2, first: 1_000, last: 50_000 })
  expect(rec3[many[1]]).toBeUndefined()
  expect(rec3['dlg:probe']).toEqual({ count: 1, first: 60_000, last: 60_000 })

  // Tampered/corrupt storage is sanitized and still removed on take()
  const s4 = memStorage()
  s4.setItem(
    FAULT_NOTE_KEY,
    JSON.stringify({
      'dlg:shutdown': { count: 2.9, first: 1000, last: 500 },
      'dlg:save-new:secret-text': { count: 1, first: 1000, last: 1000 },
      'free text': { count: 1, first: 1000, last: 1000 },
      'sdk:other:other': { count: 1, first: 1000, last: 1000 },
      __proto__: { count: 1, first: 1000, last: 1000 },
      'dlg:probe': { count: 0, first: 1000, last: 1000 },
    })
  )
  const n4 = createFaultNotes(() => s4, () => 2000)
  expect(n4.take()).toEqual({ 'dlg:shutdown': { count: 2, first: 1000, last: 1000 } })
  expect(s4.data.has(FAULT_NOTE_KEY)).toBe(false)

  s4.setItem(FAULT_NOTE_KEY, '{not-json')
  expect(n4.take()).toEqual({})
  expect(s4.data.has(FAULT_NOTE_KEY)).toBe(false)

  // Every storage throw (getter, getItem, setItem, removeItem) is swallowed
  const badGetter = createFaultNotes(() => {
    throw new Error('SecurityError')
  })
  expect(() => badGetter.note('dlg:restore')).not.toThrow()
  expect(() => badGetter.pagehide()).not.toThrow()
  expect(() => badGetter.visible()).not.toThrow()
  expect(badGetter.take()).toEqual({})

  const badStore = createFaultNotes(() => ({
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
    removeItem() {
      throw new Error('denied')
    },
  }))
  expect(() => badStore.note('dlg:shutdown')).not.toThrow()
  expect(badStore.take()).toEqual({})
})

test('formatFaultNotes returns null for empty, formats single/range ages, clamps clock skew, and stays one line', () => {
  expect(formatFaultNotes({}, 10_000)).toBeNull()
  expect(
    formatFaultNotes(
      {
        'dlg:probe': { count: 1, first: 15_000, last: 15_000 }, // future timestamp -> 0s
        'sdk:idb:unavailable': { count: 3, first: 9_600, last: 9_900 }, // same rounded second -> 0s
        'free text\ninjected': { count: 1, first: 1_000, last: 1_000 }, // rejected
      } as FaultRecord,
      10_000
    )
  ).toBe('app: prior faults: dlg:probe x1 (0s), sdk:idb:unavailable x3 (0s)')
})

test('a stored record keeps no id but the failed queue literal, whatever was written into the key', () => {
  const mem = new Map<string, string>()
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) }
  const e = { count: 1, first: 1_000, last: 1_000 }
  mem.set(FAULT_NOTE_KEY, JSON.stringify({ 'dlg:rejection:beef': e, 'sdk:assert:zzzz': e, 'sdk:assert:cafe': e, 'dlg:save-new:b815': e, 'sdk:assert:b815': e }))
  const rec = createFaultNotes(() => store, () => 3_000).take()
  expect(Object.keys(rec)).toEqual(['sdk:assert:b815'])
  expect(formatFaultNotes(rec, 3_000)).toBe('app: prior faults: sdk:assert:b815 x1 (2s)')
  // the crafted save failure, through a note, into the raw key and the line
  const notes = createFaultNotes(() => store, () => 1_000)
  notes.note(faultToken('dlg:save-hidden', new Error('INTERNAL ASSERTION FAILED: item ID: cafe-lunch (ID: b815)')))
  expect(mem.get(FAULT_NOTE_KEY)).toBe('{"dlg:save-hidden:other":{"count":1,"first":1000,"last":1000}}')
  expect(formatFaultNotes(notes.take(), 3_000)).toBe('app: prior faults: dlg:save-hidden:other x1 (2s)')
})

test('the summary puts a fatal SDK line ahead of an older page event', () => {
  expect(
    formatFaultNotes({ pagehide: { count: 1, first: 1_000, last: 1_000 }, 'sdk:unhandled:other': { count: 1, first: 5_000, last: 5_000 } }, 9_000)
  ).toBe('app: prior faults: sdk:unhandled:other x1 (4s), pagehide x1 (8s)')
})

const ALL_STD_ERRS = [
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'UnknownError',
  'InvalidStateError',
  'AbortError',
  'QuotaExceededError',
  'TransactionInactiveError',
  'TimeoutError',
  'NotFoundError',
  'DataError',
  'VersionError',
  'ConstraintError',
  'ReadOnlyError',
  'DataCloneError',
  'SecurityError',
  'NetworkError',
  'InvalidAccessError',
  'OperationError',
] as const

test('sdk:unhandled suffix precedence (Firestore code > idb > fixed standard error name > other) and privacy', () => {
  const FS_LOG = '@firebase/firestore'
  const uHead = 'Firestore (12.18.0): INTERNAL UNHANDLED ERROR: '

  // 1. Firestore code takes precedence over idb and standard error names
  expect(
    sdkFaultToken(
      `${uHead} IndexedDbTransactionError: [code=unavailable]: IndexedDB transaction failed`,
      [uHead, 'IndexedDbTransactionError: [code=unavailable]: IndexedDB transaction failed'],
      FS_LOG
    )
  ).toBe('sdk:unhandled:unavailable')
  expect(
    sdkFaultToken('INTERNAL UNHANDLED ERROR:', [
      'INTERNAL UNHANDLED ERROR:',
      { code: 'unavailable', name: 'UnknownError', message: 'IndexedDB transaction failed' },
    ])
  ).toBe('sdk:unhandled:unavailable')
  expect(
    sdkFaultToken(`${uHead} TypeError: [code=internal]: bad`, [uHead, 'TypeError: [code=internal]: bad'], FS_LOG)
  ).toBe('sdk:unhandled:internal')

  // the Firestore logger's fatal header is required: the marker inside a payload, behind another header, is not
  // the queue's failure (a malformed remote client state can quote it), and is no queue-failure token
  const quoted = sdkFaultToken(
    'Firestore (12.18.0): SharedClientState {"note":"INTERNAL UNHANDLED ERROR: TypeError: x"}',
    ['Firestore (12.18.0): SharedClientState', '{"note":"INTERNAL UNHANDLED ERROR: TypeError: x"}'],
    FS_LOG
  )
  expect(quoted).toBe('sdk:other')
  expect(isQueueFailureToken(quoted)).toBe(false)
  expect(isQueueFailureToken(sdkFaultToken(`${uHead} TypeError: bad`, [uHead, 'TypeError: bad'], FS_LOG))).toBe(true)

  // 2. idb takes precedence over standard error names, and matches the SDK wrapper name IndexedDbTransactionError
  expect(
    sdkFaultToken(
      `${uHead} UnknownError: Connection to Indexed Database server lost. Refresh the page to try again`,
      [uHead, 'UnknownError: Connection to Indexed Database server lost. Refresh the page to try again'],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')
  expect(
    sdkFaultToken('INTERNAL UNHANDLED ERROR:', [
      'INTERNAL UNHANDLED ERROR:',
      new DOMException('Connection to Indexed Database server lost', 'UnknownError'),
    ])
  ).toBe('sdk:unhandled:idb')
  expect(sdkFaultToken('INTERNAL UNHANDLED ERROR: InvalidStateError: IDBDatabase closed')).toBe('sdk:unhandled:idb')
  expect(sdkFaultToken('INTERNAL UNHANDLED ERROR: IndexedDbTransactionError: failed')).toBe('sdk:unhandled:idb')
  expect(
    sdkFaultToken('INTERNAL UNHANDLED ERROR:', [
      'INTERNAL UNHANDLED ERROR:',
      { name: 'IndexedDbTransactionError', message: 'boom' },
    ])
  ).toBe('sdk:unhandled:idb')
  // Real WebKit & Chromium Part 1 lines (no code, no name prefix on DOMException message)
  expect(
    sdkFaultToken(
      `${uHead} Connection to Indexed Database server lost. Refresh the page to try again`,
      [uHead, 'Connection to Indexed Database server lost. Refresh the page to try again'],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')
  expect(
    sdkFaultToken(
      `${uHead} FirebaseError: Unable to open an IndexedDB connection.`,
      [uHead, 'FirebaseError: Unable to open an IndexedDB connection.'],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')

  // 3. Every standard JS and DOM/IndexedDB error name in the fixed list (object .name and first word before colon)
  for (const name of ALL_STD_ERRS) {
    expect(
      sdkFaultToken('INTERNAL UNHANDLED ERROR:', ['INTERNAL UNHANDLED ERROR:', { name, message: 'secret item text' }])
    ).toBe(`sdk:unhandled:${name}`)
    expect(sdkFaultToken(`${uHead} ${name}: secret item text\n    at fn`, [uHead, `${name}: secret item text\n    at fn`], FS_LOG)).toBe(
      `sdk:unhandled:${name}`
    )
    expect(sdkFaultToken(`INTERNAL UNHANDLED ERROR: ${name}: secret`)).toBe(`sdk:unhandled:${name}`)
  }

  // 4. Privacy & closed-vocabulary cases: id-like, name-like, out-of-list names, generic Error, mid-message names -> other
  expect(sdkFaultToken(`${uHead} Error: secret item text`, [uHead, 'Error: secret item text'], FS_LOG)).toBe(
    'sdk:unhandled:other'
  )
  expect(sdkFaultToken('INTERNAL UNHANDLED ERROR:', ['INTERNAL UNHANDLED ERROR:', new Error('TypeError: item text')])).toBe(
    'sdk:unhandled:other'
  )
  expect(
    sdkFaultToken('INTERNAL UNHANDLED ERROR:', [
      'INTERNAL UNHANDLED ERROR:',
      { name: 'CustomSecretItemError', message: 'boom' },
    ])
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} CustomSecretItemError: boom`, [uHead, 'CustomSecretItemError: boom'], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} item cafe-lunch (ID: b815)`, [uHead, 'item cafe-lunch (ID: b815)'], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} #cafe: secret text`, [uHead, '#cafe: secret text'], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} item TypeError: secret text`, [uHead, 'item TypeError: secret text'], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} my note about idb failed`, [uHead, 'my note about idb failed'], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} Error: secret`, [uHead, 'Error: secret', 'TypeError: extra arg'], FS_LOG)
  ).toBe('sdk:unhandled:other')
  // Standard error names do not leak onto non-unhandled tokens
  expect(sdkFaultToken('Firestore (12.18.0): AsyncQueue Failed to persist write: UnknownError: boom')).toBe('sdk:other')
  expect(faultToken('dlg:save-new', new TypeError('secret'))).toBe('dlg:save-new:other')
})

test('isQueueFailureToken identifies only sdk:unhandled:* and sdk:assert:b815', () => {
  expect(isQueueFailureToken('sdk:assert:b815')).toBe(true)
  expect(isQueueFailureToken('sdk:unhandled:idb')).toBe(true)
  expect(isQueueFailureToken('sdk:unhandled:UnknownError')).toBe(true)
  expect(isQueueFailureToken('sdk:unhandled:unavailable')).toBe(true)
  expect(isQueueFailureToken('sdk:unhandled:other')).toBe(true)
  expect(isQueueFailureToken('sdk:assert:other')).toBe(false)
  expect(isQueueFailureToken('sdk:idb:unavailable')).toBe(false)
  expect(isQueueFailureToken('dlg:queue')).toBe(false)
  expect(isQueueFailureToken('vis:none')).toBe(false)
})

test('visibility timing buckets, one-shot queueFailed recording, dlg:queue, readback validation, and 200-char ordering', () => {
  // Pure bucket boundaries
  expect(visibilityFaultToken(null, null, false)).toBe('vis:none')
  expect(visibilityFaultToken(null, 0, true)).toBe('vis:hidden:0-10s')
  expect(visibilityFaultToken(null, 9_999, true)).toBe('vis:hidden:0-10s')
  expect(visibilityFaultToken(null, 10_000, true)).toBe('vis:hidden:10-60s')
  expect(visibilityFaultToken(null, 59_999, true)).toBe('vis:hidden:10-60s')
  expect(visibilityFaultToken(null, 60_000, true)).toBe('vis:hidden:1-5m')
  expect(visibilityFaultToken(null, 299_999, true)).toBe('vis:hidden:1-5m')
  expect(visibilityFaultToken(null, 300_000, true)).toBe('vis:hidden:5-30m')
  expect(visibilityFaultToken(null, 1_799_999, true)).toBe('vis:hidden:5-30m')
  expect(visibilityFaultToken(null, 1_800_000, true)).toBe('vis:hidden:30m+')

  expect(visibilityFaultToken(0, 5_000, false)).toBe('vis:0-5s:0-10s')
  expect(visibilityFaultToken(4_999, 5_000, false)).toBe('vis:0-5s:0-10s')
  expect(visibilityFaultToken(5_000, 15_000, false)).toBe('vis:5-30s:10-60s')
  expect(visibilityFaultToken(29_999, 15_000, false)).toBe('vis:5-30s:10-60s')
  expect(visibilityFaultToken(50_000, 141_000, false)).toBe('vis:30s-2m:1-5m')
  expect(visibilityFaultToken(119_999, 141_000, false)).toBe('vis:30s-2m:1-5m')
  expect(visibilityFaultToken(120_000, 600_000, false)).toBe('vis:2-10m:5-30m')
  expect(visibilityFaultToken(599_999, 600_000, false)).toBe('vis:2-10m:5-30m')
  expect(visibilityFaultToken(600_000, 2_000_000, false)).toBe('vis:10m+:30m+')
  // Clock skew clamped
  expect(visibilityFaultToken(-500, -100, false)).toBe('vis:0-5s:0-10s')

  // Case 1: never hidden -> vis:none recorded once; ordinary hidden/visible without pagehide stays silent
  let t1 = 1_000
  const s1 = memStorage()
  const n1 = createFaultNotes(() => s1, () => t1)
  n1.queueFailed()
  t1 = 5_000
  n1.hidden()
  t1 = 25_000
  n1.visible()
  n1.queueFailed() // ignored: already recorded once in this load
  expect(n1.take()).toEqual({ 'vis:none': { count: 1, first: 1_000, last: 1_000 } })

  // Case 2: hidden 141s, visible, then queue fails 50s later (owner's phone timeline); no pagehide
  let t2 = 10_000
  const s2 = memStorage()
  const n2 = createFaultNotes(() => s2, () => t2)
  n2.hidden()
  t2 += 141_000
  n2.visible()
  expect(s2.data.has(FAULT_NOTE_KEY), 'ordinary visibility cycle writes nothing to sessionStorage').toBe(false)
  t2 += 50_000
  n2.note('sdk:unhandled:idb')
  n2.queueFailed()
  n2.note('dlg:queue')
  t2 += 1_000
  n2.note('sdk:assert:b815')
  n2.queueFailed() // no second vis token
  const rec2 = n2.take()
  expect(Object.keys(rec2).sort()).toEqual(['dlg:queue', 'sdk:assert:b815', 'sdk:unhandled:idb', 'vis:30s-2m:1-5m'])
  const line2 = formatFaultNotes(rec2, t2 + 10_000)!
  expect(line2).toBe(
    'app: prior faults: dlg:queue x1 (11s), sdk:unhandled:idb x1 (11s), sdk:assert:b815 x1 (10s), vis:30s-2m:1-5m x1 (11s)'
  )
  expect(line2.length).toBeLessThanOrEqual(200)

  // Case 3: currently hidden when queue fails
  let t3 = 1_000
  const s3 = memStorage()
  const n3 = createFaultNotes(() => s3, () => t3)
  n3.hidden()
  t3 += 120_000
  n3.queueFailed()
  expect(n3.take()).toEqual({ 'vis:hidden:1-5m': { count: 1, first: 121_000, last: 121_000 } })

  // Case 4: initially hidden at load -> becomes visible after 15s -> fails 3s later
  let t4 = 1_000
  const s4 = memStorage()
  const n4 = createFaultNotes(() => s4, () => t4, true)
  t4 += 15_000
  n4.visible()
  t4 += 3_000
  n4.queueFailed()
  expect(n4.take()).toEqual({ 'vis:0-5s:10-60s': { count: 1, first: 19_000, last: 19_000 } })

  // Case 5: readback validation accepts only closed-vocabulary tokens and bounds raw size
  const s5 = memStorage()
  const e = { count: 1, first: 1_000, last: 1_000 }
  s5.setItem(
    FAULT_NOTE_KEY,
    JSON.stringify({
      'dlg:queue': e,
      'sdk:unhandled:idb': e,
      'sdk:unhandled:UnknownError': e,
      'vis:none': e,
      'vis:30s-2m:1-5m': e,
      'vis:hidden:5-30m': e,
      // Rejected tokens:
      'sdk:unhandled:Error': e,
      'sdk:unhandled:CustomError': e,
      'sdk:unhandled:b815': e,
      'dlg:save-new:TypeError': e,
      'dlg:save-new:idb': e,
      'sdk:assert:TypeError': e,
      'sdk:assert:idb': e,
      'vis:bad:1-5m': e,
      'vis:0-5s:bad': e,
      'vis:none:0-10s': e,
      'vis:0-5s:1-5m:extra': e,
    })
  )
  const n5 = createFaultNotes(() => s5, () => 2_000)
  expect(Object.keys(n5.take()).sort()).toEqual([
    'dlg:queue',
    'sdk:unhandled:UnknownError',
    'sdk:unhandled:idb',
    'vis:30s-2m:1-5m',
    'vis:hidden:5-30m',
    'vis:none',
  ])

  // Oversized tampered value is dropped and removed
  s5.setItem(FAULT_NOTE_KEY, 'x'.repeat(10_000))
  expect(n5.take()).toEqual({})
  expect(s5.data.has(FAULT_NOTE_KEY)).toBe(false)

  // Summary line ranking: dialogs first, fatal lines next, vis next, other tokens last; fits 200 chars
  const lineFull = formatFaultNotes(
    {
      pagehide: { count: 1, first: 96_000, last: 96_000 },
      'sdk:other': { count: 1, first: 10_000, last: 10_000 },
      'vis:30s-2m:1-5m': { count: 1, first: 10_000, last: 10_000 },
      'sdk:assert:b815': { count: 226, first: 11_000, last: 96_000 },
      'sdk:unhandled:idb': { count: 1, first: 10_000, last: 10_000 },
      'dlg:save-new:other': { count: 1, first: 90_000, last: 90_000 },
      'dlg:queue': { count: 1, first: 10_000, last: 10_000 },
    },
    100_000
  )!
  expect(lineFull).toBe(
    'app: prior faults: dlg:queue x1 (90s), dlg:save-new:other x1 (10s), sdk:unhandled:idb x1 (90s), sdk:assert:b815 x226 (89s..4s), vis:30s-2m:1-5m x1 (90s), sdk:other x1 (90s), pagehide x1 (4s)'
  )
  expect(lineFull.length).toBeLessThanOrEqual(200)
})

test('sdk:unhandled:null-target matches Chromium/WebKit fatal first lines, rejects near misses, preserves IDB/code precedence, warns, and leaks nothing', () => {
  const FS_LOG = '@firebase/firestore'
  const uHead = 'Firestore (12.18.0): INTERNAL UNHANDLED ERROR: '
  const aHead = 'Firestore (12.18.0): FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: '
  const chromiumFirst = "TypeError: Cannot read properties of null (reading 'isCorePipeline')"
  const chromiumStack = `${chromiumFirst}\n    at targetIsPipelineTarget (https://mind.page/secret-item/app.js:1:2)\n    at IndexedDbTargetCache.getTargetData (https://mind.page/app.js:3:4)`
  const webkitStack = (ident: string) =>
    `null is not an object (evaluating '${ident}.isCorePipeline')\ntargetIsPipelineTarget@https://mind.page/secret-item/app.js:1:2`

  // 1. Positives: Chromium (overrides IndexedDbTargetCache in stack) and WebKit (any JS identifier, with/without stack, LF/CRLF)
  expect(sdkFaultToken(`${uHead} ${chromiumStack}`, [uHead, chromiumStack], FS_LOG)).toBe('sdk:unhandled:null-target')
  expect(sdkFaultToken(`${uHead} ${chromiumFirst}`, [uHead, chromiumFirst], FS_LOG)).toBe('sdk:unhandled:null-target')
  expect(
    sdkFaultToken(
      `${uHead} ${chromiumFirst}\r\n    at IndexedDbTargetCache.get`,
      [uHead, `${chromiumFirst}\r\n    at IndexedDbTargetCache.get`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:null-target')
  for (const ident of ['a', 'e', 'target', '_t1', '$x', '$', '_', 'α1']) {
    const detail = webkitStack(ident)
    expect(sdkFaultToken(`${uHead} ${detail}`, [uHead, detail], FS_LOG), `WebKit identifier ${ident}`).toBe(
      'sdk:unhandled:null-target'
    )
  }
  expect(
    sdkFaultToken(
      `${uHead} null is not an object (evaluating 't.isCorePipeline')`,
      [uHead, "null is not an object (evaluating 't.isCorePipeline')"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:null-target')
  expect(
    sdkFaultToken(
      `${uHead} ${webkitStack('n')}\nIndexedDbTargetCache@https://mind.page/app.js:9:1`,
      [uHead, `${webkitStack('n')}\nIndexedDbTargetCache@https://mind.page/app.js:9:1`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:null-target')

  // 2. Firestore code precedence preserved ahead of null-target
  expect(
    sdkFaultToken(
      `${uHead} ${chromiumStack} [code=unavailable]`,
      [uHead, `${chromiumStack}\n[code=unavailable]`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:unavailable')
  expect(
    sdkFaultToken(`${uHead} ${webkitStack('a')}`, [uHead, webkitStack('a'), { code: 'internal' }], FS_LOG)
  ).toBe('sdk:unhandled:internal')
  expect(
    sdkFaultToken(
      `${uHead} ${webkitStack('a')} (firestore/aborted)`,
      [uHead, `${webkitStack('a')}\n(firestore/aborted)`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:aborted')

  // 3. Near misses in payloads: wrong logger, non-exact header, non-string args[1], wrong arg slot, extra text / invalid identifier
  expect(sdkFaultToken(`${uHead} ${chromiumStack}`, [uHead, chromiumStack], '@firebase/app')).toBe('sdk:unhandled:idb')
  expect(sdkFaultToken(`${uHead} ${chromiumFirst}`, [uHead, chromiumFirst])).toBe('sdk:unhandled:TypeError')
  expect(sdkFaultToken(`${uHead} ${webkitStack('a')}`, [uHead, webkitStack('a')], '@firebase/app')).toBe(
    'sdk:unhandled:other'
  )
  expect(
    sdkFaultToken(
      `Firestore (12.18.0): SharedClientState {"note":"INTERNAL UNHANDLED ERROR: ${chromiumFirst}"}`,
      ['Firestore (12.18.0): SharedClientState', `{"note":"INTERNAL UNHANDLED ERROR: ${chromiumFirst}"}`],
      FS_LOG
    )
  ).toBe('sdk:other')
  expect(
    sdkFaultToken(
      `Firestore (12.18.0): SharedClientState {"note":"${webkitStack('a')}"}`,
      ['Firestore (12.18.0): SharedClientState', `{"note":"${webkitStack('a')}"}`],
      FS_LOG
    )
  ).toBe('sdk:other')
  expect(
    sdkFaultToken(`${uHead}extra ${chromiumFirst}`, [`${uHead}extra`, chromiumFirst], FS_LOG)
  ).toBe('sdk:other')
  expect(
    sdkFaultToken(`${uHead} ${chromiumFirst}`, [uHead, new TypeError("Cannot read properties of null (reading 'isCorePipeline')")], FS_LOG)
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(
      `${uHead} ${webkitStack('a')}`,
      [uHead, { name: 'TypeError', message: "null is not an object (evaluating 'a.isCorePipeline')" }],
      FS_LOG
    )
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(`${uHead} note ${chromiumFirst}`, [uHead, 'note', chromiumFirst], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} prefix ${chromiumFirst}`, [uHead, `prefix ${chromiumFirst}`], FS_LOG)
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(`${uHead} ${chromiumFirst} extra`, [uHead, `${chromiumFirst} extra`], FS_LOG)
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(
      `${uHead} TypeError: Cannot read properties of undefined (reading 'isCorePipeline')`,
      [uHead, "TypeError: Cannot read properties of undefined (reading 'isCorePipeline')"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(
      `${uHead} TypeError: Cannot read properties of null (reading 'otherProp')`,
      [uHead, "TypeError: Cannot read properties of null (reading 'otherProp')"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(
      `${uHead} TypeError: null is not an object (evaluating 'a.isCorePipeline')`,
      [uHead, "TypeError: null is not an object (evaluating 'a.isCorePipeline')"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(
      `${uHead} null is not an object (evaluating 'a.isCorePipeline') extra`,
      [uHead, "null is not an object (evaluating 'a.isCorePipeline') extra"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:other')
  for (const badIdent of ['', '1a', 'a.b', 'a b', 'a()', "a'"]) {
    const detail = `null is not an object (evaluating '${badIdent}.isCorePipeline')`
    expect(sdkFaultToken(`${uHead} ${detail}`, [uHead, detail], FS_LOG), `invalid identifier ${badIdent}`).toBe(
      'sdk:unhandled:other'
    )
  }
  expect(
    sdkFaultToken(
      `${uHead} null is not an object (evaluating 'a.otherProp')`,
      [uHead, "null is not an object (evaluating 'a.otherProp')"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:other')

  // 4. Near misses in assertions
  expect(
    sdkFaultToken('x', [`${aHead}${chromiumFirst} (ID: b815)`], FS_LOG)
  ).toBe('sdk:assert:b815')
  expect(
    sdkFaultToken('x', [`${aHead}Unexpected state (ID: ca9)`, chromiumFirst], FS_LOG)
  ).toBe('sdk:assert:other')
  expect(
    sdkFaultToken(`FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: ${webkitStack('a')}`)
  ).toBe('sdk:assert:other')

  // 5. Near misses in stacks (matching wording only after the first line)
  expect(
    sdkFaultToken(
      `${uHead} Error: wrapper\n${chromiumStack}`,
      [uHead, `Error: wrapper\n${chromiumStack}`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')
  expect(
    sdkFaultToken(
      `${uHead} Error: wrapper\n${chromiumFirst}`,
      [uHead, `Error: wrapper\n${chromiumFirst}`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:other')
  expect(
    sdkFaultToken(
      `${uHead} TypeError: other\n${webkitStack('a')}`,
      [uHead, `TypeError: other\n${webkitStack('a')}`],
      FS_LOG
    )
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(`${uHead} \n${chromiumFirst}`, [uHead, `\n${chromiumFirst}`], FS_LOG)
  ).toBe('sdk:unhandled:TypeError')
  expect(
    sdkFaultToken(`${uHead} \n${webkitStack('a')}`, [uHead, `\n${webkitStack('a')}`], FS_LOG)
  ).toBe('sdk:unhandled:other')

  // 6. Genuine IDB errors stay sdk:unhandled:idb
  expect(
    sdkFaultToken(
      `${uHead} IndexedDbTransactionError: failed\n    at IndexedDbTargetCache.get`,
      [uHead, 'IndexedDbTransactionError: failed\n    at IndexedDbTargetCache.get'],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')
  expect(
    sdkFaultToken(
      `${uHead} UnknownError: Connection to Indexed Database server lost`,
      [uHead, 'UnknownError: Connection to Indexed Database server lost'],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')
  expect(
    sdkFaultToken(
      `${uHead} TypeError: Cannot read properties of null (reading 'transaction')\n    at IndexedDbPersistence.start`,
      [uHead, "TypeError: Cannot read properties of null (reading 'transaction')\n    at IndexedDbPersistence.start"],
      FS_LOG
    )
  ).toBe('sdk:unhandled:idb')

  // 7. Warning classification (isQueueFailureToken) and closed-vocabulary readback (isTok)
  expect(isQueueFailureToken('sdk:unhandled:null-target')).toBe(true)
  expect(
    isQueueFailureToken(
      sdkFaultToken(
        `Firestore (12.18.0): SharedClientState {"note":"INTERNAL UNHANDLED ERROR: ${chromiumFirst}"}`,
        ['Firestore (12.18.0): SharedClientState', `{"note":"INTERNAL UNHANDLED ERROR: ${chromiumFirst}"}`],
        FS_LOG
      )
    )
  ).toBe(false)
  const sTok = memStorage()
  const e = { count: 1, first: 1_000, last: 1_000 }
  sTok.setItem(
    FAULT_NOTE_KEY,
    JSON.stringify({
      'sdk:unhandled:null-target': e,
      'null-target': e,
      'dlg:save-new:null-target': e,
      'dlg:save-hidden:null-target': e,
      'dlg:rejection:null-target': e,
      'sdk:assert:null-target': e,
      'sdk:lease:null-target': e,
      'sdk:idb:null-target': e,
      'sdk:other:null-target': e,
    })
  )
  expect(Object.keys(createFaultNotes(() => sTok, () => 2_000).take())).toEqual(['sdk:unhandled:null-target'])

  // 8. Round trip through storage and summary formatting leaks no input text
  let t = 1_000
  const sRt = memStorage()
  const notes = createFaultNotes(() => sRt, () => t)
  const tok1 = sdkFaultToken(`${uHead} ${chromiumStack}`, [uHead, chromiumStack], FS_LOG)
  notes.note(tok1)
  t = 2_000
  const wkSecret = webkitStack('secretTargetVar')
  const tok2 = sdkFaultToken(`${uHead} ${wkSecret}`, [uHead, wkSecret], FS_LOG)
  notes.note(tok2)
  const rawStored = sRt.data.get(FAULT_NOTE_KEY)!
  expect(rawStored).toBe('{"sdk:unhandled:null-target":{"count":2,"first":1000,"last":2000}}')
  const rec = notes.take()
  const summary = formatFaultNotes(rec, 5_000)!
  expect(summary).toBe('app: prior faults: sdk:unhandled:null-target x2 (4s..3s)')
  for (const leak of ['isCorePipeline', 'secretTargetVar', 'IndexedDbTargetCache', 'secret-item', 'Cannot read', 'evaluating']) {
    expect(rawStored).not.toContain(leak)
    expect(summary).not.toContain(leak)
  }
})

test('dlg:listener is accepted only as a bare token, ranks with dialogs, is not a queue failure, and stores no error text', () => {
  expect(isQueueFailureToken('dlg:listener')).toBe(false)

  // Only the bare token is valid in its place; prefixed, suffixed, and cross-category forms are rejected
  const s = memStorage()
  const e = { count: 1, first: 1_000, last: 1_000 }
  s.setItem(
    FAULT_NOTE_KEY,
    JSON.stringify({
      'dlg:listener': e,
      listener: e,
      'dlg:listener:other': e,
      'dlg:listener:internal': e,
      'dlg:listener:items': e,
      'dlg:listener:instances': e,
      'dlg:save-new:listener': e,
      'dlg:save-hidden:listener': e,
      'dlg:rejection:listener': e,
      'sdk:listener': e,
      'sdk:unhandled:listener': e,
      'sdk:assert:listener': e,
      'sdk:other:listener': e,
    })
  )
  expect(Object.keys(createFaultNotes(() => s, () => 2_000).take())).toEqual(['dlg:listener'])

  // Round-trip through note()/take()/formatFaultNotes(): bare token only, ranked ahead of SDK lines and pagehide
  let t = 10_000
  const s2 = memStorage()
  const notes = createFaultNotes(() => s2, () => t)
  notes.note('sdk:other:internal')
  t = 12_000
  notes.note('dlg:listener')
  notes.note('dlg:listener:internal') // dropped: not in vocabulary
  notes.note('dlg:listener:Error: secret stack') // dropped: not in vocabulary
  const raw = s2.data.get(FAULT_NOTE_KEY)!
  expect(raw).toBe('{"sdk:other:internal":{"count":1,"first":10000,"last":10000},"dlg:listener":{"count":1,"first":12000,"last":12000}}')
  const rec = notes.take()
  const summary = formatFaultNotes(rec, 20_000)!
  expect(summary).toBe('app: prior faults: dlg:listener x1 (8s), sdk:other:internal x1 (10s)')
  expect(summary.length).toBeLessThanOrEqual(200)
})

const FS_LOG = '@firebase/firestore'
const U_HEAD = 'Firestore (12.18.0): INTERNAL UNHANDLED ERROR: '
const fsUnhandled = (detail: unknown, queueErrorName?: string | null) =>
  sdkFaultTokens(typeof detail === 'string' ? `${U_HEAD} ${detail}` : U_HEAD, [U_HEAD, detail], FS_LOG, queueErrorName)

const recordOne = (detail: unknown, queueErrorName?: string | null) => {
  let t = 10_000
  const s = memStorage()
  const notes = createFaultNotes(() => s, () => t)
  for (const tok of fsUnhandled(detail, queueErrorName)) notes.note(tok)
  notes.note('dlg:queue')
  t = 11_000
  notes.note('sdk:assert:b815')
  notes.queueFailed()
  const raw = s.data.get(FAULT_NOTE_KEY)!
  const parsed = notes.take()
  const line = formatFaultNotes(parsed, 100_000)!
  return { raw, parsed, line }
}

test('sdkFaultTokens classifies Firestore unhandled shapes and isCorePipeline chains across Chromium and WebKit while preserving unchanged words', () => {
  // Real engine first lines observed in Playwright WebKit (JSC) and Playwright Chromium (V8):
  const shapeTable: Array<{ label: string; expected: string[]; lines: string[]; suffix?: string }> = [
    {
      label: 'WebKit null-core (member chains ending in .isCorePipeline; precedes bare null)',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:null-core'],
      suffix: '\nfn@https://mind.page/app.js:1:2',
      lines: [
        "null is not an object (evaluating 'a.b.isCorePipeline')",
        "null is not an object (evaluating 'o.a.b.isCorePipeline')",
        "null is not an object (evaluating 'this._t.targetData.isCorePipeline')",
        "null is not an object (evaluating '$a._b.α1.isCorePipeline')",
      ],
    },
    {
      label: 'WebKit undef-core (single ident or member chain ending in .isCorePipeline; precedes bare undef)',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:undef-core'],
      suffix: '\nfn@https://mind.page/app.js:1:2',
      lines: [
        "undefined is not an object (evaluating 'a.isCorePipeline')",
        "undefined is not an object (evaluating 'a.b.isCorePipeline')",
        "undefined is not an object (evaluating 'this._t.isCorePipeline')",
        "undefined is not an object (evaluating '$a._b.α1.isCorePipeline')",
      ],
    },
    {
      label: 'Chromium undef-core (reading isCorePipeline on undefined; precedes bare undef)',
      expected: ['sdk:unhandled:TypeError', 'sdk:unhandled:undef-core'],
      suffix: '\n    at fn (https://mind.page/app.js:1:2)',
      lines: ["TypeError: Cannot read properties of undefined (reading 'isCorePipeline')"],
    },
    {
      label: 'WebKit null (member access other than isCorePipeline chain, plus non-plain-chain near misses)',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:null'],
      suffix: '\nfn@https://mind.page/app.js:1:2',
      lines: [
        "null is not an object (evaluating 'a.foo')",
        "null is not an object (evaluating 'a[\'bar\']')",
        "null is not an object (evaluating 'o.a.foo')",
        "null is not an object (evaluating 'a.foo = 1')",
        "null is not an object (evaluating 'v of x')",
        "null is not an object (evaluating 'Object.keys(null)')",
        "null is not an object (evaluating 'a.b.otherProp')",
        "null is not an object (evaluating 'a().isCorePipeline')",
        "null is not an object (evaluating 'a[0].isCorePipeline')",
        "null is not an object (evaluating 'a..isCorePipeline')",
        "null is not an object (evaluating '1a.isCorePipeline')",
        "null is not an object (evaluating 'a.1b.isCorePipeline')",
        "null is not an object (evaluating '.isCorePipeline')",
        "null is not an object (evaluating 'a.isCorePipeline = 1')",
        "null is not an object (evaluating 'a.b.isCorePipeline.foo')",
      ],
    },
    {
      label: 'Chromium null (read/set properties of null other than reading isCorePipeline)',
      expected: ['sdk:unhandled:TypeError', 'sdk:unhandled:null'],
      suffix: '\n    at fn (https://mind.page/app.js:1:2)',
      lines: [
        "TypeError: Cannot read properties of null (reading 'foo')",
        "TypeError: Cannot read properties of null (reading '')",
        "TypeError: Cannot set properties of null (setting 'foo')",
        "TypeError: Cannot set properties of null (setting 'isCorePipeline')",
      ],
    },
    {
      label: 'WebKit undef (member access other than isCorePipeline chain, plus non-plain-chain near misses)',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:undef'],
      suffix: '\nfn@https://mind.page/app.js:1:2',
      lines: [
        "undefined is not an object (evaluating 'a.foo')",
        "undefined is not an object (evaluating 'a[\'bar\']')",
        "undefined is not an object (evaluating 'o.a.foo')",
        "undefined is not an object (evaluating 'a.foo = 1')",
        "undefined is not an object (evaluating 'a().isCorePipeline')",
        "undefined is not an object (evaluating 'a[0].isCorePipeline')",
        "undefined is not an object (evaluating 'a.isCorePipeline = 1')",
        "undefined is not an object (evaluating 'a.b.isCorePipeline.foo')",
      ],
    },
    {
      label: 'Chromium undef (read/set properties of undefined other than reading isCorePipeline)',
      expected: ['sdk:unhandled:TypeError', 'sdk:unhandled:undef'],
      suffix: '\n    at fn (https://mind.page/app.js:1:2)',
      lines: [
        "TypeError: Cannot read properties of undefined (reading 'foo')",
        "TypeError: Cannot read properties of undefined (reading '')",
        "TypeError: Cannot set properties of undefined (setting 'foo')",
        "TypeError: Cannot set properties of undefined (setting 'isCorePipeline')",
      ],
    },
    {
      label: 'WebKit notfn',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:notfn'],
      suffix: '\nfn@https://mind.page/app.js:1:2',
      lines: [
        "f is not a function. (In 'f()', 'f' is undefined)",
        "o.foo is not a function. (In 'o.foo()', 'o.foo' is null)",
        "o.foo is not a function. (In 'o.foo()', 'o.foo' is an instance of Object)",
        "o[k] is not a function. (In 'o[k]()', 'o[k]' is 1)",
        "o.fn() is not a function. (In 'o.fn()()', 'o.fn()' is null)",
        `('Error: x') is not a function. (In '('Error: x')()', '('Error: x')' is "Error: x")`,
        'null is not a function',
        'undefined is not a function',
      ],
    },
    {
      label: 'Chromium notfn',
      expected: ['sdk:unhandled:TypeError', 'sdk:unhandled:notfn'],
      suffix: '\n    at fn (https://mind.page/app.js:1:2)',
      lines: [
        'TypeError: f is not a function',
        'TypeError: o.foo is not a function',
        'TypeError: null is not a function',
        'TypeError: o[k] is not a function',
        'TypeError: o.fn(...) is not a function',
        'TypeError: object null is not a function',
        'TypeError: number 123 is not a function',
      ],
    },
    {
      label: 'str (non-empty strings of none of the shapes)',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:str'],
      suffix: '\n    at fn',
      lines: [
        'Error: something went wrong',
        'Error: foo is not a function',
        'CustomError: bar is not a function',
        "Can't find variable: x",
        'Array length must be a positive integer of safe magnitude.',
        'Connection closed',
        'The connection is closing.',
        "Cannot destructure property 'x' from null or undefined value",
        "null is not an object (evaluating 'a.foo') extra",
        "null is not an object (evaluating '')",
        '  f is not a function',
        '   ',
        "Error: wrapper\nnull is not an object (evaluating 'a.b.isCorePipeline')",
      ],
    },
    {
      label: 'empty (empty first line across all JS line terminators)',
      expected: ['sdk:unhandled:other', 'sdk:unhandled:empty'],
      lines: ['', '\nfn@app.js:1:2', '\r\nfn@app.js:1:2', '\rfn@app.js:1:2', '\u2028fn@app.js:1:2', '\u2029fn@app.js:1:2'],
    },
    {
      label: 'unchanged null-target (Chromium null reading isCorePipeline, WebKit single-ident null)',
      expected: ['sdk:unhandled:null-target'],
      lines: [
        "TypeError: Cannot read properties of null (reading 'isCorePipeline')",
        "null is not an object (evaluating 't.isCorePipeline')",
      ],
    },
    {
      label: 'unchanged idb',
      expected: ['sdk:unhandled:idb'],
      lines: [
        "TypeError: Cannot read properties of null (reading 'transaction')\n    at IndexedDbPersistence.start",
        "null is not an object (evaluating 'a.b.isCorePipeline')\nIndexedDbTargetCache@https://mind.page/app.js:9:1",
      ],
    },
    {
      label: 'unchanged Firestore code',
      expected: ['sdk:unhandled:unavailable'],
      lines: ["null is not an object (evaluating 'a.b.isCorePipeline')\n[code=unavailable]"],
    },
    {
      label: 'unchanged non-TypeError standard error name',
      expected: ['sdk:unhandled:RangeError'],
      lines: ['RangeError: Invalid array length'],
    },
    {
      label: 'unchanged TypeError without closer shape',
      expected: ['sdk:unhandled:TypeError'],
      lines: [
        'TypeError: bad state',
        "TypeError: Cannot destructure property 'x' of 'null' as it is null.",
        "TypeError: Cannot read properties of null (reading 'foo') extra",
        'TypeError:  is not a function',
        "TypeError: null is not an object (evaluating 'a.foo')",
        "TypeError: wrapper\nTypeError: Cannot read properties of undefined (reading 'isCorePipeline')",
      ],
    },
  ]

  for (const row of shapeTable) {
    for (const line of row.lines) {
      const detail = row.suffix ? `${line}${row.suffix}` : line
      expect(fsUnhandled(detail), `${row.label}: ${line}`).toEqual(row.expected)
    }
  }

  // First-line extraction handles all four JS line terminators (LF, CRLF, CR, LS, PS)
  for (const sep of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
    expect(fsUnhandled(`null is not an object (evaluating 'a.b.isCorePipeline')${sep}fn@app.js:1:2`)).toEqual([
      'sdk:unhandled:other',
      'sdk:unhandled:null-core',
    ])
  }

  // Non-string details -> nonstr (for other) or unchanged TypeError; hostile objects never throw
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('SECRET_PROXY')
      },
    }
  )
  expect(sdkFaultTokens(U_HEAD, [U_HEAD], FS_LOG)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:nonstr'])
  for (const d of [undefined, null, 42, { foo: 1 }, new Error('secret'), Symbol('secret'), Object.create(null), throwingProxy]) {
    expect(fsUnhandled(d)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:nonstr'])
  }
  expect(fsUnhandled(new TypeError("Cannot read properties of undefined (reading 'isCorePipeline')"))).toEqual([
    'sdk:unhandled:TypeError',
  ])

  // Wrong logger, non-exact header, or header-looking text inside a payload argument keep exact existing behavior
  const wk = "null is not an object (evaluating 'a.b.isCorePipeline')"
  expect(sdkFaultTokens(`${U_HEAD} ${wk}`, [U_HEAD, wk], '@firebase/app')).toEqual(['sdk:unhandled:other'])
  expect(sdkFaultTokens(`${U_HEAD} ${wk}`, [U_HEAD, wk])).toEqual(['sdk:unhandled:other'])
  expect(sdkFaultTokens(`${U_HEAD}extra ${wk}`, [`${U_HEAD}extra`, wk], FS_LOG)).toEqual(['sdk:other'])
  const payloadQuoted = sdkFaultTokens(
    `Firestore (12.18.0): SharedClientState {"note":"${U_HEAD}${wk}"}`,
    ['Firestore (12.18.0): SharedClientState', `{"note":"${U_HEAD}${wk}"}`],
    FS_LOG
  )
  expect(payloadQuoted).toEqual(['sdk:other'])
  expect(payloadQuoted.some(isQueueFailureToken)).toBe(false)
  expect(sdkFaultTokens(`note ${U_HEAD} ${wk}`, ['note', U_HEAD, wk], FS_LOG)).toEqual(['sdk:other'])
})

test('isTok accepts only the closed bare shape classes and rejects injected hash suffixes and malformed tokens; isQueueFailureToken matches all new tokens', () => {
  const validBare = [
    'sdk:unhandled:null-core',
    'sdk:unhandled:undef-core',
    'sdk:unhandled:null',
    'sdk:unhandled:undef',
    'sdk:unhandled:notfn',
    'sdk:unhandled:str',
    'sdk:unhandled:empty',
    'sdk:unhandled:nonstr',
    'sdk:unhandled:excl-access',
    'sdk:unhandled:n-unknown',
    'sdk:unhandled:n-abort',
    'sdk:unhandled:n-quota',
    'sdk:unhandled:n-constraint',
    'sdk:unhandled:n-state',
    'sdk:unhandled:n-inactive',
    'sdk:unhandled:n-security',
    'sdk:unhandled:n-type',
    'sdk:unhandled:n-syntax',
    'sdk:unhandled:n-firebase',
    'sdk:unhandled:n-error',
  ]
  for (const tok of validBare) expect(isQueueFailureToken(tok), tok).toBe(true)

  const rejected = [
    // injected or legacy hash suffixes from first sitting must all be rejected
    'sdk:unhandled:null:0e4571c7',
    'sdk:unhandled:undef:deadbeef',
    'sdk:unhandled:notfn:00000000',
    'sdk:unhandled:str:2f843fb6',
    'sdk:unhandled:null-core:0123abcd',
    'sdk:unhandled:undef-core:0123abcd',
    'sdk:unhandled:empty:811c9dc5',
    'sdk:unhandled:nonstr:00000000',
    'sdk:unhandled:null:0123ABCD',
    'sdk:unhandled:null:0123abc',
    'sdk:unhandled:null:0123abcde',
    'sdk:unhandled:null:',
    'sdk:unhandled:null-0123abcd',
    'sdk:unhandled:0123abcd',
    'sdk:unhandled:null:0123abcd:extra',
    // unknown classes, prototype keys, and wrong prefixes
    'sdk:unhandled:foo',
    'sdk:unhandled:other:0123abcd',
    'sdk:unhandled:idb:0123abcd',
    'sdk:unhandled:null-target:0123abcd',
    'sdk:unhandled:TypeError:0123abcd',
    'sdk:unhandled:__proto__',
    'sdk:assert:null',
    'sdk:assert:null-core',
    'dlg:save-new:empty',
    'dlg:save-new:null-core',
    'sdk:other:str',
    'null-core',
    'undef-core',
    // removed client words from sitting one and unlisted/malformed name labels must be rejected
    'sdk:unhandled:lease-lost',
    'sdk:unhandled:assert',
    'sdk:unhandled:terminated',
    'sdk:unhandled:base64',
    'sdk:unhandled:key-mismatch',
    'sdk:unhandled:ts-range',
    'sdk:unhandled:bad-path',
    'sdk:unhandled:fb-err',
    'sdk:unhandled:n-custom',
    'sdk:unhandled:n-range',
    'sdk:unhandled:excl-access:0123abcd',
    'sdk:unhandled:n-unknown:foo',
    'sdk:assert:n-unknown',
    'dlg:save-new:excl-access',
    'sdk:other:n-error',
    'excl-access',
    'n-unknown',
  ]

  const e = { count: 1, first: 1_000, last: 1_000 }
  const sMixed = memStorage()
  sMixed.setItem(FAULT_NOTE_KEY, JSON.stringify(Object.fromEntries([...validBare, ...rejected].map(k => [k, e]))))
  const parsed = createFaultNotes(() => sMixed, () => 2_000).take()
  expect(Object.keys(parsed).sort()).toEqual([...validBare].sort())

  // Rejected / injected hash keys alone in storage parse to empty, are ignored by note(), and dropped by formatFaultNotes()
  const sInjected = memStorage()
  sInjected.setItem(FAULT_NOTE_KEY, JSON.stringify(Object.fromEntries(rejected.map(k => [k, e]))))
  expect(createFaultNotes(() => sInjected, () => 2_000).take()).toEqual({})

  const sNote = memStorage()
  const notes = createFaultNotes(() => sNote, () => 1_000)
  for (const tok of rejected) notes.note(tok)
  expect(sNote.data.has(FAULT_NOTE_KEY)).toBe(false)
  expect(formatFaultNotes(Object.fromEntries(rejected.map(k => [k, e])), 2_000)).toBeNull()
})

test('two distinct private details of the same shape produce identical stored keys and warnings, and markers never reach storage or log', () => {

  const markerA = 'SECRET_ACCOUNT_A_Q9X7'
  const markerB = 'SECRET_ACCOUNT_B_M4K2'
  const sameShapePairs: Array<[string, unknown, unknown]> = [
    [
      'null-core',
      `null is not an object (evaluating '${markerA}.t.isCorePipeline')\nfn@https://mind.page/${markerA}.js:1:2`,
      `null is not an object (evaluating '${markerB}.u.v.isCorePipeline')\nfn@https://mind.page/${markerB}.js:9:8`,
    ],
    [
      'undef-core WebKit',
      `undefined is not an object (evaluating '${markerA}.isCorePipeline')\nfn@https://mind.page/${markerA}.js:1:2`,
      `undefined is not an object (evaluating '${markerB}.t.isCorePipeline')\nfn@https://mind.page/${markerB}.js:9:8`,
    ],
    [
      'undef-core Chromium',
      `TypeError: Cannot read properties of undefined (reading 'isCorePipeline')\n    at ${markerA} (https://mind.page/a.js:1:2)`,
      `TypeError: Cannot read properties of undefined (reading 'isCorePipeline')\n    at ${markerB} (https://mind.page/b.js:9:8)`,
    ],
    [
      'null WebKit',
      `null is not an object (evaluating '${markerA}.propA')`,
      `null is not an object (evaluating '${markerB}.propB')`,
    ],
    [
      'null Chromium',
      `TypeError: Cannot read properties of null (reading '${markerA}')`,
      `TypeError: Cannot read properties of null (reading '${markerB}')`,
    ],
    [
      'undef WebKit',
      `undefined is not an object (evaluating '${markerA}.propA')`,
      `undefined is not an object (evaluating '${markerB}.propB')`,
    ],
    [
      'undef Chromium',
      `TypeError: Cannot read properties of undefined (reading '${markerA}')`,
      `TypeError: Cannot read properties of undefined (reading '${markerB}')`,
    ],
    [
      'notfn WebKit',
      `${markerA}.run is not a function. (In '${markerA}.run()', '${markerA}.run' is undefined)`,
      `${markerB}.exec is not a function. (In '${markerB}.exec()', '${markerB}.exec' is null)`,
    ],
    [
      'notfn Chromium',
      `TypeError: ${markerA}.run is not a function`,
      `TypeError: ${markerB}.exec is not a function`,
    ],
    ['str', `Error: private note ${markerA}`, `Error: completely different text ${markerB}`],
    ['empty', `\n${markerA}`, `\r\n${markerB}`],
    ['nonstr', new Error(markerA), new Error(markerB)],
  ]

  for (const [label, detailA, detailB] of sameShapePairs) {
    const a = recordOne(detailA)
    const b = recordOne(detailB)
    expect(a.raw, `${label}: stored JSON must be byte-identical`).toBe(b.raw)
    expect(a.line, `${label}: warning line must be byte-identical`).toBe(b.line)
    expect(a.line.length, `${label}: fits 200-char console bound`).toBeLessThanOrEqual(200)
    for (const leak of [markerA, markerB, 'SECRET', 'propA', 'propB', 'private note', 'evaluating', 'Cannot read', 'is not a function']) {
      expect(a.raw, `${label} raw leak ${leak}`).not.toContain(leak)
      expect(a.line, `${label} line leak ${leak}`).not.toContain(leak)
    }
    // No 8-hex suffix appears anywhere in the stored record or warning
    expect(a.raw, `${label} raw has no hash`).not.toMatch(/sdk:unhandled:[a-z-]+:[0-9a-f]{8}/)
    expect(a.line, `${label} line has no hash`).not.toMatch(/sdk:unhandled:[a-z-]+:[0-9a-f]{8}/)
  }
})

test('hostile long WebKit notfn first line finishes immediately under MAX_SHAPE_LINE_CHARS instead of timing out on backtracking', async () => {
  // Contrived incomplete WebKit notfn repeat: takes ~9s without MAX_SHAPE_LINE_CHARS guard.
  // Yield once so Playwright's 5s test timeout timer actually fires if the synchronous match blocked past 5s.
  const hostile = "f is not a function. (In 'f()', 'f' is x".repeat(260)
  expect(fsUnhandled(hostile)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])
  await new Promise(r => setTimeout(r, 0))
})

test('MAX_SHAPE_LINE_CHARS boundary skips shape matching past 256 chars while still classifying a short first line with a long stack', () => {
  expect(MAX_SHAPE_LINE_CHARS).toBe(256)

  // Exact boundary at MAX_SHAPE_LINE_CHARS (256): matched at 256, skipped at 257
  const wkPrefix = "null is not an object (evaluating '"
  const wkSuffix = "')"
  const pad256 = 'a'.repeat(MAX_SHAPE_LINE_CHARS - wkPrefix.length - wkSuffix.length)
  expect(fsUnhandled(`${wkPrefix}${pad256}${wkSuffix}`)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:null'])
  expect(fsUnhandled(`${wkPrefix}${pad256}a${wkSuffix}`)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])

  const crPrefix = "TypeError: Cannot read properties of null (reading '"
  const crSuffix = "')"
  const crPad256 = 'a'.repeat(MAX_SHAPE_LINE_CHARS - crPrefix.length - crSuffix.length)
  expect(fsUnhandled(`${crPrefix}${crPad256}${crSuffix}`)).toEqual(['sdk:unhandled:TypeError', 'sdk:unhandled:null'])
  expect(fsUnhandled(`${crPrefix}${crPad256}a${crSuffix}`)).toEqual(['sdk:unhandled:TypeError'])

  // A short first line followed by a long stack on line 2 still classifies normally
  const longStack = `null is not an object (evaluating 'a.b.isCorePipeline')\n${'f'.repeat(1000)}`
  expect(fsUnhandled(longStack)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:null-core'])
})

const EXCL_ACCESS_MSG =
  'Failed to obtain exclusive access to the persistence layer. To allow shared access, multi-tab synchronization has to be enabled in all tabs. If you are using `experimentalForceOwningTab:true`, make sure that only one tab has persistence enabled at any given time.'

test('excl-access and all 11 queue error-name words produce exact pairs, stored keys, warnings, and byte-identical private pairs', () => {
  const mA = 'SECRET_ACCOUNT_A_Q9X7'
  const mB = 'SECRET_ACCOUNT_B_M4K2'
  const pairs: Array<[string, string | null, string, string]> = [
    [
      'excl-access',
      'FirebaseError',
      `${EXCL_ACCESS_MSG}\n${mA}@https://mind.page/a.js:1:2`,
      `FirebaseError: ${EXCL_ACCESS_MSG}\n    at ${mB} (https://mind.page/b.js:9:8)`,
    ],
    ['n-unknown', 'UnknownError', `The connection is closing. ${mA}`, `Connection closed ${mB}`],
    ['n-abort', 'AbortError', `The operation was aborted. ${mA}`, `The transaction was aborted ${mB}`],
    ['n-quota', 'QuotaExceededError', `The quota has been exceeded. ${mA}`, `Quota exceeded ${mB}`],
    ['n-constraint', 'ConstraintError', `Key already exists in the object store ${mA}`, `Duplicate key ${mB}`],
    ['n-state', 'InvalidStateError', `The database connection is closing. ${mA}`, `State closed ${mB}`],
    ['n-inactive', 'TransactionInactiveError', `The transaction has finished. ${mA}`, `Inactive tx ${mB}`],
    ['n-security', 'SecurityError', `The operation is insecure. ${mA}`, `Access denied ${mB}`],
    ['n-type', 'TypeError', `Load failed ${mA}`, `Cannot destructure property '${mB}'`],
    ['n-syntax', 'SyntaxError', `JSON Parse error: ${mA}`, `Unexpected token ${mB}`],
    ['n-firebase', 'FirebaseError', `FirebaseError: custom detail ${mA}`, `Bare WebKit message ${mB}`],
    ['n-error', 'Error', `Error: custom failure ${mA}`, `Plain message ${mB}`],
  ]

  for (const [word, qName, detailA, detailB] of pairs) {
    const expectedKey = `sdk:unhandled:${word}`
    expect(fsUnhandled(detailA, qName), `${word} A pair`).toEqual(['sdk:unhandled:other', expectedKey])
    expect(fsUnhandled(detailB, qName), `${word} B pair`).toEqual(['sdk:unhandled:other', expectedKey])
    const a = recordOne(detailA, qName)
    const b = recordOne(detailB, qName)
    expect(a.parsed[expectedKey], `${word}: stored key present`).toBeDefined()
    expect(a.line, `${word}: warning includes exact count`).toContain(`${expectedKey} x1 (`)
    expect(a.raw, `${word}: stored JSON byte-identical`).toBe(b.raw)
    expect(a.line, `${word}: warning line byte-identical`).toBe(b.line)
    expect(a.line.length, `${word}: fits 200-char console bound`).toBeLessThanOrEqual(200)
    for (const leak of [mA, mB, 'SECRET', 'custom detail', 'Bare WebKit', 'custom failure']) {
      expect(a.raw, `${word} raw leak ${leak}`).not.toContain(leak)
      expect(a.line, `${word} line leak ${leak}`).not.toContain(leak)
    }
  }
})

test('exact excl-access boundaries, false matches staying str, old shape precedence, 256/257 guard, and real-record 200-char budgets', () => {
  // Exact 263/278-unit exclusive message matches at end or any of the four JS line terminators (even without queueErrorName)
  for (const base of [EXCL_ACCESS_MSG, `FirebaseError: ${EXCL_ACCESS_MSG}`]) {
    expect(fsUnhandled(base), 'excl-access exact end').toEqual(['sdk:unhandled:other', 'sdk:unhandled:excl-access'])
    for (const sep of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
      expect(fsUnhandled(`${base}${sep}fn@app.js:1:2`), `excl-access sep ${JSON.stringify(sep)}`).toEqual([
        'sdk:unhandled:other',
        'sdk:unhandled:excl-access',
      ])
    }
    // Suffix after the entire exclusive message is rejected (stays str without queueErrorName)
    expect(fsUnhandled(`${base} extra`), 'excl-access trailing suffix').toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])
    expect(fsUnhandled(`${base}.`), 'excl-access trailing dot').toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])
  }

  // Review false matches and removed Sitting-one templates all stay sdk:unhandled:str when no queueErrorName is supplied
  const stayStr = [
    'Failed to obtain exclusive access to the persistence layer. junk',
    'Failed to obtain exclusive access to the persistence layer.',
    'Timestamp seconds out of range: bananas',
    'Invalid segment (fine). Paths must not contain // in them.',
    'Error: FIRESTORE (9.9.9) INTERNAL ASSERTION FAILED: bogus without id',
    'The current tab is not in the required state to perform this operation. It might be necessary to refresh the browser tab.',
    'The client has already been terminated.',
    'Base64DecodeError: Invalid base64 string: x',
    'Tried to deserialize key from different project: a vs b',
    'FirebaseError: ',
    'FirebaseError: Connection failed.',
  ]
  for (const line of stayStr) {
    expect(fsUnhandled(`${line}\nfn@app.js:1:2`), `stay str: ${line}`).toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])
  }

  // Old shape / first-word precedence wins over queueErrorName
  expect(fsUnhandled("null is not an object (evaluating 'a.b.isCorePipeline')", 'TypeError')).toEqual([
    'sdk:unhandled:other',
    'sdk:unhandled:null-core',
  ])
  expect(fsUnhandled("undefined is not an object (evaluating 'a.foo')", 'TypeError')).toEqual([
    'sdk:unhandled:other',
    'sdk:unhandled:undef',
  ])
  expect(fsUnhandled('f is not a function', 'TypeError')).toEqual(['sdk:unhandled:other', 'sdk:unhandled:notfn'])
  expect(fsUnhandled('', 'UnknownError')).toEqual(['sdk:unhandled:other', 'sdk:unhandled:empty'])
  expect(fsUnhandled(new Error('x'), 'Error')).toEqual(['sdk:unhandled:other', 'sdk:unhandled:nonstr'])
  expect(fsUnhandled('Connection to Indexed Database server lost', 'UnknownError')).toEqual(['sdk:unhandled:idb'])
  expect(fsUnhandled("TypeError: Cannot read properties of null (reading 'isCorePipeline')", 'TypeError')).toEqual([
    'sdk:unhandled:null-target',
  ])
  expect(fsUnhandled('The connection is closing. [code=unavailable]', 'UnknownError')).toEqual([
    'sdk:unhandled:unavailable',
  ])
  expect(fsUnhandled('TypeError: bad state', 'TypeError')).toEqual(['sdk:unhandled:TypeError'])
  expect(sdkFaultTokens(`${U_HEAD} The connection is closing.`, [U_HEAD, 'The connection is closing.'], '@firebase/app', 'UnknownError')).toEqual([
    'sdk:unhandled:other',
  ])

  // 256/257 boundary: WebKit shape wins at 256; at 257 shape regex is skipped and queueErrorName refines str (or stays str)
  const wkPrefix = "null is not an object (evaluating '"
  const wkSuffix = "')"
  const pad256 = 'a'.repeat(MAX_SHAPE_LINE_CHARS - wkPrefix.length - wkSuffix.length)
  expect(fsUnhandled(`${wkPrefix}${pad256}${wkSuffix}`, 'TypeError')).toEqual(['sdk:unhandled:other', 'sdk:unhandled:null'])
  expect(fsUnhandled(`${wkPrefix}${pad256}a${wkSuffix}`, 'TypeError')).toEqual([
    'sdk:unhandled:other',
    'sdk:unhandled:n-type',
  ])
  expect(fsUnhandled(`${wkPrefix}${pad256}a${wkSuffix}`)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])

  // Unlisted or prototype queueErrorName falls back to str
  for (const badName of ['CustomSecretError', 'RangeError', '__proto__', 'constructor', 'toString', '']) {
    expect(fsUnhandled('The connection is closing.', badName), `unlisted ${badName}`).toEqual([
      'sdk:unhandled:other',
      'sdk:unhandled:str',
    ])
  }

  // Both 2026-12-22 real-use records stay within the 200-char console publication bound with the longest new words
  const rec0657 = (word: string): FaultRecord => ({
    'dlg:queue': { count: 1, first: 97_000, last: 97_000 },
    'sdk:unhandled:other': { count: 1, first: 97_000, last: 97_000 },
    [`sdk:unhandled:${word}`]: { count: 1, first: 97_000, last: 97_000 },
    'sdk:assert:b815': { count: 6, first: 97_000, last: 99_000 },
    'vis:hidden:0-10s': { count: 1, first: 97_000, last: 97_000 },
    'sdk:other': { count: 1, first: 97_000, last: 97_000 },
    pagehide: { count: 1, first: 99_000, last: 99_000 },
  })
  const rec0741 = (word: string): FaultRecord => ({
    'dlg:queue': { count: 1, first: 85_000, last: 85_000 },
    'sdk:unhandled:other': { count: 1, first: 85_000, last: 85_000 },
    [`sdk:unhandled:${word}`]: { count: 1, first: 85_000, last: 85_000 },
    'sdk:assert:b815': { count: 9, first: 86_000, last: 88_000 },
    'vis:hidden:0-10s': { count: 1, first: 85_000, last: 85_000 },
    pagehide: { count: 1, first: 88_000, last: 88_000 },
  })
  expect(formatFaultNotes(rec0657('str'), 100_000)!.length).toBe(184)
  expect(formatFaultNotes(rec0741('str'), 100_000)!.length).toBe(172)
  for (const w of ['n-unknown', 'n-constraint', 'excl-access']) {
    expect(formatFaultNotes(rec0657(w), 100_000)!.length, `06:57 ${w}`).toBeLessThanOrEqual(200)
    expect(formatFaultNotes(rec0741(w), 100_000)!.length, `07:41 ${w}`).toBeLessThanOrEqual(200)
  }
})

test('createQueueErrorNameReader reads once from the captured healthy queue and falls back on two queues, replacement, prior failure, throwing getters, and unknown names', () => {
  const fatalArgs = (detail = 'The connection is closing.') => [U_HEAD, detail]

  // 1. Healthy queue: non-fatal logs do not disarm; first fatal log reads name and disarms even for subsequent calls
  const q1: { jc: unknown } = { jc: null }
  const db1 = { _queue: q1 }
  const read1 = createQueueErrorNameReader(db1)
  expect(read1(['Firestore (12.18.0): AsyncQueue', 'Failed to persist write: x'], FS_LOG)).toBeNull()
  expect(read1(['Firestore (12.18.0): FIRESTORE (12.18.0) INTERNAL ASSERTION FAILED: x (ID: b815)'], FS_LOG)).toBeNull()
  expect(read1(fatalArgs(), '@firebase/app')).toBeNull()
  q1.jc = new DOMException('The connection is closing.', 'UnknownError')
  expect(read1(fatalArgs(), FS_LOG), 'first fatal read succeeds').toBe('UnknownError')
  expect(read1(fatalArgs(), FS_LOG), 'second fatal read disarmed (one-shot)').toBeNull()

  // 2. Disarms even when the first fatal error needs no refinement (e.g. idb), protecting against a later second-db error
  const qNoRef: { jc: unknown } = { jc: null }
  const readNoRef = createQueueErrorNameReader({ _queue: qNoRef })
  qNoRef.jc = new DOMException('Connection to Indexed Database server lost', 'UnknownError')
  const firstName = readNoRef(fatalArgs('Connection to Indexed Database server lost'), FS_LOG)
  expect(fsUnhandled('Connection to Indexed Database server lost', firstName)).toEqual(['sdk:unhandled:idb'])
  // Second database logs a nameless error later while qNoRef.jc still holds UnknownError -> must stay str
  const secondName = readNoRef(fatalArgs('The connection is closing.'), FS_LOG)
  expect(secondName, 'disarmed after first fatal even when unrefined').toBeNull()
  expect(fsUnhandled('The connection is closing.', secondName)).toEqual(['sdk:unhandled:other', 'sdk:unhandled:str'])

  // 3. Two queues: db2 fails first while db1._queue.jc is still null -> falls back and disarms before db1 fails
  const qDefault: { jc: unknown } = { jc: null }
  const qOther: { jc: unknown } = { jc: null }
  const readTwo = createQueueErrorNameReader({ _queue: qDefault })
  qOther.jc = new DOMException('The connection is closing.', 'AbortError')
  expect(readTwo(fatalArgs(), FS_LOG), 'second queue failing first yields null').toBeNull()
  qDefault.jc = new DOMException('The connection is closing.', 'UnknownError')
  expect(readTwo(fatalArgs(), FS_LOG), 'disarmed after ambiguous first fatal').toBeNull()

  // 4. Replaced queue (simulating db._terminate() rotating _queue): falls back even when new or old queue holds a failure
  const qOrig: { jc: unknown } = { jc: null }
  const dbRot: { _queue: { jc: unknown } } = { _queue: qOrig }
  const readRot = createQueueErrorNameReader(dbRot)
  const qNew: { jc: unknown } = { jc: new DOMException('The connection is closing.', 'UnknownError') }
  qOrig.jc = new DOMException('The connection is closing.', 'AbortError')
  dbRot._queue = qNew
  expect(readRot(fatalArgs(), FS_LOG), 'replaced queue falls back').toBeNull()

  // 5. Already-failed queue at setup: disarmed immediately
  const readAlready = createQueueErrorNameReader({
    _queue: { jc: new DOMException('pre-existing', 'UnknownError') },
  })
  expect(readAlready(fatalArgs(), FS_LOG), 'already-failed queue falls back').toBeNull()

  // 6. Missing / malformed fields and non-string / unlisted names all fall back safely
  for (const badDb of [null, undefined, {}, { _queue: null }, { _queue: {} }, { _queue: { jc: undefined } }]) {
    expect(createQueueErrorNameReader(badDb)(fatalArgs(), FS_LOG)).toBeNull()
  }
  for (const badFailure of ['raw string', 42, { name: 123 }, { name: 'CustomUnlistedError' }, { name: 'RangeError' }]) {
    const qBad: { jc: unknown } = { jc: null }
    const r = createQueueErrorNameReader({ _queue: qBad })
    qBad.jc = badFailure
    expect(r(fatalArgs(), FS_LOG), `bad failure ${JSON.stringify(badFailure)}`).toBeNull()
  }

  // 7. Throwing getters at every level (_queue at setup, _queue on log, jc at setup, jc on log, failure.name on log)
  const dbThrowSetup = Object.defineProperty({}, '_queue', {
    get() {
      throw new Error('boom _queue setup')
    },
  })
  expect(createQueueErrorNameReader(dbThrowSetup)(fatalArgs(), FS_LOG)).toBeNull()

  let queueReads = 0
  const qStable: { jc: unknown } = { jc: null }
  const dbThrowOnLog = Object.defineProperty({}, '_queue', {
    get() {
      if (++queueReads > 1) throw new Error('boom _queue log')
      return qStable
    },
  })
  const readThrowQueueLog = createQueueErrorNameReader(dbThrowOnLog)
  qStable.jc = new DOMException('x', 'UnknownError')
  expect(readThrowQueueLog(fatalArgs(), FS_LOG)).toBeNull()

  const qThrowSetup = Object.defineProperty({}, 'jc', {
    get() {
      throw new Error('boom jc setup')
    },
  })
  expect(createQueueErrorNameReader({ _queue: qThrowSetup })(fatalArgs(), FS_LOG)).toBeNull()

  let jcReads = 0
  const qThrowOnLog = Object.defineProperty({}, 'jc', {
    get() {
      if (++jcReads > 1) throw new Error('boom jc log')
      return null
    },
  })
  expect(createQueueErrorNameReader({ _queue: qThrowOnLog })(fatalArgs(), FS_LOG)).toBeNull()

  const qThrowName: { jc: unknown } = { jc: null }
  const readThrowName = createQueueErrorNameReader({ _queue: qThrowName })
  qThrowName.jc = Object.defineProperty({}, 'name', {
    get() {
      throw new Error('boom name')
    },
  })
  expect(readThrowName(fatalArgs(), FS_LOG)).toBeNull()
})

const UNKNOWN_REFINEMENT_WORDS = ['u-set', 'u-open', 'u-txop', 'u-empty', 'u-store', 'u-cursor'] as const

const readUnknownOnce = (failure: unknown, detail = 'neutral detail') => {
  const q: { jc: unknown } = { jc: null }
  const read = createQueueErrorNameReader({ _queue: q })
  q.jc = failure
  const label = read([U_HEAD, detail], FS_LOG)
  const toks = fsUnhandled(detail, label)
  return { label, toks }
}

test('UnknownError refinements replace n-unknown in place by closed set, native frame before message, and fallback', () => {
  const closedTable: Array<{ label: string; failure: unknown; detail?: string; expectedRead: string; expectedWord: string }> = [
    // 1. Native first stack frame (WebKit 27.2 verified)
    {
      label: 'u-set via setItem@[native code]',
      failure: { name: 'UnknownError', stack: 'setItem@[native code]\nwriteSeq@https://mind.page/a.js:1:2', message: 'The quota has been exceeded.' },
      expectedRead: 'u-set',
      expectedWord: 'u-set',
    },
    ...(['\r\n', '\r', '\u2028', '\u2029'] as const).map(sep => ({
      label: `u-set with line terminator ${JSON.stringify(sep)}`,
      failure: { name: 'UnknownError', stack: `setItem@[native code]${sep}caller@app.js:1:2`, message: 'any' },
      expectedRead: 'u-set',
      expectedWord: 'u-set',
    })),
    {
      label: 'u-open via open@[native code]',
      failure: { name: 'UnknownError', stack: 'open@[native code]\n@app.js:1:2', message: 'opaque' },
      expectedRead: 'u-open',
      expectedWord: 'u-open',
    },
    ...(
      ['objectStore', 'index', 'get', 'put', 'add', 'delete', 'getAll', 'openCursor', 'openKeyCursor', 'count', 'commit'] as const
    ).map(fn => ({
      label: `u-txop via ${fn}@[native code]`,
      failure: { name: 'UnknownError', stack: `${fn}@[native code]\n@app.js:1:2`, message: 'sync txop' },
      expectedRead: 'u-txop',
      expectedWord: 'u-txop',
    })),
    // 2. Priority order: native first stack frame beats message buckets (u-empty, u-store, and u-cursor)
    {
      label: 'priority: u-set beats u-empty',
      failure: { name: 'UnknownError', stack: 'setItem@[native code]\nwriteSeq@', message: '' },
      detail: 'setItem@[native code]\nwriteSeq@',
      expectedRead: 'u-set',
      expectedWord: 'u-set',
    },
    {
      label: 'priority: u-set beats u-store',
      failure: { name: 'UnknownError', stack: 'setItem@[native code]\nwriteSeq@', message: 'Unable to open database file on disk' },
      expectedRead: 'u-set',
      expectedWord: 'u-set',
    },
    {
      label: 'priority: u-open beats u-empty',
      failure: { name: 'UnknownError', stack: 'open@[native code]', message: '' },
      detail: 'open@[native code]',
      expectedRead: 'u-open',
      expectedWord: 'u-open',
    },
    {
      label: 'priority: u-open beats u-store',
      failure: { name: 'UnknownError', stack: 'open@[native code]', message: 'Unable to open database file on disk' },
      expectedRead: 'u-open',
      expectedWord: 'u-open',
    },
    {
      label: 'priority: u-txop beats u-empty',
      failure: { name: 'UnknownError', stack: 'put@[native code]', message: '' },
      detail: 'put@[native code]',
      expectedRead: 'u-txop',
      expectedWord: 'u-txop',
    },
    {
      label: 'priority: u-txop beats u-store',
      failure: { name: 'UnknownError', stack: 'put@[native code]', message: 'Unable to store record in object store' },
      expectedRead: 'u-txop',
      expectedWord: 'u-txop',
    },
    {
      label: 'priority: u-set beats u-cursor',
      failure: {
        name: 'UnknownError',
        stack: 'setItem@[native code]\nwriteSeq@',
        message: "Attempt to iterate a cursor that doesn't exist",
      },
      expectedRead: 'u-set',
      expectedWord: 'u-set',
    },
    {
      label: 'priority: u-open beats u-cursor',
      failure: {
        name: 'UnknownError',
        stack: 'open@[native code]',
        message: "Attempt to iterate a cursor that doesn't exist",
      },
      expectedRead: 'u-open',
      expectedWord: 'u-open',
    },
    {
      label: 'priority: u-txop beats u-cursor',
      failure: {
        name: 'UnknownError',
        stack: 'put@[native code]',
        message: "Attempt to iterate a cursor that doesn't exist",
      },
      expectedRead: 'u-txop',
      expectedWord: 'u-txop',
    },
    {
      label: 'priority: u-store beats u-cursor on synthetic overlap',
      failure: {
        name: 'UnknownError',
        stack: '@',
        message: "Attempt to iterate a cursor that doesn't exist: Unable to open database file on disk",
      },
      expectedRead: 'u-store',
      expectedWord: 'u-store',
    },
    // 3. u-empty (WebKit getMessageOrStack emits stack line when message === '')
    {
      label: 'u-empty WebKit DOMException frame detail',
      failure: { name: 'UnknownError', stack: 'DOMException@[native code]\n@', message: '' },
      detail: 'DOMException@[native code]',
      expectedRead: 'u-empty',
      expectedWord: 'u-empty',
    },
    {
      label: 'u-empty WebKit async @ detail',
      failure: { name: 'UnknownError', stack: '@', message: '' },
      detail: '@',
      expectedRead: 'u-empty',
      expectedWord: 'u-empty',
    },
    {
      label: 'u-empty whitespace-only message',
      failure: { name: 'UnknownError', stack: undefined, message: '   \t\n' },
      detail: '   ',
      expectedRead: 'u-empty',
      expectedWord: 'u-empty',
    },
    // 4. u-store (all 10 Playwright WebKit 27.2 observed SQLiteIDBBackingStore UnknownError messages)
    ...[
      'Unable to open database file on disk',
      'Unable to establish IDB database file',
      'Stored object info table is invalid',
      'Failed to store new database version in database',
      'Unable to store record in object store',
      'Failed to delete record from object store',
      'Error looking up record in object store by key range',
      'Unable to count records',
      'Unable to open cursor',
      'Unable to lookup index record in database',
    ].map(msg => ({
      label: `u-store real WebKit message: ${msg}`,
      failure: { name: 'UnknownError', stack: '@', message: msg },
      detail: `${msg}\n@`,
      expectedRead: 'u-store',
      expectedWord: 'u-store',
    })),
    {
      label: 'u-store without stack (Chromium async shape)',
      failure: { name: 'UnknownError', stack: undefined, message: 'Unable to store record in object store' },
      detail: 'Unable to store record in object store',
      expectedRead: 'u-store',
      expectedWord: 'u-store',
    },
    // 5. u-cursor (WebKit SQLiteIDBBackingStore::iterateCursor UnknownError messages)
    {
      label: 'u-cursor real iPhone record shape (single script frame)',
      failure: {
        name: 'UnknownError',
        message: "Attempt to iterate a cursor that doesn't exist",
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
      },
      detail: "Attempt to iterate a cursor that doesn't exist\n@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839",
      expectedRead: 'u-cursor',
      expectedWord: 'u-cursor',
    },
    ...[
      'Attempt to iterate a cursor without an in-progress transaction',
      'Attempt to iterate cursor failed',
      'Attempt to advance cursor failed',
    ].map(msg => ({
      label: `u-cursor WebKit sister message: ${msg}`,
      failure: {
        name: 'UnknownError',
        message: msg,
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
      },
      detail: `${msg}\n@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839`,
      expectedRead: 'u-cursor',
      expectedWord: 'u-cursor',
    })),
    {
      label: 'u-cursor without stack (stackless shape)',
      failure: { name: 'UnknownError', stack: undefined, message: "Attempt to iterate a cursor that doesn't exist" },
      detail: "Attempt to iterate a cursor that doesn't exist",
      expectedRead: 'u-cursor',
      expectedWord: 'u-cursor',
    },
    // 6. Fallback to n-unknown (no match, second-line match, past 256-char bound, generic messages)
    {
      label: 'fallback: neutral synthetic message',
      failure: { name: 'UnknownError', stack: '@', message: 'The connection is closing.' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: Chromium live-corrupt generic message',
      failure: { name: 'UnknownError', stack: undefined, message: 'Unknown error' },
      detail: 'Unknown error',
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: native frame on second stack line ignored',
      failure: { name: 'UnknownError', stack: '@app.js:1:2\nsetItem@[native code]', message: 'plain' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: prefixed/suffixed frame ignored',
      failure: { name: 'UnknownError', stack: 'my_setItem@[native code]', message: 'plain' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: trailing text on native frame ignored',
      failure: { name: 'UnknownError', stack: 'setItem@[native code] extra', message: 'plain' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: store phrase on line 2 of message ignored',
      failure: { name: 'UnknownError', stack: '@', message: 'line 1\nUnable to open database file on disk' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: >256 leading spaces + text not misclassified as u-empty',
      failure: { name: 'UnknownError', stack: '@', message: `${' '.repeat(MAX_SHAPE_LINE_CHARS + 1)}nonempty` },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: store phrase past 256-char prefix ignored',
      failure: { name: 'UnknownError', stack: '@', message: `${'x'.repeat(MAX_SHAPE_LINE_CHARS)}Unable to open database file on disk` },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: cursor sentence preceded by text on first line ignored',
      failure: {
        name: 'UnknownError',
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
        message: "prefix: Attempt to iterate a cursor that doesn't exist",
      },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: cursor sentence on line 2 of message ignored',
      failure: {
        name: 'UnknownError',
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
        message: "line 1\nAttempt to iterate a cursor that doesn't exist",
      },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: resembling cursor message (Attempt to open a cursor)',
      failure: {
        name: 'UnknownError',
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
        message: 'Attempt to open a cursor',
      },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: resembling WebKit openCursor message',
      failure: {
        name: 'UnknownError',
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
        message: 'Attempt to open a cursor in database without an in-progress transaction',
      },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: lowercase cursor message ignored (anchored on capital A)',
      failure: {
        name: 'UnknownError',
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
        message: "attempt to iterate a cursor that doesn't exist",
      },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: non-WebKit advance-a-cursor phrasing ignored',
      failure: { name: 'UnknownError', stack: '@', message: 'Attempt to advance a cursor failed' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: truncated iterate-a-cursor phrasing ignored',
      failure: { name: 'UnknownError', stack: '@', message: 'Attempt to iterate a cursor' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: iterate-cursor without failed ignored',
      failure: { name: 'UnknownError', stack: '@', message: 'Attempt to iterate cursor' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
    {
      label: 'fallback: word-continuation past failed ignored',
      failure: { name: 'UnknownError', stack: '@', message: 'Attempt to iterate cursor failedly' },
      expectedRead: 'UnknownError',
      expectedWord: 'n-unknown',
    },
  ]

  const reached = new Set<string>()
  for (const row of closedTable) {
    const { label, toks } = readUnknownOnce(row.failure, row.detail)
    expect(label, `${row.label}: reader output`).toBe(row.expectedRead)
    expect(toks, `${row.label}: exactly 2 tokens (replaces n-unknown, never adds a 3rd)`).toEqual([
      'sdk:unhandled:other',
      `sdk:unhandled:${row.expectedWord}`,
    ])
    if (row.expectedWord !== 'n-unknown') {
      expect(toks, `${row.label}: n-unknown must not appear beside refined word`).not.toContain('sdk:unhandled:n-unknown')
    }
    reached.add(row.expectedWord)
  }
  expect([...reached].sort()).toEqual([...UNKNOWN_REFINEMENT_WORDS, 'n-unknown'].sort())

  // Non-UnknownError names keep their own n-* word even with native frame; forged u-set name rejected; idb & empty precedence kept
  expect(
    readUnknownOnce({ name: 'QuotaExceededError', stack: 'setItem@[native code]', message: 'The quota has been exceeded.' })
  ).toEqual({ label: 'QuotaExceededError', toks: ['sdk:unhandled:other', 'sdk:unhandled:n-quota'] })
  expect(readUnknownOnce({ name: 'u-set', stack: 'setItem@[native code]', message: '' })).toEqual({
    label: null,
    toks: ['sdk:unhandled:other', 'sdk:unhandled:str'],
  })
  expect(readUnknownOnce({ name: 'u-cursor', stack: '@', message: "Attempt to iterate a cursor that doesn't exist" })).toEqual({
    label: null,
    toks: ['sdk:unhandled:other', 'sdk:unhandled:str'],
  })
  expect(
    readUnknownOnce(
      { name: 'UnknownError', stack: 'open@[native code]', message: 'Connection to Indexed Database server lost' },
      'Connection to Indexed Database server lost'
    ).toks
  ).toEqual(['sdk:unhandled:idb'])
  expect(readUnknownOnce({ name: 'UnknownError', stack: undefined, message: '' }, '').toks).toEqual([
    'sdk:unhandled:other',
    'sdk:unhandled:empty',
  ])

  // isTok and isQueueFailureToken accept all 6 refinement words and reject malformed/unlisted u-* variants
  const validNew = UNKNOWN_REFINEMENT_WORDS.map(w => `sdk:unhandled:${w}`)
  const rejectedNew = [
    'sdk:unhandled:u-set:foo',
    'sdk:unhandled:u-cursor:foo',
    'sdk:assert:u-set',
    'sdk:assert:u-cursor',
    'dlg:save-new:u-store',
    'dlg:save-new:u-cursor',
    'sdk:other:u-open',
    'u-set',
    'u-store',
    'u-cursor',
    'sdk:unhandled:u-sqlite',
    'sdk:unhandled:u-deleted',
    'sdk:unhandled:u-internal',
    'sdk:unhandled:u-closing',
    'sdk:unhandled:u-aborted',
  ]
  for (const tok of validNew) expect(isQueueFailureToken(tok), tok).toBe(true)
  const e = { count: 1, first: 1_000, last: 1_000 }
  const s = memStorage()
  s.setItem(FAULT_NOTE_KEY, JSON.stringify(Object.fromEntries([...validNew, ...rejectedNew].map(k => [k, e]))))
  expect(Object.keys(createFaultNotes(() => s, () => 2_000).take()).sort()).toEqual([...validNew].sort())
})

test('real-record length budgets (216-char 1747 and 206-char 1656 shapes) never grow under any UnknownError refinement', () => {
  const failures: Array<[string, unknown, string]> = [
    ['n-unknown', { name: 'UnknownError', stack: '@', message: 'The connection is closing.' }, 'The connection is closing.'],
    ['u-set', { name: 'UnknownError', stack: 'setItem@[native code]\nwriteSeq@', message: 'x' }, 'x'],
    ['u-open', { name: 'UnknownError', stack: 'open@[native code]\nopenDb@', message: 'x' }, 'x'],
    ['u-txop', { name: 'UnknownError', stack: 'put@[native code]\ntxFn@', message: 'x' }, 'x'],
    ['u-empty', { name: 'UnknownError', stack: '@', message: '' }, '@'],
    ['u-store', { name: 'UnknownError', stack: '@', message: 'Unable to open database file on disk' }, 'Unable to open database file on disk'],
    [
      'u-cursor',
      {
        name: 'UnknownError',
        stack: '@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839',
        message: "Attempt to iterate a cursor that doesn't exist",
      },
      "Attempt to iterate a cursor that doesn't exist\n@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839",
    ],
  ]

  const build1747 = (failure: unknown, detail: string) => {
    const s = memStorage()
    const now = 600_000
    let t = now - 500_000
    const notes = createFaultNotes(() => s, () => t, true)
    const { toks } = readUnknownOnce(failure, detail)
    for (const tok of toks) notes.note(tok)
    notes.note('dlg:queue')
    t = now - 490_000
    notes.note('dlg:save-hidden:other')
    t = now - 500_000
    notes.queueFailed()
    for (let i = 0; i < 99; i++) notes.note('sdk:assert:b815')
    t = now - 3_000
    notes.pagehide()
    notes.note('sdk:assert:b815')
    const parsed = notes.take()
    const line = formatFaultNotes(parsed, now)!
    return { parsed, line, pub: sanitizeText(line) }
  }

  const build1656 = (failure: unknown, detail: string) => {
    const s = memStorage()
    const now = 2_000_000
    let t = now - 100_000
    const notes = createFaultNotes(() => s, () => t)
    // hidden 6 minutes -> vis:hidden:5-30m when queueFailed runs at t
    t = now - 460_000
    notes.hidden()
    t = now - 100_000
    const { toks } = readUnknownOnce(failure, detail)
    for (const tok of toks) notes.note(tok)
    notes.note('dlg:queue')
    notes.note('sdk:other')
    notes.queueFailed()
    for (let i = 0; i < 99; i++) notes.note('sdk:assert:b815')
    t = now - 84_000
    notes.pagehide()
    t = now - 16_000
    notes.note('sdk:assert:b815')
    const parsed = notes.take()
    const line = formatFaultNotes(parsed, now)!
    return { parsed, line, pub: sanitizeText(line) }
  }

  // Baseline n-unknown matches the reviewer's exact 216-char and 206-char figures
  const base1747 = build1747(failures[0][1], failures[0][2])
  const base1656 = build1656(failures[0][1], failures[0][2])
  expect(base1747.line.length, '1747 baseline length').toBe(216)
  expect(base1656.line.length, '1656 baseline length').toBe(206)

  for (const [word, failure, detail] of failures) {
    const r1747 = build1747(failure, detail)
    const r1656 = build1656(failure, detail)
    expect(word.length, `${word}: not longer than n-unknown`).toBeLessThanOrEqual('n-unknown'.length)
    const expectedDelta = word.length - 'n-unknown'.length
    expect(Object.keys(r1747.parsed).length, `1747 ${word}: token count unchanged`).toBe(7)
    expect(Object.keys(r1656.parsed).length, `1656 ${word}: token count unchanged`).toBe(7)
    expect(r1747.line.length, `1747 ${word}: length never grows past 216`).toBe(216 + expectedDelta)
    expect(r1747.line.length, `1747 ${word}: <= 216`).toBeLessThanOrEqual(216)
    expect(r1747.pub, `1747 ${word}: keeps sdk:assert:b815 inside 200 chars`).toContain('sdk:assert:b815 x100 (500s..3s)')
    expect(r1747.pub, `1747 ${word}: keeps vis:hidden:0-10s inside 200 chars`).toContain('vis:hidden:0-10s x1 (500s)')

    expect(r1656.line.length, `1656 ${word}: length never grows past 206`).toBe(206 + expectedDelta)
    expect(r1656.line.length, `1656 ${word}: <= 206`).toBeLessThanOrEqual(206)
    expect(r1656.pub, `1656 ${word}: keeps vis:hidden:5-30m inside 200 chars`).toContain('vis:hidden:5-30m x1 (100s)')
    expect(r1656.pub, `1656 ${word}: keeps sdk:other inside 200 chars`).toContain('sdk:other x1 (100s)')
    expect(r1656.pub, `1656 ${word}: keeps pagehide prefix inside 200 chars`).toContain('pagehide x1')
  }
})

test('hostile error text, long strings, line breaks, non-strings, and throwing getters never escape or leak into the note', () => {
  const ALLOWED_READS = new Set(['UnknownError', ...UNKNOWN_REFINEMENT_WORDS])
  const secretA = 'SECRET_ITEM_BODY_X7Q2 #private_note https://u:p@example.test/doc?k=tok'
  const secretB = 'OTHER_PRIVATE_NOTE_M9K4 #journal body'

  const hostilePairs: Array<[string, unknown, unknown, string, string]> = [
    [
      'u-set',
      { name: 'UnknownError', stack: `setItem@[native code]\n${secretA}@app.js:1:2`, message: secretA },
      { name: 'UnknownError', stack: `setItem@[native code]\r\n${secretB}@app.js:9:8`, message: secretB },
      secretA,
      secretB,
    ],
    [
      'u-open',
      { name: 'UnknownError', stack: `open@[native code]\u2028${secretA}`, message: `${secretA}\n${'z'.repeat(10_000)}` },
      { name: 'UnknownError', stack: `open@[native code]\u2029${secretB}`, message: secretB },
      secretA,
      secretB,
    ],
    [
      'u-store',
      { name: 'UnknownError', stack: `@\n${secretA}`, message: `Unable to store record in object store: ${secretA}` },
      { name: 'UnknownError', stack: undefined, message: `Unable to open database file on disk: ${secretB}` },
      `Unable to store record in object store: ${secretA}`,
      `Unable to open database file on disk: ${secretB}`,
    ],
    [
      'u-cursor',
      {
        name: 'UnknownError',
        stack: `@https://example.invalid/_app/immutable/chunks/chunkA.js:44:135839\n${secretA}`,
        message: `Attempt to iterate a cursor that doesn't exist: ${secretA} ${'z'.repeat(1_000)}`,
      },
      {
        name: 'UnknownError',
        stack: undefined,
        message: `Attempt to advance cursor failed: ${secretB} ${'m'.repeat(1_000)}`,
      },
      `Attempt to iterate a cursor that doesn't exist: ${secretA} ${'z'.repeat(1_000)}`,
      `Attempt to advance cursor failed: ${secretB} ${'m'.repeat(1_000)}`,
    ],
    [
      'n-unknown',
      { name: 'UnknownError', stack: `${'f'.repeat(10_000)}\n${secretA}`, message: `${secretA}\r\n${'m'.repeat(10_000)}` },
      { name: 'UnknownError', stack: `${secretB}`, message: `${secretB}` },
      secretA,
      secretB,
    ],
  ]

  for (const [word, fA, fB, dA, dB] of hostilePairs) {
    const rA = readUnknownOnce(fA, dA)
    const rB = readUnknownOnce(fB, dB)
    expect(ALLOWED_READS.has(rA.label!), `${word} A closed word`).toBe(true)
    expect(ALLOWED_READS.has(rB.label!), `${word} B closed word`).toBe(true)
    expect(rA.toks, `${word} A exact closed token pair`).toEqual(['sdk:unhandled:other', `sdk:unhandled:${word}`])
    expect(rB.toks, `${word} B exact closed token pair`).toEqual(['sdk:unhandled:other', `sdk:unhandled:${word}`])
    const recA = recordOne(dA, rA.label)
    const recB = recordOne(dB, rB.label)
    expect(recA.raw, `${word}: identical stored JSON across distinct hostile texts`).toBe(recB.raw)
    expect(recA.line, `${word}: identical warning line across distinct hostile texts`).toBe(recB.line)
    for (const leak of [
      secretA,
      secretB,
      'SECRET_ITEM',
      'OTHER_PRIVATE',
      'private_note',
      'example.test',
      'journal',
      'zzzzz',
      'mmmmm',
      'Attempt to',
      'iterate',
      'advance',
    ]) {
      expect(rA.toks.join(' '), `${word} toks leak ${leak}`).not.toContain(leak)
      expect(recA.raw, `${word} raw leak ${leak}`).not.toContain(leak)
      expect(recA.line, `${word} line leak ${leak}`).not.toContain(leak)
    }
  }

  // Non-string stack/message/name values never throw and fall back to n-unknown (or null for bad name)
  for (const bad of [123, null, undefined, {}, [], true, Symbol('s')]) {
    const res = readUnknownOnce({ name: 'UnknownError', stack: bad, message: bad })
    expect(res, `non-string ${String(bad)}`).toEqual({
      label: 'UnknownError',
      toks: ['sdk:unhandled:other', 'sdk:unhandled:n-unknown'],
    })
  }
  expect(readUnknownOnce({ name: 'x'.repeat(10_000), stack: 'setItem@[native code]', message: '' }).label).toBeNull()

  // Throwing getters on stack and/or message never escape and degrade gracefully
  const throwStackStoreMsg = Object.defineProperty(
    { name: 'UnknownError', message: 'Unable to open database file on disk' },
    'stack',
    { get() { throw new Error('boom stack') } }
  )
  expect(readUnknownOnce(throwStackStoreMsg), 'throwing stack still reads store message').toEqual({
    label: 'u-store',
    toks: ['sdk:unhandled:other', 'sdk:unhandled:u-store'],
  })

  const throwStackCursorMsg = Object.defineProperty(
    { name: 'UnknownError', message: "Attempt to iterate a cursor that doesn't exist" },
    'stack',
    { get() { throw new Error('boom stack') } }
  )
  expect(readUnknownOnce(throwStackCursorMsg), 'throwing stack still reads cursor message').toEqual({
    label: 'u-cursor',
    toks: ['sdk:unhandled:other', 'sdk:unhandled:u-cursor'],
  })

  const throwStackNeutral = Object.defineProperty(
    { name: 'UnknownError', message: 'neutral' },
    'stack',
    { get() { throw new Error('boom stack') } }
  )
  expect(readUnknownOnce(throwStackNeutral), 'throwing stack falls back to n-unknown').toEqual({
    label: 'UnknownError',
    toks: ['sdk:unhandled:other', 'sdk:unhandled:n-unknown'],
  })

  const throwMsgWithSetFrame = Object.defineProperty(
    { name: 'UnknownError', stack: 'setItem@[native code]' },
    'message',
    { get() { throw new Error('boom message') } }
  )
  expect(readUnknownOnce(throwMsgWithSetFrame), 'frame matched before throwing message').toEqual({
    label: 'u-set',
    toks: ['sdk:unhandled:other', 'sdk:unhandled:u-set'],
  })

  const throwMsgPlainStack = Object.defineProperty(
    { name: 'UnknownError', stack: '@' },
    'message',
    { get() { throw new Error('boom message') } }
  )
  expect(readUnknownOnce(throwMsgPlainStack), 'throwing message falls back to n-unknown').toEqual({
    label: 'UnknownError',
    toks: ['sdk:unhandled:other', 'sdk:unhandled:n-unknown'],
  })

  const throwBoth = Object.defineProperties(
    { name: 'UnknownError' },
    {
      stack: { get() { throw new Error('boom stack') } },
      message: { get() { throw new Error('boom message') } },
    }
  )
  expect(readUnknownOnce(throwBoth), 'both stack and message throwing falls back to n-unknown').toEqual({
    label: 'UnknownError',
    toks: ['sdk:unhandled:other', 'sdk:unhandled:n-unknown'],
  })
})
