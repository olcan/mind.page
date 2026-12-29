import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createDeleteHoldController, holdOwnerDelete } from '../../src/delete_hold.js'
import { createSaveTaskCounter, isPersonalOwner, type PersonalOwnerState } from '../../src/sync_green_diag.js'
import {
  SYNC_WAIT_DIAG_END_MS,
  SYNC_WAIT_DIAG_RE,
  createSyncWaitDiag,
  parseSyncWaitDiagLine,
  readSyncWaitRouteFacts,
} from '../../src/sync_wait_diag.js'
import { hasChangedAttrs, hasPendingItemWrite, hasUnsavedAttr } from '../../src/unsaved_list.js'
import { stripAttrToken } from '../../src/item_attr.js'
import { decideRemoteEditorUpdate } from '../../src/editor_merge.js'
import lodash from 'lodash'
import { editInertText } from '../../src/inert.js'
import { insertZWSP, removeZWSP, zwspOffset } from '../../src/zwsp.js'
// @ts-expect-error util.js is plain js without a declaration file
import { blockRegExp } from '../../src/util.js'

;(globalThis as any).window ??= { _shortcut_hosts: [] }
;(globalThis as any)._ ??= lodash
import { type HiddenIndex, registerHidden } from '../../src/hidden.js'
import { createHiddenIngress } from '../../src/hidden_ingress.js'
import { createRecordAllocator } from '../../src/hidden_listener_records.js'
import { createHiddenPersistence } from '../../src/hidden_persistence.js'
import { findPreviousCopy, type HistoryEntry } from '../../src/last_change.js'
import { receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import {
  SYNC_SIGN_CHECKED_MS,
  SYNC_SIGN_DELAY_MS,
  SYNC_SIGN_ORDINARY_MS,
  SYNC_SIGN_TEXT,
  SYNC_SIGN_UNCONFIRMED_MS,
  SYNC_SIGN_WAIT_TEXT,
  createSyncSign,
  type SyncPendingWork,
  type SyncSignContext,
  type SyncSignState,
} from '../../src/sync_sign.js'
import {
  applyRestoringWitness,
  createFixedHoldDeferrals,
  reconcileDeferred,
  supersedingApplier,
  type ReconcileItem,
} from '../../src/reconcile.js'
import {
  createBlindFailureTracker,
  createDeferredReconcileScheduler,
  createSyncWorkTracker,
  type BlindFailureTracker,
  DEFERRED_APPLY_FAILED,
  SYNC_FAILURE_TEXT,
  type SyncFailureLabel,
  type SyncWorkNotice,
  type SyncWorkTracker,
  wrapServerOp,
} from '../../src/sync_work.js'
import { createClock, deferred } from './sync_clock.js'

const LIVE: SyncSignContext = { eligible: true, visible: true, suppressed: false }
const MEMORY_DB = { _firestoreClient: { _offlineComponents: { kind: 'memory' } } }
const PERSISTENT_DB = { _firestoreClient: { _offlineComponents: { kind: 'persistent' } } }

function createRealHarness(
  db: unknown = MEMORY_DB,
  extraOpts: {
    extraPendingWork?: () => SyncPendingWork
    readFailedDebt?: () => SyncFailureLabel | null
  } = {},
) {
  const clock = createClock()
  const history: (SyncSignState | null)[] = []
  let serverOpsInFlight = 0
  let workChecks = 0
  const reloadHolds = new Set<{ id: string }>()
  const syncCallbacks: Array<() => void> = []
  const syncWork = createSyncWorkTracker()
  const deleteHolds = createDeleteHoldController(
    (_db, cb) => {
      syncCallbacks.push(cb)
      return () => {}
    },
    () => syncWork.notifyChange(),
    () => syncWork.begin(),
  )

  const trackServerOp = <F extends (...args: any[]) => Promise<any>>(fn: F): F =>
    wrapServerOp(fn, {
      onEnter: () => {
        serverOpsInFlight++
      },
      onExit: () => {
        serverOpsInFlight--
      },
      tracker: syncWork,
    })

  const holdReload = (id: string) => {
    const entry = { id }
    reloadHolds.add(entry)
    return () => {
      if (reloadHolds.delete(entry) && reloadHolds.size === 0) syncWork.notifyChange()
    }
  }

  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    hasPendingWork: () => {
      workChecks++
      if (syncWork.rawOpsCount() > 0 || deleteHolds.hasUnsettled() || reloadHolds.size > 0) return true
      return extraOpts.extraPendingWork?.() ?? false
    },
    readFailedDebt: extraOpts.readFailedDebt,
    work: syncWork,
    onChange: next => history.push(next),
  })

  let receipt: Receipt = { n: 0, current: false }
  const nextReceipt = (fromCache: boolean) => {
    receipt = receiveSnapshot(receipt, fromCache)
    sign.onReceipt(receipt)
    return receipt
  }
  const applyClean = () => {
    const r = nextReceipt(false)
    sign.onApplied(r, true)
    return r
  }
  applyClean()
  sign.onConfirmed()
  history.length = 0

  const startOwnerDelete = (
    rawDelete: () => Promise<unknown>,
    onSuccess: () => unknown = () => {},
    onError: (err: unknown) => void = () => {},
    id = 'item-1',
    name = '#item',
  ) => {
    const deleteDoc = trackServerOp(rawDelete)
    holdOwnerDelete(
      deleteHolds,
      db,
      id,
      name,
      () => deleteDoc(),
      onSuccess,
      onError,
      () => syncWork.begin(),
    )
  }

  const resetAccount = () => {
    deleteHolds.clear()
    syncWork.reset()
    sign.onAccountChange()
  }

  return {
    clock,
    sign,
    syncWork,
    history,
    deleteHolds,
    syncCallbacks,
    nextReceipt,
    applyClean,
    holdReload,
    trackServerOp,
    startOwnerDelete,
    resetAccount,
    getServerOpsInFlight: () => serverOpsInFlight,
    getWorkChecks: () => workChecks,
  }
}

const ROUTE_SOURCE = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')

function compileRouteFragment(args: readonly string[], body: string) {
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...args, js)
}

function extractCreateTailFactory() {
  const start = ROUTE_SOURCE.indexOf('    const finishCreate = !readonly && typeof syncWork !==')
  const endMarker = "\n    return (window['_mindbox_return'] = _item(item.id))"
  const end = ROUTE_SOURCE.indexOf(endMarker, start)
  if (start < 0 || end < 0) throw new Error('create tail not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end)
  return compileRouteFragment(
    [
      'readonly',
      'save',
      'syncWork',
      'item',
      'itemToSave',
      'written',
      'items',
      'indexFromId',
      'tempIdFromSavedId',
      'createdBoxId',
      'editorText',
      'keptTimesQuery',
      'replaceStateOnEditorChange',
      'lastEditorChangeTime',
      'encryptItem',
      'doc',
      'collection',
      'getFirestore',
      'firebase',
      'fenceV1Item',
      'setDoc',
      'deleteDoc',
      'addDoc',
      'serverTimestamp',
      'wakeStoreSaves',
      'onSaveDone',
      'scheduleReconcile',
      'lastChangeController',
      'faultNotes',
      'faultToken',
      '_modal_alert',
      'upgradeSettledQuery',
      'onEditorChange',
      'textArea',
      'tick',
    ],
    snippet,
  )
}

function extractRouteUnsavedFactory() {
  const start = ROUTE_SOURCE.indexOf('  const editorUnsaved = item =>')
  const end = ROUTE_SOURCE.indexOf('\n  // set by the page-cache restore', start)
  if (start < 0 || end < 0) throw new Error('unsaved predicate block not found in src/routes/index.svelte')
  const intentLine = ROUTE_SOURCE.indexOf('  const hasLocalIntent = item =>')
  const intentEnd = ROUTE_SOURCE.indexOf('\n', intentLine)
  if (intentLine < 0 || intentEnd < 0) throw new Error('hasLocalIntent not found in src/routes/index.svelte')
  const snippet =
    ROUTE_SOURCE.slice(intentLine, intentEnd) +
    '\n' +
    ROUTE_SOURCE.slice(start, end) +
    '\nreturn { hasLocalIntent, editorUnsaved, changedAttrs, itemWritePending, attrNeedsSave, unsaved }'
  return compileRouteFragment(
    ['removeZWSP', 'hasChangedAttrs', 'hasPendingItemWrite', 'hasUnsavedAttr', 'stripAttrToken', 'readonly', 'fixed', '_'],
    snippet,
  )
}

function extractRouteCreateSeedFactory() {
  const initStart = ROUTE_SOURCE.indexOf('  function initItemState(')
  const initEnd = ROUTE_SOURCE.indexOf('\n  // returns whether the rebuild ran to completion', initStart)
  const seedStart = ROUTE_SOURCE.indexOf('    let itemToSave = { user: user.uid, time, attr, text }')
  const seedEnd = ROUTE_SOURCE.indexOf('\n    items = [item, ...items]', seedStart)
  const quoteStart = ROUTE_SOURCE.indexOf('    item.editorText = quote ? ')
  const quoteEnd = ROUTE_SOURCE.indexOf('\n', quoteStart)
  if (initStart < 0 || initEnd < 0 || seedStart < 0 || seedEnd < 0 || quoteStart < 0 || quoteEnd < 0) {
    throw new Error('create seed / quote / initItemState fragments not found in src/routes/index.svelte')
  }
  const snippet =
    ROUTE_SOURCE.slice(initStart, initEnd) +
    '\n' +
    ROUTE_SOURCE.slice(seedStart, seedEnd) +
    '\n' +
    ROUTE_SOURCE.slice(quoteStart, quoteEnd) +
    '\nreturn { itemToSave, item }'
  return compileRouteFragment(
    ['_', 'fixed', 'itemMeta', 'user', 'time', 'attr', 'text', 'editing', 'save', 'quote', 'sessionCounter'],
    snippet,
  )
}

function extractRouteOnSaveDoneFactory() {
  const start = ROUTE_SOURCE.indexOf('  async function onSaveDone(')
  const end = ROUTE_SOURCE.indexOf('\n  function onItemEscape(', start)
  if (start < 0 || end < 0) throw new Error('onSaveDone not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn onSaveDone'
  return compileRouteFragment(['decryptItem', 'indexFromId', 'items', '_', 'stripAttrToken'], snippet)
}

const makeRouteUnsaved = extractRouteUnsavedFactory()
const makeRouteCreateSeed = extractRouteCreateSeedFactory()
const makeRouteOnSaveDone = extractRouteOnSaveDoneFactory()
const runRouteCreateTail = extractCreateTailFactory()

function extractSaveItemFactory() {
  const start = ROUTE_SOURCE.indexOf('  function saveItem(')
  const end = ROUTE_SOURCE.indexOf('\n  // https://stackoverflow.com/a/9039885', start)
  if (start < 0 || end < 0) throw new Error('saveItem not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn saveItem'
  return compileRouteFragment(
    [
      '_',
      'readonly',
      'syncWork',
      'saveTasks',
      'items',
      'indexFromId',
      '_exists',
      '_delay',
      'hasFixedRemovalHold',
      'blockFixedSave',
      'hash',
      'itemTextChanged',
      'consumeShareRemovals',
      'stripAttrToken',
      'onSaveDone',
      'encryptItem',
      'fenceV1Item',
      'submitItemUpdate',
      'addDoc',
      'collection',
      'getFirestore',
      'firebase',
      'user',
      'serverTimestamp',
      'lastChangeController',
      'scheduleReconcile',
    ],
    snippet,
  )
}

function extractRouteSyncSignCallbacks() {
  const start = ROUTE_SOURCE.indexOf('  const syncSign = createSyncSign({')
  const end = ROUTE_SOURCE.indexOf('\n  const resetSyncState = () => {', start)
  if (start < 0 || end < 0) throw new Error('syncSign block not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn syncSign'
  return compileRouteFragment(
    [
      'createSyncSign',
      'isClient',
      'navigator',
      'document',
      'syncWork',
      'pushProfileReadsInFlight',
      'deferredRemoteChanges',
      'blindFailures',
      'hasVoluntarySignOutWork',
      'deleteHolds',
      'reloadHolds',
      'hasOwedHiddenState',
      'processed',
      'items',
      'itemWritePending',
      'unsaved',
      'signedOut',
      'ingressStopped',
      'hiddenPersistence',
      'hiddenIngress',
      'deferredReconciler',
      'SYNC_FAILURE_TEXT',
      'DEFERRED_APPLY_FAILED',
      'syncSignState',
      'clearSyncSignPress',
      'syncWaitDiag',
      'Date',
      'setTimeout',
      'clearTimeout',
    ],
    snippet,
  )
}

function extractRouteSyncWaitDiagFactory() {
  const start = ROUTE_SOURCE.indexOf('  const syncWaitDiag = createSyncWaitDiag({')
  const end = ROUTE_SOURCE.indexOf('\n  const syncSign = createSyncSign({', start)
  if (start < 0 || end < 0) throw new Error('syncWaitDiag block not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn syncWaitDiag'
  return compileRouteFragment(
    [
      'createSyncWaitDiag',
      'readSyncWaitRouteFacts',
      'Date',
      'isPersonalOwnerNow',
      'warnDiagnostic',
      'syncWork',
      'signedOut',
      'hiddenPersistence',
      'hasOwedHiddenState',
      'hiddenIngress',
      'deferredRemoteChanges',
      'blindFailures',
      'deleteHolds',
      'processed',
      'items',
      'itemWritePending',
      'editorUnsaved',
      'reloadHolds',
      'isClient',
      'window',
    ],
    snippet,
  )
}

function extractBatchLandedFactory() {
  const start = ROUTE_SOURCE.indexOf('            const context = { lease, batch }')
  const end = ROUTE_SOURCE.indexOf('\n            // PREPARATION:', start)
  if (start < 0 || end < 0) throw new Error('batch.landed block not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end)
  return compileRouteFragment(
    [
      'lease',
      'batch',
      'activeIngressContexts',
      'settleApplied',
      'ingressStopped',
      'syncWork',
      'SYNC_FAILURE_TEXT',
      'snapReceipt',
      'blindFailures',
    ],
    snippet,
  )
}

function extractCompositionFlushFactory() {
  const start = ROUTE_SOURCE.indexOf('  function applyRemoteToOpenEditor(')
  const end = ROUTE_SOURCE.indexOf('\n  function restoreItemEditor(', start)
  if (start < 0 || end < 0) throw new Error('composition flush block not found in src/routes/index.svelte')
  const snippet =
    ROUTE_SOURCE.slice(start, end) +
    '\nreturn { applyRemoteToOpenEditor, flushPendingRemoteToOpenEditor, onItemCompositionChange }'
  return compileRouteFragment(
    [
      'items',
      'indexFromId',
      'textArea',
      'decideRemoteEditorUpdate',
      'removeZWSP',
      'insertZWSP',
      'writeOpenEditorText',
      'pushController',
      'unsaved',
      'syncWork',
      'syncSign',
    ],
    snippet,
  )
}

function extractRouteHoldReloadFactory() {
  const start = ROUTE_SOURCE.indexOf('  const reloadHolds = new Set<')
  const end = ROUTE_SOURCE.indexOf('\n  // scoped reload holds for owner deletes', start)
  if (start < 0 || end < 0) throw new Error('holdReload block not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn { reloadHolds, holdReload }'
  return compileRouteFragment(['syncWork'], snippet)
}

const makeRouteHoldReload = extractRouteHoldReloadFactory()
const makeRouteSyncSign = extractRouteSyncSignCallbacks()
const makeRouteSyncWaitDiag = extractRouteSyncWaitDiagFactory()
const runRouteBatchLanded = extractBatchLandedFactory()

function createRouteSyncSign(opts: {
  clock: ReturnType<typeof createClock>
  syncWork: SyncWorkTracker
  ingress?: ReturnType<typeof createHiddenIngress>
  deleteHolds?: { hasUnsettled: () => boolean }
  reloadHolds?: Set<unknown>
  deferrals?: Map<string, number>
  blindFailures?: BlindFailureTracker
  deferredReconciler?: { hasFailedDebt: () => boolean }
  hiddenPersistence?: { owesAppState: () => boolean; hasFailedAppState: () => boolean; isSavingAppState: () => boolean }
  items?: any[]
  itemWritePending?: (item: any) => boolean
  unsaved?: (item: any) => boolean
  pushProfileReadsInFlight?: number
  onChange?: (state: SyncSignState | null) => void
  context?: SyncSignContext
  onGuardCheck?: () => void
  onActivityCheck?: () => void
  syncWaitDiag?: { onLongWait: (snap: any) => void }
}): ReturnType<typeof createSyncSign> {
  const ingress = opts.ingress ?? createHiddenIngress()
  const hiddenPersistence = opts.hiddenPersistence ?? {
    owesAppState: () => false,
    hasFailedAppState: () => false,
    isSavingAppState: () => false,
  }
  return makeRouteSyncSign(
    (deps: any) =>
      createSyncSign({
        ...deps,
        now: opts.clock.now,
        setTimer: opts.clock.setTimer,
        clearTimer: opts.clock.clearTimer,
        online: true,
        context: opts.context ?? LIVE,
        hasActiveWork: opts.onActivityCheck
          ? () => {
              opts.onActivityCheck!()
              return deps.hasActiveWork?.() ?? false
            }
          : deps.hasActiveWork,
        hasPendingWork: opts.onGuardCheck
          ? () => {
              opts.onGuardCheck!()
              return deps.hasPendingWork()
            }
          : deps.hasPendingWork,
        onChange: opts.onChange ?? (() => {}),
      }),
    false,
    { onLine: true },
    { visibilityState: 'visible' },
    opts.syncWork,
    opts.pushProfileReadsInFlight ?? 0,
    opts.deferrals ?? new Map<string, number>(),
    opts.blindFailures ?? createBlindFailureTracker(),
    () => hiddenPersistence.owesAppState(),
    opts.deleteHolds ?? { hasUnsettled: () => false },
    opts.reloadHolds ?? new Set<unknown>(),
    () => hiddenPersistence.owesAppState(),
    true,
    opts.items ?? [],
    opts.itemWritePending ?? ((it: any) => hasPendingItemWrite(it, !!(it?.unackedWrites?.length || it?.saveTask || it?.saving))),
    opts.unsaved ?? (() => false),
    false,
    false,
    hiddenPersistence,
    ingress,
    opts.deferredReconciler ?? { hasFailedDebt: () => false },
    SYNC_FAILURE_TEXT,
    DEFERRED_APPLY_FAILED,
    null,
    () => {},
    opts.syncWaitDiag ?? { onLongWait: () => {} },
    { now: opts.clock.now },
    opts.clock.setTimer,
    opts.clock.clearTimer,
  )
}

function createHiddenSyncHarness(opts: {
  confirmMode?: 'absent' | 'unavailable-then-absent' | 'unavailable-always' | 'present-on-retry'
  writeMode?: 'ok' | 'permission-denied' | 'not-found-then-ok' | 'held-then-reject'
  updateDoc?: (id: string, data: any) => Promise<void>
  createDoc?: (id: string, data: any) => Promise<void>
  confirmTarget?: (name: string, hooks: any) => Promise<any>
  reconcileOwner?: (name: string) => void
  acquireSecret?: () => Promise<void>
} = {}) {
  const clock = createClock()
  const history: (SyncSignState | null)[] = []
  const syncWork = createSyncWorkTracker()
  const ingress = createHiddenIngress()
  const allocator = createRecordAllocator({ onBlindError: () => {} })
  const activeIngressContexts = new Set<unknown>()
  const index: HiddenIndex = { byId: new Map(), byName: new Map(), quarantined: new Set() }
  let writeMode = opts.writeMode ?? 'ok'
  let confirmCalls = 0
  let updateCalls = 0
  let createCalls = 0
  let guardCalls = 0
  let idSeq = 1
  let savedCipher = ''
  let hiddenSyncGen = syncWork.generation()
  let latestReceipt: Receipt = { n: 0, current: false }
  let pendingWrite: { id: string; cipher: string; gate: ReturnType<typeof deferred<void>> } | null = null
  let writeIssued = deferred<void>()
  let confirmDone = deferred<void>()
  let syncSettled = deferred<void>()
  let syncFailed = deferred<void>()

  const wrap = <F extends (...args: any[]) => Promise<any>>(fn: F): F =>
    wrapServerOp(fn, { onEnter: () => {}, onExit: () => {}, tracker: syncWork })

  const wrappedUpdateDoc = wrap(async (id: string, data: any) => {
    updateCalls++
    savedCipher = data.cipher ?? ''
    if (opts.updateDoc) {
      await opts.updateDoc(id, data)
      return
    }
    if (writeMode === 'permission-denied') throw Object.assign(new Error('denied'), { code: 'permission-denied' })
    if (writeMode === 'not-found-then-ok' && updateCalls === 1) {
      throw Object.assign(new Error('not found'), { code: 'not-found' })
    }
    const gate = deferred<void>()
    pendingWrite = { id, cipher: data.cipher, gate }
    writeIssued.resolve()
    writeIssued = deferred<void>()
    await gate.promise
  })

  const wrappedCreateDoc = wrap(async (id: string, data: any) => {
    createCalls++
    savedCipher = data.cipher ?? ''
    if (opts.createDoc) {
      await opts.createDoc(id, data)
      return
    }
    if (writeMode === 'permission-denied') throw Object.assign(new Error('denied'), { code: 'permission-denied' })
    const gate = deferred<void>()
    pendingWrite = { id, cipher: data.cipher, gate }
    writeIssued.resolve()
    writeIssued = deferred<void>()
    await gate.promise
  })

  const hp = createHiddenPersistence({
    index: () => index,
    encryptState: async data => ({ ...data, cipher: `enc:${JSON.stringify(data)}` }),
    acquireSecret: opts.acquireSecret ?? (async () => {}),
    updateDoc: wrappedUpdateDoc,
    createDoc: wrappedCreateDoc,
    newDocId: () => `doc_${idSeq++}`,
    newTempId: () => `tmp_${idSeq++}`,
    gate: () => ingress.gate(),
    receiptFrontier: id => ingress.receiptFrontier(id),
    whenActionable: () => ingress.whenActionable(),
    whenWritable: () => ingress.whenWritable(),
    fillDefaults: () => {},
    syncOwner: () => undefined,
    reconcileOwner: opts.reconcileOwner ?? (() => {}),
    notifyFailure: () => {},
    armEcho: (id, cipher) => ingress.armEcho(id, cipher),
    invalidateAuthority: () => ingress.invalidateAuthority(),
    registerTargetRow: (wrapper, merge) => {
      registerHidden(index, wrapper, merge)
      return undefined
    },
    readonly: () => false,
    confirmsUpdates: false,
    confirmTarget:
      opts.confirmTarget ??
      (async (_name, hooks) => {
        confirmCalls++
        const m = hooks.captureReadMarker()
        try {
          if (opts.confirmMode === 'unavailable-always') {
            throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
          }
          if (opts.confirmMode === 'unavailable-then-absent' && confirmCalls === 1) {
            throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
          }
          if (opts.confirmMode === 'present-on-retry') {
            if (confirmCalls === 1) throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
            const answer = new Map([
              [
                'existing_id',
                {
                  id: 'existing_id',
                  kind: 'hidden' as const,
                  name: 'global_store_1',
                  wrapper: { id: 'existing_id', name: 'global_store_1', item: { a: 1 } },
                  eligible: true,
                },
              ],
            ])
            return hooks.commit(answer, m)
          }
          return hooks.commit(new Map(), m)
        } finally {
          confirmDone.resolve()
          confirmDone = deferred<void>()
        }
      }),
    onSyncState: event => {
      if (event === 'started') {
        hiddenSyncGen = syncWork.generation()
        syncWork.notifyChange()
      } else if (event === 'failed') {
        syncWork.reportFailure(SYNC_FAILURE_TEXT.save, hiddenSyncGen)
        syncFailed.resolve()
        syncFailed = deferred<void>()
      } else if (event === 'apply-failed') {
        syncWork.reportFailure(SYNC_FAILURE_TEXT.apply, hiddenSyncGen)
      } else {
        syncWork.notifyChange()
        if (event === 'settled') {
          syncSettled.resolve()
          syncSettled = deferred<void>()
        }
      }
    },
  })

  const sign = createRouteSyncSign({
    clock,
    syncWork,
    ingress,
    hiddenPersistence: hp,
    onChange: next => history.push(next),
    onGuardCheck: () => {
      guardCalls++
    },
  })

  const r0 = receiveSnapshot(latestReceipt, false)
  latestReceipt = r0
  sign.onReceipt(r0)
  sign.onConfirmed()
  sign.onApplied(r0, true)
  history.length = 0
  guardCalls = 0

  const settleSnapshot = (optsSnap: { current?: boolean; docId?: string; cipher?: string; apply?: () => Promise<void> }) => {
    const receipt = receiveSnapshot(latestReceipt, !(optsSnap.current ?? true))
    latestReceipt = receipt
    sign.onReceipt(receipt)
    const lease = ingress.reserveAuthority(receipt.current)
    const reqs = optsSnap.docId
      ? [{ kind: 'admitted' as const, id: optsSnap.docId, handle: ingress.open(optsSnap.docId, optsSnap.cipher) }]
      : []
    const batch = allocator.allocate(reqs, () => lease.revoke())
    const settleApplied = ({ failed }: { failed: boolean }) => {
      if (failed) lease.fail()
      else lease.seal()
      void lease.done.then(() => {
        if (!failed && receipt.current && receipt.n === latestReceipt.n) {
          sign.onApplied(receipt, true)
        }
      })
    }
    runRouteBatchLanded(
      lease,
      batch,
      activeIngressContexts,
      settleApplied,
      false,
      syncWork,
      SYNC_FAILURE_TEXT,
      receipt,
      createBlindFailureTracker(),
    )
    if (reqs.length) {
      const rec = batch.records[0]
      if (rec.kind === 'admitted') {
        rec.schedule(optsSnap.apply ?? (async () => {}))
      }
      rec.finish()
    }
    return { receipt, batch, lease }
  }

  const finishPendingWrite = async () => {
    const cur = pendingWrite!
    pendingWrite = null
    const snap = settleSnapshot({ docId: cur.id, cipher: cur.cipher, apply: async () => {} })
    await snap.lease.done
    const done = syncSettled.promise
    cur.gate.resolve()
    await done
  }

  return {
    clock,
    sign,
    syncWork,
    ingress,
    hp,
    index,
    history,
    settleSnapshot,
    finishPendingWrite,
    awaitWriteIssued: () => writeIssued.promise,
    awaitConfirmDone: () => confirmDone.promise,
    awaitSyncSettled: () => syncSettled.promise,
    awaitSyncFailed: () => syncFailed.promise,
    getPendingWrite: () => pendingWrite,
    rejectPendingWrite: (err: unknown) => {
      const cur = pendingWrite!
      pendingWrite = null
      cur.gate.reject(err)
    },
    setWriteMode: (next: typeof writeMode) => {
      writeMode = next
    },
    getCounts: () => ({ confirmCalls, updateCalls, createCalls }),
    getSavedCipher: () => savedCipher,
    getGuardCalls: () => guardCalls,
    resetGuardCalls: () => {
      guardCalls = 0
    },
  }
}

function extractSetEditableFactory() {
  const start = ROUTE_SOURCE.indexOf('    set editable(editable: boolean) {')
  const end = ROUTE_SOURCE.indexOf('\n    get pushable(): boolean {', start)
  if (start < 0 || end < 0) throw new Error('set editable not found in src/routes/index.svelte')
  const body = 'const obj = { id, _update_attr_async, ' + ROUTE_SOURCE.slice(start, end) + ' }\nreturn obj'
  return compileRouteFragment(
    ['id', '_update_attr_async', 'item', 'items', 'changedAttrs', 'syncWork', 'syncSign'],
    body,
  )
}

function extractShareMethodsFactory() {
  const start = ROUTE_SOURCE.indexOf('    // share item under key')
  const end = ROUTE_SOURCE.indexOf('\n    // dispatch task to update to this.attr[prop]', start)
  if (start < 0 || end < 0) throw new Error('share/unshare methods not found in src/routes/index.svelte')
  const body = 'const obj = { id, _update_attr_async, ' + ROUTE_SOURCE.slice(start, end).replace(/\n    unshare\(/, ',\n    unshare(') + ' }\nreturn obj'
  return compileRouteFragment(
    ['id', '_update_attr_async', 'item', '_', 'changedAttrs', 'syncSign'],
    body,
  )
}

function extractItemAttrChangedFactory() {
  const start = ROUTE_SOURCE.indexOf('  function itemAttrChanged(id, remote) {')
  const end = ROUTE_SOURCE.indexOf('\n  function onTouchStart(', start)
  if (start < 0 || end < 0) throw new Error('itemAttrChanged not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn itemAttrChanged'
  return compileRouteFragment(
    ['items', 'indexFromId', 'changedAttrs', 'syncSign', 'itemDefinesFunction', '_item'],
    snippet,
  )
}

function extractOnItemEditedFactory() {
  const start = ROUTE_SOURCE.indexOf('  function onItemEdited(')
  const end = ROUTE_SOURCE.indexOf('\n  // `own_editor`:', start)
  if (start < 0 || end < 0) throw new Error('onItemEdited not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn onItemEdited'
  return compileRouteFragment(['lastEditTime', 'items', 'unsaved', 'syncWork', 'syncSign'], snippet)
}

function extractOnItemEditingFactory() {
  const start = ROUTE_SOURCE.indexOf('  function onItemEditing(')
  const end = ROUTE_SOURCE.indexOf('\n  // WARNING: onItemFocused may NOT be invoked', start)
  if (start < 0 || end < 0) throw new Error('onItemEditing not found in src/routes/index.svelte')
  const snippet = ROUTE_SOURCE.slice(start, end) + '\nreturn onItemEditing'
  return compileRouteFragment(
    [
      'items',
      'indexFromId',
      'editingItems',
      'focusedItem',
      'flushPendingRemoteToOpenEditor',
      'hasFixedRemovalHold',
      'blockFixedSave',
      '_item',
      'attrNeedsSave',
      'saveItem',
      '_modal',
      'carryInput',
      'fixed',
      'textArea',
      'deleteConfirmPending',
      'modal',
      'subtreeDescendants',
      'confirmDeleteWithDescendants',
      'deleteItem',
      'pushController',
      'lastEditorChangeTime',
      'onEditorChange',
      'editorText',
      'tick',
      'lastFocusedEditElement',
      'lastScrollTime',
      'restoreItemEditor',
      'selectionOf',
      'itemTextChanged',
      'clearRunArtifacts',
      'appendJSOutput',
      'lastEditItem',
      'syncWork',
      'deferredRemoteChanges',
      'hasLocalIntent',
      'scheduleReconcile',
      'followSelection',
      'scroller',
      'focusOnNearestEditingItem',
      'narrating',
      'update_dom',
      'document',
      'scrollTopOf',
      'scrollTo',
      'pageTop',
      'visualViewport',
      'unsaved',
      'syncSign',
    ],
    snippet,
  )
}

function extractItemWriteFactory() {
  const start = ROUTE_SOURCE.indexOf("    write(text: string, type: string = '_output', options = {}): boolean {")
  const end = ROUTE_SOURCE.indexOf('\n    clear(type: string, options) {', start)
  if (start < 0 || end < 0) throw new Error('write method not found in src/routes/index.svelte')
  const body =
    'const obj = {\n' +
    '  id,\n' +
    '  get name() { return item(this.id).name ?? "" },\n' +
    '  get index() { return items.indexOf(item(this.id)) },\n' +
    '  get text() { return item(this.id).text },\n' +
    '  get editing() { return !!item(this.id).editing },\n' +
    '  read_only: false,\n' +
    '  invalidate_elem_cache: () => {},\n' +
    ROUTE_SOURCE.slice(start, end) +
    '\n}\nreturn obj'
  return compileRouteFragment(
    [
      'id',
      'item',
      'items',
      'stringify',
      'WRITE_CONFIRM_BLOCK_LENGTH',
      'WRITE_CONFIRM_WHOLE_LENGTH',
      'confirm',
      'hasFixedRemovalHold',
      'editInertText',
      'removeBlock',
      'appendBlock',
      'extractBlock',
      'saveItem',
      'writeOpenEditorText',
      'itemTextChanged',
      'setTimeout',
      'carryInput',
      'lastEditorChangeTime',
      'onEditorChange',
      'editorText',
      'unsaved',
      'syncWork',
      'syncSign',
    ],
    body,
  )
}

function extractRunItemFactory() {
  const clearStart = ROUTE_SOURCE.indexOf('  function clearRunArtifacts(text: string): string {')
  const clearEnd = ROUTE_SOURCE.indexOf('\n  function update_dom() {', clearStart)
  if (clearStart < 0 || clearEnd < 0) throw new Error('clearRunArtifacts not found in src/routes/index.svelte')

  const blockStart = ROUTE_SOURCE.indexOf('  function removeBlock(text: string, type: string) {')
  const blockEnd = ROUTE_SOURCE.indexOf('\n  function appendBlock(', blockStart)
  if (blockStart < 0 || blockEnd < 0) throw new Error('removeBlock/clearBlock not found in src/routes/index.svelte')

  const writeEdStart = ROUTE_SOURCE.indexOf('  function writeOpenEditorText(')
  const writeEdEnd = ROUTE_SOURCE.indexOf('\n  // keeps unsaved typing in an open editor', writeEdStart)
  if (writeEdStart < 0 || writeEdEnd < 0) throw new Error('writeOpenEditorText not found in src/routes/index.svelte')

  const runStart = ROUTE_SOURCE.indexOf('    const runItem = () => {')
  const runEnd = ROUTE_SOURCE.indexOf('\n    // run immediately if touch_first == false', runStart)
  if (runStart < 0 || runEnd < 0) throw new Error('runItem not found in src/routes/index.svelte')

  const snippet = [
    ROUTE_SOURCE.slice(blockStart, blockEnd),
    ROUTE_SOURCE.slice(clearStart, clearEnd),
    ROUTE_SOURCE.slice(writeEdStart, writeEdEnd),
    ROUTE_SOURCE.slice(runStart, runEnd),
    'return runItem',
  ].join('\n')

  return compileRouteFragment(
    [
      'blockRegExp',
      'editInertText',
      'insertZWSP',
      'removeZWSP',
      'zwspOffset',
      'document',
      'textArea',
      'openEditorRange',
      'item',
      'indexFromId',
      'flushPendingRemoteToOpenEditor',
      'selectionOf',
      'itemTextChanged',
      'appendJSOutput',
      'followSelection',
      'lastEditorChangeTime',
      'onEditorChange',
      'editorText',
      'unsaved',
      'syncWork',
      'syncSign',
    ],
    snippet,
  )
}

type DeleteOrderCase = {
  readonly name: string
  readonly outcome: 'resolve' | 'reject'
  readonly settleOrder: 'before-insync' | 'after-insync'
  readonly held: boolean
  readonly persistent?: boolean
  readonly expectedKind: 'checked' | 'failed'
  readonly expectedText: string
  readonly expectedTimers?: number
}

const DELETE_ORDER_CASES: readonly DeleteOrderCase[] = [
  {
    name: 'success after in-sync (fast): no premature green, one green after delete settles',
    outcome: 'resolve',
    settleOrder: 'after-insync',
    held: false,
    expectedKind: 'checked',
    expectedText: 'Synced in <1s',
  },
  {
    name: 'success after in-sync (held past 500 ms): waiting display, 4 timers, 1 final guard check, one green',
    outcome: 'resolve',
    settleOrder: 'after-insync',
    held: true,
    expectedKind: 'checked',
    expectedText: 'Synced in 1s',
    expectedTimers: 4,
  },
  {
    name: 'success before in-sync (held past 500 ms): stays waiting until in-sync, then one green',
    outcome: 'resolve',
    settleOrder: 'before-insync',
    held: true,
    expectedKind: 'checked',
    expectedText: 'Synced in 1s',
  },
  {
    name: 'rejection before in-sync: immediate red failure, no green after in-sync',
    outcome: 'reject',
    settleOrder: 'before-insync',
    held: false,
    expectedKind: 'failed',
    expectedText: 'Delete failed',
  },
  {
    name: 'rejection after in-sync (held past 500 ms): waiting across in-sync, then red failure with zero green',
    outcome: 'reject',
    settleOrder: 'after-insync',
    held: true,
    expectedKind: 'failed',
    expectedText: 'Delete failed',
  },
  {
    name: 'persistent resolve after in-sync: local commit drops reload hold early while sync stays unsettled until server resolve',
    outcome: 'resolve',
    settleOrder: 'after-insync',
    held: false,
    persistent: true,
    expectedKind: 'checked',
    expectedText: 'Synced in <1s',
  },
  {
    name: 'persistent reject after in-sync: local commit drops reload hold early, server rejection still earns red with zero green',
    outcome: 'reject',
    settleOrder: 'after-insync',
    held: false,
    persistent: true,
    expectedKind: 'failed',
    expectedText: 'Delete failed',
  },
]

for (const tc of DELETE_ORDER_CASES) {
  test(`owner delete order table: ${tc.name}`, async () => {
    const h = createRealHarness(tc.persistent ? PERSISTENT_DB : MEMORY_DB)
    const del = deferred<void>()
    const errors: unknown[] = []
    let cascades = 0
    const err = new Error('permission-denied')

    h.startOwnerDelete(
      () => del.promise,
      () => {
        cascades++
      },
      e => errors.push(e),
    )
    if (tc.persistent) {
      await h.clock.flushMicrotasks()
      h.syncCallbacks[0]()
      expect(h.deleteHolds.hasAny(), 'persistent local commit drops reload hold early').toBe(false)
      expect(h.deleteHolds.hasUnsettled(), 'delete stays unsettled until server promise settles').toBe(true)
    }

    const timersBefore = h.clock.totalTimersArmed()
    const wake = deferred<void>()
    h.sign.onWakeStart(wake.promise)
    await h.clock.advance(50)
    wake.resolve()
    await h.clock.flushMicrotasks()

    const settleDelete = async () => {
      if (tc.outcome === 'resolve') del.resolve()
      else del.reject(err)
      await h.clock.flushMicrotasks()
    }

    if (tc.settleOrder === 'after-insync') {
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()).toBeNull()
      expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
      if (tc.held) {
        expect(h.clock.activeCount()).toBe(1)
        const checksAtInSync = h.getWorkChecks()
        await h.clock.advance(SYNC_SIGN_DELAY_MS - 50)
        expect(h.sign.state()?.kind).toBe('checking')
        expect(h.sign.state()?.text).toBe(SYNC_SIGN_TEXT.checking)
        expect(h.getWorkChecks()).toBe(checksAtInSync)
        await h.clock.advance(500)
        expect(h.sign.state()?.elapsed).toBe(' 1s')
        expect(h.getWorkChecks()).toBe(checksAtInSync)
        await h.clock.advance(400)
      } else {
        await h.clock.advance(30)
      }
      await settleDelete()
    } else {
      if (tc.held) {
        await h.clock.advance(SYNC_SIGN_DELAY_MS - 50)
        expect(h.sign.state()?.kind).toBe('checking')
        await h.clock.advance(900)
        expect(h.sign.state()?.elapsed).toBe(' 1s')
      }
      await settleDelete()
      if (tc.outcome === 'resolve') {
        expect(h.sign.state()?.kind).toBe('checking')
        expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
        expect(h.getWorkChecks()).toBe(0)
        await h.clock.advance(200)
      } else {
        expect(h.sign.state()?.kind).toBe('failed')
        await h.clock.advance(10)
      }
      h.sign.onSnapshotsInSync()
    }

    expect(h.getServerOpsInFlight()).toBe(0)
    expect(h.deleteHolds.hasUnsettled()).toBe(false)
    expect(h.sign.state()?.kind).toBe(tc.expectedKind)
    expect(h.sign.state()?.text).toBe(tc.expectedText)

    if (tc.outcome === 'resolve') {
      expect(cascades).toBe(1)
      expect(errors).toEqual([])
      expect(h.history.filter(s => s?.kind === 'checked')).toHaveLength(1)
      expect(h.getWorkChecks()).toBe(1)
      await h.clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(h.sign.state()).toBeNull()
      expect(h.clock.activeCount()).toBe(0)
      if (tc.expectedTimers !== undefined) {
        expect(h.clock.totalTimersArmed() - timersBefore).toBe(tc.expectedTimers)
      }
    } else {
      expect(cascades).toBe(0)
      expect(errors).toEqual([err])
      expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
      expect(h.clock.activeCount()).toBe(0)
    }
  })
}

test('finding 1: failure 300 ms after receipt and rejection while offline never turn green on recovery', async () => {
  // 1a. Pending delete fails 300 ms after ordinary receipt (before 500 ms display threshold) -> stays red after apply at 600 ms
  const h1 = createRealHarness()
  const del1 = deferred<void>()
  h1.startOwnerDelete(() => del1.promise)

  const r1 = h1.nextReceipt(false)
  await h1.clock.advance(300)
  del1.reject(new Error('permission-denied'))
  await h1.clock.flushMicrotasks()
  expect(h1.sign.state()?.kind).toBe('failed')
  expect(h1.sign.state()?.text).toBe('Delete failed')

  await h1.clock.advance(200)
  expect(h1.sign.state()?.kind).toBe('failed')
  await h1.clock.advance(100)
  h1.sign.onApplied(r1, true)
  expect(h1.sign.state()?.kind).toBe('failed')
  expect(h1.history.some(s => s?.kind === 'checked')).toBe(false)

  // 1b. Rejection during Offline stays red across reconnect and cache-to-server recovery
  const h2 = createRealHarness()
  const del2 = deferred<void>()
  h2.startOwnerDelete(() => del2.promise)
  h2.sign.setOnline(false)
  expect(h2.sign.state()?.kind).toBe('offline')

  del2.reject(new Error('offline-denied'))
  await h2.clock.flushMicrotasks()
  expect(h2.sign.state()?.kind).toBe('failed')
  expect(h2.sign.state()?.text).toBe('Delete failed')

  h2.sign.setOnline(true)
  h2.nextReceipt(true)
  h2.applyClean()
  expect(h2.sign.state()?.kind).toBe('failed')
  expect(h2.history.some(s => s?.kind === 'checked')).toBe(false)
})

test('finding 2: overlapping reload holds wake on last release and stay silent when idle; timer ticks never treat skipped guard as clear', async () => {
  // 2a. Overlapping opaque reload holds wake only on last release; releasing outside a sync sequence stays silent
  const hIdle = createRealHarness()
  const relIdle = hIdle.holdReload('external-push')
  relIdle()
  expect(hIdle.sign.state()).toBeNull()
  expect(hIdle.history).toEqual([])

  const h2 = createRealHarness()
  const relA = h2.holdReload('push-a')
  const relB = h2.holdReload('push-b')
  const w2 = deferred<void>()
  h2.sign.onWakeStart(w2.promise)
  await h2.clock.advance(600)
  w2.resolve()
  await h2.clock.flushMicrotasks()
  h2.sign.onSnapshotsInSync()
  expect(h2.sign.state()?.kind).toBe('checking')

  relA()
  expect(h2.sign.state()?.kind).toBe('checking')
  relB()
  expect(h2.sign.state()?.kind).toBe('checked')
  expect(h2.sign.state()?.text).toBe('Synced in <1s')

  // 2c. A delayed display tick can NEVER treat a skipped guard as clear even when work flips silently
  let silentWork = true
  let guardCalls = 0
  const clock = createClock()
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    hasPendingWork: () => {
      guardCalls++
      return silentWork
    },
  })
  const r = receiveSnapshot({ n: 0, current: false }, false)
  sign.onReceipt(r)
  sign.onConfirmed()
  sign.onApplied(r, true)
  const w3 = deferred<void>()
  sign.onWakeStart(w3.promise)
  await clock.advance(50)
  w3.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(guardCalls).toBe(1)

  // Work clears WITHOUT notifying sign -> timer ticks at 500 ms and 3 s must NOT poll or jump to green
  silentWork = false
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expect(sign.state()?.kind).toBe('unconfirmed')
  expect(guardCalls).toBe(1)
  sign.onWorkChange()
  expect(sign.state()?.kind).toBe('checked')
  expect(guardCalls).toBe(2)

  // 2d. Test double whose activeCount() falls silently 1 -> 0 before display ticks (workBlocked stays false):
  //     directly distinguishes !fromTimer by requiring zero guard calls and no green until explicit notice
  {
    let fakeActive = 1
    let listener: ((n: SyncWorkNotice) => void) | null = null
    let doubleGuards = 0
    const fakeWork: SyncWorkTracker = {
      begin: () => () => {},
      generation: () => 1,
      reportFailure: () => {},
      notifyChange: () => listener?.({}),
      activeCount: () => fakeActive,
      rawOpsCount: () => 0,
      enterRawOp: () => () => {},
      connect: next => {
        listener = next
      },
      reset: () => {},
    }
    const c = createClock()
    const s = createSyncSign({
      now: c.now,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => {
        doubleGuards++
        return false
      },
      work: fakeWork,
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    s.onReceipt(r0)
    s.onConfirmed()
    s.onApplied(r0, true)

    const w = deferred<void>()
    s.onWakeStart(w.promise)
    w.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    expect(doubleGuards, 'hasTrackedWork skipped guard so workBlocked stays false').toBe(0)

    await c.advance(SYNC_SIGN_DELAY_MS)
    expect(s.state()?.kind).toBe('checking')
    expect(doubleGuards).toBe(0)

    // Silently drop activeCount 1 -> 0 without notifying sign -> display ticks must NOT poll or turn green
    fakeActive = 0
    await c.advance(SYNC_SIGN_UNCONFIRMED_MS)
    expect(s.state()?.kind).toBe('unconfirmed')
    expect(doubleGuards, 'display ticks must not run hasPendingWork even when workBlocked is false').toBe(0)

    fakeWork.notifyChange()
    expect(doubleGuards).toBe(1)
    expect(s.state()?.kind).toBe('checked')
  }
})

test('finding 3: recovered history lookups in last_change.ts with wrapped server reads leave no failure', async () => {
  const makeEntry = (text: string, time: number, saved_at?: number): HistoryEntry<string> => ({
    doc: text,
    time,
    saved_at,
  })

  // 3a. Failed stamped query with successful legacy fallback returns previous copy and leaves no failure
  const h1 = createRealHarness()
  const readStampedFail = h1.trackServerOp(() => Promise.reject(new Error('missing-index')))
  const readLegacyOk = h1.trackServerOp(() => Promise.resolve([makeEntry('older text', 100)]))
  const w1 = deferred<void>()
  h1.sign.onWakeStart(w1.promise)

  const res1 = await findPreviousCopy('current text', {
    readStampedPage: () => readStampedFail(),
    readLegacy: () => readLegacyOk(),
    decryptText: async entry => entry.doc,
  })
  expect(res1).toEqual({ text: 'older text', storedAt: null, approximate: false })
  expect(h1.getServerOpsInFlight()).toBe(0)
  expect(h1.sign.state()).toBeNull()

  w1.resolve()
  await h1.clock.flushMicrotasks()
  h1.sign.onSnapshotsInSync()
  expect(h1.sign.state()?.kind).toBe('checked')
  expect(h1.history.some(s => s?.kind === 'failed')).toBe(false)

  // 3b. Successful stamped query whose speculative legacy read rejects LAST (after in-sync) exercises raw-ops zero notice and ends green
  const h2 = createRealHarness()
  const speculativeGate = deferred<HistoryEntry<string>[]>()
  const readStampedOk = h2.trackServerOp(() => Promise.resolve([makeEntry('stamped older', 200, 200)]))
  const readLegacyFail = h2.trackServerOp(() => speculativeGate.promise)
  const w2 = deferred<void>()
  h2.sign.onWakeStart(w2.promise)

  const res2 = await findPreviousCopy('current text', {
    readStampedPage: () => readStampedOk(),
    readLegacy: () => readLegacyFail(),
    decryptText: async entry => entry.doc,
  })
  expect(res2).toEqual({ text: 'stamped older', storedAt: 200, approximate: false })
  expect(h2.getServerOpsInFlight(), 'speculative read is still in flight').toBe(1)
  expect(h2.syncWork.rawOpsCount()).toBe(1)

  w2.resolve()
  await h2.clock.flushMicrotasks()
  h2.sign.onSnapshotsInSync()
  expect(h2.sign.state(), 'still waiting on in-flight speculative read').toBeNull()
  expect(h2.history.some(s => s?.kind === 'checked')).toBe(false)

  speculativeGate.reject(new Error('speculative-aborted'))
  await h2.clock.flushMicrotasks()
  expect(h2.getServerOpsInFlight()).toBe(0)
  expect(h2.syncWork.rawOpsCount()).toBe(0)
  expect(h2.sign.state()?.kind, 'raw-ops zero notice from rejected speculative read wakes sign to green').toBe('checked')
  expect(h2.history.some(s => s?.kind === 'failed')).toBe(false)
})

test('finding 4: acknowledging one failure never swallows the next, refreshes press identity, and never promotes to green', async () => {
  // 4a. Two deletes pending: A fails -> dismiss A -> B fails -> B surfaces red
  const h1 = createRealHarness()
  const delA = deferred<void>()
  const delB = deferred<void>()
  h1.startOwnerDelete(() => delA.promise, () => {}, () => {}, 'item-a', '#a')
  h1.startOwnerDelete(() => delB.promise, () => {}, () => {}, 'item-b', '#b')
  const w1 = deferred<void>()
  h1.sign.onWakeStart(w1.promise)

  delA.reject(new Error('denied-a'))
  await h1.clock.flushMicrotasks()
  const stateA = h1.sign.state()!
  expect(stateA.kind).toBe('failed')
  expect(stateA.text).toBe('Delete failed')

  h1.sign.dismiss(stateA)
  expect(h1.sign.state()).toBeNull()

  delB.reject(new Error('denied-b'))
  await h1.clock.flushMicrotasks()
  const stateB = h1.sign.state()!
  expect(stateB.kind).toBe('failed')
  expect(stateB.text).toBe('Delete failed')
  expect(stateB.episode).toBeGreaterThan(stateA.episode)

  // 4b. Press begun on A cannot dismiss B when B fails before release
  const h2 = createRealHarness()
  const pA = deferred<void>()
  const pB = deferred<void>()
  h2.startOwnerDelete(() => pA.promise, () => {}, () => {}, 'item-a', '#a')
  h2.startOwnerDelete(() => pB.promise, () => {}, () => {}, 'item-b', '#b')
  h2.sign.onWakeStart(deferred<void>().promise)

  pA.reject(new Error('denied-a'))
  await h2.clock.flushMicrotasks()
  const pressedOnA = h2.sign.state()!
  expect(pressedOnA.kind).toBe('failed')

  pB.reject(new Error('denied-b'))
  await h2.clock.flushMicrotasks()
  const afterB = h2.sign.state()!
  expect(afterB.episode).toBeGreaterThan(pressedOnA.episode)

  h2.sign.dismiss(pressedOnA)
  expect(h2.sign.state()?.kind).toBe('failed')
  expect(h2.sign.state()?.episode).toBe(afterB.episode)

  // 4c. Dismissing A while B still succeeds never promotes the failed check to green; next ordinary wait (no fresh wake) and a fresh wake both earn green
  const h3 = createRealHarness()
  const fA = deferred<void>()
  const okB = deferred<void>()
  h3.startOwnerDelete(() => fA.promise, () => {}, () => {}, 'item-a', '#a')
  h3.startOwnerDelete(() => okB.promise, () => {}, () => {}, 'item-b', '#b')
  const w3 = deferred<void>()
  h3.sign.onWakeStart(w3.promise)

  fA.reject(new Error('denied-a'))
  await h3.clock.flushMicrotasks()
  h3.sign.dismiss(h3.sign.state()!)
  expect(h3.sign.state()).toBeNull()

  okB.resolve()
  w3.resolve()
  await h3.clock.flushMicrotasks()
  h3.sign.onSnapshotsInSync()
  expect(h3.sign.state()).toBeNull()
  expect(h3.history.some(s => s?.kind === 'checked')).toBe(false)

  // Ordinary cache catch-up WITHOUT a fresh wake stays quiet until 10 s, then earns its own green ending
  h3.nextReceipt(true)
  await h3.clock.advance(600)
  expect(h3.sign.state()).toBeNull()
  await h3.clock.advance(SYNC_SIGN_ORDINARY_MS - 600)
  expect(h3.sign.state()?.kind).toBe('unconfirmed')
  h3.applyClean()
  expect(h3.sign.state()?.kind).toBe('checked')
  expect(h3.sign.state()?.text).toBe('Synced in 10s')
  await h3.clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(h3.sign.state()).toBeNull()

  // Fresh clean wake afterwards also earns green
  const wFresh = deferred<void>()
  h3.sign.onWakeStart(wFresh.promise)
  wFresh.resolve()
  await h3.clock.flushMicrotasks()
  h3.sign.onSnapshotsInSync()
  expect(h3.sign.state()?.kind).toBe('checked')
  expect(h3.sign.state()?.text).toBe('Synced in <1s')

  // 4d. Unacknowledged red persists across a successful fresh wake (showing Syncing… only while wake runs, never green)
  const h4 = createRealHarness()
  const badDel = deferred<void>()
  h4.startOwnerDelete(() => badDel.promise, () => {}, () => {}, 'item-x', '#x')
  badDel.reject(new Error('denied-x'))
  await h4.clock.flushMicrotasks()
  expect(h4.sign.state()?.kind).toBe('failed')
  expect(h4.sign.state()?.text).toBe('Delete failed')

  const wUnderRed = deferred<void>()
  h4.sign.onWakeStart(wUnderRed.promise)
  expect(h4.sign.state()?.kind).toBe('failed')
  expect(h4.sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)
  wUnderRed.resolve()
  await h4.clock.flushMicrotasks()
  h4.sign.onSnapshotsInSync()
  expect(h4.sign.state()?.kind, 'unacknowledged red must remain after successful fresh wake').toBe('failed')
  expect(h4.sign.state()?.secondary).toBeUndefined()
  expect(h4.history.some(s => s?.kind === 'checked')).toBe(false)

  // Dismissing red after that completed wake clears cleanly without flashing stale green
  h4.sign.dismiss(h4.sign.state()!)
  expect(h4.sign.state()).toBeNull()

  // 4e. Fresh wake started under red -> dismiss red at +1.2 s (mid-wake) or with wrapped read still in flight -> preserves wake timing and ends green
  for (const mode of ['mid-wake', 'wrapped-read'] as const) {
    const h = createRealHarness()
    const delA = deferred<void>()
    h.startOwnerDelete(() => delA.promise, () => {}, () => {}, 'a')
    delA.reject(new Error('denied-a'))
    await h.clock.flushMicrotasks()
    expect(h.sign.state()?.kind).toBe('failed')

    const readGate = deferred<void>()
    const rawRead = mode === 'wrapped-read' ? h.trackServerOp(() => readGate.promise)() : null
    const wNew = deferred<void>()
    h.sign.onWakeStart(wNew.promise)
    expect(h.sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)
    if (mode === 'wrapped-read') {
      wNew.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
    }
    await h.clock.advance(1_200)
    h.sign.dismiss(h.sign.state()!)
    expect(h.sign.state()?.kind, `${mode}: dismissing red preserves newer wake display`).toBe('checking')
    expect(h.sign.state()?.elapsed).toBe(' 1s')
    if (mode === 'wrapped-read') {
      readGate.resolve()
      await rawRead
      await h.clock.flushMicrotasks()
    } else {
      wNew.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
    }
    expect(h.sign.state()?.kind).toBe('checked')
    expect(h.sign.state()?.text).toBe('Synced in 1s')
  }

  // 4f. Held delete wait dismissed at 550 ms silences late green; held delete started during green interrupts with Last sync then ends green
  {
    const h = createRealHarness()
    const del = deferred<void>()
    h.startOwnerDelete(() => del.promise)
    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    await h.clock.advance(550)
    expect(h.sign.state()?.kind).toBe('checking')
    h.sign.dismiss(h.sign.state()!)
    expect(h.sign.state()).toBeNull()
    del.resolve()
    await h.clock.flushMicrotasks()
    expect(h.sign.state(), 'dismissed held delete wait silences late green').toBeNull()

    const w2 = deferred<void>()
    h.sign.onWakeStart(w2.promise)
    w2.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(h.sign.state()?.kind).toBe('checked')
    await h.clock.advance(300)
    const del2 = deferred<void>()
    h.startOwnerDelete(() => del2.promise)
    expect(h.sign.state(), 'ordinary held delete during green retires green quietly').toBeNull()
    del2.resolve()
    await h.clock.flushMicrotasks()
    expect(h.sign.state(), 'settling retired delete earns no second green').toBeNull()
  }
})

test('finding 5 & core invariants: promise identity, sync throws, persistent client, and account reset in both settlement orders', async () => {
  // 1. Wrapped server op preserves exact promise identity and rejection error
  const h1 = createRealHarness()
  const rawDeferred = deferred<string>()
  const wrappedUpdate = h1.trackServerOp(() => rawDeferred.promise)
  const returned = wrappedUpdate()
  expect(returned).toBe(rawDeferred.promise)
  const caught: unknown[] = []
  returned.catch(e => caught.push(e))
  const err = new Error('save-denied')
  rawDeferred.reject(err)
  await h1.clock.flushMicrotasks()
  expect(caught).toEqual([err])
  expect(h1.getServerOpsInFlight()).toBe(0)
  expect(h1.syncWork.rawOpsCount()).toBe(0)

  // 2. Synchronous throw in delete fails red without taking a hold and preserves error
  const h2 = createRealHarness()
  const w2 = deferred<void>()
  h2.sign.onWakeStart(w2.promise)
  const syncErr = new Error('sync-delete-error')
  expect(() =>
    h2.startOwnerDelete(() => {
      throw syncErr
    }),
  ).toThrow(syncErr)
  expect(h2.getServerOpsInFlight()).toBe(0)
  expect(h2.deleteHolds.hasAny()).toBe(false)
  expect(h2.sign.state()?.kind).toBe('failed')
  expect(h2.sign.state()?.text).toBe('Delete failed')

  // 3. Account reset: requires fresh server evidence AND ignores stale rejection both BEFORE and AFTER the new account's wake
  for (const staleOrder of ['before-new-wake', 'after-new-wake'] as const) {
    const h = createRealHarness()
    const staleDel = deferred<void>()
    h.startOwnerDelete(() => staleDel.promise)
    h.sign.onWakeStart(deferred<void>().promise)

    h.resetAccount()

    if (staleOrder === 'before-new-wake') {
      // Old account's delete rejects BEFORE the new account's wake and fresh evidence: must be ignored
      staleDel.reject(new Error('old-account-denied'))
      await h.clock.flushMicrotasks()
      expect(h.getServerOpsInFlight()).toBe(0)
      expect(h.syncWork.rawOpsCount()).toBe(0)
      expect(h.sign.state(), 'stale rejection before new wake cannot poison new account').toBeNull()
    }

    // New account cannot use old clean view before fresh server confirmation + clean receipt
    const wNoEvidence = deferred<void>()
    h.sign.onWakeStart(wNoEvidence.promise)
    wNoEvidence.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(h.sign.state(), `${staleOrder}: no green without fresh account evidence`).toBeNull()

    // Fresh account receives confirmation and clean receipt
    h.applyClean()
    h.sign.onConfirmed()
    if (staleOrder === 'before-new-wake') {
      expect(h.sign.state()?.kind).toBe('checked')
      await h.clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(h.sign.state()).toBeNull()
    } else {
      // Old account's delete is STILL unsettled (serverOpsInFlight === 1) when new account finishes -> NOT stranded!
      expect(h.getServerOpsInFlight()).toBe(1)
      expect(h.syncWork.rawOpsCount()).toBe(0)
      expect(h.sign.state()?.kind).toBe('checked')
      await h.clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(h.sign.state()).toBeNull()

      // Stale delete settling afterwards balances raw counter and cannot poison new account
      staleDel.reject(new Error('old-account-denied'))
      await h.clock.flushMicrotasks()
      expect(h.getServerOpsInFlight()).toBe(0)
      expect(h.sign.state()).toBeNull()
    }
  }
})

test('finding 6: burst of 100 simultaneous operations drains in O(1) per op with zero work discovery on display ticks', async () => {
  const h = createRealHarness()
  const deletes = Array.from({ length: 100 }, () => deferred<void>())

  for (let i = 0; i < deletes.length; i++) {
    h.startOwnerDelete(() => deletes[i].promise, () => {}, () => {}, `item-${i}`, `#item_${i}`)
  }
  expect(h.syncWork.activeCount()).toBe(100)
  expect(h.getServerOpsInFlight()).toBe(100)

  const wake = deferred<void>()
  h.sign.onWakeStart(wake.promise)
  await h.clock.advance(50)
  wake.resolve()
  await h.clock.flushMicrotasks()
  h.sign.onSnapshotsInSync()

  // Advance across 500 ms and 3 s display ticks -> zero hasPendingWork scans while burst runs
  await h.clock.advance(SYNC_SIGN_DELAY_MS - 50)
  expect(h.sign.state()?.kind).toBe('checking')
  await h.clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
  expect(h.sign.state()?.kind).toBe('unconfirmed')
  expect(h.sign.state()?.elapsed).toBe(' 3s')
  expect(h.getWorkChecks()).toBe(0)

  // Settle first 99 simultaneous deletes -> zero guard scans and no premature green
  for (let i = 0; i < 99; i++) {
    deletes[i].resolve()
  }
  await h.clock.flushMicrotasks()
  expect(h.syncWork.activeCount()).toBe(1)
  expect(h.getWorkChecks()).toBe(0)
  expect(h.sign.state()?.kind).toBe('unconfirmed')
  expect(h.history.some(s => s?.kind === 'checked')).toBe(false)

  // Another display tick while 1 remains -> still zero guard scans
  await h.clock.advance(1_000)
  expect(h.sign.state()?.elapsed).toBe(' 4s')
  expect(h.getWorkChecks()).toBe(0)

  // 100th delete resolves -> exactly 1 final guard scan -> one green
  deletes[99].resolve()
  await h.clock.flushMicrotasks()
  expect(h.syncWork.activeCount()).toBe(0)
  expect(h.getServerOpsInFlight()).toBe(0)
  expect(h.getWorkChecks()).toBe(1)
  expect(h.sign.state()?.kind).toBe('checked')
  expect(h.sign.state()?.text).toBe('Synced in 4s')
  expect(h.history.filter(s => s?.kind === 'checked')).toHaveLength(1)

  await h.clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(h.sign.state()).toBeNull()
  expect(h.clock.activeCount()).toBe(0)
})

test('owner delete producer: best-effort store cascade stays outside the sync promise', async () => {
  // Best-effort store cascade (onSuccess) staying pending or rejecting later stays outside the owner-delete promise
  const h2 = createRealHarness()
  const del = deferred<void>()
  const cascade = deferred<void>()
  const logged: unknown[] = []
  const origError = console.error
  console.error = (...args: unknown[]) => {
    logged.push(...args)
  }
  try {
    h2.startOwnerDelete(
      () => del.promise,
      () => cascade.promise,
    )
    const w2 = deferred<void>()
    h2.sign.onWakeStart(w2.promise)
    w2.resolve()
    await h2.clock.flushMicrotasks()
    h2.sign.onSnapshotsInSync()
    expect(h2.sign.state()).toBeNull()

    // Owner delete settles while best-effort cascade is still pending -> green immediately
    del.resolve()
    await h2.clock.flushMicrotasks()
    expect(h2.sign.state()?.kind).toBe('checked')
    expect(h2.sign.state()?.text).toBe('Synced in <1s')

    // Best-effort cascade rejecting later logs to console.error and does NOT turn the sync bar red
    const cascadeErr = new Error('cascade-unavailable')
    cascade.reject(cascadeErr)
    await h2.clock.flushMicrotasks()
    expect(logged).toEqual([cascadeErr])
    expect(h2.sign.state()?.kind).toBe('checked')
    expect(h2.history.some(s => s?.kind === 'failed')).toBe(false)

    await h2.clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(h2.sign.state()).toBeNull()
  } finally {
    console.error = origError
  }
})

test('create and save producers (real route onEditorDone create tail & saveItem): pre-write failure, orphan delete (resolve/reject/sync throw), corrected !save exit, parallel onSaveDone + history (both orders, double failure, onHistoryStored throw), queued/silent saves, clean rollback, and full transition history', async () => {
  const runCreateTail = runRouteCreateTail
  const makeSaveItem = extractSaveItemFactory()

  const runRealCreate = (opts: {
    readonly?: boolean
    save?: boolean
    text?: string
    encryptImpl?: (x: any) => Promise<any>
    setDocImpl: () => Promise<unknown>
    deleteDocImpl?: () => Promise<unknown>
    onSaveDoneImpl?: () => Promise<unknown>
    addDocImpl?: () => Promise<unknown>
    onHistoryStoredImpl?: () => void
    dropItemBeforeSetDocResolves?: boolean
  }) => {
    const textVal = opts.text ?? 'body'
    const saveFlag = opts.save ?? true
    const item: any = {
      id: 'tmp-1',
      saving: saveFlag,
      savingText: saveFlag ? textVal : null,
      text: textVal,
      savedText: '',
      attr: null,
      savedAttr: null,
      time: 1,
      hash: 1,
    }
    const items = [item]
    const indexFromId = new Map<string, number>([['tmp-1', 0]])
    const tempIdFromSavedId = new Map<string, string>()
    const alerts: string[] = []
    let historyCalls = 0
    const h = createRealHarness(MEMORY_DB, {
      extraPendingWork: () => (item.saving || item.saveTask ? true : item.text !== item.savedText ? 'item' : false),
    })
    const trackedSetDoc = h.trackServerOp(opts.setDocImpl)
    const trackedDeleteDoc = h.trackServerOp(opts.deleteDocImpl ?? (() => Promise.resolve()))
    const trackedAddDoc = h.trackServerOp(() => {
      historyCalls++
      return opts.addDocImpl ? opts.addDocImpl() : Promise.resolve()
    })

    const origError = console.error
    console.error = () => {}
    try {
      runCreateTail(
        opts.readonly ?? false,
        saveFlag,
        h.syncWork,
        item,
        { time: 1, text: textVal, attr: null },
        { time: 1, text: textVal, attr: null },
        items,
        indexFromId,
        tempIdFromSavedId,
        null,
        '',
        null,
        false,
        0,
        opts.encryptImpl ?? (async (x: any) => x),
        () => ({ id: 'doc-1' }),
        () => ({}),
        () => ({}),
        {},
        () => {},
        () => {
          if (opts.dropItemBeforeSetDocResolves) indexFromId.delete('tmp-1')
          return trackedSetDoc()
        },
        () => trackedDeleteDoc(),
        () => trackedAddDoc(),
        () => 'ts',
        () => {},
        () =>
          opts.onSaveDoneImpl
            ? opts.onSaveDoneImpl()
            : Promise.resolve().then(() => {
                item.savedText = item.text
              }),
        () => {},
        { onHistoryStored: opts.onHistoryStoredImpl ?? (() => {}) },
        { note: () => {} },
        () => 'tok',
        (msg: string) => alerts.push(msg),
        () => false,
        () => {},
        () => null,
        () => Promise.resolve(),
      )
    } finally {
      console.error = origError
    }
    return { h, item, items, indexFromId, alerts, getHistoryCalls: () => historyCalls }
  }

  const buildRealSaveItem = (opts: {
    updateImpl: () => Promise<unknown>
    historyImpl?: () => Promise<unknown>
    onHistoryStoredImpl?: () => void
    initialText?: string
    savedText?: string
  }) => {
    const item: any = {
      id: 'i1',
      savedId: 's1',
      text: opts.initialText ?? 'v2',
      savedText: opts.savedText ?? 'v1',
      time: 2,
      attr: null,
      savedAttr: null,
      hash: 1,
    }
    const items = [item]
    const indexFromId = new Map<string, number>([['i1', 0]])
    const saveTasks = createSaveTaskCounter()
    const h = createRealHarness(MEMORY_DB, {
      extraPendingWork: () => (saveTasks.count() > 0 || item.saveTask || item.saving ? true : item.text !== item.savedText ? 'item' : false),
    })
    const trackedUpdate = h.trackServerOp(opts.updateImpl)
    const trackedHistory = h.trackServerOp(opts.historyImpl ?? (() => Promise.resolve()))
    const saveItem = makeSaveItem(
      { cloneDeep: (x: any) => (x == null ? x : JSON.parse(JSON.stringify(x))) },
      false,
      h.syncWork,
      saveTasks,
      items,
      indexFromId,
      () => true,
      () => Promise.resolve(),
      () => false,
      () => {},
      () => 1,
      () => {},
      () => {},
      (a: any) => a,
      async () => {
        item.savedText = item.text
      },
      async (x: any) => x,
      () => {},
      () => trackedUpdate(),
      () => trackedHistory(),
      () => ({}),
      () => ({}),
      {},
      { uid: 'u1' },
      () => 'ts',
      { onHistoryStored: opts.onHistoryStoredImpl ?? (() => {}) },
      () => {},
    )
    return { h, item, saveItem, saveTasks }
  }

  // 1. Pre-write failure (encryptItem rejects before setDoc) -> real failCreate reports 'Save failed', zero green
  {
    const enc = deferred<any>()
    const origError = console.error
    console.error = () => {}
    try {
      const { h, item, alerts } = runRealCreate({
        encryptImpl: () => enc.promise,
        setDocImpl: () => Promise.resolve(),
      })
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      enc.reject(new Error('encrypt-failed'))
      await h.clock.flushMicrotasks()
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(item.createFailed).toBeInstanceOf(Error)
      expect(alerts.length).toBe(1)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe('Save failed')
      expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
    } finally {
      console.error = origError
    }
  }

  // 2. Orphan delete (item removed before setDoc resolves): resolve, async reject, and sync throw
  for (const orphanOutcome of ['resolve', 'reject', 'sync-throw'] as const) {
    const setP = deferred<void>()
    const delP = deferred<void>()
    const deleteStarted = deferred<void>()
    const origError = console.error
    console.error = () => {}
    try {
      const { h, item, alerts } = runRealCreate({
        setDocImpl: () => setP.promise,
        dropItemBeforeSetDocResolves: true,
        deleteDocImpl: () => {
          deleteStarted.resolve()
          if (orphanOutcome === 'sync-throw') throw new Error('sync-orphan-delete-boom')
          return delP.promise
        },
      })
      // item removed locally before setDoc settles: item text is gone from items list
      item.saving = false
      item.savedText = item.text
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()

      setP.resolve()
      await deleteStarted.promise
      await h.clock.flushMicrotasks()
      if (orphanOutcome === 'sync-throw') {
        expect(h.sign.state()?.kind).toBe('failed')
        expect(h.sign.state()?.text).toBe('Delete failed')
        expect(alerts, 'orphan sync throw must not hit failCreate alert').toEqual([])
      } else {
        expect(h.history.some(s => s?.kind === 'checked'), 'no green while orphan deleteDoc is in flight').toBe(false)
        if (orphanOutcome === 'resolve') delP.resolve()
        else delP.reject(new Error('orphan-delete-denied'))
        await h.clock.flushMicrotasks()
        expect(h.sign.state()?.kind).toBe(orphanOutcome === 'resolve' ? 'checked' : 'failed')
        if (orphanOutcome === 'reject') expect(h.sign.state()?.text).toBe('Delete failed')
      }
    } finally {
      console.error = origError
    }
  }

  // (Former !save exit block folded into CREATE_DRAFT_CASES below on the real route guard.)

  // 4. Parallel onSaveDone + history branches (real route): both settlement orders, history failure after saveDone,
  //    double failure with fresh wake between them, and onHistoryStored refresh throw
  for (const mode of ['saveDone-first', 'history-first', 'history-fails-after-saveDone', 'double-failure-with-fresh-wake'] as const) {
    const setGate = deferred<void>()
    const saveDoneGate = deferred<void>()
    const histGate = deferred<void>()
    const origError = console.error
    console.error = () => {}
    try {
      const { h, item } = runRealCreate({
        setDocImpl: () => setGate.promise,
        onSaveDoneImpl: () =>
          saveDoneGate.promise.then(() => {
            item.savedText = item.text
          }),
        addDocImpl: () => histGate.promise,
      })
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()

      setGate.resolve()
      await h.clock.flushMicrotasks()

      if (mode === 'saveDone-first') {
        saveDoneGate.resolve()
        await h.clock.flushMicrotasks()
        expect(item.saving).toBe(false)
        expect(h.history.some(s => s?.kind === 'checked'), 'no green before history settles').toBe(false)
        histGate.resolve()
        await h.clock.flushMicrotasks()
        expect(h.sign.state()?.kind).toBe('checked')
      } else if (mode === 'history-first') {
        histGate.resolve()
        await h.clock.flushMicrotasks()
        expect(h.history.some(s => s?.kind === 'checked'), 'no green before onSaveDone settles').toBe(false)
        saveDoneGate.resolve()
        await h.clock.flushMicrotasks()
        expect(h.sign.state()?.kind).toBe('checked')
      } else if (mode === 'history-fails-after-saveDone') {
        saveDoneGate.resolve()
        await h.clock.flushMicrotasks()
        expect(item.saving).toBe(false)
        expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
        histGate.reject(new Error('history-quota'))
        await h.clock.flushMicrotasks()
        expect(h.sign.state()?.kind).toBe('failed')
        expect(h.sign.state()?.text).toBe('History save failed')
        expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
      } else {
        item.savedText = item.text
        saveDoneGate.reject(new Error('save-done-failed'))
        await h.clock.flushMicrotasks()
        expect(h.sign.state()?.kind).toBe('failed')
        expect(h.sign.state()?.text).toBe('Save failed')

        h.sign.dismiss(h.sign.state()!)
        const wFresh = deferred<void>()
        h.sign.onWakeStart(wFresh.promise)
        wFresh.resolve()
        await h.clock.flushMicrotasks()
        h.sign.onSnapshotsInSync()
        expect(h.sign.state()?.kind, 'open history branch blocks green').not.toBe('checked')

        histGate.reject(new Error('history-denied'))
        await h.clock.flushMicrotasks()
        expect(h.sign.state()?.kind, 'rejected history earns second red, never green').toBe('failed')
        expect(h.sign.state()?.text).toBe('History save failed')
        expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
      }
    } finally {
      console.error = origError
    }
  }

  // 5. Throwing onHistoryStored refresh callback after addDoc succeeded must NOT report 'History save failed' (create + saveItem)
  {
    const origError = console.error
    console.error = () => {}
    try {
      const { h } = runRealCreate({
        setDocImpl: () => Promise.resolve(),
        addDocImpl: () => Promise.resolve(),
        onHistoryStoredImpl: () => {
          throw new Error('ui-refresh-boom')
        },
      })
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind).toBe('checked')
      expect(h.history.some(s => s?.kind === 'failed')).toBe(false)
    } finally {
      console.error = origError
    }
  }
  {
    const { h, saveItem } = buildRealSaveItem({
      updateImpl: () => Promise.resolve(),
      historyImpl: () => Promise.resolve(),
      onHistoryStoredImpl: () => {
        throw new Error('save-refresh-boom')
      },
    })
    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    const caught: unknown[] = []
    const p = saveItem('i1').catch((e: unknown) => caught.push(e))
    w.resolve()
    await p
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(caught.length).toBe(1)
    expect(h.history.some(s => s?.kind === 'failed')).toBe(false)
    expect(h.sign.state()?.kind).toBe('checked')
  }

  // 6. Real route saveItem: queued normal + silent saves, edit-write rejection with clean rollback + visible transition history,
  //    and history-write rejection after unsaved clears + visible transition history
  {
    const u1 = deferred<void>()
    const h1 = deferred<void>()
    const u2 = deferred<void>()
    const h2 = deferred<void>()
    let updateCalls = 0
    let histCalls = 0
    const { h, saveItem, saveTasks } = buildRealSaveItem({
      updateImpl: () => (++updateCalls === 1 ? u1.promise : u2.promise),
      historyImpl: () => (++histCalls === 1 ? h1.promise : h2.promise),
    })
    const t1 = saveItem('i1', false)
    expect(saveTasks.count(), 'normal save increments real saveTasks at enqueue').toBe(1)
    const t2 = saveItem('i1', true)
    expect(saveTasks.count(), 'silent save increments real saveTasks at enqueue').toBe(2)
    expect(h.syncWork.activeCount()).toBe(2)

    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    await h.clock.advance(SYNC_SIGN_DELAY_MS)
    expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking'])

    u1.resolve()
    await h.clock.flushMicrotasks()
    h1.resolve()
    await t1
    await h.clock.flushMicrotasks()
    expect(h.history.some(s => s?.kind === 'checked'), 'queued silent save still blocks green').toBe(false)

    u2.resolve()
    await h.clock.flushMicrotasks()
    h2.resolve()
    await t2
    await h.clock.flushMicrotasks()
    expect(saveTasks.count(), 'real saveTasks drains to 0 after normal + silent saves').toBe(0)
    expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking', 'checked'])
    expect(h.sign.state()?.text).toBe('Synced in <1s')
  }

  for (const failStage of ['edit-write', 'history-write'] as const) {
    const editGate = deferred<void>()
    const histGate = deferred<void>()
    const { h, item, saveItem, saveTasks } = buildRealSaveItem({
      updateImpl: () => editGate.promise,
      historyImpl: () => histGate.promise,
    })
    const caught: unknown[] = []
    const t1 = saveItem('i1', false).catch((e: unknown) => caught.push(e))

    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    await h.clock.advance(SYNC_SIGN_DELAY_MS)
    expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking'])

    const err = new Error(failStage)
    if (failStage === 'edit-write') {
      editGate.reject(err)
      await t1
      await h.clock.flushMicrotasks()
      expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking', 'failed'])
      // Clean server rollback receipt right after rejected write must NEVER equate rollback with success
      item.text = item.savedText
      h.applyClean()
      expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
    } else {
      editGate.resolve()
      await h.clock.flushMicrotasks()
      expect(item.text === item.savedText, 'unsaved cleared after edit acknowledged').toBe(true)
      expect(h.history.some(s => s?.kind === 'checked'), 'pending history blocks green').toBe(false)
      histGate.reject(err)
      await t1
      await h.clock.flushMicrotasks()
      expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking', 'failed'])
    }
    expect(caught).toEqual([err])
    expect(saveTasks.count(), `${failStage}: real saveTasks drains to 0 on rejection`).toBe(0)
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.text).toBe(failStage === 'history-write' ? 'History save failed' : 'Save failed')
  }
})

test('agent command producer: preparation/armed cancellation, written rejection (with full waiting -> failed transition history), persistent commit, account reset, and green immediately after written release', async () => {
  // 1. Preparation failure & armed cancellation during visible wait -> exact ['checking', 'failed'] with zero green
  for (const phase of ['prep-cancel', 'armed-cancel'] as const) {
    const h = createRealHarness(PERSISTENT_DB)
    const hold = h.deleteHolds.beginCommand()
    expect(h.syncWork.activeCount()).toBe(1)
    if (phase === 'armed-cancel') {
      const never = deferred<void>()
      hold.arm(PERSISTENT_DB, never.promise)
    }
    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    await h.clock.advance(SYNC_SIGN_DELAY_MS)
    expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking'])

    hold.cancel()
    expect(h.syncWork.activeCount()).toBe(0)
    expect(h.deleteHolds.hasUnsettled()).toBe(false)
    expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking', 'failed'])
    expect(h.sign.state()?.text).toBe('Command failed')
  }

  // 2. Armed written rejection (before in-sync, after in-sync, and during visible wait with caller rejection handler) -> 'Command failed' with zero green flash
  for (const order of ['reject-before-insync', 'reject-after-insync', 'reject-after-visible-wait'] as const) {
    const h = createRealHarness(PERSISTENT_DB)
    const rawWrite = deferred<void>()
    const setDoc = h.trackServerOp(() => rawWrite.promise)
    const hold = h.deleteHolds.beginCommand()
    const written = setDoc()
    hold.arm(PERSISTENT_DB, written)
    const caught: unknown[] = []
    written.catch(e => caught.push(e))
    await h.clock.flushMicrotasks()
    // Persistent local commit releases reload hold (hasAny) early; command stays open until written settles
    h.syncCallbacks[0]()
    expect(h.deleteHolds.hasAny()).toBe(false)
    expect(h.deleteHolds.hasUnsettled()).toBe(true)

    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()

    const err = new Error('command-denied')
    if (order === 'reject-before-insync') {
      rawWrite.reject(err)
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
    } else if (order === 'reject-after-insync') {
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()).toBeNull()
      rawWrite.reject(err)
      await h.clock.flushMicrotasks()
    } else {
      h.sign.onSnapshotsInSync()
      await h.clock.advance(SYNC_SIGN_DELAY_MS)
      expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking'])
      rawWrite.reject(err)
      await h.clock.flushMicrotasks()
      expect(h.history.map(s => s?.kind ?? null)).toEqual(['checking', 'failed'])
    }
    expect(caught).toEqual([err])
    expect(h.syncWork.activeCount()).toBe(0)
    expect(h.deleteHolds.hasUnsettled()).toBe(false)
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.text).toBe('Command failed')
    expect(h.history.some(s => s?.kind === 'checked')).toBe(false)
  }

  // 3. Armed written success signals after release (both memory and persistent clients) and goes green immediately without waiting for agent execution
  for (const [label, db] of [
    ['memory', MEMORY_DB],
    ['persistent', PERSISTENT_DB],
  ] as const) {
    const h = createRealHarness(db)
    const rawWrite = deferred<void>()
    const setDoc = h.trackServerOp(() => rawWrite.promise)
    const hold = h.deleteHolds.beginCommand()
    const written = setDoc()
    hold.arm(db, written)
    await h.clock.flushMicrotasks()
    if (db === PERSISTENT_DB) h.syncCallbacks[0]()

    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    await h.clock.advance(50)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(h.sign.state()).toBeNull()

    await h.clock.advance(SYNC_SIGN_DELAY_MS - 50)
    expect(h.sign.state()?.kind, `${label}: held command reaches waiting display`).toBe('checking')

    rawWrite.resolve()
    await h.clock.flushMicrotasks()
    expect(h.getServerOpsInFlight()).toBe(0)
    expect(h.syncWork.activeCount()).toBe(0)
    expect(h.deleteHolds.hasUnsettled()).toBe(false)
    expect(h.sign.state()?.kind, `${label}: command release wakes sign to green`).toBe('checked')
    expect(h.sign.state()?.text).toBe('Synced in <1s')
  }

  // 4. Superseded command after account reset does not emit a false 'Command failed' into the new account
  {
    const h = createRealHarness()
    const hold = h.deleteHolds.beginCommand()
    h.resetAccount()
    expect(hold.isLive()).toBe(false)
    hold.cancel()
    h.applyClean()
    h.sign.onConfirmed()
    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(h.sign.state()?.kind).toBe('checked')
    expect(h.history.some(s => s?.kind === 'failed')).toBe(false)
  }
})

test('hidden app state producer (real hiddenIngress + wrapped server writes): focus blocks while in flight then excludes debt/failure, not-found requeues, exact 3rd unavailable retry exhausts, stand-down fails, and replacement settles green', async () => {
  // 1. Focus is excluded from debt and failure, BUT its wrapped write still blocks green while in flight;
  //    once that wrapped write rejects, focus debt is ignored and bar turns green with zero red.
  {
    const h = createHiddenSyncHarness({ writeMode: 'held-then-reject' })
    const origError = console.error
    console.error = () => {}
    try {
      const issued = h.awaitWriteIssued()
      h.hp.save('focus', { tab: 1 })
      await issued
      expect(h.syncWork.rawOpsCount(), 'wrapped focus write is in flight').toBe(1)

      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind, 'in-flight wrapped focus write blocks premature green').not.toBe('checked')

      h.rejectPendingWrite(Object.assign(new Error('focus-denied'), { code: 'permission-denied' }))
      await h.clock.flushMicrotasks()
      expect(h.syncWork.rawOpsCount()).toBe(0)
      expect(h.hp.owes('focus')).toBe(true)
      expect(h.hp.owesAppState()).toBe(false)
      expect(h.hp.hasFailedAppState()).toBe(false)
      expect(h.history.some(s => s?.kind === 'failed'), 'rejected focus write must never earn red').toBe(false)
      expect(h.sign.state()?.kind, 'after wrapped focus write settles, bar turns green').toBe('checked')
    } finally {
      console.error = origError
    }
  }

  // 2. App-state write failure -> red 'Save failed', stays owed; after dismissal a new wake surfaces existing failed debt; replacement save clears debt and ends green
  {
    const h = createHiddenSyncHarness({ writeMode: 'permission-denied' })
    const origError = console.error
    console.error = () => {}
    try {
      const failed = h.awaitSyncFailed()
      h.hp.save('global_store_1', { v: 1 })
      await failed
      expect(h.hp.owesAppState()).toBe(true)
      expect(h.hp.hasFailedAppState()).toBe(true)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe('Save failed')

      h.sign.dismiss(h.sign.state()!)
      expect(h.sign.state()).toBeNull()
      const wNew = deferred<void>()
      h.sign.onWakeStart(wNew.promise)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe('Save failed')

      h.sign.dismiss(h.sign.state()!)
      h.setWriteMode('ok')
      const issued = h.awaitWriteIssued()
      h.hp.save('global_store_1', { v: 2 })
      expect(h.hp.hasFailedAppState()).toBe(false)
      const wRecover = deferred<void>()
      h.sign.onWakeStart(wRecover.promise)
      wRecover.resolve()
      await issued
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind).not.toBe('checked')
      await h.finishPendingWrite()
      expect(h.hp.owesAppState()).toBe(false)
      expect(h.sign.state()?.kind).toBe('checked')
    } finally {
      console.error = origError
    }
  }

  // 3. Unavailable confirmation retries via retryUnavailable() without premature red, then settles green on success
  {
    const h = createHiddenSyncHarness({ confirmMode: 'unavailable-then-absent', writeMode: 'ok' })
    const origError = console.error
    console.error = () => {}
    try {
      const firstConfirm = h.awaitConfirmDone()
      h.hp.save('global_store_1', { v: 1 })
      await firstConfirm
      await h.clock.flushMicrotasks()
      expect(h.hp.owesAppState()).toBe(true)
      expect(h.hp.hasFailedAppState(), 'retryable unavailable confirm is not terminal failure').toBe(false)
      expect(h.history.some(s => s?.kind === 'failed')).toBe(false)

      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.history.some(s => s?.kind === 'checked')).toBe(false)

      const issued = h.awaitWriteIssued()
      expect(h.hp.retryUnavailable()).toBe(1)
      await issued
      await h.finishPendingWrite()
      expect(h.hp.owesAppState()).toBe(false)
      expect(h.sign.state()?.kind).toBe('checked')
    } finally {
      console.error = origError
    }
  }

  // 4. Auto-create stand-down and EXACT 3rd (last allowed) automatic retry exhaustion both surface terminal 'Save failed'
  {
    const h = createHiddenSyncHarness({ confirmMode: 'present-on-retry', writeMode: 'ok' })
    const origError = console.error
    console.error = () => {}
    try {
      const c1 = h.awaitConfirmDone()
      h.hp.save('global_store_1', { v: 1 })
      await c1
      await h.clock.flushMicrotasks()
      expect(h.hp.hasFailedAppState()).toBe(false)

      const failed = h.awaitSyncFailed()
      expect(h.hp.retryUnavailable()).toBe(1)
      await failed
      expect(h.hp.owesAppState()).toBe(true)
      expect(h.hp.hasFailedAppState()).toBe(true)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe('Save failed')
    } finally {
      console.error = origError
    }
  }
  {
    const h = createHiddenSyncHarness({ confirmMode: 'unavailable-always', writeMode: 'ok' })
    const origError = console.error
    console.error = () => {}
    try {
      const c0 = h.awaitConfirmDone()
      h.hp.save('global_store_1', { v: 1 })
      await c0
      await h.clock.flushMicrotasks()
      expect(h.hp.hasFailedAppState(), 'initial unavailable failure is retryable').toBe(false)

      // Retries 1 and 2 stay retryable with zero red
      for (const retryNum of [1, 2]) {
        const cNext = h.awaitConfirmDone()
        expect(h.hp.retryUnavailable(), `auto retry #${retryNum} must be scheduled`).toBe(1)
        await cNext
        await h.clock.flushMicrotasks()
        expect(h.hp.hasFailedAppState(), `after retry #${retryNum}, not exhausted yet`).toBe(false)
        expect(h.sign.state()?.kind).not.toBe('failed')
      }

      // Exact 3rd (last allowed) retry exhausts MAX_AUTO_RETRIES and fails red immediately
      const failed = h.awaitSyncFailed()
      expect(h.hp.retryUnavailable(), 'exact 3rd auto retry is the last allowed retry').toBe(1)
      await failed
      expect(h.hp.hasFailedAppState(), 'exhausted on exact 3rd retry').toBe(true)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe('Save failed')
      expect(h.hp.retryUnavailable(), 'no 4th automatic retry is scheduled').toBe(0)
    } finally {
      console.error = origError
    }
  }

  // 5. Missing update target (not-found) requeues without failing red, then creates and settles green
  {
    const h = createHiddenSyncHarness({ confirmMode: 'absent', writeMode: 'not-found-then-ok' })
    registerHidden(h.index, { id: 'stale_doc', name: 'global_store_1', item: { v: 0 } }, () => undefined)
    const origError = console.error
    console.error = () => {}
    try {
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      const issued = h.awaitWriteIssued()
      h.hp.save('global_store_1', { v: 1 })
      await issued
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.getCounts().updateCalls).toBe(1)
      expect(h.getCounts().createCalls).toBe(1)
      expect(h.history.some(s => s?.kind === 'failed'), 'not-found requeue must not report failure').toBe(false)
      expect(h.history.some(s => s?.kind === 'checked'), 'must not go green while requeued create is pending').toBe(false)
      await h.finishPendingWrite()
      expect(h.hp.owesAppState()).toBe(false)
      expect(h.sign.state()?.kind).toBe('checked')
    } finally {
      console.error = origError
    }
  }
})

test('deferred incoming change producer (wrapped getDocFromServer + real reconcileDeferred): retries settle green, wrapped exhaustion transitions waiting -> failed, missing-row (before/during/post-splice) fails, stale resolve & stale last-retry rejection are ignored, and reset keeps marker with zero post-reset reads', async () => {
  type TestItem = ReconcileItem & {
    editing?: boolean
    hasIntent?: boolean
  }

  const makeDeferredHarness = () => {
    const clock = createClock()
    const history: (SyncSignState | null)[] = []
    const syncWork = createSyncWorkTracker()
    const fixedDeferrals = createFixedHoldDeferrals()
    const deferrals = fixedDeferrals.deferrals
    const items = new Map<string, TestItem>()
    let readHandler: (id: string) => Promise<{ exists: boolean; data?: any }> = async () => ({
      exists: true,
      data: { text: 'server', time: 2, attr: null },
    })
    let applyHandler: (type: 'removed' | 'modified', id: string, savedItem: any) => void = (type, id, savedItem) => {
      if (type === 'removed') {
        items.delete(id)
        return
      }
      const item = items.get(id)
      if (item) {
        item.savedText = savedItem.text
        item.savedTime = savedItem.time
        item.savedAttr = savedItem.attr
      }
    }
    let fixedMode = false
    const wrappedRead = wrapServerOp((id: string) => readHandler(id), {
      onEnter: () => {},
      onExit: () => {},
      tracker: syncWork,
    })

    const scheduler = createDeferredReconcileScheduler<TestItem>({
      deferrals,
      findItem: id => items.get(id) ?? null,
      hasLocalIntent: item => !!item.hasIntent,
      reconcile: (item, generation) =>
        reconcileDeferred(
          {
            readFromServer: id => wrappedRead(id),
            decryptItem: async data => data,
            applyRemote: (type, id, savedItem) =>
              applyRestoringWitness(() => applyHandler(type, id, savedItem), item),
            hasLocalIntent: cur => !!(cur as TestItem).hasIntent,
            deferredGeneration: id => deferrals.get(id),
            clearDeferral: id => void scheduler.clearMarker(id),
            currentHold: fixedMode ? id => fixedDeferrals.holds.get(id) : undefined,
            holdRemoval: fixedMode
              ? (cur, savedItem, seenHold, matchesSaved) =>
                  fixedDeferrals.holdRemoval('k', cur as TestItem, savedItem, seenHold, matchesSaved).held
              : undefined,
            releaseHold: fixedMode ? (id, seenHold) => void fixedDeferrals.releaseHold(id, seenHold) : undefined,
          },
          item,
          generation,
        ),
      tracker: syncWork,
      setTimer: clock.setTimer,
    })

    const applyRemoteAndSupersede = supersedingApplier(
      (change, doc: { id: string }, savedItem) => applyHandler(change.type, doc.id, savedItem),
      { delete: id => void scheduler.clearMarker(id) },
    )

    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => syncWork.rawOpsCount() > 0 || deferrals.size > 0,
      readFailedDebt: () => (scheduler.hasFailedDebt() ? DEFERRED_APPLY_FAILED : null),
      work: syncWork,
      onChange: next => history.push(next),
    })

    let receipt: Receipt = { n: 0, current: false }
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    history.length = 0

    return {
      clock,
      sign,
      syncWork,
      fixedDeferrals,
      deferrals,
      items,
      scheduler,
      applyRemoteAndSupersede,
      history,
      setReadHandler: (fn: typeof readHandler) => {
        readHandler = fn
      },
      setApplyHandler: (fn: typeof applyHandler) => {
        applyHandler = fn
      },
      setFixedMode: (v: boolean) => {
        fixedMode = v
      },
    }
  }

  // 1. Marker blocks green; transient read failure retries without red; succeeding retry clears marker and turns green
  {
    const h = makeDeferredHarness()
    const origError = console.error
    console.error = () => {}
    try {
      h.items.set('d1', { savedId: 'd1', savedText: 'old', savedTime: 1, savedAttr: null, saveSeq: 1 })
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      let reads = 0
      h.setReadHandler(async () => {
        reads++
        if (reads <= 2) throw new Error('transient network error')
        return { exists: true, data: { text: 'fresh', time: 2, attr: null } }
      })

      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind).not.toBe('checked')

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      expect(reads).toBe(1)
      expect(h.history.some(s => s?.kind === 'failed'), 'transient retry must not turn red').toBe(false)
      expect(h.deferrals.has('d1')).toBe(true)

      await h.clock.advance(2000)
      expect(reads).toBe(2)
      expect(h.history.some(s => s?.kind === 'failed')).toBe(false)

      await h.clock.advance(2000)
      expect(reads).toBe(3)
      expect(h.deferrals.has('d1')).toBe(false)
      expect(h.items.get('d1')?.savedText).toBe('fresh')
      expect(h.sign.state()?.kind).toBe('checked')
    } finally {
      console.error = origError
    }
  }

  // 2. Exhausted wrapped-read retries during visible wait transition waiting -> failed (zero green flash),
  //    persist debt across dismissal, and heal to green once live delivery supersedes
  {
    const h = makeDeferredHarness()
    const origError = console.error
    console.error = () => {}
    try {
      h.items.set('d1', { savedId: 'd1', savedText: 'old', savedTime: 1, savedAttr: null, saveSeq: 1 })
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      let reads = 0
      h.setReadHandler(async () => {
        reads++
        throw new Error('persistent read error')
      })

      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      await h.clock.advance(SYNC_SIGN_DELAY_MS)
      expect(h.sign.state()?.kind).toBe('checking')

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      for (let i = 0; i < 5; i++) {
        expect(h.sign.state()?.kind).not.toBe('failed')
        await h.clock.advance(2000)
      }
      expect(reads).toBe(6)
      expect(h.deferrals.has('d1')).toBe(true)
      expect(h.scheduler.hasFailedDebt()).toBe(true)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe(DEFERRED_APPLY_FAILED)
      expect(h.history.some(s => s?.kind === 'checked'), 'must never flash green across wrapped retry rejections').toBe(false)

      h.sign.dismiss(h.sign.state()!)
      expect(h.sign.state()).toBeNull()
      h.sign.onWakeStart(Promise.resolve())
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe(DEFERRED_APPLY_FAILED)

      h.sign.dismiss(h.sign.state()!)
      h.applyRemoteAndSupersede({ type: 'modified' }, { id: 'd1' }, { text: 'live', time: 3, attr: null })
      expect(h.deferrals.has('d1')).toBe(false)
      expect(h.scheduler.hasFailedDebt()).toBe(false)
      const w2 = deferred<void>()
      h.sign.onWakeStart(w2.promise)
      w2.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind).toBe('checked')
    } finally {
      console.error = origError
    }
  }

  // 3. Replacement deferral supersedes an exhausted generation, clears old debt, and succeeds to green
  {
    const h = makeDeferredHarness()
    const origError = console.error
    console.error = () => {}
    try {
      h.items.set('d1', { savedId: 'd1', savedText: 'old', savedTime: 1, savedAttr: null, saveSeq: 1 })
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      let failReads = true
      h.setReadHandler(async () => {
        if (failReads) throw new Error('fail gen 1')
        return { exists: true, data: { text: 'gen2', time: 4, attr: null } }
      })

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      for (let i = 0; i < 5; i++) await h.clock.advance(2000)
      expect(h.scheduler.hasFailedDebt()).toBe(true)
      expect(h.sign.state()?.kind).toBe('failed')

      h.sign.dismiss(h.sign.state()!)
      failReads = false
      expect(h.fixedDeferrals.deferBlindChange('d1', undefined)).toBe(true)
      h.scheduler.noteReplaced('d1')
      expect(h.scheduler.hasFailedDebt()).toBe(false)

      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind).not.toBe('checked')

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      expect(h.deferrals.has('d1')).toBe(false)
      expect(h.sign.state()?.kind).toBe('checked')
    } finally {
      console.error = origError
    }
  }

  // 4. Missing-row exit (already-missing, gone-during-read-rejection, and post-splice-throw) reports failure
  for (const mode of ['already-missing', 'gone-during-read-reject', 'post-splice-throw'] as const) {
    const h = makeDeferredHarness()
    const origError = console.error
    console.error = () => {}
    try {
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      const readGate = deferred<{ exists: boolean; data?: any }>()
      if (mode === 'gone-during-read-reject') {
        h.items.set('d1', { savedId: 'd1', savedText: 'old', savedTime: 1, savedAttr: null, saveSeq: 1 })
        h.setReadHandler(() => readGate.promise)
      } else if (mode === 'post-splice-throw') {
        h.items.set('d1', { savedId: 'd1', savedText: 'old', savedTime: 1, savedAttr: null, saveSeq: 1 })
        h.setReadHandler(async () => ({ exists: false }))
        h.setApplyHandler((type, id) => {
          if (type === 'removed') {
            h.items.delete(id)
            throw new Error('downstream throw after splice')
          }
        })
      }

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      if (mode === 'gone-during-read-reject') {
        h.items.delete('d1')
        readGate.reject(new Error('net-failed-after-row-gone'))
        await h.clock.flushMicrotasks()
      }
      expect(h.deferrals.has('d1'), `${mode}: marker still present`).toBe(true)
      expect(h.scheduler.hasFailedDebt(), `${mode}: failed debt recorded`).toBe(true)
      expect(h.sign.state()?.kind, `${mode}: immediate red failure`).toBe('failed')
      expect(h.sign.state()?.text).toBe(DEFERRED_APPLY_FAILED)
    } finally {
      console.error = origError
    }
  }

  // 5. Stale outcomes (stale resolve on saveSeq bump, fixed editing hold, AND stale last-retry rejection after saveSeq advance
  //    where the newer rescheduled attempt owns its own fresh retry budget and settles green)
  for (const mode of ['local-intent-bumped', 'fixed-editing-hold'] as const) {
    const h = makeDeferredHarness()
    const item: TestItem = {
      savedId: 'd1',
      savedText: 'old',
      savedTime: 1,
      savedAttr: null,
      saveSeq: 1,
      editing: mode === 'fixed-editing-hold',
    }
    h.items.set('d1', item)
    if (mode === 'fixed-editing-hold') h.setFixedMode(true)
    h.fixedDeferrals.deferBlindChange('d1', undefined)

    const readGate = deferred<{ exists: boolean; data?: any }>()
    h.setReadHandler(() => readGate.promise)

    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()

    h.scheduler.schedule('d1')
    await h.clock.advance(0)

    if (mode === 'local-intent-bumped') {
      item.saveSeq = 2
      readGate.resolve({ exists: true, data: { text: 'stale-read', time: 2, attr: null } })
    } else {
      readGate.resolve({ exists: false })
    }
    await h.clock.flushMicrotasks()

    expect(h.deferrals.has('d1'), `${mode}: marker stays present`).toBe(true)
    expect(h.history.some(s => s?.kind === 'checked'), `${mode}: no premature green`).toBe(false)
    expect(h.history.some(s => s?.kind === 'failed'), `${mode}: no false failure`).toBe(false)

    item.editing = false
    h.setReadHandler(async () => ({ exists: true, data: { text: 'settled', time: 3, attr: null } }))
    h.scheduler.schedule('d1')
    await h.clock.advance(0)
    expect(h.deferrals.has('d1')).toBe(false)
    expect(h.sign.state()?.kind).toBe('checked')
  }
  {
    const h = makeDeferredHarness()
    const item: TestItem = { savedId: 'd1', savedText: 'local-v1', savedTime: 1, savedAttr: null, saveSeq: 1 }
    h.items.set('d1', item)
    h.fixedDeferrals.deferBlindChange('d1', undefined)
    const lastRetryGate = deferred<{ exists: boolean; data?: any }>()
    const freshReadGate = deferred<{ exists: boolean; data?: any }>()
    let readCalls = 0
    h.setReadHandler(async () => {
      readCalls++
      if (readCalls <= 5) throw new Error('transient-net-' + readCalls)
      if (readCalls === 6) return lastRetryGate.promise
      if (readCalls === 7) return freshReadGate.promise
      return { exists: true, data: { text: 'local-v2', time: 1, attr: null } }
    })

    const origError = console.error
    console.error = () => {}
    try {
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      for (let i = 0; i < 5; i++) await h.clock.advance(2000)
      expect(readCalls).toBe(6)
      expect(h.sign.state()?.kind).toBe('unconfirmed')

      // Advance saveSeq and reschedule while old last retry is still held
      item.saveSeq = 2
      item.savedText = 'local-v2'
      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      expect(readCalls).toBe(7)

      // Reject stale 6th read -> ignored; newer attempt owns its own fresh retry budget and settles green
      lastRetryGate.reject(new Error('stale-last-retry-rejected'))
      await h.clock.flushMicrotasks()
      expect(h.scheduler.hasFailedDebt()).toBe(false)
      expect(h.sign.state()?.kind).not.toBe('failed')

      freshReadGate.reject(new Error('new-attempt-transient-1'))
      await h.clock.flushMicrotasks()
      expect(h.scheduler.hasFailedDebt(), 'newer attempt has fresh retry budget').toBe(false)
      await h.clock.advance(2000)
      expect(readCalls).toBe(8)
      expect(h.deferrals.size).toBe(0)
      expect(h.sign.state()?.kind).toBe('checked')
      expect(h.history.some(s => s?.kind === 'failed')).toBe(false)
    } finally {
      console.error = origError
    }
  }

  // 6. Account departure reset invalidates pending retry timers: KEEP marker & item and count reads so a broken reset fails
  {
    const h = makeDeferredHarness()
    const origError = console.error
    console.error = () => {}
    try {
      h.items.set('d1', { savedId: 'd1', savedText: 'old', savedTime: 1, savedAttr: null, saveSeq: 1 })
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      let reads = 0
      h.setReadHandler(async () => {
        reads++
        throw new Error('old account failure')
      })
      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      expect(reads).toBe(1)

      h.scheduler.reset()
      h.syncWork.reset()
      h.sign.onAccountChange()
      h.history.length = 0

      await h.clock.advance(20_000)
      expect(h.deferrals.has('d1'), 'marker kept to ensure reset actually killed the timer').toBe(true)
      expect(reads, 'broken reset would fire retry timers and increment reads').toBe(1)
      expect(h.history.some(s => s?.kind === 'failed')).toBe(false)
      expect(h.scheduler.hasFailedDebt()).toBe(false)
    } finally {
      console.error = origError
    }
  }

  // 7. Round 56 group 1: clearing a queued reconciliation via supersedingApplier (before first timer OR during backoff)
  //    must NOT permanently disable that id; firing the old timer is a no-op, and scheduling without a marker arms no timer.
  for (const clearStage of ['before-first-timer', 'during-backoff'] as const) {
    const h = makeDeferredHarness()
    const origError = console.error
    console.error = () => {}
    try {
      h.items.set('d1', { savedId: 'd1', savedText: 'v0', savedTime: 1, savedAttr: null, saveSeq: 1 })
      const observedGens: number[] = []
      h.setReadHandler(async id => {
        const g = h.deferrals.get(id) ?? -1
        observedGens.push(g)
        if (clearStage === 'during-backoff' && observedGens.length === 1) {
          throw new Error('gen1-transient')
        }
        return { exists: true, data: { text: `server-g${g}`, time: 2, attr: null } }
      })

      // Gen 1 deferred & scheduled
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      const gen1 = h.deferrals.get('d1')!
      expect(gen1).toBe(1)
      h.scheduler.schedule('d1')
      if (clearStage === 'during-backoff') {
        await h.clock.advance(0)
        expect(observedGens).toEqual([1])
      }

      // Live incoming application supersedes gen 1 via real supersedingApplier -> calls clearMarker('d1')
      h.applyRemoteAndSupersede({ type: 'modified' }, { id: 'd1' }, { text: 'live-1', time: 2, attr: null })
      expect(h.deferrals.has('d1')).toBe(false)

      // Later conflict defers gen 2 for the SAME id and schedules again; a wake waits for it
      h.fixedDeferrals.deferBlindChange('d1', undefined)
      const gen2 = h.deferrals.get('d1')!
      expect(gen2).toBe(2)
      const w = deferred<void>()
      h.sign.onWakeStart(w.promise)
      w.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()

      h.scheduler.schedule('d1')
      await h.clock.advance(0)
      expect(
        observedGens,
        `${clearStage}: gen 2 read must execute after gen 1 was cleared`,
      ).toEqual(clearStage === 'before-first-timer' ? [2] : [1, 2])
      expect(h.deferrals.has('d1'), `${clearStage}: gen 2 marker must drain`).toBe(false)
      expect(h.items.get('d1')?.savedText).toBe('server-g2')
      expect(h.sign.state()?.kind, `${clearStage}: sign must end green`).toBe('checked')

      // Advance past old 2s backoff timer -> stale timer from gen 1 must NOT trigger any extra read
      await h.clock.advance(20_000)
      expect(observedGens, `${clearStage}: old timer must be a no-op`).toEqual(
        clearStage === 'before-first-timer' ? [2] : [1, 2],
      )
    } finally {
      console.error = origError
    }
  }
  {
    const h = makeDeferredHarness()
    const beforeTimers = h.clock.totalTimersArmed()
    h.scheduler.schedule('unmarked-id')
    expect(h.clock.totalTimersArmed(), 'scheduling an id without a marker must not arm a timer').toBe(beforeTimers)
  }
})

test('hidden echo, direct slow repair, reconcileOwner throw, parked/cancelled intent, and active/idle hidden transitions (shared wrapped harness + real batch.landed)', async () => {
  // 1. Blocked echo BEFORE ack: surfaces 'Couldn’t apply changes' at application decision, write succeeds (not Save failed),
  //    unrelated clean receipt stays blocked, and direct slow repair for d1 heals gate and ends green without unrelated receipt or wake.
  {
    const ack = deferred<void>()
    const h = createHiddenSyncHarness({ updateDoc: () => ack.promise })
    const origWarn = console.warn
    console.warn = () => {}
    try {
      registerHidden(h.index, { id: 'd1', name: 'store_a', item: { server: 1 } }, () => {})
      h.hp.save('store_a', { mine: 1 })
      await h.clock.flushMicrotasks()
      expect(h.getSavedCipher()).not.toBe('')

      const failSnap = h.settleSnapshot({
        docId: 'd1',
        cipher: h.getSavedCipher(),
        apply: () => Promise.reject(new Error('echo-apply-boom')),
      })
      await failSnap.batch.landed
      await failSnap.lease.done
      await h.clock.flushMicrotasks()
      expect(h.ingress.gate()).toBe('blocked')
      expect(h.sign.state()?.kind, 'failed hidden application surfaces red immediately').toBe('failed')
      expect(h.sign.state()?.text).toBe('Couldn’t apply changes')

      // Committed write succeeds without overwriting apply failure with Save failed
      ack.resolve()
      await h.clock.flushMicrotasks()
      expect(h.hp.owesAppState()).toBe(false)
      expect(h.sign.state()?.text).toBe('Couldn’t apply changes')
      expect(h.sign.state()?.secondary, 'failed batch itself must not show Syncing…').toBeUndefined()

      // Dismiss red, then unrelated clean receipt arrives while d1 is still blocked -> must NOT go green
      h.sign.dismiss(h.sign.state()!)
      const unrelated = h.settleSnapshot({ current: true })
      await unrelated.lease.done
      await h.clock.flushMicrotasks()
      expect(h.ingress.gate()).toBe('blocked')
      expect(h.sign.state()?.kind, 'unrelated clean receipt must not turn green while gate is blocked').not.toBe('checked')

      // Fresh wake while still blocked re-surfaces 'Couldn’t apply changes'
      const wBlocked = deferred<void>()
      h.sign.onWakeStart(wBlocked.promise)
      wBlocked.resolve()
      await h.clock.flushMicrotasks()
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.text).toBe('Couldn’t apply changes')
    } finally {
      console.warn = origWarn
    }
  }

  // 2. Direct slow repair after failed application (no unrelated receipt or fresh wake) heals gate, runs guard, and ends green
  {
    const h = createHiddenSyncHarness()
    const b1 = h.settleSnapshot({ docId: 'd1', cipher: 'c-1', apply: () => Promise.reject(new Error('apply-d1-failed')) })
    await b1.batch.landed
    await b1.lease.done
    await h.clock.flushMicrotasks()
    expect(h.ingress.gate()).toBe('blocked')
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.text).toBe('Couldn’t apply changes')
    expect(h.sign.state()?.secondary).toBeUndefined()

    h.sign.dismiss(h.sign.state()!)
    expect(h.sign.state()).toBeNull()
    h.history.length = 0
    h.resetGuardCalls()

    const repairGate = deferred<void>()
    const b2 = h.settleSnapshot({ docId: 'd1', cipher: 'c-2', apply: () => repairGate.promise })
    await h.clock.advance(SYNC_SIGN_ORDINARY_MS)
    expect(h.sign.state()?.kind, 'slow direct repair after dismissed failed apply shows yellow at 10 s').toBe('unconfirmed')
    await h.clock.advance(100)
    repairGate.resolve()
    await b2.batch.landed
    await b2.lease.done
    await h.clock.flushMicrotasks()
    expect(h.ingress.gate()).toBe('writable')
    expect(h.getGuardCalls()).toBeGreaterThan(0)
    expect(h.sign.state()?.kind, 'direct repair ends green').toBe('checked')
    expect(h.history.map(s => s?.kind ?? null)).toEqual(['unconfirmed', 'checked'])
  }

  // 3. Blocked echo AFTER write acknowledgement ends at immediate red
  {
    const h = createHiddenSyncHarness({ updateDoc: async () => {} })
    registerHidden(h.index, { id: 'd2', name: 'store_b', item: { server: 1 } }, () => {})
    h.hp.save('store_b', { mine: 2 })
    await h.clock.flushMicrotasks()
    expect(h.hp.owesAppState()).toBe(false)

    const lateEcho = h.settleSnapshot({
      docId: 'd2',
      cipher: h.getSavedCipher(),
      apply: () => Promise.reject(new Error('late-echo-boom')),
    })
    await lateEcho.batch.landed
    await h.clock.flushMicrotasks()
    expect(h.ingress.gate()).toBe('blocked')
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.text).toBe('Couldn’t apply changes')
  }

  // 4. Throw from reconcileOwner keeps committed write cleared and reports 'Couldn’t apply changes' with zero green
  {
    const ack = deferred<void>()
    const h = createHiddenSyncHarness({
      updateDoc: () => ack.promise,
      reconcileOwner: () => {
        throw new Error('reconcile-owner-boom')
      },
    })
    registerHidden(h.index, { id: 'd3', name: 'store_c', item: { server: 1 } }, () => {})
    h.hp.save('store_c', { mine: 3 })
    await h.clock.flushMicrotasks()

    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    await h.clock.advance(3_500)
    expect(h.sign.state()?.kind).toBe('unconfirmed')

    const echo = h.settleSnapshot({ docId: 'd3', cipher: h.getSavedCipher(), apply: async () => {} })
    await echo.lease.done
    ack.resolve()
    await h.clock.flushMicrotasks()
    expect(h.hp.owesAppState(), 'committed write stays cleared').toBe(false)
    expect(h.hp.hasFailedAppState(), 'write itself did not fail').toBe(false)
    expect(h.sign.state()?.kind, 'reconcileOwner throw reports application failure, never green').toBe('failed')
    expect(h.sign.state()?.text).toBe('Couldn’t apply changes')
    expect(h.history.some(s => s?.kind === 'checked'), 'zero green flash on reconcileOwner throw').toBe(false)
    expect(h.history[h.history.length - 1]?.kind).toBe('failed')
  }

  // 5. Gate-parked and cancelled intent stay distinct from actively saving
  {
    const secretGate = deferred<void>()
    const h = createHiddenSyncHarness({ acquireSecret: () => secretGate.promise })
    registerHidden(h.index, { id: 'd4', name: 'store_d', item: { server: 1 } }, () => {})
    h.syncWork.reportFailure(SYNC_FAILURE_TEXT.save, h.syncWork.generation())
    expect(h.sign.state()?.secondary).toBeUndefined()

    h.hp.save('store_d', { mine: 4 })
    await h.clock.flushMicrotasks()
    expect(h.hp.isSavingAppState()).toBe(true)
    expect(h.sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)

    secretGate.reject(new Error('secret phrase cancelled'))
    await h.clock.flushMicrotasks()
    expect(h.hp.owesAppState()).toBe(true)
    expect(h.hp.hasFailedAppState()).toBe(false)
    expect(h.hp.isSavingAppState()).toBe(false)
    expect(h.sign.state()?.secondary).toBeUndefined()

    const blockSnap = h.settleSnapshot({
      docId: 'd5',
      cipher: 'cipher:bad',
      apply: () => Promise.reject(new Error('block-gate')),
    })
    await blockSnap.batch.landed
    await h.clock.flushMicrotasks()
    h.hp.save('store_e', { mine: 5 })
    await h.clock.flushMicrotasks()
    expect(h.ingress.gate()).toBe('blocked')
    expect(h.hp.owesAppState()).toBe(true)
    expect(h.hp.isSavingAppState()).toBe(false)
    expect(h.sign.state()?.secondary).toBeUndefined()
  }

  // 6. Hidden save actively building (acquireSecret held) 100 ms into green interrupts immediately with Last sync and ends green on settlement
  {
    const secretGate = deferred<void>()
    const writeGate = deferred<void>()
    const h = createHiddenSyncHarness({
      acquireSecret: () => secretGate.promise,
      updateDoc: () => writeGate.promise,
    })
    registerHidden(h.index, { id: 'h1', name: 'global_store_a', item: { v: 1 } }, () => {})
    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(h.sign.state()?.kind).toBe('checked')

    await h.clock.advance(100)
    h.hp.save('global_store_a', { v: 2 })
    await h.clock.flushMicrotasks()
    expect(h.hp.isSavingAppState()).toBe(true)
    expect(h.syncWork.rawOpsCount()).toBe(0)
    expect(h.sign.state(), 'actively building hidden save 100 ms into green retires green quietly').toBeNull()

    await h.clock.advance(1_900)
    expect(h.sign.state()).toBeNull()

    secretGate.resolve()
    await h.clock.flushMicrotasks()
    const settled = h.awaitSyncSettled()
    writeGate.resolve()
    await settled
    expect(h.hp.owesAppState()).toBe(false)
    expect(h.sign.state(), 'unseen hidden save settling after retiring green earns no second green').toBeNull()
  }

  // 7. Hidden writer notifies idle transition even with other failed debt owed (settled B and confirmation parked for reconnect)
  {
    const bWriteGate = deferred<void>()
    const h = createHiddenSyncHarness({
      updateDoc: async id => {
        if (id === 'id-a') throw Object.assign(new Error('denied-a'), { code: 'permission-denied' })
        await bWriteGate.promise
      },
    })
    registerHidden(h.index, { id: 'id-a', name: 'global_store_a', item: { a: 1 } }, () => {})
    registerHidden(h.index, { id: 'id-b', name: 'global_store_b', item: { b: 1 } }, () => {})
    const origErr = console.error
    console.error = () => {}
    try {
      const aFailed = h.awaitSyncFailed()
      h.hp.save('global_store_a', { a: 2 })
      await aFailed
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.secondary).toBeUndefined()

      h.hp.save('global_store_b', { b: 2 })
      await h.clock.flushMicrotasks()
      expect(h.hp.isSavingAppState()).toBe(true)
      expect(h.sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)

      bWriteGate.resolve()
      await h.clock.flushMicrotasks()
      await h.clock.flushMicrotasks()
      expect(h.hp.owesAppState(), 'failed store A remains owed').toBe(true)
      expect(h.hp.isSavingAppState()).toBe(false)
      expect(h.clock.activeCount()).toBe(0)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.secondary, 'red drops Syncing… immediately when B settles to idle').toBeUndefined()
    } finally {
      console.error = origErr
    }
  }
  {
    const confirmGate = deferred<void>()
    const h = createHiddenSyncHarness({
      updateDoc: async id => {
        if (id === 'id-a') throw Object.assign(new Error('denied-a'), { code: 'permission-denied' })
      },
      confirmTarget: async (name, hooks) => {
        if (name === 'global_store_b') {
          await confirmGate.promise
          throw Object.assign(new Error('offline-confirm'), { code: 'unavailable' })
        }
        return hooks.commit(new Map(), hooks.captureReadMarker())
      },
    })
    registerHidden(h.index, { id: 'id-a', name: 'global_store_a', item: { a: 1 } }, () => {})
    const origErr = console.error
    console.error = () => {}
    try {
      const aFailed = h.awaitSyncFailed()
      h.hp.save('global_store_a', { a: 2 })
      await aFailed
      expect(h.sign.state()?.kind).toBe('failed')

      h.hp.save('global_store_b', { b: 1 })
      await h.clock.flushMicrotasks()
      expect(h.hp.isSavingAppState()).toBe(true)
      expect(h.sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)

      confirmGate.resolve()
      await h.clock.flushMicrotasks()
      await h.clock.flushMicrotasks()
      expect(h.hp.isSavingAppState()).toBe(false)
      expect(h.clock.activeCount()).toBe(0)
      expect(h.sign.state()?.kind).toBe('failed')
      expect(h.sign.state()?.secondary, 'red drops Syncing… when confirmation parks for reconnect').toBeUndefined()
    } finally {
      console.error = origErr
    }
  }
})

for (const tc of [
  {
    name: 'round 57 group 4 [suppressed wake with hidden save building (acquireSecret held) -> lift suppression -> waits through 3.5 s and ends green on release]',
    mode: 'hidden-building' as const,
  },
  {
    name: 'round 57 group 4 [paused green -> suppressed replacement wake with hidden save building (acquireSecret held) -> lift suppression -> waiting with Last sync then green on release]',
    mode: 'hidden-building-after-green' as const,
  },
  {
    name: 'round 57 group 4 [control: suppressed wake with held raw op -> lift suppression -> waits and ends green on release]',
    mode: 'raw-op' as const,
  },
  {
    name: 'round 57 group 4 [control: wholly completed unseen suppressed wake stays silent with zero guard calls]',
    mode: 'wholly-completed' as const,
  },
]) {
  test(tc.name, async () => {
    const secretGate = deferred<void>()
    const writeGate = deferred<void>()
    const h = createHiddenSyncHarness({
      acquireSecret: () => secretGate.promise,
      updateDoc: () => writeGate.promise,
    })
    registerHidden(h.index, { id: 'h-sup', name: 'global_store_sup', item: { v: 1 } }, () => {})

    if (tc.mode === 'hidden-building-after-green') {
      const w0 = deferred<void>()
      h.sign.onWakeStart(w0.promise)
      w0.resolve()
      await h.clock.flushMicrotasks()
      h.sign.onSnapshotsInSync()
      expect(h.sign.state()?.kind).toBe('checked')
      await h.clock.advance(100)
    }

    // Suppress display before wake
    h.sign.setContext({ ...LIVE, suppressed: true })
    expect(h.sign.state()).toBeNull()

    let releaseRaw: (() => void) | undefined
    if (tc.mode === 'hidden-building' || tc.mode === 'hidden-building-after-green') {
      h.hp.save('global_store_sup', { v: 2 })
      await h.clock.flushMicrotasks()
      expect(h.hp.isSavingAppState()).toBe(true)
      expect(h.syncWork.rawOpsCount()).toBe(0)
    } else if (tc.mode === 'raw-op') {
      releaseRaw = h.syncWork.enterRawOp()
    }

    // Complete wake answer + in-sync entirely under suppression
    const w = deferred<void>()
    h.sign.onWakeStart(w.promise)
    w.resolve()
    await h.clock.flushMicrotasks()
    h.sign.onSnapshotsInSync()
    expect(h.sign.state()).toBeNull()
    h.resetGuardCalls()

    // Lift suppression
    h.sign.setContext(LIVE)
    if (tc.mode === 'wholly-completed') {
      await h.clock.advance(3_500)
      expect(h.sign.state(), 'wholly completed unseen wake stays silent').toBeNull()
      expect(h.getGuardCalls(), 'wholly completed unseen wake skips guard').toBe(0)
      return
    }
    if (tc.mode === 'hidden-building-after-green') {
      expect(h.sign.state(), 'paused green + suppressed replacement wake keeps 500 ms grace on lift').toBeNull()
      await h.clock.advance(SYNC_SIGN_DELAY_MS)
      expect(h.sign.state()?.kind, 'shows waiting with Last sync after 500 ms grace').toBe('checking')
      expect(h.sign.state()?.secondary).toBe('Last sync · <1s')
    }

    await h.clock.advance(3_500)
    expect(h.sign.state()?.kind, `${tc.mode}: lifting suppression with active work must reach waiting/unconfirmed`).toBe('unconfirmed')
    if (tc.mode === 'hidden-building' || tc.mode === 'hidden-building-after-green') {
      expect(h.getGuardCalls(), 'active hidden save skips item guard while building').toBe(0)
      secretGate.resolve()
      await h.clock.flushMicrotasks()
      const settled = h.awaitSyncSettled()
      writeGate.resolve()
      await settled
      expect(h.hp.owesAppState()).toBe(false)
      expect(h.getGuardCalls(), 'final guard checked once hidden save settles before green').toBeGreaterThan(0)
    } else {
      releaseRaw!()
    }
    expect(h.sign.state()?.kind, `${tc.mode}: releasing active work ends green`).toBe('checked')
  })
}

test('failed batch receiptN scoping: older batch failure or deferred apply failure keeps Syncing… for newer pending receipt', async () => {
  // 1. Older batch r1 fails after newer batch r2 has arrived
  {
    const h = createHiddenSyncHarness()
    const g1 = deferred<void>()
    const g2 = deferred<void>()
    const b1 = h.settleSnapshot({ docId: 'd1', cipher: 'c-1', apply: () => g1.promise })
    const b2 = h.settleSnapshot({ docId: 'd2', cipher: 'c-2', apply: () => g2.promise })

    g1.reject(new Error('older-r1-failed'))
    await b1.batch.landed
    await b1.lease.done
    await h.clock.flushMicrotasks()
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.text).toBe('Couldn’t apply changes')
    expect(h.sign.state()?.secondary, 'older batch failure keeps Syncing… for newer pending r2').toBe(SYNC_SIGN_WAIT_TEXT.syncing)

    g2.resolve()
    await b2.batch.landed
    await b2.lease.done
    await h.clock.flushMicrotasks()
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.secondary).toBeUndefined()
  }

  // 2. Deferred failure with same 'Couldn’t apply changes' label while newer receipt is actively applying
  {
    const h = createRealHarness()
    const r2 = h.nextReceipt(false)
    h.syncWork.reportFailure(SYNC_FAILURE_TEXT.apply, h.syncWork.generation())
    expect(h.sign.state()?.kind).toBe('failed')
    expect(h.sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)
    h.sign.onApplied(r2, true)
    expect(h.sign.state()?.secondary).toBeUndefined()
  }
})

function extractBatchAndPrepareRunner() {
  const start = ROUTE_SOURCE.indexOf('            const context = { lease, batch }')
  const end = ROUTE_SOURCE.indexOf('\n            // the summary is logged once every record has terminalized.', start)
  if (start < 0 || end < 0) throw new Error('batch+prepare block not found in src/routes/index.svelte')
  const snippet =
    'let ingressStopped = false\n' +
    ROUTE_SOURCE.slice(start, end) +
    '\nreturn { setIngressStopped: (next: boolean) => { ingressStopped = next } }'
  return compileRouteFragment(
    [
      'lease',
      'batch',
      'deliveries',
      'activeIngressContexts',
      'settleApplied',
      'syncWork',
      'SYNC_FAILURE_TEXT',
      'blindFailures',
      'initialization',
      'initialized',
      'signingOut',
      '_modal',
      'pushController',
      'facts',
      'snapReceipt',
      'decryptItem',
      'parseHiddenWrapper',
      'scheduleDelivery',
      'ingressStopWaiters',
      'readHiddenMembership',
      'queryHiddenSet',
      'decryptHiddenDoc',
      'hiddenPersistence',
      'hiddenIndex',
      'indexFromId',
      'tempIdFromSavedId',
      'items',
      'hasLocalIntent',
      'fixed',
      'deferredRemoteChanges',
      'fixedDeferrals',
      'deferredReconciler',
      'scheduleReconcile',
      'removeVisibleForHidden',
      'noteBgRemoval',
      'applyWithBgObs',
      'applyRemoteChangeAndSupersede',
      'removeHidden',
      'hiddenItemChangedRemotely',
      'hiddenCleanupPending',
      'isOwnPendingChange',
      'invalidateFixedWithdrawal',
      'snapshotSeq',
      'stopIngress',
    ],
    snippet,
  )
}

function extractRouteApplyAndDeferredReconcile() {
  const applyStart = ROUTE_SOURCE.indexOf('        function applyRemoteChange(change, doc, savedItem, releaseSeq?: number) {')
  const applyEnd = ROUTE_SOURCE.indexOf(
    '\n\n        // THE STARTUP PREFETCH, settled BEFORE the listener installs.',
    applyStart,
  )
  const recStart = ROUTE_SOURCE.indexOf('  const reconcileDeferredRemoteChange = (item, generation) =>')
  const recEnd = ROUTE_SOURCE.indexOf('\n\n  let fixedWithdrawalSeq = 0', recStart)
  if (applyStart < 0 || applyEnd < 0 || recStart < 0 || recEnd < 0) {
    throw new Error('applyRemoteChange or reconcileDeferredRemoteChange not found in src/routes/index.svelte')
  }
  const snippet =
    'let items = initialItems\n' +
    'let indexFromId = initialIndexFromId\n' +
    'let latestReceipt = initialLatestReceipt\n' +
    'let sessionTime = 0\n' +
    'let lastEditorChangeTime = 0\n' +
    'let hideIndex = 0\n' +
    ROUTE_SOURCE.slice(applyStart, applyEnd) +
    '\nconst applyRemoteChangeRef = applyRemoteChange\n' +
    ROUTE_SOURCE.slice(recStart, recEnd) +
    '\nreturn {\n' +
    '  applyRemoteChange,\n' +
    '  reconcileDeferredRemoteChange,\n' +
    '  getItems: () => items,\n' +
    '  getIndexFromId: () => indexFromId,\n' +
    '  setLatestReceipt: (r: Receipt) => { latestReceipt = r },\n' +
    '}'
  return compileRouteFragment(
    [
      'initialItems',
      'initialIndexFromId',
      'initialLatestReceipt',
      'tempIdFromSavedId',
      'fixed',
      'onFocus',
      'parseHiddenWrapper',
      'applyRemoteAdded',
      'applyRemoteModified',
      'removeHidden',
      'hiddenIndex',
      'hiddenItemChangedRemotely',
      'noteBgHidden',
      'noteBgVisible',
      'noteBgRemoval',
      'activeBgApplyObs',
      'releaseFixedRemovalHold',
      'initItemState',
      '_',
      'itemTextChanged',
      'onEditorChange',
      'editorText',
      'deletedSavedIds',
      'requestHiddenCleanup',
      'noteDeletedSavedId',
      'deletedItems',
      'storePublisher',
      'notifyRunningChange',
      'pushableAfterRemoteModify',
      'shiftHost',
      'invalidateFixedWithdrawal',
      'itemAttrChanged',
      'applyRemoteToOpenEditor',
      'reconcileDeferred',
      'getDocFromServer',
      'doc',
      'getFirestore',
      'firebase',
      'decryptItem',
      'applyRestoringWitness',
      'blindFailures',
      'hasLocalIntent',
      'deferredRemoteChanges',
      'deferredReconciler',
      'shared_key',
      'fixedRemovalHolds',
      'fixedDeferrals',
    ],
    snippet,
  )
}

function createRouteRowFixture(opts: {
  initialRows: Array<{ id: string; text: string; time?: number; attr?: Record<string, unknown>; saveSeq?: number }>
  initialReceipt: Receipt
  blindFailures: BlindFailureTracker
  deferredRemoteChanges?: Map<string, number>
  readDocFromServer?: (id: string) => Promise<{ exists: () => boolean; data: () => any }>
  decryptDeferred?: (data: any) => Promise<any>
  hasLocalIntent?: (item: any) => boolean
}) {
  const build = extractRouteApplyAndDeferredReconcile()
  const initialItems = opts.initialRows.map((r, index) => ({
    id: r.id,
    savedId: r.id,
    index,
    text: r.text,
    savedText: r.text,
    time: r.time ?? 100,
    savedTime: r.time ?? 100,
    attr: r.attr ? structuredClone(r.attr) : {},
    savedAttr: r.attr ? structuredClone(r.attr) : {},
    saveSeq: r.saveSeq ?? 1,
    editable: true,
    pushable: false,
    shared: null,
  }))
  const initialIndexFromId = new Map<string, number>()
  initialItems.forEach((it, index) => initialIndexFromId.set(it.id, index))
  const tempIdFromSavedId = new Map<string, string>()
  const fixedDeferrals = createFixedHoldDeferrals()
  const deferredRemoteChanges = opts.deferredRemoteChanges ?? fixedDeferrals.deferrals
  const deferredReconciler = { clearMarker: (id: string) => deferredRemoteChanges.delete(id) }
  const _ = {
    cloneDeep: (v: any) => (v == null ? v : structuredClone(v)),
    isEqual: (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null),
  }
  const route = build(
    initialItems,
    initialIndexFromId,
    opts.initialReceipt,
    tempIdFromSavedId,
    false,
    () => {},
    () => null,
    () => ({ applied: false }),
    () => ({ applied: false }),
    () => ({ removed: undefined }),
    () => ({ byId: new Map(), byName: new Map(), quarantined: new Set() }),
    () => false,
    () => {},
    () => {},
    () => {},
    null,
    () => {},
    (_base: any, index: number, init: any) => ({ ...init, index }),
    _,
    () => {},
    () => {},
    '',
    new Set<string>(),
    () => {},
    () => {},
    [],
    { forgetOwner: () => {} },
    () => {},
    () => false,
    null,
    () => {},
    () => {},
    () => {},
    reconcileDeferred,
    (id: string) =>
      opts.readDocFromServer
        ? opts.readDocFromServer(id)
        : Promise.resolve({ exists: () => false, data: () => undefined }),
    (_db: unknown, _col: string, id: string) => id,
    () => ({}),
    {},
    (data: any) => (opts.decryptDeferred ? opts.decryptDeferred(data) : Promise.resolve(data)),
    applyRestoringWitness,
    opts.blindFailures,
    opts.hasLocalIntent ?? (() => false),
    deferredRemoteChanges,
    deferredReconciler,
    '',
    fixedDeferrals.holds,
    fixedDeferrals,
  ) as {
    applyRemoteChange: (change: any, doc: any, savedItem: any, releaseSeq?: number) => void
    reconcileDeferredRemoteChange: (item: any, generation: number) => Promise<boolean>
    getItems: () => any[]
    getIndexFromId: () => Map<string, number>
    setLatestReceipt: (r: Receipt) => void
  }
  return {
    ...route,
    tempIdFromSavedId,
    deferredRemoteChanges,
    findItem: (id: string) => {
      const idx = route.getIndexFromId().get(id)
      return idx === undefined ? undefined : route.getItems()[idx]
    },
  }
}

function invokeBatchAndPrepare(
  runBatchAndPrepare: ReturnType<typeof extractBatchAndPrepareRunner>,
  opts: {
    lease: unknown
    batch: unknown
    deliveries: unknown[]
    activeIngressContexts: Set<unknown>
    settleApplied: (r: { failed: boolean }) => void
    syncWork: SyncWorkTracker
    blindFailures?: BlindFailureTracker
    receipt: Receipt
    decryptItem: (data: any) => Promise<any>
    applyRemote: (change: any, doc: any, item: any) => void
    scheduleAdmitted?: (opts: any) => Promise<void>
    items?: any[]
    indexFromId?: Map<string, number>
    tempIdFromSavedId?: Map<string, string>
    onStop: () => void
  },
): { setIngressStopped: (v: boolean) => void } {
  return runBatchAndPrepare(
    opts.lease,
    opts.batch,
    opts.deliveries,
    opts.activeIngressContexts,
    opts.settleApplied,
    opts.syncWork,
    SYNC_FAILURE_TEXT,
    opts.blindFailures ?? createBlindFailureTracker(),
    Promise.resolve(),
    true,
    false,
    () => {},
    { isWatchingBgDoc: () => false },
    { fromCache: false, hasPendingWrites: false },
    opts.receipt,
    opts.decryptItem,
    (id: string, text: string) => ({ id, name: 'hidden_' + id, item: { text } }),
    opts.scheduleAdmitted ?? (() => {}),
    {},
    () => Promise.resolve(),
    () => Promise.resolve(),
    () => Promise.resolve(),
    {},
    () => ({ byId: new Map(), byName: new Map(), quarantined: new Set() }),
    opts.indexFromId ?? new Map(),
    opts.tempIdFromSavedId ?? new Map(),
    opts.items ?? [],
    () => false,
    false,
    new Map(),
    { deferBlindChange: () => false },
    { noteReplaced: () => {} },
    () => {},
    () => {},
    () => {},
    (_obs: unknown, fn: () => void) => fn(),
    (change: any, doc: any, item: any) => {
      opts.applyRemote(change, doc, item)
    },
    () => ({ removed: undefined }),
    () => {},
    false,
    () => false,
    () => {},
    undefined,
    opts.onStop,
  )
}

test('round 56 group 2 (real route batch + prepare): blind body throw and blind non-removal decode failure report Couldn’t apply changes before lease seal without altering lease policy, while corrupt blind removal succeeds and stopped ingress overrides', async () => {
  const runBatchAndPrepare = extractBatchAndPrepareRunner()

  const runBlindBatch = async (opts: {
    changeType: 'added' | 'modified' | 'removed'
    decryptImpl: () => Promise<any>
    siblingDecryptImpl?: () => Promise<any>
    applyImpl?: () => void
    stopBeforeSettle?: boolean
    holdMs?: number
  }) => {
    const clock = createClock()
    const history: Array<SyncSignState | null> = []
    const syncWork = createSyncWorkTracker()
    const ingress = createHiddenIngress()
    const allocator = createRecordAllocator({ onBlindError: () => {} })
    const activeIngressContexts = new Set<unknown>()
    const leaseOutcomes: boolean[] = []
    let ingressStopped = false
    let appliedRemovals = 0
    let applyCalls = 0
    let reportFailureCalls = 0
    const origReportFailure = syncWork.reportFailure
    syncWork.reportFailure = (label, gen, receiptN) => {
      reportFailureCalls++
      origReportFailure(label, gen, receiptN)
    }

    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work: syncWork,
      onChange: next => history.push(next),
    })
    let receipt = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    history.length = 0

    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    const lease = ingress.reserveAuthority(true)
    const reqs = opts.siblingDecryptImpl
      ? [
          { kind: 'blind' as const, id: 'v1' },
          { kind: 'blind' as const, id: 'v2' },
        ]
      : [{ kind: 'blind' as const, id: 'v1' }]
    const batch = allocator.allocate(reqs, () => lease.revoke())
    const change = {
      type: opts.changeType,
      doc: {
        id: 'v1',
        data: () => ({ hidden: false, cipher: 'c' }),
        metadata: { fromCache: false, hasPendingWrites: false },
      },
    }
    const deliveries = opts.siblingDecryptImpl
      ? [
          { change, record: batch.records[0] },
          {
            change: {
              type: 'modified' as const,
              doc: {
                id: 'v2',
                data: () => ({ hidden: false, cipher: 'c2' }),
                metadata: { fromCache: false, hasPendingWrites: false },
              },
            },
            record: batch.records[1],
          },
        ]
      : [{ change, record: batch.records[0] }]
    const settleApplied = ({ failed }: { failed: boolean }) => {
      leaseOutcomes.push(failed)
      if (failed) lease.fail()
      else lease.seal()
      void lease.done.then(() => {
        if (!failed && !ingressStopped) sign.onApplied(receipt, true)
      })
    }

    const origErr = console.error
    console.error = () => {}
    let runnerHandle: { setIngressStopped: (v: boolean) => void } = { setIngressStopped: () => {} }
    const stopNow = () => {
      ingressStopped = true
      runnerHandle.setIngressStopped(true)
      sign.onStop()
    }
    try {
      runnerHandle = invokeBatchAndPrepare(runBatchAndPrepare, {
        lease,
        batch,
        deliveries,
        activeIngressContexts,
        settleApplied,
        syncWork,
        receipt,
        decryptItem: (data: { cipher?: string }) =>
          data?.cipher === 'c2' && opts.siblingDecryptImpl ? opts.siblingDecryptImpl() : opts.decryptImpl(),
        applyRemote: () => {
          applyCalls++
          if (opts.changeType === 'removed') appliedRemovals++
          opts.applyImpl?.()
        },
        onStop: () => stopNow(),
      })

      if (opts.holdMs) await clock.advance(opts.holdMs)
      if (opts.stopBeforeSettle) stopNow()
    } finally {
      console.error = origErr
    }
    return {
      clock,
      sign,
      history,
      batch,
      lease,
      leaseOutcomes,
      receipt,
      stopNow,
      getAppliedRemovals: () => appliedRemovals,
      getApplyCalls: () => applyCalls,
      getReportFailureCalls: () => reportFailureCalls,
    }
  }

  // 2a. Blind body throw after 10 s ordinary wait: lease still seals (failed === false), bar transitions yellow Waiting -> 'Couldn’t apply changes' with zero green
  {
    const decGate = deferred<any>()
    const res = await runBlindBatch({
      changeType: 'modified',
      decryptImpl: () => decGate.promise,
      applyImpl: () => {
        throw new Error('blind-apply-boom')
      },
      holdMs: SYNC_SIGN_ORDINARY_MS,
    })
    expect(res.sign.state()?.kind).toBe('unconfirmed')
    const origErr = console.error
    console.error = () => {}
    try {
      decGate.resolve({ hidden: false, text: 'hello' })
      await res.batch.landed
      await res.lease.done
      await res.clock.flushMicrotasks()
    } finally {
      console.error = origErr
    }
    expect(res.leaseOutcomes, 'lease policy stays unchanged: blind throw still seals').toEqual([false])
    expect(res.sign.state()?.kind, 'blind body throw must earn red, never green').toBe('failed')
    expect(res.sign.state()?.text).toBe('Couldn’t apply changes')
    expect(res.history.map(s => s?.kind ?? null)).toEqual(['unconfirmed', 'failed'])
  }

  // 2b. Blind non-removal decode failure (unused slot fulfills): lease still seals, bar reports 'Couldn’t apply changes' with zero green
  {
    const decGate = deferred<any>()
    const res = await runBlindBatch({
      changeType: 'modified',
      decryptImpl: () => decGate.promise,
      holdMs: SYNC_SIGN_ORDINARY_MS,
    })
    expect(res.sign.state()?.kind).toBe('unconfirmed')
    const origErr = console.error
    console.error = () => {}
    try {
      decGate.reject(new Error('corrupt-cipher'))
      await res.batch.landed
      await res.lease.done
      await res.clock.flushMicrotasks()
    } finally {
      console.error = origErr
    }
    expect(res.leaseOutcomes, 'lease policy stays unchanged on blind decode skip').toEqual([false])
    expect(res.sign.state()?.kind, 'skipped blind non-removal decode failure must earn red, never green').toBe('failed')
    expect(res.sign.state()?.text).toBe('Couldn’t apply changes')
    expect(res.history.map(s => s?.kind ?? null)).toEqual(['unconfirmed', 'failed'])
  }

  // 2c. Corrupt blind REMOVAL still applies id-based removal cleanly and earns green after 10 s visible wait
  {
    const decGate = deferred<any>()
    const res = await runBlindBatch({
      changeType: 'removed',
      decryptImpl: () => decGate.promise,
      holdMs: SYNC_SIGN_ORDINARY_MS,
    })
    const origErr = console.error
    console.error = () => {}
    try {
      decGate.reject(new Error('corrupt-removed-doc'))
      await res.batch.landed
      await res.lease.done
      await res.clock.flushMicrotasks()
    } finally {
      console.error = origErr
    }
    expect(res.getAppliedRemovals(), 'id-based removal still applied').toBe(1)
    expect(res.sign.state()?.kind, 'id-based corrupt removal succeeds green').toBe('checked')
  }

  // 2d. Pre-decrypt stop: stopping ingress before initialization resumes exits prepare before decrypt/apply and keeps 'Sync stopped'
  {
    const decGate = deferred<any>()
    let decCalls = 0
    const res = await runBlindBatch({
      changeType: 'modified',
      decryptImpl: () => {
        decCalls++
        return decGate.promise
      },
      applyImpl: () => {
        throw new Error('blind-after-stop')
      },
      stopBeforeSettle: true,
    })
    const origErr = console.error
    console.error = () => {}
    try {
      decGate.resolve({ hidden: false, text: 'hello' })
      await res.batch.landed
      await res.lease.done
      await res.clock.flushMicrotasks()
    } finally {
      console.error = origErr
    }
    expect(decCalls, 'pre-decrypt stop exits before decrypt').toBe(0)
    expect(res.getApplyCalls(), 'pre-decrypt stop exits before blind apply').toBe(0)
    expect(res.getReportFailureCalls(), 'pre-decrypt stop skips reportFailure on stopped batch').toBe(0)
    expect(res.sign.state()?.kind).toBe('stopped')
    expect(res.sign.state()?.text).toBe('Sync stopped')
  }

  // 2d-ii. Blind failure recorded before stop, then ingress stops before batch.landed resolves -> route !ingressStopped skips apply and reportFailure
  {
    const dec1 = deferred<any>()
    const dec2 = deferred<any>()
    let dec1Calls = 0
    let dec2Calls = 0
    const res = await runBlindBatch({
      changeType: 'modified',
      decryptImpl: () => {
        dec1Calls++
        return dec1.promise
      },
      siblingDecryptImpl: () => {
        dec2Calls++
        return dec2.promise
      },
    })
    const origErr = console.error
    console.error = () => {}
    try {
      // Delivery 1 fails decrypt (records blind failure) while delivery 2 holds batch.landed
      dec1.reject(new Error('corrupt-before-stop'))
      await res.clock.flushMicrotasks()
      // Now ingress stops BEFORE delivery 2 finishes and BEFORE batch.landed fires
      res.stopNow()
      dec2.resolve({ hidden: false, text: 'sibling' })
      await res.batch.landed
      await res.lease.done
      await res.clock.flushMicrotasks()
    } finally {
      console.error = origErr
    }
    expect(dec1Calls, '2d-ii enters delivery 1 decrypt').toBe(1)
    expect(dec2Calls, '2d-ii enters sibling decrypt before stop').toBe(1)
    expect(res.getApplyCalls(), 'post-decrypt stop skips blind apply for resolved sibling').toBe(0)
    expect(res.getReportFailureCalls(), 'batch.landed skips syncWork.reportFailure when ingressStopped is live true').toBe(0)
    expect(res.sign.state()?.kind).toBe('stopped')
    expect(res.sign.state()?.text).toBe('Sync stopped')
  }
})

for (const tc of [
  {
    name: 'round 57 group 2 [blind-body-throw -> dismiss -> wake without new receipt -> newer clean receipt]',
    mode: 'throw-after-dismiss' as const,
  },
  {
    name: 'round 57 group 2 [blind-decode-skip -> dismiss -> wake without new receipt -> newer clean receipt]',
    mode: 'decode-after-dismiss' as const,
  },
  {
    name: 'round 57 group 2 [blind-body-throw -> wake under red -> dismiss mid-wake -> finishes without new receipt -> newer clean receipt]',
    mode: 'wake-under-red-dismiss-mid-wake' as const,
  },
  {
    name: 'round 57 group 2 [blind-body-throw -> wake under red finishes before dismiss -> dismiss stays quiet -> next wake resurfaces red]',
    mode: 'wake-under-red-finish-before-dismiss' as const,
  },
]) {
  test(tc.name, async () => {
    const runBatchAndPrepare = extractBatchAndPrepareRunner()
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const ingress = createHiddenIngress()
    const allocator = createRecordAllocator({ onBlindError: () => {} })
    const activeIngressContexts = new Set<unknown>()
    const history: Array<SyncSignState | null> = []
    const leaseOutcomes: boolean[] = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work: syncWork,
      onChange: next => history.push(next),
    })

    let latestReceipt = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(latestReceipt)
    sign.onConfirmed()
    sign.onApplied(latestReceipt, true)
    history.length = 0

    const runOneBlind = async (opts: { decryptImpl: () => Promise<any>; applyImpl?: () => void; holdMs: number }) => {
      const receipt = receiveSnapshot(latestReceipt, false)
      latestReceipt = receipt
      sign.onReceipt(receipt)
      const lease = ingress.reserveAuthority(true)
      const batch = allocator.allocate([{ kind: 'blind', id: 'v1' }], () => lease.revoke())
      const deliveries = [
        {
          change: {
            type: 'modified',
            doc: {
              id: 'v1',
              data: () => ({ hidden: false, cipher: 'c' }),
              metadata: { fromCache: false, hasPendingWrites: false },
            },
          },
          record: batch.records[0],
        },
      ]
      const settleApplied = ({ failed }: { failed: boolean }) => {
        leaseOutcomes.push(failed)
        if (failed) lease.fail()
        else lease.seal()
        void lease.done.then(() => {
          if (!failed && receipt.n === latestReceipt.n) sign.onApplied(receipt, true)
        })
      }
      invokeBatchAndPrepare(runBatchAndPrepare, {
        lease,
        batch,
        deliveries,
        activeIngressContexts,
        settleApplied,
        syncWork,
        receipt,
        decryptItem: opts.decryptImpl,
        applyRemote: () => {
          opts.applyImpl?.()
        },
        onStop: () => sign.onStop(),
      })
      await clock.advance(opts.holdMs)
      return { receipt, batch, lease }
    }

    const decGate = deferred<any>()
    const origErr = console.error
    console.error = () => {}
    try {
      const b1 = await runOneBlind({
        decryptImpl: () => decGate.promise,
        applyImpl:
          tc.mode === 'decode-after-dismiss'
            ? undefined
            : () => {
                throw new Error('blind-apply-boom')
              },
        holdMs: SYNC_SIGN_ORDINARY_MS,
      })
      expect(sign.state()?.kind).toBe('unconfirmed')
      if (tc.mode === 'decode-after-dismiss') decGate.reject(new Error('corrupt-cipher'))
      else decGate.resolve({ hidden: false, text: 'hello' })
      await b1.batch.landed
      await b1.lease.done
      await clock.flushMicrotasks()
    } finally {
      console.error = origErr
    }

    expect(leaseOutcomes, 'lease policy unchanged: seals cleanly').toEqual([false])
    expect(sign.state()?.kind).toBe('failed')
    expect(sign.state()?.text).toBe('Couldn’t apply changes')

    if (tc.mode === 'throw-after-dismiss' || tc.mode === 'decode-after-dismiss') {
      // Dismiss red, then run a wake with NO newer items receipt
      sign.dismiss(sign.state()!)
      expect(sign.state()).toBeNull()
      history.length = 0

      const w1 = deferred<void>()
      sign.onWakeStart(w1.promise)
      w1.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(history.some(s => s?.kind === 'checked'), 'failed receipt must never certify green on wake without new evidence').toBe(false)
      expect(sign.state()?.kind, 'fresh wake without newer receipt must resurface failure instead of green or stranded wait').toBe('failed')
      expect(sign.state()?.text).toBe('Couldn’t apply changes')

      // Dismiss red, then deliver a genuinely successful newer receipt -> earns green
      sign.dismiss(sign.state()!)
      expect(sign.state()).toBeNull()
      const dec2 = deferred<any>()
      const b2 = await runOneBlind({ decryptImpl: () => dec2.promise, holdMs: SYNC_SIGN_ORDINARY_MS })
      expect(sign.state()?.kind).toBe('unconfirmed')
      dec2.resolve({ hidden: false, text: 'repaired' })
      await b2.batch.landed
      await b2.lease.done
      await clock.flushMicrotasks()
      expect(sign.state()?.kind, 'genuinely successful newer application earns green').toBe('checked')
    } else if (tc.mode === 'wake-under-red-dismiss-mid-wake') {
      // Wake starts under red, red is dismissed mid-wake, wake finishes with no newer receipt
      const w1 = deferred<void>()
      sign.onWakeStart(w1.promise)
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)

      sign.dismiss(sign.state()!)
      history.length = 0

      w1.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(history.some(s => s?.kind === 'checked'), 'wake begun under red must never certify green on failed receipt').toBe(false)
      expect(sign.state()?.kind, 'wake begun under red finishing without newer receipt must resurface red').toBe('failed')
      expect(sign.state()?.text).toBe('Couldn’t apply changes')

      // Dismiss red, then newer clean receipt earns green
      sign.dismiss(sign.state()!)
      const dec2 = deferred<any>()
      const b2 = await runOneBlind({ decryptImpl: () => dec2.promise, holdMs: SYNC_SIGN_ORDINARY_MS })
      dec2.resolve({ hidden: false, text: 'repaired' })
      await b2.batch.landed
      await b2.lease.done
      await clock.flushMicrotasks()
      expect(sign.state()?.kind).toBe('checked')
    } else {
      // Wake starts under red and finishes with no newer receipt BEFORE red is dismissed
      const w1 = deferred<void>()
      sign.onWakeStart(w1.promise)
      w1.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.secondary).toBeUndefined()

      // Dismissing red clears cleanly (not stuck red, not waiting, not green)
      history.length = 0
      sign.dismiss(sign.state()!)
      expect(sign.state(), 'dismissing red after finished wake with failed receipt stays quiet').toBeNull()
      expect(history.some(s => s?.kind === 'checked')).toBe(false)

      // Next fresh wake still without newer receipt resurfaces 'Couldn’t apply changes'
      const w2 = deferred<void>()
      sign.onWakeStart(w2.promise)
      w2.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.text).toBe('Couldn’t apply changes')
    }
  })
}

for (const tc of [
  {
    name: 'round 58 point 1 [blind-body-throw -> dismiss -> no further receipt -> wake resurfaces red -> repair v1 earns green]',
    failKind: 'throw' as const,
    between: 'none' as const,
  },
  {
    name: 'round 58 point 1 [blind-decode-skip -> dismiss -> no further receipt -> wake resurfaces red -> repair v1 earns green]',
    failKind: 'decode' as const,
    between: 'none' as const,
  },
  {
    name: 'round 58 point 1 [blind-body-throw -> dismiss -> cache+server metadata-only -> no green, wake resurfaces red -> repair v1 earns green]',
    failKind: 'throw' as const,
    between: 'metadata-only' as const,
  },
  {
    name: 'round 58 point 1 [blind-decode-skip -> dismiss -> cache+server metadata-only -> no green, wake resurfaces red -> repair v1 earns green]',
    failKind: 'decode' as const,
    between: 'metadata-only' as const,
  },
  {
    name: 'round 58 point 1 [blind-body-throw -> dismiss -> successful change to v2 only -> no green, wake resurfaces red -> repair v1 earns green]',
    failKind: 'throw' as const,
    between: 'v2-only' as const,
  },
  {
    name: 'round 58 point 1 [blind-decode-skip -> dismiss -> successful change to v2 only -> no green, wake resurfaces red -> repair v1 earns green]',
    failKind: 'decode' as const,
    between: 'v2-only' as const,
  },
  {
    name: 'round 58 point 1 [blind-body-throw -> dismiss -> corrupt removal of v1 clears v1 failure -> clean green ending]',
    failKind: 'throw' as const,
    between: 'corrupt-remove-v1' as const,
  },
  {
    name: 'round 58 point 1 [overlapping same-id O3: older r1 slow decrypt succeeds on v1 after newer r2 fast decrypt fails v1 -> older apply must NOT clear newer failure]',
    failKind: 'decode' as const,
    between: 'overlap-older-succeeds-after-newer-fails' as const,
  },
  {
    name: 'round 58 point 1 [overlapping same-id O4: r1 fails blind v1 while admitted h1 holds batch1.landed -> newer r2 repairs v1 before batch1.landed -> late batch1.landed must NOT publish stale failure]',
    failKind: 'throw' as const,
    between: 'overlap-newer-repairs-before-older-landed' as const,
  },
]) {
  test(tc.name, async () => {
    const runBatchAndPrepare = extractBatchAndPrepareRunner()
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const blindFailures = createBlindFailureTracker(() => syncWork.notifyChange())
    const ingress = createHiddenIngress()
    const allocator = createRecordAllocator({ onBlindError: () => {} })
    const activeIngressContexts = new Set<unknown>()
    const history: Array<SyncSignState | null> = []
    const leaseOutcomes: boolean[] = []
    let guardCalls = 0
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      blindFailures,
      ingress,
      onChange: next => history.push(next),
      onGuardCheck: () => {
        guardCalls++
      },
    })

    let latestReceipt = receiveSnapshot({ n: 0, current: false }, false)
    const rowState = createRouteRowFixture({
      initialRows: [
        { id: 'v1', text: 'initial-v1', time: 10 },
        { id: 'v2', text: 'initial-v2', time: 10 },
      ],
      initialReceipt: latestReceipt,
      blindFailures,
    })
    sign.onReceipt(latestReceipt)
    sign.onConfirmed()
    sign.onApplied(latestReceipt, true)
    history.length = 0
    guardCalls = 0

    const runMetadataReceipt = async (fromCache: boolean) => {
      const receipt = receiveSnapshot(latestReceipt, fromCache)
      latestReceipt = receipt
      rowState.setLatestReceipt(receipt)
      sign.onReceipt(receipt)
      if (!fromCache) {
        const lease = ingress.reserveAuthority(true)
        lease.seal()
        await lease.done
        if (receipt.n === latestReceipt.n) sign.onApplied(receipt, true)
      }
      return receipt
    }

    const startBlindBatch = (opts: {
      docId: string
      changeType?: 'added' | 'modified' | 'removed'
      decryptImpl: () => Promise<any>
      applyImpl?: () => void
      admittedSibling?: { id: string; apply: () => Promise<void> }
    }) => {
      const receipt = receiveSnapshot(latestReceipt, false)
      latestReceipt = receipt
      rowState.setLatestReceipt(receipt)
      sign.onReceipt(receipt)
      const lease = ingress.reserveAuthority(true)
      const admitted = opts.admittedSibling
      const reqs = admitted
        ? [
            { kind: 'blind' as const, id: opts.docId },
            { kind: 'admitted' as const, id: admitted.id, handle: ingress.open(admitted.id, 'hc') },
          ]
        : [{ kind: 'blind' as const, id: opts.docId }]
      const batch = allocator.allocate(reqs, () => lease.revoke())
      const deliveries = admitted
        ? [
            {
              change: {
                type: opts.changeType ?? 'modified',
                doc: {
                  id: opts.docId,
                  data: () => ({ hidden: false, cipher: `c-${opts.docId}` }),
                  metadata: { fromCache: false, hasPendingWrites: false },
                },
              },
              record: batch.records[0],
            },
            {
              change: {
                type: 'modified' as const,
                doc: {
                  id: admitted.id,
                  data: () => ({ hidden: true, cipher: `c-${admitted.id}` }),
                  metadata: { fromCache: false, hasPendingWrites: false },
                },
              },
              record: batch.records[1],
            },
          ]
        : [
            {
              change: {
                type: opts.changeType ?? 'modified',
                doc: {
                  id: opts.docId,
                  data: () => ({ hidden: false, cipher: `c-${opts.docId}` }),
                  metadata: { fromCache: false, hasPendingWrites: false },
                },
              },
              record: batch.records[0],
            },
          ]
      const settleApplied = ({ failed }: { failed: boolean }) => {
        leaseOutcomes.push(failed)
        if (failed) lease.fail()
        else lease.seal()
        void lease.done.then(() => {
          if (!failed && receipt.n === latestReceipt.n) sign.onApplied(receipt, true)
        })
      }
      invokeBatchAndPrepare(runBatchAndPrepare, {
        lease,
        batch,
        deliveries,
        activeIngressContexts,
        settleApplied,
        syncWork,
        blindFailures,
        receipt,
        decryptItem: (data: { hidden?: boolean }) =>
          data?.hidden ? Promise.resolve({ hidden: true, text: 'hidden-body' }) : opts.decryptImpl(),
        applyRemote: (change, doc, savedItem) => {
          opts.applyImpl?.()
          rowState.applyRemoteChange(change, doc, savedItem)
        },
        scheduleAdmitted: opts.admittedSibling
          ? () => {
              const rec = batch.records[1]
              if (rec.kind === 'admitted') rec.schedule(opts.admittedSibling!.apply)
              return Promise.resolve()
            }
          : undefined,
        items: rowState.getItems(),
        indexFromId: rowState.getIndexFromId(),
        tempIdFromSavedId: rowState.tempIdFromSavedId,
        onStop: () => sign.onStop(),
      })
      return { receipt, batch, lease }
    }

    const origErr = console.error
    console.error = () => {}
    try {
      if (tc.between === 'overlap-older-succeeds-after-newer-fails') {
        // r1 (older) decrypt is slow and succeeds on v1; r2 (newer) decrypt rejects FIRST on v1
        const dec1 = deferred<any>()
        const dec2 = deferred<any>()
        const b1 = startBlindBatch({ docId: 'v1', decryptImpl: () => dec1.promise })
        const b2 = startBlindBatch({ docId: 'v1', decryptImpl: () => dec2.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        expect(sign.state()?.kind).toBe('unconfirmed')

        // Newer r2 fails decode first; older r1 then decrypts and applies successfully on v1
        dec2.reject(new Error('newer-r2-corrupt'))
        await clock.flushMicrotasks()
        dec1.resolve({ hidden: false, text: 'older-v1' })
        await b1.batch.landed
        await b2.batch.landed
        await b2.lease.done
        await clock.flushMicrotasks()

        expect(rowState.findItem('v1')?.savedText).toBe('older-v1')
        expect(blindFailures.hasAny(), 'newer r2 failure remains in debt').toBe(true)
        expect(sign.state()?.kind, 'newer failure must surface red despite older apply').toBe('failed')
        expect(sign.state()?.text).toBe('Couldn’t apply changes')

        // Dismiss red, deliver metadata-only receipt, then wake: older r1 must NOT have cleared newer r2 failure
        sign.dismiss(sign.state()!)
        history.length = 0
        await runMetadataReceipt(false)
        const w = deferred<void>()
        sign.onWakeStart(w.promise)
        w.resolve()
        await clock.flushMicrotasks()
        sign.onSnapshotsInSync()
        expect(history.some(s => s?.kind === 'checked'), 'older r1 completion must not clear newer r2 failure').toBe(false)
        expect(sign.state()?.kind).toBe('failed')
        expect(sign.state()?.text).toBe('Couldn’t apply changes')
        return
      }

      if (tc.between === 'overlap-newer-repairs-before-older-landed') {
        // r1 has failing blind v1 + slow admitted sibling h1 holding batch1.landed; r2 repairs v1 BEFORE h1 settles
        const h1Gate = deferred<void>()
        const b1 = startBlindBatch({
          docId: 'v1',
          decryptImpl: () => Promise.resolve({ hidden: false, text: 'bad-v1' }),
          applyImpl: () => {
            throw new Error('r1-v1-boom')
          },
          admittedSibling: { id: 'h1', apply: () => h1Gate.promise },
        })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        expect(sign.state()?.kind).toBe('unconfirmed')

        // r2 arrives and repairs v1 on the blind lane while batch1.landed is still waiting on h1
        const b2 = startBlindBatch({
          docId: 'v1',
          decryptImpl: () => Promise.resolve({ hidden: false, text: 'good-v1' }),
        })
        await b2.batch.landed
        expect(rowState.findItem('v1')?.savedText).toBe('good-v1')
        expect(blindFailures.hasAny(), 'r2 repair cleared r1 failure').toBe(false)
        expect(history.some(s => s?.kind === 'failed'), 'no red while batch1 has not landed').toBe(false)

        // Now h1 succeeds and late batch1.landed resolves -> must NOT publish stale failure for already-repaired v1
        h1Gate.resolve()
        await b1.batch.landed
        await b1.lease.done
        await b2.lease.done
        await clock.flushMicrotasks()
        expect(history.some(s => s?.kind === 'failed'), 'late batch1.landed must not publish stale failure after r2 repaired v1').toBe(false)
        expect(sign.state()?.kind, 'repaired v1 + settled h1 must end green').toBe('checked')
        return
      }

      // Standard table cases: fail v1 after 600 ms visible wait, let blind lease seal, dismiss red
      const dec1 = deferred<any>()
      const b1 = startBlindBatch({
        docId: 'v1',
        decryptImpl: () => dec1.promise,
        applyImpl:
          tc.failKind === 'throw'
            ? () => {
                throw new Error('blind-v1-boom')
              }
            : undefined,
      })
      await clock.advance(SYNC_SIGN_ORDINARY_MS)
      expect(sign.state()?.kind).toBe('unconfirmed')
      if (tc.failKind === 'decode') dec1.reject(new Error('corrupt-v1'))
      else dec1.resolve({ hidden: false, text: 'bad-v1' })
      await b1.batch.landed
      await b1.lease.done
      await clock.flushMicrotasks()
      expect(leaseOutcomes).toEqual([false])
      expect(rowState.findItem('v1')?.savedText).toBe('initial-v1')
      expect(blindFailures.hasAny()).toBe(true)
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.text).toBe('Couldn’t apply changes')

      sign.dismiss(sign.state()!)
      expect(sign.state()).toBeNull()
      history.length = 0

      if (tc.between === 'corrupt-remove-v1') {
        const bRem = startBlindBatch({
          docId: 'v1',
          changeType: 'removed',
          decryptImpl: () => Promise.reject(new Error('corrupt-removed-v1')),
        })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        await bRem.batch.landed
        await bRem.lease.done
        await clock.flushMicrotasks()
        expect(rowState.getIndexFromId().has('v1'), 'corrupt removal spliced v1 from index').toBe(false)
        expect(blindFailures.hasAny()).toBe(false)
        expect(sign.state()?.kind, 'corrupt removal of v1 clears v1 failure and ends green').toBe('checked')
        return
      }

      if (tc.between === 'metadata-only') {
        await runMetadataReceipt(true)
        await runMetadataReceipt(false)
        expect(rowState.findItem('v1')?.savedText).toBe('initial-v1')
        expect(blindFailures.hasAny()).toBe(true)
      } else if (tc.between === 'v2-only') {
        const bV2 = startBlindBatch({
          docId: 'v2',
          decryptImpl: () => Promise.resolve({ hidden: false, text: 'other-v2' }),
        })
        await bV2.batch.landed
        await bV2.lease.done
        await clock.flushMicrotasks()
        expect(rowState.findItem('v2')?.savedText).toBe('other-v2')
        expect(rowState.findItem('v1')?.savedText).toBe('initial-v1')
        expect(blindFailures.hasAny()).toBe(true)
      }
      expect(history.some(s => s?.kind === 'checked'), `${tc.between}: no intermediate green before v1 is repaired`).toBe(false)

      // Fresh wake without repairing v1 must resurface red (never green!)
      const wUnrepaired = deferred<void>()
      sign.onWakeStart(wUnrepaired.promise)
      wUnrepaired.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(history.some(s => s?.kind === 'checked'), `${tc.between}: wake must never certify green while v1 is unrepaired`).toBe(false)
      expect(sign.state()?.kind, `${tc.between}: wake while v1 is unrepaired must resurface red`).toBe('failed')
      expect(sign.state()?.text).toBe('Couldn’t apply changes')

      // Dismiss red, then repair v1 cleanly -> ends green
      sign.dismiss(sign.state()!)
      expect(sign.state()).toBeNull()
      const decRepair = deferred<any>()
      const bRepair = startBlindBatch({ docId: 'v1', decryptImpl: () => decRepair.promise })
      await clock.advance(SYNC_SIGN_ORDINARY_MS)
      expect(sign.state()?.kind).toBe('unconfirmed')
      decRepair.resolve({ hidden: false, text: 'repaired-v1' })
      await bRepair.batch.landed
      await bRepair.lease.done
      await clock.flushMicrotasks()
      expect(rowState.findItem('v1')?.savedText).toBe('repaired-v1')
      expect(blindFailures.hasAny()).toBe(false)
      expect(guardCalls).toBeGreaterThan(0)
      expect(sign.state()?.kind, `${tc.between}: repairing v1 earns green`).toBe('checked')
    } finally {
      console.error = origErr
    }
  })
}

for (const tc of [
  {
    name: 'round 59 point 1 [missing-row modified: failed blind added for absent v1 -> dismiss -> valid modified for still-absent v1 stays red with v1 absent and debt present -> valid added installs v1 and earns green]',
    mode: 'missing-row-modified' as const,
  },
  {
    name: 'round 59 point 1 [existing-row modified control: failed blind modified for present v1 -> dismiss -> valid modified updates v1 text, clears debt, and earns green]',
    mode: 'existing-row-modified' as const,
  },
  {
    name: 'round 59 point 1 [absent-row removal control: failed blind added for absent v1 -> dismiss -> valid removed for absent v1 clears debt and earns green]',
    mode: 'absent-row-removed' as const,
  },
  {
    name: 'round 59 point 1 [older deferred read: reconcileDeferredRemoteChange started at r1 held in decrypt -> newer blind modified decode fails at r2 -> dismiss -> older decrypt applies earlier text -> debt stays present, metadata+wake stays red]',
    mode: 'older-deferred-read' as const,
  },
  {
    name: 'round 59 point 1 [fresh deferred read control: newer blind modified decode fails at r2 -> dismiss -> reconcileDeferredRemoteChange started at r2 applies fresh server text, clears deferral and debt -> metadata+wake earns green]',
    mode: 'fresh-deferred-read' as const,
  },
]) {
  test(tc.name, async () => {
    const runBatchAndPrepare = extractBatchAndPrepareRunner()
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const blindFailures = createBlindFailureTracker(() => syncWork.notifyChange())
    const ingress = createHiddenIngress()
    const allocator = createRecordAllocator({ onBlindError: () => {} })
    const activeIngressContexts = new Set<unknown>()
    const history: Array<SyncSignState | null> = []
    const leaseOutcomes: boolean[] = []
    let guardCalls = 0
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      blindFailures,
      ingress,
      onChange: next => history.push(next),
      onGuardCheck: () => {
        guardCalls++
      },
    })

    let latestReceipt = receiveSnapshot({ n: 0, current: false }, false)
    const initialRows =
      tc.mode === 'missing-row-modified' || tc.mode === 'absent-row-removed'
        ? []
        : [{ id: 'v1', text: 'initial-v1', time: 10 }]
    let deferredReadImpl: (id: string) => Promise<{ exists: () => boolean; data: () => any }> = () =>
      Promise.resolve({ exists: () => false, data: () => undefined })
    let deferredDecryptImpl: (data: any) => Promise<any> = data => Promise.resolve(data)
    const rowState = createRouteRowFixture({
      initialRows,
      initialReceipt: latestReceipt,
      blindFailures,
      readDocFromServer: id => deferredReadImpl(id),
      decryptDeferred: data => deferredDecryptImpl(data),
    })

    sign.onReceipt(latestReceipt)
    sign.onConfirmed()
    sign.onApplied(latestReceipt, true)
    history.length = 0
    guardCalls = 0

    const runMetadataReceipt = async (fromCache: boolean) => {
      const receipt = receiveSnapshot(latestReceipt, fromCache)
      latestReceipt = receipt
      rowState.setLatestReceipt(receipt)
      sign.onReceipt(receipt)
      if (!fromCache) {
        const lease = ingress.reserveAuthority(true)
        lease.seal()
        await lease.done
        if (receipt.n === latestReceipt.n) sign.onApplied(receipt, true)
      }
      return receipt
    }

    const runBlind = async (opts: {
      docId: string
      changeType: 'added' | 'modified' | 'removed'
      decryptImpl: () => Promise<any>
      holdMs?: number
    }) => {
      const receipt = receiveSnapshot(latestReceipt, false)
      latestReceipt = receipt
      rowState.setLatestReceipt(receipt)
      sign.onReceipt(receipt)
      const lease = ingress.reserveAuthority(true)
      const batch = allocator.allocate([{ kind: 'blind' as const, id: opts.docId }], () => lease.revoke())
      const deliveries = [
        {
          change: {
            type: opts.changeType,
            doc: {
              id: opts.docId,
              data: () => ({ hidden: false, cipher: `c-${opts.docId}` }),
              metadata: { fromCache: false, hasPendingWrites: false },
            },
          },
          record: batch.records[0],
        },
      ]
      const settleApplied = ({ failed }: { failed: boolean }) => {
        leaseOutcomes.push(failed)
        if (failed) lease.fail()
        else lease.seal()
        void lease.done.then(() => {
          if (!failed && receipt.n === latestReceipt.n) sign.onApplied(receipt, true)
        })
      }
      invokeBatchAndPrepare(runBatchAndPrepare, {
        lease,
        batch,
        deliveries,
        activeIngressContexts,
        settleApplied,
        syncWork,
        blindFailures,
        receipt,
        decryptItem: () => opts.decryptImpl(),
        applyRemote: (change, doc, savedItem) => rowState.applyRemoteChange(change, doc, savedItem),
        items: rowState.getItems(),
        indexFromId: rowState.getIndexFromId(),
        tempIdFromSavedId: rowState.tempIdFromSavedId,
        onStop: () => sign.onStop(),
      })
      if (opts.holdMs) await clock.advance(opts.holdMs)
      await batch.landed
      await lease.done
      await clock.flushMicrotasks()
      return receipt
    }

    const runCleanWake = async () => {
      const w = deferred<void>()
      sign.onWakeStart(w.promise)
      w.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
    }

    const origErr = console.error
    console.error = () => {}
    try {
      if (tc.mode === 'missing-row-modified') {
        // 1. Blind added for absent v1 fails decode -> red, v1 absent, debt present
        const dec1 = deferred<any>()
        const p1 = runBlind({ docId: 'v1', changeType: 'added', decryptImpl: () => dec1.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        expect(sign.state()?.kind).toBe('unconfirmed')
        dec1.reject(new Error('corrupt-added-v1'))
        await p1
        expect(rowState.getIndexFromId().has('v1')).toBe(false)
        expect(rowState.getItems()).toEqual([])
        expect(blindFailures.hasAny()).toBe(true)
        expect(sign.state()?.kind).toBe('failed')
        expect(sign.state()?.text).toBe('Couldn’t apply changes')

        // 2. Dismiss red, then deliver valid modified for still-absent v1 -> reducer returns early, v1 stays absent, debt MUST remain
        sign.dismiss(sign.state()!)
        history.length = 0
        await runBlind({
          docId: 'v1',
          changeType: 'modified',
          decryptImpl: () => Promise.resolve({ hidden: false, text: 'mod-on-missing', time: 20, attr: {} }),
        })
        expect(rowState.getIndexFromId().has('v1'), 'modified on absent row installs nothing').toBe(false)
        expect(rowState.getItems()).toEqual([])
        expect(blindFailures.hasAny(), 'missing-row modified must preserve blind failure debt').toBe(true)
        expect(history.some(s => s?.kind === 'checked'), 'no green after missing-row modified').toBe(false)

        // 3. Fresh wake must resurface red (never green)
        await runCleanWake()
        expect(history.some(s => s?.kind === 'checked'), 'wake with missing v1 must not go green').toBe(false)
        expect(sign.state()?.kind, 'wake resurfaces red while v1 is still missing').toBe('failed')
        expect(sign.state()?.text).toBe('Couldn’t apply changes')

        // 4. Dismiss red, then valid added installs v1, clears debt, and earns green
        sign.dismiss(sign.state()!)
        const decAdd = deferred<any>()
        const pAdd = runBlind({ docId: 'v1', changeType: 'added', decryptImpl: () => decAdd.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        decAdd.resolve({ hidden: false, text: 'installed-v1', time: 30, attr: {} })
        await pAdd
        expect(rowState.getIndexFromId().has('v1')).toBe(true)
        expect(rowState.findItem('v1')?.savedText).toBe('installed-v1')
        expect(blindFailures.hasAny()).toBe(false)
        expect(sign.state()?.kind, 'valid added installs row and ends green').toBe('checked')
        return
      }

      if (tc.mode === 'existing-row-modified') {
        const dec1 = deferred<any>()
        const p1 = runBlind({ docId: 'v1', changeType: 'modified', decryptImpl: () => dec1.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        dec1.reject(new Error('corrupt-mod-v1'))
        await p1
        expect(rowState.findItem('v1')?.savedText).toBe('initial-v1')
        expect(blindFailures.hasAny()).toBe(true)
        expect(sign.state()?.kind).toBe('failed')

        sign.dismiss(sign.state()!)
        const dec2 = deferred<any>()
        const p2 = runBlind({ docId: 'v1', changeType: 'modified', decryptImpl: () => dec2.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        dec2.resolve({ hidden: false, text: 'updated-existing-v1', time: 20, attr: {} })
        await p2
        expect(rowState.findItem('v1')?.savedText).toBe('updated-existing-v1')
        expect(blindFailures.hasAny()).toBe(false)
        expect(guardCalls).toBeGreaterThan(0)
        expect(sign.state()?.kind, 'valid modified on present row clears debt and ends green').toBe('checked')
        return
      }

      if (tc.mode === 'absent-row-removed') {
        const dec1 = deferred<any>()
        const p1 = runBlind({ docId: 'v1', changeType: 'added', decryptImpl: () => dec1.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        dec1.reject(new Error('corrupt-added-v1'))
        await p1
        expect(rowState.getIndexFromId().has('v1')).toBe(false)
        expect(blindFailures.hasAny()).toBe(true)
        expect(sign.state()?.kind).toBe('failed')

        sign.dismiss(sign.state()!)
        const decRem = deferred<any>()
        const pRem = runBlind({ docId: 'v1', changeType: 'removed', decryptImpl: () => decRem.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        decRem.resolve({ hidden: false, text: '' })
        await pRem
        expect(rowState.getIndexFromId().has('v1')).toBe(false)
        expect(blindFailures.hasAny(), 'genuine removal clears debt even when row is already absent').toBe(false)
        expect(sign.state()?.kind).toBe('checked')
        return
      }

      if (tc.mode === 'older-deferred-read') {
        // Start deferred reconciliation at receipt 1, read server-old, hold decrypt
        const v1 = rowState.findItem('v1')!
        rowState.deferredRemoteChanges.set('v1', 1)
        const oldDecGate = deferred<any>()
        deferredReadImpl = async () => ({ exists: () => true, data: () => ({ hidden: false, cipher: 'old-server' }) })
        deferredDecryptImpl = () => oldDecGate.promise
        const recPromise = rowState.reconcileDeferredRemoteChange(v1, 1)
        await clock.flushMicrotasks()

        // Newer receipt 2 fails blind modified decode for v1 -> red, debt at receipt 2
        const dec2 = deferred<any>()
        const p2 = runBlind({ docId: 'v1', changeType: 'modified', decryptImpl: () => dec2.promise })
        await clock.advance(SYNC_SIGN_ORDINARY_MS)
        dec2.reject(new Error('newer-r2-corrupt-v1'))
        await p2
        expect(blindFailures.hasAny()).toBe(true)
        expect(sign.state()?.kind).toBe('failed')
        expect(sign.state()?.text).toBe('Couldn’t apply changes')

        // Dismiss red, then finish the OLDER decrypt (from read started at r1 < r2)
        sign.dismiss(sign.state()!)
        history.length = 0
        oldDecGate.resolve({ hidden: false, text: 'server-old', time: 15, attr: {} })
        expect(await recPromise).toBe(true)
        await clock.flushMicrotasks()
        expect(rowState.findItem('v1')?.savedText, 'older deferred read installed earlier server value').toBe('server-old')
        expect(rowState.deferredRemoteChanges.has('v1'), 'deferral marker cleared by older read').toBe(false)
        expect(blindFailures.hasAny(), 'older deferred read started before r2 must NOT clear r2 blind failure').toBe(true)

        // Deliver clean metadata and complete a wake -> must stay red, never green
        await runMetadataReceipt(false)
        await runCleanWake()
        expect(history.some(s => s?.kind === 'checked'), 'older deferred read must not certify green').toBe(false)
        expect(sign.state()?.kind, 'wake resurfaces red after older deferred read').toBe('failed')
        expect(sign.state()?.text).toBe('Couldn’t apply changes')
        return
      }

      // fresh-deferred-read control: blind failure at r2, dismiss, then deferred read begun at r2 repairs row and clears debt
      const v1 = rowState.findItem('v1')!
      rowState.deferredRemoteChanges.set('v1', 1)
      const dec2 = deferred<any>()
      const p2 = runBlind({ docId: 'v1', changeType: 'modified', decryptImpl: () => dec2.promise })
      await clock.advance(SYNC_SIGN_ORDINARY_MS)
      dec2.reject(new Error('r2-corrupt-v1'))
      await p2
      expect(blindFailures.hasAny()).toBe(true)
      expect(sign.state()?.kind).toBe('failed')

      sign.dismiss(sign.state()!)
      history.length = 0
      deferredReadImpl = async () => ({ exists: () => true, data: () => ({ hidden: false, cipher: 'fresh-server' }) })
      deferredDecryptImpl = async () => ({ hidden: false, text: 'server-fresh', time: 25, attr: {} })
      expect(await rowState.reconcileDeferredRemoteChange(v1, 1)).toBe(true)
      await clock.flushMicrotasks()
      expect(rowState.findItem('v1')?.savedText).toBe('server-fresh')
      expect(rowState.deferredRemoteChanges.has('v1')).toBe(false)
      expect(blindFailures.hasAny(), 'fresh deferred read started at/after r2 clears r2 failure').toBe(false)

      await runMetadataReceipt(false)
      await runCleanWake()
      expect(sign.state()?.kind, 'fresh deferred read control earns green').toBe('checked')
    } finally {
      console.error = origErr
    }
  })
}


test('route IME composition-end flush and generation-scoped profile reads (old account, current resolve, and current refusal)', async () => {
  // 1. Remote edit B arrives during IME composition on text A: wake finishes with brief neutral unsaved result (no ticking hang),
  //    ending composition flushes B cleanly with zero late green, and shared flushPendingRemoteToOpenEditor does NOT notify syncWork.
  {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const item: any = {
      id: 'i-ime',
      editing: true,
      composing: true,
      text: 'A',
      savedText: 'A',
      editorText: 'A',
      pendingRemoteBase: null,
      remoteConflict: false,
    }
    const items = [item]
    const indexFromId = new Map<string, number>([['i-ime', 0]])
    const unsaved = (it: any) => it.text !== it.savedText || (it.editing && it.editorText !== it.savedText)
    const sign = createRouteSyncSign({ clock, syncWork, items, unsaved, onChange: s => history.push(s) })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    let workNotices = 0
    const origNotify = syncWork.notifyChange
    const trackedWork: SyncWorkTracker = {
      ...syncWork,
      notifyChange: () => {
        workNotices++
        origNotify()
      },
    }

    const fns = extractCompositionFlushFactory()(
      items,
      indexFromId,
      () => null,
      decideRemoteEditorUpdate,
      (s: string) => s.replace(/\u200B/g, ''),
      (s: string) => s,
      (it: any, next: string) => {
        it.editorText = next
      },
      { onBlockerStateChange: () => {} },
      unsaved,
      trackedWork,
      sign,
    )

    item.text = 'B'
    item.savedText = 'B'
    fns.applyRemoteToOpenEditor(item, 'A')
    expect(item.pendingRemoteBase).toBe('A')
    expect(unsaved(item)).toBe(true)

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()?.kind).toBe('unsaved')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
    expect(sign.state()?.elapsed).toBe('')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()

    fns.onItemCompositionChange('i-ime', false, 'A')
    expect(item.editorText).toBe('B')
    expect(unsaved(item)).toBe(false)
    expect(sign.state(), 'composition-end flush cleaning editor must not earn late green').toBeNull()
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)

    item.text = 'C'
    item.savedText = 'C'
    item.editorText = 'B'
    item.pendingRemoteBase = 'B'
    const noticesBefore = workNotices
    fns.flushPendingRemoteToOpenEditor(item)
    expect(item.editorText).toBe('C')
    expect(workNotices, 'shared flushPendingRemoteToOpenEditor must not announce mid-save').toBe(noticesBefore)
  }

  // 2. Old account profile read never blocks reused sign after reset; current account profile read blocks while in flight and yields green on both resolve and refusal
  {
    const clock = createClock()
    const history: Array<SyncSignState | null> = []
    const syncWork = createSyncWorkTracker()
    let pushProfileReadsInFlight = 0
    let rawServerOps = 0
    const oldRead = deferred<void>()
    const curReads = { resolve: deferred<void>(), refuse: deferred<void>() }
    const getDocFromServer = wrapServerOp(
      (which: 'old' | 'resolve' | 'refuse') => (which === 'old' ? oldRead.promise : curReads[which].promise),
      {
        onEnter: () => rawServerOps++,
        onExit: () => rawServerOps--,
        tracker: syncWork,
      },
    )
    const readProfile = async (which: 'old' | 'resolve' | 'refuse') => {
      pushProfileReadsInFlight++
      try {
        await getDocFromServer(which)
      } finally {
        pushProfileReadsInFlight--
      }
    }

    const routeSign = createRouteSyncSign({
      clock,
      syncWork,
      pushProfileReadsInFlight: 1,
      onChange: next => history.push(next),
    })

    const oldP = readProfile('old')
    expect(pushProfileReadsInFlight).toBe(1)
    expect(syncWork.rawOpsCount()).toBe(1)

    syncWork.reset()
    routeSign.onAccountChange()
    expect(syncWork.rawOpsCount()).toBe(0)

    const rB = receiveSnapshot({ n: 1, current: true }, false)
    routeSign.onReceipt(rB)
    routeSign.onConfirmed()
    routeSign.onApplied(rB, true)
    const wB = deferred<void>()
    routeSign.onWakeStart(wB.promise)
    wB.resolve()
    await clock.flushMicrotasks()
    routeSign.onSnapshotsInSync()
    expect(routeSign.state()?.kind, 'stale old-account profile read must not block new account').toBe('checked')

    oldRead.resolve()
    await oldP
    expect(pushProfileReadsInFlight).toBe(0)

    for (const outcome of ['resolve', 'refuse'] as const) {
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      history.length = 0
      const p = readProfile(outcome).catch(() => {})
      expect(syncWork.rawOpsCount()).toBe(1)
      const w = deferred<void>()
      routeSign.onWakeStart(w.promise)
      w.resolve()
      await clock.flushMicrotasks()
      routeSign.onSnapshotsInSync()
      await clock.advance(SYNC_SIGN_DELAY_MS)
      expect(routeSign.state()?.kind, `${outcome}: current profile read blocks while in flight`).toBe('checking')
      if (outcome === 'resolve') curReads.resolve.resolve()
      else curReads.refuse.reject(Object.assign(new Error('profile-read-refused'), { code: 'permission-denied' }))
      await p
      await clock.flushMicrotasks()
      expect(rawServerOps).toBe(0)
      expect(history.some(s => s?.kind === 'failed'), `${outcome}: refused auxiliary read never earns red`).toBe(false)
      expect(routeSign.state()?.kind, `${outcome}: clean notebook ends green`).toBe('checked')
    }
  }
})

test('route IME composition-end no-base: invalidates live green only when dirty, stays cheap while idle, and keeps stale teardown value out of editorText', async () => {
  const clock = createClock()
  const syncWork = createSyncWorkTracker()
  let itemComparisons = 0
  const item: any = {
    id: 'i-ime',
    editing: true,
    composing: true,
    text: 'A',
    savedText: 'A',
    editorText: 'A',
    pendingRemoteBase: null,
    remoteConflict: false,
    editable: true,
    shared: null,
    attr: { editable: true },
    savedAttr: { editable: true },
  }
  const items = [item]
  const indexFromId = new Map<string, number>([['i-ime', 0]])
  const deepEq = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const unsaved = (it: any) => {
    itemComparisons++
    return (
      it.text !== it.savedText ||
      (it.editing && it.editorText != null && removeZWSP(it.editorText) !== removeZWSP(it.text)) ||
      hasChangedAttrs(it, { readonly: false, fixed: false, equal: deepEq })
    )
  }
  const sign = createRouteSyncSign({ clock, syncWork, items, unsaved })
  const r0 = receiveSnapshot({ n: 0, current: false }, false)
  sign.onReceipt(r0)
  sign.onConfirmed()
  sign.onApplied(r0, true)

  const fns = extractCompositionFlushFactory()(
    items,
    indexFromId,
    () => null,
    decideRemoteEditorUpdate,
    removeZWSP,
    insertZWSP,
    (it: any, next: string) => {
      it.editorText = next
    },
    { onBlockerStateChange: () => {} },
    unsaved,
    syncWork,
    sign,
  )

  // Idle composition end: zero item comparisons, does not overwrite bound editorText
  item.editorText = 'A draft'
  itemComparisons = 0
  fns.onItemCompositionChange('i-ime', false, 'A')
  expect(item.composing).toBe(false)
  expect(item.editorText, 'no-base composition end must not copy stale value over bound editorText').toBe('A draft')
  expect(itemComparisons, 'idle composition end performs zero item comparisons').toBe(0)

  // Earn live green while clean, then clean composition end keeps green; dirty composition end invalidates green in 1 comparison
  item.editorText = 'A'
  const w = deferred<void>()
  sign.onWakeStart(w.promise)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()?.kind).toBe('checked')

  itemComparisons = 0
  item.composing = true
  fns.onItemCompositionChange('i-ime', false, 'A')
  expect(itemComparisons).toBe(1)
  expect(sign.state()?.kind, 'clean composition end keeps live green').toBe('checked')

  itemComparisons = 0
  item.composing = true
  item.editorText = 'A composed'
  fns.onItemCompositionChange('i-ime', false, 'A composed')
  expect(itemComparisons, 'dirty composition end checks only changed item').toBe(1)
  expect(sign.state(), 'dirty composition end invalidates live green immediately').toBeNull()
})

for (const n of [50, 100, 200] as const) {
  test(`round 59 point 3 [idle enqueue and drain of ${n} hidden stores: zero sign activity queries and separated gate counts]`, async () => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const ingress = createHiddenIngress()
    const index: HiddenIndex = { byId: new Map(), byName: new Map(), quarantined: new Set() }
    const gates: Array<ReturnType<typeof deferred<void>>> = []
    let gateCalls = 0
    let guardCalls = 0
    let signActivityQueries = 0
    let idSeq = 1
    let settledCount = 0

    const hp = createHiddenPersistence({
      index: () => index,
      encryptState: async data => ({ ...data, cipher: `enc:${JSON.stringify(data)}` }),
      acquireSecret: async () => {},
      updateDoc: async () => {
        const g = deferred<void>()
        gates.push(g)
        await g.promise
      },
      createDoc: async () => {},
      newDocId: () => `doc_${idSeq++}`,
      newTempId: () => `tmp_${idSeq++}`,
      gate: () => {
        gateCalls++
        return ingress.gate()
      },
      receiptFrontier: id => ingress.receiptFrontier(id),
      whenActionable: () => ingress.whenActionable(),
      whenWritable: () => ingress.whenWritable(),
      fillDefaults: () => {},
      syncOwner: () => undefined,
      reconcileOwner: () => {},
      notifyFailure: () => {},
      armEcho: (id, cipher) => ingress.armEcho(id, cipher),
      invalidateAuthority: () => ingress.invalidateAuthority(),
      registerTargetRow: (wrapper, merge) => {
        registerHidden(index, wrapper, merge)
        return undefined
      },
      readonly: () => false,
      confirmsUpdates: false,
      confirmTarget: async (_name, hooks) => hooks.commit(new Map(), hooks.captureReadMarker()),
      onSyncState: event => {
        if (event === 'settled') settledCount++
        syncWork.notifyChange()
      },
    })

    const sign = createRouteSyncSign({
      clock,
      syncWork,
      ingress,
      hiddenPersistence: hp,
      onGuardCheck: () => {
        guardCalls++
      },
      onActivityCheck: () => {
        signActivityQueries++
      },
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Setup first: populate all N ingress cells and register all N stores before any save
    const storeNames: string[] = []
    for (let i = 0; i < n; i++) {
      const id = `cell-${i}`
      const name = `global_store_${i}`
      const h = ingress.open(id, `init-${i}`)
      h.ready(async () => {})
      await h.done
      registerHidden(index, { id, name, item: { v: 0 } }, () => {})
      storeNames.push(name)
    }

    // Phase 1 (synchronous enqueue without yielding): idle sign must make zero activity/guard queries
    gateCalls = 0
    guardCalls = 0
    signActivityQueries = 0
    for (const name of storeNames) {
      hp.save(name, { v: 1 })
    }
    const enqueueGateCalls = gateCalls
    const enqueueGuardCalls = guardCalls
    const enqueueSignActivityQueries = signActivityQueries
    expect(enqueueSignActivityQueries, `${n}-store idle enqueue must make zero sign activity queries`).toBe(0)
    expect(enqueueGateCalls, `${n}-store idle enqueue gate calls come only from the writer (${n}), not the idle sign`).toBe(n)
    expect(enqueueGuardCalls, `${n}-store idle enqueue must make zero item guard calls`).toBe(0)

    await clock.flushMicrotasks()
    await clock.flushMicrotasks()
    expect(gates.length, `${n} writes issued`).toBe(n)

    // Phase 2 (drain): reset counts, then release all N writes together while sign is idle
    gateCalls = 0
    guardCalls = 0
    signActivityQueries = 0
    for (const g of gates) g.resolve()
    await clock.flushMicrotasks()
    await clock.flushMicrotasks()
    await clock.flushMicrotasks()

    expect(hp.owesAppState()).toBe(false)
    expect(settledCount).toBe(1)
    expect(signActivityQueries, `${n}-write idle drain must make zero sign activity queries`).toBe(0)
    expect(guardCalls, 'idle sign runs zero item guards during drain').toBe(0)
    expect(gateCalls, `${n}-write drain must make zero gate calls`).toBe(0)
  })
}

test('route scan counts: 100/200 deferred markers and 100 unchanged editable writes', async () => {
  const makeEditableObj = extractSetEditableFactory()

  const runDeferredBurst = async (count: number) => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const deferrals = new Map<string, number>()
    let equalCalls = 0
    let guardCalls = 0
    const items = Array.from({ length: count }, (_, i) => ({
      id: `item-${i}`,
      savedId: `item-${i}`,
      text: `body-${i}`,
      savedText: `body-${i}`,
      editing: false,
      editorText: null as string | null,
      editable: true,
      shared: null,
      attr: { editable: true },
      savedAttr: { editable: true },
    }))
    for (let i = 0; i < count; i++) deferrals.set(`item-${i}`, 1)
    const unsaved = (it: (typeof items)[number]) =>
      it.text !== it.savedText ||
      hasChangedAttrs(it, {
        readonly: false,
        fixed: false,
        equal: (a, b) => {
          equalCalls++
          return a === b
        },
      })
    const scheduler = createDeferredReconcileScheduler({
      deferrals,
      findItem: () => null,
      hasLocalIntent: () => false,
      reconcile: async () => true,
      tracker: syncWork,
      setTimer: clock.setTimer,
    })
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      deferrals,
      deferredReconciler: scheduler,
      items,
      unsaved,
      onGuardCheck: () => {
        guardCalls++
      },
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expect(sign.state()?.kind).toBe('checking')

    equalCalls = 0
    guardCalls = 0
    for (let i = 0; i < count; i++) scheduler.clearMarker(`item-${i}`)
    expect(sign.state()?.kind).toBe('checked')
    return { equalCalls, guardCalls }
  }

  const burst100 = await runDeferredBurst(100)
  const burst200 = await runDeferredBurst(200)

  const runUnchangedEditableUnderReloadHold = async () => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const reloadHolds = new Set<unknown>([{ id: 'push-1', name: 'push' }])
    let equalCalls = 0
    let guardCalls = 0
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `item-${i}`,
      savedId: `item-${i}`,
      text: `body-${i}`,
      savedText: `body-${i}`,
      editing: false,
      editorText: null as string | null,
      editable: true,
      shared: null,
      attr: { editable: true },
      savedAttr: { editable: true },
    }))
    const changedAttrs = (it: (typeof items)[number]) =>
      hasChangedAttrs(it, {
        readonly: false,
        fixed: false,
        equal: (a, b) => {
          equalCalls++
          return a === b
        },
      })
    const unsaved = (it: (typeof items)[number]) => it.text !== it.savedText || changedAttrs(it)
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      reloadHolds,
      items,
      unsaved,
      onGuardCheck: () => {
        guardCalls++
      },
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expect(sign.state()?.kind).toBe('checking')

    equalCalls = 0
    guardCalls = 0
    for (let i = 0; i < 100; i++) {
      const proxy = makeEditableObj(
        `item-${i}`,
        () => {},
        () => items[i],
        items,
        changedAttrs,
        syncWork,
        sign,
      )
      proxy.editable = true
    }
    return { equalCalls, guardCalls }
  }

  const unchangedEditable = await runUnchangedEditableUnderReloadHold()

  expect({ burst100, burst200, unchangedEditable }).toEqual({
    burst100: { guardCalls: 1, equalCalls: 100 },
    burst200: { guardCalls: 1, equalCalls: 200 },
    unchangedEditable: { guardCalls: 0, equalCalls: 0 },
  })

})

test('round 61 fast test: no-wake two-delete drain guard stays silent past 10 s through ordinary receipt and surviving delete release, then earns green on the next >10 s check', async () => {
  const h = createRealHarness()
  const delA = deferred<void>()
  const delB = deferred<void>()
  h.startOwnerDelete(() => delA.promise, () => {}, () => {}, 'item-a', '#a')
  h.startOwnerDelete(() => delB.promise, () => {}, () => {}, 'item-b', '#b')

  // No wake pending: fail delete A -> red -> dismiss red while delete B is still active
  delA.reject(new Error('denied-a'))
  await h.clock.flushMicrotasks()
  const redState = h.sign.state()!
  expect(redState.kind).toBe('failed')
  expect(redState.text).toBe(SYNC_FAILURE_TEXT.delete)
  h.sign.dismiss(redState)
  expect(h.sign.state()).toBeNull()

  // Apply an ordinary clean receipt while delete B is still draining, wait past 10 s, then finish delete B
  h.applyClean()
  expect(h.sign.state(), 'ordinary receipt during surviving delete drain stays silent').toBeNull()
  await h.clock.advance(SYNC_SIGN_ORDINARY_MS + 100)
  expect(h.sign.state(), 'wait past 10 s during surviving delete drain stays silent').toBeNull()
  expect(h.history.filter(s => s?.kind === 'checked')).toHaveLength(0)

  delB.resolve()
  await h.clock.flushMicrotasks()
  expect(h.deleteHolds.hasUnsettled()).toBe(false)
  expect(h.sign.state(), 'releasing surviving delete after dismissed failure must not flash green').toBeNull()
  expect(h.history.filter(s => s?.kind === 'checked')).toHaveLength(0)

  // Next slow check (no wake) stays quiet through 9,999 ms, shows yellow at 10 s, and earns green on clean apply
  const heldReceipt = h.nextReceipt(false)
  await h.clock.advance(SYNC_SIGN_ORDINARY_MS - 1)
  expect(h.sign.state()).toBeNull()
  await h.clock.advance(1)
  expect(h.sign.state()?.kind).toBe('unconfirmed')
  expect(h.sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
  expect(h.sign.state()?.elapsed).toBe(' 10s')
  h.sign.onApplied(heldReceipt, true)
  expect(h.sign.state()?.kind).toBe('checked')
  expect(h.sign.state()?.text).toBe('Synced in 10s')
  expect(h.history.filter(s => s?.kind === 'checked')).toHaveLength(1)
  await h.clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(h.sign.state()).toBeNull()
})

test('round 59 fast test: 200 fast clean receipts over 200 items stay within upper bounds under visible red (zero without red) with a last-item veto control', async () => {
  const deepEq = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

  const runFastReceipts = (withRed: boolean) => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    let guardCalls = 0
    let itemComparisons = 0
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `item-${i}`,
      text: `body-${i}`,
      savedText: `body-${i}`,
      editing: false,
      editorText: null as string | null,
      editable: true,
      shared: null,
      attr: { editable: true },
      savedAttr: { editable: true },
    }))
    const unsaved = (it: (typeof items)[number]) => {
      itemComparisons++
      return (
        it.text !== it.savedText ||
        (it.editing && it.editorText != null && it.editorText !== it.text) ||
        hasChangedAttrs(it, { readonly: false, fixed: false, equal: deepEq })
      )
    }
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      unsaved,
      onGuardCheck: () => {
        guardCalls++
      },
    })
    let receipt = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)

    if (withRed) {
      syncWork.reportFailure(SYNC_FAILURE_TEXT.delete, syncWork.generation())
      expect(sign.state()?.kind).toBe('failed')
    }

    guardCalls = 0
    itemComparisons = 0
    for (let i = 0; i < 200; i++) {
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, true)
    }
    return { guardCalls, itemComparisons, kind: sign.state()?.kind ?? null }
  }

  const withoutRed = runFastReceipts(false)
  const underRed = runFastReceipts(true)

  expect(withoutRed, '200 fast clean receipts without visible red perform zero guard/item checks').toEqual({
    guardCalls: 0,
    itemComparisons: 0,
    kind: null,
  })
  expect(underRed.kind).toBe('failed')
  expect(underRed.guardCalls, 'guard calls under visible red stay within 200 upper bound').toBeLessThanOrEqual(200)
  expect(
    underRed.itemComparisons,
    'item comparisons under visible red stay within 40,000 upper bound',
  ).toBeLessThanOrEqual(40_000)

  // Last-item veto control: pending write on 200th item under visible red vetoes retiring this check and preserves its clock across dismissal past 10 s
  {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `item-${i}`,
      text: `body-${i}`,
      savedText: `body-${i}`,
      editing: false,
      editorText: null as string | null,
      saving: i === 199,
      saveTask: undefined as unknown,
      editable: true,
      shared: null,
      attr: { editable: true },
      savedAttr: { editable: true },
    }))
    const unsaved = (it: (typeof items)[number]) =>
      it.text !== it.savedText ||
      hasChangedAttrs(it, { readonly: false, fixed: false, equal: deepEq }) ||
      hasPendingItemWrite(it, !!it.saving)
    const sign = createRouteSyncSign({ clock, syncWork, items, unsaved, onChange: s => history.push(s) })
    let receipt = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)

    syncWork.reportFailure(SYNC_FAILURE_TEXT.delete, syncWork.generation())
    const redState = sign.state()!
    expect(redState.kind).toBe('failed')

    // Ordinary clean receipt arrives under red; pending write on 200th item vetoes retiring this check
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onApplied(receipt, true)
    await clock.advance(SYNC_SIGN_ORDINARY_MS + 200)
    expect(sign.state()?.kind).toBe('failed')
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)

    // Dismissing red uncovers the blocked check with its preserved 10 s clock
    sign.dismiss(redState)
    expect(sign.state()?.kind).toBe('unconfirmed')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(sign.state()?.elapsed).toBe(' 10s')

    // Clearing the 200th item's pending write finishes with the preserved 10 s clock
    items[199].saving = false
    syncWork.notifyChange()
    expect(sign.state()?.kind).toBe('checked')
    expect(sign.state()?.text).toBe('Synced in 10s')
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(1)
  }
})

// Extracted-route proof suite (round 69): create & draft table, two-item pending-write precedence,
// reload hold + draft release orders, red over draft, live-green invalidation on all five dirty-transition
// paths with counted comparisons, hidden revalidation, notice expiry, observed cleanup, and no late green.
type CreateDraftCase = {
  readonly name: string
  readonly text: string
  readonly save: boolean
  readonly editing: boolean
  readonly quote?: string
  readonly typeBeforeAck?: string
  readonly expectAfterCreate: 'checked' | 'unsaved'
}

const CREATE_DRAFT_CASES: readonly CreateDraftCase[] = [
  {
    name: 'empty new item (save=true, editor open) settles clean and earns green on wake',
    text: '',
    save: true,
    editing: true,
    expectAfterCreate: 'checked',
  },
  {
    name: 'nonblank new item (save=true, editor open) settles clean and earns green on wake',
    text: '#note\nbody',
    save: true,
    editing: true,
    expectAfterCreate: 'checked',
  },
  {
    name: 'typed draft before create ack finishes wake with brief neutral unsaved result and no late green',
    text: '',
    save: true,
    editing: true,
    typeBeforeAck: 'draft typed before ack',
    expectAfterCreate: 'unsaved',
  },
  {
    name: 'seeded selection quote in open new editor finishes wake with brief neutral unsaved result and no late green',
    text: '#note\n',
    save: true,
    editing: true,
    quote: 'quoted selection',
    expectAfterCreate: 'unsaved',
  },
  {
    name: 'closed empty item created with save=false settles clean without history and earns green on wake',
    text: '',
    save: false,
    editing: false,
    expectAfterCreate: 'checked',
  },
  {
    name: 'closed nonempty item created with save=false finishes wake with brief neutral unsaved result without history, and a later save cannot revive the old check',
    text: 'closed unsaved body',
    save: false,
    editing: false,
    expectAfterCreate: 'unsaved',
  },
]

const makeRouteSaveItem = extractSaveItemFactory()

for (const tc of CREATE_DRAFT_CASES) {
  test(`extracted route create/draft table: ${tc.name}`, async () => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const { itemWritePending, unsaved } = makeRouteUnsaved(
      removeZWSP,
      hasChangedAttrs,
      hasPendingItemWrite,
      hasUnsavedAttr,
      stripAttrToken,
      false,
      false,
      lodash,
    )

    // Real route initial create fields (savedText: '', savedAttr: null, savedTime: 0) and quote seeding (L10144-10155, L10226)
    const { itemToSave, item } = makeRouteCreateSeed(
      lodash,
      false,
      {},
      { uid: 'u1' },
      100,
      null,
      tc.text,
      tc.editing,
      tc.save,
      tc.quote ?? '',
      1,
    )
    expect(item.savedText).toBe('')
    expect(item.savedAttr).toBeNull()
    expect(item.savedTime).toBe(0)

    const items = [item]
    const indexFromId = new Map<string, number>([[item.id, 0]])
    const onSaveDone = makeRouteOnSaveDone(
      async (x: any) => x,
      indexFromId,
      items,
      lodash,
      stripAttrToken,
    )
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      itemWritePending,
      unsaved,
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const setGate = deferred<void>()
    const histGate = deferred<void>()
    let historyCalls = 0
    const written = { ...itemToSave }
    runRouteCreateTail(
      false,
      tc.save,
      syncWork,
      item,
      itemToSave,
      written,
      items,
      indexFromId,
      new Map<string, string>(),
      '',
      '',
      null,
      false,
      0,
      async (x: any) => x,
      () => ({ id: 'doc-created' }),
      () => ({}),
      () => ({}),
      {},
      () => {},
      () => setGate.promise,
      () => Promise.resolve(),
      () => {
        historyCalls++
        return histGate.promise
      },
      () => 'ts',
      () => {},
      onSaveDone,
      () => {},
      { onHistoryStored: () => {} },
      { note: () => {} },
      (k: string) => k,
      () => {},
      () => false,
      () => {},
      () => null,
      () => Promise.resolve(),
    )

    if (tc.typeBeforeAck !== undefined) item.editorText = tc.typeBeforeAck

    // Start a wake while create write is in flight -> must stay in generic wait (never premature green or unsaved)
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expect(sign.state()?.kind).toBe('checking')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.checking)

    setGate.resolve()
    await clock.flushMicrotasks()
    if (tc.save) {
      // History write still in flight -> stays in generic wait
      expect(sign.state()?.kind).toBe('checking')
      expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.checking)
      histGate.resolve()
      await clock.flushMicrotasks()
      expect(historyCalls).toBe(1)
    } else {
      expect(historyCalls, 'save=false must not write history').toBe(0)
      expect(item.savedId).toBe('doc-created')
    }

    if (tc.expectAfterCreate === 'checked') {
      expect(unsaved(item)).toBe(false)
      expect(sign.state()?.kind).toBe('checked')
      expect(sign.state()?.text).toBe('Synced in <1s')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(history.map(s => (s ? `${s.kind}:${s.text}` : null))).toEqual([
        `checking:${SYNC_SIGN_TEXT.checking}`,
        'checked:Synced in <1s',
        null,
      ])
    } else {
      expect(unsaved(item)).toBe(true)
      expect(sign.state()?.kind).toBe('unsaved')
      expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
      expect(sign.state()?.elapsed).toBe('')
      expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)

      // Expires cleanly after 2 s (never hangs to 1m, never turns green)
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      await clock.advance(60_000)
      expect(sign.state()).toBeNull()

      if (!tc.save) {
        // Later real saveItem transitions dirty -> clean and MUST NOT revive the old check or earn green
        const saveTasks = createSaveTaskCounter()
        const saveNow = makeRouteSaveItem(
          lodash,
          false,
          syncWork,
          saveTasks,
          items,
          indexFromId,
          () => true,
          () => Promise.resolve(),
          () => false,
          () => {},
          () => 1,
          () => {},
          () => {},
          (a: any) => a,
          onSaveDone,
          async (x: any) => x,
          () => {},
          () => Promise.resolve(),
          () => Promise.resolve(),
          () => ({}),
          () => ({}),
          {},
          { uid: 'u1' },
          () => 'ts',
          { onHistoryStored: () => {} },
          () => {},
        )
        await saveNow(item.id, false)
        await clock.flushMicrotasks()
        expect(saveTasks.count()).toBe(0)
        expect(unsaved(item), 'later saveItem transitions nonempty save=false item dirty -> clean').toBe(false)
      } else {
        // Reverting open-editor draft transitions dirty -> clean before checking no late green
        item.editorText = item.text
        expect(unsaved(item), 'reverting open draft transitions item dirty -> clean').toBe(false)
        syncWork.notifyChange()
      }
      expect(sign.state()).toBeNull()
      expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
      expect(history.map(s => (s ? `${s.kind}:${s.text}` : null))).toEqual([
        `checking:${SYNC_SIGN_TEXT.checking}`,
        `unsaved:${SYNC_SIGN_TEXT.unsaved}`,
        null,
      ])
    }
  })
}

test('extracted route queued write and history: in-flight write and trailing history hold generic wait, then end green (clean) or brief unsaved (new draft)', async () => {
  const makeSaveItem = extractSaveItemFactory()
  for (const draftDuringHistory of [false, true] as const) {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const saveTasks = createSaveTaskCounter()
    const history: Array<SyncSignState | null> = []
    const item: any = {
      id: 'i-save',
      savedId: 'doc-save',
      text: 'v1',
      savedText: 'v0',
      editing: true,
      editorText: 'v1',
      saving: false,
      savingText: null,
      editable: true,
      shared: null,
      attr: {},
      savedAttr: {},
      time: 100,
      savedTime: 50,
    }
    const items = [item]
    const indexFromId = new Map<string, number>([[item.id, 0]])
    const deepEq = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    const unsaved = (it: any) =>
      it.text !== it.savedText ||
      (it.editing && it.editorText != null && removeZWSP(it.editorText) !== removeZWSP(it.text)) ||
      hasChangedAttrs(it, { readonly: false, fixed: false, equal: deepEq }) ||
      hasPendingItemWrite(it, !!(it.unackedWrites?.length || it.saveTask || it.saving))

    const sign = createRouteSyncSign({ clock, syncWork, items, unsaved, onChange: s => history.push(s) })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const writeGate1 = deferred<void>()
    const histGate1 = deferred<void>()
    const writeGate2 = deferred<void>()
    const histGate2 = deferred<void>()
    let writeCount = 0
    let histCount = 0

    const saveItem = makeSaveItem(
      { cloneDeep: (x: any) => (x == null ? x : JSON.parse(JSON.stringify(x))) },
      false,
      syncWork,
      saveTasks,
      items,
      indexFromId,
      () => true,
      () => Promise.resolve(),
      () => false,
      () => {},
      () => 1,
      () => {},
      () => {},
      (a: any) => a,
      async (_id: string, written: any) => {
        item.savedTime = written.time
        item.savedAttr = JSON.parse(JSON.stringify(written.attr))
        item.savedText = written.text
      },
      async (x: any) => x,
      () => {},
      () => (++writeCount === 1 ? writeGate1.promise : writeGate2.promise),
      () => (++histCount === 1 ? histGate1.promise : histGate2.promise),
      () => ({}),
      () => ({}),
      {},
      { uid: 'u1' },
      () => 'ts',
      { onHistoryStored: () => {} },
      () => {},
    )

    const p1 = saveItem(item.id)
    item.text = 'v2'
    item.editorText = 'v2'
    const p2 = saveItem(item.id)

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expect(sign.state()?.kind).toBe('checking')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.checking)

    writeGate1.resolve()
    histGate1.resolve()
    await p1
    await clock.flushMicrotasks()
    expect(sign.state()?.kind, 'queued second save still holds generic wait').toBe('checking')

    writeGate2.resolve()
    await clock.flushMicrotasks()
    if (draftDuringHistory) item.editorText = 'v3 draft'
    expect(sign.state()?.kind, 'trailing history addDoc still holds generic wait').toBe('checking')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.checking)

    histGate2.resolve()
    await p2
    await clock.flushMicrotasks()

    if (draftDuringHistory) {
      expect(sign.state()?.kind).toBe('unsaved')
      expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
      expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
    } else {
      expect(sign.state()?.kind).toBe('checked')
      expect(sign.state()?.text).toBe('Synced in <1s')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
    }
  }
})

test('extracted route: two items in both orders (pending write outranks passive draft), reload hold plus draft in both release orders, and red over a draft', async () => {
  const deepEq = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const makeItem = (id: string, opts: { draft?: boolean; saving?: boolean } = {}) => ({
    id,
    savedId: id,
    text: 'saved',
    savedText: 'saved',
    editing: !!opts.draft,
    editorText: opts.draft ? 'draft' : null,
    saving: !!opts.saving,
    saveTask: undefined as unknown,
    unackedWrites: [] as unknown[],
    editable: true,
    shared: null,
    attr: { editable: true },
    savedAttr: { editable: true },
  })
  const unsaved = (it: ReturnType<typeof makeItem>) =>
    it.text !== it.savedText ||
    (it.editing && it.editorText != null && removeZWSP(it.editorText) !== removeZWSP(it.text)) ||
    hasChangedAttrs(it, { readonly: false, fixed: false, equal: deepEq }) ||
    hasPendingItemWrite(it, !!(it.unackedWrites?.length || it.saveTask || it.saving))

  // 1. Two items in BOTH orders: [passiveDraft, pendingWrite] and [pendingWrite, passiveDraft]
  for (const order of ['draft-first', 'write-first'] as const) {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const draftItem = makeItem('i-draft', { draft: true })
    const writeItem = makeItem('i-write', { saving: true })
    const items = order === 'draft-first' ? [draftItem, writeItem] : [writeItem, draftItem]
    const sign = createRouteSyncSign({ clock, syncWork, items, unsaved, onChange: s => history.push(s) })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expect(sign.state()?.kind, `${order}: pending write must outrank passive draft`).toBe('checking')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.checking)

    // Hand-cleared saving flag + notification proves single-pass ranking only (real saveItem settlement is proved above)
    writeItem.saving = false
    syncWork.notifyChange()
    expect(sign.state()?.kind, `${order}: after pending write clears, passive draft ends with unsaved result`).toBe('unsaved')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
    expect(sign.state()?.elapsed).toBe('')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
  }

  // 2. Two passive drafts -> brief neutral unsaved result, no late green
  {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const items = [makeItem('d1', { draft: true }), makeItem('d2', { draft: true })]
    const sign = createRouteSyncSign({ clock, syncWork, items, unsaved })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()?.kind).toBe('unsaved')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 3. Reload hold plus draft in BOTH release orders
  for (const order of ['hold-first', 'draft-first'] as const) {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const reloadHolds = new Set<object>()
    const hold = {}
    reloadHolds.add(hold)
    const item = makeItem('i-mix', { draft: true })
    const items = [item]
    const history: Array<SyncSignState | null> = []
    const sign = createRouteSyncSign({ clock, syncWork, reloadHolds, items, unsaved, onChange: s => history.push(s) })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
    expect(sign.state()?.kind, `${order}: reload hold wins over draft`).toBe('unconfirmed')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(sign.state()?.elapsed).toBe(' 3s')

    if (order === 'hold-first') {
      reloadHolds.delete(hold)
      syncWork.notifyChange()
      expect(sign.state()?.kind).toBe('unsaved')
      expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
      expect(sign.state()?.elapsed).toBe('')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      item.editorText = 'saved'
      syncWork.notifyChange()
      expect(sign.state()).toBeNull()
      expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
    } else {
      item.editorText = 'saved'
      expect(sign.state()?.kind, 'draft revert while reload hold stays active keeps generic wait').toBe('unconfirmed')
      reloadHolds.delete(hold)
      syncWork.notifyChange()
      expect(sign.state()?.kind).toBe('checked')
      expect(sign.state()?.text).toBe('Synced in 3s')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
    }
  }

  // 4. Red over a draft (hidden-save debt, deferred-apply debt, blind-failure debt, and direct failure)
  for (const debtSource of ['hidden', 'deferred', 'blind', 'direct'] as const) {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const blindFailures = createBlindFailureTracker(() => syncWork.notifyChange())
    if (debtSource === 'blind') blindFailures.note('doc-bad', 1)
    const items = [makeItem('i-draft', { draft: true })]
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      unsaved,
      blindFailures,
      hiddenPersistence: {
        owesAppState: () => debtSource === 'hidden',
        hasFailedAppState: () => debtSource === 'hidden',
        isSavingAppState: () => false,
      },
      deferredReconciler: { hasFailedDebt: () => debtSource === 'deferred' },
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    if (debtSource === 'direct') {
      syncWork.reportFailure(SYNC_FAILURE_TEXT.save, syncWork.generation())
    }
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()?.kind, `${debtSource}: red must outrank passive draft`).toBe('failed')
    expect(sign.state()?.text).toBe(
      debtSource === 'hidden' || debtSource === 'direct' ? SYNC_FAILURE_TEXT.save : SYNC_FAILURE_TEXT.apply,
    )
    expect(
      history.filter(s => s?.kind === 'checked' || s?.kind === 'unsaved'),
      `${debtSource}: zero transient green or unsaved under red`,
    ).toHaveLength(0)
  }
})

test('extracted route (round 74 fast proof): saved nonempty draft quiet through 461 s and quick receipt; contrast simulated pending write and missed in-sync callback', async () => {
  const makeOnItemEdited = extractOnItemEditedFactory()
  const { itemWritePending, unsaved } = makeRouteUnsaved(
    removeZWSP,
    hasChangedAttrs,
    hasPendingItemWrite,
    hasUnsavedAttr,
    stripAttrToken,
    false,
    false,
    lodash,
  )
  const makeSavedItem = (id: string, text = 'saved nonempty body') => ({
    id,
    savedId: id as string | null,
    text,
    savedText: text,
    editing: false,
    editorText: null as string | null,
    saving: false,
    saveTask: undefined as unknown,
    unackedWrites: [] as unknown[],
    editable: true,
    shared: null,
    attr: { editable: true },
    savedAttr: { editable: true },
  })

  // 1. Saved, nonempty draft edited via real onItemEdited(0, ...) held through 9,999, 10,000,
  //    and 461,000 ms without a wake, and across a quick ordinary receipt -> ZERO emissions
  {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const item = makeSavedItem('saved-1', '#note\nexisting saved text')
    const items = [item]
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      itemWritePending,
      unsaved,
      onChange: s => history.push(s),
    })
    const onItemEdited = makeOnItemEdited(0, items, unsaved, syncWork, sign)
    let receipt: Receipt = { n: 0, current: false }
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    // Open saved item and type a draft through the real edit handler
    item.editing = true
    item.editorText = '#note\nexisting saved text + typed draft'
    onItemEdited(0, item.editorText)

    await clock.advance(SYNC_SIGN_ORDINARY_MS - 1)
    expect(sign.state(), 'saved nonempty draft silent at 9,999 ms').toBeNull()
    await clock.advance(1)
    expect(sign.state(), 'saved nonempty draft silent at 10,000 ms').toBeNull()
    await clock.advance(461_000 - SYNC_SIGN_ORDINARY_MS)
    expect(sign.state(), 'saved nonempty draft silent at 461,000 ms (7m41s)').toBeNull()
    expect(history, 'zero emissions across 461 s draft hold without wake').toEqual([])
    expect(clock.activeCount()).toBe(0)

    // Quick ordinary receipt while draft remains open -> still zero emissions through 461,000 ms
    const rQuick = nextReceipt(false)
    await clock.advance(120)
    sign.onApplied(rQuick, true)
    await clock.advance(SYNC_SIGN_ORDINARY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expect(sign.state()).toBeNull()
    await clock.advance(461_000 - SYNC_SIGN_ORDINARY_MS)
    expect(sign.state()).toBeNull()
    expect(history, 'zero emissions across quick ordinary receipt and 461 s draft hold').toEqual([])
    expect(clock.activeCount()).toBe(0)
  }

  // 2. Contrast: simulated pending write without a wake (both latestConfirmed=false and simulated
  //    tracked save + item.saving=true) stays quiet at 9,999 ms, shows yellow 10s at 10,000 ms,
  //    and counts to 7m at 461,000 ms
  for (const mode of ['unconfirmed-receipt', 'item-saving-on-receipt'] as const) {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const item = makeSavedItem('pending-1', '#note\nexisting saved text')
    const items = [item]
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      itemWritePending,
      unsaved,
      onChange: s => history.push(s),
    })
    const onItemEdited = makeOnItemEdited(0, items, unsaved, syncWork, sign)
    let receipt: Receipt = { n: 0, current: false }
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    item.editing = true
    item.editorText = '#note\nexisting saved text + draft'
    onItemEdited(0, item.editorText)

    let finishSave: (() => void) | null = null
    if (mode === 'unconfirmed-receipt') {
      // Simulated server receipt with pending write overlay: current=true while latestConfirmed=false
      const rPending = nextReceipt(false)
      sign.onApplied(rPending, false)
    } else {
      // Simulated tracked save task + item.saving overlapping a confirming receipt: task holds wait past 10 s, then real itemWritePending vetoes completion after task drains
      const rApply = nextReceipt(false)
      finishSave = syncWork.begin()
      item.saving = true
      sign.onApplied(rApply, true)
    }

    await clock.advance(SYNC_SIGN_ORDINARY_MS - 1)
    expect(sign.state(), `${mode}: quiet at 9,999 ms`).toBeNull()
    await clock.advance(1)
    expect(sign.state()?.kind, `${mode}: yellow at 10,000 ms`).toBe('unconfirmed')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(sign.state()?.elapsed).toBe(' 10s')

    if (finishSave) {
      await clock.advance(5_000)
      finishSave()
      expect(sign.state()?.kind, `${mode}: itemWritePending vetoes completion after task drains`).toBe('unconfirmed')
      await clock.advance(461_000 - (SYNC_SIGN_ORDINARY_MS + 5_000))
    } else {
      await clock.advance(461_000 - SYNC_SIGN_ORDINARY_MS)
    }
    expect(sign.state()?.kind, `${mode}: still waiting at 461 s`).toBe('unconfirmed')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(sign.state()?.elapsed).toBe(' 7m')

    if (mode === 'unconfirmed-receipt') {
      const rConfirm = nextReceipt(false)
      sign.onApplied(rConfirm, true)
    } else {
      // Simulated save settlement
      item.saving = false
      syncWork.notifyChange()
    }
    expect(sign.state()?.kind, `${mode}: resolves to brief unsaved notice when open draft remains`).toBe('unsaved')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
    expect(sign.state()?.elapsed).toBe('')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
  }

  // 3. Contrast: missed onSnapshotsInSync callback on extracted route with open draft (no hold,
  //    no pending write) still counts to 7m at 461 s across confirming receipts
  {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const item = makeSavedItem('missed-cb-1', '#note\nsaved body')
    item.editing = true
    item.editorText = '#note\nsaved body + draft'
    const items = [item]
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      itemWritePending,
      unsaved,
      onChange: s => history.push(s),
    })
    let receipt: Receipt = { n: 0, current: false }
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }
    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    await clock.advance(1_292)
    w.resolve()
    await clock.flushMicrotasks()
    for (let i = 0; i < 6; i++) {
      await clock.advance(10_000)
      const rNext = nextReceipt(false)
      sign.onApplied(rNext, true)
    }
    await clock.advance(461_000 - (1_292 + 6 * 10_000))
    expect(sign.state()?.kind, 'missed onSnapshotsInSync callback reaches 7m wait').toBe('unconfirmed')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(sign.state()?.elapsed).toBe(' 7m')

    sign.onSnapshotsInSync()
    expect(sign.state()?.kind).toBe('unsaved')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
    expect(clock.activeCount()).toBe(0)
  }
})

// Round 74 part 1 create/hold/return matrix using the REAL extracted route holdReload (5672-79)
// and makeRouteUnsaved predicates, with simulated create/save state changes and simulated pusher
// hold acquisition/release; no-hold runs the exact same create and save sequence without a hold
for (const order of ['hold-first', 'draft-first', 'no-hold'] as const) {
  test(`extracted route (round 74 fast proof): simulated create/save + open draft + return [${order}]`, async () => {
    const makeOnItemEdited = extractOnItemEditedFactory()
    const { itemWritePending, unsaved } = makeRouteUnsaved(
      removeZWSP,
      hasChangedAttrs,
      hasPendingItemWrite,
      hasUnsavedAttr,
      stripAttrToken,
      false,
      false,
      lodash,
    )
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const { reloadHolds, holdReload } = makeRouteHoldReload(syncWork)
    const history: Array<SyncSignState | null> = []
    // Simulated unsaved create state before savedId is assigned
    const item = {
      id: 'session-new-1',
      savedId: null as string | null,
      text: '#created\ninitial body',
      savedText: '',
      editing: true,
      editorText: '#created\ninitial body' as string | null,
      saving: true,
      saveTask: undefined as unknown,
      unackedWrites: [] as unknown[],
      editable: true,
      shared: null,
      attr: { editable: true },
      savedAttr: { editable: true },
    }
    const items = [item]
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      reloadHolds,
      items,
      itemWritePending,
      unsaved,
      onChange: s => history.push(s),
    })
    const onItemEdited = makeOnItemEdited(0, items, unsaved, syncWork, sign)
    let receipt: Receipt = { n: 0, current: false }
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    // Simulated pusher input: auto-push takes a real route reload hold before savedId is assigned (absent in no-hold)
    const releaseHold = order === 'no-hold' ? null : holdReload(item.id, '#created')
    expect(sign.state(), `${order}: taking reload hold is silent`).toBeNull()

    // Simulated save completion: savedId assigned, saving cleared, confirming save receipt applied, open draft typed
    item.savedId = 'doc-created-1'
    item.savedText = item.text
    item.saving = false
    const rSaved = nextReceipt(false)
    sign.onApplied(rSaved, true)
    item.editorText = '#created\ninitial body + further draft'
    onItemEdited(0, item.editorText)
    expect(sign.state(), `${order}: finished save + open draft stays silent without wake`).toBeNull()
    expect(history).toEqual([])

    // Hide for 54,098 ms, return, start wake read, resolve read at 1,292 ms, deliver snapshots-in-sync
    sign.setContext({ eligible: true, visible: false, suppressed: false })
    await clock.advance(54_098)
    sign.setContext(LIVE)
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    await clock.advance(1_292)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()

    if (order === 'no-hold') {
      expect(sign.state()?.kind, 'no-hold: identical create/save sequence ends immediately with unsaved result').toBe('unsaved')
      expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
      expect(sign.state()?.elapsed).toBe('')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
      expect(clock.activeCount()).toBe(0)
      return
    }

    // Six more confirming applications and in-sync notifications across the foreground wait
    for (let i = 0; i < 6; i++) {
      await clock.advance(10_000)
      const rNext = nextReceipt(false)
      sign.onApplied(rNext, true)
      sign.onSnapshotsInSync()
    }

    await clock.advance(461_000 - (1_292 + 6 * 10_000))
    expect(sign.state()?.kind, `${order}: reproduced 7m wait at 461 s`).toBe('unconfirmed')
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(sign.state()?.elapsed).toBe(' 7m')
    expect(sign.state()?.rejected).toBe(false)

    if (order === 'hold-first') {
      // Simulated pusher release via the real extracted route release callback (notifies syncWork on last release)
      releaseHold!()
      expect(sign.state()?.kind, 'hold-first: real route hold release ends with unsaved notice').toBe('unsaved')
      expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
      expect(sign.state()?.elapsed).toBe('')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      // Reverting draft via real edit handler after expiry earns zero late green
      item.editorText = item.text
      onItemEdited(0, item.editorText)
      syncWork.notifyChange()
      await clock.advance(5_000)
      expect(sign.state()).toBeNull()
      expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
    } else {
      // Reverting draft via real edit handler while hold stands keeps 7m wait; real route release earns Synced in 7m
      item.editorText = item.text
      onItemEdited(0, item.editorText)
      expect(sign.state()?.kind).toBe('unconfirmed')
      expect(sign.state()?.elapsed).toBe(' 7m')
      releaseHold!()
      expect(sign.state()?.kind, 'draft-first: real route hold release earns Synced in 7m').toBe('checked')
      expect(sign.state()?.text).toBe('Synced in 7m')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
    }
    expect(clock.activeCount()).toBe(0)
  })
}

test('extracted route: first edit during live green invalidates via changed item only (input, composition, staged attrs, skip_save, Run), hidden revalidation, notice expiry, observed cleanup, and counted comparisons', async () => {
  const makeOnItemEdited = extractOnItemEditedFactory()
  const makeEditableObj = extractSetEditableFactory()
  const makeShareObj = extractShareMethodsFactory()
  const makeItemAttrChanged = extractItemAttrChangedFactory()
  const makeItemWrite = extractItemWriteFactory()
  const makeRunItem = extractRunItemFactory()
  const makeOnItemEditing = extractOnItemEditingFactory()

  const deepEq = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const makeCorpus = () =>
    Array.from({ length: 200 }, (_, i) => ({
      id: `item-${i}`,
      savedId: `item-${i}`,
      index: i,
      name: `#item-${i}`,
      uniqueLabel: `#item-${i}`,
      labelUnique: true,
      text: `body-${i}`,
      savedText: `body-${i}`,
      editing: false,
      composing: false,
      editorText: null as string | null,
      pendingRemoteBase: null as string | null,
      remoteConflict: false,
      saving: false,
      savingText: null as string | null,
      saveTask: undefined as unknown,
      unackedWrites: [] as unknown[],
      editable: true,
      shared: null as any,
      attr: { editable: true } as any,
      savedAttr: { editable: true } as any,
      log: false,
      time: 100,
      savedTime: 100,
    }))

  const setupCorpus = () => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const items = makeCorpus()
    const indexFromId = new Map<string, number>(items.map((it, idx) => [it.id, idx]))
    let itemComparisons = 0
    let guardCalls = 0
    const changedAttrs = (it: (typeof items)[number]) =>
      hasChangedAttrs(it, { readonly: false, fixed: false, equal: deepEq })
    const unsaved = (it: (typeof items)[number]) => {
      itemComparisons++
      return (
        it.text !== it.savedText ||
        (it.editing && it.editorText != null && removeZWSP(it.editorText) !== removeZWSP(it.text)) ||
        changedAttrs(it) ||
        hasPendingItemWrite(it, !!(it.unackedWrites?.length || it.saveTask || it.saving))
      )
    }
    const history: Array<SyncSignState | null> = []
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      unsaved,
      onGuardCheck: () => {
        guardCalls++
      },
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const earnLiveGreen = async () => {
      const w = deferred<void>()
      sign.onWakeStart(w.promise)
      w.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(sign.state()?.kind).toBe('checked')
      expect(sign.hasLiveGreen()).toBe(true)
    }

    return {
      clock,
      syncWork,
      items,
      indexFromId,
      changedAttrs,
      unsaved,
      sign,
      history,
      earnLiveGreen,
      resetCounts: () => {
        itemComparisons = 0
        guardCalls = 0
      },
      counts: () => ({ itemComparisons, guardCalls }),
    }
  }

  // 1. Input (real onItemEdited): 0 comparisons idle (100 keystrokes); 1 comparison on first edit during live green (not 200); 0 thereafter
  {
    const env = setupCorpus()
    const target = env.items[199]
    target.editing = true
    target.editorText = 'body-199'
    const onItemEdited = makeOnItemEdited(0, env.items, env.unsaved, env.syncWork, env.sign)

    // Idle keystrokes (100x, merged from scan-counts test): zero item comparisons and zero guard calls
    env.resetCounts()
    for (let i = 0; i < 100; i++) {
      target.editorText = `body-199 idle ${i}`
      onItemEdited(199, target.editorText)
    }
    expect(env.counts(), 'idle keystrokes make zero item comparisons and zero guard calls').toEqual({
      itemComparisons: 0,
      guardCalls: 0,
    })

    // Live green: ZWSP-only no-op keeps green (1 comparison); first dirty char invalidates green (1 comparison); follow-up chars make 0
    target.editorText = 'body-199'
    await env.earnLiveGreen()
    env.resetCounts()
    target.editorText = 'body-199​'
    onItemEdited(199, target.editorText)
    expect(env.sign.state()?.kind, 'ZWSP-only edit keeps live green').toBe('checked')
    expect(env.counts()).toEqual({ itemComparisons: 1, guardCalls: 0 })

    env.resetCounts()
    target.editorText = 'body-199!'
    onItemEdited(199, target.editorText)
    expect(env.sign.state(), 'first dirty keystroke invalidates live green immediately').toBeNull()
    expect(env.counts(), 'dirty keystroke checks only changed item (never 200)').toEqual({
      itemComparisons: 1,
      guardCalls: 0,
    })

    env.resetCounts()
    for (let i = 0; i < 10; i++) {
      target.editorText = `body-199!${i}`
      onItemEdited(199, target.editorText)
    }
    expect(env.counts(), 'keystrokes after green cleared make zero comparisons').toEqual({
      itemComparisons: 0,
      guardCalls: 0,
    })
  }

  // 2. Staged attributes (real set editable, share, unshare, itemAttrChanged) invalidate live green without corpus scan
  {
    const env = setupCorpus()
    const target = env.items[199]
    const editableObj = makeEditableObj(target.id, () => {}, () => target, env.items, env.changedAttrs, env.syncWork, env.sign)
    const shareObj = makeShareObj(target.id, () => {}, () => target, lodash, env.changedAttrs, env.sign)
    const itemAttrChanged = makeItemAttrChanged(
      env.items,
      env.indexFromId,
      env.changedAttrs,
      env.sign,
      () => false,
      () => ({ eval: () => Promise.resolve() }),
    )

    // set editable during live green
    await env.earnLiveGreen()
    env.resetCounts()
    editableObj.editable = false
    expect(env.sign.state(), 'set editable invalidates live green').toBeNull()
    expect(env.counts().guardCalls).toBe(0)

    // share during live green
    target.editable = true
    await env.earnLiveGreen()
    env.resetCounts()
    shareObj.share('pub', 0)
    expect(env.sign.state(), 'share invalidates live green').toBeNull()
    expect(env.counts().guardCalls).toBe(0)

    // unshare during live green
    target.savedAttr = { editable: true, shared: { keys: ['pub'], indices: { pub: 0 } } }
    await env.earnLiveGreen()
    env.resetCounts()
    shareObj.unshare('pub')
    expect(env.sign.state(), 'unshare invalidates live green').toBeNull()
    expect(env.counts().guardCalls).toBe(0)

    // itemAttrChanged while editing stages attribute during live green
    target.savedAttr = { editable: true }
    target.shared = null
    target.editing = true
    target.editorText = target.text
    await env.earnLiveGreen()
    env.resetCounts()
    target.editable = false
    itemAttrChanged(target.id, false)
    expect(env.sign.state(), 'itemAttrChanged while editing invalidates live green').toBeNull()
    expect(env.counts().guardCalls).toBe(0)
  }

  // 3. Skipped writes (real write with explicit skip_save and implicit open-editor skip_save) & Run (real runItem)
  {
    const env = setupCorpus()
    const target = env.items[199]
    const proxy = makeItemWrite(
      target.id,
      () => target,
      env.items,
      String,
      256 * 1024,
      512 * 1024,
      () => true,
      () => false,
      (t: string, fn: (g: string) => string) => fn(t),
      (t: string) => t,
      (t: string, _ty: string, b: string) => t + b,
      () => '',
      () => {},
      (it: any, next: string) => {
        it.editorText = next
      },
      () => {},
      () => {},
      (fn: () => void) => fn,
      0,
      () => {},
      '',
      env.unsaved,
      env.syncWork,
      env.sign,
    )

    // Clean-to-clean skip_save keeps live green; dirty skip_save invalidates live green in 1 comparison
    await env.earnLiveGreen()
    env.resetCounts()
    expect(proxy.write('body-199', '', { skip_save: true })).toBe(true)
    expect(env.sign.state()?.kind).toBe('checked')
    expect(env.counts()).toEqual({ itemComparisons: 1, guardCalls: 0 })

    env.resetCounts()
    expect(proxy.write('body-199 changed', '', { skip_save: true })).toBe(true)
    expect(env.sign.state(), 'dirty skip_save write invalidates live green').toBeNull()
    expect(env.counts()).toEqual({ itemComparisons: 1, guardCalls: 0 })

    // Implicit skip_save in open editor invalidates live green in 1 comparison
    target.text = target.savedText
    target.editing = true
    target.editorText = target.text
    await env.earnLiveGreen()
    env.resetCounts()
    expect(proxy.write('body-199 open', '')).toBe(true)
    expect(env.sign.state(), 'open-editor implicit skip_save write invalidates live green').toBeNull()
    expect(env.counts()).toEqual({ itemComparisons: 1, guardCalls: 0 })

    // Run (real runItem) appending output without saving invalidates live green in 1 comparison
    target.text = target.savedText
    target.editing = false
    target.editorText = null
    await env.earnLiveGreen()
    const runItem = makeRunItem(
      blockRegExp,
      editInertText,
      insertZWSP,
      removeZWSP,
      zwspOffset,
      { activeElement: null },
      () => null,
      () => null,
      target,
      env.indexFromId,
      () => {},
      () => null,
      () => {},
      () => {
        target.text += '\n```_output\nok\n```'
      },
      () => {},
      0,
      () => {},
      '',
      env.unsaved,
      env.syncWork,
      env.sign,
    )
    env.resetCounts()
    runItem()
    expect(env.sign.state(), 'dirty runItem invalidates live green').toBeNull()
    expect(env.counts()).toEqual({ itemComparisons: 1, guardCalls: 0 })
  }

  // 4. Hidden revalidation, notice expiry, observed cleanup via real onItemEditing, zero-scan ticks and idle notifications
  {
    const env = setupCorpus()
    await env.earnLiveGreen()
    await env.clock.advance(500)
    env.sign.setContext({ ...LIVE, visible: false })
    expect(env.sign.state()).toBeNull()

    // Hidden field mutation without input handler (tests paused-green revalidation only)
    env.items[199].editing = true
    env.items[199].editorText = 'hidden-dirty'
    env.resetCounts()
    env.history.length = 0

    // Return from hidden green -> single guard check -> brief 2 s neutral unsaved result (no Last sync, no seconds)
    env.sign.setContext(LIVE)
    expect(env.sign.state()?.kind).toBe('unsaved')
    expect(env.sign.state()?.text).toBe(SYNC_SIGN_TEXT.unsaved)
    expect(env.sign.state()?.elapsed).toBe('')
    expect(env.sign.state()?.secondary).toBeUndefined()
    expect(env.counts()).toEqual({ itemComparisons: 200, guardCalls: 1 })

    // Ticks across the 2 s notice perform ZERO item comparisons and expiry earns NO green
    env.resetCounts()
    await env.clock.advance(1_000)
    expect(env.sign.state()?.kind).toBe('unsaved')
    await env.clock.advance(1_000)
    expect(env.sign.state()).toBeNull()
    expect(env.counts(), 'ticks and expiry perform zero item comparisons').toEqual({
      itemComparisons: 0,
      guardCalls: 0,
    })
    expect(env.history.filter(s => s?.kind === 'checked')).toHaveLength(0)

    // Idle notifications over 200 items perform ZERO item comparisons
    env.resetCounts()
    for (let i = 0; i < 20; i++) env.syncWork.notifyChange()
    expect(env.counts(), 'idle notifications perform zero item comparisons').toEqual({
      itemComparisons: 0,
      guardCalls: 0,
    })

    // Observed cleanup via real onItemEditing close/discard clears active unsaved notice immediately with 0 scans & 0 green
    const w2 = deferred<void>()
    env.sign.onWakeStart(w2.promise)
    w2.resolve()
    await env.clock.flushMicrotasks()
    env.sign.onSnapshotsInSync()
    expect(env.sign.state()?.kind).toBe('unsaved')

    const makeEditingHandler = (confirmDiscard: boolean) =>
      makeOnItemEditing(
        env.items,
        env.indexFromId,
        [199],
        199,
        () => {},
        () => false,
        () => {},
        () => ({ invalidate_elem_cache: () => {} }),
        () => false,
        () => {},
        () => Promise.resolve(confirmDiscard),
        (fn: (...args: any[]) => any) => fn,
        false,
        () => null,
        false,
        { visible: () => false },
        () => [],
        () => Promise.resolve(false),
        () => true,
        { onBlockerStateChange: () => {} },
        0,
        () => {},
        '',
        () => Promise.resolve(),
        null,
        0,
        () => {},
        () => null,
        () => {},
        (s: string) => s,
        () => {},
        null,
        env.syncWork,
        new Map<string, number>(),
        () => false,
        () => {},
        () => {},
        { scrollTop: 0 },
        () => {},
        true,
        () => Promise.resolve(),
        { querySelector: () => null },
        () => 0,
        () => {},
        () => 0,
        { height: 720 },
        env.unsaved,
        env.sign,
      )

    // (a) Real discard of dirty draft via onItemEditing + confirmed modal -> discardEdits cleans item and clears unsaved notice
    env.items[199].log = true
    env.items[199].time = env.items[199].savedTime = 100
    env.items[199].editing = true
    env.items[199].editorText = 'hidden-dirty'
    expect(env.unsaved(env.items[199]), 'draft is dirty before real discard').toBe(true)
    env.resetCounts()
    const onItemEditingDiscard = makeEditingHandler(true)
    onItemEditingDiscard(199, false, true /* cancelled */, false, null)
    await env.clock.flushMicrotasks()
    expect(env.items[199].editing, 'real discard closes editor').toBe(false)
    expect(env.items[199].editorText, 'real discard restores saved text').toBe('body-199')
    expect(env.unsaved(env.items[199]), 'real discard transitions item dirty -> clean').toBe(false)
    expect(env.sign.state(), 'real discard clears unsaved notice immediately').toBeNull()
    expect(env.history.filter(s => s?.kind === 'checked')).toHaveLength(0)

    // (b) Already-clean close notification via onItemEditing(cancelled=true) clears unsaved with zero item comparisons
    env.items[199].editing = true
    env.items[199].editorText = 'second-draft'
    const w3 = deferred<void>()
    env.sign.onWakeStart(w3.promise)
    w3.resolve()
    await env.clock.flushMicrotasks()
    env.sign.onSnapshotsInSync()
    expect(env.sign.state()?.kind).toBe('unsaved')
    env.resetCounts()
    env.items[199].editing = false
    env.items[199].editorText = 'body-199'
    const onItemEditingCleanClose = makeEditingHandler(false)
    onItemEditingCleanClose(199, false, true /* cancelled */, false, null)
    expect(env.sign.state(), 'already-clean close notification clears unsaved notice immediately').toBeNull()
    expect(env.counts(), 'already-clean close notification clears unsaved with zero item comparisons').toEqual({
      itemComparisons: 0,
      guardCalls: 0,
    })
    expect(env.history.filter(s => s?.kind === 'checked')).toHaveLength(0)
  }
})

test('round 70 must-fix 4: remote edit leaving open editor dirty (parked composition and conflict exits) invalidates live green via changed item only, paired with clean remote take and idle zero-scan control', async () => {
  const makeRemoteEnv = () => {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let itemComparisons = 0
    let guardCalls = 0
    const items: any[] = Array.from({ length: 200 }, (_, i) => ({
      id: `item-${i}`,
      name: `#item-${i}`,
      text: `body-${i}`,
      savedText: `body-${i}`,
      editing: false,
      composing: false,
      editorText: null as string | null,
      pendingRemoteBase: null as string | null,
      remoteConflict: false,
      saving: false,
      saveTask: null,
      unackedWrites: [] as unknown[],
      editable: true,
      shared: null,
      attr: { editable: true },
      savedAttr: { editable: true },
    }))
    const indexFromId = new Map<string, number>(items.map((it, i) => [it.id, i]))
    const unsaved = (it: any) => {
      itemComparisons++
      if (it.text !== it.savedText) return true
      if (it.editing && it.editorText !== null && it.editorText !== it.savedText) return true
      if (hasChangedAttrs(it, { readonly: false, fixed: false, equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) })) return true
      return false
    }
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      unsaved,
      onGuardCheck: () => {
        guardCalls++
      },
      onChange: s => history.push(s),
    })
    let receipt: Receipt = { n: 0, current: false }
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }
    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const fns = extractCompositionFlushFactory()(
      items,
      indexFromId,
      () => null,
      decideRemoteEditorUpdate,
      (s: string) => s.replace(/\u200B/g, ''),
      (s: string) => s,
      (it: any, next: string) => {
        it.editorText = next
      },
      { onBlockerStateChange: () => {} },
      unsaved,
      syncWork,
      sign,
    )

    const earnGreen = async () => {
      const w = deferred<void>()
      sign.onWakeStart(w.promise)
      w.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expect(sign.state()?.kind).toBe('checked')
    }
    const resetCounts = () => {
      itemComparisons = 0
      guardCalls = 0
    }
    const counts = () => ({ itemComparisons, guardCalls })
    return { clock, sign, history, items, fns, nextReceipt, earnGreen, resetCounts, counts }
  }

  // 1. Parked composition exit: clean editor A -> green -> composition starts -> fast remote B -> apply confirmed
  {
    const env = makeRemoteEnv()
    const item = env.items[199]
    item.text = item.savedText = item.editorText = 'A'
    item.editing = true

    await env.earnGreen()
    env.history.length = 0
    env.resetCounts()
    const armsAtGreen = env.clock.totalTimersArmed()

    env.fns.onItemCompositionChange('item-199', true)
    expect(item.composing).toBe(true)
    expect(env.sign.state()?.kind).toBe('checked')
    expect(env.counts().itemComparisons, 'starting composition does zero comparisons').toBe(0)

    const r1 = env.nextReceipt(false)
    await env.clock.advance(10)
    const baseText = item.savedText
    item.text = item.savedText = 'B'
    env.fns.applyRemoteToOpenEditor(item, baseText)
    expect(item.pendingRemoteBase).toBe('A')
    expect(item.editorText).toBe('A')
    expect(env.counts(), 'parked exit checks ONLY the changed editor (1 of 200)').toEqual({
      itemComparisons: 1,
      guardCalls: 0,
    })
    expect(env.sign.state(), 'parked remote edit immediately invalidates live green').toBeNull()

    env.sign.onApplied(r1, true)
    await env.clock.advance(1_200)
    expect(env.sign.state(), 'green must not stay up 1,200 ms after parked remote edit').toBeNull()
    expect(env.clock.activeCount()).toBe(0)
    expect(env.clock.totalTimersArmed() - armsAtGreen).toBe(2)
    expect(env.history).toEqual([null])
  }

  // 2. Conflict exit: open editor with overlapping text -> fast remote B -> conflict invalidates live green via changed item only
  {
    const env = makeRemoteEnv()
    const item = env.items[199]
    item.text = item.savedText = 'base'
    item.editorText = 'base'
    item.editing = true

    await env.earnGreen()
    env.history.length = 0
    // Divergent open textarea/editor text before remote conflict decision
    item.editorText = 'local-overlap'
    env.resetCounts()

    const r1 = env.nextReceipt(false)
    await env.clock.advance(10)
    const baseText = item.savedText
    item.text = item.savedText = 'remote-overlap'
    env.fns.applyRemoteToOpenEditor(item, baseText)
    expect(item.remoteConflict).toBe(true)
    expect(env.counts(), 'conflict exit checks ONLY the changed editor (1 of 200)').toEqual({
      itemComparisons: 1,
      guardCalls: 0,
    })
    expect(env.sign.state(), 'conflict exit immediately invalidates live green').toBeNull()

    env.sign.onApplied(r1, true)
    await env.clock.advance(1_200)
    expect(env.sign.state()).toBeNull()
    expect(env.clock.activeCount()).toBe(0)
    expect(env.history).toEqual([null])
  }

  // 3. Clean remote take paired control: clean editor A -> green -> fast remote B (not composing) -> editor takes B, green stays live to original expiry
  {
    const env = makeRemoteEnv()
    const item = env.items[199]
    item.text = item.savedText = item.editorText = 'A'
    item.editing = true

    await env.earnGreen()
    const tGreen = env.clock.now()
    env.history.length = 0
    env.resetCounts()

    await env.clock.advance(50)
    const r1 = env.nextReceipt(false)
    await env.clock.advance(10)
    const baseText = item.savedText
    item.text = item.savedText = 'B'
    env.fns.applyRemoteToOpenEditor(item, baseText)
    expect(item.editorText).toBe('B')
    expect(item.pendingRemoteBase).toBeNull()
    expect(item.remoteConflict).toBe(false)
    expect(env.counts(), 'clean remote take checks ONLY the changed editor (1 of 200)').toEqual({
      itemComparisons: 1,
      guardCalls: 0,
    })

    env.sign.onApplied(r1, true)
    expect(env.sign.state()?.kind, 'clean remote take keeps live green up').toBe('checked')
    expect(env.clock.activeDeadlines()).toEqual([tGreen + SYNC_SIGN_CHECKED_MS])

    await env.clock.advance(SYNC_SIGN_CHECKED_MS - 61)
    expect(env.sign.state()?.kind).toBe('checked')
    await env.clock.advance(1)
    expect(env.sign.state()).toBeNull()
    expect(env.clock.activeCount()).toBe(0)
    expect(env.history).toEqual([null])
  }

  // 4. Idle control: when green is NOT live, parked, conflict, and take exits do ZERO item comparisons
  {
    const env = makeRemoteEnv()
    const item = env.items[199]
    item.text = item.savedText = item.editorText = 'A'
    item.editing = true
    env.resetCounts()

    item.composing = true
    item.text = item.savedText = 'B'
    env.fns.applyRemoteToOpenEditor(item, 'A')
    item.composing = false
    item.pendingRemoteBase = null
    item.editorText = 'local-overlap'
    item.text = item.savedText = 'remote-overlap'
    env.fns.applyRemoteToOpenEditor(item, 'B')
    item.remoteConflict = false
    item.editorText = 'remote-overlap'
    item.text = item.savedText = 'C'
    env.fns.applyRemoteToOpenEditor(item, 'remote-overlap')

    expect(env.counts(), 'idle remote editor updates do zero unsaved comparisons').toEqual({
      itemComparisons: 0,
      guardCalls: 0,
    })
  }
})

test('round 70 must-fix 5: quick revert B->A via onItemEdited 20 ms into Found unsaved item changes keeps notice through 2 s cap with press identity, zero item comparisons, and zero late green', async () => {
  const clock = createClock()
  const syncWork = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let itemComparisons = 0
  const item: any = {
    id: 'item-0',
    text: 'A',
    savedText: 'A',
    editing: true,
    editorText: 'B',
    saving: false,
    saveTask: null,
    unackedWrites: [] as unknown[],
    editable: true,
    shared: null,
    attr: { editable: true },
    savedAttr: { editable: true },
  }
  const items = [item]
  const unsaved = (it: any) => {
    itemComparisons++
    return it.text !== it.savedText || (it.editing && it.editorText !== null && it.editorText !== it.savedText)
  }
  const sign = createRouteSyncSign({
    clock,
    syncWork,
    items,
    unsaved,
    onChange: s => history.push(s),
  })
  const r0 = receiveSnapshot({ n: 0, current: false }, false)
  sign.onReceipt(r0)
  sign.onConfirmed()
  sign.onApplied(r0, true)
  const onItemEdited = extractOnItemEditedFactory()(0, items, unsaved, syncWork, sign)

  const armsBeforeWake = clock.totalTimersArmed()
  const w = deferred<void>()
  sign.onWakeStart(w.promise)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()

  const shownNotice = sign.state()
  expect(shownNotice?.kind).toBe('unsaved')
  expect(shownNotice?.text).toBe('Found unsaved item changes')
  expect(shownNotice?.elapsed).toBe('')

  // Press identity: a press begun on a different message cannot dismiss unsaved
  sign.dismiss({ kind: 'checking', episode: shownNotice!.episode, rejected: false })
  expect(sign.state()?.text).toBe('Found unsaved item changes')

  // 20 ms into the notice, revert draft B -> A via real onItemEdited (no new cleanup watcher)
  await clock.advance(20)
  itemComparisons = 0
  item.editorText = 'A'
  onItemEdited(0, 'A')
  expect(itemComparisons, 'reverting via onItemEdited during unsaved notice does zero item comparisons').toBe(0)

  // Still up at 1,200 ms describing the completed check accurately, expires cleanly at 2,000 ms
  await clock.advance(1_180)
  expect(sign.state()?.kind).toBe('unsaved')
  expect(sign.state()?.text).toBe('Found unsaved item changes')
  await clock.advance(SYNC_SIGN_CHECKED_MS - 1_200)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Neither a later notification nor 60 s earns late green
  syncWork.notifyChange()
  await clock.advance(60_000)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(clock.totalTimersArmed() - armsBeforeWake).toBe(2)
  expect(history.map(s => (s ? `${s.kind}:${s.text}` : null))).toEqual([
    'unsaved:Found unsaved item changes',
    null,
  ])
})

test('extracted route gate replay: startup writeUserInfo (wrapped setDoc) overlapping cached launch confirmation does not surface 500 ms wait for a held ordinary saveItem', async () => {
  for (const mode of ['step0-release-at-1100ms', 'writeUserInfo-finishes-after-save-starts'] as const) {
    const clock = createClock()
    const syncWork = createSyncWorkTracker()
    const saveTasks = createSaveTaskCounter()
    const history: Array<SyncSignState | null> = []
    let serverOpsInFlight = 0
    const trackServerOp = <F extends (...args: any[]) => Promise<any>>(fn: F) =>
      wrapServerOp(fn, {
        onEnter: () => {
          serverOpsInFlight++
        },
        onExit: () => {
          serverOpsInFlight--
        },
        tracker: syncWork,
      })

    const { itemWritePending, unsaved } = makeRouteUnsaved(
      removeZWSP,
      hasChangedAttrs,
      hasPendingItemWrite,
      hasUnsavedAttr,
      stripAttrToken,
      false,
      false,
      lodash,
    )
    const item: any = {
      id: 'i-page',
      savedId: 'doc-page',
      text: '#item\ninitial',
      savedText: '#item\ninitial',
      editing: false,
      editorText: null,
      saving: false,
      saveTask: null,
      unackedWrites: [] as unknown[],
      time: 100,
      savedTime: 100,
      editable: true,
      shared: null,
      attr: null,
      savedAttr: null,
    }
    const items = [item]
    const indexFromId = new Map<string, number>([[item.id, 0]])
    const onSaveDone = makeRouteOnSaveDone(async (x: any) => x, indexFromId, items, lodash, stripAttrToken)

    const sign = createRouteSyncSign({
      clock,
      syncWork,
      items,
      itemWritePending,
      unsaved,
      context: { eligible: true, visible: true, suppressed: true },
      onChange: s => history.push(s),
    })

    // Startup writeUserInfo (wrapped setDoc -> rawOpsCount = 1)
    const userInfoAck = deferred<void>()
    const wrappedSetDoc = trackServerOp(() => userInfoAck.promise)
    const userInfoPromise = wrappedSetDoc()
    expect(syncWork.rawOpsCount()).toBe(1)
    expect(serverOpsInFlight).toBe(1)

    // Cached first snapshot arrives while !confirmed and loadingVisible = true
    await clock.advance(11)
    let receipt = receiveSnapshot({ n: 0, current: false }, true)
    sign.onReceipt(receipt)

    // Server confirms corpus 16 ms later while writeUserInfo is still awaiting ack
    await clock.advance(16)
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)

    // Loader clears
    await clock.advance(73)
    const tLive = clock.now()
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()

    // Ordinary held saveItem at +120 ms (real extracted route saveItem + wrapped updateDoc + pending-write snapshot)
    await clock.advance(120)
    const itemAck = deferred<void>()
    const wrappedUpdateDoc = trackServerOp(() => itemAck.promise)
    const saveItem = makeRouteSaveItem(
      lodash,
      false,
      syncWork,
      saveTasks,
      items,
      indexFromId,
      () => true,
      () => Promise.resolve(),
      () => false,
      () => {},
      () => 200,
      () => {},
      () => {},
      (a: any) => a,
      onSaveDone,
      async (x: any) => x,
      () => {},
      wrappedUpdateDoc,
      () => Promise.resolve(),
      () => ({}),
      () => ({}),
      {},
      { uid: 'u1' },
      () => 'ts',
      { onHistoryStored: () => {} },
      () => {},
    )
    item.text = '#item\nordinary edit past old 500 ms grace'
    const savePromise = saveItem(item.id, false)
    await clock.flushMicrotasks()
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onApplied(receipt, false)

    if (mode === 'writeUserInfo-finishes-after-save-starts') {
      await clock.advance(30)
      userInfoAck.resolve()
      await userInfoPromise
      await clock.flushMicrotasks()
    }

    // Past 500 ms from cached snapshot and past +800 ms hold: MUST remain completely silent
    await clock.advance(mode === 'writeUserInfo-finishes-after-save-starts' ? 770 : 800)
    expect(sign.state(), `${mode}: held ordinary saveItem must stay silent past 500 ms and 800 ms`).toBeNull()
    expect(history).toEqual([])

    if (mode === 'step0-release-at-1100ms') {
      await clock.advance(80)
      userInfoAck.resolve()
      itemAck.resolve()
      await Promise.all([userInfoPromise, savePromise])
      await clock.flushMicrotasks()
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, true)
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
      expect(serverOpsInFlight).toBe(0)
      expect(history).toEqual([])
    } else {
      const rem = tLive + (SYNC_SIGN_ORDINARY_MS - 16) - clock.now()
      await clock.advance(rem - 1)
      expect(sign.state()).toBeNull()
      await clock.advance(1)
      expect(sign.state()?.kind).toBe('unconfirmed')
      expect(sign.state()?.elapsed).toBe(' 10s')
      itemAck.resolve()
      await savePromise
      await clock.flushMicrotasks()
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, true)
      expect(sign.state()?.kind).toBe('checked')
      expect(sign.state()?.text).toBe('Synced in 10s')
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
      expect(serverOpsInFlight).toBe(0)
    }
  }
})

// --- Round 72 blocking 2: ordinary blind-failure repair after failed wake must not inherit 500 ms rule or shown, plus controls ---

function setupBlindFailureRenewedRed() {
  const clock = createClock()
  const syncWork = createSyncWorkTracker()
  const blindFailures = createBlindFailureTracker(() => syncWork.notifyChange())
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createRouteSyncSign({
    clock,
    syncWork,
    blindFailures,
    onChange: s => history.push(s),
  })
  const nextReceipt = (fromCache: boolean) => {
    receipt = receiveSnapshot(receipt, fromCache)
    sign.onReceipt(receipt)
    return receipt
  }
  const r0 = nextReceipt(false)
  sign.onConfirmed()
  sign.onApplied(r0, true)

  // Fail application of doc-1, then dismiss initial red
  const rFail = nextReceipt(false)
  blindFailures.note('doc-1', rFail.n)
  syncWork.reportFailure(SYNC_FAILURE_TEXT.apply, syncWork.generation(), rFail.n)
  const red1 = sign.state()!
  expect(red1.kind).toBe('failed')
  expect(red1.text).toBe(SYNC_FAILURE_TEXT.apply)
  sign.dismiss(red1)
  expect(sign.state()).toBeNull()

  return { clock, syncWork, blindFailures, history, sign, nextReceipt }
}

test('round 72 blocking 2: ordinary repair after failed wake (real blind-failure tracker) dismissed at 110 ms stays quiet through 500 ms and 600 ms with no grey or green, and crosses 9,999 to 10,000 ms if held', async () => {
  // 1. Exact reviewer replay: dismiss renewed red 110 ms into repair, clear failure and apply at 600 ms -> completely quiet
  {
    const { clock, blindFailures, history, sign, nextReceipt } = setupBlindFailureRenewedRed()

    // Wake with failure still outstanding -> read and snapshots-in-sync finish, renewed red stays up
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    const red2 = sign.state()!
    expect(red2.kind).toBe('failed')
    expect(red2.text).toBe(SYNC_FAILURE_TEXT.apply)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()?.kind).toBe('failed')

    // Wait 15 s, then start an ordinary receipt repairing doc-1, dismiss red 110 ms into it
    await clock.advance(15_000)
    history.length = 0
    const rRepair = nextReceipt(false)
    await clock.advance(110)
    const tDismiss = clock.now()
    sign.dismiss(red2)
    expect(sign.state(), 'ordinary repair dismissed at 110 ms must stay silent').toBeNull()
    expect(clock.activeDeadlines(), 'ordinary repair must arm 9,890 ms to 10 s, never 390 ms').toEqual([
      tDismiss + (SYNC_SIGN_ORDINARY_MS - 110),
    ])

    // Past 500 ms total: still quiet (never grey); clear failure and apply at 600 ms: still quiet (never green)
    await clock.advance(SYNC_SIGN_DELAY_MS - 110)
    expect(sign.state(), 'ordinary repair must not show grey at 500 ms').toBeNull()
    await clock.advance(100)
    blindFailures.clear('doc-1', rRepair.n)
    sign.onApplied(rRepair, true)
    expect(sign.state(), 'ordinary repair applied at 600 ms must not show green').toBeNull()
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(
      history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}${s.secondary ? `|${s.secondary}` : ''}` : null)),
    ).toEqual([`failed:${SYNC_FAILURE_TEXT.apply}|${SYNC_SIGN_WAIT_TEXT.syncing}`, null])
  }

  // 2. Same order held across 9,999 -> 10,000 ms: yellow directly at 10 s, then Synced in 10s on repair
  {
    const { clock, blindFailures, history, sign, nextReceipt } = setupBlindFailureRenewedRed()
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    const red2 = sign.state()!
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(15_000)
    history.length = 0

    const rRepair = nextReceipt(false)
    await clock.advance(110)
    sign.dismiss(red2)
    await clock.advance(SYNC_SIGN_ORDINARY_MS - 110 - 1)
    expect(sign.state(), 'silent at 9,999 ms').toBeNull()
    await clock.advance(1)
    expect(sign.state()?.kind).toBe('unconfirmed')
    expect(sign.state()?.elapsed).toBe(' 10s')
    blindFailures.clear('doc-1', rRepair.n)
    sign.onApplied(rRepair, true)
    expect(sign.state()?.kind).toBe('checked')
    expect(sign.state()?.text).toBe('Synced in 10s')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(
      history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}${s.secondary ? `|${s.secondary}` : ''}` : null)),
    ).toEqual([
      `failed:${SYNC_FAILURE_TEXT.apply}|${SYNC_SIGN_WAIT_TEXT.syncing}`,
      null,
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'checked:Synced in 10s',
      null,
    ])
  }
})

test('round 72 blocking 2 (retryable refusal): failed wake with retryable refusal -> cache and server recovery while doc still owes repair -> ordinary repair dismissed at 110 ms does not expose wait immediately', async () => {
  const { clock, blindFailures, history, sign, nextReceipt } = setupBlindFailureRenewedRed()

  // Wake with failure still outstanding -> retryable refusal sets doubt/shown while red stays up
  const w = deferred<void>()
  sign.onWakeStart(w.promise)
  const red2 = sign.state()!
  expect(red2.kind).toBe('failed')
  w.reject({ code: 'unavailable' })
  await clock.flushMicrotasks()
  expect(sign.state()?.kind).toBe('failed')

  // Cache receipt and server recovery while doc-1 still owes repair (clears doubt, keeps red up)
  nextReceipt(true)
  const rRecover = nextReceipt(false)
  sign.onApplied(rRecover, true)
  expect(sign.state()?.kind).toBe('failed')
  expect(blindFailures.hasAny()).toBe(true)

  // Ordinary repair receipt -> dismiss red at 110 ms -> must NOT expose a wait immediately at 110 ms
  history.length = 0
  const rRepair = nextReceipt(false)
  await clock.advance(110)
  const tDismiss = clock.now()
  sign.dismiss(red2)
  expect(sign.state(), 'dismissing red at 110 ms after retryable refusal recovery must NOT expose wait immediately').toBeNull()
  expect(clock.activeDeadlines()).toEqual([tDismiss + (SYNC_SIGN_ORDINARY_MS - 110)])

  await clock.advance(SYNC_SIGN_DELAY_MS - 110)
  expect(sign.state()).toBeNull()
  await clock.advance(100)
  blindFailures.clear('doc-1', rRepair.n)
  sign.onApplied(rRepair, true)
  expect(sign.state()).toBeNull()
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(
    history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}${s.secondary ? `|${s.secondary}` : ''}` : null)),
  ).toEqual([`failed:${SYNC_FAILURE_TEXT.apply}|${SYNC_SIGN_WAIT_TEXT.syncing}`, null])
})

test('round 72 control: ordinary blind-failure repair after dismissing renewed red first crosses 9,999 to 10,000 ms and earns green on settlement', async () => {
  const { clock, blindFailures, history, sign, nextReceipt } = setupBlindFailureRenewedRed()
  const w = deferred<void>()
  sign.onWakeStart(w.promise)
  const red2 = sign.state()!
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  await clock.advance(15_000)

  // Dismiss renewed red BEFORE repair starts
  sign.dismiss(red2)
  expect(sign.state()).toBeNull()
  history.length = 0

  const rRepair = nextReceipt(false)
  await clock.advance(SYNC_SIGN_ORDINARY_MS - 1)
  expect(sign.state()).toBeNull()
  await clock.advance(1)
  expect(sign.state()?.kind).toBe('unconfirmed')
  expect(sign.state()?.elapsed).toBe(' 10s')

  blindFailures.clear('doc-1', rRepair.n)
  sign.onApplied(rRepair, true)
  expect(sign.state()?.kind).toBe('checked')
  expect(sign.state()?.text).toBe('Synced in 10s')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
    'checked:Synced in 10s',
    null,
  ])
})

test('round 72 control: unresolved blind failure still resurfaces red on wake and after dismissing red without repairing the doc', async () => {
  const { clock, blindFailures, history, sign, nextReceipt } = setupBlindFailureRenewedRed()

  // Fresh wake with unresolved doc-1 surfaces red immediately (never green)
  const w = deferred<void>()
  sign.onWakeStart(w.promise)
  const red2 = sign.state()!
  expect(red2.kind).toBe('failed')
  expect(red2.text).toBe(SYNC_FAILURE_TEXT.apply)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()?.kind).toBe('failed')

  // Dismiss renewed red, apply a later receipt that does NOT clear doc-1, then run another wake -> resurfaces red
  sign.dismiss(red2)
  expect(sign.state()).toBeNull()
  history.length = 0
  const rOther = nextReceipt(false)
  await clock.advance(SYNC_SIGN_ORDINARY_MS)
  sign.onApplied(rOther, true)
  expect(blindFailures.hasAny()).toBe(true)
  expect(sign.state()?.kind, 'unresolved blind failure resurfaces red instead of green').toBe('failed')
  expect(sign.state()?.text).toBe(SYNC_FAILURE_TEXT.apply)
  expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
})

test('extracted route (round 74 point 2): wait1 diagnostic emits one bounded line at 60 s across 7m wait and replacement read, samples current predicates independently of latched workBlocked, enforces cap/expiry/owner exclusion, and scans once per line with zero keystroke scans', async () => {
  const OWNER = 'owner_diag_test'
  const makeOwner = (patch: Partial<PersonalOwnerState> = {}): PersonalOwnerState => ({
    ownerUid: OWNER,
    authStateReceived: true,
    confirmedUid: OWNER,
    currentUid: OWNER,
    actingUid: OWNER,
    signedIn: true,
    fixed: false,
    sharedOrigin: false,
    admin: false,
    anonymous: false,
    readonly: false,
    signingIn: false,
    signingOut: false,
    signedOut: false,
    accountLeft: false,
    ...patch,
  })
  const { editorUnsaved, itemWritePending, unsaved } = makeRouteUnsaved(
    removeZWSP,
    hasChangedAttrs,
    hasPendingItemWrite,
    hasUnsavedAttr,
    stripAttrToken,
    false,
    false,
    lodash,
  )
  const makeItem = (id: string, text = '#note\nsaved body') => ({
    id,
    savedId: id as string | null,
    text,
    savedText: text,
    editing: false,
    editorText: null as string | null,
    saving: false,
    saveTask: undefined as unknown,
    unackedWrites: [] as unknown[],
    editable: true,
    shared: null,
    attr: { editable: true },
    savedAttr: { editable: true },
  })
  const makeOnItemEdited = extractOnItemEditedFactory()

  // 1. Create/hold/return 7m scenario + replacement read -> emits ONE valid wait1 line at 60 s,
  //    single pass over items & holds, zero keystroke scans
  {
    const clock = createClock()
    let wallNow = SYNC_WAIT_DIAG_END_MS - 3_600_000
    const syncWork = createSyncWorkTracker()
    const { reloadHolds, holdReload } = makeRouteHoldReload(syncWork)
    const deferrals = new Map<string, number>()
    const blindFailures = createBlindFailureTracker(() => syncWork.notifyChange())
    const deleteHolds = { hasUnsettled: () => false }
    const hiddenIngress = createHiddenIngress()
    const hiddenPersistence = {
      owesAppState: () => false,
      hasFailedAppState: () => false,
      isSavingAppState: () => false,
    }
    const items = [makeItem('i-open', '#open\nbody'), makeItem('i-closed', '#closed\nbody')]
    const item = items[0]
    item.editing = true
    item.editorText = '#open\nbody + draft'
    let itemWriteChecks = 0
    let draftChecks = 0
    const warns: string[] = []
    const syncWaitDiag = makeRouteSyncWaitDiag(
      createSyncWaitDiag,
      readSyncWaitRouteFacts,
      { now: () => wallNow },
      () => isPersonalOwner(makeOwner()),
      (line: string) => warns.push(line),
      syncWork,
      false,
      hiddenPersistence,
      () => hiddenPersistence.owesAppState(),
      hiddenIngress,
      deferrals,
      blindFailures,
      deleteHolds,
      true,
      items,
      (it: any) => {
        itemWriteChecks++
        return itemWritePending(it)
      },
      (it: any) => {
        draftChecks++
        return editorUnsaved(it)
      },
      reloadHolds,
      true,
      {
        _pusher_holds: {
          held: Object.assign(Object.create(null), { 'i-open': () => {} }),
          waiting: Object.assign(Object.create(null), { 'i-open': 1 }),
          pushing: Object.create(null),
        },
      },
    )
    const sign = createRouteSyncSign({
      clock,
      syncWork,
      reloadHolds,
      deferrals,
      blindFailures,
      deleteHolds,
      ingress: hiddenIngress,
      hiddenPersistence,
      items,
      itemWritePending,
      unsaved,
      syncWaitDiag,
    })
    const onItemEdited = makeOnItemEdited(0, items, unsaved, syncWork, sign)
    let receipt: Receipt = { n: 0, current: false }
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }
    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // 100 idle keystrokes -> zero diagnostic scans and zero warnings
    for (let i = 0; i < 100; i++) {
      item.editorText = `#open\nbody + draft ${i}`
      onItemEdited(0, item.editorText)
    }
    expect(itemWriteChecks).toBe(0)
    expect(draftChecks).toBe(0)
    expect(warns).toEqual([])

    const releaseHold1 = holdReload(item.id, '#open')
    sign.setContext({ eligible: true, visible: false, suppressed: false })
    await clock.advance(54_098)
    sign.setContext(LIVE)
    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    await clock.advance(1_292)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()

    await clock.advance(60_000 - 1_292 - 1)
    expect(warns, 'no line before 60 s').toEqual([])
    await clock.advance(1)
    expect(warns, 'exact single wait1 line at 60 s').toHaveLength(1)
    expect(warns[0].length).toBeLessThan(200)
    expect(SYNC_WAIT_DIAG_RE.test(warns[0])).toBe(true)
    expect(itemWriteChecks, 'one pass over 2 items').toBe(2)
    expect(draftChecks, 'only open item checked for dirty draft').toBe(1)
    expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({
      ageMs: 60_000,
      confirmed: true,
      current: true,
      latestConfirmed: true,
      inCache: false,
      doubt: false,
      wakePhase: 'idle',
      endingDue: true,
      workBlocked: true,
      activeTasks: false,
      rawOps: false,
      hiddenSaving: false,
      hiddenOwed: false,
      hiddenGate: 'writable',
      deferred: false,
      blind: false,
      deleteCommand: false,
      pendingWrite: false,
      openEditor: true,
      dirtyDraft: true,
      holdOpen: 'w',
      holdOther: '-',
    })

    // Replacement read + 6 confirming receipts through 461 s -> still only 1 line and no second scan
    const w2 = deferred<void>()
    sign.onWakeStart(w2.promise)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    for (let i = 0; i < 6; i++) {
      await clock.advance(10_000)
      const rNext = nextReceipt(false)
      sign.onApplied(rNext, true)
      sign.onSnapshotsInSync()
    }
    await clock.advance(461_000 - 120_000)
    expect(sign.state()?.elapsed).toBe(' 7m')
    expect(warns).toHaveLength(1)
    expect(itemWriteChecks).toBe(2)

    // 2. Latched workBlocked with NO remaining cause (hold dropped silently without notifyChange):
    //    finish episode 1, start episode 2, latch workBlocked, silently remove hold before 60 s -> wb=1 with rho=- rhe=-
    releaseHold1()
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()

    const hold2 = { id: 'closed-item', name: '#closed' }
    reloadHolds.add(hold2)
    const w3 = deferred<void>()
    sign.onWakeStart(w3.promise)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync() // latches workBlocked=true because hold2 is present
    reloadHolds.delete(hold2) // dropped WITHOUT notifyChange() -> latch stays true while current predicate is clear
    item.editing = false
    item.editorText = null
    await clock.advance(60_000)
    expect(warns).toHaveLength(2)
    expect(parseSyncWaitDiagLine(warns[1])).toMatchObject({
      ageMs: 60_000,
      workBlocked: true,
      pendingWrite: false,
      openEditor: false,
      dirtyDraft: false,
      holdOpen: '-',
      holdOther: '-',
    })

    // 3. Third episode emits 3rd line; 4th episode hits per-load cap of 3 with zero extra scan
    syncWork.notifyChange()
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    const releaseHold3 = holdReload('i-closed', '#closed')
    const w4 = deferred<void>()
    sign.onWakeStart(w4.promise)
    w4.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(60_000)
    expect(warns).toHaveLength(3)
    expect(parseSyncWaitDiagLine(warns[2])).toMatchObject({ holdOpen: '-', holdOther: 'u' })

    const checksAtCap = itemWriteChecks
    releaseHold3()
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    holdReload('i-closed', '#closed')
    const w5 = deferred<void>()
    sign.onWakeStart(w5.promise)
    w5.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(60_000)
    expect(warns, 'per-load cap of 3 holds').toHaveLength(3)
    expect(itemWriteChecks, 'capped wait performs zero scans').toBe(checksAtCap)
    expect(warns.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(597)
  }

  // 4. Route owner exclusions (other-user, readonly, shared-origin; full owner table including signingOut/accountLeft is in sync_green_diag.spec.ts) and expiry -> zero lines, zero scans
  for (const mode of ['other-user', 'readonly', 'shared-origin', 'expired'] as const) {
    const clock = createClock()
    const wallNow = mode === 'expired' ? SYNC_WAIT_DIAG_END_MS : SYNC_WAIT_DIAG_END_MS - 1_000
    const syncWork = createSyncWorkTracker()
    const reloadHolds = new Set([{ id: 'h1', name: '#h1' }])
    const items = [makeItem('h1')]
    let scans = 0
    const warns: string[] = []
    const ownerPatch: Partial<PersonalOwnerState> =
      mode === 'other-user'
        ? { currentUid: 'visitor', actingUid: 'visitor', confirmedUid: 'visitor' }
        : mode === 'readonly'
          ? { readonly: true }
          : mode === 'shared-origin'
            ? { sharedOrigin: true }
            : {}
    const syncWaitDiag = makeRouteSyncWaitDiag(
      createSyncWaitDiag,
      readSyncWaitRouteFacts,
      { now: () => wallNow },
      () => isPersonalOwner(makeOwner(ownerPatch)),
      (line: string) => warns.push(line),
      syncWork,
      false,
      { owesAppState: () => false, hasFailedAppState: () => false, isSavingAppState: () => false },
      () => false,
      createHiddenIngress(),
      new Map<string, number>(),
      createBlindFailureTracker(),
      { hasUnsettled: () => false },
      true,
      items,
      (it: any) => {
        scans++
        return itemWritePending(it)
      },
      editorUnsaved,
      reloadHolds,
      true,
      {},
    )
    const sign = createRouteSyncSign({ clock, syncWork, reloadHolds, items, itemWritePending, unsaved, syncWaitDiag })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred<void>()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(60_000)
    expect(warns, `${mode}: emits zero lines`).toEqual([])
    expect(scans, `${mode}: performs zero scans`).toBe(0)
  }

  // 5. Getter safety at window, map, and entry levels (with and without holds) + pre-cap owner/cutoff recheck
  {
    const runRouteDiagAt60s = async (opts: {
      readonly withHold: boolean
      readonly isClient?: boolean
      readonly windowObj: Record<string, unknown>
      readonly onSampleItem?: () => void
      readonly isOwnerNow?: () => boolean
      readonly wallNow?: () => number
    }) => {
      const clock = createClock()
      const syncWork = createSyncWorkTracker()
      const reloadHolds = new Set<{ id: string; name: string }>()
      const items = [makeItem('i-open', '#open\nbody')]
      items[0].editing = true
      items[0].editorText = '#open\nbody + draft'
      if (opts.withHold) reloadHolds.add({ id: 'i-open', name: '#open' })
      const warns: string[] = []
      const syncWaitDiag = makeRouteSyncWaitDiag(
        createSyncWaitDiag,
        readSyncWaitRouteFacts,
        { now: opts.wallNow ?? (() => SYNC_WAIT_DIAG_END_MS - 1_000) },
        opts.isOwnerNow ?? (() => isPersonalOwner(makeOwner())),
        (line: string) => warns.push(line),
        syncWork,
        false,
        { owesAppState: () => false, hasFailedAppState: () => false, isSavingAppState: () => false },
        () => false,
        createHiddenIngress(),
        new Map<string, number>(),
        createBlindFailureTracker(),
        { hasUnsettled: () => false },
        true,
        items,
        (it: any) => {
          opts.onSampleItem?.()
          return itemWritePending(it)
        },
        editorUnsaved,
        reloadHolds,
        opts.isClient ?? true,
        opts.windowObj,
      )
      const sign = createRouteSyncSign({ clock, syncWork, reloadHolds, items, itemWritePending, unsaved, syncWaitDiag })
      const r0 = receiveSnapshot({ n: 0, current: false }, false)
      sign.onReceipt(r0)
      sign.onConfirmed()
      sign.onApplied(r0, true)

      const w = deferred<void>()
      sign.onWakeStart(w.promise)
      w.resolve()
      await clock.flushMicrotasks()
      if (opts.withHold) sign.onSnapshotsInSync()
      await clock.advance(60_000)
      return { warns, diag: syncWaitDiag }
    }

    // 5a. Zero holds (missing in-sync callback) + throwing getter on window._pusher_holds -> 0 calls, line emitted with rho=- rhe=-
    for (const throws of [true, false] as const) {
      let winGetterCalls = 0
      const win: Record<string, unknown> = {}
      Object.defineProperty(win, '_pusher_holds', {
        configurable: true,
        get() {
          winGetterCalls++
          if (throws) throw new Error('window getter boom')
          return { held: {}, waiting: {}, pushing: {} }
        },
      })
      const { warns } = await runRouteDiagAt60s({ withHold: false, windowObj: win })
      expect(winGetterCalls, `no-hold window getter (throws=${throws}) must not run`).toBe(0)
      expect(warns, `no-hold window getter (throws=${throws}) still emits wait1 line`).toHaveLength(1)
      expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({ wakePhase: 'awaiting_sync', holdOpen: '-', holdOther: '-' })
    }

    // 5b. With hold + getter on window._pusher_holds (throwing and non-throwing) -> 0 calls, line emitted with rho=u
    for (const throws of [true, false] as const) {
      let winGetterCalls = 0
      const win: Record<string, unknown> = {}
      Object.defineProperty(win, '_pusher_holds', {
        configurable: true,
        get() {
          winGetterCalls++
          if (throws) throw new Error('window getter boom')
          return {
            held: Object.assign(Object.create(null), { 'i-open': () => {} }),
            waiting: Object.assign(Object.create(null), { 'i-open': 1 }),
            pushing: Object.create(null),
          }
        },
      })
      const { warns } = await runRouteDiagAt60s({ withHold: true, windowObj: win })
      expect(winGetterCalls, `with-hold window getter (throws=${throws}) must not run`).toBe(0)
      expect(warns, `with-hold window getter (throws=${throws}) still emits wait1 line`).toHaveLength(1)
      expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({ holdOpen: 'u', holdOther: '-' })
    }

    // Non-client (isClient=false) with hold + window getter -> 0 calls, line emitted with rho=u
    {
      let nonClientCalls = 0
      const win: Record<string, unknown> = {}
      Object.defineProperty(win, '_pusher_holds', {
        configurable: true,
        get() {
          nonClientCalls++
          throw new Error('non-client getter boom')
        },
      })
      const { warns } = await runRouteDiagAt60s({ withHold: true, isClient: false, windowObj: win })
      expect(nonClientCalls, 'non-client must not touch window._pusher_holds').toBe(0)
      expect(warns).toHaveLength(1)
      expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({ holdOpen: 'u', holdOther: '-' })
    }

    // 5c. With hold + getter on each map (_pusher_holds.held / waiting / pushing) -> 0 calls, line emitted with rho=u
    for (const mapKey of ['held', 'waiting', 'pushing'] as const) {
      let mapGetterCalls = 0
      const holdsObj: Record<string, unknown> = {
        held: Object.assign(Object.create(null), { 'i-open': () => {} }),
        waiting: Object.assign(Object.create(null), { 'i-open': 1 }),
        pushing: Object.create(null),
      }
      Object.defineProperty(holdsObj, mapKey, {
        configurable: true,
        get() {
          mapGetterCalls++
          return Object.assign(Object.create(null), { 'i-open': mapKey === 'held' ? () => {} : 1 })
        },
      })
      const { warns } = await runRouteDiagAt60s({ withHold: true, windowObj: { _pusher_holds: holdsObj } })
      expect(mapGetterCalls, `map getter on ${mapKey} must not run`).toBe(0)
      expect(warns, `map getter on ${mapKey} still emits wait1 line`).toHaveLength(1)
      expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({ holdOpen: 'u', holdOther: '-' })
    }

    // 5d. With hold + getter on an entry (held[id], waiting[id], pushing[id]) -> 0 calls, line emitted with rho=u
    for (const entryMap of ['held', 'waiting', 'pushing'] as const) {
      let entryGetterCalls = 0
      const held = Object.create(null) as Record<string, unknown>
      const waiting = Object.create(null) as Record<string, unknown>
      const pushing = Object.create(null) as Record<string, unknown>
      if (entryMap === 'held') {
        Object.defineProperty(held, 'i-open', {
          configurable: true,
          get() {
            entryGetterCalls++
            return () => {}
          },
        })
        waiting['i-open'] = 1
      } else if (entryMap === 'waiting') {
        held['i-open'] = () => {}
        Object.defineProperty(waiting, 'i-open', {
          configurable: true,
          get() {
            entryGetterCalls++
            return 1
          },
        })
      } else {
        held['i-open'] = () => {}
        Object.defineProperty(pushing, 'i-open', {
          configurable: true,
          get() {
            entryGetterCalls++
            return 1
          },
        })
      }
      const { warns } = await runRouteDiagAt60s({
        withHold: true,
        windowObj: { _pusher_holds: { held, waiting, pushing } },
      })
      expect(entryGetterCalls, `entry getter on ${entryMap}[id] must not run`).toBe(0)
      expect(warns, `entry getter on ${entryMap}[id] still emits wait1 line`).toHaveLength(1)
      expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({ holdOpen: 'u', holdOther: '-' })
    }

    // Known waiting=1 with getter on pushing[id] -> 0 getter calls and preserves wu (not plain w)
    {
      let pushEntryGetterCalls = 0
      const held = Object.assign(Object.create(null), { 'i-open': () => {} })
      const waiting = Object.assign(Object.create(null), { 'i-open': 1 })
      const pushing = Object.create(null) as Record<string, unknown>
      Object.defineProperty(pushing, 'i-open', {
        configurable: true,
        get() {
          pushEntryGetterCalls++
          return 1
        },
      })
      const { warns } = await runRouteDiagAt60s({
        withHold: true,
        windowObj: { _pusher_holds: { held, waiting, pushing } },
      })
      expect(pushEntryGetterCalls, 'pushing[id] getter must not run').toBe(0)
      expect(warns).toHaveLength(1)
      expect(parseSyncWaitDiagLine(warns[0])).toMatchObject({ holdOpen: 'wu', holdOther: '-' })
    }

    // 5e. Pre-cap / pre-warn recheck: owner turning false or clock crossing cutoff during sampling aborts without charging cap
    for (const reason of ['owner-lost', 'cutoff-crossed'] as const) {
      let owner = true
      let wall = SYNC_WAIT_DIAG_END_MS - 1_000
      const { warns, diag } = await runRouteDiagAt60s({
        withHold: true,
        windowObj: {},
        isOwnerNow: () => owner && isPersonalOwner(makeOwner()),
        wallNow: () => wall,
        onSampleItem: () => {
          if (reason === 'owner-lost') owner = false
          else wall = SYNC_WAIT_DIAG_END_MS
        },
      })
      expect(warns, `${reason}: recheck before warn suppresses emission`).toEqual([])
      expect(diag.emittedCount(), `${reason}: recheck before cap does not charge cap`).toBe(0)
    }
  }
})
