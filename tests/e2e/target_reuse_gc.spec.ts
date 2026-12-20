// Multi-tab Firestore LRU garbage-collection vs target-reuse adoption regression:
// - Uses a spec-local helper on primary A (`db._firestoreClient._offlineComponents.gcScheduler`,
//   verified unmangled in the built client chunk): asserts the scheduler is armed and stops it
//   before priming, then in A's capture-phase storage listener on B's exact client-key event that
//   adds reused target X, synchronously queues (1) a pre-adoption IDB sequence read of X and (2)
//   the real collection `g.asyncQueue.enqueue(() => g.localStore.collectGarbage(g.garbageCollector))`
//   strictly ahead of Firestore's bubble listener queueing adoption, with zero global timer hooks
//   and zero manual IDB edits.
// - Verifies the carried GC peer-advertised-target sparing patch (vendor/firebase-firestore-4.17.1-gc-peer-pins.patch)
//   leaves X's persisted sequenceNumber unchanged on B's reuse BEFORE A adopts, causes that same
//   collection to run and delete another cold target while sparing peer-advertised X at its old
//   sequence number, and keeps BOTH windows alive under gc_first, alongside the adopt_first control,
//   the app's own "Last Change" history look-up (`window._show_last_change`), and the fresh-secondary
//   two-listen ordering.
// - Requires strict liveness proofs (never `_server_current` alone): both queues alive
//   (`waitForPendingWrites`), a fresh server marker/row delivered to B through the reused target
//   after collection completes, subsequent writes on both A and B acknowledged by the server,
//   primary lease kept, and zero fatals/warnings.
// Runs in both Chromium and WebKit (`E2E_WEBKIT=1`) at phone width 469x844 via the emulator-only
// `EMULATOR_CACHE_SIZE_KEY` (1 MiB) seam in `src/client-globals.ts`.
import { expect, test, type Browser, type BrowserContext, type ConsoleMessage, type Page } from '@playwright/test'
import { encryptWithSecret } from '../../src/crypto.js'
import { EMULATOR_CACHE_SIZE_KEY, MIN_EMULATOR_CACHE_SIZE_BYTES } from '../../src/e2e_lanes.js'
import { focusMindbox, mindbox } from './editor_helpers.js'
import {
  FAKE_GITHUB_TOKEN,
  firestore,
  secretFor,
  signInRecovering,
  waitForApp,
  type TestUser,
} from './helpers.js'

const PHONE_VIEWPORT = { width: 469, height: 844 }
const CACHE_THRESHOLD_BYTES = MIN_EMULATOR_CACHE_SIZE_BYTES

type FatalHit = {
  kind: 'unhandled' | 'b815' | 'assert' | 'lease' | 'pageerror'
  text: string
}

type PageTracker = {
  fatals: FatalHit[]
}

type TargetRow = {
  targetId: number
  canonicalId: string
  seq: number
}

type LruResults = {
  didRun: boolean
  sequenceNumbersCollected: number
  targetsRemoved: number
  documentsRemoved: number
}

type FullIdbState = {
  dbName: string
  ownerId: string | null
  cacheBytes: number | null
  highestSeqGlobal: number | null
  seqNumInStorage: number | null
  targets: TargetRow[]
  orphanCount: number
  orphanSeqs: number[]
  totalSeqEntries: number
  collectCount: number
  cutoffSeq: number
  clientsInStorage: Record<string, number[]>
}

function makeUser(tag: string): TestUser {
  const safe = tag.replace(/[^a-zA-Z0-9_]/g, '_')
  return {
    uid: `trgc_${safe}`,
    displayName: `TRGC ${safe}`,
    email: `trgc_${safe}@e2e.test`,
  }
}

async function cleanAccount(uid: string) {
  const db = firestore()
  for (const col of ['items', 'history', 'instances'] as const) {
    const docs = (await db.collection(col).where('user', '==', uid).get()).docs
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch()
      for (const d of docs.slice(i, i + 400)) batch.delete(d.ref)
      await batch.commit()
    }
  }
  await db.collection('users').doc(uid).delete().catch(() => {})
}

// Seed pinned ~1.25 MiB encrypted items in `items` so remoteDocumentGlobal.byteSize stays > 1 MiB
// across all collections without creating blob orphan entries in targetDocuments.
async function seedPinnedBigItems(user: TestUser, secret: string, count = 20, bodyKb = 48): Promise<{ noteId: string; baseTime: number }> {
  const db = firestore()
  const baseTime = Date.now() - 10 * 60_000
  const pad = 'x'.repeat(bodyKb * 1024)
  const batch = db.batch()
  let noteId = ''
  for (let i = 1; i <= count; i++) {
    const label = i === 1 ? '#trgc_note_1' : `#trgc_big_${i}`
    const text = i === 1 ? `${label}\ninitial` : `${label}\n${pad.slice(0, bodyKb * 1024 - 32)}_${i}`
    const cipher = await encryptWithSecret(JSON.stringify({ text, attr: {} }), secret)
    const ref = db.collection('items').doc()
    if (i === 1) noteId = ref.id
    const itemTime = i === 1 ? baseTime + (count + 1) * 1000 : baseTime + i * 1000
    batch.set(ref, { user: user.uid, time: itemTime, cipher })
  }
  await batch.commit()
  return { noteId, baseTime }
}

// Seed distinct authorized history documents disjoint from the app's normal listens.
async function seedHistoryTargets(uid: string, prefix: string, count = 20): Promise<string[]> {
  const db = firestore()
  const ids: string[] = []
  const batch = db.batch()
  for (let i = 0; i < count; i++) {
    const id = `${prefix}_t${String(i).padStart(2, '0')}`
    ids.push(id)
    batch.set(db.collection('history').doc(id), {
      user: uid,
      attr: {},
      marker: `init_${i}`,
      seqIdx: i,
    })
  }
  await batch.commit()
  return ids
}

function attachTracker(page: Page): PageTracker {
  const tr: PageTracker = { fatals: [] }

  page.on('dialog', d => {
    void d.accept().catch(() => {})
  })

  page.on('pageerror', err => {
    tr.fatals.push({ kind: 'pageerror', text: err.stack || err.message || String(err) })
  })

  page.on('console', (msg: ConsoleMessage) => {
    const text = msg.text()
    if (text.includes('INTERNAL UNHANDLED ERROR')) tr.fatals.push({ kind: 'unhandled', text })
    else if (text.includes('(ID: b815)')) tr.fatals.push({ kind: 'b815', text })
    else if (text.includes('INTERNAL ASSERTION FAILED')) tr.fatals.push({ kind: 'assert', text })
    else if (text.includes('Failed to obtain primary lease')) tr.fatals.push({ kind: 'lease', text })
  })

  return tr
}

// Installed ONLY on pageA before Firestore loads:
// 1) Registers a capture-phase 'storage' listener BEFORE Firestore registers its bubble listener
//    (zero global setTimeout/clearTimeout interception and no debug-log monkeypatching).
// 2) After initialization, initAndStopScheduler() grabs db._firestoreClient._offlineComponents.gcScheduler,
//    verifies it is armed, and stops it before priming.
// 3) Supports two forced orderings:
//    - 'gc_first': on B's exact client-key storage event adding targetId, synchronously queues
//      (a) a pre-adoption IDB sequence read of targetId and (b) the real collection
//      `g.asyncQueue.enqueue(() => g.localStore.collectGarbage(g.garbageCollector))` ahead of
//      Firestore's bubble listener.
//    - 'gc_after_two_listens': buffers a fresh secondary B's non-empty client-key storage events
//      until B advertises BOTH the shared active targetId AND a newly allocated targetId, then
//      synchronously queues real collection on A's AsyncQueue and replays the buffered events so
//      adoption runs strictly after collection.
async function installPrimaryOrderHooks(pageA: Page) {
  await pageA.addInitScript(() => {
    if (window !== window.top || !location.protocol.startsWith('http')) return

    let scheduler: any = null
    let pausedRefreshOp: (() => Promise<void>) | null = null

    const findRefreshOps = (): any[] => {
      if (!scheduler?.asyncQueue) return []
      const ops: any[] = []
      for (const v of Object.values(scheduler.asyncQueue)) {
        if (!Array.isArray(v)) continue
        for (const op of v) {
          if (op?.timerId === 'client_metadata_refresh') ops.push(op)
        }
      }
      return ops
    }

    const readTargetSeqById = async (dbName: string, targetId: number): Promise<number | null> => {
      const openReq = indexedDB.open(dbName)
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        openReq.onsuccess = () => resolve(openReq.result)
        openReq.onerror = () => reject(openReq.error)
      })
      try {
        const tx = db.transaction(['targets'], 'readonly')
        const row = await new Promise<any>((resolve, reject) => {
          const req = tx.objectStore('targets').get(targetId)
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        return typeof row?.lastListenSequenceNumber === 'number' ? Number(row.lastListenSequenceNumber) : null
      } finally {
        db.close()
      }
    }

    let replaying = false
    const bufferedEvents: { key: string; oldValue: string | null; newValue: string | null }[] = []

    const captureState = {
      mode: 'off' as 'off' | 'gc_first' | 'observe_only' | 'gc_after_two_listens',
      targetId: -1,
      peerKey: '',
      ownKey: '',
      sharedTargetId: -1,
      knownTargetIds: new Set<number>(),
      dbName: '',
      fired: false,
      sawTargetEvent: false,
      capturedPeerKey: null as string | null,
      capturedNewTargetId: null as number | null,
      preAdoptPromise: null as Promise<number | null> | null,
      preGcTwoListenPromise: null as Promise<{ newTargetSeq: number | null; sharedTargetSeq: number | null }> | null,
      gcPromise: null as Promise<any> | null,
    }

    window.addEventListener(
      'storage',
      (ev: StorageEvent) => {
        if (replaying) return
        if (ev.storageArea !== localStorage) return
        if (typeof ev.key !== 'string') return

        if (captureState.mode === 'gc_after_two_listens' && !captureState.fired && ev.key.startsWith('firestore_mutations_')) {
          ev.stopImmediatePropagation()
          bufferedEvents.push({ key: ev.key, oldValue: ev.oldValue, newValue: ev.newValue })
          return
        }

        if (!ev.key.startsWith('firestore_clients_') || typeof ev.newValue !== 'string') return

        let ids: number[] = []
        try {
          const parsed = JSON.parse(ev.newValue)
          if (Array.isArray(parsed?.activeTargetIds)) ids = parsed.activeTargetIds.map(Number)
        } catch {
          return
        }

        if (captureState.mode === 'gc_after_two_listens') {
          if (captureState.ownKey && ev.key === captureState.ownKey) return
          if (captureState.fired || ids.length === 0) return
          ev.stopImmediatePropagation()
          bufferedEvents.push({ key: ev.key, oldValue: ev.oldValue, newValue: ev.newValue })
          const newId = ids.find(id => id !== captureState.sharedTargetId && !captureState.knownTargetIds.has(id))
          if (ids.includes(captureState.sharedTargetId) && newId !== undefined) {
            if (!scheduler) throw new Error('gcScheduler not initialized before gc_after_two_listens trigger')
            captureState.fired = true
            captureState.sawTargetEvent = true
            captureState.capturedPeerKey = ev.key
            captureState.capturedNewTargetId = newId
            const g = scheduler
            const dbName = captureState.dbName
            const sharedId = captureState.sharedTargetId
            captureState.preGcTwoListenPromise = g.asyncQueue.enqueue(async () => ({
              newTargetSeq: await readTargetSeqById(dbName, newId),
              sharedTargetSeq: await readTargetSeqById(dbName, sharedId),
            }))
            captureState.gcPromise = g.asyncQueue.enqueue(() => g.localStore.collectGarbage(g.garbageCollector))
            replaying = true
            try {
              for (const b of bufferedEvents.splice(0)) {
                window.dispatchEvent(
                  new StorageEvent('storage', {
                    key: b.key,
                    oldValue: b.oldValue,
                    newValue: b.newValue,
                    storageArea: localStorage,
                  })
                )
              }
            } finally {
              replaying = false
            }
          }
          return
        }

        if (!captureState.peerKey || ev.key !== captureState.peerKey) return
        let prevIds: number[] = []
        if (typeof ev.oldValue === 'string') {
          try {
            const prevParsed = JSON.parse(ev.oldValue)
            if (Array.isArray(prevParsed?.activeTargetIds)) prevIds = prevParsed.activeTargetIds.map(Number)
          } catch {}
        }
        if (captureState.targetId <= 0 || !ids.includes(captureState.targetId) || prevIds.includes(captureState.targetId)) return
        captureState.sawTargetEvent = true
        if (captureState.mode === 'gc_first' && !captureState.fired) {
          if (!scheduler) throw new Error('gcScheduler not initialized before gc_first trigger')
          captureState.fired = true
          const g = scheduler
          const tid = captureState.targetId
          const dbName = captureState.dbName
          // Queue pre-adoption IDB read and real collection strictly BEFORE Firestore's bubble listener queues adoption.
          captureState.preAdoptPromise = g.asyncQueue.enqueue(() => readTargetSeqById(dbName, tid))
          captureState.gcPromise = g.asyncQueue.enqueue(() => g.localStore.collectGarbage(g.garbageCollector))
        }
      },
      true
    )

    ;(window as any).__trgc = {
      probeGcSchedulerArmed: () => {
        const fs = (window as any).firebase?.firestore
        const db = fs?.getFirestore?.((window as any).firebase)
        const g = db?._firestoreClient?._offlineComponents?.gcScheduler
        return Boolean(g?.started)
      },
      initAndStopScheduler: () => {
        const fs = (window as any).firebase?.firestore
        const db = fs?.getFirestore?.((window as any).firebase)
        const g = db?._firestoreClient?._offlineComponents?.gcScheduler
        if (!g) return { ok: false, reason: 'missing db._firestoreClient._offlineComponents.gcScheduler' }
        if (typeof g.stop !== 'function') return { ok: false, reason: 'missing gcScheduler.stop' }
        if (typeof g.asyncQueue?.enqueue !== 'function') return { ok: false, reason: 'missing gcScheduler.asyncQueue.enqueue' }
        if (typeof g.localStore?.collectGarbage !== 'function') return { ok: false, reason: 'missing gcScheduler.localStore.collectGarbage' }
        if (!g.garbageCollector) return { ok: false, reason: 'missing gcScheduler.garbageCollector' }
        const wasStarted = Boolean(g.started)
        g.stop()
        const afterStopStarted = Boolean(g.started)
        scheduler = g
        return { ok: true, wasStarted, afterStopStarted }
      },
      isSchedulerStarted: () => Boolean(scheduler?.started),
      isTargetActiveOnPrimary: (tid: number) => {
        const fs = (window as any).firebase?.firestore
        const db = fs?.getFirestore?.((window as any).firebase)
        return Boolean(db?._firestoreClient?._offlineComponents?.sharedClientState?.isActiveQueryTarget?.(tid))
      },
      drainQueue: async () => {
        if (!scheduler) throw new Error('gcScheduler not initialized')
        await scheduler.asyncQueue.enqueue(() => Promise.resolve())
      },
      refreshAndPauseMetadataTimer: async () => {
        if (!scheduler) throw new Error('gcScheduler not initialized')
        const opsBefore = findRefreshOps()
        if (opsBefore.length !== 1) {
          throw new Error(`Expected exactly 1 client_metadata_refresh timer before pause, found ${opsBefore.length}`)
        }
        opsBefore[0].skipDelay()
        await opsBefore[0].promise
        await scheduler.asyncQueue.enqueue(() => Promise.resolve())
        const opsAfter = findRefreshOps()
        if (opsAfter.length !== 1) {
          throw new Error(`Expected exactly 1 rescheduled client_metadata_refresh timer, found ${opsAfter.length}`)
        }
        if (typeof opsAfter[0].op !== 'function' || typeof opsAfter[0].cancel !== 'function') {
          throw new Error('client_metadata_refresh DelayedOperation missing op/cancel')
        }
        pausedRefreshOp = opsAfter[0].op
        opsAfter[0].cancel()
        const remaining = findRefreshOps()
        if (remaining.length !== 0) {
          throw new Error(`Expected 0 client_metadata_refresh timers after cancel, found ${remaining.length}`)
        }
        return { paused: true }
      },
      resumeMetadataTimer: async () => {
        if (!pausedRefreshOp || !scheduler) return { resumed: false }
        const fn = pausedRefreshOp
        pausedRefreshOp = null
        await scheduler.asyncQueue.enqueue(() => fn())
        return { resumed: true, activeTimers: findRefreshOps().length }
      },
      getTargetWebStorageState: (tid: number): string | null => {
        const suffix = `_${tid}`
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i)
          if (!k || !k.startsWith('firestore_targets_') || !k.endsWith(suffix)) continue
          try {
            const parsed = JSON.parse(localStorage.getItem(k) ?? '')
            if (typeof parsed?.state === 'string') return parsed.state
          } catch {}
        }
        return null
      },
      runGcNow: async () => {
        if (!scheduler) throw new Error('gcScheduler not initialized')
        const g = scheduler
        return g.asyncQueue.enqueue(() => g.localStore.collectGarbage(g.garbageCollector))
      },
      arm: (cfg: {
        mode: 'off' | 'gc_first' | 'observe_only' | 'gc_after_two_listens'
        targetId?: number
        peerKey?: string
        ownKey?: string
        sharedTargetId?: number
        knownTargetIds?: number[]
        dbName: string
      }) => {
        bufferedEvents.length = 0
        captureState.mode = cfg.mode
        captureState.targetId = cfg.targetId ?? -1
        captureState.peerKey = cfg.peerKey ?? ''
        captureState.ownKey = cfg.ownKey ?? ''
        captureState.sharedTargetId = cfg.sharedTargetId ?? -1
        captureState.knownTargetIds = new Set(cfg.knownTargetIds ?? [])
        captureState.dbName = cfg.dbName
        captureState.fired = false
        captureState.sawTargetEvent = false
        captureState.capturedPeerKey = null
        captureState.capturedNewTargetId = null
        captureState.preAdoptPromise = null
        captureState.preGcTwoListenPromise = null
        captureState.gcPromise = null
      },
      captureState: () => ({
        mode: captureState.mode,
        targetId: captureState.targetId,
        peerKey: captureState.peerKey,
        fired: captureState.fired,
        sawTargetEvent: captureState.sawTargetEvent,
        capturedPeerKey: captureState.capturedPeerKey,
        capturedNewTargetId: captureState.capturedNewTargetId,
      }),
      awaitCapturedResults: async () => {
        if (!captureState.preAdoptPromise || !captureState.gcPromise) {
          throw new Error('gc_first did not enqueue preAdoptPromise and gcPromise')
        }
        const [preAdoptSeq, gcResult] = await Promise.all([captureState.preAdoptPromise, captureState.gcPromise])
        return { preAdoptSeq, gcResult }
      },
      awaitCapturedTwoListenResults: async () => {
        if (!captureState.preGcTwoListenPromise || !captureState.gcPromise) {
          throw new Error('gc_after_two_listens did not enqueue preGcTwoListenPromise and gcPromise')
        }
        const [preGcSeqs, gcResult] = await Promise.all([captureState.preGcTwoListenPromise, captureState.gcPromise])
        return { preGcSeqs, gcResult }
      },
    }
  })
}

async function readFullIdbState(page: Page): Promise<FullIdbState> {
  return page.evaluate(async () => {
    const clientsInStorage: Record<string, number[]> = {}
    let seqNumInStorage: number | null = null
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k) continue
      if (k.startsWith('firestore_clients_')) {
        try {
          const v = JSON.parse(localStorage.getItem(k) || '{}')
          clientsInStorage[k] = Array.isArray(v.activeTargetIds) ? v.activeTargetIds.map(Number) : []
        } catch {}
      } else if (k.startsWith('firestore_sequence_number_')) {
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || 'null')
          if (typeof parsed === 'number') seqNumInStorage = parsed
        } catch {}
      }
    }
    const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases().catch(() => []) : []
    const fsDb = dbs.find(d => d.name && d.name.startsWith('firestore/'))
    const dbName = fsDb?.name ?? 'firestore/[DEFAULT]/olcanswiki/main'
    const openReq = indexedDB.open(dbName)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      openReq.onsuccess = () => resolve(openReq.result)
      openReq.onerror = () => reject(openReq.error)
    })
    try {
      const stores = Array.from(db.objectStoreNames)
      const need = ['owner', 'targets', 'targetGlobal', 'targetDocuments', 'remoteDocumentGlobal'].filter(s => stores.includes(s))
      const tx = db.transaction(need, 'readonly')
      const getReq = <T>(req: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
      const owner = need.includes('owner') ? await getReq<any>(tx.objectStore('owner').get('owner')).catch(() => null) : null
      const targetRowsRaw = need.includes('targets') ? await getReq<any[]>(tx.objectStore('targets').getAll()).catch(() => []) : []
      const targetGlobal = need.includes('targetGlobal')
        ? await getReq<any>(tx.objectStore('targetGlobal').get('targetGlobalKey')).catch(() => null)
        : null
      const tdRows = need.includes('targetDocuments') ? await getReq<any[]>(tx.objectStore('targetDocuments').getAll()).catch(() => []) : []
      const rdg = need.includes('remoteDocumentGlobal')
        ? await getReq<any>(tx.objectStore('remoteDocumentGlobal').get('remoteDocumentGlobalKey')).catch(() => null)
        : null

      const targets: TargetRow[] = targetRowsRaw
        .map(r => ({
          targetId: Number(r.targetId),
          canonicalId: String(r.canonicalId ?? ''),
          seq: Number(r.lastListenSequenceNumber ?? 0),
        }))
        .sort((a, b) => a.targetId - b.targetId)

      // Compute orphaned document sequence numbers as IndexedDbLruDelegateImpl does:
      // a path is orphaned iff its ONLY row in targetDocuments has targetId === 0.
      const byPath = new Map<string, { hasNonZero: boolean; sentinelSeq: number | null }>()
      for (const row of tdRows) {
        const key = JSON.stringify(row.path)
        let entry = byPath.get(key)
        if (!entry) {
          entry = { hasNonZero: false, sentinelSeq: null }
          byPath.set(key, entry)
        }
        if (Number(row.targetId) === 0) {
          if (typeof row.sequenceNumber === 'number') entry.sentinelSeq = row.sequenceNumber
        } else {
          entry.hasNonZero = true
        }
      }
      const orphanSeqs: number[] = []
      for (const entry of byPath.values()) {
        if (!entry.hasNonZero && entry.sentinelSeq !== null) orphanSeqs.push(entry.sentinelSeq)
      }

      const allSeqs = [...targets.map(t => t.seq), ...orphanSeqs].sort((a, b) => a - b)
      const collectCount = Math.min(1000, Math.floor(0.1 * allSeqs.length))
      const cutoffSeq = collectCount > 0 ? allSeqs[collectCount - 1] : -1

      return {
        dbName,
        ownerId: owner?.ownerId ?? null,
        cacheBytes: typeof rdg?.byteSize === 'number' ? rdg.byteSize : null,
        highestSeqGlobal:
          typeof targetGlobal?.highestListenSequenceNumber === 'number' ? Number(targetGlobal.highestListenSequenceNumber) : null,
        seqNumInStorage,
        targets,
        orphanCount: orphanSeqs.length,
        orphanSeqs,
        totalSeqEntries: allSeqs.length,
        collectCount,
        cutoffSeq,
        clientsInStorage,
      }
    } finally {
      db.close()
    }
  })
}

function rankOf(state: FullIdbState, seq: number): { rank: number; qualifies: boolean } {
  const allSeqs = [...state.targets.map(t => t.seq), ...state.orphanSeqs].sort((a, b) => a - b)
  const rank = allSeqs.filter(s => s < seq).length + 1
  return { rank, qualifies: state.collectCount > 0 && seq <= state.cutoffSeq }
}

function findOwnClientKey(clientsInStorage: Record<string, number[]>, ownerId: string | null): string | null {
  if (!ownerId) return null
  return Object.keys(clientsInStorage).find(k => k.endsWith(`_${ownerId}`)) ?? null
}

async function listenAndReleaseTargets(pageA: Page, docIds: string[]) {
  await pageA.evaluate(async ids => {
    const fs = window.firebase.firestore
    const db = fs.getFirestore(window.firebase)
    for (const id of ids) {
      await new Promise<void>((resolve, reject) => {
        let done = false
        let unsub: (() => void) | null = null
        const timer = setTimeout(() => {
          if (!done) {
            done = true
            try {
              unsub?.()
            } catch {}
            reject(new Error(`Timeout listening to history/${id}`))
          }
        }, 20_000)
        unsub = (fs as any).onSnapshot(
          fs.doc(db, 'history', id),
          { includeMetadataChanges: true },
          (snap: any) => {
            if (!done && snap.exists() && !snap.metadata.fromCache) {
              done = true
              clearTimeout(timer)
              queueMicrotask(() => {
                try {
                  unsub?.()
                } catch {}
                resolve()
              })
            }
          },
          (err: unknown) => {
            if (!done) {
              done = true
              clearTimeout(timer)
              reject(err)
            }
          }
        )
      })
    }
  }, docIds)
}

async function listenFromCacheAndReleaseEmptyHistoryTargets(pageA: Page, uid: string, fillerIds: string[]) {
  await pageA.evaluate(
    async ([u, ids]) => {
      const fs = (window as any).firebase.firestore
      const db = fs.getFirestore(window.firebase)
      for (const id of ids) {
        const q = fs.query(
          fs.collection(db, 'history'),
          fs.where('user', '==', u),
          fs.where('item', '==', id),
          fs.orderBy('saved_at', 'desc'),
          fs.limit(2)
        )
        await new Promise<void>((resolve, reject) => {
          let done = false
          let unsub: (() => void) | null = null
          const timer = setTimeout(() => {
            if (!done) {
              done = true
              try {
                unsub?.()
              } catch {}
              reject(new Error(`Timeout cache-listening empty history query ${id}`))
            }
          }, 15_000)
          unsub = (fs as any).onSnapshot(
            q,
            { includeMetadataChanges: true },
            () => {
              if (!done) {
                done = true
                clearTimeout(timer)
                queueMicrotask(() => {
                  try {
                    unsub?.()
                  } catch {}
                  resolve()
                })
              }
            },
            (err: unknown) => {
              if (!done) {
                done = true
                clearTimeout(timer)
                reject(err)
              }
            }
          )
        })
      }
    },
    [uid, fillerIds] as const
  )
}

async function bumpPinnedAppTargets(pageA: Page, uid: string, clientKeyA: string, afterSeq: number) {
  const db = firestore()
  const itemSnap = await db.collection('items').where('user', '==', uid).limit(1).get()
  expect(itemSnap.empty, 'at least one seeded item exists').toBe(false)
  const instSnap = await db.collection('instances').where('user', '==', uid).get()
  expect(instSnap.empty, 'at least one instance doc exists').toBe(false)

  await itemSnap.docs[0].ref.update({ time: Date.now() })
  for (const d of instSnap.docs) {
    await d.ref.update({ update_time: Date.now() })
  }

  await expect
    .poll(
      async () => {
        const st = await readFullIdbState(pageA)
        const actA = st.clientsInStorage[clientKeyA] ?? []
        const pinned = st.targets.filter(t => actA.includes(t.targetId))
        return pinned.length >= 2 && pinned.every(t => t.seq > afterSeq)
      },
      { timeout: 20_000 }
    )
    .toBe(true)
}

async function readWarningModal(page: Page): Promise<{ modalVisible: boolean; modalText: string | null }> {
  return page.evaluate(() => {
    const modalText = document.querySelector('.background.visible .modal')?.textContent?.trim() ?? null
    return { modalVisible: !!modalText, modalText }
  })
}

// Bounded write + pending-writes drain proving the window's AsyncQueue is alive and server-acked.
async function verifyServerAckedWrite(page: Page, uid: string, docId: string, marker: string, timeoutMs = 10_000) {
  const res = await page.evaluate(
    async ([u, id, m, ms]) => {
      try {
        const fs = window.firebase.firestore
        const db = fs.getFirestore(window.firebase)
        await Promise.race([
          (async () => {
            await fs.setDoc(fs.doc(db, 'history', id), { user: u, attr: {}, marker: m, at: Date.now() })
            await fs.waitForPendingWrites(db)
          })(),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`write/waitForPendingWrites timeout ${ms}ms`)), ms)),
        ])
        return { ok: true }
      } catch (e: unknown) {
        return { ok: false, err: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }
      }
    },
    [uid, docId, marker, timeoutMs] as const
  )
  expect(res.ok, `bounded write + drain on ${docId} (${res.err ?? ''})`).toBe(true)
  await expect
    .poll(async () => (await firestore().doc(`history/${docId}`).get()).data()?.marker ?? null, { timeout: 15_000 })
    .toBe(marker)
}

async function openPrimaryA(browser: Browser, user: TestUser) {
  const secret = secretFor(user, `target reuse gc ${user.uid}`)
  await cleanAccount(user.uid)
  const { noteId, baseTime } = await seedPinnedBigItems(user, secret, 20, 48)

  const context: BrowserContext = await browser.newContext({
    viewport: PHONE_VIEWPORT,
    hasTouch: true,
    isMobile: true,
  })
  await context.addInitScript(
    ([sec, tok, cacheKey]) => {
      if (window === window.top && location.protocol.startsWith('http')) {
        localStorage.setItem('mindpage_secret', sec)
        localStorage.setItem('mindpage_kdf', 'off')
        localStorage.setItem('mindpage_github_token', tok)
        localStorage.setItem(cacheKey, '1')
      }
    },
    [secret, FAKE_GITHUB_TOKEN, EMULATOR_CACHE_SIZE_KEY] as const
  )

  // Sign in on a bootstrap page first, then wipe the anonymous-visitor Firestore cache using
  // Firestore's own terminate + clearIndexedDbPersistence so pageA starts cleanly signed in
  // without orphaned anonymous items occupying the lowest LRU sequence numbers.
  const authPage = await context.newPage()
  await signInRecovering(authPage, user, '/')
  await authPage.evaluate(async () => {
    const fs = window.firebase?.firestore
    if (fs?.getFirestore && fs?.terminate && fs?.clearIndexedDbPersistence) {
      const db = fs.getFirestore(window.firebase)
      await fs.terminate(db)
      await fs.clearIndexedDbPersistence(db)
    }
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k && k.startsWith('firestore_')) localStorage.removeItem(k)
    }
  })
  await authPage.close()

  const pageA = await context.newPage()
  await installPrimaryOrderHooks(pageA)
  const trackA = attachTracker(pageA)

  await pageA.goto('/')
  await waitForApp(pageA)
  await expect.poll(() => pageA.evaluate(() => window._server_current === true), { timeout: 60_000 }).toBe(true)

  // Explicit preconditions: primary lease held, gcScheduler armed on A, cache >= 1 MiB.
  await expect
    .poll(
      async () => {
        const st = await readFullIdbState(pageA)
        const armed = await pageA.evaluate(() => Boolean((window as any).__trgc?.probeGcSchedulerArmed?.()))
        return {
          hasOwner: !!st.ownerId && !!findOwnClientKey(st.clientsInStorage, st.ownerId),
          armed,
          bytesOk: (st.cacheBytes ?? 0) >= CACHE_THRESHOLD_BYTES,
        }
      },
      { timeout: 30_000 }
    )
    .toEqual({ hasOwner: true, armed: true, bytesOk: true })

  // Stop A's automatic gcScheduler before priming so collection runs only when this spec queues it.
  const initRes = await pageA.evaluate(() => (window as any).__trgc.initAndStopScheduler())
  expect(initRes, 'gcScheduler accessible on db._firestoreClient._offlineComponents').toEqual({
    ok: true,
    wasStarted: true,
    afterStopStarted: false,
  })

  return { context, pageA, trackA, secret, noteId, baseTime }
}

async function openSecondaryB(context: BrowserContext, pageA: Page, clientIdA: string) {
  const pageB = await context.newPage()
  const trackB = attachTracker(pageB)
  await pageB.goto('/')
  await waitForApp(pageB)
  await expect.poll(() => pageB.evaluate(() => window._server_current === true), { timeout: 60_000 }).toBe(true)

  let clientKeyB: string | null = null
  await expect
    .poll(
      async () => {
        const st = await readFullIdbState(pageA)
        const keys = Object.keys(st.clientsInStorage)
        const keyA = findOwnClientKey(st.clientsInStorage, clientIdA)
        const other = keys.find(k => k !== keyA) ?? null
        clientKeyB = other
        return st.ownerId === clientIdA && keys.length >= 2 && !!other
      },
      { timeout: 30_000 }
    )
    .toBe(true)

  return { pageB, trackB, clientKeyB: clientKeyB! }
}

async function ensureTargetInOldestTenth(
  pageA: Page,
  clientKeyA: string,
  targetId: number,
  clientKeyB?: string
): Promise<{ state: FullIdbState; target: TargetRow }> {
  let preState = await readFullIdbState(pageA)
  let target = preState.targets.find(t => t.targetId === targetId)
  expect(target, `target ${targetId} present in IDB`).toBeTruthy()
  let rk = rankOf(preState, target!.seq)

  // If engine startup left unpinned entries older than the target (WebKit leaves a startup
  // items|hidden==true target + 1 orphan before our listens), run A's real LRU collector once via
  // g.asyncQueue.enqueue to clear those startup leftovers.
  if (!rk.qualifies) {
    const cleanupRes: LruResults = await pageA.evaluate(() => (window as any).__trgc.runGcNow())
    expect(cleanupRes.didRun, 'pre-trigger startup GC ran').toBe(true)
    expect(cleanupRes.targetsRemoved, 'pre-trigger startup GC removed older startup entry').toBeGreaterThanOrEqual(1)
    preState = await readFullIdbState(pageA)
    target = preState.targets.find(t => t.targetId === targetId)
    expect(target, `target ${targetId} survived startup cleanup`).toBeTruthy()
    rk = rankOf(preState, target!.seq)
  }

  expect(preState.cacheBytes ?? 0, 'byte counter at or above 1 MiB threshold').toBeGreaterThanOrEqual(CACHE_THRESHOLD_BYTES)
  expect(preState.clientsInStorage[clientKeyA] ?? [], `target ${targetId} not pinned on A`).not.toContain(targetId)
  if (clientKeyB) {
    expect(preState.clientsInStorage[clientKeyB] ?? [], `target ${targetId} not pinned on B`).not.toContain(targetId)
  }
  expect(
    rk.qualifies,
    `target ${targetId} (seq=${target!.seq}, rank=${rk.rank}) must be <= cutoff (${preState.cutoffSeq}; total=${preState.totalSeqEntries}, targets=${preState.targets.length}, orphans=${preState.orphanCount})`
  ).toBe(true)
  expect(await pageA.evaluate(() => (window as any).__trgc.isSchedulerStarted()), 'A gcScheduler remains stopped').toBe(false)

  return { state: preState, target: target! }
}

async function assertBothWindowsAlive(opts: {
  pageA: Page
  pageB: Page
  trackA: PageTracker
  trackB: PageTracker
  uid: string
  clientIdA: string
  targetId: number
  oldSeq: number
  coldOtherIdsBefore: number[]
  preAdoptSeq?: number | null
  tag: string
}) {
  const { pageA, pageB, trackA, trackB, uid, clientIdA, targetId, oldSeq, coldOtherIdsBefore, preAdoptSeq, tag } = opts
  // Bounded writes + pending-writes drains on BOTH A and B prove both queues are alive and server-acked.
  await verifyServerAckedWrite(pageA, uid, `ack_a_${tag}`, `ack_a_${Date.now()}`)
  await verifyServerAckedWrite(pageB, uid, `ack_b_${tag}`, `ack_b_${Date.now()}`)

  // Lease kept, zero fatals/warnings, target survived, another cold target deleted.
  const warnA = await readWarningModal(pageA)
  const warnB = await readWarningModal(pageB)
  const postState = await readFullIdbState(pageA)
  const targetAfter = postState.targets.find(t => t.targetId === targetId) ?? null
  const postTargetIds = new Set(postState.targets.map(t => t.targetId))
  const deletedColdOthers = coldOtherIdsBefore.filter(id => !postTargetIds.has(id))
  expect(trackA.fatals, 'no fatals or lease errors on A').toEqual([])
  expect(trackB.fatals.filter(f => f.kind !== 'lease'), 'no fatals on B').toEqual([])
  expect(warnA.modalVisible, `no warning modal on A (${warnA.modalText ?? ''})`).toBe(false)
  expect(warnB.modalVisible, `no warning modal on B (${warnB.modalText ?? ''})`).toBe(false)
  expect(postState.ownerId, 'A retained primary lease').toBe(clientIdA)
  expect(targetAfter, `target ${targetId} survived collection in IDB`).not.toBeNull()
  expect(deletedColdOthers.length, 'another cold unpinned target was deleted by that same collection').toBeGreaterThanOrEqual(1)
  if (preAdoptSeq !== undefined) {
    expect(preAdoptSeq, `target ${targetId} persisted in IDB before A collection/adoption`).not.toBeNull()
    expect(
      preAdoptSeq!,
      `B reuse left target ${targetId} at its old sequenceNumber (${oldSeq}) before A collection/adoption (GC spares advertised IDs without advancing sequence numbers)`
    ).toBe(oldSeq)
    expect(targetAfter!.seq, `target ${targetId} sequenceNumber stayed >= original sequence`).toBeGreaterThanOrEqual(oldSeq)
  } else {
    expect(targetAfter!.seq, `target ${targetId} survived adopt_first collection`).toBeGreaterThanOrEqual(oldSeq)
  }
}

async function runOrderedTargetReuse(browser: Browser, order: 'gc_first' | 'adopt_first') {
  const user = makeUser(`${order}_${Date.now().toString(36).slice(-4)}`)
  const { context, pageA, trackA } = await openPrimaryA(browser, user)
  const docIds = await seedHistoryTargets(user.uid, `h_${order}`, 20)
  const docX = docIds[0]
  try {
    const preInit = await readFullIdbState(pageA)
    const clientIdA = preInit.ownerId!
    const clientKeyA = findOwnClientKey(preInit.clientsInStorage, clientIdA)!

    // Listen to and release 20 distinct history targets on A, X first.
    await listenAndReleaseTargets(pageA, docIds)

    let targetX!: TargetRow
    await expect
      .poll(
        async () => {
          const st = await readFullIdbState(pageA)
          const foundX = st.targets.find(t => t.canonicalId.includes(docX))
          const activeA = st.clientsInStorage[clientKeyA] ?? []
          const histCount = st.targets.filter(t => t.canonicalId.includes(`h_${order}_t`)).length
          if (!foundX) return false
          targetX = foundX
          return histCount === 20 && !activeA.includes(foundX.targetId)
        },
        { timeout: 30_000 }
      )
      .toBe(true)

    // Advance A's pinned items/instances targets past X so X sits in the oldest tenth.
    await bumpPinnedAppTargets(pageA, user.uid, clientKeyA, targetX.seq)
    const preCheck = await ensureTargetInOldestTenth(pageA, clientKeyA, targetX.targetId)
    targetX = preCheck.target

    const { pageB, trackB, clientKeyB } = await openSecondaryB(context, pageA, clientIdA)

    // Re-check preconditions with B online before B listens to X.
    const preBState = await readFullIdbState(pageA)
    const xPreB = preBState.targets.find(t => t.targetId === targetX.targetId)!
    const pinnedBefore = new Set([...(preBState.clientsInStorage[clientKeyA] ?? []), ...(preBState.clientsInStorage[clientKeyB] ?? [])])
    const coldOtherIdsBefore = preBState.targets
      .filter(t => t.targetId !== targetX.targetId && !pinnedBefore.has(t.targetId))
      .map(t => t.targetId)
    expect(preBState.ownerId, 'A still primary after B opens').toBe(clientIdA)
    expect(preBState.clientsInStorage[clientKeyB] ?? [], 'B does not advertise X yet').not.toContain(targetX.targetId)
    expect(rankOf(preBState, xPreB.seq).qualifies, 'X still in oldest tenth after B opens').toBe(true)
    expect(coldOtherIdsBefore.length, 'other cold unpinned targets exist before collection').toBeGreaterThanOrEqual(1)
    expect(await pageA.evaluate(() => (window as any).__trgc.isSchedulerStarted()), 'A gcScheduler remains stopped before trigger').toBe(false)

    await pageA.evaluate(
      ({ mode, tid, peerKey, dbName }) => (window as any).__trgc.arm({ mode, targetId: tid, peerKey, dbName }),
      { mode: order === 'gc_first' ? 'gc_first' : 'observe_only', tid: targetX.targetId, peerKey: clientKeyB, dbName: preBState.dbName }
    )

    // B listens to X, reusing targetX.targetId.
    await pageB.evaluate(id => {
      const fs = window.firebase.firestore
      const db = fs.getFirestore(window.firebase)
      const snaps: { marker: string | null; fromCache: boolean }[] = []
      const errors: string[] = []
      const unsub = (fs as any).onSnapshot(
        fs.doc(db, 'history', id),
        { includeMetadataChanges: true },
        (snap: any) => {
          snaps.push({
            marker: snap.exists() ? (snap.data()?.marker ?? null) : null,
            fromCache: !!snap.metadata.fromCache,
          })
        },
        (err: unknown) => {
          errors.push(String(err))
        }
      )
      ;(window as any).__trgcListenX = { snaps, errors, unsub }
    }, docX)

    await expect
      .poll(
        async () => {
          const st = await readFullIdbState(pageB)
          return (st.clientsInStorage[clientKeyB] ?? []).includes(targetX.targetId)
        },
        { timeout: 20_000 }
      )
      .toBe(true)

    let preAdoptSeq: number | null | undefined
    let gcResult: LruResults
    if (order === 'adopt_first') {
      // Control: prove A adopted X first via an independent server update delivered to B through X.
      const adoptMarker = `adopted_${Date.now()}`
      await firestore().doc(`history/${docX}`).update({ marker: adoptMarker })
      await expect
        .poll(
          () =>
            pageB.evaluate(
              m => ((window as any).__trgcListenX?.snaps ?? []).some((s: any) => s.marker === m && !s.fromCache),
              adoptMarker
            ),
          { timeout: 20_000 }
        )
        .toBe(true)

      gcResult = await pageA.evaluate(() => (window as any).__trgc.runGcNow())
    } else {
      // gc_first: capture listener must have fired synchronously on B's exact client-key event adding X.
      await expect
        .poll(() => pageA.evaluate(() => (window as any).__trgc.captureState().fired), { timeout: 15_000 })
        .toBe(true)
      const captured: { preAdoptSeq: number | null; gcResult: LruResults } = await pageA.evaluate(() =>
        (window as any).__trgc.awaitCapturedResults()
      )
      preAdoptSeq = captured.preAdoptSeq
      gcResult = captured.gcResult
    }

    // Assert real LRU garbage collection actually ran and removed at least one cold target.
    expect(gcResult.didRun, 'real LRU collection ran').toBe(true)
    expect(gcResult.targetsRemoved, 'real LRU collection removed at least one target').toBeGreaterThanOrEqual(1)

    // Independent writer delivers a fresh server marker to B through X AFTER collection completes.
    // Surface any fatal SDK error on A immediately so a regression run reports the exact fatal line.
    const freshMarker = `fresh_after_gc_${Date.now()}`
    await firestore().doc(`history/${docX}`).update({ marker: freshMarker })
    let deliveryOutcome = 'WAITING'
    await expect
      .poll(
        async () => {
          const fatal = trackA.fatals.find(
            f => f.kind === 'unhandled' || f.kind === 'b815' || f.kind === 'assert' || f.kind === 'pageerror'
          )
          if (fatal) {
            deliveryOutcome = `FATAL: ${fatal.text}`
            return true
          }
          const got = await pageB.evaluate(
            m => ((window as any).__trgcListenX?.snaps ?? []).some((s: any) => s.marker === m && !s.fromCache),
            freshMarker
          )
          if (got) {
            deliveryOutcome = 'DELIVERED'
            return true
          }
          return false
        },
        { timeout: 20_000 }
      )
      .toBe(true)
    expect(deliveryOutcome, 'fresh server marker delivered to B through X without fatal on A').toBe('DELIVERED')
    expect(await pageB.evaluate(() => (window as any).__trgcListenX?.errors ?? []), 'no listener errors on B').toEqual([])

    await assertBothWindowsAlive({
      pageA,
      pageB,
      trackA,
      trackB,
      uid: user.uid,
      clientIdA,
      targetId: targetX.targetId,
      oldSeq: xPreB.seq,
      coldOtherIdsBefore,
      preAdoptSeq,
      tag: order,
    })
  } finally {
    await context.close()
    await cleanAccount(user.uid)
  }
}

test('reused cached target survives primary LRU collection before adoption (gc_first)', async ({ browser }) => {
  await runOrderedTargetReuse(browser, 'gc_first')
})

test('reused cached target survives primary LRU collection after adoption (adopt_first control)', async ({ browser }) => {
  await runOrderedTargetReuse(browser, 'adopt_first')
})

test('Last Change history look-up survives primary LRU collection before adoption on reuse (gc_first)', async ({ browser }) => {
  const user = makeUser(`last_change_${Date.now().toString(36).slice(-4)}`)
  const { context, pageA, trackA, secret, noteId, baseTime } = await openPrimaryA(browser, user)
  const fillerIds = await seedHistoryTargets(user.uid, 'lc_fill', 35)
  try {
    const preInit = await readFullIdbState(pageA)
    const clientIdA = preInit.ownerId!
    const clientKeyA = findOwnClientKey(preInit.clientsInStorage, clientIdA)!

    // Seed an initial encrypted history copy for #trgc_note_1 so Last Change's first look-up hits.
    const histV0Cipher = await encryptWithSecret(JSON.stringify({ text: '#trgc_note_1\nversion_0_before_gc', attr: {} }), secret)
    await firestore().collection('history').add({
      user: user.uid,
      item: noteId,
      attr: {},
      time: baseTime + 500,
      saved_at: baseTime + 500,
      cipher: histV0Cipher,
    })

    const { pageB, trackB, clientKeyB } = await openSecondaryB(context, pageA, clientIdA)

    // Display #trgc_note_1 on B so its Item component mounts .last-change-view.
    await focusMindbox(pageB)
    await mindbox(pageB).fill('#trgc_note_1')
    await expect.poll(() => pageB.evaluate(() => (window as any)._mindboxDebounced === false)).toBe(true)
    await expect(pageB.locator(`#super-container-${noteId}`), '#trgc_note_1 visible on B').toBeVisible({ timeout: 20_000 })

    // First look-up on B through the app's own Last Change history query (saved_at desc, limit 2).
    const opened1 = await pageB.evaluate(id => Boolean((window as any)._show_last_change?.(id)), noteId)
    expect(opened1, 'first _show_last_change opened').toBe(true)
    await expect(pageB.locator('.last-change-view'), 'first Last Change look-up renders version_0').toContainText('version_0_before_gc', {
      timeout: 20_000,
    })
    await pageB.evaluate(() => (window as any)._show_last_change?.(null))
    await expect(pageB.locator('.last-change-view')).toHaveCount(0, { timeout: 10_000 })

    // Locate the persisted Last Change saved_at-desc target in IDB and wait until both tabs release it.
    let targetLC!: TargetRow
    await expect
      .poll(
        async () => {
          const st = await readFullIdbState(pageA)
          const found = st.targets.find(
            t => t.canonicalId.includes('history') && t.canonicalId.includes(noteId) && t.canonicalId.includes('saved_at')
          )
          if (!found) return false
          targetLC = found
          const actA = st.clientsInStorage[clientKeyA] ?? []
          const actB = st.clientsInStorage[clientKeyB] ?? []
          return !actA.includes(found.targetId) && !actB.includes(found.targetId)
        },
        { timeout: 20_000 }
      )
      .toBe(true)

    // Intervening targets age targetLC into the oldest tenth without pinning it.
    await listenAndReleaseTargets(pageA, fillerIds)
    await expect
      .poll(
        async () => {
          const st = await readFullIdbState(pageA)
          const activeA = st.clientsInStorage[clientKeyA] ?? []
          const fillRows = st.targets.filter(t => t.canonicalId.includes('lc_fill_t'))
          return fillRows.length === fillerIds.length && fillRows.every(t => !activeA.includes(t.targetId))
        },
        { timeout: 30_000 }
      )
      .toBe(true)

    // Advance pinned app targets past targetLC and confirm targetLC sits in the oldest tenth.
    await bumpPinnedAppTargets(pageA, user.uid, clientKeyA, targetLC.seq)
    const preCheck = await ensureTargetInOldestTenth(pageA, clientKeyA, targetLC.targetId, clientKeyB)
    targetLC = preCheck.target

    // Write a fresh history row + item update from an independent admin writer so B's second
    // Last Change look-up must query the server again and display the new copy.
    const now = Date.now()
    const histV1Cipher = await encryptWithSecret(JSON.stringify({ text: '#trgc_note_1\nversion_1_after_gc', attr: {} }), secret)
    const itemV2Cipher = await encryptWithSecret(JSON.stringify({ text: '#trgc_note_1\nversion_2_after_gc', attr: {} }), secret)
    // Give V1 an earlier `time` than V0 (baseTime + 250 < baseTime + 500) while keeping `saved_at`
    // newer (`now`): legacy `time desc` fallback would return V0 and cannot satisfy the V1 text check.
    await firestore().collection('history').add({
      user: user.uid,
      item: noteId,
      attr: {},
      time: baseTime + 250,
      saved_at: now,
      cipher: histV1Cipher,
    })
    await firestore().doc(`items/${noteId}`).update({ time: now + 1000, cipher: itemV2Cipher })

    // Wait for B to receive the updated item text (invalidating Last Change's in-memory cache).
    await expect
      .poll(() => pageB.evaluate(() => window._item('#trgc_note_1', true)?.text ?? ''), { timeout: 20_000 })
      .toContain('version_2_after_gc')

    // Re-verify preconditions right before B's second look-up.
    const preReuseState = await readFullIdbState(pageA)
    const lcBefore = preReuseState.targets.find(t => t.targetId === targetLC.targetId)!
    const pinnedBefore = new Set([
      ...(preReuseState.clientsInStorage[clientKeyA] ?? []),
      ...(preReuseState.clientsInStorage[clientKeyB] ?? []),
    ])
    const coldOtherIdsBefore = preReuseState.targets
      .filter(t => t.targetId !== targetLC.targetId && !pinnedBefore.has(t.targetId))
      .map(t => t.targetId)
    expect(lcBefore.seq, 'targetLC still holds its first-lookup sequence number').toBe(targetLC.seq)
    expect(rankOf(preReuseState, lcBefore.seq).qualifies, 'targetLC still qualifies in oldest tenth').toBe(true)
    const coldOtherInCutoff = preReuseState.targets.filter(
      t => t.targetId !== targetLC.targetId && !pinnedBefore.has(t.targetId) && t.seq <= preReuseState.cutoffSeq
    )
    expect(coldOtherIdsBefore.length, 'other cold unpinned targets exist before Last Change GC').toBeGreaterThanOrEqual(1)
    expect(
      coldOtherInCutoff.length,
      `at least one other cold unpinned target sits <= cutoff (${preReuseState.cutoffSeq}) alongside targetLC`
    ).toBeGreaterThanOrEqual(1)
    expect(await pageA.evaluate(() => (window as any).__trgc.isSchedulerStarted()), 'A gcScheduler remains stopped before trigger').toBe(false)

    await pageA.evaluate(
      ({ tid, peerKey, dbName }) => (window as any).__trgc.arm({ mode: 'gc_first', targetId: tid, peerKey, dbName }),
      { tid: targetLC.targetId, peerKey: clientKeyB, dbName: preReuseState.dbName }
    )

    // Second Last Change look-up on B: reuses targetLC.targetId, triggering gc_first on A.
    const opened2 = await pageB.evaluate(id => Boolean((window as any)._show_last_change?.(id)), noteId)
    expect(opened2, 'second _show_last_change opened').toBe(true)

    await expect
      .poll(() => pageA.evaluate(() => (window as any).__trgc.captureState().fired), { timeout: 15_000 })
      .toBe(true)
    const captured: { preAdoptSeq: number | null; gcResult: LruResults } = await pageA.evaluate(() =>
      (window as any).__trgc.awaitCapturedResults()
    )
    expect(captured.gcResult.didRun, 'real LRU collection ran on Last Change reuse').toBe(true)
    expect(captured.gcResult.targetsRemoved, 'real LRU collection removed at least one target').toBeGreaterThanOrEqual(1)

    // Fresh server history row must arrive on B through the reused Last Change query.
    // Surface any fatal SDK error on A immediately so a regression run reports the exact fatal line.
    let lcOutcome = 'WAITING'
    await expect
      .poll(
        async () => {
          const fatal = trackA.fatals.find(
            f => f.kind === 'unhandled' || f.kind === 'b815' || f.kind === 'assert' || f.kind === 'pageerror'
          )
          if (fatal) {
            lcOutcome = `FATAL: ${fatal.text}`
            return true
          }
          const rendered = await pageB
            .locator('.last-change-view')
            .textContent()
            .catch(() => null)
          if (rendered && rendered.includes('version_1_after_gc')) {
            lcOutcome = 'DELIVERED'
            return true
          }
          return false
        },
        { timeout: 20_000 }
      )
      .toBe(true)
    expect(lcOutcome, 'reused Last Change look-up rendered version_1_after_gc without fatal on A').toBe('DELIVERED')

    await assertBothWindowsAlive({
      pageA,
      pageB,
      trackA,
      trackB,
      uid: user.uid,
      clientIdA,
      targetId: targetLC.targetId,
      oldSeq: lcBefore.seq,
      coldOtherIdsBefore,
      preAdoptSeq: captured.preAdoptSeq,
      tag: 'last_change',
    })
  } finally {
    await context.close()
    await cleanAccount(user.uid)
  }
})


// Review 8 regression: a fresh secondary opening a brand-new listen (`instances`) and joining a
// shared target the primary already pins (`items`) after intervening offline releases left
// `targetGlobal.highestListenSequenceNumber` behind WebStorage's published sequence number.
// With GC peer-advertised-target sparing (`pins.patch`), neither the shared `items` target nor B's
// counter is advanced; A's forced collection runs and spares B's advertised new target at its
// unshifted sequence number while leaving shared `items` unchanged.
test('fresh secondary opening a new listen and joining an active shared listen survives primary LRU collection before adoption', async ({
  browser,
}) => {
  const user = makeUser(`two_listen_${Date.now().toString(36).slice(-4)}`)
  const { context, pageA, trackA } = await openPrimaryA(browser, user)
  const firestoreChannels = /Firestore\/(Listen|Write)\/channel/
  let channelsBlocked = false
  let routeInstalled = false
  const unblockChannels = async () => {
    if (!channelsBlocked && !routeInstalled) return
    channelsBlocked = false
    if (routeInstalled) {
      routeInstalled = false
      await pageA.unroute(firestoreChannels).catch(() => {})
    }
    await pageA.evaluate(() => (window as any).__trgc?.drainQueue?.()).catch(() => {})
    await pageA.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => {})
    await pageA.evaluate(() => (window as any).__trgc?.drainQueue?.()).catch(() => {})
  }
  try {
    // Transition primary A offline (Listen + Write channels blocked on pageA only, while pageB can
    // still load the app): offline history look-ups advance individual target rows and WebStorage's
    // sequence number via updateTargetData/release without RemoteEvents calling setTargetsMetadata,
    // leaving targetGlobal.highestListenSequenceNumber lagging behind WebStorage (Review 8 scenario).
    channelsBlocked = true
    await pageA.route(firestoreChannels, route => (channelsBlocked ? route.abort() : route.continue().catch(() => {})))
    routeInstalled = true
    await pageA.evaluate(() => window.dispatchEvent(new Event('offline')))
    await pageA.evaluate(() => (window as any).__trgc.drainQueue())

    const preInit = await readFullIdbState(pageA)
    const clientIdA = preInit.ownerId!
    const clientKeyA = findOwnClientKey(preInit.clientsInStorage, clientIdA)!
    const activeAInit = new Set(preInit.clientsInStorage[clientKeyA] ?? [])
    const sharedItemsTarget = preInit.targets.find(t => activeAInit.has(t.targetId) && t.canonicalId.includes('items'))
    expect(sharedItemsTarget, 'A pins the shared items target').toBeTruthy()
    const pinnedCount = preInit.targets.filter(t => activeAInit.has(t.targetId)).length
    expect(pinnedCount, 'A pins items and instances targets').toBe(2)

    // Account for any startup unpinned targets/orphans L (e.g. users/<uid> orphan or hidden query)
    // so that with `fillerCount = 18 + 9 * L` empty history queries (zero new orphans) and B's 1 new
    // target, floor((2 + L + fillerCount + 1) * 0.10) equals `2 + L`: B's new target sits above the
    // cutoff when both pinned targets stay low (stock and `pins.patch`), and would fall into the
    // cutoff if joining `items` ever advanced `items` past B's new target.
    const startupLeftovers = preInit.totalSeqEntries - pinnedCount
    const fillerCount = 18 + 9 * startupLeftovers
    const fillerIds = Array.from({ length: fillerCount }, (_, i) => `tl_fill_t${String(i).padStart(2, '0')}`)

    // Pass 1 allocates all empty history targets offline (advancing targetGlobal to H via addTargetData).
    // Passes 2 and 3 revisit and release those same targets offline (advancing their target rows and
    // WebStorage's sequence number well past H via updateTargetData without updating targetGlobal).
    await listenFromCacheAndReleaseEmptyHistoryTargets(pageA, user.uid, fillerIds)
    await listenFromCacheAndReleaseEmptyHistoryTargets(pageA, user.uid, fillerIds)
    await listenFromCacheAndReleaseEmptyHistoryTargets(pageA, user.uid, fillerIds)

    // Refresh A's primary lease once now and pause A's 4 s client_metadata_refresh timer across B's
    // boot so no stray heartbeat storage event can catch B's ListenSequence up before B allocates
    // its new instances target.
    const pausedMeta = await pageA.evaluate(() => (window as any).__trgc.refreshAndPauseMetadataTimer())
    expect(pausedMeta.paused, 'paused A 4 s client_metadata_refresh timer before B boot').toBe(true)

    let preBState!: FullIdbState
    await expect
      .poll(
        async () => {
          preBState = await readFullIdbState(pageA)
          const actA = preBState.clientsInStorage[clientKeyA] ?? []
          const fillers = preBState.targets.filter(t => t.canonicalId.includes('tl_fill_t'))
          return fillers.length === fillerCount && fillers.every(t => !actA.includes(t.targetId))
        },
        { timeout: 30_000 }
      )
      .toBe(true)

    expect(preBState.highestSeqGlobal, 'targetGlobal.highestListenSequenceNumber recorded').not.toBeNull()
    const highestGlobal = preBState.highestSeqGlobal!
    const seqInStorageBeforeB = preBState.seqNumInStorage!
    const sharedItemsSeqBefore = preBState.targets.find(t => t.targetId === sharedItemsTarget!.targetId)!.seq
    const fillers = preBState.targets.filter(t => t.canonicalId.includes('tl_fill_t'))
    const minFillerSeq = Math.min(...fillers.map(t => t.seq))
    const pinnedNow = preBState.targets.filter(t => (preBState.clientsInStorage[clientKeyA] ?? []).includes(t.targetId))
    const nonFillerSeqs = [
      ...preBState.targets.filter(t => !t.canonicalId.includes('tl_fill_t')).map(t => t.seq),
      ...preBState.orphanSeqs,
    ]
    expect(pinnedNow.length, 'A still pins both items and instances').toBe(2)
    expect(
      nonFillerSeqs.length,
      `exact ${pinnedCount + startupLeftovers} startup entries before fillers (no extra orphans created)`
    ).toBe(pinnedCount + startupLeftovers)
    expect(
      nonFillerSeqs.every(s => s < highestGlobal),
      `all startup entries (${nonFillerSeqs.join(',')}) sit below targetGlobal (${highestGlobal})`
    ).toBe(true)
    expect(
      minFillerSeq,
      `all ${fillerCount} offline filler targets (min=${minFillerSeq}) sit well above lagging targetGlobal (${highestGlobal})`
    ).toBeGreaterThan(highestGlobal + 10)
    expect(
      seqInStorageBeforeB,
      `WebStorage sequence number (${seqInStorageBeforeB}) exceeds targetGlobal (${highestGlobal})`
    ).toBeGreaterThan(highestGlobal + 10)
    expect(
      Math.floor((preBState.totalSeqEntries + 1) * 0.1),
      'cutoff with B new target lands on the (2 + startupLeftovers)-th entry'
    ).toBe(pinnedCount + startupLeftovers)
    expect(await pageA.evaluate(() => (window as any).__trgc.isSchedulerStarted()), 'A gcScheduler remains stopped').toBe(false)

    // Arm A's capture listener BEFORE opening fresh secondary B so A buffers B's announcements until
    // both B's brand-new instances listen and its shared items listen have committed, then queues
    // pre-GC IDB reads and real collection on A's AsyncQueue ahead of replaying the announcements.
    await pageA.evaluate(
      ({ ownKey, sharedId, knownIds, dbName }) =>
        (window as any).__trgc.arm({
          mode: 'gc_after_two_listens',
          ownKey,
          sharedTargetId: sharedId,
          knownTargetIds: knownIds,
          dbName,
        }),
      {
        ownKey: clientKeyA,
        sharedId: sharedItemsTarget!.targetId,
        knownIds: preBState.targets.map(t => t.targetId),
        dbName: preBState.dbName,
      }
    )

    const pageB = await context.newPage()
    // Count any incoming firestore_sequence_number_* storage events on B BEFORE B has advertised
    // both listens (ignores events emitted by A later during GC and replayed adoption) so a stray
    // primary heartbeat or transaction during B's boot can never mask a missing startup seed.
    await pageB.addInitScript(
      (ownKeyA: string) => {
        if (window !== window.top || !location.protocol.startsWith('http')) return
        ;(window as any).__trgcSeqEventsOnB = 0
        const bAlreadyAdvertisedTwo = (): boolean => {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i)
            if (!k || !k.startsWith('firestore_clients_') || k === ownKeyA) continue
            try {
              const parsed = JSON.parse(localStorage.getItem(k) ?? '')
              if (Array.isArray(parsed?.activeTargetIds) && parsed.activeTargetIds.length >= 2) return true
            } catch {}
          }
          return false
        }
        window.addEventListener(
          'storage',
          (ev: StorageEvent) => {
            if (
              ev.storageArea === localStorage &&
              typeof ev.key === 'string' &&
              ev.key.startsWith('firestore_sequence_number_') &&
              !bAlreadyAdvertisedTwo()
            ) {
              ;(window as any).__trgcSeqEventsOnB++
            }
          },
          true
        )
      },
      clientKeyA
    )
    const trackB = attachTracker(pageB)
    await pageB.goto('/')

    await expect
      .poll(() => pageA.evaluate(() => (window as any).__trgc.captureState().fired), { timeout: 30_000 })
      .toBe(true)
    const cap = await pageA.evaluate(() => (window as any).__trgc.captureState())
    const newTargetId: number = cap.capturedNewTargetId
    const clientKeyB: string = cap.capturedPeerKey
    expect(newTargetId, 'captured fresh target ID allocated by B').toBeGreaterThan(0)
    expect(clientKeyB, 'captured B client key').toBeTruthy()
    expect(
      await pageB.evaluate(() => (window as any).__trgcSeqEventsOnB ?? -1),
      'no primary sequence storage event arrived on B during boot'
    ).toBe(0)

    const { preGcSeqs, gcResult }: { preGcSeqs: { newTargetSeq: number | null; sharedTargetSeq: number | null }; gcResult: LruResults } =
      await pageA.evaluate(() => (window as any).__trgc.awaitCapturedTwoListenResults())
    // Explicit attribution: no sequence numbers are advanced by `pins.patch` — B allocates its new
    // target from targetGlobal (between highestGlobal and minFillerSeq) and joining shared items
    // leaves items at its original low sequence number; GC runs and spares B's advertised target.
    expect(
      preGcSeqs.newTargetSeq,
      `B new target ${newTargetId} persisted seq (${preGcSeqs.newTargetSeq}) sits above targetGlobal (${highestGlobal}) and below fillers (${minFillerSeq})`
    ).toBeGreaterThan(highestGlobal)
    expect(
      preGcSeqs.newTargetSeq,
      `B new target ${newTargetId} persisted seq (${preGcSeqs.newTargetSeq}) was not artificially lifted above fillers (${minFillerSeq})`
    ).toBeLessThan(minFillerSeq)
    expect(
      preGcSeqs.sharedTargetSeq,
      `already-active shared items target ${sharedItemsTarget!.targetId} kept its low seq (${sharedItemsSeqBefore})`
    ).toBe(sharedItemsSeqBefore)
    // Collection must really run; zero deletions is valid here (when the lowest entries are pinned).
    expect(gcResult.didRun, 'real LRU collection ran after both B listens committed').toBe(true)

    // Resume A's 4 s metadata refresh loop and restore A's network now that collection and replayed
    // adoption have been queued, so A watches B's new target on the server stream and delivers fresh results.
    const resumedMeta = await pageA.evaluate(() => (window as any).__trgc.resumeMetadataTimer())
    expect(resumedMeta.resumed, 'resumed A 4 s client_metadata_refresh timer after collection').toBe(true)
    await unblockChannels()

    // Deliver a fresh server document matching B's new instances listen from an independent admin
    // writer; surface any fatal SDK error on A immediately so a failing build prints the exact line.
    const instMarker = `two_listen_srv_${Date.now()}`
    await firestore()
      .collection('instances')
      .doc(instMarker)
      .set({
        user: user.uid,
        attr: {},
        update_time: Date.now() + 60_000,
        focus_time: Date.now() + 60_000,
        init_time: Date.now(),
        server_domain: instMarker,
      })

    let deliveryOutcome = 'WAITING'
    const deliveryStart = Date.now()
    let nudgedOnlineAgain = false
    await expect
      .poll(
        async () => {
          const fatal = trackA.fatals.find(
            f => f.kind === 'unhandled' || f.kind === 'b815' || f.kind === 'assert' || f.kind === 'pageerror'
          )
          if (fatal) {
            deliveryOutcome = `FATAL: ${fatal.text}`
            return true
          }
          const got = await pageB.evaluate(
            tag => Array.isArray((window as any)._instances) && (window as any)._instances.some((i: any) => i?.server_domain === tag),
            instMarker
          )
          if (got) {
            deliveryOutcome = 'DELIVERED'
            return true
          }
          if (!nudgedOnlineAgain && Date.now() - deliveryStart > 5_000) {
            nudgedOnlineAgain = true
            await pageA.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => {})
          }
          return false
        },
        { timeout: 25_000 }
      )
      .toBe(true)
    expect(deliveryOutcome, 'fresh server instances doc delivered to B through its new target without fatal on A').toBe('DELIVERED')

    await waitForApp(pageB)

    // Verify newTargetId survived in IDB, is active on A, and reached WebStorage state 'current'.
    const postState = await readFullIdbState(pageA)
    expect(postState.targets.some(t => t.targetId === newTargetId), `new target ${newTargetId} survived collection in IDB`).toBe(true)
    expect(postState.clientsInStorage[clientKeyB] ?? [], `B advertises ${newTargetId}`).toContain(newTargetId)
    expect(
      await pageA.evaluate(tid => (window as any).__trgc.isTargetActiveOnPrimary(tid), newTargetId),
      `A actively watches B's new target ${newTargetId}`
    ).toBe(true)
    await expect
      .poll(() => pageA.evaluate(tid => (window as any).__trgc.getTargetWebStorageState(tid), newTargetId), { timeout: 10_000 })
      .toBe('current')

    // Bounded subsequent writes on BOTH A and B must succeed and land on the server.
    await verifyServerAckedWrite(pageA, user.uid, 'ack_a_two_listen', `ack_a_${Date.now()}`)
    await verifyServerAckedWrite(pageB, user.uid, 'ack_b_two_listen', `ack_b_${Date.now()}`)

    const warnA = await readWarningModal(pageA)
    const warnB = await readWarningModal(pageB)
    expect(postState.ownerId, 'A retained primary lease').toBe(clientIdA)
    expect(trackA.fatals, 'no fatals or lease errors on A').toEqual([])
    expect(trackB.fatals.filter(f => f.kind !== 'lease'), 'no fatals on B').toEqual([])
    expect(warnA.modalVisible, `no warning modal on A (${warnA.modalText ?? ''})`).toBe(false)
    expect(warnB.modalVisible, `no warning modal on B (${warnB.modalText ?? ''})`).toBe(false)
  } finally {
    await pageA.evaluate(() => (window as any).__trgc?.resumeMetadataTimer?.()).catch(() => {})
    await unblockChannels()
    await context.close()
    await cleanAccount(user.uid)
  }
})
