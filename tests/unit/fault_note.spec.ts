import { expect, test } from '@playwright/test'
import {
  FAULT_NOTE_KEY,
  MAX_FAULT_TOKENS,
  createFaultNotes,
  faultToken,
  formatFaultNotes,
  sdkFaultToken,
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
  expect(sdkFaultToken('INTERNAL UNHANDLED ERROR: TypeError: bad state')).toBe('sdk:unhandled:other')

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
