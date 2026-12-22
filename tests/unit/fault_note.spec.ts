import { expect, test } from '@playwright/test'
import {
  FAULT_NOTE_KEY,
  MAX_FAULT_TOKENS,
  MAX_SHAPE_LINE_CHARS,
  createFaultNotes,
  faultToken,
  formatFaultNotes,
  isQueueFailureToken,
  sdkFaultToken,
  sdkFaultTokens,
  visibilityFaultToken,
  type FaultRecord,
  type StorageLike,
} from '../../src/fault_note.js'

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
const fsUnhandled = (detail: unknown, extraArgs: unknown[] = []) =>
  sdkFaultTokens(
    typeof detail === 'string' ? `${U_HEAD} ${detail}` : U_HEAD,
    extraArgs.length ? [U_HEAD, detail, ...extraArgs] : [U_HEAD, detail],
    FS_LOG
  )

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
  const recordOne = (detail: unknown) => {
    let t = 10_000
    const s = memStorage()
    const notes = createFaultNotes(() => s, () => t)
    for (const tok of fsUnhandled(detail)) notes.note(tok)
    notes.note('dlg:queue')
    t = 11_000
    notes.note('sdk:assert:b815')
    notes.queueFailed()
    const raw = s.data.get(FAULT_NOTE_KEY)!
    const line = formatFaultNotes(notes.take(), 100_000)!
    return { raw, line }
  }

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
