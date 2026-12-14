import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import _ from 'lodash'
import ts from 'typescript'
import { createHiddenIngress, type DeliveryHandle } from '../../src/hidden_ingress.js'
import {
  createHiddenPersistence,
  overlayForeignKeys,
  type HiddenPersistenceDeps,
} from '../../src/hidden_persistence.js'
import { createStorePublisher } from '../../src/hidden_publish.js'
import {
  applyRemoteAdded,
  applyRemoteModified,
  registerHidden,
  removeHidden,
  type HiddenIndex,
  type HiddenWrapper,
} from '../../src/hidden.js'

// Reproduces the released store layer's faults (dropped newer writes across three event
// orders, deleted fields restored by _.defaultsDeep adoption, and an edit back to a stale
// index value taken for no edit) and pins the
// control schedules that pass today and must keep passing under any fix. A fault row
// asserts the released code's faulty outcome first, then calls test.fail() and asserts
// the correct one: see expectFault.
//
// Exercises the REAL modules: src/hidden_ingress.ts, src/hidden.ts, src/hidden_persistence.ts,
// src/hidden_publish.ts, Lodash as the route adapter uses it, and the real store getters,
// save_global_store, task scheduler, storePublisher, foreignStoreKeys, saveHiddenItem and
// hiddenItemChangedRemotely extracted from src/routes/index.svelte.

const source = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')

const extract = (pattern: RegExp, label: string) => {
  const match = source.match(pattern)
  if (!match) throw new Error(`${label} not found in index.svelte`)
  return match[0]
}

const storesSlice = extract(
  /    get local_store\(\): object \{[\s\S]*?(?=\n    \/\/ separate store used for debugging)/,
  'store methods'
)
const schedulerSlice = extract(
  /    invoke\(func\) \{[\s\S]*?(?=\n    \/\/ console logging functions pre-attached to this item)/,
  'scheduler methods'
)
const storePublisherSlice = extract(
  /  const storePublisher = createStorePublisher\(\{[\s\S]*?\n  \}\)/,
  'storePublisher'
)
const foreignKeysSlice = extract(
  /  const FOREIGN_STORE_KEYS = \[[^\n]+\]\n  const foreignStoreKeys = [^\n]+/,
  'foreignStoreKeys'
)
const saveHiddenItemSlice = extract(
  /  function saveHiddenItem\(name, item\) \{[\s\S]*?\n  \}/,
  'saveHiddenItem'
)
const deliverySlice = extract(
  /  function hiddenItemChangedRemotely\(name, change_type\) \{[\s\S]*?(?=\n\n  function itemAttrChanged\()/,
  'hiddenItemChangedRemotely'
)

const compiled = ts.transpileModule(
  `let storeSaveWaitSeq = 0
  let anonymous = initAnonymous
  let initialized = initInitialized
  let hiddenPersistence: any = null
  class HarnessItem {
    id: string
    constructor(id: string) { this.id = id }
    invalidate_elem_cache(opts: any) { return onInvalidate(this.id, opts) }
    eval(code: string, opts: any) { return onEval(this.id, code, opts) }
${storesSlice}
${schedulerSlice}
  }
${storePublisherSlice}
${foreignKeysSlice}
${saveHiddenItemSlice}
${deliverySlice}
  return {
    HarnessItem,
    storePublisher,
    foreignStoreKeys,
    hiddenItemChangedRemotely,
    setHiddenPersistence: (c: any) => { hiddenPersistence = c },
  }`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } }
).outputText

const routeFactory = new Function(
  '_',
  'setTimeout',
  'console',
  'items',
  'item',
  '_exists',
  '_item',
  'evalStack',
  'invalidateElemCache',
  'itemStore',
  'hiddenItemsByName',
  'tempIdFromSavedId',
  'createStorePublisher',
  'overlayForeignKeys',
  'itemDefinesFunction',
  'onInvalidate',
  'onEval',
  'checkFocus',
  'initAnonymous',
  'initInitialized',
  compiled
)

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// ONE macrotask boundary: drains every recursively queued microtask first.
const checkpoint = () => new Promise<void>(res => setImmediate(res))

type TimerEntry = { id: number; delay: number; fn: () => void; fired: boolean }

type IssuedWrite = {
  op: 'create' | 'update'
  id: string
  cipher: string
  name: string
  item: any
  ack: Deferred<void>
  settled: boolean
}

type StoreCallback = {
  listener: string
  target: string
  remote: boolean
  observed: any
}

type HarnessOptions = {
  readonly?: boolean
  acquireSecret?: () => Promise<void>
}

function createHarness(opts: HarnessOptions = {}) {
  const readonly = opts.readonly ?? false
  const idx: HiddenIndex = { byId: new Map(), byName: new Map(), quarantined: new Set<string>() }
  const ingress = createHiddenIngress()
  const tempIdFromSavedId = new Map<string, string>()
  const timers: TimerEntry[] = []
  const evalStack: string[] = []
  const items: any[] = []
  const localMap = new Map<string, string>()
  const writes: IssuedWrite[] = []
  const callbacks: StoreCallback[] = []
  const failures: Array<{ name: string; error: unknown }> = []
  const errors: string[] = []
  const listeners = new Set<string>()
  let docSeq = 0
  let tempSeq = 0
  let deliverySeq = 0
  let cipherSeq = 0

  const fakeSetTimeout = (fn: () => void, delay = 0) => {
    const entry: TimerEntry = { id: timers.length + 1, delay, fn, fired: false }
    timers.push(entry)
    return entry.id
  }
  const fakeConsole = {
    error: (...args: any[]) => errors.push(args.map(String).join(' ')),
    warn: () => {},
  }
  const item = (id: string) => {
    const found = items.find(i => i.id == id)
    if (!found) throw new Error(`missing item ${id}`)
    return found
  }
  const _exists = (id: string) => items.some(i => i.id == id)
  const itemStore = {
    get: (key: string) => localMap.get(key) ?? null,
    set: (key: string, value: string) => void localMap.set(key, value),
    remove: (key: string) => void localMap.delete(key),
  }
  const itemDefinesFunction = (raw: any, fnName: string) =>
    fnName == '_on_global_store_change' && listeners.has(raw.id)
  const onInvalidate = () => {}
  const onEval = (listenerId: string, code: string) => {
    const m = code.match(/^_on_global_store_change\('([^']+)',(true|false)\)$/)
    if (m) {
      callbacks.push({
        listener: listenerId,
        target: m[1],
        remote: m[2] == 'true',
        observed: _.cloneDeep(item(m[1]).global_store),
      })
    }
  }

  let HarnessItem: new (id: string) => any
  const _item = (id: string) => new HarnessItem(id)

  const route = routeFactory(
    _,
    fakeSetTimeout,
    fakeConsole,
    items,
    item,
    _exists,
    _item,
    evalStack,
    () => {},
    itemStore,
    idx.byName,
    tempIdFromSavedId,
    createStorePublisher,
    overlayForeignKeys,
    itemDefinesFunction,
    onInvalidate,
    onEval,
    () => {},
    false,
    true
  )
  HarnessItem = route.HarnessItem
  const storePublisher: ReturnType<typeof createStorePublisher> = route.storePublisher
  const foreignStoreKeys: (name: string) => string[] = route.foreignStoreKeys
  const hiddenItemChangedRemotely: (name: string, changeType: string) => void = route.hiddenItemChangedRemotely

  const recordWrite = (op: 'create' | 'update', id: string, data: Record<string, any>) => {
    const cipher = String(data.cipher ?? '')
    const parsed = JSON.parse(cipher.replace(/^cipher:\d+:/, ''))
    const ack = deferred<void>()
    const entry: IssuedWrite = {
      op,
      id,
      cipher,
      name: parsed.name,
      item: parsed.item,
      ack,
      settled: false,
    }
    const origResolve = ack.resolve
    const origReject = ack.reject
    ack.resolve = v => {
      entry.settled = true
      origResolve(v)
    }
    ack.reject = e => {
      entry.settled = true
      origReject(e)
    }
    writes.push(entry)
    return ack.promise
  }

  const deps: HiddenPersistenceDeps = {
    index: () => idx,
    foreignKeys: foreignStoreKeys,
    // mimics production encryptItem: mutates in place, nulls text/attr, carries JSON in cipher,
    // behind a per-write counter (production's IV is random: two writes of one state differ)
    encryptState: async state => {
      const encrypted: any = state
      encrypted.cipher = `cipher:${++cipherSeq}:` + state.text
      encrypted.text = null
      encrypted.attr = null
      return encrypted
    },
    acquireSecret: opts.acquireSecret ?? (async () => {}),
    armEcho: (id, cipher) => ingress.armEcho(id, cipher),
    notifyFailure: (name, error) => void failures.push({ name, error }),
    reconcileOwner: name => storePublisher.reconcileOwner(name),
    updateDoc: (id, data) => recordWrite('update', id, data),
    createDoc: (id, data) => recordWrite('create', id, data),
    newDocId: () => 'doc' + ++docSeq,
    gate: () => ingress.gate(),
    receiptFrontier: id => ingress.receiptFrontier(id),
    whenActionable: () => ingress.whenActionable(),
    whenWritable: () => ingress.whenWritable(),
    // exact Lodash adoption adapter from src/routes/index.svelte
    adopt: (pending, found) => void _.defaultsDeep(pending.item, found.item),
    syncOwner: (name, state): undefined => void storePublisher.syncOwner(name, state),
    invalidateAuthority: () => {},
    // these rows update seeded stores on an ordinary page (`confirmsUpdates` false below): no build
    // asks for its target, and a row that makes one ask has to bring the real answer with it
    confirmTarget: async () => {
      throw new Error('confirmTarget is not part of these rows')
    },
    registerTargetRow: (wrapper, mergeAdoptedFor) => void registerHidden(idx, wrapper, mergeAdoptedFor),
    newTempId: () => 'temp' + ++tempSeq,
    readonly: () => readonly,
    confirmsUpdates: false,
  }

  const controller = createHiddenPersistence(deps)
  route.setHiddenPersistence(controller)

  const addItem = (
    id: string,
    savedId: string,
    initial?: { docId: string; state: Record<string, any> },
    extra: Record<string, any> = {}
  ) => {
    const name = 'global_store_' + savedId
    const raw: any = { id, savedId, listen: false, deepasync: false, dependents: [], ...extra }
    if (initial) {
      const wrapper: HiddenWrapper = { id: initial.docId, name, item: _.cloneDeep(initial.state) }
      idx.byId.set(wrapper.id, wrapper)
      idx.byName.set(name, wrapper)
      raw.global_store = _.cloneDeep(initial.state)
    }
    items.push(raw)
    listeners.add(id)
    return { raw, api: _item(id), name }
  }

  const openDelivery = (docId: string, cipher?: string) =>
    ingress.open(docId, cipher ?? `cipher:remote:${docId}:${++deliverySeq}`)

  const readyDelivery = (
    handle: DeliveryHandle,
    kind: 'added' | 'modified' | 'removed',
    wrapper: HiddenWrapper
  ) => {
    handle.ready(() => {
      // IN-TURN, as src/hidden_delivery.ts does: the affected names are read from the index as it
      // stands in this delivery's reserved turn
      const before = controller.nameForDocument(wrapper.id)
      return controller.applyRemote(kind == 'removed' ? [before] : [before, wrapper.name], () => {
        if (kind == 'removed') {
          const { removed } = removeHidden(idx, wrapper.id)
          if (removed) hiddenItemChangedRemotely(removed.name, 'removed')
          return
        }
        const res = kind == 'added' ? applyRemoteAdded(idx, wrapper) : applyRemoteModified(idx, wrapper)
        if (res.applied) hiddenItemChangedRemotely(wrapper.name, kind)
      })
    })
    // a throw inside the apply callback settles the delivery as 'blocked' and is otherwise unseen
    // (src/hidden_ingress.ts), so no row goes on after a delivery that did not apply
    return handle.done.then(outcome => {
      expect(outcome).toBe('applied')
      return outcome
    })
  }

  const deliverModified = async (docId: string, name: string, state: any, cipher?: string) => {
    const handle = openDelivery(docId, cipher)
    const outcome = await readyDelivery(handle, 'modified', { id: docId, name, item: _.cloneDeep(state) })
    await checkpoint()
    return outcome
  }

  const deliverEcho = (w: IssuedWrite) => deliverModified(w.id, w.name, w.item, w.cipher)

  const ackWrite = async (w: IssuedWrite) => {
    w.ack.resolve()
    await checkpoint()
  }

  const settleOpenWrites = async () => {
    for (let i = 0; i < writes.length && i < 10; i++) {
      const w = writes[i]
      if (w.settled) continue
      await deliverEcho(w)
      await ackWrite(w)
    }
  }

  const fireTimers = async (pred: (t: TimerEntry) => boolean = () => true) => {
    for (const t of timers.slice()) {
      if (!t.fired && pred(t)) {
        t.fired = true
        t.fn()
      }
    }
    await checkpoint()
  }

  // the WHOLE observable state of one item's store: every row ends with one assertion on it
  const view = (raw: any, name: string) => ({
    owner: raw.global_store,
    index: idx.byName.get(name)?.item,
    payloads: writes.map(w => w.item),
    localCallbacks: callbacks.filter(c => !c.remote).length,
    remoteCallbacks: callbacks.filter(c => c.remote).map(c => c.observed),
    owes: controller.owes(name),
    pendingTimers: timers.filter(t => !t.fired).length,
    errors,
    failures,
  })

  return {
    idx,
    ingress,
    controller,
    writes,
    view,
    addItem,
    openDelivery,
    readyDelivery,
    deliverModified,
    deliverEcho,
    ackWrite,
    settleOpenWrites,
    fireTimers,
  }
}

// Exact store-mutation shapes of _snooze (lines 1972-1982) and _unsnooze (lines 2069-2080)
// in external/mind.items/todoer.js at 9958671 (kept inline so mind.page's standalone unit
// suite does not read across repository boundaries).
const SNOOZE_SOMEDAY = Number.MAX_SAFE_INTEGER
const isSomeday = (until: number) => until === SNOOZE_SOMEDAY
const snoozeCount = (store: any) =>
  typeof store?.snooze_count == 'number' && Number.isFinite(store.snooze_count) && store.snooze_count > 0
    ? Math.floor(store.snooze_count)
    : 0

function todoerSnooze(
  api: any,
  { time, notify = false, now, surfaced = 0 }: { time: number; notify?: boolean; now: number; surfaced?: number }
) {
  const store = (api.global_store._todoer ??= {})
  store.snoozed = time
  if (notify && !isSomeday(time)) store.notify = true
  else delete store.notify
  store.snooze_count = snoozeCount(store) + 1
  if (!(typeof store.snooze_first == 'number' && Number.isFinite(store.snooze_first) && store.snooze_first > 0))
    store.snooze_first = now
  delete store.wake
  if (surfaced > 0 && !(store.bell >= surfaced)) store.bell = surfaced
}

function todoerUnsnooze(
  api: any,
  manual: boolean,
  { wake = null, now, surfaced = 0 }: { wake?: string | null; now: number; surfaced?: number }
) {
  const store = (api.global_store._todoer ??= {})
  _.merge(store, { snoozed: 0, unsnoozed: now })
  if (manual) delete store.notify
  if (wake == 'owner') {
    store.wake = { by: 'owner', at: now, surfaced: Number.isFinite(surfaced) ? surfaced : 0 }
  } else if (wake) {
    store.wake = { by: wake, at: now }
  } else {
    delete store.wake
  }
}

const T0 = 1_700_000_000_000
const T_INIT = T0 + 86_400_000
const T_UNSNOOZE = T0 + 10_000
const T_SNOOZE = T0 + 10_200
const T3D = T_SNOOZE + 3 * 86_400_000

const INITIAL_SNOOZE = { _todoer: { snoozed: T_INIT, snooze_count: 1, snooze_first: T0 } }
const EXPECTED_UNSNOOZE = {
  _todoer: {
    snoozed: 0,
    unsnoozed: T_UNSNOOZE,
    snooze_count: 1,
    snooze_first: T0,
    wake: { by: 'owner', at: T_UNSNOOZE, surfaced: 0 },
  },
}
const EXPECTED_RESNOOZE = {
  _todoer: {
    snoozed: T3D,
    unsnoozed: T_UNSNOOZE,
    snooze_count: 2,
    snooze_first: T0,
  },
}
// fault 2's outcome on the released code: the snooze with the wake record that it deleted
const WAKE_RESTORED = { _todoer: { ...EXPECTED_RESNOOZE._todoer, wake: EXPECTED_UNSNOOZE._todoer.wake } }

// A fault row ends here, in two steps. FIRST the outcome of the released code, given as the correct
// outcome with `faulty` laid over it: the row reproduces the fault itself on every run, and a failure
// up to here is a real one, since the test is not marked yet. THEN test.fail(), which marks the whole
// running test from there on, and the correct outcome, which that same state cannot meet. A fix
// removes the released outcome and the mark together: `expect(state).toStrictEqual(correct)`, or the
// row's own `assertCorrect` where the correct outcome leaves something open.
const RELEASED = 'the outcome of the released code'
type StoreView = ReturnType<ReturnType<typeof createHarness>['view']>
function expectFault(
  state: StoreView,
  correct: Partial<StoreView>,
  faulty: Partial<StoreView>,
  assertCorrect: () => void = () => expect(state).toStrictEqual(correct)
) {
  expect(state, RELEASED).toStrictEqual({ ...correct, ...faulty })
  test.fail()
  assertCorrect()
}

// ============================================================================
// Fault 1: a newer unsaved owner write is overwritten before its save task runs
// ============================================================================

test('fault 1(a): acknowledgement after applied echo drops an unsaved snooze', async () => {
  // Fault 1(a): reconcileOwner at settlement overwrites a newer unsaved owner write.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()
  expect(h.writes).toHaveLength(1)

  await h.deliverEcho(h.writes[0])

  // New snooze in memory; its save_global_store task has not run yet.
  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  expect(_.pick(h.view(raw, name), ['owner', 'pendingTimers'])).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    pendingTimers: 1,
  })

  // Earlier write's acknowledgement triggers reconcileOwner before the new save task runs.
  await h.ackWrite(h.writes[0])
  await h.fireTimers()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the older state stands everywhere and the snooze is never issued
    { owner: EXPECTED_UNSNOOZE, index: EXPECTED_UNSNOOZE, payloads: [EXPECTED_UNSNOOZE], localCallbacks: 1 }
  )
})

test('fault 1(b): late echo after acknowledgement drops an unsaved snooze', async () => {
  // Fault 1(b): delivery handler with nothing owed overwrites a newer unsaved owner write.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()
  expect(h.writes).toHaveLength(1)

  // Earlier write settles before its echo arrives, clearing owes().
  await h.ackWrite(h.writes[0])
  expect(h.controller.owes(name)).toBe(false)

  // New snooze in memory; its save_global_store task has not run yet.
  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  expect(_.pick(h.view(raw, name), ['owner', 'pendingTimers'])).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    pendingTimers: 1,
  })

  // Late echo of the unsnooze arrives while nothing is owed.
  await h.deliverEcho(h.writes[0])
  await h.fireTimers()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the older state stands everywhere, reported to listeners as a remote change,
    // and the snooze is never issued
    {
      owner: EXPECTED_UNSNOOZE,
      index: EXPECTED_UNSNOOZE,
      payloads: [EXPECTED_UNSNOOZE],
      localCallbacks: 1,
      remoteCallbacks: [EXPECTED_UNSNOOZE],
    }
  )
})

test('fault 1(c): unrelated delivery releasing a queued build drops an unsaved snooze', async () => {
  // Fault 1(c): older build's syncOwner publication overwrites a newer unsaved owner write even while owed.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  // Unrelated delivery holds the ingress gate pending.
  const hold = h.openDelivery('unrelated', 'cipher:unrelated')

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()
  expect(h.writes).toHaveLength(0)
  expect(h.controller.owes(name)).toBe(true)

  // New snooze in memory; its save_global_store task has not run yet.
  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  expect(_.pick(h.view(raw, name), ['owner', 'pendingTimers'])).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    pendingTimers: 1,
  })

  // Releasing the unrelated delivery lets the queued unsnooze build run syncOwner.
  hold.ready(async () => {})
  await hold.done
  await checkpoint()

  await h.fireTimers()
  await h.settleOpenWrites()

  const state = h.view(raw, name)
  const correct = {
    owner: EXPECTED_RESNOOZE,
    index: EXPECTED_RESNOOZE,
    localCallbacks: 2,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  }
  expectFault(
    state,
    correct,
    // the released code: the older build's state stands everywhere and the snooze is never issued
    { owner: EXPECTED_UNSNOOZE, index: EXPECTED_UNSNOOZE, payloads: [EXPECTED_UNSNOOZE], localCallbacks: 1 },
    // a fix may issue the unsnooze before the snooze, or the snooze alone
    () => {
      expect([[EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE], [EXPECTED_RESNOOZE]]).toContainEqual(state.payloads)
      expect(_.omit(state, 'payloads')).toStrictEqual(correct)
    }
  )
})

// ============================================================================
// Fault 2: adoption merge (_.defaultsDeep) restores fields deleted by a newer write
// ============================================================================

test('fault 2: save-first snooze held across unsnooze echo restores deleted wake', async () => {
  // Fault 2: _.defaultsDeep adoption restores wake deleted by a snooze when a save-first build is held across the prior echo.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()
  await h.ackWrite(h.writes[0])

  // Echo of the unsnooze opens (holding the gate) before the new snooze saves.
  const echo1 = h.openDelivery('h1', h.writes[0].cipher)

  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  await h.fireTimers() // save-first: queued behind echo1
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    owes: true,
    payloads: [EXPECTED_UNSNOOZE],
  })

  // Echo applies, replacing the holder with the unsnooze state (carrying wake), then releases the build.
  await h.readyDelivery(echo1, 'modified', { id: 'h1', name, item: _.cloneDeep(h.writes[0].item) })
  await checkpoint()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the snooze is issued with the wake record that it deleted
    { owner: WAKE_RESTORED, index: WAKE_RESTORED, payloads: [EXPECTED_UNSNOOZE, WAKE_RESTORED] }
  )
})

test('fault 2: save-first unchecked snooze held across checked snooze echo restores deleted notify', async () => {
  // Fault 2: _.defaultsDeep adoption restores notify deleted by an unchecked snooze when held across the checked snooze echo.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: {} })

  const checkedSnooze = {
    _todoer: { snoozed: T_INIT, notify: true, snooze_count: 1, snooze_first: T0 },
  }
  const uncheckedSnooze = {
    _todoer: { snoozed: T3D, snooze_count: 2, snooze_first: T0 },
  }
  const notifyRestored = { _todoer: { ...uncheckedSnooze._todoer, notify: true } }

  todoerSnooze(api, { time: T_INIT, notify: true, now: T0 })
  await h.fireTimers()
  await h.ackWrite(h.writes[0])

  const echo1 = h.openDelivery('h1', h.writes[0].cipher)

  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  await h.fireTimers()
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: uncheckedSnooze,
    owes: true,
    payloads: [checkedSnooze],
  })

  await h.readyDelivery(echo1, 'modified', { id: 'h1', name, item: _.cloneDeep(h.writes[0].item) })
  await checkpoint()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: uncheckedSnooze,
      index: uncheckedSnooze,
      payloads: [checkedSnooze, uncheckedSnooze],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the unchecked snooze is issued with the notify flag that it deleted
    { owner: notifyRestored, index: notifyRestored, payloads: [checkedSnooze, notifyRestored] }
  )
})

test('fault 2: save-first cleared store held across prior echo restores removed keys', async () => {
  // Fault 2: _.defaultsDeep adoption restores all keys of a store cleared to {} when held across the prior echo.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { seed: 0 } })
  const filled = { a: 1, nested: { b: 2 } }

  api.global_store = _.cloneDeep(filled)
  await h.fireTimers()
  await h.ackWrite(h.writes[0])

  const echo1 = h.openDelivery('h1', h.writes[0].cipher)

  api.global_store = {}
  await h.fireTimers()
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: {},
    owes: true,
    payloads: [filled],
  })

  await h.readyDelivery(echo1, 'modified', { id: 'h1', name, item: _.cloneDeep(h.writes[0].item) })
  await checkpoint()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: {},
      index: {},
      payloads: [filled, {}],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the cleared store is issued with every key that it removed
    { owner: filled, index: filled, payloads: [filled, filled] }
  )
})

test('fault 2: save-first shortened array held across prior echo restores dropped tail', async () => {
  // Fault 2: _.defaultsDeep adoption merges arrays by index and restores the dropped tail when held across the prior echo.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { list: [0] } })

  api.global_store.list = [1, 2, 3]
  await h.fireTimers()
  await h.ackWrite(h.writes[0])

  const echo1 = h.openDelivery('h1', h.writes[0].cipher)

  api.global_store.list = [1, 2]
  await h.fireTimers()
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: { list: [1, 2] },
    owes: true,
    payloads: [{ list: [1, 2, 3] }],
  })

  await h.readyDelivery(echo1, 'modified', { id: 'h1', name, item: _.cloneDeep(h.writes[0].item) })
  await checkpoint()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: { list: [1, 2] },
      index: { list: [1, 2] },
      payloads: [{ list: [1, 2, 3] }, { list: [1, 2] }],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the shortened list is issued with the tail that it dropped
    { owner: { list: [1, 2, 3] }, index: { list: [1, 2, 3] }, payloads: [{ list: [1, 2, 3] }, { list: [1, 2, 3] }] }
  )
})

test('fault 2: a deletion held behind a remote delivery that adds a key is issued with the deleted key', async () => {
  // Fault 2: _.defaultsDeep adoption restores a key that the held write deleted when a delivery from
  // elsewhere (no echo of ours) adds an unseen key beside it: the new key is to be adopted, the deleted
  // one is not to come back.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { a: 1, b: 2 } })

  // A delivery from elsewhere opens (holding the gate) before the local deletion saves.
  const remote = h.openDelivery('h1')
  delete api.global_store.b
  await h.fireTimers() // save-first: queued behind the remote delivery
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: { a: 1 },
    owes: true,
    payloads: [],
  })

  // It applies with the deleted key still there and a new key beside it, then releases the build.
  await h.readyDelivery(remote, 'modified', { id: 'h1', name, item: { a: 1, b: 2, c: 3 } })
  await checkpoint()
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: { a: 1, c: 3 },
      index: { a: 1, c: 3 },
      payloads: [{ a: 1, c: 3 }],
      localCallbacks: 1,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the deletion is issued with the key that it deleted
    { owner: { a: 1, b: 2, c: 3 }, index: { a: 1, b: 2, c: 3 }, payloads: [{ a: 1, b: 2, c: 3 }] }
  )
})

// ============================================================================
// Fault 3: an edit that equals the stale index is taken for no edit
// ============================================================================

test('fault 3: an edit back to the stale index value is dropped while the owner was left as written', async () => {
  // Fault 3: save_global_store compares the owner with the applied index, not with what was last
  // accepted: after "owner left as written" an edit back to the index's stale value looks unmodified.
  // See vault issues/A Snooze Right After An Unsnooze Read No Snooze Time Once In A Browser Row.md
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  api.global_store.v = 3
  await h.fireTimers()

  // Echo of 2 applies while 3 is owed; both acknowledge before the echo of 3: owner 3, index 2.
  await h.deliverEcho(h.writes[0])
  await h.ackWrite(h.writes[0])
  await h.ackWrite(h.writes[1])
  expect(_.pick(h.view(raw, name), ['owner', 'index', 'owes'])).toStrictEqual({
    owner: { v: 3 },
    index: { v: 2 },
    owes: false,
  })

  // An intentional edit back to 2; its save task runs before the late echo of 3.
  api.global_store.v = 2
  expect(_.pick(h.view(raw, name), ['owner', 'pendingTimers'])).toStrictEqual({ owner: { v: 2 }, pendingTimers: 1 })
  await h.fireTimers()
  await h.deliverEcho(h.writes[1])
  await h.settleOpenWrites()

  expectFault(
    h.view(raw, name),
    {
      owner: { v: 2 },
      index: { v: 2 },
      payloads: [{ v: 2 }, { v: 3 }, { v: 2 }],
      localCallbacks: 3,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    },
    // the released code: the edit is never issued, and the late echo of 3 comes back over it,
    // reported to listeners as a remote change
    {
      owner: { v: 3 },
      index: { v: 3 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
      remoteCallbacks: [{ v: 3 }],
    }
  )
})

// ============================================================================
// Controls: pass today on released code and must keep passing under any fix
// ============================================================================

test('control 1(a): running the new save task before acknowledgement keeps the snooze', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()
  await h.deliverEcho(h.writes[0])

  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  await h.fireTimers() // runs BEFORE ack1

  await h.ackWrite(h.writes[0])
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    index: EXPECTED_RESNOOZE,
    payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
    localCallbacks: 2,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control 1(b): running the new save task before the late echo keeps the snooze', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()
  await h.ackWrite(h.writes[0])

  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  await h.fireTimers() // runs BEFORE echo1

  await h.deliverEcho(h.writes[0])
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    index: EXPECTED_RESNOOZE,
    payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
    localCallbacks: 2,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control 1(c): running the new save task before the held build releases issues only the snooze', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

  const hold = h.openDelivery('unrelated', 'cipher:unrelated')

  todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
  await h.fireTimers()

  todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
  await h.fireTimers() // supersedes before hold releases

  hold.ready(async () => {})
  await hold.done
  await checkpoint()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual({
    owner: EXPECTED_RESNOOZE,
    index: EXPECTED_RESNOOZE,
    payloads: [EXPECTED_RESNOOZE],
    localCallbacks: 2,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: a read after the owner was left as written keeps a remote update without replaying', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  api.global_store.v = 3
  await h.fireTimers()
  expect(h.writes.map(w => w.item)).toStrictEqual([{ v: 2 }, { v: 3 }])

  // Echo of 2 applies while 3 is owed; both acknowledge before echo of 3 arrives.
  await h.deliverEcho(h.writes[0])
  await h.ackWrite(h.writes[0])
  await h.ackWrite(h.writes[1])
  expect({ owner: raw.global_store, index: h.idx.byName.get(name)?.item, owes: h.controller.owes(name) }).toStrictEqual(
    { owner: { v: 3 }, index: { v: 2 }, owes: false }
  )

  // Only a read of item.global_store (arms the deferred save task without modifying memory).
  void api.global_store

  // Exact echo of 3 followed by remote 4 opened before draining.
  const echo3 = h.openDelivery('h1', h.writes[1].cipher)
  const remote4 = h.openDelivery('h1')
  const d3 = h.readyDelivery(echo3, 'modified', { id: 'h1', name, item: { v: 3 } })
  const d4 = h.readyDelivery(remote4, 'modified', { id: 'h1', name, item: { v: 4 } })
  await Promise.all([d3, d4])
  await checkpoint()

  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual({
    owner: { v: 4 },
    index: { v: 4 },
    payloads: [{ v: 2 }, { v: 3 }],
    localCallbacks: 2,
    remoteCallbacks: [{ v: 4 }],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: a read after a blocked echo left the owner as written keeps the healing remote update', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  api.global_store.v = 3
  await h.fireTimers()

  await h.deliverEcho(h.writes[0])

  // Exact echo of 3 blocks; acknowledging 3 leaves the owner as written with owes === false.
  const echo3 = h.openDelivery('h1', h.writes[1].cipher)
  echo3.block()
  await echo3.done
  const blockedWarnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: any[]) => void blockedWarnings.push(args.map(String).join(' '))
  try {
    await h.ackWrite(h.writes[0])
    await h.ackWrite(h.writes[1])
  } finally {
    console.warn = realWarn
  }
  expect(blockedWarnings.some(w => w.includes('owner left as written'))).toBe(true)
  expect({
    owner: raw.global_store,
    index: h.idx.byName.get(name)?.item,
    owes: h.controller.owes(name),
    gate: h.ingress.gate(),
  }).toStrictEqual({
    owner: { v: 3 },
    index: { v: 2 },
    owes: false,
    gate: 'blocked',
  })

  // Only a read of item.global_store, then a higher remote 4 heals the block, then the timer runs.
  void api.global_store
  await h.deliverModified('h1', name, { v: 4 })
  await h.fireTimers()

  expect({ ...h.view(raw, name), gate: h.ingress.gate() }).toStrictEqual({
    owner: { v: 4 },
    index: { v: 4 },
    payloads: [{ v: 2 }, { v: 3 }],
    localCallbacks: 2,
    remoteCallbacks: [{ v: 4 }],
    owes: false,
    gate: 'writable',
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: a read-armed pending task lets a delivery bring the owner in step without writing', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  void api.global_store // arms save_global_store with no edit
  await h.deliverModified('h1', name, { v: 2 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual({
    owner: { v: 2 },
    index: { v: 2 },
    payloads: [],
    localCallbacks: 0,
    remoteCallbacks: [{ v: 2 }],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: a read-armed pending task lets a settlement bring the owner in step without writing', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  await h.deliverEcho(h.writes[0])
  // A newer remote 3 lands in the index while write 2 is still owed (owner stays at 2).
  await h.deliverModified('h1', name, { v: 3 })

  void api.global_store // read-only pending task while owner=2, index=3
  await h.ackWrite(h.writes[0]) // reconcileOwner brings owner to 3
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual({
    owner: { v: 3 },
    index: { v: 3 },
    payloads: [{ v: 2 }],
    localCallbacks: 1,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: a read-armed pending task lets a build bring the owner in step without writing', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { a: 1 } })

  const hold = h.openDelivery('unrelated', 'cipher:unrelated')
  api.global_store.a = 2
  await h.fireTimers()

  // Remote adds unseen key b while the build is parked behind hold.
  await h.deliverModified('h1', name, { a: 1, b: 9 })

  void api.global_store // read-only pending task while owner lacks b
  hold.ready(async () => {})
  await hold.done
  await checkpoint() // build adopts b: 9, syncOwner updates owner to { a: 2, b: 9 }, issues once

  await h.fireTimers()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual({
    owner: { a: 2, b: 9 },
    index: { a: 2, b: 9 },
    payloads: [{ a: 2, b: 9 }],
    localCallbacks: 1,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: JSON-normalizable values saved while a build is held issue one write without extra attempts', async () => {
  const MAX_SECRET_ATTEMPTS = 4
  const cases: Array<{ label: string; mutate: (store: any) => void; expected: Record<string, any> }> = [
    {
      label: 'undefined field',
      mutate: s => Object.assign(s, { v: 3, optional: undefined }),
      expected: { v: 3 },
    },
    {
      label: 'nested Date',
      mutate: s => Object.assign(s, { v: 3, nested: { when: new Date('2026-01-02T03:04:05.000Z') } }),
      expected: { v: 3, nested: { when: '2026-01-02T03:04:05.000Z' } },
    },
    {
      label: 'NaN',
      mutate: s => Object.assign(s, { v: 3, bad: NaN }),
      expected: { v: 3, bad: null },
    },
    {
      label: 'sparse array',
      mutate: s => {
        const sparse: any[] = []
        sparse[2] = 'x'
        Object.assign(s, { v: 3, sparse })
      },
      expected: { v: 3, sparse: [null, null, 'x'] },
    },
  ]

  for (const c of cases) {
    let secretCalls = 0
    let parked = false
    const extraAttempt = deferred<void>()
    const h = createHarness({
      acquireSecret: async () => {
        secretCalls++
        if (secretCalls >= MAX_SECRET_ATTEMPTS) {
          parked = true
          await extraAttempt.promise
        }
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    api.global_store.v = 2
    await h.fireTimers()

    // Write the normalizable value and run its save task while the gate is still held:
    // controller localIntent holds the JSON-normalized state while raw.global_store still
    // holds the raw JS value; arming a pending task via a read exposes any raw-vs-normalized
    // self-supersession loop the instant hold releases.
    c.mutate(api.global_store)
    await h.fireTimers()
    void api.global_store

    hold.ready(async () => {})
    await hold.done
    await checkpoint()

    expect(parked, `${c.label}: unexpected extra attempt was never reached`).toBe(false)
    expect(secretCalls, `${c.label}: secret acquisition count`).toBeLessThan(MAX_SECRET_ATTEMPTS)
    expect(h.writes.map(w => w.item), `${c.label}: one normalized write issued on release`).toStrictEqual([c.expected])

    // Settle the echo before running the trailing read timer (on released code, _.defaultsDeep
    // copies an own undefined key back onto holder.item until the JSON echo normalizes the index).
    await h.settleOpenWrites()
    await h.fireTimers()

    expect(h.view(raw, name), c.label).toStrictEqual({
      owner: c.expected,
      index: c.expected,
      payloads: [c.expected],
      localCallbacks: 2,
      remoteCallbacks: [],
      owes: false,
      pendingTimers: 0,
      errors: [],
      failures: [],
    })
  }
})

test('control: a foreign key delivered while a write is owed is taken by the owner and carried by the write', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', {
    docId: 'h1',
    state: { mine: 1, _agent: { status: 'idle' } },
  })

  const hold = h.openDelivery('unrelated', 'cipher:unrelated')
  api.global_store.mine = 2
  await h.fireTimers()

  // Bridge delivers an updated foreign _agent key while this tab's write is owed.
  await h.deliverModified('h1', name, { mine: 1, _agent: { status: 'running', run: 'r1' } })

  // Immediately while still owed: owner keeps its local write and takes the foreign key.
  expect(_.pick(h.view(raw, name), ['owner', 'remoteCallbacks', 'owes'])).toStrictEqual({
    owner: { mine: 2, _agent: { status: 'running', run: 'r1' } },
    remoteCallbacks: [],
    owes: true,
  })

  hold.ready(async () => {})
  await hold.done
  await checkpoint()
  await h.settleOpenWrites()

  const expected = { mine: 2, _agent: { status: 'running', run: 'r1' } }
  expect(h.view(raw, name)).toStrictEqual({
    owner: expected,
    index: expected,
    payloads: [expected],
    localCallbacks: 1,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: an edit through _global_store without save_global_store is not saved by a delivery', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api._global_store.v = 2
  await h.deliverModified('h1', name, { v: 3 })

  expect(h.view(raw, name)).toStrictEqual({
    owner: { v: 3 },
    index: { v: 3 },
    payloads: [],
    localCallbacks: 0,
    remoteCallbacks: [{ v: 3 }],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: an edit through _global_store without save_global_store is not saved by a settlement', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  await h.deliverEcho(h.writes[0])

  api._global_store.v = 99
  await h.ackWrite(h.writes[0])

  // nothing changed remotely, so whether this publication puts the accepted state back over the
  // unsaved edit is left open: the released code does, by the very publication that drops a write
  // in fault 1, and a fix may keep the edit in memory. What is pinned: nothing of it is saved
  const state = h.view(raw, name)
  expect([{ v: 2 }, { v: 99 }]).toContainEqual(state.owner)
  expect(_.omit(state, 'owner')).toStrictEqual({
    index: { v: 2 },
    payloads: [{ v: 2 }],
    localCallbacks: 1,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: an edit through _global_store without save_global_store is not saved by a build', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  const hold = h.openDelivery('unrelated', 'cipher:unrelated')
  api.global_store.v = 2
  await h.fireTimers()

  api._global_store.v = 99
  hold.ready(async () => {})
  await hold.done
  await checkpoint()
  await h.settleOpenWrites()

  // nothing changed remotely, so whether this publication puts the accepted state back over the
  // unsaved edit is left open: the released code does, by the very publication that drops a write
  // in fault 1, and a fix may keep the edit in memory. What is pinned: nothing of it is saved
  const state = h.view(raw, name)
  expect([{ v: 2 }, { v: 99 }]).toContainEqual(state.owner)
  expect(_.omit(state, 'owner')).toStrictEqual({
    index: { v: 2 },
    payloads: [{ v: 2 }],
    localCallbacks: 1,
    remoteCallbacks: [],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})

test('control: in the read-only mode of the controller an edit is not saved and a delivery still reaches the owner', async () => {
  // `readonly: true` is the controller's own defensive mode, handed in here: the row does not drive
  // the route's own wiring of a read-only page
  const h = createHarness({ readonly: true })
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.deliverModified('h1', name, { v: 3 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual({
    owner: { v: 3 },
    index: { v: 3 },
    payloads: [],
    localCallbacks: 0,
    remoteCallbacks: [{ v: 3 }],
    owes: false,
    pendingTimers: 0,
    errors: [],
    failures: [],
  })
})
