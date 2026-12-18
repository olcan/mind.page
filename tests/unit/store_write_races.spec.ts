import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import _ from 'lodash'
import ts from 'typescript'
import { createHiddenIngress, type DeliveryHandle } from '../../src/hidden_ingress.js'
import {
  createHiddenPersistence,
  type HiddenPersistenceDeps,
} from '../../src/hidden_persistence.js'
import type { ClassifiedRow } from '../../src/hidden_confirm.js'
import { createStorePublisher } from '../../src/hidden_publish.js'
import {
  applyRemoteAdded,
  applyRemoteModified,
  classifyInvalidHidden,
  isQuarantined,
  quarantineNonCanonical,
  registerHidden,
  removeHidden,
  repairNameIndex,
  type HiddenIndex,
  type HiddenWrapper,
} from '../../src/hidden.js'

// Verifies the narrowed store-layer publication and 3-way adoption fix:
// - ONE remembered plain-JSON baseline per store name (`known`) in src/hidden_publish.ts so equal
//   echoes/settlements/builds no-op, foreign-only bridge deliveries overlay live without clobbering
//   unsaved ordinary edits, and edits back to a stale index value after "owner left as written" save;
// - 3-way `mergeUnseen(intent, found, base, fillDefaults)` over plain-object keys (with zero-clone
//   `unionMergeBase` across generations still awaiting issue) in src/hidden_persistence.ts so deleted
//   plain-object fields stay deleted while genuinely unseen remote fields and later re-additions after
//   an issued write survive; pairs with a list on either side use released `_.defaultsDeep` by position;
// - six explicit `recorded limit:` rows pinning pre-existing released-code limits left out of scope.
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
  let readonly = initReadonly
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
    setReadonly: (v: boolean) => { readonly = v },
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
  'busyItemLabel',
  'busyRecord',
  'withBusy',
  'invalidateElemCache',
  'itemStore',
  'hiddenItemsByName',
  'tempIdFromSavedId',
  'createStorePublisher',
  'itemDefinesFunction',
  'onInvalidate',
  'onEval',
  'checkFocus',
  'initAnonymous',
  'initInitialized',
  'initReadonly',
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
  confirmsUpdates?: boolean
  acquireSecret?: () => Promise<void>
  encryptState?: (state: any, next: (state: any) => Promise<Record<string, any>>) => Promise<Record<string, any>>
  beforeWrite?: HiddenPersistenceDeps['beforeWrite']
  confirmTarget?: HiddenPersistenceDeps['confirmTarget']
  onStoreChange?: (ctx: { listener: string; target: string; remote: boolean; api: any }) => unknown
}

function createHarness(opts: HarnessOptions = {}) {
  let readonly = opts.readonly ?? false
  const idx: HiddenIndex = { byId: new Map(), byName: new Map(), quarantined: new Set<string>() }
  const ingress = createHiddenIngress()
  const tempIdFromSavedId = new Map<string, string>()
  const timers: TimerEntry[] = []
  const evalStack: string[] = []
  const items: any[] = []
  const localMap = new Map<string, string>()
  const writes: IssuedWrite[] = []
  const callbacks: StoreCallback[] = []
  const invalidations: Array<{ id: string; opts: any }> = []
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
  const onInvalidate = (id: string, invOpts: any) => {
    invalidations.push({ id, opts: invOpts })
  }
  const onEval = (listenerId: string, code: string) => {
    const m = code.match(/^_on_global_store_change\('([^']+)',(true|false)\)$/)
    if (m) {
      const target = m[1]
      const remote = m[2] == 'true'
      callbacks.push({
        listener: listenerId,
        target,
        remote,
        observed: _.cloneDeep(item(target).global_store),
      })
      return opts.onStoreChange?.({ listener: listenerId, target, remote, api: _item(target) })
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
    (id: string) => 'id:' + id,
    { start() {}, end() {} },
    (_l: string, fn: () => any) => fn(),
    () => {},
    itemStore,
    idx.byName,
    tempIdFromSavedId,
    createStorePublisher,
    itemDefinesFunction,
    onInvalidate,
    onEval,
    () => {},
    false,
    true,
    readonly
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
      const defaultEncrypt = async (s: any) => {
        const encrypted: any = s
        encrypted.cipher = `cipher:${++cipherSeq}:` + s.text
        encrypted.text = null
        encrypted.attr = null
        return encrypted
      }
      return opts.encryptState ? opts.encryptState(state, defaultEncrypt) : defaultEncrypt(state)
    },
    acquireSecret: opts.acquireSecret ?? (async () => {}),
    ...(opts.beforeWrite ? { beforeWrite: opts.beforeWrite } : {}),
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
    knownOwner: name => storePublisher.knownOwner(name),
    noteOwner: (name, state, ro, norm) => storePublisher.noteOwner(name, state, ro, norm),
    fillDefaults: (target, found) => void _.defaultsDeep(target, found),
    syncOwner: (name, state, force): undefined => void storePublisher.syncOwner(name, state, force),
    invalidateAuthority: () => {},
    // rows that stay on seeded updates never ask for confirmation; rows exercising creates or
    // not-found recovery pass a real `confirmTarget` answer
    confirmTarget:
      opts.confirmTarget ??
      (async () => {
        throw new Error('confirmTarget is not part of these rows')
      }),
    registerTargetRow: (wrapper, mergeAdoptedFor) => void registerHidden(idx, wrapper, mergeAdoptedFor),
    newTempId: () => 'temp' + ++tempSeq,
    readonly: () => readonly,
    confirmsUpdates: opts.confirmsUpdates ?? false,
  }

  const controller = createHiddenPersistence(deps)
  route.setHiddenPersistence(controller)

  const addItem = (
    id: string,
    savedId: string,
    initial?: { docId: string; state: Record<string, any>; lazy?: boolean },
    extra: Record<string, any> = {}
  ) => {
    const name = 'global_store_' + savedId
    const raw: any = { id, savedId, listen: false, deepasync: false, dependents: [], ...extra }
    if (initial) {
      const wrapper: HiddenWrapper = { id: initial.docId, name, item: _.cloneDeep(initial.state) }
      idx.byId.set(wrapper.id, wrapper)
      idx.byName.set(name, wrapper)
      // `lazy: true` leaves raw.global_store undefined, matching initialize() before first _global_store read
      if (!initial.lazy) raw.global_store = _.cloneDeep(initial.state)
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

  const deliverAdded = async (docId: string, name: string, state: any, cipher?: string) => {
    const handle = openDelivery(docId, cipher)
    const outcome = await readyDelivery(handle, 'added', { id: docId, name, item: _.cloneDeep(state) })
    await checkpoint()
    return outcome
  }

  const deliverModified = async (docId: string, name: string, state: any, cipher?: string) => {
    const handle = openDelivery(docId, cipher)
    const outcome = await readyDelivery(handle, 'modified', { id: docId, name, item: _.cloneDeep(state) })
    await checkpoint()
    return outcome
  }

  const deliverRemoved = async (docId: string, name: string, cipher?: string) => {
    const handle = openDelivery(docId, cipher)
    const outcome = await readyDelivery(handle, 'removed', { id: docId, name })
    await checkpoint()
    return outcome
  }

  const deliverEcho = (w: IssuedWrite) => deliverModified(w.id, w.name, w.item, w.cipher)

  const ackWrite = async (w: IssuedWrite) => {
    w.ack.resolve()
    await checkpoint()
  }

  const rejectWrite = async (w: IssuedWrite, error: unknown) => {
    w.ack.reject(error)
    await checkpoint()
  }

  const settleOpenWrites = async () => {
    for (let i = 0; i < writes.length && i < 10; i++) {
      const w = writes[i]
      if (w.settled) continue
      if (w.op == 'create') await deliverAdded(w.id, w.name, w.item, w.cipher)
      else await deliverEcho(w)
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
    storePublisher,
    writes,
    invalidations,
    view,
    addItem,
    openDelivery,
    readyDelivery,
    deliverAdded,
    deliverModified,
    deliverRemoved,
    deliverEcho,
    ackWrite,
    rejectWrite,
    settleOpenWrites,
    fireTimers,
    setReadonly: (v: boolean) => {
      readonly = v
      route.setReadonly(v)
    },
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
type StoreView = ReturnType<ReturnType<typeof createHarness>['view']>

// Common settled-state defaults for whole-state assertions.
const settled = (overrides: Partial<StoreView> = {}): StoreView => ({
  owner: {},
  index: {},
  payloads: [],
  localCallbacks: 0,
  remoteCallbacks: [],
  owes: false,
  pendingTimers: 0,
  errors: [],
  failures: [],
  ...overrides,
})

const confirmRows =
  (rows: Array<{ id: string; name: string; item: any; eligible?: boolean }>): HiddenPersistenceDeps['confirmTarget'] =>
  async (_name, hooks) => {
    const marker = hooks.captureReadMarker()
    const answer = new Map<string, ClassifiedRow>(
      rows.map(r => [
        r.id,
        {
          id: r.id,
          kind: 'hidden',
          name: r.name,
          wrapper: { id: r.id, name: r.name, item: _.cloneDeep(r.item) },
          eligible: r.eligible ?? true,
        },
      ])
    )
    return hooks.commit(answer, marker)
  }

const NORMALIZABLE_CASES: Array<{ label: string; mutate: (store: any) => void; expected: Record<string, any> }> = [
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

// ============================================================================
// Fault 1: a newer unsaved owner write survives across all three event orders
// ============================================================================

test('fault 1(a): acknowledgement after applied echo keeps an unsaved snooze', async () => {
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
    })
  )
})

test('fault 1(b): late echo after acknowledgement keeps an unsaved snooze', async () => {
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
    })
  )
})

test('fault 1(c): unrelated delivery releasing a queued build keeps an unsaved snooze', async () => {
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
  expect([[EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE], [EXPECTED_RESNOOZE]]).toContainEqual(state.payloads)
  expect(_.omit(state, 'payloads')).toStrictEqual(
    _.omit(
      settled({
        owner: EXPECTED_RESNOOZE,
        index: EXPECTED_RESNOOZE,
        localCallbacks: 2,
      }),
      'payloads'
    )
  )
})

// ============================================================================
// Fault 2: 3-way adoption keeps deleted fields deleted
// ============================================================================

const CHECKED_SNOOZE = { _todoer: { snoozed: T_INIT, notify: true, snooze_count: 1, snooze_first: T0 } }
const UNCHECKED_SNOOZE = { _todoer: { snoozed: T3D, snooze_count: 2, snooze_first: T0 } }
const FILLED_STORE = { a: 1, nested: { b: 2 } }

const HELD_ECHO_DELETION_CASES: Array<{
  title: string
  itemId: string
  initial: Record<string, any>
  firstEdit: (api: any) => void
  firstExpected: Record<string, any>
  secondEdit: (api: any) => void
  secondExpected: Record<string, any>
}> = [
  {
    title: 'fault 2: save-first snooze held across unsnooze echo keeps wake deleted',
    itemId: 'todo1',
    initial: INITIAL_SNOOZE,
    firstEdit: api => todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE }),
    firstExpected: EXPECTED_UNSNOOZE,
    secondEdit: api => todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE }),
    secondExpected: EXPECTED_RESNOOZE,
  },
  {
    title: 'fault 2: save-first unchecked snooze held across checked snooze echo keeps notify deleted',
    itemId: 'todo1',
    initial: {},
    firstEdit: api => todoerSnooze(api, { time: T_INIT, notify: true, now: T0 }),
    firstExpected: CHECKED_SNOOZE,
    secondEdit: api => todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE }),
    secondExpected: UNCHECKED_SNOOZE,
  },
  {
    title: 'fault 2: save-first cleared store held across prior echo keeps removed keys deleted',
    itemId: 'item1',
    initial: { seed: 0 },
    firstEdit: api => void (api.global_store = _.cloneDeep(FILLED_STORE)),
    firstExpected: FILLED_STORE,
    secondEdit: api => void (api.global_store = {}),
    secondExpected: {},
  },
]

for (const c of HELD_ECHO_DELETION_CASES) {
  test(c.title, async () => {
    const h = createHarness()
    const { raw, api, name } = h.addItem(c.itemId, c.itemId, { docId: 'h1', state: c.initial })

    c.firstEdit(api)
    await h.fireTimers()
    await h.ackWrite(h.writes[0])

    // Echo of write 1 opens (holding the gate) before the deleting write saves.
    const echo1 = h.openDelivery('h1', h.writes[0].cipher)

    c.secondEdit(api)
    await h.fireTimers() // save-first: queued behind echo1
    expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
      owner: c.secondExpected,
      owes: true,
      payloads: [c.firstExpected],
    })

    // Echo applies the prior state carrying the removed data, then releases the queued build.
    await h.readyDelivery(echo1, 'modified', { id: 'h1', name, item: _.cloneDeep(h.writes[0].item) })
    await checkpoint()
    await h.settleOpenWrites()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: c.secondExpected,
        index: c.secondExpected,
        payloads: [c.firstExpected, c.secondExpected],
        localCallbacks: 2,
      })
    )
  })
}

test('fault 2: a deletion held behind a remote delivery that adds a key adopts the new key without restoring the deleted key', async () => {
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { a: 1, c: 3 },
      index: { a: 1, c: 3 },
      payloads: [{ a: 1, c: 3 }],
      localCallbacks: 1,
    })
  )
})

// ============================================================================
// Fault 3: an edit back to the stale index value is saved after "owner left as written"
// ============================================================================

test('fault 3: an edit back to the stale index value is saved while the owner was left as written', async () => {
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 2 },
      index: { v: 2 },
      payloads: [{ v: 2 }, { v: 3 }, { v: 2 }],
      localCallbacks: 3,
    })
  )
})

// ============================================================================
// Controls: pass on released code and must keep passing under the fix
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
    })
  )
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      localCallbacks: 2,
    })
  )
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: EXPECTED_RESNOOZE,
      index: EXPECTED_RESNOOZE,
      payloads: [EXPECTED_RESNOOZE],
      localCallbacks: 2,
    })
  )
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 4 },
      index: { v: 4 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
      remoteCallbacks: [{ v: 4 }],
    })
  )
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
    ...settled({
      owner: { v: 4 },
      index: { v: 4 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
      remoteCallbacks: [{ v: 4 }],
    }),
    gate: 'writable',
  })
})

test('control: a read-armed pending task lets a delivery bring the owner in step without writing', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  void api.global_store // arms save_global_store with no edit
  await h.deliverModified('h1', name, { v: 2 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 2 },
      index: { v: 2 },
      remoteCallbacks: [{ v: 2 }],
    })
  )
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      payloads: [{ v: 2 }],
      localCallbacks: 1,
    })
  )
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { a: 2, b: 9 },
      index: { a: 2, b: 9 },
      payloads: [{ a: 2, b: 9 }],
      localCallbacks: 1,
    })
  )
})

test('control: JSON-normalizable values saved while a build is held issue one normalized write with bounded attempts', async () => {
  const MAX_SECRET_ATTEMPTS = 4
  for (const c of NORMALIZABLE_CASES) {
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

    // Write the normalizable value and run its save task while the gate is still held; arming a
    // trailing read task exposes any raw-vs-normalized loop the instant hold releases.
    c.mutate(api.global_store)
    await h.fireTimers()
    void api.global_store

    hold.ready(async () => {})
    await hold.done
    await checkpoint()

    expect(parked, `${c.label}: unexpected extra attempt was never reached`).toBe(false)
    expect(secretCalls, `${c.label}: secret acquisition count`).toBeLessThan(MAX_SECRET_ATTEMPTS)
    expect(h.writes.map(w => w.item), `${c.label}: one normalized write issued on release`).toStrictEqual([c.expected])

    await h.settleOpenWrites()
    await h.fireTimers()

    expect(h.view(raw, name), c.label).toStrictEqual(
      settled({
        owner: c.expected,
        index: c.expected,
        payloads: [c.expected],
        localCallbacks: 2,
      })
    )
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
  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: expected,
      index: expected,
      payloads: [expected],
      localCallbacks: 1,
    })
  )
})

test('control: an edit through _global_store without save_global_store is not saved by a delivery', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api._global_store.v = 2
  await h.deliverModified('h1', name, { v: 3 })

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      remoteCallbacks: [{ v: 3 }],
    })
  )
})

test('control: an edit through _global_store without save_global_store is not saved by a settlement', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  await h.deliverEcho(h.writes[0])

  api._global_store.v = 99
  await h.ackWrite(h.writes[0])

  // Nothing changed remotely, so the no-op settlement keeps the private _global_store edit in
  // memory without saving it.
  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 99 },
      index: { v: 2 },
      payloads: [{ v: 2 }],
      localCallbacks: 1,
    })
  )

  // Follow-up: an ordinary later read of item.global_store arms save_global_store and persists
  // the retained in-memory edit (the public getter always diffs against the remembered baseline).
  void api.global_store
  await h.fireTimers()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 99 },
      index: { v: 99 },
      payloads: [{ v: 2 }, { v: 99 }],
      localCallbacks: 2,
    })
  )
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

  // Nothing changed remotely, so the no-op build keeps the private _global_store edit in memory
  // without saving it.
  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 99 },
      index: { v: 2 },
      payloads: [{ v: 2 }],
      localCallbacks: 1,
    })
  )

  // Follow-up: a later read of item.global_store arms save_global_store and saves the retained edit.
  void api.global_store
  await h.fireTimers()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 99 },
      index: { v: 99 },
      payloads: [{ v: 2 }, { v: 99 }],
      localCallbacks: 2,
    })
  )
})

test('control: in the read-only mode of the controller an edit is not saved and a delivery still reaches the owner', async () => {
  const h = createHarness({ readonly: true })
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.deliverModified('h1', name, { v: 3 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      remoteCallbacks: [{ v: 3 }],
    })
  )
})

// ============================================================================
// Fix-specific schedules: supersession, task replacement, genuine remote races,
// listeners, hostile values, rollback, creates, retargeting, and state lifetime
// ============================================================================

test('successive saves while echo is held: delete then edit keeps the deleted field gone', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store = { v: 2, enabled: true }
  await h.fireTimers()
  await h.ackWrite(h.writes[0])

  const echo1 = h.openDelivery('h1', h.writes[0].cipher)

  // Save 2 deletes `enabled`, then save 3 supersedes with `v = 3` before echo1 applies.
  delete api.global_store.enabled
  await h.fireTimers()
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: { v: 2 },
    owes: true,
    payloads: [{ v: 2, enabled: true }],
  })

  api.global_store.v = 3
  await h.fireTimers()
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: { v: 3 },
    owes: true,
    payloads: [{ v: 2, enabled: true }],
  })

  await h.readyDelivery(echo1, 'modified', { id: 'h1', name, item: { v: 2, enabled: true } })
  await checkpoint()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      payloads: [{ v: 2, enabled: true }, { v: 3 }],
      localCallbacks: 3,
    })
  )
})

test('successive saves while build is parked: add then delete keeps the removed key gone and adopts unseen keys', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  const remote = h.openDelivery('h1')

  // Save 1 adds `k`, then save 2 removes `k` and updates `v` while both sit behind `remote`.
  api.global_store.k = 1
  await h.fireTimers()
  delete api.global_store.k
  api.global_store.v = 2
  await h.fireTimers()
  expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
    owner: { v: 2 },
    owes: true,
    payloads: [],
  })

  await h.readyDelivery(remote, 'modified', { id: 'h1', name, item: { v: 1, k: 1, r: 9 } })
  await checkpoint()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 2, r: 9 },
      index: { v: 2, r: 9 },
      payloads: [{ v: 2, r: 9 }],
      localCallbacks: 2,
    })
  )
})

test('timer firing before a late echo for a mere read issues nothing and lets a remote update land', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  api.global_store.v = 3
  await h.fireTimers()

  await h.deliverEcho(h.writes[0])
  await h.ackWrite(h.writes[0])
  await h.ackWrite(h.writes[1])
  expect(_.pick(h.view(raw, name), ['owner', 'index', 'owes'])).toStrictEqual({
    owner: { v: 3 },
    index: { v: 2 },
    owes: false,
  })

  // Mere read whose timer fires BEFORE the late echo of 3 arrives.
  void api.global_store
  await h.fireTimers()
  expect(h.writes.map(w => w.item)).toStrictEqual([{ v: 2 }, { v: 3 }])

  await h.deliverEcho(h.writes[1])
  await h.deliverModified('h1', name, { v: 4 })

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 4 },
      index: { v: 4 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
      remoteCallbacks: [{ v: 4 }],
    })
  )
})

test('pending task replaced by a second read after a real edit saves once, notifies once, and does not replay over remote 4', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  await h.deliverEcho(h.writes[0])

  // Real edit arms task 1; settlement skips overwriting it; a second read replaces task 1 with task 2.
  api.global_store.v = 3
  await h.ackWrite(h.writes[0])
  void api.global_store

  await h.fireTimers()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
    })
  )

  // A newer remote 4 followed by another read must never replay 3.
  await h.deliverModified('h1', name, { v: 4 })
  void api.global_store
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 4 },
      index: { v: 4 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
      remoteCallbacks: [{ v: 4 }],
    })
  )
})

test('order (c) with JSON-normalizable values unsaved when the held build releases issues one normalized write with bounded attempts', async () => {
  const MAX_SECRET_ATTEMPTS = 4
  for (const c of NORMALIZABLE_CASES) {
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

    // True order (c): mutate with a normalizable JS value WITHOUT firing its save task before release.
    c.mutate(api.global_store)
    expect(h.view(raw, name).pendingTimers, c.label).toBe(1)

    hold.ready(async () => {})
    await hold.done
    await checkpoint()

    expect(parked, `${c.label}: bounded on release`).toBe(false)
    expect(h.writes.map(w => w.item), `${c.label}: earlier build issued without clobbering raw edit`).toStrictEqual([
      { v: 2 },
    ])
    expect(h.view(raw, name).pendingTimers, c.label).toBe(1)

    // Now run the normalizable edit's save task, settle, and fire a trailing read.
    await h.fireTimers()
    void api.global_store
    await h.settleOpenWrites()
    await h.fireTimers()

    expect(parked, `${c.label}: unexpected extra attempt never reached`).toBe(false)
    expect(secretCalls, `${c.label}: secret acquisition count`).toBeLessThan(MAX_SECRET_ATTEMPTS)
    expect(h.view(raw, name), c.label).toStrictEqual(
      settled({
        owner: c.expected,
        index: c.expected,
        payloads: [{ v: 2 }, c.expected],
        localCallbacks: 2,
      })
    )
  }
})

test('a _on_global_store_change listener reading api.global_store rearms harmlessly without extra writes or blocking remote updates', async () => {
  const h = createHarness({
    onStoreChange: ({ api }) => {
      void api.global_store
    },
  })
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  // Normalizable Date write whose synchronous local listener immediately reads api.global_store.
  api.global_store.v = 2
  api.global_store.when = new Date('2026-01-02T03:04:05.000Z')
  await h.fireTimers()
  expect(h.view(raw, name).pendingTimers).toBe(1) // listener armed a trailing read task

  await h.settleOpenWrites()

  // A remote update arrives while the listener-armed read task is still pending; the remote
  // listener also reads api.global_store, re-arming again.
  await h.deliverModified('h1', name, { v: 3 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      payloads: [{ v: 2, when: '2026-01-02T03:04:05.000Z' }],
      localCallbacks: 1,
      remoteCallbacks: [{ v: 3 }],
    })
  )
})

test('unserializable values (BigInt, cycle, throwing toJSON, throwing getter) fail cleanly across all three orders without looping or losing state', async () => {
  const hostileCases: Array<{ label: string; mutate: (store: any) => void }> = [
    {
      label: 'BigInt',
      mutate: s => {
        s.bad = BigInt(1)
      },
    },
    {
      label: 'cycle',
      mutate: s => {
        const c: any = {}
        c.self = c
        s.bad = c
      },
    },
    {
      label: 'throwing toJSON',
      mutate: s => {
        s.bad = {
          toJSON() {
            throw new Error('toJSON boom')
          },
        }
      },
    },
    {
      label: 'throwing getter',
      mutate: s => {
        Object.defineProperty(s, 'bad', {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error('getter boom')
          },
        })
      },
    },
  ]

  const orders: Array<'a' | 'b' | 'c'> = ['a', 'b', 'c']
  const realError = console.error
  console.error = () => {}
  try {
    for (const order of orders) {
      for (const c of hostileCases) {
        const tag = `order (${order}) / ${c.label}`
        const h = createHarness()
        const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

        if (order == 'a') {
          api.global_store.v = 2
          await h.fireTimers()
          await h.deliverEcho(h.writes[0])
          c.mutate(api.global_store)
          await h.ackWrite(h.writes[0])
          await h.fireTimers()
          await h.settleOpenWrites()
        } else if (order == 'b') {
          api.global_store.v = 2
          await h.fireTimers()
          await h.ackWrite(h.writes[0])
          c.mutate(api.global_store)
          await h.deliverEcho(h.writes[0])
          await h.fireTimers()
          await h.settleOpenWrites()
        } else {
          const hold = h.openDelivery('unrelated', 'cipher:unrelated')
          api.global_store.v = 2
          await h.fireTimers()
          c.mutate(api.global_store)
          hold.ready(async () => {})
          await hold.done
          await checkpoint()
          await h.fireTimers()
          await h.settleOpenWrites()
        }

        const state = h.view(raw, name)
        expect(state.failures, `${tag}: one rejection reported via notifyFailure`).toHaveLength(1)
        expect(state.failures[0].name, tag).toBe(name)
        expect(h.ingress.gate(), `${tag}: ingress stays writable`).toBe('writable')
        expect(_.omit(state, 'failures'), tag).toStrictEqual(
          _.omit(
            settled({
              owner: { v: 2 },
              index: { v: 2 },
              payloads: [{ v: 2 }],
              localCallbacks: 1,
            }),
            'failures'
          )
        )
      }
    }
  } finally {
    console.error = realError
  }
})

test('rollback after an idle rejection preserves an owner left as written', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // Owner left as written (owner=3, index=2, owes=false): non-JSON rejection rolls back to 3, not stale 2.
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })
    api.global_store.v = 2
    await h.fireTimers()
    api.global_store.v = 3
    await h.fireTimers()
    await h.deliverEcho(h.writes[0])
    await h.ackWrite(h.writes[0])
    await h.ackWrite(h.writes[1])

    api.global_store.bad = BigInt(1)
    await h.fireTimers()
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(raw.global_store).toStrictEqual({ v: 3 })

    await h.deliverEcho(h.writes[1])
    await h.deliverModified('h1', name, { v: 4 })
    expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
      _.omit(
        settled({
          owner: { v: 4 },
          index: { v: 4 },
          payloads: [{ v: 2 }, { v: 3 }],
          localCallbacks: 2,
          remoteCallbacks: [{ v: 4 }],
        }),
        'failures'
      )
    )
  } finally {
    console.error = realError
  }
})

test('failed writes: terminal failure keeps the remembered state until superseded, and not-found recovery preserves deletions', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Terminal permission error keeps knownOwner = { v: 2 }: a read does not retry, while
    // editing back to { v: 1 } IS detected and supersedes the failed write.
    {
      const h = createHarness()
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

      api.global_store.v = 2
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], new Error('permission-denied'))

      expect(_.pick(h.view(raw, name), ['owner', 'owes', 'payloads'])).toStrictEqual({
        owner: { v: 2 },
        owes: true,
        payloads: [{ v: 2 }],
      })
      expect(h.view(raw, name).failures).toHaveLength(1)

      void api.global_store
      await h.fireTimers()
      expect(h.writes).toHaveLength(1) // mere read does not spam retries

      api.global_store.v = 1
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 1 },
            index: { v: 1 },
            payloads: [{ v: 2 }, { v: 1 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }

    // (2) not-found rejection keeps mergeBase across recovery: surviving h2 adopts unseen c without restoring b.
    {
      const h = createHarness({
        confirmTarget: confirmRows([{ id: 'h2', name: 'global_store_item1', item: { a: 1, b: 2, c: 3 } }]),
      })
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { a: 1, b: 2 } })

      delete api.global_store.b
      await h.fireTimers()
      expect(h.writes).toHaveLength(1)

      await h.rejectWrite(h.writes[0], Object.assign(new Error('NOT_FOUND'), { code: 'not-found' }))
      await checkpoint()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h1', item: { a: 1 } },
        { op: 'update', id: 'h2', item: { a: 1, c: 3 } },
      ])
      expect(h.view(raw, name)).toStrictEqual(
        settled({
          owner: { a: 1, c: 3 },
          index: { a: 1, c: 3 },
          payloads: [{ a: 1 }, { a: 1, c: 3 }],
          localCallbacks: 1,
        })
      )
    }

    // (3) Empty replacement `{}` during not-found recovery supersedes the owed write instead of
    // hitting the `!hiddenItemsByName.has(name)` no-create shortcut.
    {
      const h = createHarness({ confirmTarget: confirmRows([]) })
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

      api.global_store.v = 2
      await h.fireTimers()
      const hold = h.openDelivery('unrelated', 'cipher:unrelated')
      await h.rejectWrite(h.writes[0], Object.assign(new Error('NOT_FOUND'), { code: 'not-found' }))
      expect(h.idx.byName.has(name)).toBe(false)
      expect(h.controller.owes(name)).toBe(true)

      api.global_store = {}
      await h.fireTimers()
      hold.ready(async () => {})
      await hold.done
      await checkpoint()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([
        { op: 'update', item: { v: 2 } },
        { op: 'create', item: {} },
      ])
      expect(h.view(raw, name)).toStrictEqual(
        settled({
          owner: {},
          index: {},
          payloads: [{ v: 2 }, {}],
          localCallbacks: 2,
        })
      )
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: unchanged explicit retry confirms and writes, then a changed save updates', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Explicit save_global_store() retries an unchanged failed first confirmation.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1 }
      await h.fireTimers()

      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect((h.view(raw, name).failures[0].error as { code?: string }).code).toBe('unavailable')
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)
      expect(h.idx.byName.has(name)).toBe(false)

      // Identical explicit retry once confirmations succeed confirms again and issues the create.
      api.save_global_store()
      await h.fireTimers()

      expect(confirmations).toBe(2)
      expect(h.writes).toHaveLength(1)
      expect(h.writes[0]).toMatchObject({ op: 'create', item: { v: 1 } })
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)

      await h.settleOpenWrites()
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 1 },
            index: { v: 1 },
            payloads: [{ v: 1 }],
            localCallbacks: 1,
          }),
          'failures'
        )
      )

      // A later changed save { v: 2 } updates the created document.
      api.global_store = { v: 2 }
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([
        { op: 'create', item: { v: 1 } },
        { op: 'update', item: { v: 2 } },
      ])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 2 },
            index: { v: 2 },
            payloads: [{ v: 1 }, { v: 2 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }

    // (2) Assigning the identical object via `api.global_store = { v: 1 }` is also an explicit retry.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)

      api.global_store = { v: 1 }
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 1 },
            index: { v: 1 },
            payloads: [{ v: 1 }],
            localCallbacks: 1,
          }),
          'failures'
        )
      )
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: trailing read preserves explicit retry latch, while mere reads retry nothing for any failure', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Trailing read in the same tick preserves the explicit retry latch, and the latch clears once consumed.
    {
      let confirmations = 0
      let fail = true
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (fail) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      // Explicit retry coalesced with a trailing read still runs (fails again, no second alert).
      api.save_global_store()
      void api.global_store
      await h.fireTimers()
      expect(confirmations).toBe(2)
      expect(h.view(raw, name).failures).toHaveLength(1)

      // The consumed latch does not leak into a later standalone read.
      fail = false
      void api.global_store
      await h.fireTimers()
      expect(confirmations).toBe(2)
      expect(h.writes).toHaveLength(0)

      // Another explicit retry + trailing read succeeds and settles.
      api.save_global_store()
      void api.global_store
      await h.fireTimers()
      await h.settleOpenWrites()
      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(h.controller.owes(name)).toBe(false)
    }

    // (2) Mere reads through the getter retry nothing after unavailable, permission-denied, or cancelled phrase.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async () => {
          confirmations++
          throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        },
      })
      const { raw, api, name } = h.addItem('u1', 'u1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      void api.global_store
      await h.fireTimers()
      void api.global_store
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.view(raw, name).failures).toHaveLength(1)
    }
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async () => {
          confirmations++
          throw Object.assign(new Error('permission denied'), { code: 'permission-denied' })
        },
      })
      const { raw, api, name } = h.addItem('p1', 'p1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      void api.global_store
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.view(raw, name).failures).toHaveLength(1)
    }
    {
      let prompts = 0
      const h = createHarness({
        acquireSecret: async () => {
          prompts++
          throw Object.assign(new Error('cancelled by user'), { cancelled: true })
        },
        confirmTarget: confirmRows([]),
      })
      const { raw, api, name } = h.addItem('c1', 'c1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(prompts).toBe(1)
      expect(h.view(raw, name).failures).toHaveLength(0)

      void api.global_store
      await h.fireTimers()
      expect(prompts).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes(name)).toBe(true)
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: confirmed server snapshot retries empty fresh create and direct focus save without an online event, while fixed-page update waits for hand retry', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Fresh create answered empty recovers via retryUnavailable (no browser online event).
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes(name)).toBe(true)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 1 },
            index: { v: 1 },
            payloads: [{ v: 1 }],
            localCallbacks: 1,
          }),
          'failures'
        )
      )
    }

    // (2) Fixed-page update confirmation (confirmsUpdates: true) is NOT retried automatically;
    // an explicit retry by hand still confirms and updates h1.
    {
      let confirmations = 0
      const h = createHarness({
        confirmsUpdates: true,
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([{ id: 'h1', name: n, item: { v: 1 } }])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

      api.global_store.v = 2
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)

      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)

      api.save_global_store()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h1', item: { v: 2 } },
      ])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(false)
    }

    // (3) Direct `focus` hidden item answered empty recovers via retryUnavailable.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })

      expect(h.controller.save('focus', { index: 42 })).toBe(true)
      await checkpoint()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes('focus')).toBe(true)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, name: w.name, item: w.item }))).toStrictEqual([
        { op: 'create', name: 'focus', item: { index: 42 } },
      ])
      expect(h.controller.owes('focus')).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: sequence guard retries when a confirmed snapshot lands before the failed confirmation unwinds', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Snapshot seq 1 arrives while confirmation 1 (started at seq 0) is still unwinding -> immediate retry succeeds.
    {
      const c1 = deferred<void>()
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) {
            await c1.promise
          }
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      // Confirmed snapshot advances the controller's counter while confirmation 1 is still in flight.
      expect(h.controller.retryUnavailable()).toBe(0)

      c1.reject(Object.assign(new Error('client offline'), { code: 'unavailable' }))
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(false)
    }

    // (2) If the immediate sequence-guarded retry also fails unavailable before another snapshot, it stops and waits.
    {
      const c1 = deferred<void>()
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) await c1.promise
          if (confirmations == 2) throw Object.assign(new Error('still offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(h.controller.retryUnavailable()).toBe(0)

      c1.reject(Object.assign(new Error('client offline'), { code: 'unavailable' }))
      await checkpoint()
      expect(confirmations).toBe(2)
      expect(h.writes).toHaveLength(0)
      expect(h.view(raw, name).failures).toHaveLength(1)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      await h.settleOpenWrites()
      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: consecutive identical failure suppresses re-alert, alternating errors alert each time, and a changed save alerts on the same error', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    const nextErrors: unknown[] = [
      Object.assign(new Error('client offline A'), { code: 'unavailable' }),
      Object.assign(new Error('client offline B'), { code: 'unavailable' }),
      Object.assign(new Error('client offline C'), { code: 'unavailable' }),
      Object.assign(new Error('permission denied'), { code: 'permission-denied' }),
      Object.assign(new Error('client offline again'), { code: 'unavailable' }),
      Object.assign(new Error('same error on changed save'), { code: 'unavailable' }),
    ]
    const h = createHarness({
      confirmTarget: async (n, hooks) => {
        confirmations++
        const err = nextErrors.shift()
        if (err) throw err
        return confirmRows([])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1')

    // First failure alerts once (alert 1: unavailable).
    api.global_store = { v: 1 }
    await h.fireTimers()
    expect(confirmations).toBe(1)
    expect(h.view(raw, name).failures).toHaveLength(1)

    // Consecutive auto-retry failing with the same code (different message) does not alert again.
    expect(h.controller.retryUnavailable()).toBe(1)
    await checkpoint()
    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)

    // Consecutive manual retry failing the same way also does not alert again.
    api.save_global_store()
    await h.fireTimers()
    expect(confirmations).toBe(3)
    expect(h.view(raw, name).failures).toHaveLength(1)

    // Retry failing with a DIFFERENT error alerts once (alert 2: permission-denied) and clears auto-retry.
    expect(h.controller.retryUnavailable()).toBe(1)
    await checkpoint()
    expect(confirmations).toBe(4)
    expect(h.view(raw, name).failures).toHaveLength(2)
    expect((h.view(raw, name).failures[1].error as { code?: string }).code).toBe('permission-denied')
    expect(h.controller.retryUnavailable()).toBe(0)

    // Returning to `unavailable` on the SAME change via explicit retry alerts again (alert 3):
    // only the immediately preceding failure key is suppressed, not earlier keys.
    api.save_global_store()
    await h.fireTimers()
    expect(confirmations).toBe(5)
    expect(h.view(raw, name).failures).toHaveLength(3)
    expect((h.view(raw, name).failures[2].error as { code?: string }).code).toBe('unavailable')

    // A genuinely new changed save failing immediately with the SAME error (`unavailable`) alerts again (alert 4).
    api.global_store = { v: 2 }
    await h.fireTimers()
    expect(confirmations).toBe(6)
    expect(h.view(raw, name).failures).toHaveLength(4)
    expect((h.view(raw, name).failures[3].error as { code?: string }).code).toBe('unavailable')
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: automatic retries stop at the cap of 3 with no loop, while explicit retry still works', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    let fail = true
    const h = createHarness({
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (fail) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1')

    api.global_store = { v: 1 }
    await h.fireTimers()
    expect(confirmations).toBe(1)
    expect(h.view(raw, name).failures).toHaveLength(1)

    for (let seq = 1; seq <= 3; seq++) {
      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(confirmations).toBe(1 + seq)
      expect(h.view(raw, name).failures).toHaveLength(1)
    }

    // Past the cap of 3 automatic retries: further confirmed snapshots do nothing (no loop).
    expect(h.controller.retryUnavailable()).toBe(0)
    await checkpoint()
    expect(h.controller.retryUnavailable()).toBe(0)
    await checkpoint()
    expect(confirmations).toBe(4)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)
    expect(h.view(raw, name).failures).toHaveLength(1)

    // A changed save after an exhausted budget resets the budget and allows a new automatic retry.
    api.global_store = { v: 2 }
    await h.fireTimers()
    expect(confirmations).toBe(5)
    expect(h.view(raw, name).failures).toHaveLength(2)

    fail = false
    expect(h.controller.retryUnavailable()).toBe(1)
    await checkpoint()
    await h.settleOpenWrites()
    expect(confirmations).toBe(6)
    expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 2 } }])
    expect(h.controller.owes(name)).toBe(false)

    // Explicit hand-retry after an exhausted budget also recovers once the connection works.
    {
      let c2 = 0
      let fail2 = true
      const h2 = createHarness({
        confirmTarget: async (n, hooks) => {
          c2++
          if (fail2) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const r2 = h2.addItem('item2', 'item2')
      r2.api.global_store = { v: 1 }
      await h2.fireTimers()
      for (let i = 0; i < 3; i++) {
        expect(h2.controller.retryUnavailable()).toBe(1)
        await checkpoint()
      }
      expect(h2.controller.retryUnavailable()).toBe(0)
      fail2 = false
      r2.api.save_global_store()
      await h2.fireTimers()
      await h2.settleOpenWrites()
      expect(c2).toBe(5)
      expect(h2.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(h2.controller.owes(r2.name)).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: non-connection failures, stop, and readonly never auto-retry', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Permission, validation, indeterminate, and plain-message "unavailable" confirmation errors never auto-retry.
    for (const err of [
      Object.assign(new Error('permission denied'), { code: 'permission-denied' }),
      Object.assign(new Error('invalid argument'), { code: 'invalid-argument' }),
      new Error('hidden document h9 could not be classified: malformed'),
      new Error('server unavailable'),
    ]) {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async () => {
          confirmations++
          throw err
        },
      })
      const { api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(confirmations).toBe(1)
      expect(h.controller.owes(name)).toBe(true)
    }

    // (2) Async write rejections (permission-denied or even code: 'unavailable') never auto-retry,
    // and rejecting an ordinary update twice across an unchanged explicit retry alerts only once.
    {
      const h = createHarness()
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })
      api.global_store.v = 2
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], Object.assign(new Error('permission denied'), { code: 'permission-denied' }))
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(h.writes).toHaveLength(1)

      api.save_global_store()
      await h.fireTimers()
      expect(h.writes).toHaveLength(2)
      await h.rejectWrite(h.writes[1], Object.assign(new Error('permission denied again'), { code: 'permission-denied' }))
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(true)
    }
    {
      const h = createHarness()
      const { api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })
      api.global_store.v = 2
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], Object.assign(new Error('offline'), { code: 'unavailable' }))
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(h.writes).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(true)
    }

    // (3) Cancelled secret phrase (both `{ cancelled: true }` and literal message) never auto-retries.
    for (const err of [
      Object.assign(new Error('cancelled by user'), { cancelled: true }),
      new Error('secret phrase cancelled'),
    ]) {
      let prompts = 0
      const h = createHarness({
        acquireSecret: async () => {
          prompts++
          throw err
        },
        confirmTarget: confirmRows([]),
      })
      const { raw, api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(prompts).toBe(1)
      expect(h.view(raw, name).failures).toHaveLength(0)
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(prompts).toBe(1)
      expect(h.controller.owes(name)).toBe(true)
    }

    // (4) Key / KDF / encryption failures (including real `code: 'unavailable'` thrown outside confirmation) never auto-retry.
    for (const err of [
      new Error('cannot encrypt: v1 keys unavailable (missing)'),
      Object.assign(new Error('offline during encrypt'), { code: 'unavailable' }),
    ]) {
      let encrypts = 0
      const h = createHarness({
        confirmTarget: confirmRows([]),
        encryptState: async () => {
          encrypts++
          throw err
        },
      })
      const { api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(encrypts).toBe(1)
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(encrypts).toBe(1)
      expect(h.controller.owes(name)).toBe(true)
    }
    for (const err of [
      Object.assign(new Error('kdf unavailable: worker crashed'), { kind: 'unavailable' }),
      Object.assign(new Error('offline during acquire'), { code: 'unavailable' }),
    ]) {
      let acquires = 0
      const h = createHarness({
        acquireSecret: async () => {
          acquires++
          throw err
        },
        confirmTarget: confirmRows([]),
      })
      const { api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(acquires).toBe(1)
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(acquires).toBe(1)
      expect(h.controller.owes(name)).toBe(true)
    }

    // (5) Publication fence (`beforeWrite`) throws (including `code: 'unavailable'`) never auto-retry.
    for (const err of [
      new Error('v1 writer fence refused'),
      Object.assign(new Error('offline at fence'), { code: 'unavailable' }),
    ]) {
      let fences = 0
      const h = createHarness({
        confirmTarget: confirmRows([]),
        beforeWrite: () => {
          fences++
          throw err
        },
      })
      const { api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(fences).toBe(1)
      expect(h.controller.retryUnavailable()).toBe(0)
      await checkpoint()
      expect(fences).toBe(1)
      expect(h.controller.owes(name)).toBe(true)
    }

    // (6) After stop(): neither retryUnavailable nor explicit retry schedules anything.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async () => {
          confirmations++
          throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        },
      })
      const { api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      h.controller.stop()
      expect(h.controller.retryUnavailable()).toBe(0)
      api.save_global_store()
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.controller.owes(name)).toBe(true)
    }

    // (7) While readonly: neither retryUnavailable nor explicit retry schedules anything.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { api, name } = h.addItem('item1', 'item1')
      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      h.setReadonly(true)
      expect(h.controller.retryUnavailable()).toBe(0)
      api.save_global_store()
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes(name)).toBe(true)
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: reconnect snapshot carrying another device create makes automatic retry stand down, then hand retry updates without duplicating', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Reconnect delivery installs h_remote first: automatic retry stands down (0 writes, owner untouched),
    // and explicit hand-retry updates h_remote with merged { mine: 1, theirs: 2 }.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { mine: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.idx.byName.has(name)).toBe(false)
      expect(h.controller.owes(name)).toBe(true)

      await h.deliverAdded('h_remote', name, { theirs: 2 })
      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(h.writes).toHaveLength(0)
      expect(raw.global_store).toStrictEqual({ mine: 1 })
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)
      expect(h.controller.retryUnavailable()).toBe(0)

      api.save_global_store()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h_remote', item: { mine: 1, theirs: 2 } },
      ])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { mine: 1, theirs: 2 },
            index: { mine: 1, theirs: 2 },
            payloads: [{ mine: 1, theirs: 2 }],
            localCallbacks: 1,
          }),
          'failures'
        )
      )
    }

    // (2) Reconnect confirmation sees h_srv: stands down changing nothing (0 writes, nothing registered,
    // owner untouched); explicit hand-retry then confirms (#3) and adopts/updates h_srv without duplicating.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([{ id: 'h_srv', name: n, item: { theirs: 2 } }])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store = { mine: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(confirmations).toBe(2)
      expect(h.writes).toHaveLength(0)
      expect(raw.global_store).toStrictEqual({ mine: 1 })
      expect(h.idx.byName.has(name)).toBe(false)
      expect(h.idx.byId.has('h_srv')).toBe(false)
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)
      expect(h.controller.retryUnavailable()).toBe(0)

      api.save_global_store()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h_srv', item: { mine: 1, theirs: 2 } },
      ])
      expect(h.controller.owes(name)).toBe(false)
      expect(raw.global_store).toStrictEqual({ mine: 1, theirs: 2 })
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation: a newer edit overtakes an automatic retry and the older retry never writes, alerts, or publishes', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Newer edit while automatic retry's confirmation is in flight: late empty resolution writes nothing.
    {
      const retryGate = deferred<void>()
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          if (confirmations == 2) await retryGate.promise
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(confirmations).toBe(2)
      expect(h.writes).toHaveLength(0)

      // Newer edit supersedes while confirmation #2 is still in flight.
      api.global_store = { v: 2 }
      await h.fireTimers()

      retryGate.resolve()
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 2 } }])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 2 },
            index: { v: 2 },
            payloads: [{ v: 2 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }

    // (2) Newer edit while automatic retry's confirmation is in flight: late rejection neither alerts nor overwrites phase.
    {
      const retryGate = deferred<void>()
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          if (confirmations == 2) await retryGate.promise
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(confirmations).toBe(2)

      api.global_store = { v: 2 }
      await h.fireTimers()

      retryGate.reject(Object.assign(new Error('late stale rejection'), { code: 'permission-denied' }))
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 2 } }])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(false)
    }

    // (3) Newer edit while automatic retry is parked behind a pending delivery: confirms and writes only the latest edit.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item3', 'item3')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      const hold = h.openDelivery('unrelated', 'cipher:unrelated')
      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(confirmations).toBe(1)

      api.global_store = { v: 2 }
      await h.fireTimers()

      hold.ready(async () => {})
      await hold.done
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 2 } }])
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.owes(name)).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation (fault 1): automatic retry stands down beside a remote row changing nothing and preserves a pending local edit in both orders', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1a) Confirmation first, save timer second: automatic retry returns `present` and changes nothing
    // (no registration, no publication over dirty { v: 3 }); the pending timer then takes the ordinary
    // first-save path (confirmation #3), adopting h_srv and writing { v: 3, theirs: 2 }.
    {
      const confirmGate = deferred<void>()
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          if (confirmations == 2) await confirmGate.promise
          return confirmRows([{ id: 'h_srv', name: n, item: { theirs: 2 } }])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      expect(confirmations).toBe(2)

      // User edits while confirmation #2 is held; timer has NOT fired yet.
      api.global_store.v = 3

      // Confirmation resolves BEFORE the save timer fires.
      confirmGate.resolve()
      await checkpoint()

      expect(h.writes).toHaveLength(0)
      expect(raw.global_store).toStrictEqual({ v: 3 })
      expect(h.idx.byName.has(name)).toBe(false)
      expect(h.idx.byId.has('h_srv')).toBe(false)
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.controller.retryUnavailable()).toBe(0)

      await h.fireTimers()
      await h.settleOpenWrites()

      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h_srv', item: { v: 3, theirs: 2 } },
      ])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 3, theirs: 2 },
            index: { v: 3, theirs: 2 },
            payloads: [{ v: 3, theirs: 2 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }

    // (1b) Save timer first, confirmation second: automatic retry returns `present` without disturbing
    // gen 3's pending_create; gen 3 runs confirmation #3 and writes { v: 3, theirs: 2 }.
    {
      const confirmGate = deferred<void>()
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          if (confirmations == 2) await confirmGate.promise
          return confirmRows([{ id: 'h_srv', name: n, item: { theirs: 2 } }])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()

      api.global_store.v = 3
      await h.fireTimers()

      confirmGate.resolve()
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(3)
      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h_srv', item: { v: 3, theirs: 2 } },
      ])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 3, theirs: 2 },
            index: { v: 3, theirs: 2 },
            payloads: [{ v: 3, theirs: 2 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }

    // (1c) Remote document delivered BEFORE the automatic retry: retry stands down before the timer fires
    // without clobbering { v: 3 }; the subsequent timer save updates h_remote with { v: 3 } (matching
    // released 0b301aa / recorded limit 5 without an extra save-time merge).
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item3', 'item3')

      api.global_store = { v: 1 }
      await h.fireTimers()
      await h.deliverAdded('h_remote', name, { theirs: 2 })

      api.global_store.v = 3
      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()

      expect(h.writes).toHaveLength(0)
      expect(raw.global_store).toStrictEqual({ v: 3 })
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)
      expect(h.controller.retryUnavailable()).toBe(0)

      await h.fireTimers()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h_remote', item: { v: 3 } },
      ])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 3 },
            index: { v: 3 },
            payloads: [{ v: 3 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }

    // (1d) Remote document delivered BEFORE retry, timer fired FIRST: preserves { v: 3 } on h_remote.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item4', 'item4')

      api.global_store = { v: 1 }
      await h.fireTimers()
      await h.deliverAdded('h_remote', name, { theirs: 2 })

      api.global_store.v = 3
      await h.fireTimers()
      expect(h.controller.retryUnavailable()).toBe(0)
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h_remote', item: { v: 3 } },
      ])
      expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
        _.omit(
          settled({
            owner: { v: 3 },
            index: { v: 3 },
            payloads: [{ v: 3 }],
            localCallbacks: 2,
          }),
          'failures'
        )
      )
    }
  } finally {
    console.error = realError
  }
})

test('failed first confirmation (fault 2): fresh create strips removed foreign keys on hand retry and empty scan, while replacement bridge values survive', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (2a) Refused update + remote removal + unchanged explicit retry with empty confirmation: no removed bridge keys return.
    {
      const h = createHarness({ confirmTarget: confirmRows([]) })
      const { raw, api, name } = h.addItem('item1', 'item1', {
        docId: 'h1',
        state: { v: 1, _agent: { rev: 1 }, _task_chat: { chat: 1 } },
      })

      api.global_store.v = 2
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], Object.assign(new Error('permission denied'), { code: 'permission-denied' }))
      await h.deliverRemoved('h1', name)
      expect(raw.global_store).toStrictEqual({ v: 2 })

      api.save_global_store()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([
        { op: 'update', item: { v: 2, _agent: { rev: 1 }, _task_chat: { chat: 1 } } },
        { op: 'create', item: { v: 2 } },
      ])
      expect(raw.global_store).toStrictEqual({ v: 2 })
      expect(h.idx.byName.get(name)?.item).toStrictEqual({ v: 2 })
      expect(h.controller.owes(name)).toBe(false)
    }

    // (2b) Writable fixed page: initial update confirmation fails unavailable -> not retried automatically;
    // explicit retry answered empty on both scans creates only { v: 2 } without removed bridge keys.
    {
      let confirmations = 0
      const h = createHarness({
        confirmsUpdates: true,
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2', {
        docId: 'h1',
        state: { v: 1, _agent: { rev: 1 }, _task_chat: { chat: 1 } },
      })

      api.global_store.v = 2
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.controller.retryUnavailable()).toBe(0)

      api.save_global_store()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 2 } }])
      expect(raw.global_store).toStrictEqual({ v: 2 })
      expect(h.idx.byName.get(name)?.item).toStrictEqual({ v: 2 })
      expect(h.controller.owes(name)).toBe(false)
    }

    // (2c) Replacement row carrying newer bridge values survives adoption on explicit retry.
    {
      const h = createHarness({
        confirmTarget: confirmRows([
          { id: 'h2', name: 'global_store_item3', item: { v: 1, _agent: { rev: 2 }, _task_chat: { chat: 2 } } },
        ]),
      })
      const { raw, api, name } = h.addItem('item3', 'item3', {
        docId: 'h1',
        state: { v: 1, _agent: { rev: 1 }, _task_chat: { chat: 1 } },
      })

      api.global_store.v = 2
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], Object.assign(new Error('permission denied'), { code: 'permission-denied' }))
      await h.deliverRemoved('h1', name)

      api.save_global_store()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h1', item: { v: 2, _agent: { rev: 1 }, _task_chat: { chat: 1 } } },
        { op: 'update', id: 'h2', item: { v: 2, _agent: { rev: 2 }, _task_chat: { chat: 2 } } },
      ])
      expect(raw.global_store).toStrictEqual({ v: 2, _agent: { rev: 2 }, _task_chat: { chat: 2 } })
      expect(h.idx.byName.get(name)?.item).toStrictEqual({ v: 2, _agent: { rev: 2 }, _task_chat: { chat: 2 } })
      expect(h.controller.owes(name)).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('fresh create (blocker 4): a first save carrying bridge keys (_agent, _task_chat) strips them before the first callback, create, and owner', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Mixed ordinary + bridge keys: stripped before the first local callback, create, and owner.
    {
      const seenByCallback: any[] = []
      const h = createHarness({
        confirmTarget: confirmRows([]),
        onStoreChange: ({ remote, api }) => {
          if (!remote) seenByCallback.push(_.cloneDeep(api._global_store))
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1')

      api.global_store = { v: 1, _agent: { state: { surfaced: 1 } }, _task_chat: { chat: 1 } }
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(seenByCallback).toStrictEqual([{ v: 1 }])
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(h.view(raw, name)).toStrictEqual(
        settled({
          owner: { v: 1 },
          index: { v: 1 },
          payloads: [{ v: 1 }],
          localCallbacks: 1,
        })
      )
    }

    // (2) Bridge keys only (the page never originates the bridge's keys): first local callback sees `{}` and creates `{}`.
    {
      const seenByCallback: any[] = []
      const h = createHarness({
        confirmTarget: confirmRows([]),
        onStoreChange: ({ remote, api }) => {
          if (!remote) seenByCallback.push(_.cloneDeep(api._global_store))
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store._agent = { state: { surfaced: 1, held: 'owner', reason: 'question' } }
      api.global_store._task_chat = { chat: 1 }
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(seenByCallback).toStrictEqual([{}])
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: {} }])
      expect(h.view(raw, name)).toStrictEqual(
        settled({
          owner: {},
          index: {},
          payloads: [{}],
          localCallbacks: 1,
        })
      )
    }

  } finally {
    console.error = realError
  }
})

test('fresh create (blocker 4): frozen owner with bridge key stays at 1 confirmation/alert/callback across 4 getter reads and at 2 after 1 hand retry', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // Frozen owner carrying a bridge key with every confirmation unavailable: four standalone getter reads
    // stay at 1 confirmation, 1 alert, 1 callback; after one unchanged hand retry a clean getter stays at 2.
    {
      let confirmations = 0
      const seenByCallback: any[] = []
      const h = createHarness({
        confirmTarget: async () => {
          confirmations++
          throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        },
        onStoreChange: ({ remote, api }) => {
          if (!remote) seenByCallback.push(_.cloneDeep(api._global_store))
        },
      })
      const { raw, api, name } = h.addItem('item3', 'item3')

      api.global_store = Object.freeze({ v: 1, _agent: { rev: 1 } }) as any
      await h.fireTimers()
      expect(confirmations).toBe(1)

      for (let i = 0; i < 4; i++) {
        void api.global_store
        await h.fireTimers()
      }
      expect(confirmations).toBe(1)
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.view(raw, name).localCallbacks).toBe(1)
      expect(seenByCallback).toStrictEqual([{ v: 1 }])
      expect(raw.global_store).toStrictEqual({ v: 1 })

      api.save_global_store()
      await h.fireTimers()
      expect(confirmations).toBe(2)
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.view(raw, name).localCallbacks).toBe(1)

      void api.global_store
      await h.fireTimers()
      expect(confirmations).toBe(2)
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(h.view(raw, name).localCallbacks).toBe(1)
    }

  } finally {
    console.error = realError
  }
})

test('fresh create (blocker 4): non-JSON edit after failed first confirmation or holder removal does not restore stripped bridge keys', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (4a) Non-JSON edit (`bad = 1n`) after a failed holderless first confirmation does not restore stripped bridge keys.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async () => {
          confirmations++
          throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        },
      })
      const { raw, api, name } = h.addItem('item4', 'item4')

      api.global_store = { v: 1, _agent: { rev: 1 }, _task_chat: { chat: 1 } }
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(raw.global_store).toStrictEqual({ v: 1 })

      api.global_store.bad = 1n as any
      await h.fireTimers()
      expect(raw.global_store).toStrictEqual({ v: 1 })
      expect(h.controller.owes(name)).toBe(true)
    }

    // (4b) Non-JSON edit after a failed update whose live holder was removed also strips foreign keys from rollback.
    {
      const h = createHarness({ confirmTarget: confirmRows([]) })
      const { raw, api, name } = h.addItem('item5', 'item5', {
        docId: 'h1',
        state: { v: 1, _agent: { rev: 1 }, _task_chat: { chat: 1 } },
      })

      api.global_store.v = 2
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], Object.assign(new Error('permission denied'), { code: 'permission-denied' }))
      await h.deliverRemoved('h1', name)
      expect(raw.global_store).toStrictEqual({ v: 2 })

      api.global_store.bad = 1n as any
      await h.fireTimers()
      expect(raw.global_store).toStrictEqual({ v: 2 })
      expect(h.controller.owes(name)).toBe(true)
    }
  } finally {
    console.error = realError
  }
})

test('holder lost after acceptance (frozen owner): clean getter stays at 2 scans and does not overwrite h2', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (confirmations == 1) return confirmRows([])(n, hooks)
        if (confirmations == 2) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([{ id: 'h2', name: n, item: { v: 99, theirs: 3, _agent: { rev: 7 } } }])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { rev: 1 } },
    })

    api.global_store = Object.freeze({ v: 2, _agent: { rev: 1 } }) as any
    await h.fireTimers()
    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)

    void api.global_store
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)
    expect(raw.global_store).toStrictEqual({ v: 2 })
  } finally {
    console.error = realError
  }
})

test('holder lost after acceptance (sealed owner): clean getter stays at 2 scans and does not overwrite h2', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (confirmations == 1) return confirmRows([])(n, hooks)
        if (confirmations == 2) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([{ id: 'h2', name: n, item: { v: 99, theirs: 3, _agent: { rev: 7 } } }])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { rev: 1 } },
    })

    api.global_store = Object.seal({ v: 2, _agent: { rev: 1 } }) as any
    await h.fireTimers()
    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)

    void api.global_store
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)
    expect(raw.global_store).toStrictEqual({ v: 2 })
  } finally {
    console.error = realError
  }
})

test('holder lost after acceptance (frozen owner + auto-retry stand-down): clean getter stays quiet and does not overwrite h2', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (confirmations == 1) return confirmRows([])(n, hooks)
        if (confirmations == 2) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([{ id: 'h2', name: n, item: { v: 99, theirs: 3, _agent: { rev: 7 } } }])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { rev: 1 } },
    })

    api.global_store = Object.freeze({ v: 2, _agent: { rev: 1 } }) as any
    await h.fireTimers()
    expect(confirmations).toBe(2)
    expect(h.writes).toHaveLength(0)

    // Intervening automatic retry sees h2 and stands down without writing or registering.
    expect(h.controller.retryUnavailable()).toBe(1)
    await checkpoint()
    expect(confirmations).toBe(3)
    expect(h.writes).toHaveLength(0)
    expect(h.idx.byName.has(name)).toBe(false)
    expect(h.controller.owes(name)).toBe(true)
    expect(h.controller.retryUnavailable()).toBe(0)

    void api.global_store
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(confirmations).toBe(3)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)
    expect(raw.global_store).toStrictEqual({ v: 2 })
  } finally {
    console.error = realError
  }
})

test('holder lost after acceptance (mutable owner): clean getter stays at 2 scans and does not overwrite h2', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (confirmations == 1) return confirmRows([])(n, hooks)
        if (confirmations == 2) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([{ id: 'h2', name: n, item: { v: 99, theirs: 3, _agent: { rev: 7 } } }])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { rev: 1 } },
    })

    api.global_store = { v: 2, _agent: { rev: 1 } }
    await h.fireTimers()
    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)

    void api.global_store
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(confirmations).toBe(2)
    expect(h.view(raw, name).failures).toHaveLength(1)
    expect(h.view(raw, name).localCallbacks).toBe(1)
    expect(h.writes).toHaveLength(0)
    expect(h.controller.owes(name)).toBe(true)
    expect(raw.global_store).toStrictEqual({ v: 2 })
  } finally {
    console.error = realError
  }
})

test('holder lost after acceptance (pending frozen edit): frozen v=3 assigned while scan 1 is outstanding survives and saves', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    const scan1Gate = deferred<void>()
    let confirmations = 0
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (confirmations == 1) {
          await scan1Gate.promise
          return confirmRows([])(n, hooks)
        }
        if (confirmations == 2) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { rev: 1 } },
    })

    api.global_store = Object.freeze({ v: 2, _agent: { rev: 1 } }) as any
    await h.fireTimers()
    expect(confirmations).toBe(1)

    // Assign a newer frozen edit while scan 1 is still outstanding (timer pending).
    api.global_store = Object.freeze({ v: 3, _agent: { rev: 1 } }) as any

    // Release scan 1 (empty) -> requeue runs fresh create for v=2, strips _agent via applyForeignOverlay
    // fallback (preserving v=3 on current owner), and scan 2 fails unavailable.
    scan1Gate.resolve()
    await checkpoint()
    expect(confirmations).toBe(2)
    expect(h.writes).toHaveLength(0)
    expect(raw.global_store).toStrictEqual({ v: 3 })

    // Now the pending timer for v=3 fires and saves { v: 3 } cleanly.
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(confirmations).toBe(3)
    expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 3 } }])
    expect(_.omit(h.view(raw, name), 'failures')).toStrictEqual(
      _.omit(
        settled({
          owner: { v: 3 },
          index: { v: 3 },
          payloads: [{ v: 3 }],
          localCallbacks: 2,
        }),
        'failures'
      )
    )
  } finally {
    console.error = realError
  }
})

test('failed save over live holder (blocker 1): removed list entry stays deleted without save-time merge', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Removed list entry: push 2, fail build once (cancelled secret), pop 2, settle -> sole write and owner hold [1].
    {
      let acquires = 0
      const h = createHarness({
        acquireSecret: async () => {
          acquires++
          if (acquires == 1) throw new Error('secret phrase cancelled')
        },
      })
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { l: [1] } })

      api.global_store.l.push(2)
      await h.fireTimers()
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes(name)).toBe(true)

      api.global_store.l.pop()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
        { op: 'update', id: 'h1', item: { l: [1] } },
      ])
      expect(h.view(raw, name)).toStrictEqual(
        settled({
          owner: { l: [1] },
          index: { l: [1] },
          payloads: [{ l: [1] }],
          localCallbacks: 2,
        })
      )
    }

  } finally {
    console.error = realError
  }
})

test('failed save over live holder (blocker 1): callback edit after failed update and remote delivery finishes at 4', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // Callback edit: reject v=1, deliver { v: 0, theirs: 2 }, save v=3 whose onStoreChange sets v=4 -> finishes at 4.
    {
      const h = createHarness({
        onStoreChange: ({ remote, api }) => {
          if (!remote && api.global_store.v === 3) api.global_store.v = 4
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2', { docId: 'h', state: { v: 0 } })

      api.global_store.v = 1
      await h.fireTimers()
      await h.rejectWrite(h.writes[0], Object.assign(new Error('permission denied'), { code: 'permission-denied' }))

      await h.deliverModified('h', name, { v: 0, theirs: 2 })

      api.global_store.v = 3
      await h.fireTimers()
      await h.fireTimers()
      await h.settleOpenWrites()

      expect(raw.global_store.v).toBe(4)
      expect(h.writes[h.writes.length - 1].item.v).toBe(4)
      expect(h.controller.owes(name)).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('failed create confirmation (blocker 2): automatic retry stands down beside a quarantined same-name row without creating a duplicate, while unrelated names create', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Quarantined same-name `Z` with real eligibility: zero writes, still owed, no further automatic try, Z stays quarantined and unregistered.
    {
      let confirmations = 0
      let h!: ReturnType<typeof createHarness>
      h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([{ id: 'Z', name: n, item: { v: 0 }, eligible: !isQuarantined(h.idx, 'Z') }])(n, hooks)
        },
      })
      const { api, name } = h.addItem('item1', 'item1', { docId: 'A', state: { v: 0 } })

      await h.deliverAdded('Z', name, { v: 0 })
      repairNameIndex(h.idx)
      quarantineNonCanonical(h.idx, classifyInvalidHidden(h.idx, () => true))
      expect(isQuarantined(h.idx, 'Z')).toBe(true)

      await h.deliverRemoved('A', name)
      expect(h.idx.byName.has(name)).toBe(false)

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)
      expect(h.writes).toHaveLength(0)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()

      expect(confirmations).toBe(2)
      expect(h.writes).toHaveLength(0)
      expect(h.controller.owes(name)).toBe(true)
      expect(h.controller.isSaving(name)).toBe(false)
      expect(h.controller.retryUnavailable()).toBe(0)
      expect(isQuarantined(h.idx, 'Z')).toBe(true)
      expect(h.idx.byId.has('Z')).toBe(false)
      expect(h.idx.byName.has(name)).toBe(false)
    }

    // (2) Unrelated-name control: answer carrying only an unrelated hidden name still creates this store.
    {
      let confirmations = 0
      const h = createHarness({
        confirmTarget: async (n, hooks) => {
          confirmations++
          if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
          return confirmRows([{ id: 'U', name: 'global_store_unrelated', item: { other: 1 }, eligible: true }])(n, hooks)
        },
      })
      const { raw, api, name } = h.addItem('item2', 'item2')

      api.global_store = { v: 1 }
      await h.fireTimers()
      expect(confirmations).toBe(1)

      expect(h.controller.retryUnavailable()).toBe(1)
      await checkpoint()
      await h.settleOpenWrites()

      expect(confirmations).toBe(2)
      expect(h.writes.map(w => ({ op: w.op, item: w.item }))).toStrictEqual([{ op: 'create', item: { v: 1 } }])
      expect(raw.global_store).toStrictEqual({ v: 1 })
      expect(h.controller.owes(name)).toBe(false)
    }
  } finally {
    console.error = realError
  }
})

test('failed create confirmation (blocker 3): automatic create claims byName before finalizeCreate so a smaller renamed alias cannot shadow the new document', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    let confirmations = 0
    const h = createHarness({
      confirmTarget: async (n, hooks) => {
        confirmations++
        if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
        return confirmRows([])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1')

    api.global_store = { v: 1 }
    await h.fireTimers()
    expect(confirmations).toBe(1)

    // Deliver smaller-ID `A` under `name`, then rename `A` away so `byName` keeps the stale `A` alias.
    await h.deliverAdded('A', name, { v: 80 })
    await h.deliverModified('A', 'global_store_other', { v: 80 })
    expect(h.idx.byName.get(name)?.id).toBe('A')

    expect(h.controller.retryUnavailable()).toBe(1)
    await checkpoint()

    // Immediately at issue: both `byId` and `byName` must point to the newly created `doc1`, not stale `A`.
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].op).toBe('create')
    const createdId = h.writes[0].id
    expect(h.idx.byId.get(createdId)?.item).toStrictEqual({ v: 1 })
    expect(h.idx.byName.get(name)?.id).toBe(createdId)
    expect(h.idx.byName.get(name)?.item).toStrictEqual({ v: 1 })

    // Pending local edit v=3 across exact echo + ack while an unrelated delivery holds authority cleanup.
    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    api.global_store.v = 3
    await h.deliverEcho(h.writes[0])
    await h.ackWrite(h.writes[0])

    hold.ready(async () => {})
    await hold.done
    repairNameIndex(h.idx)
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(raw.global_store).toStrictEqual({ v: 3 })
    expect(h.idx.byName.get(name)?.item).toStrictEqual({ v: 3 })
    expect(h.writes[h.writes.length - 1].item).toStrictEqual({ v: 3 })
    expect(h.controller.owes(name)).toBe(false)
  } finally {
    console.error = realError
  }
})

test('failed first confirmation (fault 3): focus automatic retry stands down beside another device index on both arrival paths without writing or registering', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    for (const remoteIndex of [20, 99]) {
      // (3a) Another device's focus index delivered before retry -> automatic retry stands down with zero writes.
      {
        let confirmations = 0
        const h = createHarness({
          confirmTarget: async (n, hooks) => {
            confirmations++
            if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
            return confirmRows([])(n, hooks)
          },
        })
        expect(h.controller.save('focus', { index: 42 })).toBe(true)
        await checkpoint()
        expect(confirmations).toBe(1)

        await h.deliverAdded('h_focus', 'focus', { index: remoteIndex })
        expect(h.controller.retryUnavailable()).toBe(1)
        await checkpoint()

        expect(h.writes).toHaveLength(0)
        expect(h.idx.byName.get('focus')?.item).toStrictEqual({ index: remoteIndex })
        expect(h.controller.owes('focus')).toBe(true)
        expect(h.controller.isSaving('focus')).toBe(false)
        expect(h.controller.retryUnavailable()).toBe(0)
      }

      // (3b) Another device's focus index first seen in retry's confirmation -> stands down with zero writes and nothing registered.
      {
        let confirmations = 0
        const h = createHarness({
          confirmTarget: async (n, hooks) => {
            confirmations++
            if (confirmations == 1) throw Object.assign(new Error('client offline'), { code: 'unavailable' })
            return confirmRows([{ id: 'h_focus', name: n, item: { index: remoteIndex } }])(n, hooks)
          },
        })
        expect(h.controller.save('focus', { index: 42 })).toBe(true)
        await checkpoint()
        expect(confirmations).toBe(1)

        expect(h.controller.retryUnavailable()).toBe(1)
        await checkpoint()

        expect(confirmations).toBe(2)
        expect(h.writes).toHaveLength(0)
        expect(h.idx.byName.has('focus')).toBe(false)
        expect(h.idx.byId.has('h_focus')).toBe(false)
        expect(h.controller.owes('focus')).toBe(true)
        expect(h.controller.isSaving('focus')).toBe(false)
        expect(h.controller.retryUnavailable()).toBe(0)
      }
    }
  } finally {
    console.error = realError
  }
})

test('fresh create: create adoption respects deletions', async () => {
  // Fresh create whose confirmation is held while save 2 deletes a key from save 1, then adopts server doc.
  {
    const gate = deferred<void>()
    const h = createHarness({
      confirmTarget: async (n, hooks) => {
        await gate.promise
        return confirmRows([{ id: 'h_srv', name: n, item: { drop: 1, theirs: 2 } }])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('fresh2', 'fresh2')

    api.global_store = { drop: 1, mine: 1 }
    await h.fireTimers()
    delete api.global_store.drop
    await h.fireTimers()

    gate.resolve()
    await checkpoint()
    await h.settleOpenWrites()

    expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
      { op: 'update', id: 'h_srv', item: { mine: 1, theirs: 2 } },
    ])
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { mine: 1, theirs: 2 },
        index: { mine: 1, theirs: 2 },
        payloads: [{ mine: 1, theirs: 2 }],
        localCallbacks: 2,
      })
    )
  }
})

test('retargeted name: lower-id takeover, rename away, and remote removal keep remembered state consistent', async () => {
  // (1) Lower-id duplicate takes over the name while a deleting save is parked behind hold.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h2', state: { a: 1, b: 2 } })

    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    delete api.global_store.b
    await h.fireTimers()

    await h.deliverAdded('h1', name, { a: 1, b: 2, fromLow: 9 })
    hold.ready(async () => {})
    await hold.done
    await checkpoint()
    await h.settleOpenWrites()

    expect(h.writes.map(w => ({ op: w.op, id: w.id, item: w.item }))).toStrictEqual([
      { op: 'update', id: 'h1', item: { a: 1, fromLow: 9 } },
    ])
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { a: 1, fromLow: 9 },
        index: { a: 1, fromLow: 9 },
        payloads: [{ a: 1, fromLow: 9 }],
        localCallbacks: 1,
      })
    )
  }

  // (2) Hidden doc renamed from nameA to nameB: itemB receives it and itemA creates a fresh doc on next edit.
  {
    const h = createHarness({ confirmTarget: confirmRows([]) })
    const a = h.addItem('itemA', 'itemA', { docId: 'h1', state: { v: 1 } })
    const b = h.addItem('itemB', 'itemB')

    a.api.global_store.v = 2
    await h.fireTimers()
    await h.settleOpenWrites()

    await h.deliverModified('h1', b.name, { v: 2, moved: true })
    expect(b.raw.global_store).toStrictEqual({ v: 2, moved: true })
    expect(h.view(b.raw, b.name).remoteCallbacks).toStrictEqual([{ v: 2, moved: true }])

    a.api.global_store.v = 3
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(h.writes.map(w => ({ op: w.op, name: w.name, item: w.item }))).toStrictEqual([
      { op: 'update', name: a.name, item: { v: 2 } },
      { op: 'create', name: a.name, item: { v: 3 } },
    ])
    expect(a.raw.global_store).toStrictEqual({ v: 3 })
    expect(h.idx.byName.get(a.name)?.item).toStrictEqual({ v: 3 })
  }

  // (3) Remote removal: clean owner resets to {} without recreating on read; local clear to {}
  // against an already-removed doc invalidates the owner and updates remembered state to {}.
  {
    const h = createHarness({ confirmTarget: confirmRows([]) })
    const clean = h.addItem('clean', 'clean', { docId: 'hc', state: { v: 1 } })
    await h.deliverRemoved('hc', clean.name)
    void clean.api.global_store
    await h.fireTimers()
    expect(clean.raw.global_store).toStrictEqual({})
    expect(h.idx.byName.has(clean.name)).toBe(false)
    expect(h.writes).toHaveLength(0)

    // Local clear to {} colliding with remote removal updates remembered state to {} so a later
    // remote add carrying the old value { v: 1 } is still delivered rather than skipped as equal.
    const cleared = h.addItem('cleared', 'cleared', { docId: 'hclr', state: { v: 1 } })
    cleared.api.global_store = {}
    await h.deliverRemoved('hclr', cleared.name)
    await h.fireTimers()
    expect(h.writes).toHaveLength(0)
    await h.deliverAdded('hclr2', cleared.name, { v: 1 })
    expect(cleared.raw.global_store).toStrictEqual({ v: 1 })

    // If the backing doc leaves the index without a delivery (e.g. quarantine/prune while known is
    // { v: 1 } and nothing is owed), clearing to {} hits the empty-store shortcut, still invalidates
    // the owner cache, updates known to {}, and issues no empty create.
    removeHidden(h.idx, 'hclr2')
    expect(h.idx.byName.has(cleared.name)).toBe(false)
    cleared.api.global_store = {}
    h.invalidations.length = 0
    await h.fireTimers()
    expect(h.writes).toHaveLength(0)
    expect(h.invalidations.filter(x => x.id == 'cleared')).toHaveLength(1)
    await h.deliverAdded('hclr3', cleared.name, { v: 1 })
    expect(cleared.raw.global_store).toStrictEqual({ v: 1 })
  }
})

test('foreign-key-only deliveries: live overlay with no callback while owed, announced once with render opt-out while idle, and read-safe', async () => {
  // (1) While a write is owed: foreign key overlays onto owner and `known`, NO remote callback fires,
  // and a subsequent bare read + timer does not trigger a spurious save.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { mine: 1, _agent: { rev: 1 } },
    })

    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    api.global_store.mine = 2
    await h.fireTimers()

    await h.deliverModified('h1', name, { mine: 1, _agent: { rev: 2 } })
    expect(raw.global_store).toStrictEqual({ mine: 2, _agent: { rev: 2 } })
    expect(h.view(raw, name).remoteCallbacks).toStrictEqual([])

    void api.global_store
    await h.fireTimers()

    hold.ready(async () => {})
    await hold.done
    await checkpoint()
    await h.settleOpenWrites()

    const expected = { mine: 2, _agent: { rev: 2 } }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: expected,
        index: expected,
        payloads: [expected],
        localCallbacks: 1,
      })
    )
  }

  // (2) While idle (nothing owed): a bridge delivery differing from `known` ONLY in foreign keys
  // overlays onto owner and `known`, leaves an unsaved ordinary edit intact, announces once as
  // remote=true, and honors synchronous `return true` render opt-out — both when saved and when reverted.
  for (const optOut of [true, false]) {
    const h = createHarness({
      onStoreChange: ({ remote }) => (remote && optOut ? true : undefined),
    })
    const { raw, api, name } = h.addItem('item2', 'item2', {
      docId: 'h2',
      state: { mine: 1, _agent: { rev: 1 } },
    })

    api.global_store.mine = 2 // unsaved ordinary edit (seeds known = { mine: 1, _agent: { rev: 1 } })
    h.invalidations.length = 0
    await h.deliverModified('h2', name, { mine: 1, _agent: { rev: 2 } })

    expect(raw.global_store).toStrictEqual({ mine: 2, _agent: { rev: 2 } })
    expect(h.view(raw, name).remoteCallbacks).toStrictEqual([{ mine: 2, _agent: { rev: 2 } }])
    expect(h.invalidations.filter(x => x.id == 'item2').length, `optOut=${optOut}`).toBe(optOut ? 0 : 1)

    await h.fireTimers()
    await h.settleOpenWrites()
    // Follow-up read saves nothing.
    void api.global_store
    await h.fireTimers()

    expect(h.view(raw, name), `saved optOut=${optOut}`).toStrictEqual(
      settled({
        owner: { mine: 2, _agent: { rev: 2 } },
        index: { mine: 2, _agent: { rev: 2 } },
        payloads: [{ mine: 2, _agent: { rev: 2 } }],
        localCallbacks: 1,
        remoteCallbacks: [{ mine: 2, _agent: { rev: 2 } }],
      })
    )
  }

  // (3) Idle foreign-only delivery while an unsaved ordinary edit is then reverted before timer:
  // `_agent` stays updated, announced once, and zero writes are issued.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item3', 'item3', {
      docId: 'h3',
      state: { mine: 1, _agent: { rev: 1 } },
    })
    api.global_store.mine = 2
    await h.deliverModified('h3', name, { mine: 1, _agent: { rev: 2 } })
    api.global_store.mine = 1 // revert before timer
    await h.fireTimers()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { mine: 1, _agent: { rev: 2 } },
        index: { mine: 1, _agent: { rev: 2 } },
        remoteCallbacks: [{ mine: 2, _agent: { rev: 2 } }],
      })
    )
  }
})

test('remembered state lifetime: forgetOwner and clear drop tracked state cleanly', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

  api.global_store.v = 2
  await h.fireTimers()
  api.global_store.v = 3
  await h.fireTimers()
  await h.deliverEcho(h.writes[0])
  await h.ackWrite(h.writes[0])
  await h.ackWrite(h.writes[1]) // owner left as written: owner={v:3}, index={v:2}, knownOwner={v:3}
  expect({ owner: raw.global_store, index: h.idx.byName.get(name)?.item, known: h.storePublisher.knownOwner(name) }).toStrictEqual({
    owner: { v: 3 },
    index: { v: 2 },
    known: { v: 3 },
  })

  h.storePublisher.forgetOwner(name)
  expect(h.storePublisher.knownOwner(name)).toBeUndefined()

  // Re-seeding via a read tracks the current applied state ({ v: 2 }) again; clear() drops all entries.
  void api.global_store
  expect(h.storePublisher.knownOwner(name)).toStrictEqual({ v: 2 })
  h.storePublisher.clear()
  expect(h.storePublisher.knownOwner(name)).toBeUndefined()

  // After clear(), a genuinely different delivery updates the owner and re-establishes tracking.
  await h.deliverModified('h1', name, { v: 5 })
  await h.fireTimers()
  expect(h.storePublisher.knownOwner(name)).toStrictEqual({ v: 5 })
  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 5 },
      index: { v: 5 },
      payloads: [{ v: 2 }, { v: 3 }],
      localCallbacks: 2,
      remoteCallbacks: [{ v: 5 }],
    })
  )
})

// ============================================================================
// Round-2 regression rows (Blocking Findings 1-4 + in-order-echo deletion lead)
// ============================================================================

test('finding 1: replacing or clearing global_store on an item with foreign keys restores them on owner without read loops', async () => {
  const cases: Array<{ label: string; initial: Record<string, any>; next: Record<string, any>; expected: Record<string, any> }> = [
    {
      label: 'replace with _agent',
      initial: { v: 1, _agent: { status: 'idle' } },
      next: { v: 2 },
      expected: { v: 2, _agent: { status: 'idle' } },
    },
    {
      label: 'clear {} with _agent and _task_chat',
      initial: { v: 1, _agent: { status: 'idle' }, _task_chat: { v: 1 } },
      next: {},
      expected: { _agent: { status: 'idle' }, _task_chat: { v: 1 } },
    },
  ]

  // (a) echo-then-ack, (b) ack-then-echo, (c) fixed/no-echo page
  for (const c of cases) {
    for (const order of ['echo-then-ack', 'ack-then-echo', 'no-echo'] as const) {
      const tag = `${c.label} (${order})`
      const h = createHarness()
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: c.initial })

      api.global_store = _.cloneDeep(c.next)
      await h.fireTimers()
      expect(raw.global_store, `${tag}: owner has foreign keys immediately after save`).toStrictEqual(c.expected)

      if (order == 'echo-then-ack') {
        await h.deliverEcho(h.writes[0])
        await h.ackWrite(h.writes[0])
      } else if (order == 'ack-then-echo') {
        await h.ackWrite(h.writes[0])
        await h.deliverEcho(h.writes[0])
      } else {
        await h.ackWrite(h.writes[0])
      }

      // Three bare reads with their timers must issue no extra writes and no extra local callbacks.
      for (let i = 0; i < 3; i++) {
        void api.global_store
        await h.fireTimers()
      }

      expect(h.view(raw, name), tag).toStrictEqual(
        settled({
          owner: c.expected,
          index: c.expected,
          payloads: [c.expected],
          localCallbacks: 1,
        })
      )
    }
  }

  // (d) Listener reading api.global_store inside _on_global_store_change must not spin a write loop.
  {
    let listenerReads = 0
    const h = createHarness({
      onStoreChange: ({ api }) => {
        if (listenerReads++ < 6) void api.global_store
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { status: 'idle' } },
    })

    api.global_store = { v: 2 }
    for (let i = 0; i < 6; i++) await h.fireTimers()
    await h.settleOpenWrites()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { v: 2, _agent: { status: 'idle' } },
        index: { v: 2, _agent: { status: 'idle' } },
        payloads: [{ v: 2, _agent: { status: 'idle' } }],
        localCallbacks: 1,
      })
    )
  }
})

test('finding 3: direct save_global_store before lazy _global_store initialization does not defer deliveries or replay stale state on read', async () => {
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 }, lazy: true })
  expect(raw.global_store).toBeUndefined()

  // Direct save_global_store() before raw.global_store is initialized; remote { v: 2 } arrives before timer.
  api.save_global_store()
  await h.deliverModified('h1', name, { v: 2 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 2 },
      index: { v: 2 },
      remoteCallbacks: [{ v: 2 }],
    })
  )

  // A subsequent bare read + newer remote { v: 3 } must announce { v: 3 } and never write or overwrite it.
  void api.global_store
  await h.deliverModified('h1', name, { v: 3 })
  await h.fireTimers()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { v: 3 },
      index: { v: 3 },
      remoteCallbacks: [{ v: 2 }, { v: 3 }],
    })
  )
})

test('superseding an already-issued deleting write starts mergeBase afresh so a later remote re-addition survives', async () => {
  // Both variants: W1's echo applied before W2's timer, and W1's echo applied right after W2's timer.
  for (const echoBeforeW2 of [true, false]) {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { a: 1, b: 2 } })

    delete api.global_store.b
    await h.fireTimers() // W1 issued (`phase == 'issued'`)
    if (echoBeforeW2) await h.deliverEcho(h.writes[0])

    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    api.global_store.a = 2
    await h.fireTimers() // W2 supersedes issued W1: mergeBase starts afresh from `known` ({ a: 1 })
    if (!echoBeforeW2) await h.deliverEcho(h.writes[0])

    await h.ackWrite(h.writes[0])
    await h.deliverModified('h1', name, { a: 1, b: 99, c: 3 })
    hold.ready(async () => {})
    await hold.done
    await checkpoint()
    await h.settleOpenWrites()

    expect(h.view(raw, name), `echoBeforeW2=${echoBeforeW2}`).toStrictEqual(
      settled({
        owner: { a: 2, b: 99, c: 3 },
        index: { a: 2, b: 99, c: 3 },
        payloads: [{ a: 1 }, { a: 2, b: 99, c: 3 }],
        localCallbacks: 2,
      })
    )
  }
})

test('fixed page (confirmsUpdates): a key deleted and acknowledged without an echo survives when re-added by another device before an unrelated edit', async () => {
  let serverDoc: Record<string, any> = { a: 1, k: 'old' }
  const h = createHarness({
    confirmsUpdates: true,
    confirmTarget: async (n, hooks) => confirmRows([{ id: 'h1', name: n, item: serverDoc }])(n, hooks),
  })
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: serverDoc })

  delete api.global_store.k
  await h.fireTimers()
  serverDoc = _.cloneDeep(h.writes[0].item)
  await h.ackWrite(h.writes[0]) // fixed page: no echo arrives

  // Another device intentionally re-adds `k` and adds `c`.
  serverDoc = { a: 1, k: 'fresh-from-owner', c: 3 }

  // Unrelated local edit here: confirmTarget reads authoritative serverDoc, and re-added `k` survives.
  api.global_store.b = 2
  await h.fireTimers()
  serverDoc = _.cloneDeep(h.writes[1].item)
  await h.ackWrite(h.writes[1])

  const expected = { a: 1, b: 2, k: 'fresh-from-owner', c: 3 }
  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: expected,
      index: expected,
      payloads: [{ a: 1 }, expected],
      localCallbacks: 2,
    })
  )
})

test('a throwing getter at an existing key counts as modified on save and never leaves the ingress gate blocked on delivery', async () => {
  const realError = console.error
  console.error = () => {}
  try {
    // (1) Delivery arriving while an existing key `v` has a throwing getter never blocks ingress.
    {
      const h = createHarness()
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })
      void api.global_store
      await h.fireTimers() // seed known = { v: 1 }

      Object.defineProperty(raw.global_store, 'v', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('boom')
        },
      })
      await h.deliverModified('h1', name, { v: 9 })
      expect(h.ingress.gate()).toBe('writable')
      expect(h.view(raw, name)).toStrictEqual(
        settled({
          owner: { v: 9 },
          index: { v: 9 },
          remoteCallbacks: [{ v: 9 }],
        })
      )
    }

    // (2) Save timer firing with a throwing getter at existing key `v` rejects cleanly, rolls back,
    // and keeps the ingress gate writable.
    {
      const h = createHarness()
      const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })
      void api.global_store
      await h.fireTimers()

      Object.defineProperty(api.global_store, 'v', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('boom')
        },
      })
      await h.fireTimers()
      expect(h.ingress.gate()).toBe('writable')
      expect(h.view(raw, name).failures).toHaveLength(1)
      expect(raw.global_store).toStrictEqual({ v: 1 })
    }
  } finally {
    console.error = realError
  }
})

test('an unrelated local edit preserves a remote append to an untouched array (supervisor note and run log)', async () => {
  // (1) Exact #vault stop_run + supervisor note schedule: local writes only `_owner.stop.r1`
  // while a held delivery appends to `_supervisor.runs.r1.notes` and bumps `updated`.
  {
    const initial = {
      _owner: { stop: {} },
      _bridge: { runs: { r1: { item: 'task' } } },
      _supervisor: { runs: { r1: { updated: 1, notes: [] } } },
    }
    const h = createHarness()
    const { raw, api, name } = h.addItem('vault', 'vault', { docId: 'h1', state: initial })

    const hold = h.openDelivery('h1', 'cipher:supervisor_note')
    api._global_store._owner.stop.r1 = 124
    api.save_global_store({ invalidate_elem_cache: false })
    await h.fireTimers()

    const incoming = _.cloneDeep(initial)
    incoming._supervisor.runs.r1.updated = 2
    incoming._supervisor.runs.r1.notes = [{ t: 2, text: 'two' }] as any
    await h.readyDelivery(hold, 'modified', { id: 'h1', name, item: _.cloneDeep(incoming) })
    await checkpoint()
    await h.settleOpenWrites()

    // Stop is written, remote note is kept, and known scalar `updated` stays local (1), matching master.
    const expected = {
      _owner: { stop: { r1: 124 } },
      _bridge: { runs: { r1: { item: 'task' } } },
      _supervisor: { runs: { r1: { updated: 1, notes: [{ t: 2, text: 'two' }] } } },
    }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: expected,
        index: expected,
        payloads: [expected],
        localCallbacks: 1,
      })
    )
  }

  // (2) Appended run log line (`_bridge.runs.r1.log`, list of strings) beside an unrelated sibling edit.
  {
    const initial = { _owner: { flag: false }, _bridge: { runs: { r1: { log: ['started'] } } } }
    const h = createHarness()
    const { raw, api, name } = h.addItem('run1', 'run1', { docId: 'h1', state: initial })

    const hold = h.openDelivery('h1', 'cipher:log_append')
    api.global_store._owner.flag = true
    await h.fireTimers()

    await h.readyDelivery(hold, 'modified', {
      id: 'h1',
      name,
      item: { _owner: { flag: false }, _bridge: { runs: { r1: { log: ['started', 'step 2'] } } } },
    })
    await checkpoint()
    await h.settleOpenWrites()

    const expected = { _owner: { flag: true }, _bridge: { runs: { r1: { log: ['started', 'step 2'] } } } }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: expected,
        index: expected,
        payloads: [expected],
        localCallbacks: 1,
      })
    )
  }
})

test('lists merge by position as released: unchanged and fixed-page extensions survive, differing prefix adds tail, shorter found keeps local, and shortened list restores tail (limit 6)', async () => {
  // (1) Unchanged `keep` takes the extension [1, 2, 3], while `trim` shortened to [1] in the same
  // save gets its dropped tail [1, 2] back by position (recorded limit 6).
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { keep: [1, 2], trim: [1, 2] },
    })

    const hold = h.openDelivery('h1', 'cipher:ext_and_trim')
    api.global_store.trim = [1]
    await h.fireTimers()

    await h.readyDelivery(hold, 'modified', { id: 'h1', name, item: { keep: [1, 2, 3], trim: [1, 2] } })
    await checkpoint()
    await h.settleOpenWrites()

    const expected = { keep: [1, 2, 3], trim: [1, 2] }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: expected,
        index: expected,
        payloads: [expected],
        localCallbacks: 1,
      })
    )
  }

  // (2) Fixed page (`confirmsUpdates: true`): confirmed extension from [1] to [1, 2] survives an
  // edit of a sibling field, with no overlapping writes.
  {
    let serverDoc: Record<string, any> = { sibling: 1, list: [1] }
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) => confirmRows([{ id: 'h1', name: n, item: serverDoc }])(n, hooks),
    })
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: serverDoc })

    serverDoc = { sibling: 1, list: [1, 2] }
    api.global_store.sibling = 2
    await h.fireTimers()
    serverDoc = _.cloneDeep(h.writes[0].item)
    await h.ackWrite(h.writes[0])

    const expected = { sibling: 2, list: [1, 2] }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: expected,
        index: expected,
        payloads: [expected],
        localCallbacks: 1,
      })
    )
  }

  // (3) Found list differing inside the prefix ([1, 9, 3] vs [1, 2]) keeps existing positions and
  // adds the found tail ([1, 2, 3]); a shorter found list ([9] vs [1, 2]) changes nothing ([1, 2]).
  for (const c of [
    { incomingList: [1, 9, 3], expectedList: [1, 2, 3] },
    { incomingList: [9], expectedList: [1, 2] },
  ]) {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { sibling: 1, list: [1, 2] },
    })

    const hold = h.openDelivery('h1', `cipher:pos_${c.incomingList.join('_')}`)
    api.global_store.sibling = 2
    await h.fireTimers()

    await h.readyDelivery(hold, 'modified', { id: 'h1', name, item: { sibling: 1, list: _.cloneDeep(c.incomingList) } })
    await checkpoint()
    await h.settleOpenWrites()

    const expected = { sibling: 2, list: c.expectedList }
    expect(h.view(raw, name), `incoming=${JSON.stringify(c.incomingList)}`).toStrictEqual(
      settled({
        owner: expected,
        index: expected,
        payloads: [expected],
        localCallbacks: 1,
      })
    )
  }
})

test('superseding a held build after a confirmed list extension preserves a second extension and keeps the released tail-restore outcome on trim (limit 6)', async () => {
  // Round-4 schedules (confirmsUpdates: true, confirmRows, encryptState held on attempt 1):
  // (a) sibling edit `s = 3` with next confirmed [1, 2, 3] keeps [1, 2, 3];
  // (b) trimming `list` to [1] with next confirmed [1, 2] yields [1, 2] (released behavior, limit 6).
  const cases: Array<{
    label: string
    secondEdit: (api: any) => void
    nextConfirmed: number[]
    expected: { s: number; group: { list: number[] } }
  }> = [
    {
      label: 'sibling edit preserves second extension [1, 2, 3]',
      secondEdit: api => void (api.global_store.s = 3),
      nextConfirmed: [1, 2, 3],
      expected: { s: 3, group: { list: [1, 2, 3] } },
    },
    {
      label: 'trim to [1] yields released tail-restore [1, 2] (limit 6)',
      secondEdit: api => void (api.global_store.group.list = [1]),
      nextConfirmed: [1, 2],
      expected: { s: 2, group: { list: [1, 2] } },
    },
  ]

  for (const c of cases) {
    let serverList = [1, 2]
    const encGate = deferred<void>()
    let encCalls = 0
    const h = createHarness({
      confirmsUpdates: true,
      confirmTarget: async (n, hooks) =>
        confirmRows([{ id: 'h1', name: n, item: { s: 1, group: { list: [...serverList] } } }])(n, hooks),
      encryptState: async (state, next) => {
        if (++encCalls == 1) await encGate.promise
        return next(state)
      },
    })
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { s: 1, group: { list: [1] } },
    })

    // First save edits only `s = 2`: confirmation returns [1, 2], build publishes [1, 2] onto owner,
    // and pauses inside encryptState before any write issues.
    api.global_store.s = 2
    await h.fireTimers()
    expect(raw.global_store, `${c.label}: owner after first confirm`).toStrictEqual({ s: 2, group: { list: [1, 2] } })
    expect(h.writes, `${c.label}: no write issued yet`).toHaveLength(0)

    // Second save supersedes before issue, then release encryption and acknowledge the sole write.
    serverList = c.nextConfirmed
    c.secondEdit(api)
    await h.fireTimers()
    encGate.resolve()
    await checkpoint()
    await checkpoint()

    expect(h.writes, `${c.label}: sole write issued`).toHaveLength(1)
    await h.ackWrite(h.writes[0])

    expect(h.view(raw, name), c.label).toStrictEqual(
      settled({
        owner: c.expected,
        index: c.expected,
        payloads: [c.expected],
        localCallbacks: 2,
      })
    )
  }
})

// ============================================================================
// Recorded limits (each is pre-existing released-code behavior left out of the narrowed fix)
// ============================================================================

test('recorded limit: a genuinely new remote ordinary-field value (or older bridge snapshot) during the unsaved-edit window replaces the edit', async () => {
  // Closing this requires pending-edit deferral (`hasPendingEdit` + release paths); matches released code.
  // (1) Genuine remote ordinary-field delivery during the 0 ms unsaved-edit window replaces the edit.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { v: 1 } })

    api.global_store.v = 2 // unsaved edit standing in owner
    await h.deliverModified('h1', name, { v: 9 })
    await h.fireTimers()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { v: 9 },
        index: { v: 9 },
        remoteCallbacks: [{ v: 9 }],
      })
    )
  }

  // (2) An older bridge snapshot whose ordinary fields differ from `known` (e.g. after a no-echo
  // settlement left `known = { v: 2 }`) also replaces an unsaved ordinary edit.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', {
      docId: 'h1',
      state: { v: 1, _agent: { rev: 1 } },
    })

    api.global_store.v = 2
    await h.fireTimers()
    await h.ackWrite(h.writes[0]) // settled without echo: known = { v: 2, _agent: { rev: 1 } }

    api.global_store.v = 3 // unsaved edit
    await h.deliverModified('h1', name, { v: 1, _agent: { rev: 2 } })
    await h.fireTimers()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { v: 1, _agent: { rev: 2 } },
        index: { v: 1, _agent: { rev: 2 } },
        payloads: [{ v: 2, _agent: { rev: 1 } }],
        localCallbacks: 1,
        remoteCallbacks: [{ v: 1, _agent: { rev: 2 } }],
      })
    )
  }
})

test('recorded limit: an older own echo arriving after a newer acknowledged write shows the older state as remote until the newer echo lands', async () => {
  // Closing this requires recognizing the page's own echoes by document id and cipher past settlement.
  // (1) Plain case: E1 briefly displays the older unsnooze as remote before E2 restores the snooze.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

    todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[0])

    todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[1])

    await h.deliverEcho(h.writes[0]) // E1 arrives after A2
    expect(raw.global_store).toStrictEqual(EXPECTED_UNSNOOZE)
    await h.deliverEcho(h.writes[1]) // E2 restores W2

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: EXPECTED_RESNOOZE,
        index: EXPECTED_RESNOOZE,
        payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
        localCallbacks: 2,
        remoteCallbacks: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      })
    )
  }

  // (2) Listener whose next save fires between E1 and E2 makes the rollback permanent.
  {
    const h = createHarness({
      onStoreChange: ({ remote, api }) => {
        if (remote && api.global_store._todoer.order !== 5) api.global_store._todoer.order = 5
      },
    })
    const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

    todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[0])

    todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[1])

    await h.deliverEcho(h.writes[0]) // E1 triggers listener setting order=5 on stale unsnooze
    await h.fireTimers() // W3 fires BEFORE E2
    await h.deliverEcho(h.writes[1])
    await h.deliverEcho(h.writes[2])
    await h.ackWrite(h.writes[2])

    const rolledBack = { _todoer: { ...EXPECTED_UNSNOOZE._todoer, order: 5 } }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: rolledBack,
        index: rolledBack,
        payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE, rolledBack],
        localCallbacks: 3,
        remoteCallbacks: [EXPECTED_UNSNOOZE],
      })
    )
  }

  // (3) Listener with consecutive echoes (E1 and E2 before timer fires): E2 replaces the listener's
  // unsaved edit so `order = 5` disappears while W2 stands.
  {
    const h = createHarness({
      onStoreChange: ({ remote, api }) => {
        if (remote && api.global_store._todoer.snoozed === 0) api.global_store._todoer.order = 5
      },
    })
    const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

    todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[0])

    todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[1])

    await Promise.all([h.deliverEcho(h.writes[0]), h.deliverEcho(h.writes[1])])
    await h.fireTimers()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: EXPECTED_RESNOOZE,
        index: EXPECTED_RESNOOZE,
        payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
        localCallbacks: 2,
        remoteCallbacks: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE],
      })
    )
  }
})

test('recorded limit: an earlier in-order echo applied while a follow-up write is parked restores a field deleted by an acknowledged write', async () => {
  // Closing this requires recognizing the page's own echoes by document id and cipher past settlement.
  const T7D = T_SNOOZE + 7 * 86_400_000

  // (1) Parked failure: W1 -> A1 -> W2 (deletes wake) -> A2 -> W3 parked -> E1 applies -> W3 builds -> E2.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

    todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[0])

    todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
    await h.fireTimers()
    await h.ackWrite(h.writes[1])

    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    todoerSnooze(api, { time: T7D, notify: false, now: T_SNOOZE + 500 })
    await h.fireTimers()

    await h.deliverEcho(h.writes[0]) // E1 puts `wake` back onto holder.item while W3 is parked
    hold.ready(async () => {})
    await hold.done
    await checkpoint()

    await h.deliverEcho(h.writes[1])
    await h.deliverEcho(h.writes[2])
    await h.ackWrite(h.writes[2])

    const restoredW3 = {
      _todoer: {
        snoozed: T7D,
        unsnoozed: T_UNSNOOZE,
        snooze_count: 3,
        snooze_first: T0,
        wake: EXPECTED_UNSNOOZE._todoer.wake,
      },
    }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: restoredW3,
        index: restoredW3,
        payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE, restoredW3],
        localCallbacks: 3,
      })
    )
  }

  // (2) Contrasting positive unparked case: W1 -> W2 -> E1 -> A1 -> A2 -> W3 (unparked) -> E2 -> E3 -> A3
  // keeps `wake` deleted because W3's `save()` overwrites the stale `holder.item` before build.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('todo1', 'todo1', { docId: 'h1', state: INITIAL_SNOOZE })

    todoerUnsnooze(api, true, { wake: 'owner', now: T_UNSNOOZE })
    await h.fireTimers()
    todoerSnooze(api, { time: T3D, notify: false, now: T_SNOOZE })
    await h.fireTimers()

    await h.deliverEcho(h.writes[0])
    await h.ackWrite(h.writes[0])
    await h.ackWrite(h.writes[1])

    todoerSnooze(api, { time: T7D, notify: false, now: T_SNOOZE + 500 })
    await h.fireTimers()

    await h.deliverEcho(h.writes[1])
    await h.deliverEcho(h.writes[2])
    await h.ackWrite(h.writes[2])

    const cleanW3 = {
      _todoer: {
        snoozed: T7D,
        unsnoozed: T_UNSNOOZE,
        snooze_count: 3,
        snooze_first: T0,
      },
    }
    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: cleanW3,
        index: cleanW3,
        payloads: [EXPECTED_UNSNOOZE, EXPECTED_RESNOOZE, cleanW3],
        localCallbacks: 3,
      })
    )
  }
})

test('recorded limit: a build that adopts unseen remote keys publishes over an unsaved edit', async () => {
  // Closing this requires pending-edit deferral (`hasPendingEdit` + release paths); matches released code.
  // (1) Ordinary build adopting unseen remote key `c: 3` publishes over an unsaved local edit `a = 3`.
  {
    const h = createHarness()
    const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { a: 1 } })

    const hold = h.openDelivery('unrelated', 'cipher:unrelated')
    api.global_store.a = 2
    await h.fireTimers()
    await h.deliverModified('h1', name, { a: 1, c: 3 })

    api.global_store.a = 3 // unsaved edit in memory before held build releases
    hold.ready(async () => {})
    await hold.done
    await checkpoint()
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { a: 2, c: 3 },
        index: { a: 2, c: 3 },
        payloads: [{ a: 2, c: 3 }],
        localCallbacks: 1,
      })
    )
  }

  // (2) Fresh create whose confirmation adopts unseen `theirs: 9` publishes over a pending `extra = 2`.
  {
    const confirmGate = deferred<void>()
    const h = createHarness({
      confirmTarget: async (n, hooks) => {
        await confirmGate.promise
        return confirmRows([{ id: 'h_srv', name: n, item: { theirs: 9 } }])(n, hooks)
      },
    })
    const { raw, api, name } = h.addItem('fresh1', 'fresh1')

    api.global_store.mine = 1
    await h.fireTimers() // gen 1 parked inside confirmTarget
    api.global_store.extra = 2 // unsaved edit standing in owner

    confirmGate.resolve()
    await checkpoint()
    await h.fireTimers()
    await h.settleOpenWrites()

    expect(h.view(raw, name)).toStrictEqual(
      settled({
        owner: { mine: 1, theirs: 9 },
        index: { mine: 1, theirs: 9 },
        payloads: [{ mine: 1, theirs: 9 }],
        localCallbacks: 1,
      })
    )
  }
})

test('recorded limit: a superseding save accepted while an earlier write is parked overwrites an unseen remote key added while owed', async () => {
  // Closing this requires preserving unseen keys on `holder.item` at `save()` (or separating
  // optimistic holder state from applied remote state). The released code loses `c: 3` here too,
  // so cutting save-time merge is not a regression.
  const h = createHarness()
  const { raw, api, name } = h.addItem('item1', 'item1', { docId: 'h1', state: { a: 1 } })

  const hold = h.openDelivery('unrelated', 'cipher:unrelated')
  api.global_store.a = 2
  await h.fireTimers() // W1 parked behind hold

  await h.deliverModified('h1', name, { a: 1, c: 3 }) // remote adds unseen c: 3 while W1 is owed
  api.global_store.a = 3
  await h.fireTimers() // W2 overwrites holder.item before W1 builds, dropping c: 3

  hold.ready(async () => {})
  await hold.done
  await checkpoint()
  await h.settleOpenWrites()

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { a: 3 },
      index: { a: 3 },
      payloads: [{ a: 3 }],
      localCallbacks: 2,
    })
  )
})

test('recorded limit: save-first shortened array held across prior echo restores dropped tail', async () => {
  // Lists merge by position, as released (`_.defaultsDeep`), with no base. Closing this requires a
  // three-way merge of lists with the remote state last seen as its base (a separate change).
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

  expect(h.view(raw, name)).toStrictEqual(
    settled({
      owner: { list: [1, 2, 3] },
      index: { list: [1, 2, 3] },
      payloads: [{ list: [1, 2, 3] }, { list: [1, 2, 3] }],
      localCallbacks: 2,
    })
  )
})
