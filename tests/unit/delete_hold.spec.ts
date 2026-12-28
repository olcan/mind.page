import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deleteApp, initializeApp } from '@firebase/app'
import { createDeleteHoldController, holdOwnerDelete, isPersistentFirestoreClient } from '../../src/delete_hold.js'
import { createSyncWorkTracker, wrapServerOp } from '../../src/sync_work.js'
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
  setDoc: (ref: unknown, data: Record<string, unknown>) => Promise<void>
  getDocFromCache: (ref: unknown) => Promise<{ exists: () => boolean; data: () => Record<string, unknown> | undefined }>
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
    expect(ctrl.hasUnsettled(), 'sign-out tracking keeps all 10 offline deletes until settlement').toBe(true)
    expect(settled, 'deleteDoc promises remain unsettled offline').toBe(0)

    const secondSync = nextObserved()
    holdOwnerDelete(ctrl, db, 's-later', '#later', () => sdk.deleteDoc(sdk.doc(db, 'items', 'p-later')), () => {}, () => {})
    await secondSync
    expect(regs, 'later delete received a fresh observer').toBe(2)
    expect(ctrl.hasAny()).toBe(false)
    expect(ctrl.hasUnsettled()).toBe(true)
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

test('holdOwnerDelete: sync throw takes no hold; deferred resolve and reject order outcomes around hold release and cascade only on success', async () => {
  let settledCallbacks = 0
  const tracker = createSyncWorkTracker()
  const ctrl = createDeleteHoldController(() => () => {}, () => {
    settledCallbacks++
    tracker.notifyChange()
  })
  const observations: string[] = []
  let inFlight = 0
  tracker.connect(notice => {
    if (notice.failure) {
      observations.push(`failed:${notice.failure}:hold=${ctrl.hasUnsettled()}:ops=${inFlight}:active=${tracker.activeCount()}`)
    } else if (tracker.activeCount() === 0 && !ctrl.hasUnsettled() && inFlight === 0) {
      observations.push(`clear:hold=${ctrl.hasUnsettled()}:ops=${inFlight}:active=${tracker.activeCount()}`)
    }
  })
  const makeWrapped = (fn: () => Promise<unknown>) =>
    wrapServerOp(fn, {
      onEnter: () => { inFlight++ },
      onExit: () => { inFlight-- },
      tracker,
    })

  let successes = 0
  let errors: unknown[] = []
  const throwingDelete = makeWrapped(() => { throw new Error('sync boom') })
  expect(() =>
    holdOwnerDelete(
      ctrl,
      memoryDb,
      's-throw',
      '#throw',
      () => throwingDelete(),
      () => void successes++,
      e => void errors.push(e),
      () => tracker.begin()
    )
  ).toThrow('sync boom')
  expect([ctrl.hasAny(), ctrl.hasUnsettled(), inFlight, tracker.activeCount(), tracker.rawOpsCount()]).toEqual([false, false, 0, 0, 0])
  expect([successes, errors.length, settledCallbacks]).toEqual([0, 0, 0])
  expect(observations).toEqual(['failed:Delete failed:hold=false:ops=0:active=0'])

  // Deferred resolve: hold releases BEFORE task success notification and onSuccess
  observations.length = 0
  let resolveWrite!: () => void
  let heldDuringSuccess: boolean | null = null
  const okDelete = makeWrapped(() => new Promise<void>(r => (resolveWrite = r)))
  holdOwnerDelete(
    ctrl,
    memoryDb,
    's-ok',
    '#ok',
    () => okDelete(),
    () => { heldDuringSuccess = ctrl.hasAny(); successes++ },
    e => void errors.push(e),
    () => tracker.begin()
  )
  expect([ctrl.hasAny(), inFlight, tracker.activeCount(), tracker.rawOpsCount()]).toEqual([true, 1, 1, 1])
  resolveWrite()
  await flush()
  expect(heldDuringSuccess, 'hold released before success cascade').toBe(false)
  expect([ctrl.hasAny(), inFlight, tracker.activeCount(), tracker.rawOpsCount(), successes, errors.length]).toEqual([false, 0, 0, 0, 1, 0])
  expect(settledCallbacks).toBe(1)
  expect(observations).toEqual(['clear:hold=false:ops=0:active=0'])

  // Deferred reject: failure recorded BEFORE hold releases; release runs before onError; cascade does not run
  observations.length = 0
  let rejectWrite!: (err: Error) => void
  let heldDuringError: boolean | null = null
  const errDelete = makeWrapped(() => new Promise<void>((_, j) => (rejectWrite = j)))
  holdOwnerDelete(
    ctrl,
    memoryDb,
    's-err',
    '#err',
    () => errDelete(),
    () => void successes++,
    e => { heldDuringError = ctrl.hasAny(); errors.push(e) },
    () => tracker.begin()
  )
  expect([ctrl.hasAny(), inFlight, tracker.activeCount(), tracker.rawOpsCount()]).toEqual([true, 1, 1, 1])
  rejectWrite(new Error('permission-denied'))
  await flush()
  expect(heldDuringError, 'hold released before error bookkeeping').toBe(false)
  expect([ctrl.hasAny(), inFlight, tracker.activeCount(), tracker.rawOpsCount(), successes, errors.length]).toEqual([false, 0, 0, 0, 1, 1])
  expect(settledCallbacks).toBe(2)
  expect(observations[0]).toBe('failed:Delete failed:hold=true:ops=0:active=0')

  // onSettled fires only when the last waiting or armed command hold releases
  const cmd1 = ctrl.beginCommand()
  const cmd2 = ctrl.beginCommand()
  cmd1.cancel()
  expect(settledCallbacks).toBe(2)
  let resolveCmd!: () => void
  cmd2.arm(memoryDb, new Promise<void>(r => (resolveCmd = r)))
  resolveCmd()
  await flush()
  expect(settledCallbacks).toBe(3)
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

test('beginCommand: waiting visibility, zero premature syncs, clear/stale-arm safety, mixed/overlapping batches, and controlled settlement', async () => {
  const cbs: Array<{ db: unknown; cb: () => void; unsubs: number }> = []
  const ctrl = createDeleteHoldController((db, cb) => {
    const rec = { db, cb, unsubs: 0 }
    cbs.push(rec)
    return () => { rec.unsubs++ }
  })

  // 1. Immediate visibility with zero registrations across turns + idempotent early cancel
  const early = ctrl.beginCommand()
  expect([ctrl.hasAny(), early.isLive(), ctrl.entries()], 'waiting command visible immediately').toEqual([
    true,
    true,
    [{ id: '', name: 'Agent command', state: 'commanding' }],
  ])
  await flush()
  expect(cbs, 'no sync observer registered while waiting').toHaveLength(0)
  early.cancel()
  early.cancel()
  expect([ctrl.hasAny(), early.isLive(), ctrl.entries().length, cbs.length], 'early cancel clears cleanly with zero regs').toEqual([false, false, 0, 0])

  // 2. Clear during preparation prevents issuance; stale arm/cancel after clear leave newer work untouched
  const c1 = ctrl.beginCommand()
  ctrl.clear()
  expect([c1.isLive(), ctrl.hasAny()], 'clear detaches waiting command').toEqual([false, false])
  const c2 = ctrl.beginCommand()
  const c3 = ctrl.beginCommand()
  c1.arm(persistentDb, new Promise<void>(() => {}))
  await flush()
  expect([cbs.length, c2.isLive(), c3.isLive(), ctrl.entries().length], 'stale arm after clear registers nothing and adds no zombie entry').toEqual([0, true, true, 2])
  c1.cancel()
  expect([cbs.length, c2.isLive(), c3.isLive(), ctrl.entries().length], 'stale cancel after clear leaves newer waiting tokens untouched').toEqual([0, true, true, 2])
  c2.cancel()
  expect([c2.isLive(), c3.isLive(), ctrl.entries().length], 'two concurrent commands release independently by identity').toEqual([false, true, 1])
  c3.cancel()

  // 3. Mix armed delete + waiting command, overlap two batches on one client, fire old callback -> later command stays held
  const relDel = ctrl.take(persistentDb, 'd1', '#d1')
  const waitingCmd = ctrl.beginCommand()
  await flush()
  expect(cbs, 'only delete registered while command still waiting').toHaveLength(1)
  expect(ctrl.entries().map(e => [e.name, e.state])).toEqual([['#d1', 'deleting'], ['Agent command', 'commanding']])
  waitingCmd.arm(persistentDb, new Promise<void>(() => {}))
  await flush()
  expect(cbs, 'later armed command on same client gets fresh observer').toHaveLength(2)
  cbs[0].cb() // old callback releases delete batch ONLY
  expect(ctrl.entries().map(e => [e.name, e.state]), 'old callback must not release later command').toEqual([['Agent command', 'commanding']])
  expect(cbs[0].unsubs).toBe(1)
  cbs[1].cb() // second callback releases command batch
  expect([ctrl.hasAny(), cbs[1].unsubs]).toEqual([false, 1])
  relDel()

  // 4. Synchronous mixed delete + armed command shares one observer
  const beforeMixed = cbs.length
  ctrl.take(persistentDb, 'd2', '#d2')
  const syncCmd = ctrl.beginCommand()
  syncCmd.arm(persistentDb, new Promise<void>(() => {}))
  await flush()
  expect(cbs.length - beforeMixed, 'synchronous mixed delete + command shares one registration').toBe(1)
  cbs[beforeMixed].cb()
  expect(ctrl.hasAny(), 'shared barrier releases both delete and command').toBe(false)

  // 5. Controlled settlement (resolve and reject) on memory fallback; caller still receives rejection
  let resolveW!: () => void
  const pOk = new Promise<void>(r => (resolveW = r))
  const m1 = ctrl.beginCommand()
  m1.arm(memoryDb, pOk)
  const memIdx = cbs.length
  await flush()
  cbs[memIdx].cb() // memory fallback stays held past onSnapshotsInSync
  expect(ctrl.hasAny(), 'memory command survives onSnapshotsInSync').toBe(true)
  resolveW()
  await flush()
  expect(ctrl.hasAny(), 'memory command releases on resolve').toBe(false)

  let rejectW!: (err: Error) => void
  const pErr = new Promise<void>((_, j) => (rejectW = j))
  const callerErrors: unknown[] = []
  void pErr.catch(e => callerErrors.push(e))
  const m2 = ctrl.beginCommand()
  m2.arm(memoryDb, pErr)
  await flush()
  const boom = new Error('permission-denied')
  rejectW(boom)
  await flush()
  expect([ctrl.hasAny(), callerErrors], 'memory command releases on reject and preserves caller rejection').toEqual([false, [boom]])

  // 6. Ordinary clear detaches waiting before invoking stop; fatal clear(true) detaches waiting + armed without unsubscribe
  let stopSawWaiting: boolean | null = null
  const ctrlOrd = createDeleteHoldController(() => () => {
    stopSawWaiting = ctrlOrd.hasAny()
    ctrlOrd.beginCommand()
  })
  ctrlOrd.take(persistentDb, 'o1', '#o1')
  const wOrd = ctrlOrd.beginCommand()
  await flush()
  ctrlOrd.clear()
  expect([stopSawWaiting, wOrd.isLive(), ctrlOrd.entries().length], 'ordinary clear detaches waiting before stop; new command inside stop survives').toEqual([false, false, 1])
  ctrlOrd.clear(true)

  let fatalUnsubs = 0
  const ctrlFatal = createDeleteHoldController(() => () => void fatalUnsubs++)
  const wFatal = ctrlFatal.beginCommand()
  const aFatal = ctrlFatal.beginCommand()
  aFatal.arm(persistentDb, new Promise<void>(() => {}))
  await flush()
  ctrlFatal.clear(true)
  wFatal.arm(persistentDb, new Promise<void>(() => {}))
  expect([ctrlFatal.hasAny(), wFatal.isLive(), fatalUnsubs], 'fatal clear(true) detaches waiting and armed without SDK unsubscribe').toEqual([false, false, 0])
})

test('real browser SDK: offline setDoc command releases on persistent local commit and stays held on memory fallback', async () => {
  // 1. Persistent multi-tab offline: waiting survives early sync; armed setDoc releases on post-write sync while unsettled offline
  await withOfflineBrowserDb(createFakeIndexedDB(), async (sdk, db) => {
    let regs = 0
    let onObserved: (() => void) | null = null
    const nextObserved = () => new Promise<void>(r => (onObserved = r))
    const ctrl = createDeleteHoldController((capturedDb, cb) => {
      regs++
      return sdk.onSnapshotsInSync(capturedDb, () => { cb(); onObserved?.(); onObserved = null })
    })

    const cmd = ctrl.beginCommand()
    await flush()
    expect([ctrl.hasAny(), cmd.isLive(), regs], 'waiting command stays live with zero regs').toEqual([true, true, 0])

    // An independent earlier onSnapshotsInSync before setDoc must not release the waiting command
    await new Promise<void>(r => {
      const u = sdk.onSnapshotsInSync(db, () => { u(); r() })
    })
    expect([ctrl.hasAny(), cmd.isLive()], 'early sync before setDoc leaves command held').toEqual([true, true])

    let settled = 0
    const ref = sdk.doc(db, 'items', 'cmd-offline-1')
    const syncDone = nextObserved()
    const written = sdk.setDoc(ref, { hidden: true, time: Date.now(), attr: null, text: null, cipher: 'c1', user: 'u1' })
    void written.then(() => void settled++, () => void settled++)
    cmd.arm(db, written)
    await syncDone
    const cached = await sdk.getDocFromCache(ref)
    expect([regs, isPersistentFirestoreClient(db), ctrl.hasAny(), ctrl.hasUnsettled(), settled, cached.exists()], 'persistent setDoc releases reload hold on local commit while staying unsettled for sign-out').toEqual([
      1,
      true,
      false,
      true,
      0,
      true,
    ])
  })

  // 2. Real IDB-unavailable fallback with warnings suppressed: setDoc command survives onSnapshotsInSync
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
      const cmd = ctrl.beginCommand()
      const written = sdk.setDoc(sdk.doc(db, 'items', 'cmd-mem-1'), { hidden: true, time: Date.now(), attr: null, text: null, cipher: 'c2', user: 'u1' })
      cmd.arm(db, written)
      await synced
      expect(warns, 'setLogLevel("error") suppressed fallback warnings').toEqual([])
      expect([isPersistentFirestoreClient(db), ctrl.hasAny()], 'memory fallback setDoc stays held past sync').toEqual([false, true])
      ctrl.clear()
    })
  } finally {
    console.warn = origWarn
  }
})

test('hasUnsettled: tracks deletes and waiting/armed commands past persistent local commit until settlement or clear', async () => {
  const cbs: Array<{ db: unknown; cb: () => void; unsubs: number }> = []
  const ctrl = createDeleteHoldController((db, cb) => {
    const rec = { db, cb, unsubs: 0 }
    cbs.push(rec)
    return () => { rec.unsubs++ }
  })

  // 1. Delete on persistent client: onSnapshotsInSync releases hasAny() only; hasUnsettled() clears on settlement
  const relDel = ctrl.take(persistentDb, 'd1', '#d1')
  expect([ctrl.hasAny(), ctrl.hasUnsettled()]).toEqual([true, true])
  await flush()
  cbs[0].cb()
  expect([ctrl.hasAny(), ctrl.entries().length, ctrl.hasUnsettled()], 'group release keeps delete unsettled for sign-out').toEqual([false, 0, true])
  relDel()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'settlement after group release clears hasUnsettled').toEqual([false, false])
  relDel()
  expect(ctrl.hasUnsettled()).toBe(false)

  // 2. holdOwnerDelete on persistent client: stays unsettled past local commit, clears before onSuccess / onError
  let resolveDel!: () => void
  let unsettledInSuccess: boolean | null = null
  holdOwnerDelete(
    ctrl,
    persistentDb,
    'd2',
    '#d2',
    () => new Promise<void>(r => (resolveDel = r)),
    () => { unsettledInSuccess = ctrl.hasUnsettled() },
    () => { throw new Error('unexpected error') }
  )
  await flush()
  cbs[1].cb()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'holdOwnerDelete stays unsettled after persistent sync').toEqual([false, true])
  resolveDel()
  await flush()
  expect([unsettledInSuccess, ctrl.hasUnsettled()], 'hasUnsettled cleared before onSuccess').toEqual([false, false])

  let rejectDel!: (err: Error) => void
  let unsettledInError: boolean | null = null
  holdOwnerDelete(
    ctrl,
    persistentDb,
    'd3',
    '#d3',
    () => new Promise<void>((_, j) => (rejectDel = j)),
    () => { throw new Error('unexpected success') },
    () => { unsettledInError = ctrl.hasUnsettled() }
  )
  await flush()
  cbs[2].cb()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'rejected delete stays unsettled until rejection').toEqual([false, true])
  rejectDel(new Error('offline abort'))
  await flush()
  expect([unsettledInError, ctrl.hasUnsettled()], 'hasUnsettled cleared before onError').toEqual([false, false])

  // 3. beginCommand: waiting command counts before arm, clears on early cancel, survives local commit after arm until written settles
  const earlyCmd = ctrl.beginCommand()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'waiting command counts for sign-out').toEqual([true, true])
  earlyCmd.cancel()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'early cancel clears waiting command').toEqual([false, false])

  let resolveCmd!: () => void
  const armedOk = ctrl.beginCommand()
  armedOk.arm(persistentDb, new Promise<void>(r => (resolveCmd = r)))
  await flush()
  cbs[3].cb()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'armed command stays unsettled after persistent local commit').toEqual([false, true])
  resolveCmd()
  await flush()
  expect(ctrl.hasUnsettled(), 'armed command clears on resolve').toBe(false)

  let rejectCmd!: (err: Error) => void
  const pCmdErr = new Promise<void>((_, j) => (rejectCmd = j))
  void pCmdErr.catch(() => {})
  const armedErr = ctrl.beginCommand()
  armedErr.arm(persistentDb, pCmdErr)
  await flush()
  cbs[4].cb()
  expect([ctrl.hasAny(), ctrl.hasUnsettled()], 'armed command stays unsettled past sync until reject').toEqual([false, true])
  rejectCmd(new Error('denied'))
  await flush()
  expect(ctrl.hasUnsettled(), 'armed command clears on reject').toBe(false)

  // 4. clear() detaches unsettled + waiting before stop(); stale release/arm/cancel cannot disturb newer entries
  let stopSawUnsettled: boolean | null = null
  const ctrlOrd = createDeleteHoldController(() => () => {
    stopSawUnsettled = ctrlOrd.hasUnsettled()
    ctrlOrd.take(persistentDb, 'inside-stop', '#inside-stop')
  })
  const staleRel = ctrlOrd.take(persistentDb, 'old', '#old')
  const staleCmd = ctrlOrd.beginCommand()
  await flush()
  ctrlOrd.clear()
  expect([stopSawUnsettled, ctrlOrd.hasUnsettled()], 'clear detaches unsettled before stop; new take in stop survives').toEqual([false, true])
  staleRel()
  staleCmd.arm(persistentDb, new Promise<void>(() => {}))
  staleCmd.cancel()
  expect(ctrlOrd.hasUnsettled(), 'stale release/arm/cancel leave newer unsettled entry intact').toBe(true)
  ctrlOrd.clear(true)
  expect(ctrlOrd.hasUnsettled(), 'fatal clear(true) clears unsettled without unsubscribe').toBe(false)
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
    ['onItemEditing compares staged attr against outstanding writes via attrNeedsSave', /if \(attrNeedsSave\(item\)\) saveItem\(item\.id\)/],
    ['clearDeleteHolds forwards skipUnsubscribe to deleteHolds.clear', /const clearDeleteHolds = \(skipUnsubscribe = false\) => deleteHolds\.clear\(skipUnsubscribe\)/],
    ['unsavedEntries forwards hold.state rather than hardcoding deleting', /entries\.push\(\{ name: hold\.name \|\| unsavedName\('', ''\), state: hold\.state \}\)/],
  ]
  for (const [label, pattern] of wiring) expect(pattern.test(INDEX_SOURCE), label).toBe(true)
})
