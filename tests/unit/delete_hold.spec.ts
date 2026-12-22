import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deleteApp, initializeApp } from '@firebase/app'
import { createDeleteHoldController, holdOwnerDelete, isPersistentFirestoreClient } from '../../src/delete_hold.js'
// @ts-expect-error firestore_idb_shim.mjs is plain js without a declaration file
import { createFakeIndexedDB, FakeIDBKeyRange } from './firestore_idb_shim.mjs'

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const INDEX_SOURCE = readFileSync(resolve(APP_DIR, 'src/routes/index.svelte'), 'utf8')

type BrowserSdk = {
  initializeFirestore: (app: unknown, settings: Record<string, unknown>) => unknown
  persistentLocalCache: (settings?: Record<string, unknown>) => unknown
  persistentMultipleTabManager: () => unknown
  disableNetwork: (db: unknown) => Promise<void>
  doc: (db: unknown, ...segments: string[]) => unknown
  deleteDoc: (ref: unknown) => Promise<void>
  onSnapshotsInSync: (db: unknown, cb: () => void) => () => void
  setLogLevel: (level: string) => void
  terminate: (db: unknown) => Promise<void>
}

let cachedSdk: Promise<BrowserSdk> | null = null
const loadSdk = () =>
  (cachedSdk ??= import(pathToFileURL(resolve(APP_DIR, 'node_modules/@firebase/firestore/dist/index.esm.js')).href) as Promise<BrowserSdk>)

async function withOfflineBrowserDb<T>(idb: unknown | undefined, fn: (sdk: BrowserSdk, db: unknown) => Promise<T>): Promise<T> {
  const sdk = await loadSdk()
  sdk.setLogLevel('error')
  const g = globalThis as Record<string, unknown>
  const prev = { indexedDB: g.indexedDB, IDBKeyRange: g.IDBKeyRange, window: g.window, document: g.document, localStorage: g.localStorage }
  const store = new Map<string, string>()
  const localStorage = {
    get length() { return store.size },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  }
  g.indexedDB = idb
  g.IDBKeyRange = idb ? FakeIDBKeyRange : undefined
  g.window = { localStorage, indexedDB: idb, addEventListener() {}, removeEventListener() {} }
  g.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  g.localStorage = localStorage
  const app = initializeApp({ projectId: 'delete-hold-unit', apiKey: 'fake' }, `dh-${Date.now()}-${Math.random()}`)
  const db = sdk.initializeFirestore(app, { localCache: sdk.persistentLocalCache({ tabManager: sdk.persistentMultipleTabManager() }) })
  try {
    await sdk.disableNetwork(db)
    return await fn(sdk, db)
  } finally {
    await sdk.terminate(db)
    await deleteApp(app)
    Object.assign(g, prev)
  }
}

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await Promise.resolve() }
const persistentDb = { _firestoreClient: { _offlineComponents: { kind: 'persistent' } } }
const memoryDb = { _firestoreClient: { _offlineComponents: { kind: 'memory' } } }

test('real browser SDK: persistent burst of 10 releases early offline with one observer; warnings-suppressed fallback keeps hold', async () => {
  // 1. Persistent multi-tab offline burst -> 1 observer, released at local commit before ack, later delete gets fresh barrier
  await withOfflineBrowserDb(createFakeIndexedDB(), async (sdk, db) => {
    let regs = 0
    let onObserved: (() => void) | null = null
    const nextObserved = () => new Promise<void>(r => (onObserved = r))
    const ctrl = createDeleteHoldController((capturedDb, cb) => {
      regs++
      return sdk.onSnapshotsInSync(capturedDb, () => { cb(); onObserved?.(); onObserved = null })
    })
    let settled = 0
    const firstSync = nextObserved()
    for (let i = 0; i < 10; i++) {
      holdOwnerDelete(ctrl, db, `s-${i}`, `#item_${i}`, () => sdk.deleteDoc(sdk.doc(db, 'items', `p-${i}`)), () => void settled++, () => void settled++)
    }
    expect(ctrl.hasAny()).toBe(true)
    expect(ctrl.entries()).toHaveLength(10)
    expect(regs, 'no sync observer registered during synchronous burst').toBe(0)
    await firstSync
    expect(regs, 'burst of 10 used one observer').toBe(1)
    expect(isPersistentFirestoreClient(db)).toBe(true)
    expect(ctrl.hasAny(), 'persistent client released all 10 holds on local commit').toBe(false)
    expect(settled, 'deleteDoc promises remain unsettled offline').toBe(0)

    const secondSync = nextObserved()
    holdOwnerDelete(ctrl, db, 's-later', '#later', () => sdk.deleteDoc(sdk.doc(db, 'items', 'p-later')), () => {}, () => {})
    await secondSync
    expect(regs, 'later delete received a fresh observer').toBe(2)
    expect(ctrl.hasAny()).toBe(false)
  })

  // 2. Real IDB-unavailable fallback with warnings suppressed -> hold survives onSnapshotsInSync
  const warns: unknown[][] = []
  const origWarn = console.warn
  console.warn = (...a: unknown[]) => warns.push(a)
  try {
    await withOfflineBrowserDb(undefined, async (sdk, db) => {
      let onObserved: (() => void) | null = null
      const synced = new Promise<void>(r => (onObserved = r))
      const ctrl = createDeleteHoldController((capturedDb, cb) =>
        sdk.onSnapshotsInSync(capturedDb, () => { cb(); onObserved?.(); onObserved = null })
      )
      holdOwnerDelete(ctrl, db, 's-fb', '#fb', () => sdk.deleteDoc(sdk.doc(db, 'items', 'fb-1')), () => {}, () => {})
      await synced
      expect(warns, 'setLogLevel("error") suppressed fallback warnings').toEqual([])
      expect(ctrl.hasAny(), 'real fallback hold survives onSnapshotsInSync until settlement').toBe(true)
      expect(isPersistentFirestoreClient(db), 'real fallback provider is memory, not persistent').toBe(false)
      ctrl.clear()
    })
  } finally {
    console.warn = origWarn
  }
})

test('holdOwnerDelete: sync throw takes no hold; deferred resolve and reject release before callbacks and cascade only on success', async () => {
  const ctrl = createDeleteHoldController(() => () => {})
  let successes = 0
  let errors: unknown[] = []
  expect(() =>
    holdOwnerDelete(ctrl, memoryDb, 's-throw', '#throw', () => { throw new Error('sync boom') }, () => void successes++, e => void errors.push(e))
  ).toThrow('sync boom')
  expect(ctrl.hasAny()).toBe(false)
  expect([successes, errors.length]).toEqual([0, 0])

  // Deferred resolve: release runs before onSuccess
  let resolveWrite!: () => void
  let heldDuringSuccess: boolean | null = null
  holdOwnerDelete(
    ctrl,
    memoryDb,
    's-ok',
    '#ok',
    () => new Promise<void>(r => (resolveWrite = r)),
    () => { heldDuringSuccess = ctrl.hasAny(); successes++ },
    e => void errors.push(e)
  )
  expect(ctrl.hasAny()).toBe(true)
  resolveWrite()
  await flush()
  expect(heldDuringSuccess, 'hold released before success cascade').toBe(false)
  expect([ctrl.hasAny(), successes, errors.length]).toEqual([false, 1, 0])

  // Deferred reject: release runs before onError; cascade does not run
  let rejectWrite!: (err: Error) => void
  let heldDuringError: boolean | null = null
  holdOwnerDelete(
    ctrl,
    memoryDb,
    's-err',
    '#err',
    () => new Promise<void>((_, j) => (rejectWrite = j)),
    () => void successes++,
    e => { heldDuringError = ctrl.hasAny(); errors.push(e) }
  )
  expect(ctrl.hasAny()).toBe(true)
  rejectWrite(new Error('permission-denied'))
  await flush()
  expect(heldDuringError, 'hold released before error bookkeeping').toBe(false)
  expect([ctrl.hasAny(), successes, errors.length]).toEqual([false, 1, 1])
})

test('controller: group transitions, client isolation, failed registration, unknown client, and fatal clear without re-entrant unsubscribe', async () => {
  // Unknown / throwing client shapes fail closed
  const throwingDb = { get _firestoreClient() { throw new Error('boom') } }
  for (const bad of [null, undefined, {}, { _firestoreClient: {} }, memoryDb, throwingDb]) {
    expect(isPersistentFirestoreClient(bad)).toBe(false)
  }

  // take(A) -> clear -> take(B) before microtask: A skipped, B registered; client switch isolates groups; duplicate IDs release independently
  const cbs: Array<{ db: unknown; cb: () => void; unsubs: number }> = []
  const ctrl = createDeleteHoldController((db, cb) => {
    const rec = { db, cb, unsubs: 0 }
    cbs.push(rec)
    return () => { rec.unsubs++; if (rec.unsubs === 1) throw new Error('unsub throw') }
  })
  ctrl.take(persistentDb, 'a', '#a')
  ctrl.clear()
  const relB1 = ctrl.take(persistentDb, 'dup', '#b1')
  const relB2 = ctrl.take(persistentDb, 'dup', '#b2')
  const relOther = ctrl.take({ _firestoreClient: { _offlineComponents: { kind: 'persistent' } } }, 'c', '#c')
  await flush()
  expect(cbs, 'A skipped after clear; two distinct clients got two barriers').toHaveLength(2)
  relB1()
  expect(ctrl.entries().map(e => e.name), 'duplicate ID releases only its own token').toEqual(['#b2', '#c'])
  cbs[0].cb() // releases first client group only; throwing unsub swallowed
  expect(ctrl.entries().map(e => e.name), 'callback releases only its own group').toEqual(['#c'])
  expect(cbs[0].unsubs).toBe(1)
  relB2() // idempotent late release
  relOther() // last-member settlement cancels observer once
  expect([ctrl.hasAny(), cbs[1].unsubs]).toEqual([false, 1])
  relOther() // double release stays idempotent
  expect(cbs[1].unsubs).toBe(1)

  // Last-member release before microtask skips registration; sync callback unsubscribes returned stop (memory keeps hold); failed registration keeps hold
  let syncUnsubs = 0
  let failOnce = true
  const ctrl2 = createDeleteHoldController((db, cb) => {
    if (failOnce) { failOnce = false; throw new Error('setup failed') }
    cb()
    return () => void syncUnsubs++
  })
  const relEarly = ctrl2.take(persistentDb, 'early', '#early')
  relEarly()
  const relFail = ctrl2.take(persistentDb, 'fail', '#fail')
  await flush()
  expect(ctrl2.entries().map(e => e.name), 'early release skipped reg; failed reg kept hold').toEqual(['#fail'])
  relFail()
  const relMem = ctrl2.take({}, 'unk', '#unk')
  await flush()
  expect([ctrl2.hasAny(), syncUnsubs], 'sync callback on unknown client unsubscribes stop and keeps hold').toEqual([true, 1])
  relMem()

  // Fatal clear skips SDK unsubscribe completely (re-entering stop, late settlement, late cb, and sync fatal clear inside register)
  let unsubCalls = 0
  let reentries = 0
  const lateCbs: Array<() => void> = []
  let triggerSyncFatal = false
  const ctrlFatal = createDeleteHoldController((_db, cb) => {
    lateCbs.push(cb)
    if (triggerSyncFatal) ctrlFatal.clear(true)
    return () => {
      unsubCalls++
      reentries++
      ctrlFatal.clear(true)
      throw new Error('b815 re-entry')
    }
  })
  const relFatal = ctrlFatal.take(persistentDb, 'f1', '#f1')
  await flush()
  ctrlFatal.clear(true)
  expect([ctrlFatal.hasAny(), ctrlFatal.entries().length, unsubCalls, reentries], 'fatal clear disarms without calling SDK unsubscribe').toEqual([false, 0, 0, 0])
  relFatal()
  for (const cb of lateCbs) cb()
  triggerSyncFatal = true
  ctrlFatal.take(persistentDb, 'f2', '#f2')
  await flush()
  expect([ctrlFatal.hasAny(), unsubCalls, reentries], 'late settlement, late callback, and sync fatal clear never unsubscribe').toEqual([false, 0, 0])

  // Ordinary clear detaches live collection before calling stop (new take inside stop survives)
  let ordStops = 0
  const ctrlOrd = createDeleteHoldController(() => () => { ordStops++; ctrlOrd.take(memoryDb, 'after', '#after') })
  ctrlOrd.take(persistentDb, 'before', '#before')
  await flush()
  ctrlOrd.clear()
  expect([ordStops, ctrlOrd.entries().map(e => e.name)], 'ordinary clear detaches before invoking stop').toEqual([1, ['#after']])
  ctrlOrd.clear(true)
})

// Static wiring checks on `src/routes/index.svelte`: verify the five teardown hook entries (fatal
// disarm before early returns on logger-invoked hooks), the shared recovery predicate, deleteItem's
// production helper call, and the installer's awaited reload question.
test('index.svelte wiring: teardown hooks (including fatal disarm), recovery sites, deleteItem, and installer await', () => {
  const wiring: Array<[string, RegExp]> = [
    ['resetUser clears first', /\n  function resetUser\([^)]*\) \{\n    clearDeleteHolds\(\)/],
    ['clearFirestoreCache clears first', /\n  async function clearFirestoreCache\(timeout = 5000\) \{\n    clearDeleteHolds\(\)/],
    ['onAccountLeft clears first', /onAccountLeft: \(\) => \{\n              clearDeleteHolds\(\)/],
    ['onQueueFailure fatal-clears before early return', /\n  function onQueueFailure\(\) \{\n    clearDeleteHolds\(true\)\n    if \(queueFailureSeen\) return/],
    ['onFirestoreShutdown fatal-clears before early return', /\n  function onFirestoreShutdown\(\) \{\n    clearDeleteHolds\(true\)\n    if \(clearingFirestoreCache \|\| firestore_shutdown_prompted\) return/],
    ['unsaved folds changedAttrs and itemWritePending (without history-only tail)', /function unsaved\(item\) \{\n    return \(\n      item\.text != item\.savedText \|\|[\s\S]{0,160}editorUnsaved\(item\) \|\|\n      changedAttrs\(item\) \|\|\n      itemWritePending\(item\)\n    \)/],
    ['shared recovery predicate used by pageReturn and resumeAction', /const hasUnsavedOrPendingDeletes = \(\) => items\.some\(unsaved\) \|\| deleteHolds\.hasAny\(\)[\s\S]*?hasUnsaved: hasUnsavedOrPendingDeletes,[\s\S]*?resumeAction\(\{ outcome, unsaved: hasUnsavedOrPendingDeletes\(\) \}\)/],
    ['deleteItem acquires hold via holdOwnerDelete keyed by item.id', /holdOwnerDelete\(\s*deleteHolds,\s*db,\s*item\.id,\s*deleteName,\s*\(\) => deleteDoc\(doc\(db, 'items', savedId\)\)/],
    ['/_reload routes through reloadOnRequest', /case '\/_reload': \{\n          void reloadOnRequest\(\)\n          return\n        \}/],
    ['installer awaits reloadOnRequest directly', /if \(reload\) await reloadOnRequest\(\)/],
    ['saveItem records ackedSaveSeq after onSaveDone', /const seq = \(item\.saveSeq = \(item\.saveSeq \?\? 0\) \+ 1\)[\s\S]{0,3000}await onSaveDone\(item\.id, written\)\n          item\.ackedSaveSeq = seq/],
    ['onItemEditing compares staged attr against outstanding writes via attrNeedsSave', /if \(attrNeedsSave\(item\)\) saveItem\(item\.id\)/],
  ]
  for (const [label, pattern] of wiring) expect(pattern.test(INDEX_SOURCE), label).toBe(true)
})
