// Minimal zero-dependency in-memory IndexedDB + IDBKeyRange shim for Firestore SimpleDb in Node.
// Adapted from the multi-tab Firestore LRU GC / adoption verification harness.
export function cmpKey(a, b) {
  const rank = k => {
    if (typeof k === 'number') return 0
    if (k instanceof Date) return 1
    if (typeof k === 'string') return 2
    if (k instanceof Uint8Array || k instanceof ArrayBuffer) return 3
    if (Array.isArray(k)) return 4
    return 5
  }
  const ra = rank(a)
  const rb = rank(b)
  if (ra !== rb) return ra < rb ? -1 : 1
  if (ra === 0) return a < b ? -1 : a > b ? 1 : 0
  if (ra === 1) return a.getTime() < b.getTime() ? -1 : a.getTime() > b.getTime() ? 1 : 0
  if (ra === 2) return a < b ? -1 : a > b ? 1 : 0
  if (ra === 3) {
    const ba = a instanceof Uint8Array ? a : new Uint8Array(a)
    const bb = b instanceof Uint8Array ? b : new Uint8Array(b)
    for (let i = 0; i < Math.min(ba.length, bb.length); i++) {
      if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1
    }
    return ba.length < bb.length ? -1 : ba.length > bb.length ? 1 : 0
  }
  if (ra === 4) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = cmpKey(a[i], b[i])
      if (c !== 0) return c
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0
  }
  return 0
}

export class FakeIDBKeyRange {
  constructor(lower, upper, lowerOpen, upperOpen) {
    this.lower = lower
    this.upper = upper
    this.lowerOpen = !!lowerOpen
    this.upperOpen = !!upperOpen
  }
  includes(key) {
    if (this.lower !== undefined) {
      const c = cmpKey(key, this.lower)
      if (this.lowerOpen ? c <= 0 : c < 0) return false
    }
    if (this.upper !== undefined) {
      const c = cmpKey(key, this.upper)
      if (this.upperOpen ? c >= 0 : c > 0) return false
    }
    return true
  }
  static only(v) {
    return new FakeIDBKeyRange(v, v, false, false)
  }
  static lowerBound(l, lo = false) {
    return new FakeIDBKeyRange(l, undefined, lo, false)
  }
  static upperBound(u, uo = false) {
    return new FakeIDBKeyRange(undefined, u, false, uo)
  }
  static bound(l, u, lo = false, uo = false) {
    return new FakeIDBKeyRange(l, u, lo, uo)
  }
}

function extractKeyPath(obj, kp) {
  if (kp == null) return undefined
  if (Array.isArray(kp)) {
    const out = []
    for (const p of kp) {
      const v = extractKeyPath(obj, p)
      if (v === undefined) return undefined
      out.push(v)
    }
    return out
  }
  const parts = String(kp).split('.')
  let cur = obj
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[part]
  }
  return cur
}

function setKeyPath(obj, kp, val) {
  const parts = String(kp).split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]]
  cur[parts[parts.length - 1]] = val
}

const cloneVal = v => structuredClone(v)

class StoreData {
  constructor(name, options = {}) {
    this.name = name
    this.keyPath = options.keyPath ?? null
    this.autoIncrement = !!options.autoIncrement
    this.nextAutoKey = 1
    this.rows = []
    this.indexes = new Map()
  }
  _findIdx(key) {
    let lo = 0
    let hi = this.rows.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cmpKey(this.rows[mid].key, key) < 0) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  get(key) {
    if (key instanceof FakeIDBKeyRange) {
      for (const r of this.rows) if (key.includes(r.key)) return cloneVal(r.value)
      return undefined
    }
    const i = this._findIdx(key)
    if (i < this.rows.length && cmpKey(this.rows[i].key, key) === 0) return cloneVal(this.rows[i].value)
    return undefined
  }
  put(value, explicitKey, isAdd = false) {
    const val = cloneVal(value)
    let key = explicitKey
    if (key === undefined && this.keyPath != null) key = extractKeyPath(val, this.keyPath)
    if (key === undefined && this.autoIncrement) {
      key = this.nextAutoKey++
      if (this.keyPath != null && typeof this.keyPath === 'string') setKeyPath(val, this.keyPath, key)
    }
    if (typeof key === 'number' && this.autoIncrement && key >= this.nextAutoKey) {
      this.nextAutoKey = Math.floor(key) + 1
    }
    const i = this._findIdx(key)
    if (i < this.rows.length && cmpKey(this.rows[i].key, key) === 0) {
      if (isAdd) throw new Error('ConstraintError: key already exists')
      this.rows[i] = { key: cloneVal(key), value: val }
    } else {
      this.rows.splice(i, 0, { key: cloneVal(key), value: val })
    }
    return cloneVal(key)
  }
  delete(keyOrRange) {
    if (keyOrRange instanceof FakeIDBKeyRange) {
      this.rows = this.rows.filter(r => !keyOrRange.includes(r.key))
      return
    }
    const i = this._findIdx(keyOrRange)
    if (i < this.rows.length && cmpKey(this.rows[i].key, keyOrRange) === 0) {
      this.rows.splice(i, 1)
    }
  }
  indexEntries(indexName) {
    const def = this.indexes.get(indexName)
    if (!def) throw new Error(`Missing index ${indexName} on ${this.name}`)
    const out = []
    for (const r of this.rows) {
      const ik = extractKeyPath(r.value, def.keyPath)
      if (ik !== undefined) out.push({ indexKey: ik, primaryKey: r.key, value: r.value })
    }
    out.sort((a, b) => {
      const c = cmpKey(a.indexKey, b.indexKey)
      return c !== 0 ? c : cmpKey(a.primaryKey, b.primaryKey)
    })
    return out
  }
}

class FakeRequest {
  constructor() {
    this.result = undefined
    this.error = null
    this.onsuccess = null
    this.onerror = null
    this.onupgradeneeded = null
  }
}

class FakeTransaction {
  constructor(db, storeNames, mode) {
    this.db = db
    this.mode = mode
    this.objectStoreNames = storeNames
    this.oncomplete = null
    this.onerror = null
    this.onabort = null
    this.error = null
    this._pending = 0
    this._aborted = false
    this._done = false
    this._scheduleCheck()
  }
  _scheduleCheck() {
    queueMicrotask(() => {
      if (!this._done && !this._aborted && this._pending === 0) {
        this._done = true
        this.oncomplete?.({ target: this })
      }
    })
  }
  _runReq(fn) {
    const req = new FakeRequest()
    this._pending++
    queueMicrotask(() => {
      if (this._aborted) {
        this._pending--
        return
      }
      try {
        req.result = fn()
        this._pending--
        req.onsuccess?.({ target: req })
      } catch (err) {
        req.error = err
        this.error = err
        this._pending--
        req.onerror?.({ target: req })
      }
      this._scheduleCheck()
    })
    return req
  }
  abort() {
    if (this._aborted || this._done) return
    this._aborted = true
    this._done = true
    queueMicrotask(() => this.onabort?.({ target: this }))
  }
  objectStore(name) {
    const sd = this.db._stores.get(name)
    if (!sd) throw new Error(`ObjectStore not found: ${name}`)
    return new FakeObjectStore(this, sd)
  }
}

function makeCursorReq(tx, storeData, getEntries, range, direction = 'next', keysOnly = false) {
  const req = new FakeRequest()
  const rev = direction === 'prev' || direction === 'prevunique'
  const match = k => {
    if (range == null) return true
    if (range instanceof FakeIDBKeyRange) return range.includes(k)
    return cmpKey(k, range) === 0
  }
  let lastKey
  let lastPrimary
  let started = false

  const step = targetKey => {
    tx._pending++
    queueMicrotask(() => {
      if (tx._aborted) {
        tx._pending--
        return
      }
      try {
        const entries = getEntries().filter(e => match(e.key))
        if (rev) entries.reverse()
        let chosen = null
        for (const e of entries) {
          if (targetKey !== undefined) {
            const c = cmpKey(e.key, targetKey)
            if (rev ? c <= 0 : c >= 0) {
              const pastLast =
                !started ||
                (rev
                  ? cmpKey(e.key, lastKey) < 0 || (cmpKey(e.key, lastKey) === 0 && cmpKey(e.primaryKey, lastPrimary) < 0)
                  : cmpKey(e.key, lastKey) > 0 || (cmpKey(e.key, lastKey) === 0 && cmpKey(e.primaryKey, lastPrimary) > 0))
              if (pastLast) {
                chosen = e
                break
              }
            }
          } else if (!started) {
            chosen = e
            break
          } else {
            const c = cmpKey(e.key, lastKey)
            const ok = rev
              ? c < 0 || (c === 0 && cmpKey(e.primaryKey, lastPrimary) < 0)
              : c > 0 || (c === 0 && cmpKey(e.primaryKey, lastPrimary) > 0)
            if (ok) {
              chosen = e
              break
            }
          }
        }
        started = true
        if (!chosen) {
          req.result = null
        } else {
          lastKey = chosen.key
          lastPrimary = chosen.primaryKey
          req.result = {
            key: cloneVal(chosen.key),
            primaryKey: cloneVal(chosen.primaryKey),
            ...(keysOnly ? {} : { value: cloneVal(chosen.value) }),
            continue: nextKey => step(nextKey),
            delete: () =>
              tx._runReq(() => {
                storeData.delete(chosen.primaryKey)
                return undefined
              }),
          }
        }
        tx._pending--
        req.onsuccess?.({ target: req })
      } catch (err) {
        req.error = err
        tx._pending--
        req.onerror?.({ target: req })
      }
      tx._scheduleCheck()
    })
  }
  step(undefined)
  return req
}

class FakeIndex {
  constructor(tx, sd, indexName) {
    this.tx = tx
    this.sd = sd
    this.indexName = indexName
  }
  getAll(range, count) {
    return this.tx._runReq(() => {
      const match = k => (range == null ? true : range instanceof FakeIDBKeyRange ? range.includes(k) : cmpKey(k, range) === 0)
      let vals = this.sd
        .indexEntries(this.indexName)
        .filter(e => match(e.indexKey))
        .map(e => cloneVal(e.value))
      if (count !== undefined) vals = vals.slice(0, count)
      return vals
    })
  }
  openCursor(range, direction) {
    return makeCursorReq(
      this.tx,
      this.sd,
      () => this.sd.indexEntries(this.indexName).map(e => ({ key: e.indexKey, primaryKey: e.primaryKey, value: e.value })),
      range,
      direction,
      false
    )
  }
  openKeyCursor(range, direction) {
    return makeCursorReq(
      this.tx,
      this.sd,
      () => this.sd.indexEntries(this.indexName).map(e => ({ key: e.indexKey, primaryKey: e.primaryKey, value: e.value })),
      range,
      direction,
      true
    )
  }
}

class FakeObjectStore {
  constructor(tx, sd) {
    this.tx = tx
    this.sd = sd
    this.name = sd.name
    this.indexNames = { contains: n => sd.indexes.has(n) }
  }
  createIndex(name, keyPath, opts = {}) {
    this.sd.indexes.set(name, { name, keyPath, unique: !!opts.unique })
  }
  deleteIndex(name) {
    this.sd.indexes.delete(name)
  }
  index(name) {
    return new FakeIndex(this.tx, this.sd, name)
  }
  get(key) {
    return this.tx._runReq(() => this.sd.get(key))
  }
  put(value, key) {
    return this.tx._runReq(() => this.sd.put(value, key, false))
  }
  add(value, key) {
    return this.tx._runReq(() => this.sd.put(value, key, true))
  }
  delete(keyOrRange) {
    return this.tx._runReq(() => {
      this.sd.delete(keyOrRange)
      return undefined
    })
  }
  count() {
    return this.tx._runReq(() => this.sd.rows.length)
  }
  getAll(range, count) {
    return this.tx._runReq(() => {
      const match = k => (range == null ? true : range instanceof FakeIDBKeyRange ? range.includes(k) : cmpKey(k, range) === 0)
      let vals = this.sd.rows.filter(r => match(r.key)).map(r => cloneVal(r.value))
      if (count !== undefined) vals = vals.slice(0, count)
      return vals
    })
  }
  openCursor(range, direction) {
    return makeCursorReq(
      this.tx,
      this.sd,
      () => this.sd.rows.map(r => ({ key: r.key, primaryKey: r.key, value: r.value })),
      range,
      direction,
      false
    )
  }
  openKeyCursor(range, direction) {
    return makeCursorReq(
      this.tx,
      this.sd,
      () => this.sd.rows.map(r => ({ key: r.key, primaryKey: r.key, value: r.value })),
      range,
      direction,
      true
    )
  }
}

class FakeIDBDatabase {
  constructor(name, stores, version) {
    this.name = name
    this._stores = stores
    this.version = version
    this.onversionchange = null
    this.objectStoreNames = {
      contains: n => this._stores.has(n),
      get length() {
        return stores.size
      },
    }
  }
  createObjectStore(name, opts) {
    const sd = new StoreData(name, opts)
    this._stores.set(name, sd)
    return new FakeObjectStore(null, sd)
  }
  deleteObjectStore(name) {
    this._stores.delete(name)
  }
  transaction(storeNames, mode = 'readonly') {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames]
    return new FakeTransaction(this, names, mode)
  }
  close() {}
}

export function createFakeIndexedDB() {
  const dbs = new Map()
  return {
    _dbs: dbs,
    open(name, version) {
      const req = new FakeRequest()
      queueMicrotask(() => {
        let entry = dbs.get(name)
        const oldVersion = entry ? entry.version : 0
        if (!entry) {
          entry = { version: 0, stores: new Map() }
          dbs.set(name, entry)
        }
        const targetVersion = version ?? (entry.version || 1)
        const db = new FakeIDBDatabase(name, entry.stores, targetVersion)
        req.result = db
        if (targetVersion > oldVersion) {
          entry.version = targetVersion
          const upgradeTx = new FakeTransaction(db, [...entry.stores.keys()], 'versionchange')
          req.transaction = upgradeTx
          const origCreate = db.createObjectStore.bind(db)
          db.createObjectStore = (n, o) => {
            const sd = new StoreData(n, o)
            entry.stores.set(n, sd)
            return new FakeObjectStore(upgradeTx, sd)
          }
          req.onupgradeneeded?.({ target: req, oldVersion, newVersion: targetVersion })
          db.createObjectStore = origCreate
          upgradeTx.oncomplete = () => {
            req.onsuccess?.({ target: req })
          }
          upgradeTx._scheduleCheck()
        } else {
          req.onsuccess?.({ target: req })
        }
      })
      return req
    },
    deleteDatabase(name) {
      const req = new FakeRequest()
      queueMicrotask(() => {
        dbs.delete(name)
        req.onsuccess?.({ target: req })
      })
      return req
    },
  }
}
