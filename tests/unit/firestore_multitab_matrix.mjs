#!/usr/bin/env node
// Fast zero-dependency Node harness driving the real @firebase/firestore browser ESM multi-tab
// components (MultiTabOfflineComponentProvider, OnlineComponentProvider, IndexedDbPersistence,
// WebStorageSharedClientState, LocalStoreImpl, SyncEngineImpl, IndexedDbLruDelegateImpl,
// LruGarbageCollectorImpl, AsyncQueueImpl) against an in-memory IndexedDB + multi-window
// localStorage shim to verify the 15-column multi-tab GC/adoption matrix and 3 WebStorage hazard checks.
//
// Imported by tests/unit/firestore_multitab_gc.spec.ts and runnable directly from Node:
//   node tests/unit/firestore_multitab_matrix.mjs <browser-esm-chunk> [--old <released-esm-chunk>] [--node-modules <dir>] [--verbose] [--hazards]
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, resolve } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { createFakeIndexedDB, FakeIDBKeyRange } from './firestore_idb_shim.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_APP_DIR = resolve(HERE, '../..')

const EXTRA_EXPORTS = `
export const __TEST__ = {
  MultiTabOfflineComponentProvider: __PRIVATE_MultiTabOfflineComponentProvider,
  OnlineComponentProvider,
  AsyncQueueImpl: __PRIVATE_AsyncQueueImpl,
  User,
  DatabaseId,
  ResourcePath,
  DocumentKey,
  RemoteEvent,
  TargetChange,
  MutableDocument,
  SnapshotVersion,
  Timestamp,
  ObjectValue,
  ByteString,
  newQueryForPath: __PRIVATE_newQueryForPath,
  indexedDbStoragePrefix: __PRIVATE_indexedDbStoragePrefix,
  localStoreApplyRemoteEventToLocalCache: __PRIVATE_localStoreApplyRemoteEventToLocalCache,
  syncEngineListen: __PRIVATE_syncEngineListen,
  syncEngineUnlisten: __PRIVATE_syncEngineUnlisten,
  documentKeySet: __PRIVATE_documentKeySet,
  documentMap,
  makeDatabaseInfo: __PRIVATE_makeDatabaseInfo,
  setLogLevel,
};
`

export const COLUMNS = [
  'coldReuse',
  'fb8',
  't2_3winClob',
  't3_mixedOldC',
  't4_2winDelay',
  't5_mixedRk3',
  'noShieldFreshB',
  'noShieldCClob',
  'pair',
  'sleepy',
  'third',
  'thirdSame',
  'coldOldB',
  'coldLagB',
  'badStorage',
]

// Reconstructs a pre-Change-2 (released) peer ESM chunk in memory by removing `pins.patch`'s
// peer-target union in IndexedDbLruDelegateImpl.removeTargets so the mixed-version columns
// (`t3_mixedOldC`, `t5_mixedRk3`, `pair`, `third`, `coldOldB`) work without git history or extra blobs.
export function stripPinsToReleased(esmSource) {
  const re =
    /(removeTargets\(([\w$]+),\s*([\w$]+),\s*([\w$]+)\)\s*\{\s*const ([\w$]+) = this\.db\.getTargetCache\(\);\s*)return this\.[\w$]+ \? this\.[\w$]+\(\2\)\.next\(\([\w$]+ => \{[\s\S]*?return \5\.removeTargets\(\2, \3, [\w$]+\);\s*\}\)\) : \5\.removeTargets\(\2, \3, \4\);(\s*\})/g
  const matches = [...esmSource.matchAll(re)]
  if (matches.length !== 1) {
    throw new Error(`Expected 1 pins removeTargets block in ESM chunk, found ${matches.length}`)
  }
  return esmSource.replace(re, '$1return $5.removeTargets($2, $3, $4);$6')
}

// Synthesizes the unguarded `old_to_pins.diff` pattern (calls RemoteClientState.fromWebStorageEntry
// without try/catch inside getPeerAdvertisedTargetIds) solely as a witness for the malformed-WebStorage
// hazard check: proves unguarded parsing crashes GC with `b815` on a `"null"` peer entry.
function patchPinsToUnsafeWitness(pinsSource) {
  const fnMatch = pinsSource.match(/__PRIVATE_RemoteClientState\.([\w$]+)\(/)
  if (!fnMatch) {
    throw new Error('Could not locate __PRIVATE_RemoteClientState.fromWebStorageEntry in ESM chunk')
  }
  const fromEntryMethod = fnMatch[1]
  const re =
    /for \(const ([\w$]+) of ([\w$]+)\) if \(\1\.clientId !== this\.clientId\) try \{\s*const ([\w$]+) = createWebStorageClientStateKey\(this\.persistenceKey, \1\.clientId\),\s*([\w$]+) = ([\w$]+)\.getItem\(\3\);\s*if \(!\4\) continue;[\s\S]*?Failed to read advertised targets for client[^\n]+\n\s*\}/g
  const matches = [...pinsSource.matchAll(re)]
  if (matches.length !== 1) {
    throw new Error(`Expected 1 guarded peer-reader loop in ESM chunk, found ${matches.length}`)
  }
  return pinsSource.replace(
    re,
    `for (const $1 of $2) if ($1.clientId !== this.clientId) { const $3 = createWebStorageClientStateKey(this.persistenceKey, $1.clientId), $4 = $5.getItem($3); if (!$4) continue; const __c = __PRIVATE_RemoteClientState.${fromEntryMethod}($1.clientId, $4); if (__c) __c.activeTargetIds.forEach((__id => r.push(__id))); }`
  )
}

export function resolveInstalledFirestoreChunk(appDir = DEFAULT_APP_DIR) {
  const distDir = resolve(appDir, 'node_modules/@firebase/firestore/dist')
  const indexEsm = readFileSync(resolve(distDir, 'index.esm.js'), 'utf8')
  const chunks = [...new Set([...indexEsm.matchAll(/\bfrom\s+['"](\.\/common-[^'"]+\.esm\.js)['"]/g)].map(m => m[1]))]
  if (chunks.length !== 1) {
    throw new Error(`Expected 1 browser common ESM chunk in ${distDir}/index.esm.js, found ${chunks.length}`)
  }
  return resolve(distDir, chunks[0])
}

function findNodeModules(chunkPath, explicitDir) {
  if (explicitDir) {
    if (!existsSync(explicitDir)) throw new Error(`--node-modules not found: ${explicitDir}`)
    return explicitDir
  }
  let cur = dirname(chunkPath)
  for (;;) {
    const cand = resolve(cur, 'node_modules')
    if (existsSync(resolve(cand, '@firebase/app'))) return cand
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const fallback = resolve(DEFAULT_APP_DIR, 'node_modules')
  if (existsSync(resolve(fallback, '@firebase/app'))) return fallback
  throw new Error('Could not locate node_modules containing @firebase/app; pass --node-modules <dir>.')
}

class MultiTabEnv {
  constructor(mods) {
    this.mods = mods
    this.idb = createFakeIndexedDB()
    globalThis.indexedDB = this.idb
    this.store = new Map()
    this.windows = []
    this.pending = new Map()
    const anyMod = Object.values(mods)[0]
    this.dbId = new anyMod.DatabaseId('test-proj', '(default)')
    this.persistenceKey = anyMod.indexedDbStoragePrefix(this.dbId, '[DEFAULT]')
  }

  createWindow(name, buildKey) {
    const T = this.mods[buildKey]
    const env = this
    const listeners = { storage: [], pagehide: [] }
    const docListeners = { visibilitychange: [] }
    // Avoid '_' in clientId because WebStorageSharedClientState's clientStateKeyRe matches ([^_]*)$
    const clientId = `${name}${buildKey.replace(/[^a-zA-Z0-9]/g, '')}`
    this.pending.set(clientId, [])

    const storage = {
      get length() {
        return env.store.size
      },
      key(i) {
        return [...env.store.keys()][i] ?? null
      },
      getItem(k) {
        if (w.throwOnGetKey && k === w.throwOnGetKey) {
          throw new Error('SecurityError: simulated localStorage getItem failure')
        }
        return env.store.has(k) ? env.store.get(k) : null
      },
      setItem(k, v) {
        const s = String(v)
        const oldVal = env.store.has(k) ? env.store.get(k) : null
        env.store.set(k, s)
        env._broadcast(clientId, k, oldVal, s)
      },
      removeItem(k) {
        const oldVal = env.store.has(k) ? env.store.get(k) : null
        env.store.delete(k)
        env._broadcast(clientId, k, oldVal, null)
      },
    }

    const win = {
      localStorage: storage,
      indexedDB: env.idb,
      addEventListener(type, fn) {
        ;(listeners[type] ||= []).push(fn)
      },
      removeEventListener(type, fn) {
        const arr = listeners[type]
        if (arr) {
          const idx = arr.indexOf(fn)
          if (idx >= 0) arr.splice(idx, 1)
        }
      },
      dispatchStorage(ev) {
        for (const fn of [...listeners.storage]) fn(ev)
      },
    }
    const doc = {
      visibilityState: 'visible',
      addEventListener(type, fn) {
        ;(docListeners[type] ||= []).push(fn)
      },
      removeEventListener(type, fn) {
        const arr = docListeners[type]
        if (arr) {
          const idx = arr.indexOf(fn)
          if (idx >= 0) arr.splice(idx, 1)
        }
      },
    }

    const w = {
      name,
      buildKey,
      clientId,
      T,
      win,
      doc,
      storage,
      holdIncoming: false,
      closed: false,
      heartbeatOp: null,
      throwOnGetKey: null,
    }
    this.windows.push(w)
    return w
  }

  clientStateKey(clientId) {
    return `firestore_clients_${this.persistenceKey}_${clientId}`
  }

  _broadcast(fromClientId, key, oldValue, newValue) {
    for (const w of this.windows) {
      if (w.clientId === fromClientId || w.closed) continue
      const ev = new StorageEvent('storage', { key, oldValue, newValue, storageArea: w.storage })
      if (!w.holdIncoming) w.win.dispatchStorage(ev)
      else this.pending.get(w.clientId).push(ev)
    }
  }

  deliverTo(w) {
    const q = this.pending.get(w.clientId)
    this.pending.set(w.clientId, [])
    for (const ev of q) w.win.dispatchStorage(ev)
  }

  _cancelAllTimers(w) {
    for (const v of Object.values(w.queue)) {
      if (Array.isArray(v)) {
        for (const op of [...v]) {
          if (op?.timerId === 'client_metadata_refresh') w.heartbeatOp = op
          op?.cancel?.()
        }
      }
    }
  }

  cleanupTimers() {
    for (const w of this.windows) {
      if (w.queue) this._cancelAllTimers(w)
    }
  }

  async startWindow(w, { cacheSizeBytes = 1024 * 1024 } = {}) {
    const T = w.T
    const queue = new T.AsyncQueueImpl()
    const user = new T.User('u1')
    const online = new T.OnlineComponentProvider()
    const origCreateRemote = online.createRemoteStore.bind(online)
    online.createRemoteStore = cfg => {
      const rs = origCreateRemote(cfg)
      // OfflineCause.UserDisabled (0) keeps RemoteStoreImpl real without opening network sockets
      Object.values(rs)
        .find(v => v instanceof Set)
        .add(0)
      return rs
    }
    const offline = new T.MultiTabOfflineComponentProvider(online, cacheSizeBytes)
    const cfg = {
      asyncQueue: queue,
      databaseInfo: T.makeDatabaseInfo(new T.DatabaseId('test-proj', '(default)'), 'app', '[DEFAULT]', '', {
        host: 'localhost:8080',
        ssl: false,
        ignoreUndefinedProperties: false,
        cacheSizeBytes,
        forceLongPolling: false,
        autoDetectLongPolling: false,
        experimentalLongPollingOptions: {},
        useFetchStreams: false,
      }),
      clientId: w.clientId,
      authCredentials: { start() {}, getToken: async () => null, invalidateToken() {}, shutdown() {} },
      appCheckCredentials: { start() {}, getToken: async () => null, invalidateToken() {}, shutdown() {} },
      initialUser: user,
      maxConcurrentLimboResolutions: 100,
    }

    w.queue = queue
    await queue.enqueue(async () => {
      globalThis.window = w.win
      globalThis.document = w.doc
      try {
        await offline.initialize(cfg)
      } finally {
        globalThis.window = undefined
        globalThis.document = undefined
      }
    })
    w.persistence = offline.persistence
    w.localStore = offline.localStore
    w.syncEngine = online.syncEngine
    offline.gcScheduler?.stop()
    offline.indexBackfillerScheduler?.stop()
    await queue.enqueue(async () => {})
    this._cancelAllTimers(w)
  }

  async triggerRealClientMetadataRefresh(w) {
    if (!w.heartbeatOp) throw new Error('No client_metadata_refresh DelayedOperation captured')
    const fn = Object.values(w.heartbeatOp).find(v => typeof v === 'function' && v.toString().includes('.then'))
    if (!fn) throw new Error('Could not find ClientMetadataRefresh callback on DelayedOperation')
    await w.queue.enqueue(() => fn())
    this._cancelAllTimers(w)
  }

  async listen(w, path) {
    const T = w.T
    return await w.queue.enqueue(() => T.syncEngineListen(w.syncEngine, T.newQueryForPath(T.ResourcePath.fromString(path)), true))
  }

  async unlisten(w, path) {
    const T = w.T
    return await w.queue.enqueue(() => T.syncEngineUnlisten(w.syncEngine, T.newQueryForPath(T.ResourcePath.fromString(path)), true))
  }

  async injectBigDocs(w, targetId, count = 2, bytesEach = 600_000) {
    const T = w.T
    const ver = T.SnapshotVersion.fromTimestamp(new T.Timestamp(1000, 0))
    const pad = 'x'.repeat(bytesEach)
    let map = T.documentMap()
    let added = T.documentKeySet()
    for (let i = 0; i < count; i++) {
      const key = new T.DocumentKey(T.ResourcePath.fromString(`items/big_${i}`))
      const doc = T.MutableDocument.newFoundDocument(
        key,
        ver,
        ver,
        new T.ObjectValue({ mapValue: { fields: { pad: { stringValue: pad } } } })
      )
      map = map.insert(key, doc)
      added = added.add(key)
    }
    const tc = new T.TargetChange(T.ByteString.EMPTY_BYTE_STRING, true, added, T.documentKeySet(), T.documentKeySet())
    const re = new T.RemoteEvent(ver, new Map([[targetId, tc]]), new Map(), map, T.documentMap(), T.documentKeySet())
    await w.queue.enqueue(() => T.localStoreApplyRemoteEventToLocalCache(w.localStore, re))
  }

  async gc(w) {
    return await w.queue.enqueue(() => w.localStore.collectGarbage(w.persistence.referenceDelegate.garbageCollector))
  }

  async settleAndCheckAlive(w, getLastFatal) {
    for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 10))
    try {
      await w.queue.enqueue(async () => 'ok')
      this.cleanupTimers()
      return { status: 'ALIVE', b815: false, fatal: null }
    } catch (e) {
      this.cleanupTimers()
      return { status: 'DEAD', b815: String(e).includes('b815'), fatal: getLastFatal() }
    }
  }
}

async function runAllColumns(mods, buildKey, oldKey, getLastFatal, resetFatal) {
  const results = {}

  // 1. coldReuse: secondary B re-listens to cold unpinned history/h_0; A collects before adopting B.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.injectBigDocs(A, 2, 1, 100)
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    A.holdIncoming = true
    await env.listen(B, 'history/h_0')
    await env.gc(A)
    env.deliverTo(A)
    results.coldReuse = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 2. fb8: fresh secondary B opens new instances/b + shared pinned items/shared after A's fillers advanced past targetGlobal.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'instances/a')
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 4)
    for (let p = 0; p < 3; p++) {
      for (let i = 0; i < 18; i++) {
        await env.listen(A, `history/h_${i}`)
        await env.unlisten(A, `history/h_${i}`)
      }
    }
    A.holdIncoming = true
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    await env.listen(B, 'instances/b')
    await env.listen(B, 'items/shared')
    await env.gc(A)
    env.deliverTo(A)
    results.fb8 = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 3. t2_3winClob: 3 windows of one build; lagging C's 4s ClientMetadataRefresh heartbeat overwrites localStorage[seq] downward before fresh B opens.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'instances/a')
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 4)
    for (let i = 0; i < 18; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    const C = env.createWindow('C', buildKey)
    await env.startWindow(C)
    C.holdIncoming = true
    for (let p = 0; p < 2; p++) {
      for (let i = 0; i < 18; i++) {
        await env.listen(A, `history/h_${i}`)
        await env.unlisten(A, `history/h_${i}`)
      }
    }
    await env.triggerRealClientMetadataRefresh(C)
    A.holdIncoming = true
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    await env.listen(B, 'instances/b')
    await env.listen(B, 'items/shared')
    await env.gc(A)
    env.deliverTo(A)
    results.t2_3winClob = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 4. t3_mixedOldC: 3 windows, zero delayed events to C or B; old peer C opens fresh and overwrites localStorage[seq] in getActiveClients(), then fresh B opens.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'instances/a')
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 4)
    for (let p = 0; p < 3; p++) {
      for (let i = 0; i < 18; i++) {
        await env.listen(A, `history/h_${i}`)
        await env.unlisten(A, `history/h_${i}`)
      }
    }
    const C = env.createWindow('C', oldKey)
    await env.startWindow(C)
    A.holdIncoming = true
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    await env.listen(B, 'instances/b')
    await env.listen(B, 'items/shared')
    await env.gc(A)
    env.deliverTo(A)
    results.t3_mixedOldC = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 5. t4_2winDelay: 2 windows only; B already started before A's filler passes and B's incoming storage events lag, then B opens instances/b + items/shared.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'instances/a')
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 4)
    for (let i = 0; i < 18; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    B.holdIncoming = true
    for (let p = 0; p < 2; p++) {
      for (let i = 0; i < 18; i++) {
        await env.listen(A, `history/h_${i}`)
        await env.unlisten(A, `history/h_${i}`)
      }
    }
    A.holdIncoming = true
    await env.listen(B, 'instances/b')
    await env.listen(B, 'items/shared')
    await env.gc(A)
    env.deliverTo(A)
    results.t4_2winDelay = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 6. t5_mixedRk3: 3 windows, zero lagging counters anywhere; cold history/X sits at rank k+1; old C re-listens to X while fresh B joins pinned items/shared.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'instances/a')
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 4)
    await env.listen(A, 'history/X')
    await env.unlisten(A, 'history/X')
    for (let i = 0; i < 18; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    const C = env.createWindow('C', oldKey)
    await env.startWindow(C)
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    A.holdIncoming = true
    await env.listen(C, 'history/X')
    await env.listen(B, 'items/shared')
    await env.gc(A)
    env.deliverTo(A)
    results.t5_mixedRk3 = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 7. noShieldFreshB & 8. noShieldCClob: fresh B opens a single new listen with only 1 pinned target on A.
  for (const [col, clobberByC] of [
    ['noShieldFreshB', false],
    ['noShieldCClob', true],
  ]) {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 19; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    let C = null
    if (clobberByC) {
      C = env.createWindow('C', buildKey)
      await env.startWindow(C)
      C.holdIncoming = true
    }
    for (let p = 0; p < 2; p++) {
      for (let i = 0; i < 19; i++) {
        await env.listen(A, `history/h_${i}`)
        await env.unlisten(A, `history/h_${i}`)
      }
    }
    if (clobberByC) await env.triggerRealClientMetadataRefresh(C)
    A.holdIncoming = true
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    await env.listen(B, 'instances/b')
    await env.gc(A)
    env.deliverTo(A)
    results[col] = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 9. pair: primary A + released secondary B each reopen different cold targets (h_0, h_1 on A; h_2, h_3 on B).
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 19; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const B = env.createWindow('B', oldKey)
    await env.startWindow(B)
    await env.listen(A, 'history/h_0')
    await env.listen(A, 'history/h_1')
    A.holdIncoming = true
    await env.listen(B, 'history/h_2')
    await env.listen(B, 'history/h_3')
    await env.gc(A)
    env.deliverTo(A)
    results.pair = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 10. sleepy: same two-window cold pair order on one build, with B's incoming storage events lagged.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    B.holdIncoming = true
    for (let i = 0; i < 19; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    await env.listen(A, 'history/h_0')
    await env.listen(A, 'history/h_1')
    A.holdIncoming = true
    await env.listen(B, 'history/h_2')
    await env.listen(B, 'history/h_3')
    await env.gc(A)
    env.deliverTo(A)
    results.sleepy = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 11. third: 3 windows — C reopens cold h_0, h_1, A adopts them, released secondary B reopens h_2, h_3.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 19; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const B = env.createWindow('B', oldKey)
    await env.startWindow(B)
    const C = env.createWindow('C', buildKey)
    await env.startWindow(C)
    await env.listen(C, 'history/h_0')
    await env.listen(C, 'history/h_1')
    await A.queue.enqueue(async () => {})
    A.holdIncoming = true
    await env.listen(B, 'history/h_2')
    await env.listen(B, 'history/h_3')
    await env.gc(A)
    env.deliverTo(A)
    results.third = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 12. thirdSame: same 3-window order with all 3 windows on buildKey and B's incoming storage events lagged.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    B.holdIncoming = true
    for (let i = 0; i < 19; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const C = env.createWindow('C', buildKey)
    await env.startWindow(C)
    await env.listen(C, 'history/h_0')
    await env.listen(C, 'history/h_1')
    await A.queue.enqueue(async () => {})
    A.holdIncoming = true
    await env.listen(B, 'history/h_2')
    await env.listen(B, 'history/h_3')
    await env.gc(A)
    env.deliverTo(A)
    results.thirdSame = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 13. coldOldB: primary A + released secondary B re-listens to coldest h_0; A collects before adopting B.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const B = env.createWindow('B', oldKey)
    await env.startWindow(B)
    A.holdIncoming = true
    await env.listen(B, 'history/h_0')
    await env.gc(A)
    env.deliverTo(A)
    results.coldOldB = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 14. coldLagB: primary A + same-build secondary B whose incoming storage events lagged re-listens to coldest h_0.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    const B = env.createWindow('B', buildKey)
    await env.startWindow(B)
    B.holdIncoming = true
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    A.holdIncoming = true
    await env.listen(B, 'history/h_0')
    await env.gc(A)
    env.deliverTo(A)
    results.coldLagB = await env.settleAndCheckAlive(A, getLastFatal)
  }

  // 15. badStorage: active peers have malformed JSON, "null", missing key, and mixed invalid activeTargetIds.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', buildKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const C = env.createWindow('C', buildKey)
    const D = env.createWindow('D', buildKey)
    const E = env.createWindow('E', buildKey)
    const F = env.createWindow('F', buildKey)
    await env.startWindow(C)
    await env.startWindow(D)
    await env.startWindow(E)
    await env.startWindow(F)
    env.store.set(env.clientStateKey(C.clientId), '{not valid json')
    env.store.set(env.clientStateKey(D.clientId), 'null')
    env.store.delete(env.clientStateKey(E.clientId))
    env.store.set(env.clientStateKey(F.clientId), '{"activeTargetIds":["bad",null,1.5,-0,999999],"updateTimeMs":1}')
    let gcRes = null
    try {
      gcRes = await env.gc(A)
    } catch {}
    const res = await env.settleAndCheckAlive(A, getLastFatal)
    if (res.status === 'ALIVE' && (!gcRes || !gcRes.didRun || gcRes.targetsRemoved < 1)) {
      results.badStorage = {
        status: 'DEAD',
        b815: false,
        fatal: `GC did not collect cold targets (gcRes=${JSON.stringify(gcRes)})`,
      }
    } else {
      results.badStorage = res
    }
  }

  return results
}

async function runPinsHazardChecks(mods, targetKey, getLastFatal, resetFatal) {
  const checks = []

  // 1. Throwing localStorage.getItem on one peer must not stop GC or drop valid peer B's cold h_0.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', targetKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const badPeer = env.createWindow('Bad', targetKey)
    const B = env.createWindow('B', targetKey)
    await env.startWindow(badPeer)
    await env.startWindow(B)
    A.throwOnGetKey = env.clientStateKey(badPeer.clientId)
    A.holdIncoming = true
    await env.listen(B, 'history/h_0')
    const gcRes = await env.gc(A)
    A.throwOnGetKey = null
    env.deliverTo(A)
    const res = await env.settleAndCheckAlive(A, getLastFatal)
    checks.push({
      name: 'pins + getItem throws SecurityError on one peer while B reopens h_0',
      ok: res.status === 'ALIVE' && gcRes.didRun && gcRes.targetsRemoved === 1,
      detail: `status=${res.status} didRun=${gcRes.didRun} targetsRemoved=${gcRes.targetsRemoved} (expected 1: h_1 removed, h_0 spared)`,
    })
  }

  // 2. Mixed invalid/valid activeTargetIds array still spares valid h_0 targetId.
  {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', targetKey)
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    await env.unlisten(A, 'items/shared')
    await env.listen(A, 'items/shared')
    const B = env.createWindow('B', targetKey)
    await env.startWindow(B)
    A.holdIncoming = true
    await env.listen(B, 'history/h_0')
    const bKey = env.clientStateKey(B.clientId)
    const orig = JSON.parse(env.store.get(bKey))
    const h0Id = orig.activeTargetIds[0]
    env.store.set(bKey, JSON.stringify({ activeTargetIds: ['bad', null, 1.5, h0Id], updateTimeMs: Date.now() }))
    const gcRes = await env.gc(A)
    env.deliverTo(A)
    const res = await env.settleAndCheckAlive(A, getLastFatal)
    checks.push({
      name: 'pins + mixed invalid/valid activeTargetIds still spares valid h_0 targetId',
      ok: res.status === 'ALIVE' && gcRes.didRun && gcRes.targetsRemoved === 1,
      detail: `status=${res.status} didRun=${gcRes.didRun} targetsRemoved=${gcRes.targetsRemoved} h0Id=${h0Id}`,
    })
  }

  // 3. Witness: unguarded RemoteClientState.fromWebStorageEntry without try/catch crashes on "null" peer entry.
  if (mods.pinsUnsafe) {
    resetFatal()
    const env = new MultiTabEnv(mods)
    const A = env.createWindow('A', 'pinsUnsafe')
    await env.startWindow(A)
    await env.listen(A, 'items/shared')
    await env.injectBigDocs(A, 2)
    for (let i = 0; i < 20; i++) {
      await env.listen(A, `history/h_${i}`)
      await env.unlisten(A, `history/h_${i}`)
    }
    const C = env.createWindow('C', 'pinsUnsafe')
    await env.startWindow(C)
    env.store.set(env.clientStateKey(C.clientId), 'null')
    let errMsg = null
    try {
      await env.gc(A)
    } catch (e) {
      errMsg = String(e).split('\n')[0]
    }
    const res = await env.settleAndCheckAlive(A, getLastFatal)
    checks.push({
      name: 'witness: unguarded fromWebStorageEntry crashes on "null" peer entry',
      ok: res.status === 'DEAD' && res.b815,
      detail: `status=${res.status} b815=${res.b815} err=${errMsg || res.fatal}`,
    })
  }

  return checks
}

export async function runMatrixForChunk({
  chunkPath,
  oldChunkPath = null,
  nodeModulesDir = null,
  includeHazardChecks = false,
} = {}) {
  const resolvedChunk = resolve(chunkPath ?? resolveInstalledFirestoreChunk())
  if (!existsSync(resolvedChunk)) throw new Error(`Chunk not found: ${resolvedChunk}`)
  const resolvedNm = findNodeModules(resolvedChunk, nodeModulesDir ? resolve(nodeModulesDir) : null)

  const prevIndexedDB = globalThis.indexedDB
  const prevKeyRange = globalThis.IDBKeyRange
  const prevStorageEvent = globalThis.StorageEvent
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document

  globalThis.IDBKeyRange = FakeIDBKeyRange
  if (typeof globalThis.StorageEvent === 'undefined') {
    globalThis.StorageEvent = class StorageEvent {
      constructor(type, init = {}) {
        this.type = type
        this.key = init.key ?? null
        this.oldValue = init.oldValue ?? null
        this.newValue = init.newValue ?? null
        this.storageArea = init.storageArea ?? null
      }
    }
  }

  let lastFatal = null
  const onUnhandled = err => {
    lastFatal = String(err)
  }
  process.on('unhandledRejection', onUnhandled)

  const workDir = mkdtempSync(resolve(tmpdir(), 'mindpage-fs-matrix-'))
  try {
    writeFileSync(resolve(workDir, 'package.json'), '{"type":"module"}\n')
    symlinkSync(resolvedNm, resolve(workDir, 'node_modules'))

    const targetSrc = readFileSync(resolvedChunk, 'utf8')
    const oldSrc = oldChunkPath ? readFileSync(resolve(oldChunkPath), 'utf8') : stripPinsToReleased(targetSrc)

    const loadChunk = async (name, src) => {
      const p = resolve(workDir, `${name}.mjs`)
      writeFileSync(p, `${src}\n${EXTRA_EXPORTS}`)
      const m = (await import(pathToFileURL(p).href)).__TEST__
      m.setLogLevel('silent')
      return m
    }

    const mods = {
      old: await loadChunk('old', oldSrc),
      target: await loadChunk('target', targetSrc),
    }
    if (includeHazardChecks) {
      mods.pinsUnsafe = await loadChunk('pinsUnsafe', patchPinsToUnsafeWitness(targetSrc))
    }

    const getLastFatal = () => lastFatal
    const resetFatal = () => {
      lastFatal = null
    }
    const columns = await runAllColumns(mods, 'target', 'old', getLastFatal, resetFatal)
    const hazardChecks = includeHazardChecks ? await runPinsHazardChecks(mods, 'target', getLastFatal, resetFatal) : []
    return { columns, hazardChecks }
  } finally {
    process.off('unhandledRejection', onUnhandled)
    globalThis.indexedDB = prevIndexedDB
    globalThis.IDBKeyRange = prevKeyRange
    globalThis.StorageEvent = prevStorageEvent
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    rmSync(workDir, { recursive: true, force: true })
  }
}

function isDirectCliRun() {
  return process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
}

if (isDirectCliRun()) {
  let targetPath = null
  let oldPath = null
  let nodeModulesDir = null
  let verbose = false
  let hazards = false
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]
    if (a === '--old') oldPath = process.argv[++i]
    else if (a === '--node-modules') nodeModulesDir = process.argv[++i]
    else if (a === '--verbose' || a === '-v') verbose = true
    else if (a === '--hazards') hazards = true
    else if (!targetPath) targetPath = a
    else throw new Error(`Unexpected argument: ${a}`)
  }
  const chunkPath = targetPath ? resolve(targetPath) : resolveInstalledFirestoreChunk()
  runMatrixForChunk({ chunkPath, oldChunkPath: oldPath, nodeModulesDir, includeHazardChecks: hazards })
    .then(({ columns, hazardChecks }) => {
      const label = basename(chunkPath)
      const labelWidth = Math.max(8, label.length)
      const colWidths = COLUMNS.map(c => Math.max(c.length, 5))
      console.log(`${'Build'.padEnd(labelWidth)} | ${COLUMNS.map((c, i) => c.padEnd(colWidths[i])).join(' | ')}`)
      console.log(`${'-'.repeat(labelWidth)}-+-${colWidths.map(w => '-'.repeat(w)).join('-+-')}`)
      console.log(`${label.padEnd(labelWidth)} | ${COLUMNS.map((c, i) => columns[c].status.padEnd(colWidths[i])).join(' | ')}`)
      if (verbose) {
        for (const c of COLUMNS) {
          if (columns[c].status === 'DEAD') {
            console.log(`  [${label}] ${c}: b815=${columns[c].b815} fatal=${columns[c].fatal}`)
          }
        }
      }
      if (hazardChecks.length) {
        console.log('\nWebStorage hazard checks:')
        for (const h of hazardChecks) {
          console.log(`  ${h.ok ? 'PASS' : 'FAIL'} ${h.name} (${h.detail})`)
        }
      }
    })
    .catch(err => {
      console.error(err)
      process.exit(1)
    })
}
