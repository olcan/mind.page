import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { inflateRawSync } from 'zlib'
import { decryptV1Text, decryptWithSecret, encryptV1Text, importV1Key } from '../../src/crypto.js'
import {
  NATIVE_PUSH_FIELD,
  PUSH_MESSAGES,
  formatPushStatus,
  openPushRecord,
  sealPushRecord,
} from '../../src/native_push.js'
import { SCROLLER_PREF_KEY } from '../../src/scroller_trial.js'
import { ADMIN, firestore, secretFor, signIn, waitForApp, waitWritesSettled } from './helpers.js'
import { focusMindbox, mindbox } from './editor_helpers.js'

test.describe.configure({ mode: 'serial' })

const ADMIN_SECRET = secretFor(ADMIN, 'native-push-e2e-secret')
const SALT = 'BwcHBwcHBwcHBwcHBwcHBw=='
const KEY_BYTES = new Uint8Array(32).fill(7) as Uint8Array<ArrayBuffer>
const KEY_B64 = Buffer.from(KEY_BYTES).toString('base64')

// Deterministic synthetic sentinel generator shared identically (by formula, never literal strings)
// between Node verification and the in-page fake handler so raw sentinels never cross Playwright IPC.
const makeSentinelId = (n: number) =>
  `00000000-0000-4000-8000-${(n * 97 + 13).toString(16).padStart(12, '0')}`
const makeSentinelToken = (n: number) =>
  Array.from({ length: 16 }, (_, i) => ((i * 17 + n * 29 + 5) & 0xff).toString(16).padStart(2, '0')).join('')

type AccountSnapshot = { userDoc: Record<string, unknown> | null; itemIds: Set<string>; instanceIds: Set<string> }

async function snapshotAdmin(): Promise<AccountSnapshot> {
  const db = firestore()
  const [userDoc, itemsSnap, instSnap] = await Promise.all([
    db.collection('users').doc(ADMIN.uid).get(),
    db.collection('items').where('user', '==', ADMIN.uid).get(),
    db.collection('instances').where('user', '==', ADMIN.uid).get(),
  ])
  return {
    userDoc: userDoc.exists ? (userDoc.data() ?? null) : null,
    itemIds: new Set(itemsSnap.docs.map(d => d.id)),
    instanceIds: new Set(instSnap.docs.map(d => d.id)),
  }
}

async function restoreAdmin(snap: AccountSnapshot) {
  const db = firestore()
  const [itemsSnap, instSnap] = await Promise.all([
    db.collection('items').where('user', '==', ADMIN.uid).get(),
    db.collection('instances').where('user', '==', ADMIN.uid).get(),
  ])
  const refs = [
    ...itemsSnap.docs.filter(d => !snap.itemIds.has(d.id)).map(d => d.ref),
    ...instSnap.docs.filter(d => !snap.instanceIds.has(d.id)).map(d => d.ref),
  ]
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch()
    for (const r of refs.slice(i, i + 400)) batch.delete(r)
    await batch.commit()
  }
  if (snap.userDoc) await db.collection('users').doc(ADMIN.uid).set(snap.userDoc)
  else await db.collection('users').doc(ADMIN.uid).delete().catch(() => {})
}

async function seedAdminKdfProfile() {
  const db = firestore()
  const ref = db.collection('users').doc(ADMIN.uid)
  const existing = (await ref.get()).data() ?? {}
  const next: Record<string, unknown> = { ...existing, email: ADMIN.email, kdf: { v: 1, salt: SALT }, sibling: 'push-keep' }
  delete next[NATIVE_PUSH_FIELD]
  await ref.set(next)
}

async function openUnlockedAdminAtRoot(page: Page) {
  await page.goto('/')
  await page.evaluate(
    ([uid, salt, key, v0]) => {
      localStorage.removeItem('mindpage_kdf')
      localStorage.removeItem('mindpage_kdf_write')
      localStorage.removeItem('mindpage_scroller_pref')
      localStorage.setItem('mindpage_secret', v0)
      localStorage.setItem('mindpage_key1', JSON.stringify({ uid, v: 1, salt, key, v0 }))
    },
    [ADMIN.uid, SALT, KEY_B64, ADMIN_SECRET],
  )
  await signIn(page, ADMIN, '/')
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
  await expect.poll(() => page.evaluate(() => (window as unknown as { __kdfReady?: boolean }).__kdfReady), { timeout: 30_000 }).toBe(true)
  expect(
    await page.evaluate(() => [
      location.search,
      window._scroller_mode,
      document.documentElement.getAttribute('data-scroller'),
      localStorage.getItem('mindpage_kdf_write'),
    ]),
    'Body layout without query and item writer flag off',
  ).toEqual(['', 'body', null, null])
}

// Spies on firebase.firestore.getDocFromServer, setDoc, runTransaction, and
// firebase.auth.getAuth().signOut BEFORE index.svelte destructures them (as in lifecycle.spec.ts).
type ProfileReadRecord = { ok: false } | { ok: true; exists: boolean; fromCache: boolean; hasPendingWrites: boolean }

async function installFirebaseSpies(target: Page | BrowserContext) {
  await target.addInitScript(profilePath => {
    const w = window as unknown as Record<string, unknown>
    const docTag = `doc-${Math.random().toString(36).slice(2)}-${Date.now()}`
    w.__pushDocTag = docTag
    w.__e2e_server_reads = [] as string[]
    w.__e2e_profile_reads = [] as ProfileReadRecord[]
    const profileWrites = [] as Promise<unknown>[]
    const unsettledWrites = new Set<Promise<unknown>>()
    w.__e2e_profile_writes = { all: profileWrites, unsettled: unsettledWrites }
    w.__e2e_transactions = 0
    const rec = (ev: Record<string, unknown>) => {
      const fn = w.__recordPushEvent as ((e: Record<string, unknown>) => void) | undefined
      if (typeof fn === 'function') fn({ ...ev, docTag })
    }
    let fb: Record<string, unknown> | undefined
    Object.defineProperty(window, 'firebase', {
      configurable: true,
      get: () => fb,
      set(v: Record<string, unknown>) {
        fb = v
        let fs: Record<string, unknown> | undefined
        Object.defineProperty(fb, 'firestore', {
          configurable: true,
          enumerable: true,
          get: () => fs,
          set(f: Record<string, unknown>) {
            fs = f
            let rawRead: ((...args: unknown[]) => unknown) | undefined
            Object.defineProperty(fs, 'getDocFromServer', {
              configurable: true,
              enumerable: true,
              get: () =>
                rawRead &&
                function (this: unknown, ref: { path?: string }, ...rest: unknown[]) {
                  ;(w.__e2e_server_reads as string[]).push(ref?.path ?? String(ref))
                  if (ref?.path !== profilePath) return rawRead!.call(this, ref, ...rest)
                  const reads = w.__e2e_profile_reads as ProfileReadRecord[]
                  let result: unknown
                  try {
                    result = rawRead!.call(this, ref, ...rest)
                  } catch (err) {
                    reads.push({ ok: false })
                    throw err
                  }
                  Promise.resolve(result).then(
                    snap => {
                      const s = snap as { exists?: () => boolean; metadata?: { fromCache?: boolean; hasPendingWrites?: boolean } } | null | undefined
                      reads.push({
                        ok: true,
                        exists: typeof s?.exists === 'function' ? Boolean(s.exists()) : false,
                        fromCache: Boolean(s?.metadata?.fromCache),
                        hasPendingWrites: Boolean(s?.metadata?.hasPendingWrites),
                      })
                    },
                    () => {
                      reads.push({ ok: false })
                    },
                  )
                  return result
                },
              set(fn: (...args: unknown[]) => unknown) { rawRead = fn },
            })
            let rawSetDoc: ((...args: unknown[]) => unknown) | undefined
            Object.defineProperty(fs, 'setDoc', {
              configurable: true,
              enumerable: true,
              get: () =>
                rawSetDoc &&
                function (this: unknown, ref: { path?: string }, ...rest: unknown[]) {
                  if (ref?.path !== profilePath) return rawSetDoc!.call(this, ref, ...rest)
                  const result = rawSetDoc!.call(this, ref, ...rest)
                  const p = Promise.resolve(result)
                  profileWrites.push(p)
                  unsettledWrites.add(p)
                  const done = () => void unsettledWrites.delete(p)
                  p.then(done, done)
                  return result
                },
              set(fn: (...args: unknown[]) => unknown) { rawSetDoc = fn },
            })
            let rawTx: ((...args: unknown[]) => unknown) | undefined
            Object.defineProperty(fs, 'runTransaction', {
              configurable: true,
              enumerable: true,
              get: () =>
                rawTx &&
                function (this: unknown, ...args: unknown[]) {
                  w.__e2e_transactions = (w.__e2e_transactions as number) + 1
                  return rawTx!.apply(this, args)
                },
              set(fn: (...args: unknown[]) => unknown) { rawTx = fn },
            })
            const bgW: Array<{ path: string; serverSnaps: number; unsubbed: boolean }> = []
            const bgH: Array<() => void> = []
            const decQ: Array<() => void> = []
            const bgSpy = {
              watches: bgW, mode: 'pass', holdDec: false, heldDec: 0,
              heldCount: () => bgH.length,
              releaseW: () => { while (bgH.length) bgH.shift()!() },
              releaseDec: () => { bgSpy.holdDec = false; while (decQ.length) decQ.shift()!() },
            }
            w.__bgSpy = bgSpy
            let rawSnap: ((...a: unknown[]) => unknown) | undefined
            Object.defineProperty(fs, 'onSnapshot', {
              configurable: true, enumerable: true,
              get: () => rawSnap && function (this: unknown, ref: { type?: string; path?: string }, ...rest: unknown[]) {
                if (ref?.type !== 'document' || typeof ref?.path !== 'string' || !ref.path.startsWith('items/')) return rawSnap!.call(this, ref, ...rest)
                const rec = { path: ref.path, serverSnaps: 0, unsubbed: false }
                bgW.push(rec)
                const next = rest[1] as ((s: { metadata?: { fromCache?: boolean; hasPendingWrites?: boolean } }) => void) | undefined
                const wrap = (s: { metadata?: { fromCache?: boolean; hasPendingWrites?: boolean } }) => {
                  if (!s?.metadata?.fromCache && !s?.metadata?.hasPendingWrites) {
                    rec.serverSnaps++
                    if (bgSpy.mode === 'withhold') return
                  }
                  next?.(s)
                }
                if (bgSpy.mode === 'hold') {
                  let u: (() => void) | null = null
                  let off = false
                  bgH.push(() => { if (!off) u = rawSnap!.call(this, ref, rest[0], wrap, rest[2]) as () => void })
                  return () => { off = true; rec.unsubbed = true; u?.() }
                }
                const u = rawSnap!.call(this, ref, rest[0], wrap, rest[2]) as () => void
                return () => { rec.unsubbed = true; return u() }
              },
              set(fn: (...a: unknown[]) => unknown) { rawSnap = fn },
            })
            const hQ: (() => void)[] = [], hS = { id: '', n: 0, rel: () => { hS.id = ''; hQ.splice(0).map(f => f()) } }
            let rawAdd: typeof rawSnap; w.__bgH = hS
            Object.defineProperty(fs, 'addDoc', { configurable: true, enumerable: true, set(fn: typeof rawSnap) { rawAdd = fn }, get: () => rawAdd && function (this: unknown, r: { path?: string }, d: { item?: unknown }, ...a: unknown[]) {
              const f = () => rawAdd!.call(this, r, d, ...a); return hS.id && r?.path === 'history' && d?.item === hS.id ? (hS.n++, new Promise(ok => hQ.push(() => ok(Promise.resolve().then(f))))) : f()
            } })
            const dp = typeof SubtleCrypto !== 'undefined' ? SubtleCrypto.prototype : crypto?.subtle ? Object.getPrototypeOf(crypto.subtle) : null
            if (!w.__decPatched && dp?.decrypt) {
              w.__decPatched = true
              const orig = dp.decrypt as SubtleCrypto['decrypt']
              dp.decrypt = function (...args: Parameters<SubtleCrypto['decrypt']>) {
                const p = orig.apply(this, args)
                if (!bgSpy.holdDec) return p
                bgSpy.heldDec++
                return new Promise<ArrayBuffer>(resolve => { decQ.push(() => resolve(p)) })
              }
            }
          },
        })
        let au: Record<string, unknown> | undefined
        Object.defineProperty(fb, 'auth', {
          configurable: true,
          enumerable: true,
          get: () => au,
          set(a: Record<string, unknown>) {
            au = a
            let rawGetAuth: ((...args: unknown[]) => Record<string, unknown>) | undefined
            Object.defineProperty(au, 'getAuth', {
              configurable: true,
              enumerable: true,
              get: () =>
                rawGetAuth &&
                function (this: unknown, ...args: unknown[]) {
                  const authInst = rawGetAuth!.apply(this, args)
                  if (authInst && !authInst.__e2eSignOutSpied && typeof authInst.signOut === 'function') {
                    authInst.__e2eSignOutSpied = true
                    const origSignOut = authInst.signOut as (...a: unknown[]) => unknown
                    authInst.signOut = function (this: unknown, ...soArgs: unknown[]) {
                      rec({
                        kind: 'fbSignOut',
                        hasKey1: localStorage.getItem('mindpage_key1') !== null,
                        hasV0: localStorage.getItem('mindpage_secret') !== null,
                        kdfReady: Boolean(w.__kdfReady),
                      })
                      return origSignOut.apply(this, soArgs)
                    }
                  }
                  return authInst
                },
              set(fn: (...args: unknown[]) => Record<string, unknown>) { rawGetAuth = fn },
            })
          },
        })
      },
    })
  }, `users/${ADMIN.uid}`)
}

async function waitForStartupProfileWrite(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const s = (window as unknown as { __e2e_profile_writes?: { all: Promise<unknown>[]; unsettled: Set<Promise<unknown>> } }).__e2e_profile_writes
    return (s?.all.length ?? 0) > 0 && (s?.unsettled.size ?? 0) === 0
  }), { message: 'startup profile write settled', timeout: 30_000 }).toBe(true)
}

async function waitForPushIdle(page: Page) {
  await page.waitForFunction(
    () => (window as unknown as { __pushIdle?: () => boolean }).__pushIdle?.() === true,
    null,
    { timeout: 15_000 },
  )
}

async function readProfileSpyCounts(page: Page): Promise<{ userReads: number; transactions: number }> {
  return page.evaluate(uid => {
    const w = window as unknown as { __e2e_server_reads?: string[]; __e2e_transactions?: number }
    const reads = w.__e2e_server_reads ?? []
    return {
      userReads: reads.filter(p => p === `users/${uid}`).length,
      transactions: w.__e2e_transactions ?? 0,
    }
  }, ADMIN.uid)
}

async function installFakePushHandler(
  target: Page | BrowserContext,
  opts: {
    initialState?: 'off' | 'ready' | 'denied' | 'failed'
    durableIdIndex?: number | null
    nextEnableIndex?: number
    onlyAuthHandler?: boolean
  } = {},
) {
  await target.addInitScript(
    ({ initialState, durableIdIndex, nextEnableIndex, onlyAuthHandler, expectedUid }) => {
      const mkId = (n: number) => `00000000-0000-4000-8000-${(n * 97 + 13).toString(16).padStart(12, '0')}`
      const mkTok = (n: number) =>
        Array.from({ length: 16 }, (_, i) => ((i * 17 + n * 29 + 5) & 0xff).toString(16).padStart(2, '0')).join('')

      let state: string = initialState
      let durableId: string | null = durableIdIndex != null ? mkId(durableIdIndex) : null
      let memTuple: { enrollmentId: string; token: string; registeredAtMs: number } | null = null
      let nextIdx = nextEnableIndex
      let authCalls = 0
      let enableBehavior: 'ok' | 'cancel' = 'ok'
      let disableBehavior: 'ok' | 'hold' | 'reject' = 'ok'
      const emittedSentinels: string[] = []
      const counts = { status: 0, enable: 0, refresh: 0, disable: 0, registrations: 0, badReq: 0 }

      const authHandler = {
        postMessage() {
          authCalls++
          return Promise.resolve({ error: 'cancelled' })
        },
      }
      const pushHandler = {
        postMessage(req: Record<string, unknown>) {
          const keys = req && typeof req === 'object' ? Object.keys(req).sort() : []
          const op = req?.op
          const w = window as unknown as {
            __pushDocTag?: string
            __recordPushEvent?: (ev: Record<string, unknown>) => void
          }
          if (typeof op === 'string' && typeof w.__recordPushEvent === 'function') {
            w.__recordPushEvent({ kind: op, docTag: w.__pushDocTag ?? null })
          }
          if (keys.length !== 2 || keys[0] !== 'op' || keys[1] !== 'uid' || req.uid !== expectedUid) {
            counts.badReq++
            return Promise.resolve({ error: 'denied' })
          }
          if (op === 'status') {
            counts.status++
            return Promise.resolve({ state })
          }
          if (op === 'enable') {
            counts.enable++
            if (state !== 'off') return Promise.resolve({ error: 'busy' })
            if (enableBehavior === 'cancel') return Promise.resolve({ error: 'cancelled' })
            const idx = nextIdx++
            const id = mkId(idx), tok = mkTok(idx)
            emittedSentinels.push(id, tok)
            durableId = id
            state = 'ready'
            counts.registrations++
            memTuple = { enrollmentId: id, token: tok, registeredAtMs: Date.now() - 10_000 }
            window.dispatchEvent(new Event('mindpagepushchange'))
            return Promise.resolve({ ...memTuple })
          }
          if (op === 'refresh') {
            counts.refresh++
            if (state === 'denied') return Promise.resolve({ error: 'denied' })
            if (state === 'ready' && memTuple) return Promise.resolve({ ...memTuple })
            return Promise.resolve({ error: 'unavailable' })
          }
          if (op === 'disable') {
            counts.disable++
            state = 'off'
            memTuple = null
            window.dispatchEvent(new Event('mindpagepushchange'))
            if (disableBehavior === 'hold') return new Promise(() => {})
            if (disableBehavior === 'reject') return Promise.reject(new Error('synthetic-disable-reject'))
            return Promise.resolve({ disabled: true, enrollmentId: durableId })
          }
          counts.badReq++
          return Promise.resolve({ error: 'denied' })
        },
      }

      // Install BOTH mindPageAuthV1 and mindPagePushV1 for the new shell so useNativeShellUi is active;
      // keep mindPageAuthV1 alone for the older-shell control.
      const handlers: Record<string, unknown> = onlyAuthHandler
        ? { mindPageAuthV1: authHandler }
        : { mindPageAuthV1: authHandler, mindPagePushV1: pushHandler }
      Object.defineProperty(window, 'webkit', { value: { messageHandlers: handlers }, configurable: true })

      ;(window as unknown as Record<string, unknown>).__pushFake = {
        counts: () => ({ ...counts, authCalls }),
        state: () => state,
        hasDurableId: () => durableId !== null,
        setEnableBehavior: (mode: 'ok' | 'cancel') => { enableBehavior = mode },
        setDisableBehavior: (mode: 'ok' | 'hold' | 'reject') => { disableBehavior = mode },
        rotate: (tokIdx: number, registeredAtMs: number) => {
          if (!durableId || state !== 'ready') return false
          const tok = mkTok(tokIdx)
          emittedSentinels.push(tok)
          memTuple = { enrollmentId: durableId, token: tok, registeredAtMs }
          window.dispatchEvent(new Event('mindpagepushchange'))
          return true
        },
        emitDeliberateLeak: (slot: number) => {
          const leak = mkTok(slot)
          emittedSentinels.push(leak)
          console.warn('deliberate-push-leak-control:', leak)
          sessionStorage.setItem('__e2e_deliberate_leak', leak)
          return true
        },
        clearDeliberateLeak: () => { sessionStorage.removeItem('__e2e_deliberate_leak') },
        checkBrowserStateForLeak: async () => {
          const hits: string[] = []
          const incomplete: string[] = []
          const scan = (where: string, text: string) => {
            for (const s of emittedSentinels) if (text.includes(s)) hits.push(where)
          }
          for (const [name, store] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]] as const) {
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i)!
              scan(`${name}:${k}`, `${k}=${store.getItem(k) ?? ''}`)
            }
          }
          scan('cookie', document.cookie)
          scan('dom', document.body.innerText)
          scan('console-dom', document.querySelector('.console')?.textContent ?? '')
          scan('items', JSON.stringify(window.__items ?? []))
          if (typeof indexedDB?.databases !== 'function') {
            incomplete.push('idb:databases-unavailable')
          } else {
            try {
              for (const info of await indexedDB.databases()) {
                if (!info.name) continue
                await new Promise<void>(resolve => {
                  const req = indexedDB.open(info.name!)
                  req.onerror = () => { incomplete.push(`idb-open:${info.name}`); resolve() }
                  req.onsuccess = () => {
                    const db = req.result
                    const stores = Array.from(db.objectStoreNames)
                    if (!stores.length) { db.close(); return resolve() }
                    let left = stores.length
                    const done = () => { if (--left === 0) { db.close(); resolve() } }
                    for (const sname of stores) {
                      try {
                        const g = db.transaction(sname, 'readonly').objectStore(sname).getAll()
                        g.onsuccess = () => {
                          try { scan(`idb:${info.name}:${sname}`, JSON.stringify(g.result)) }
                          catch { incomplete.push(`idb-stringify:${info.name}:${sname}`) }
                          done()
                        }
                        g.onerror = () => { incomplete.push(`idb-read:${info.name}:${sname}`); done() }
                      } catch { incomplete.push(`idb-tx:${info.name}:${sname}`); done() }
                    }
                  }
                })
              }
            } catch { incomplete.push('idb:databases-failed') }
          }
          return { leaked: hits.length > 0, where: hits, incomplete, sentinelCount: emittedSentinels.length }
        },
      }
    },
    {
      initialState: opts.initialState ?? 'off',
      durableIdIndex: opts.durableIdIndex ?? null,
      nextEnableIndex: opts.nextEnableIndex ?? 1,
      onlyAuthHandler: opts.onlyAuthHandler ?? false,
      expectedUid: ADMIN.uid,
    },
  )
}

async function ensureMindboxFocused(page: Page) {
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') {
    await focusMindbox(page)
  }
}

async function readPushEnrollDiag(page: Page, fakeEnableOverride?: number): Promise<string> {
  const diag = await page.evaluate(enableOverride => {
    const w = window as unknown as {
      __e2e_profile_reads?: ProfileReadRecord[]
      __e2e_transactions?: number
      __pushFake?: { counts: () => { enable: number } }
      __pushV2Fake?: { counts: () => { enable: number } }
    }
    const enable = enableOverride ?? w.__pushFake?.counts().enable ?? w.__pushV2Fake?.counts().enable ?? null
    return {
      reads: w.__e2e_profile_reads ?? [],
      enable,
      transactions: w.__e2e_transactions ?? 0,
    }
  }, fakeEnableOverride ?? null)
  return `profileReads=${JSON.stringify(diag.reads)} fakeEnable=${diag.enable} transactions=${diag.transactions}`
}

async function dismissAlertModal(page: Page, expectedText: string, getEnableCount?: () => number) {
  const modal = page.locator('.background.visible .modal')
  await expect(modal).toBeVisible({ timeout: 15_000 })
  const diag = await readPushEnrollDiag(page, getEnableCount?.())
  await expect(modal, diag).toContainText(expectedText)
  await page.keyboard.press('Escape')
  await expect(page.locator('.background.visible')).toBeHidden({ timeout: 10_000 })
}

// Pure-Node ZIP reader for scanning every entry of a retained Playwright trace archive.
function scanZipForNeedles(zipPath: string, needles: string[]): { entries: number; hits: string[] } {
  const buf = readFileSync(zipPath)
  const hits: string[] = []
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  expect(eocd, 'valid zip end-of-central-directory').toBeGreaterThanOrEqual(0)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const total = buf.readUInt16LE(eocd + 10)
  let pos = cdOffset
  for (let n = 0; n < total; n++) {
    expect(buf.readUInt32LE(pos)).toBe(0x02014b50)
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    const content = (method === 8 ? inflateRawSync(raw) : raw).toString('latin1')
    for (const needle of needles) if (content.includes(needle)) hits.push(`${name}`)
  }
  return { entries: total, hits }
}

test('browser, older shell, invalid syntax, synthetic Shift+Enter, _create, rendered link & real Create/keyboard /_push on, fresh status', async ({ browser }) => {
  const snap = await snapshotAdmin()
  await seedAdminKdfProfile()
  const key = await importV1Key(KEY_BYTES)
  try {
    // 1. Ordinary browser (no webkit handler) & older shell (only mindPageAuthV1): push requires app, zero profile calls or item fallbacks
    for (const onlyAuthHandler of [false, true]) {
      const ctx = await browser.newContext()
      const page = await ctx.newPage()
      await installFirebaseSpies(page)
      if (onlyAuthHandler) await installFakePushHandler(page, { onlyAuthHandler: true })
      await openUnlockedAdminAtRoot(page)
      await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
      const beforeCount = await page.evaluate(() => window.__items.length)
      const spyBefore = await readProfileSpyCounts(page)
      for (const cmd of ['/_push', '/_push status', '/_push on', '/_push off']) {
        expect(await page.evaluate(c => window._create(c, { command: true, return_alerts: true }), cmd), cmd).toBe(PUSH_MESSAGES.requiresApp)
      }
      expect(await page.evaluate(() => window._create('/_push bogus', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.invalidSyntax)
      expect(await page.evaluate(() => window.__items.length), 'unsupported commands created 0 items').toBe(beforeCount)
      expect(await readProfileSpyCounts(page), 'unsupported commands did 0 profile reads/tx').toEqual(spyBefore)
      if (onlyAuthHandler) {
        expect(await page.evaluate(() => (window as unknown as { __pushFake: { counts: () => { authCalls: number } } }).__pushFake.counts().authCalls)).toBe(0)
      }
      // Literal creation via ignore_command (command: false default) still works
      await page.evaluate(() => window._create('/_push on'))
      expect(await page.evaluate(() => window.__items.length)).toBe(beforeCount + 1)
      expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBeUndefined()
      await ctx.close()
    }

    // 2. Native shell (both mindPageAuthV1 and mindPagePushV1): synthetic Shift+Enter, awaited _create,
    //    rendered command link (Cancel vs Run preserving draft), plus real Create & trusted keyboard
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await installFirebaseSpies(page)
    await installFakePushHandler(page, { nextEnableIndex: 1 })
    await openUnlockedAdminAtRoot(page)
    await waitForStartupProfileWrite(page)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

    // Create an item carrying an inert inline `/_push on` command link matched by the draft string `draftkeep`.
    await page.evaluate(() =>
      window._create('#push_link\n<!--inert-->\n- try `/_push on` for draftkeep\n<!--/inert-->'),
    )
    await waitWritesSettled(page, '#push_link')
    const pushLink = page
      .locator('.column:not(.hidden) .super-container:not(.hidden) .vault-result code.command-link[data-command-link="/_push on"]')
      .first()

    const readCounts = () =>
      page.evaluate(() => (window as unknown as { __pushFake: { counts: () => Record<string, number> } }).__pushFake.counts())
    // Cancel native consent before allocating an ID so each trigger proves baseline read + native gate
    // with zero registrations, zero transactions, and zero new items.
    await page.evaluate(() =>
      (window as unknown as { __pushFake: { setEnableBehavior: (m: 'ok' | 'cancel') => void } }).__pushFake.setEnableBehavior('cancel'),
    )
    const itemsBefore = await page.evaluate(() => window.__items.length)

    // 2a. Synthetic Shift+Enter on MindBox textarea (phone key bar shortcut)
    const c0 = await readCounts()
    const s0 = await readProfileSpyCounts(page)
    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox')!
      for (const [type, init] of [
        ['keydown', { key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true, cancelable: true, composed: true }],
        ['keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true, composed: true }],
        ['keyup', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true, composed: true }],
        ['keyup', { key: 'Shift', code: 'ShiftLeft', shiftKey: false, bubbles: true, cancelable: true, composed: true }],
      ] as const) {
        ta.dispatchEvent(new KeyboardEvent(type, init))
      }
    })
    await dismissAlertModal(page, PUSH_MESSAGES.setupCancelled)
    await expect(mindbox(page), 'MindBox cleared after synthetic Shift+Enter').toHaveValue('')
    const c1 = await readCounts()
    const s1 = await readProfileSpyCounts(page)
    expect(c1.status, 'synthetic Shift+Enter checked status once').toBe(c0.status + 1)
    expect(c1.enable, 'synthetic Shift+Enter reached enable once').toBe(c0.enable + 1)
    expect(c1.registrations, 'declined consent records zero registrations').toBe(0)
    expect(s1.userReads, 'synthetic Shift+Enter read fresh baseline once').toBe(s0.userReads + 1)
    expect(s1.transactions, 'declined consent runs zero transactions').toBe(s0.transactions)
    expect(await page.evaluate(() => window.__items.length), 'synthetic Shift+Enter creates zero items').toBe(itemsBefore)
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBeUndefined()

    // 2b. Awaited `_create('/_push on', { command: true, return_alerts: true })`
    expect(
      await page.evaluate(() => window._create('/_push on', { command: true, return_alerts: true })),
      'awaited _create returns cancellation message',
    ).toBe(PUSH_MESSAGES.setupCancelled)
    const c2 = await readCounts()
    const s2 = await readProfileSpyCounts(page)
    expect(c2.status, '_create checked status once').toBe(c1.status + 1)
    expect(c2.enable, '_create reached enable once').toBe(c1.enable + 1)
    expect(c2.registrations, '_create declined consent records zero registrations').toBe(0)
    expect(s2.userReads, '_create read fresh baseline once').toBe(s1.userReads + 1)
    expect(s2.transactions, '_create declined consent runs zero transactions').toBe(s1.transactions)
    expect(await page.evaluate(() => window.__items.length), '_create creates zero items').toBe(itemsBefore)
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBeUndefined()

    // 2c. Rendered command link: Cancel makes zero calls; Run preserves MindBox draft and reaches enable once
    await ensureMindboxFocused(page)
    await mindbox(page).fill('draftkeep')
    await expect(pushLink, 'rendered `/_push on` command link is visible').toBeVisible({ timeout: 15_000 })

    await pushLink.click()
    const confirmCancel = page.locator('.background.visible .modal')
    await expect(confirmCancel).toBeVisible({ timeout: 5_000 })
    await expect(confirmCancel).toContainText('Run this command?')
    await confirmCancel.locator('.button.cancel').click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await readCounts(), 'link Cancel makes zero push handler calls').toEqual(c2)
    expect(await readProfileSpyCounts(page), 'link Cancel makes zero profile reads or transactions').toEqual(s2)
    expect(await mindbox(page).inputValue(), 'link Cancel preserves MindBox draft').toBe('draftkeep')
    expect(await page.evaluate(() => window.__items.length), 'link Cancel creates zero items').toBe(itemsBefore)

    await pushLink.click()
    const confirmRun = page.locator('.background.visible .modal')
    await expect(confirmRun).toBeVisible({ timeout: 5_000 })
    await expect(confirmRun).toContainText('Run this command?')
    await confirmRun.locator('.button.confirm').click()
    await dismissAlertModal(page, PUSH_MESSAGES.setupCancelled)
    expect(await mindbox(page).inputValue(), 'link Run preserves MindBox draft').toBe('draftkeep')
    const c3 = await readCounts()
    const s3 = await readProfileSpyCounts(page)
    expect(c3.status, 'link Run checked status once').toBe(c2.status + 1)
    expect(c3.enable, 'link Run reached enable once').toBe(c2.enable + 1)
    expect(c3.registrations, 'link Run declined consent records zero registrations').toBe(0)
    expect(s3.userReads, 'link Run read fresh baseline once').toBe(s2.userReads + 1)
    expect(s3.transactions, 'link Run declined consent runs zero transactions').toBe(s2.transactions)
    expect(await page.evaluate(() => window.__items.length), 'link Run creates zero items').toBe(itemsBefore)
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBeUndefined()

    // 2d. Real header Create submission -> enrolled! Also proves both spies increment on the positive path.
    await page.evaluate(() =>
      (window as unknown as { __pushFake: { setEnableBehavior: (m: 'ok' | 'cancel') => void } }).__pushFake.setEnableBehavior('ok'),
    )
    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.locator('.header-container .button.create').click()
    await dismissAlertModal(page, PUSH_MESSAGES.enrolled)
    const spyAfterEnroll = await readProfileSpyCounts(page)
    expect(spyAfterEnroll.userReads, 'positive path increments getDocFromServer spy').toBeGreaterThan(s3.userReads)
    expect(spyAfterEnroll.transactions, 'positive path increments runTransaction spy').toBeGreaterThan(s3.transactions)
    expect(await page.evaluate(() => (window as unknown as { __pushFake: { counts: () => { authCalls: number } } }).__pushFake.counts().authCalls), 'push never touches auth handler').toBe(0)
    const server1 = (await firestore().collection('users').doc(ADMIN.uid).get()).data()!
    const rec1 = await openPushRecord(server1[NATIVE_PUSH_FIELD], ADMIN.uid, key, Date.now())
    expect(rec1?.enrollmentId).toBe(makeSentinelId(1))
    expect(rec1?.token).toBe(makeSentinelToken(1))
    expect(server1.kdf).toEqual({ v: 1, salt: SALT })
    expect(server1.sibling).toBe('push-keep')
    expect(await page.evaluate(() => localStorage.getItem('mindpage_kdf_write'))).toBeNull()

    // Fresh /_push status -> matched
    await waitForPushIdle(page)
    expect(await page.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(
      formatPushStatus('ready', 'matched', { mode: 'v1' }),
    )
    // Turn off (immediate offSaved receipt), observe background cleanup settle, then enroll via trusted keyboard Shift+Enter
    expect(await page.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
    await expect.poll(async () => (await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], { timeout: 10_000 }).toBeUndefined()
    await expect.poll(() => page.evaluate(() => window._create('/_push status', { command: true, return_alerts: true })), { timeout: 10_000 }).toBe(
      formatPushStatus('off', 'absent'),
    )

    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.keyboard.press('Shift+Enter')
    await dismissAlertModal(page, PUSH_MESSAGES.enrolled)
    const rec2 = await openPushRecord((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], ADMIN.uid, key, Date.now())
    expect(rec2?.enrollmentId).toBe(makeSentinelId(2))
    expect(rec2?.token).toBe(makeSentinelToken(2))
    await ctx.close()
  } finally {
    await restoreAdmin(snap)
  }
})

test('same-ID rotation, voluntary sign-out Stay vs Discard, offline off + relaunch retry on replaced and matching slots', async ({ browser }) => {
  const snap = await snapshotAdmin()
  await seedAdminKdfProfile()
  const key = await importV1Key(KEY_BYTES)
  try {
    // 1. Enroll, same-ID rotation, Stay vs Discard voluntary sign-out (new shell with both auth + push handlers)
    const events: Array<{ kind: string; docTag: string | null; hasKey1?: boolean; hasV0?: boolean; kdfReady?: boolean }> = []
    const ctx1 = await browser.newContext()
    const page1 = await ctx1.newPage()
    await page1.exposeFunction('__recordPushEvent', (ev: { kind: string; docTag: string | null; hasKey1?: boolean; hasV0?: boolean; kdfReady?: boolean }) => { events.push(ev) })
    await installFirebaseSpies(page1)
    await installFakePushHandler(page1, { nextEnableIndex: 3 })
    await openUnlockedAdminAtRoot(page1)
    await waitForStartupProfileWrite(page1)

    await ensureMindboxFocused(page1)
    await mindbox(page1).fill('/_push on')
    await page1.locator('.header-container .button.create').click()
    await dismissAlertModal(page1, PUSH_MESSAGES.enrolled)
    const initialCipher = (await firestore().collection('users').doc(ADMIN.uid).get()).data()![NATIVE_PUSH_FIELD] as string
    const initialRec = (await openPushRecord(initialCipher, ADMIN.uid, key, Date.now()))!
    expect(initialRec.enrollmentId).toBe(makeSentinelId(3))

    // Same-ID rotation with strictly newer callback time -> refreshes server record
    const rotatedAt = initialRec.registeredAtMs + 5000
    expect(await page1.evaluate(t => (window as unknown as { __pushFake: { rotate: (n: number, ms: number) => boolean } }).__pushFake.rotate(4, t), rotatedAt)).toBe(true)
    await expect.poll(async () => {
      const raw = (await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]
      const rec = await openPushRecord(raw, ADMIN.uid, key, Date.now() + 10_000)
      return rec ? [rec.enrollmentId, rec.token, rec.registeredAtMs] : null
    }, { timeout: 20_000 }).toEqual([makeSentinelId(3), makeSentinelToken(4), rotatedAt])
    await waitForPushIdle(page1)
    expect(await page1.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(
      formatPushStatus('ready', 'matched', { mode: 'v1' }),
    )

    // Create settled item, open editor with unsaved typing -> Stay causes ZERO teardown, Discard stops immediately
    await page1.evaluate(() => window._create('#push_so_draft settled item'))
    await waitWritesSettled(page1, '#push_so_draft')
    const draftId = await page1.evaluate(() => window._item('#push_so_draft', true)!.id)
    await page1.locator(`.column:not(.hidden) #item-${draftId}`).first().click({ position: { x: 12, y: 12 } })
    const ta = page1.locator(`.column:not(.hidden) #textarea-${draftId}`).first()
    await expect(ta).toBeVisible({ timeout: 10_000 })
    await ta.click()
    await page1.keyboard.type(' unsaved')

    const outgoingDocTag = await page1.evaluate(() => (window as unknown as { __pushDocTag: string }).__pushDocTag)
    expect(typeof outgoingDocTag).toBe('string')
    const cipherBeforeStay = (await firestore().collection('users').doc(ADMIN.uid).get()).data()![NATIVE_PUSH_FIELD]
    await page1.evaluate(() => window._create('/_signout', { command: true }))
    const modal = page1.locator('.background.visible .modal')
    await expect(modal).toBeVisible({ timeout: 10_000 })
    await modal.locator('.button.cancel', { hasText: /^Stay Signed In$/ }).click()
    await expect(modal).toHaveCount(0, { timeout: 10_000 })
    expect(events.filter(e => e.docTag === outgoingDocTag && (e.kind === 'disable' || e.kind === 'fbSignOut'))).toEqual([])
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBe(cipherBeforeStay)

    // Hold the disable reply on Discard: assert outgoing document posts disable BEFORE Firebase signOut,
    // keys clear synchronously before Firebase signOut, and sign-out proceeds to reload without waiting.
    await page1.evaluate(() => (window as unknown as { __pushFake: { setDisableBehavior: (m: 'ok' | 'hold' | 'reject') => void } }).__pushFake.setDisableBehavior('hold'))
    await page1.evaluate(() => window._create('/_signout', { command: true }))
    await expect(modal).toBeVisible({ timeout: 10_000 })
    await modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }).click()
    await expect.poll(
      () => events.some(e => e.docTag === outgoingDocTag && e.kind === 'fbSignOut'),
      { timeout: 15_000 },
    ).toBe(true)
    await expect.poll(
      async () => {
        const tag = await page1.evaluate(() => (window as unknown as { __pushDocTag?: string }).__pushDocTag ?? null).catch(() => null)
        return typeof tag === 'string' && tag !== outgoingDocTag
      },
      { timeout: 15_000 },
    ).toBe(true)
    const disableIdx = events.findIndex(e => e.docTag === outgoingDocTag && e.kind === 'disable')
    const fbIdx = events.findIndex(e => e.docTag === outgoingDocTag && e.kind === 'fbSignOut')
    expect(disableIdx, 'outgoing document posted disable').toBeGreaterThanOrEqual(0)
    expect(fbIdx, 'outgoing document posted disable strictly before Firebase signOut').toBeGreaterThan(disableIdx)
    expect(events[fbIdx], 'keys cleared synchronously before Firebase signOut even with held disable').toMatchObject({
      hasKey1: false,
      hasV0: false,
      kdfReady: false,
    })
    expect(events.filter(e => e.docTag === outgoingDocTag && e.kind === 'disable')).toHaveLength(1)
    await ctx1.close()

    // 2. Offline off -> recreate page + fake shell retaining ONLY durable off record -> online retry on replaced & matching slots
    await seedAdminKdfProfile()
    const ctx2 = await browser.newContext()
    const page2 = await ctx2.newPage()
    await installFirebaseSpies(page2)
    await installFakePushHandler(page2, { nextEnableIndex: 5 })
    await openUnlockedAdminAtRoot(page2)
    await waitForStartupProfileWrite(page2)
    await ensureMindboxFocused(page2)
    await mindbox(page2).fill('/_push on')
    await page2.locator('.header-container .button.create').click()
    await dismissAlertModal(page2, PUSH_MESSAGES.enrolled)
    const enrolledCipher = (await firestore().collection('users').doc(ADMIN.uid).get()).data()![NATIVE_PUSH_FIELD] as string
    expect((await openPushRecord(enrolledCipher, ADMIN.uid, key, Date.now()))?.enrollmentId).toBe(makeSentinelId(5))

    await ctx2.setOffline(true)
    expect(await page2.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
    expect(await page2.evaluate(() => [
      (window as unknown as { __pushFake: { state: () => string; hasDurableId: () => boolean } }).__pushFake.state(),
      (window as unknown as { __pushFake: { state: () => string; hasDurableId: () => boolean } }).__pushFake.hasDurableId(),
    ])).toEqual(['off', true])
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBe(enrolledCipher)
    await ctx2.close()

    // Recreate page and fake shell retaining ONLY durable {state: 'off', enrollmentId: id(5)} (no token/time)
    const ctx3 = await browser.newContext()
    const page3 = await ctx3.newPage()
    await installFakePushHandler(page3, { initialState: 'off', durableIdIndex: 5, nextEnableIndex: 9 })
    await openUnlockedAdminAtRoot(page3)
    expect(await page3.evaluate(() => (window as unknown as { __pushFake: { counts: () => { registrations: number; enable: number; refresh: number } } }).__pushFake.counts())).toMatchObject({
      registrations: 0, enable: 0, refresh: 0,
    })
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBe(enrolledCipher)

    // Subcase A: replaced slot (different enrollment ID) -> left completely untouched
    const nowMs = Date.now() - 5000
    const replacementCipher = await sealPushRecord({ uid: ADMIN.uid, enrollmentId: makeSentinelId(6), registeredAtMs: nowMs, token: makeSentinelToken(6) }, key, Date.now())
    await firestore().collection('users').doc(ADMIN.uid).update({ [NATIVE_PUSH_FIELD]: replacementCipher })
    expect(await page3.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
    await expect.poll(() => page3.evaluate(() => window._create('/_push status', { command: true, return_alerts: true })), { timeout: 10_000 }).toBe(
      formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1' }),
    )
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBe(replacementCipher)

    // Subcase B: matching slot -> immediate offSaved receipt, background deletion cleans slot, kdf & sibling preserved
    await firestore().collection('users').doc(ADMIN.uid).update({ [NATIVE_PUSH_FIELD]: enrolledCipher })
    expect(await page3.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
    await expect.poll(async () => NATIVE_PUSH_FIELD in ((await firestore().collection('users').doc(ADMIN.uid).get()).data() ?? {}), { timeout: 10_000 }).toBe(false)
    const afterDoc = (await firestore().collection('users').doc(ADMIN.uid).get()).data()!
    expect(afterDoc.kdf).toEqual({ v: 1, salt: SALT })
    expect(afterDoc.sibling).toBe('push-keep')
    await ctx3.close()
  } finally {
    await restoreAdmin(snap)
  }
})

test('disclosure & explicitly retained Playwright trace inspection + deliberate-leak detector control', async ({ browser }, testInfo) => {
  const snap = await snapshotAdmin()
  await seedAdminKdfProfile()
  const key = await importV1Key(KEY_BYTES)
  const cleanNeedles = [makeSentinelId(10), makeSentinelToken(10), makeSentinelToken(11)]
  const leakNeedle = makeSentinelToken(99)
  const cleanTracePath = join(testInfo.outputDir, 'push_clean_trace.zip')
  const leakTracePath = join(testInfo.outputDir, 'push_leak_trace.zip')
  try {
    // 1. Traced full cycle: on -> status -> rotation -> off, returning only safe counts/booleans
    const ctx = await browser.newContext()
    await ctx.tracing.start({ screenshots: true, snapshots: true }).catch(() => ctx.tracing.startChunk())
    const page = await ctx.newPage()
    const logs: string[] = []
    page.on('console', m => logs.push(m.text()))
    page.on('pageerror', e => logs.push(e.message))
    await installFirebaseSpies(page)
    await installFakePushHandler(page, { nextEnableIndex: 10 })
    await openUnlockedAdminAtRoot(page)
    await waitForStartupProfileWrite(page)

    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.locator('.header-container .button.create').click()
    await dismissAlertModal(page, PUSH_MESSAGES.enrolled)
    await waitForPushIdle(page)
    expect(await page.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(formatPushStatus('ready', 'matched', { mode: 'v1' }))
    const enrolledRec = (await openPushRecord((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], ADMIN.uid, key, Date.now()))!
    await page.evaluate(t => (window as unknown as { __pushFake: { rotate: (n: number, ms: number) => boolean } }).__pushFake.rotate(11, t), enrolledRec.registeredAtMs + 5000)
    await expect.poll(async () => (await openPushRecord((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], ADMIN.uid, key, Date.now() + 10_000))?.token).toBe(makeSentinelToken(11))
    expect(await page.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
    await expect.poll(async () => (await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], { timeout: 10_000 }).toBeUndefined()

    const browserScan = await page.evaluate(() =>
      (window as unknown as { __pushFake: { checkBrowserStateForLeak: () => Promise<{ leaked: boolean; where: string[]; incomplete: string[]; sentinelCount: number }> } }).__pushFake.checkBrowserStateForLeak(),
    )
    expect(browserScan).toEqual({ leaked: false, where: [], incomplete: [], sentinelCount: 3 })
    // Trigger and verify a fresh tagged heartbeat (as in scroller_trial.spec.ts), then inspect decrypted console
    await expect.poll(() => page.evaluate(() => window._instance_id), { timeout: 30_000 }).toBeTruthy()
    const instId = (await page.evaluate(() => window._instance_id))!
    const hbTag = 'push-e2e-diag-hb'
    await page.evaluate(tag => {
      localStorage.setItem('mindpage_device_name', tag)
      window.dispatchEvent(new Event('storage'))
    }, hbTag)
    const instRef = firestore().doc(`instances/${instId}`)
    await expect.poll(async () => (await instRef.get()).data()?.device_name ?? null, { timeout: 15_000 }).toBe(hbTag)
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for heartbeat write')), 10_000)),
      ]),
    )
    const instDoc = (await instRef.get()).data() ?? {}
    expect(typeof instDoc.console, 'tagged heartbeat wrote encrypted console').toBe('string')
    const plainConsole = await decryptWithSecret(instDoc.console as string, ADMIN_SECRET)
    expect(Array.isArray(JSON.parse(plainConsole)), 'decrypted console is JSON array').toBe(true)
    const rawInstJson = JSON.stringify(instDoc)
    for (const needle of cleanNeedles) {
      expect(rawInstJson.includes(needle), 'no sentinel in raw instance doc').toBe(false)
      expect(plainConsole.includes(needle), 'no sentinel in decrypted instance console').toBe(false)
    }
    for (const needle of cleanNeedles) expect(logs.some(l => l.includes(needle)), 'no sentinel in console/errors').toBe(false)
    await ctx.tracing.stopChunk({ path: cleanTracePath })
    await ctx.tracing.startChunk().catch(() => {})
    await ctx.close()

    const cleanZip = scanZipForNeedles(cleanTracePath, cleanNeedles)
    expect(cleanZip.entries, 'retained trace archive is non-empty').toBeGreaterThan(0)
    expect(cleanZip.hits, 'retained trace contains zero plaintext sentinels').toEqual([])

    // 2. Deliberate-leak control: confirm detector catches sentinel in BOTH live console AND retained trace zip
    const ctxLeak = await browser.newContext()
    await ctxLeak.tracing.start({ screenshots: false, snapshots: true }).catch(() => ctxLeak.tracing.startChunk())
    const pageLeak = await ctxLeak.newPage()
    const leakLogs: string[] = []
    pageLeak.on('console', m => leakLogs.push(m.text()))
    await installFakePushHandler(pageLeak, { nextEnableIndex: 99 })
    await pageLeak.goto('/')
    await pageLeak.evaluate(() => (window as unknown as { __pushFake: { emitDeliberateLeak: (n: number) => boolean } }).__pushFake.emitDeliberateLeak(99))
    const leakBrowserScan = await pageLeak.evaluate(() => (window as unknown as { __pushFake: { checkBrowserStateForLeak: () => Promise<{ leaked: boolean; where: string[] }> } }).__pushFake.checkBrowserStateForLeak())
    expect(leakBrowserScan.leaked, 'browser storage detector catches deliberate leak').toBe(true)
    await pageLeak.evaluate(() => (window as unknown as { __pushFake: { clearDeliberateLeak: () => void } }).__pushFake.clearDeliberateLeak())
    expect(leakLogs.some(l => l.includes(leakNeedle)), 'live console detector catches deliberate leak').toBe(true)
    await ctxLeak.tracing.stopChunk({ path: leakTracePath })
    await ctxLeak.tracing.startChunk().catch(() => {})
    await ctxLeak.close()

    const leakZip = scanZipForNeedles(leakTracePath, [leakNeedle])
    expect(leakZip.entries).toBeGreaterThan(0)
    expect(leakZip.hits.length, 'trace zip detector catches deliberate leak').toBeGreaterThan(0)
  } finally {
    await restoreAdmin(snap)
  }
})

const FIXTURE_ALERT_KEY_B64 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
type TapTestWin = Window & {
  _mindboxApplied?: string
  _editor_change_pending?: boolean
  _history_update_pending?: boolean
  _popstate_scroll_pending?: boolean
  _history_index?: number
  _launch_fragment_done?: boolean
  _launch_fragment_gate?: Promise<void>
  _release_launch_fragment?: () => void
  _mindbox_clear?: () => boolean
  _modal_visible?: () => boolean
  __kdfReady?: boolean
  __tapServerChecks?: number
  _push_badge?: (fn?: () => unknown) => void
  __pushV2Fake?: { counts: () => { status: number; refresh: number; takeTap: number; claimTap: number; badReq: number }; claimedTapIds: () => string[]; badgeRequests: () => unknown[]; queueTap: (a: string, b: string) => void }
}
const WEBKIT_RELOAD_ABORT_RE =
  /^Fetch API cannot load http:\/\/127\.0\.0\.1:8080\/google\.firestore\.v1\.Firestore\/(Listen|Write)\/channel\?.* due to access control checks\.$/

async function installFakePushV2Handler(
  target: Page,
  opts: { initialState?: 'off' | 'ready'; enrollmentIdIndex?: number; nextEnableIndex?: number } = {},
) {
  await target.addInitScript(
    ({ initialState, enrollmentIdIndex, nextEnableIndex, expectedUid, alertKeyB64 }) => {
      const mkId = (n: number) => `00000000-0000-4000-8000-${(n * 97 + 13).toString(16).padStart(12, '0')}`
      const mkTok = (n: number) =>
        Array.from({ length: 16 }, (_, i) => ((i * 17 + n * 29 + 5) & 0xff).toString(16).padStart(2, '0')).join('')
      let state: string = initialState
      let mode: 'v2' | null = initialState === 'ready' ? 'v2' : null
      let enrollmentId: string | null = enrollmentIdIndex != null ? mkId(enrollmentIdIndex) : null
      let memTuple: { enrollmentId: string; token: string; registeredAtMs: number; mode: 'v2' } | null =
        initialState === 'ready' && enrollmentId
          ? { enrollmentId, token: mkTok(enrollmentIdIndex!), registeredAtMs: Date.now() - 10_000, mode: 'v2' }
          : null
      let nextIdx = nextEnableIndex
      let pendingTap: { tapId: string; id: string; enrollmentId: string; tappedAtMs: number; expiresAtMs: number } | null = null
      try {
        const bootTapRaw = sessionStorage.getItem('__push_v2_boot_tap')
        if (bootTapRaw) {
          sessionStorage.removeItem('__push_v2_boot_tap')
          const bt = JSON.parse(bootTapRaw) as { tapId: string; id: string }
          const now = Date.now()
          pendingTap = { tapId: bt.tapId, id: bt.id, enrollmentId: enrollmentId ?? mkId(1), tappedAtMs: now, expiresAtMs: now + 30_000 }
        }
        if (sessionStorage.getItem('__push_v2_boot_gate') === '1') {
          sessionStorage.removeItem('__push_v2_boot_gate')
          const w = window as unknown as { _launch_fragment_gate?: Promise<void>; _release_launch_fragment?: () => void }
          w._launch_fragment_gate = new Promise<void>(resolve => { w._release_launch_fragment = resolve })
        }
      } catch {}
      let receiptTapId: string | null = null
      let pendingBgTarget: { attemptId: string; id: string } | null = null
      const claimedTapIds: string[] = []
      const badgeRequests: unknown[] = []
      const counts = { status: 0, enable: 0, refresh: 0, disable: 0, takeTap: 0, claimTap: 0, takeBackgroundTarget: 0, badReq: 0 }

      const authHandler = { postMessage: () => Promise.resolve({ error: 'cancelled' }) }
      const pushV2 = {
        postMessage(req: Record<string, unknown>) {
          const keys = req && typeof req === 'object' ? Object.keys(req).sort() : []
          const op = req?.op
          if (op === 'claimTap') {
            if (keys.length !== 3 || keys[0] !== 'op' || keys[1] !== 'tapId' || keys[2] !== 'uid' || req.uid !== expectedUid) {
              counts.badReq++
              return Promise.resolve({ error: 'denied' })
            }
            counts.claimTap++
            if (mode === 'v2' && receiptTapId && receiptTapId === req.tapId) {
              receiptTapId = null
              claimedTapIds.push(req.tapId as string)
              return Promise.resolve({ claimed: true })
            }
            return Promise.resolve({ claimed: false })
          }
          if (op === 'takeBackgroundTarget') {
            if (keys.length !== 3 || keys[0] !== 'attemptId' || keys[1] !== 'op' || keys[2] !== 'uid' || req.uid !== expectedUid) {
              counts.badReq++
              return Promise.resolve({ error: 'denied' })
            }
            counts.takeBackgroundTarget++
            if (mode === 'v2' && pendingBgTarget && pendingBgTarget.attemptId === req.attemptId) {
              const id = pendingBgTarget.id
              pendingBgTarget = null
              return Promise.resolve({ id })
            }
            return Promise.resolve({ id: null })
          }
          if (op === 'badge') {
            badgeRequests.push(req)
            return Promise.resolve({ accepted: true })
          }
          if (keys.length !== 2 || keys[0] !== 'op' || keys[1] !== 'uid' || req.uid !== expectedUid) {
            counts.badReq++
            return Promise.resolve({ error: 'denied' })
          }
          if (op === 'status') { counts.status++; return Promise.resolve({ state, mode }) }
          if (op === 'enable') {
            counts.enable++
            if (state !== 'off') return Promise.resolve({ error: 'busy' })
            const idx = nextIdx++
            enrollmentId = mkId(idx)
            state = 'ready'
            mode = 'v2'
            const registeredAtMs = Date.now() - 10_000
            const token = mkTok(idx)
            memTuple = { enrollmentId, token, registeredAtMs, mode: 'v2' }
            window.dispatchEvent(new Event('mindpagepushchange'))
            return Promise.resolve({ enrollmentId, token, registeredAtMs, alertKey: alertKeyB64 })
          }
          if (op === 'refresh') {
            counts.refresh++
            return state === 'ready' && memTuple ? Promise.resolve({ ...memTuple }) : Promise.resolve({ error: 'unavailable' })
          }
          if (op === 'disable') {
            counts.disable++
            state = 'off'; mode = null; memTuple = null; pendingTap = null; receiptTapId = null
            window.dispatchEvent(new Event('mindpagepushchange'))
            return Promise.resolve({ disabled: true, enrollmentId })
          }
          if (op === 'takeTap') {
            counts.takeTap++
            if (mode !== 'v2') return Promise.resolve({ error: 'unavailable' })
            if (!pendingTap) return Promise.resolve({ tap: null })
            const out = pendingTap
            pendingTap = null
            receiptTapId = out.tapId
            return Promise.resolve({ tap: out })
          }
          counts.badReq++
          return Promise.resolve({ error: 'denied' })
        },
      }
      const handlers = { mindPageAuthV1: authHandler, mindPagePushV2: pushV2 }
      try {
        Object.defineProperty(window, 'webkit', { value: { messageHandlers: handlers }, configurable: true })
      } catch {
        const w = window as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }
        if (w.webkit?.messageHandlers) Object.assign(w.webkit.messageHandlers, handlers)
      }
      ;(window as unknown as Record<string, unknown>).__pushV2Fake = {
        counts: () => ({ ...counts }),
        claimedTapIds: () => [...claimedTapIds],
        badgeRequests: () => [...badgeRequests],
        queueTap: (tapId: string, itemId: string) => {
          const tappedAtMs = Date.now()
          pendingTap = { tapId, id: itemId, enrollmentId: enrollmentId ?? mkId(1), tappedAtMs, expiresAtMs: tappedAtMs + 30_000 }
          window.dispatchEvent(new Event('mindpagepushtap'))
        },
        queueBgTarget: (attemptId: string, itemId: string) => { pendingBgTarget = { attemptId, id: itemId } },
      }
    },
    {
      initialState: opts.initialState ?? 'off',
      enrollmentIdIndex: opts.enrollmentIdIndex ?? null,
      nextEnableIndex: opts.nextEnableIndex ?? 20,
      expectedUid: ADMIN.uid,
      alertKeyB64: FIXTURE_ALERT_KEY_B64,
    },
  )
}

test('V2 enrollment, tap snapshot application, Back step, and draft guard in Body and Page layouts', async ({ browser }) => {
  const snap = await snapshotAdmin()
  await seedAdminKdfProfile()
  const key = await importV1Key(KEY_BYTES)
  const createdIds: string[] = []
  let refusedDeletes = 0
  const otherId = `push_tap_other_${Date.now()}`
  const targetId = `push_tap_target_${Date.now()}`
  try {
    // Seed context item ahead of load so it renders above the fold.
    await firestore().collection('items').doc(otherId).set({
      user: ADMIN.uid, time: Date.now() + 60_000, attr: null, text: '#push_tap_other context item',
    })
    createdIds.push(otherId)

    // --- Phase A: Old (Body) layout ---
    const ctx1 = await browser.newContext()
    const page1 = await ctx1.newPage()
    await installFirebaseSpies(page1)
    await installFakePushV2Handler(page1, { nextEnableIndex: 21 })
    await openUnlockedAdminAtRoot(page1)
    await expect.poll(() => page1.evaluate(() => (window as unknown as { _launch_fragment_done?: boolean })._launch_fragment_done), { timeout: 20_000 }).toBe(true)
    await expect.poll(() => page1.evaluate(() => window._server_current), { timeout: 20_000 }).toBe(true)
    // Startup pullTap runs once signInRecovery clears on the successful owner path
    await expect.poll(() => page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().takeTap), { timeout: 10_000 }).toBe(1)

    // Explicit V2 /_push on -> canonical V2 slot with alertKey, sealed status, zero alertKey leaks
    await waitForStartupProfileWrite(page1)
    await ensureMindboxFocused(page1)
    await mindbox(page1).fill('/_push on')
    await page1.locator('.header-container .button.create').click()
    await dismissAlertModal(page1, PUSH_MESSAGES.enrolledSealed)
    const v2Raw = (await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]
    const v2Rec = await openPushRecord(v2Raw, ADMIN.uid, key, Date.now())
    expect(v2Rec?.v).toBe(2)
    expect(v2Rec?.v === 2 ? v2Rec.alertKey : null).toBe(FIXTURE_ALERT_KEY_B64)
    await waitForPushIdle(page1)
    expect(await page1.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(
      formatPushStatus('ready', 'matched', { mode: 'v2' }),
    )
    expect(await page1.evaluate(k => document.body.innerText.includes(k), FIXTURE_ALERT_KEY_B64)).toBe(false)

    // Badge window hook and same-count mindpagepushbadge wake (Body layout wiring check)
    const badgeWiring = await (
      await page1.waitForFunction(
        () => {
          const w = window as TapTestWin
          if (document.visibilityState !== 'visible' || !w._server_current) return null
          const fake = w.__pushV2Fake!
          const before = fake.counts()
          const start = fake.badgeRequests().length
          let active = true
          w._push_badge?.(() => (active ? 2 : undefined))
          window.dispatchEvent(new Event('mindpagepushbadge'))
          active = false
          w._push_badge?.()
          const after = fake.counts()
          return {
            reqs: fake.badgeRequests().slice(start),
            statusDelta: after.status - before.status,
            refreshDelta: after.refresh - before.refresh,
            badReqDelta: after.badReq - before.badReq,
          }
        },
        null,
        { timeout: 15_000 },
      )
    ).jsonValue()
    expect(badgeWiring).toEqual({
      reqs: [
        { op: 'badge', uid: ADMIN.uid, count: 2 },
        { op: 'badge', uid: ADMIN.uid, count: 2 },
      ],
      statusDelta: 0,
      refreshDelta: 0,
      badReqDelta: 0,
    })

    // Establish a settled current search (#push_tap_other) via real click on its number
    const otherIdxBtn = page1.locator(`.column:not(.hidden) .container[data-item-id="${otherId}"] .button.index`).first()
    await expect(otherIdxBtn).toBeVisible({ timeout: 15_000 })
    await otherIdxBtn.click()
    await expect.poll(() => page1.evaluate(() => {
      const w = window as TapTestWin
      return [w._mindboxApplied, w._editor_change_pending, w._history_update_pending]
    }), { timeout: 15_000 }).toEqual(['#push_tap_other', false, false])
    const beforeBody = await page1.evaluate(() => {
      const w = window as TapTestWin
      return { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' }
    })

    // Count real window._server_check calls without replacing its behaviour
    await page1.evaluate(() => {
      const w = window as unknown as { _server_check: () => Promise<boolean>; __tapServerChecks?: number }
      w.__tapServerChecks = 0
      const orig = w._server_check
      w._server_check = () => { w.__tapServerChecks = (w.__tapServerChecks ?? 0) + 1; return orig() }
    })

    // Queue tap for an item NOT YET in the account (outside current search), then write it via Admin SDK so real snapshot application drives selection
    const tapId1 = makeSentinelId(31)
    const takesBeforeTap1 = await page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().takeTap)
    await page1.evaluate(([tid, itemId]) => {
      ;(window as unknown as { __pushV2Fake: { queueTap: (a: string, b: string) => void } }).__pushV2Fake.queueTap(tid, itemId)
    }, [tapId1, targetId] as const)
    await expect.poll(() => page1.evaluate(prev => [
      (window as TapTestWin).__pushV2Fake!.counts().takeTap - prev,
      (window as TapTestWin).__tapServerChecks ?? 0,
      (window as TapTestWin).__pushV2Fake!.counts().claimTap,
    ], takesBeforeTap1), { timeout: 15_000 }).toEqual([1, 1, 0])

    createdIds.push(targetId)
    await firestore().collection('items').doc(targetId).set({
      user: ADMIN.uid, time: Date.now(), attr: null, text: '#push_tap_body_target arrived via snapshot',
    })
    await expect.poll(() => page1.evaluate(() => {
      const w = window as TapTestWin
      return [w._mindboxApplied, w._history_index, w.__pushV2Fake!.claimedTapIds(), w.__tapServerChecks ?? 0]
    }), { timeout: 20_000 }).toEqual(['#push_tap_body_target', beforeBody.idx + 1, [tapId1], 1])
    await expect(page1.locator(`.column:not(.hidden) .container.target[data-item-id="${targetId}"]`)).toBeVisible({ timeout: 15_000 })

    // One Back step returns to the prior view (#push_tap_other) in Body layout
    await page1.goBack()
    await expect.poll(() => page1.evaluate(() => {
      const w = window as TapTestWin
      return [w._history_index, w._mindboxApplied, w._popstate_scroll_pending, w._history_update_pending]
    }), { timeout: 15_000 }).toEqual([beforeBody.idx, beforeBody.q, false, false])

    // Draft in MindBox cancels jump permanently; clearing draft later does nothing
    await ensureMindboxFocused(page1)
    await mindbox(page1).fill('unsaved mindbox draft')
    const idxAtDraft = await page1.evaluate(() => (window as TapTestWin)._history_index ?? 0)
    const takesBeforeDraft = await page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().takeTap)
    await page1.evaluate(([tid, itemId]) => {
      ;(window as unknown as { __pushV2Fake: { queueTap: (a: string, b: string) => void } }).__pushV2Fake.queueTap(tid, itemId)
    }, [makeSentinelId(32), targetId] as const)
    await expect.poll(() => page1.evaluate(prev => (window as TapTestWin).__pushV2Fake!.counts().takeTap - prev, takesBeforeDraft), { timeout: 10_000 }).toBe(1)
    await page1.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await page1.evaluate(() => {
      const w = window as TapTestWin
      return [w.__pushV2Fake!.counts().claimTap, (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value.replace(/\u200B/g, ''), w._history_index]
    })).toEqual([1, 'unsaved mindbox draft', idxAtDraft])
    await page1.evaluate(() => (window as TapTestWin)._mindbox_clear?.())
    await page1.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await page1.evaluate(() => (window as unknown as { __pushV2Fake: { counts: () => { claimTap: number } } }).__pushV2Fake.counts().claimTap)).toBe(1)
    await ctx1.close()

    // --- Phase B: Page layout (window._scroller_mode === 'page') reload with retained query, pending startup tap, and _launch_fragment_gate ---
    const ctx2 = await browser.newContext()
    const page2 = await ctx2.newPage()
    await installFakePushV2Handler(page2, { initialState: 'ready', enrollmentIdIndex: 21 })
    await openUnlockedAdminAtRoot(page2)
    await expect.poll(() => page2.evaluate(() => (window as TapTestWin)._launch_fragment_done), { timeout: 20_000 }).toBe(true)

    // Establish a final retained query (#push_tap_other) before switching to Page layout and reloading
    const otherIdxBtn2 = page2.locator(`.column:not(.hidden) .container[data-item-id="${otherId}"] .button.index`).first()
    await expect(otherIdxBtn2).toBeVisible({ timeout: 15_000 })
    await otherIdxBtn2.click()
    await expect.poll(() => page2.evaluate(() => {
      const w = window as TapTestWin
      return [w._mindboxApplied, w._editor_change_pending, w._history_update_pending]
    }), { timeout: 15_000 }).toEqual(['#push_tap_other', false, false])
    const beforePage = await page2.evaluate(() => {
      const w = window as TapTestWin
      return { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' }
    })

    const tapIdPage = makeSentinelId(33)
    await page2.evaluate(
      ([prefKey, tid, itemId]) => {
        localStorage.setItem(prefKey, JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null }))
        sessionStorage.setItem('__push_v2_boot_gate', '1')
        sessionStorage.setItem('__push_v2_boot_tap', JSON.stringify({ tapId: tid, id: itemId }))
      },
      [SCROLLER_PREF_KEY, tapIdPage, targetId] as const,
    )
    await page2.reload()
    await waitForApp(page2)
    // While _launch_fragment_gate holds launch over the retained #push_tap_other query: startup takeTap runs, ZERO early claim
    await expect.poll(() => page2.evaluate(() => {
      const w = window as TapTestWin
      return [window._scroller_mode, document.documentElement.getAttribute('data-scroller'), window._server_confirmed, window._server_current, w.__pushV2Fake!.counts().takeTap]
    }), { timeout: 30_000 }).toEqual(['page', 'page', true, true, 1])
    await page2.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await page2.evaluate(() => {
      const w = window as TapTestWin
      return [Boolean(w._launch_fragment_done), w._mindboxApplied ?? '', w.__pushV2Fake!.counts().claimTap, w.__pushV2Fake!.claimedTapIds(), Boolean(w._modal_visible?.())]
    }), 'no early claim while _launch_fragment_gate holds retained query').toEqual([false, '', 0, [], false])

    // Release _launch_fragment_gate -> retained #push_tap_other applies, then exactly one claim & selection
    await page2.evaluate(() => (window as TapTestWin)._release_launch_fragment?.())
    await expect.poll(() => page2.evaluate(() => {
      const w = window as TapTestWin
      return [Boolean(w._launch_fragment_done), w._mindboxApplied, w._history_index, w.__pushV2Fake!.claimedTapIds(), w.__pushV2Fake!.counts().claimTap]
    }), { timeout: 20_000 }).toEqual([true, '#push_tap_body_target', beforePage.idx + 1, [tapIdPage], 1])
    await expect(page2.locator(`.column:not(.hidden) .container.target[data-item-id="${targetId}"]`)).toBeVisible({ timeout: 15_000 })

    // One Back step returns to #push_tap_other in Page layout
    await page2.goBack()
    await expect.poll(() => page2.evaluate(() => {
      const w = window as TapTestWin
      return [w._history_index, (w._mindboxApplied ?? '').trim(), w._popstate_scroll_pending, w._history_update_pending]
    }), { timeout: 15_000 }).toEqual([beforePage.idx, beforePage.q, false, false])
    await ctx2.close()
  } finally {
    for (const id of createdIds) {
      await firestore().collection('items').doc(id).delete().catch(() => { refusedDeletes++ })
    }
    await restoreAdmin(snap)
  }
  expect(refusedDeletes, 'all created test items deleted cleanly on server').toBe(0)
})

test('two-window tap revocation: Window B stops push while Window A waits', async ({ browser }) => {
  const snap = await snapshotAdmin()
  await seedAdminKdfProfile()
  const key = await importV1Key(KEY_BYTES)
  const createdIds: string[] = []
  let refusedDeletes = 0
  const targetId = `push_tw_target_${Date.now()}`
  const isWebKit = process.env.E2E_WEBKIT === '1'
  const pageErrors: string[] = []
  try {
    await firestore().collection('items').doc(targetId).set({
      user: ADMIN.uid, time: Date.now() + 60_000, attr: null, text: '#push_tw_target two-window target',
    })
    createdIds.push(targetId)

    // Shared Node-side mock shell state across Window A and Window B (scene-scoped tap + receipt)
    const shell = {
      state: 'off' as 'off' | 'ready',
      mode: null as 'v2' | null,
      enrollmentId: null as string | null,
      tuple: null as { enrollmentId: string; token: string; registeredAtMs: number; mode: 'v2' } | null,
      pendingTap: null as { scene: 'A' | 'B'; tap: { tapId: string; id: string; enrollmentId: string; tappedAtMs: number; expiresAtMs: number } } | null,
      receipt: null as { scene: 'A' | 'B'; tapId: string } | null,
      enableCalls: 0,
      takeCalls: { A: 0, B: 0 },
      claimCalls: [] as Array<{ scene: 'A' | 'B'; tapId: string; claimed: boolean }>,
      disableCalls: [] as Array<'A' | 'B'>,
    }
    const handleShellCall = (scene: 'A' | 'B', req: Record<string, unknown>) => {
      const op = req?.op
      if (req?.uid !== ADMIN.uid) return { error: 'denied' }
      if (op === 'status') return { state: shell.state, mode: shell.mode }
      if (op === 'enable') {
        shell.enableCalls++
        if (shell.state !== 'off') return { error: 'busy' }
        shell.enrollmentId = makeSentinelId(41)
        shell.state = 'ready'
        shell.mode = 'v2'
        const registeredAtMs = Date.now() - 10_000
        const token = makeSentinelToken(41)
        shell.tuple = { enrollmentId: shell.enrollmentId, token, registeredAtMs, mode: 'v2' }
        return { enrollmentId: shell.enrollmentId, token, registeredAtMs, alertKey: FIXTURE_ALERT_KEY_B64 }
      }
      if (op === 'refresh') return shell.state === 'ready' && shell.tuple ? { ...shell.tuple } : { error: 'unavailable' }
      if (op === 'disable') {
        shell.disableCalls.push(scene)
        shell.state = 'off'; shell.mode = null; shell.tuple = null; shell.pendingTap = null; shell.receipt = null
        return { disabled: true, enrollmentId: shell.enrollmentId }
      }
      if (op === 'takeTap') {
        shell.takeCalls[scene]++
        if (shell.mode !== 'v2') return { error: 'unavailable' }
        if (shell.pendingTap && shell.pendingTap.scene === scene) {
          const tap = shell.pendingTap.tap
          shell.pendingTap = null
          shell.receipt = { scene, tapId: tap.tapId }
          return { tap }
        }
        return { tap: null }
      }
      if (op === 'claimTap') {
        const tapId = String(req.tapId ?? '')
        const ok = shell.mode === 'v2' && shell.receipt !== null && shell.receipt.scene === scene && shell.receipt.tapId === tapId
        if (ok) shell.receipt = null
        shell.claimCalls.push({ scene, tapId, claimed: ok })
        return { claimed: ok }
      }
      return { error: 'denied' }
    }
    const wireScene = async (page: Page, scene: 'A' | 'B') => {
      let reloading = true
      page.on('pageerror', e => {
        if (isWebKit && reloading && WEBKIT_RELOAD_ABORT_RE.test(e.message)) return
        pageErrors.push(`${scene}: ${e.message}`)
      })
      await page.exposeFunction('__mockPushV2', (req: Record<string, unknown>) => handleShellCall(scene, req))
      await page.addInitScript(() => {
        const authHandler = { postMessage: () => Promise.resolve({ error: 'cancelled' }) }
        const pushV2 = {
          postMessage: (req: Record<string, unknown>) =>
            (window as unknown as { __mockPushV2: (r: Record<string, unknown>) => Promise<unknown> }).__mockPushV2(req),
        }
        const handlers = { mindPageAuthV1: authHandler, mindPagePushV2: pushV2 }
        try {
          Object.defineProperty(window, 'webkit', { value: { messageHandlers: handlers }, configurable: true })
        } catch {
          const w = window as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }
          if (w.webkit?.messageHandlers) Object.assign(w.webkit.messageHandlers, handlers)
        }
      })
      return { endReload: () => { reloading = false } }
    }

    const ctx = await browser.newContext()
    const pageA = await ctx.newPage()
    await installFirebaseSpies(pageA)
    const errA = await wireScene(pageA, 'A')
    await openUnlockedAdminAtRoot(pageA)
    await expect.poll(() => pageA.evaluate(() => [
      (window as unknown as { _launch_fragment_done?: boolean })._launch_fragment_done, window._server_current,
    ]), { timeout: 20_000 }).toEqual([true, true])
    errA.endReload()

    // Window A enrolls V2
    await waitForStartupProfileWrite(pageA)
    await ensureMindboxFocused(pageA)
    await mindbox(pageA).fill('/_push on')
    await pageA.locator('.header-container .button.create').click()
    await dismissAlertModal(pageA, PUSH_MESSAGES.enrolledSealed, () => shell.enableCalls)
    const enrolledV2 = await openPushRecord((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], ADMIN.uid, key, Date.now())
    expect(enrolledV2?.v).toBe(2)

    // Window B opens in the same browser profile (same signed-in account)
    const pageB = await ctx.newPage()
    const errB = await wireScene(pageB, 'B')
    await pageB.goto('/')
    await waitForApp(pageB)
    await expect.poll(() => pageB.evaluate(() => [
      window._server_confirmed,
      window._server_current,
      (window as unknown as { __kdfReady?: boolean }).__kdfReady,
      (window as unknown as { _launch_fragment_done?: boolean })._launch_fragment_done,
    ]), { timeout: 30_000 }).toEqual([true, true, true, true])
    errB.endReload()
    await pageA.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())

    const beforeA = await pageA.evaluate(() => { const w = window as TapTestWin; return { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' } })
    const beforeB = await pageB.evaluate(() => { const w = window as TapTestWin; return { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' } })

    // Hold Window A's _server_check() so Window B can run /_push off while Window A waits
    await pageA.evaluate(() => {
      const w = window as unknown as {
        _server_check: () => Promise<boolean>
        __twCheckEntered?: boolean
        __twReleaseCheck?: () => void
      }
      const orig = w._server_check
      w.__twCheckEntered = false
      w._server_check = () => {
        w.__twCheckEntered = true
        return new Promise<boolean>(resolve => {
          w.__twReleaseCheck = () => void orig().then(resolve, () => resolve(false))
        })
      }
    })

    // Tap bound to Window A only; Window A pulls takeTap and enters held _server_check()
    const tapId = makeSentinelId(42)
    const tappedAtMs = Date.now()
    const takeBAtTap = shell.takeCalls.B
    shell.pendingTap = {
      scene: 'A',
      tap: { tapId, id: targetId, enrollmentId: shell.enrollmentId!, tappedAtMs, expiresAtMs: tappedAtMs + 30_000 },
    }
    await pageA.evaluate(() => window.dispatchEvent(new Event('mindpagepushtap')))
    await expect.poll(() => pageA.evaluate(() => (window as unknown as { __twCheckEntered?: boolean }).__twCheckEntered), { timeout: 15_000 }).toBe(true)
    expect(shell.receipt).toEqual({ scene: 'A', tapId })
    expect(shell.takeCalls.B, 'Window B never receives Window A tap').toBe(takeBAtTap)

    // Window B runs /_push off -> invalidates Window A's handed-out receipt and cleans up the V2 server slot
    const disablesBeforeOff = shell.disableCalls.length
    expect(await pageB.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
    expect(shell.disableCalls.slice(disablesBeforeOff)).toEqual(['B'])
    expect(shell.receipt).toBeNull()

    // Release Window A's real _server_check() -> Window A calls claimTap -> {claimed:false} -> 0 selections
    await pageA.evaluate(() => (window as unknown as { __twReleaseCheck?: () => void }).__twReleaseCheck?.())
    await expect.poll(() => shell.claimCalls.length, { timeout: 20_000 }).toBe(1)
    expect(shell.claimCalls).toEqual([{ scene: 'A', tapId, claimed: false }])
    await pageA.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    expect(await pageA.evaluate(() => { const w = window as TapTestWin; return { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' } })).toEqual(beforeA)
    expect(await pageB.evaluate(() => { const w = window as TapTestWin; return { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' } })).toEqual(beforeB)
    await expect.poll(async () => (await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD], { timeout: 15_000 }).toBeUndefined()
    await ctx.close()
    expect(pageErrors, 'zero unexpected pageerrors across both windows').toEqual([])
  } finally {
    for (const id of createdIds) {
      await firestore().collection('items').doc(id).delete().catch(() => { refusedDeletes++ })
    }
    await restoreAdmin(snap)
  }
  expect(refusedDeletes, 'all created test items deleted cleanly on server').toBe(0)
})

test('background catch-up: visible edit, store-only transition, unchanged control, and withheld-direct credit pin', async ({ browser }) => {
  const snap = await snapshotAdmin()
  await seedAdminKdfProfile()
  const key = await importV1Key(KEY_BYTES)
  const ts = Date.now()
  const tid = `push_bg_vis_${ts}`
  const sid = `push_bg_st_${ts}`
  const rid = `bgr_${ts}`, lid = `bgl_${ts}`, hQ = (...i: string[]) => firestore().collection('history').where('item', 'in', i).get()
  const errs: string[] = []
  let refused = 0
  const itemDoc = (id: string) => firestore().collection('items').doc(id)
  const enc = async (text: string, hidden = false) => ({
    user: ADMIN.uid, ...(hidden ? { hidden: true } : {}), time: ts, text: null, attr: null,
    cipher: await encryptV1Text(JSON.stringify({ text, attr: null }), key),
  })
  const encSt = (item: Record<string, unknown>) => enc(JSON.stringify({ name: `global_store_${tid}`, item }), true)
  type Spy = { watches: Array<{ path: string; serverSnaps: number; unsubbed: boolean }>; mode: string; holdDec: boolean; heldDec: number; heldCount: () => number; releaseW: () => void; releaseDec: () => void }
  type BgItem = { text?: string; _global_store?: { _agent?: unknown } } | null
  type BgSt = { done: boolean; reply: unknown; text?: string | null; agent?: unknown; cur?: boolean }
  type W = Omit<TapTestWin, '__pushV2Fake'> & {
    _push_bg_refresh_v1?: (a: string, e: { expiresAtMs: number; budgetMs: number }) => Promise<unknown>
    __pushIdle?: () => boolean
    __e2e_server_reads?: string[]
    __e2e_profile_writes?: { all: Promise<unknown>[]; unsettled: Set<Promise<unknown>> }
    __bgSpy?: Spy
    __bgState?: BgSt
    __pushV2Fake?: { counts: () => Record<string, number>; queueBgTarget: (a: string, id: string) => void }
  }
  const T = { timeout: 15_000 }
  const wantW = [[`items/${tid}`, true, true], [`items/${sid}`, true, true]]
  const ag1 = { state: 'running', step: 1 }
  const ag2 = { state: 'blocked', step: 2 }
  try {
    await itemDoc(tid).set(await enc('#bg_catchup old'))
    await itemDoc(sid).set(await encSt({ _agent: ag1 }))
    await itemDoc(rid).set(await enc('#bgr old')); await itemDoc(lid).set(await enc('#bgl #_listen\n```js\nfunction _on_item_change(...a){(window.__hk??=[]).push(a)}\n```'))
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    page.on('pageerror', e => errs.push(e.message))
    await installFirebaseSpies(page)
    await installFakePushV2Handler(page, { initialState: 'ready', enrollmentIdIndex: 51 })
    await openUnlockedAdminAtRoot(page)
    await waitForStartupProfileWrite(page)
    await expect.poll(() => page.evaluate(() => {
      const w = window as W
      return [w._launch_fragment_done, w._server_current, w.__pushIdle?.(), typeof w._push_bg_refresh_v1]
    }), { timeout: 20_000 }).toEqual([true, true, true, 'function'])
    const local = () => page.evaluate(id => {
      const it = window._item(id, true) as unknown as BgItem
      return { done: (window as W).__bgState?.done ?? false, text: it?.text ?? null, agent: it?._global_store?._agent ?? null, cur: !!window._server_current }
    }, tid)
    await expect.poll(local, T).toEqual({ done: false, text: '#bg_catchup old', agent: ag1, cur: true })
    const beforeNav = await page.evaluate(() => ({ idx: (window as W)._history_index ?? 0, q: (window as W)._mindboxApplied ?? '' }))
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const startBg = (aid: string, mode: string, ms: number) =>
      page.evaluate(([id, t, m, b]) => {
        const w = window as W
        w.__bgSpy!.watches.length = 0; w.__bgSpy!.mode = m; w.__bgSpy!.heldDec = 0
        w.__pushV2Fake!.queueBgTarget(id, t)
        const takesBefore = w.__pushV2Fake!.counts().takeBackgroundTarget ?? 0
        const startupUnsettled = w.__e2e_profile_writes?.unsettled.size ?? 0
        const st: BgSt = { done: false, reply: null }
        w.__bgState = st
        void w._push_bg_refresh_v1!(id, { expiresAtMs: Date.now() + b, budgetMs: b }).then(r => {
          const it = window._item(t, true) as unknown as BgItem
          Object.assign(st, { done: true, reply: r, text: it?.text ?? null, agent: it?._global_store?._agent ?? null, cur: !!w._server_current })
        })
        return { takesBefore, startupUnsettled }
      }, [aid, tid, mode, ms] as const)

    const runHeld = async (aid: string, write: () => Promise<void>, held: { text: string; agent: unknown }, after: { text: string; agent: unknown }, outcome = 'applied') => {
      const startInfo = await startBg(aid, 'hold', 4_000)
      await expect.poll(() => page.evaluate(() => {
        const w = window as W
        return (w.__bgSpy!.heldCount() === 2 && w.__pushIdle?.() === true) || Boolean(w.__bgState?.done)
      }), T).toBe(true)
      expect(await page.evaluate(({ takesBefore, startupUnsettled }) => {
        const w = window as W
        const st = w.__bgState
        const replyOutcome =
          typeof (st?.reply as { outcome?: unknown } | null)?.outcome === 'string'
            ? (st!.reply as { outcome: string }).outcome
            : null
        return {
          done: Boolean(st?.done),
          outcome: replyOutcome,
          takeDelta: (w.__pushV2Fake!.counts().takeBackgroundTarget ?? 0) - takesBefore,
          held: w.__bgSpy!.heldCount(),
          registered: w.__bgSpy!.watches.length,
          idle: w.__pushIdle?.() ?? false,
          startupUnsettled,
        }
      }, startInfo), 'held watches settled while idle with attempt still running').toEqual({
        done: false,
        outcome: null,
        takeDelta: 1,
        held: 2,
        registered: 2,
        idle: true,
        startupUnsettled: 0,
      })
      await page.evaluate(() => { (window as W).__bgSpy!.holdDec = true })
      await write()
      await expect.poll(() => page.evaluate(() => (window as W).__bgSpy!.heldDec), T).toBeGreaterThanOrEqual(1)
      await page.evaluate(() => (window as W).__bgSpy!.releaseW())
      await expect.poll(() => page.evaluate(() => (window as W).__bgSpy!.watches.map(x => [x.path, x.serverSnaps >= 1, x.unsubbed])), T).toEqual(wantW)
      expect(await local()).toEqual({ done: false, cur: false, ...held })
      await page.evaluate(() => (window as W).__bgSpy!.releaseDec())
      await expect.poll(() => page.evaluate(() => (window as W).__bgState), T).toEqual({
        done: true, reply: { attemptId: aid, outcome }, cur: true, ...after,
      })
    }

    await runHeld(makeSentinelId(61), async () => { await itemDoc(tid).set(await enc('#bg_catchup new')) }, { text: '#bg_catchup old', agent: ag1 }, { text: '#bg_catchup new', agent: ag1 })
    await runHeld(makeSentinelId(62), async () => { await itemDoc(sid).set(await encSt({ _agent: ag2 })) }, { text: '#bg_catchup new', agent: ag1 }, { text: '#bg_catchup new', agent: ag2 })
    const same = { text: '#bg_catchup new', agent: ag2 }
    await runHeld(makeSentinelId(65), async () => { await itemDoc(tid).set(await enc(same.text)) }, same, same, 'no_change')

    const a3 = makeSentinelId(63)
    await startBg(a3, 'pass', 4_000)
    await expect.poll(() => page.evaluate(() => (window as W).__bgState?.done), T).toBe(true)
    expect(await page.evaluate(([t, s]) => {
      const w = window as W
      return {
        reply: w.__bgState?.reply,
        watches: w.__bgSpy!.watches.map(x => [x.path, x.serverSnaps >= 1, x.unsubbed]),
        nav: { idx: w._history_index ?? 0, q: w._mindboxApplied ?? '' },
        badReads: (w.__e2e_server_reads ?? []).filter(p => p === `items/${t}` || p === `items/${s}`),
        takes: w.__pushV2Fake!.counts().takeBackgroundTarget,
      }
    }, [tid, sid] as const)).toEqual({ reply: { attemptId: a3, outcome: 'no_change' }, watches: wantW, nav: beforeNav, badReads: [], takes: 4 })

    // Credit pin: withholding direct server result must never report applied even when ordinary application succeeds
    const a4 = makeSentinelId(64)
    await startBg(a4, 'withhold', 1_200)
    await expect.poll(() => page.evaluate(() => (window as W).__bgSpy!.watches.length), T).toBe(2)
    await itemDoc(tid).set(await enc('#bg_catchup withheld'))
    await expect.poll(() => page.evaluate(() => (window as W).__bgState), T).toEqual({
      done: true, reply: { attemptId: a4, outcome: 'timeout' }, text: '#bg_catchup withheld', agent: ag2, cur: true,
    })
    expect(await page.evaluate(() => (window as W).__bgSpy!.watches.map(x => [x.path, x.serverSnaps >= 1, x.unsubbed]))).toEqual(wantW)

    type R = Window['__items'][number] & { text?: string; saveTask?: unknown; unackedWrites?: unknown[]; remoteConflict?: boolean; pendingRemoteBase?: unknown }
    type HW = W & { __bgH?: { id: string; n: number; rel: () => void }; __hk?: unknown[][] }
    const sNew = '#bg_catchup saved', rNew = '#bgr new', a1 = makeSentinelId(66), a2 = makeSentinelId(67)
    const vis = (v: string, act?: string) => page.evaluate(([s, a, id]) => {
      const w = window as HW, t = w.__pushV2Fake!.counts().takeTap; Object.defineProperty(document, 'visibilityState', { get: () => s, configurable: true }); document.dispatchEvent(new Event('visibilitychange'))
      if (a === 'rel') w.__bgH!.rel(); else if (a) { document.querySelector<HTMLElement>('.toggle.show')?.click(); w.__hk = []; w.__bgH!.id = id; w.__bgH!.n = 0; if (!w._item(id, true)!.write(a, '')) throw Error('write') }
      return t
    }, [v, act, tid] as const)
    const bg = async (id: string) => (await vis('hidden'), page.evaluate(async ([a, t]) => { const w = window as HW, s = w.__bgSpy!, f = w.__pushV2Fake!; s.watches.length = 0; s.mode = 'pass'; f.queueBgTarget(a, t); return [await w._push_bg_refresh_v1!(a, { expiresAtMs: Date.now() + 4e3, budgetMs: 4e3 }), f.counts().takeBackgroundTarget, s.watches.map(x => [x.path, x.serverSnaps >= 1, x.unsubbed]), w.__bgH!.n, (w.__hk ?? []).filter(e => e[4]).length] }, [id, rid] as const))
    const dec = async (d?: Record<string, unknown>, v1?: boolean) => d && [d.text, JSON.parse(await (v1 ? decryptV1Text(d.cipher as string, key) : decryptWithSecret(d.cipher as string, ADMIN_SECRET))).text]
    try {
      const ti = await vis('visible', sNew)
      await expect.poll(() => page.evaluate(([id, t]) => { const w = window as HW, r = (w.__items as R[]).find(i => i.savedId === id); return w.__bgH!.n === 1 && r?.saving && r?.saveTask && !r?.unackedWrites?.length && r?.text === r?.savedText && w._server_current && w.__pushIdle?.() && w.__pushV2Fake!.counts().takeTap > t }, [tid, ti] as const), T).toBe(true)
      expect([await dec((await itemDoc(tid).get()).data()), (await hQ(tid)).size]).toEqual([[null, sNew], 0])
      expect(await bg(a1)).toEqual([{ attemptId: a1, outcome: 'skip' }, 5, [], 1, 0])
      await itemDoc(rid).set(await enc(rNew))
      const t0 = await vis('visible', 'rel')
      await expect.poll(() => page.evaluate(([h, r, tp]) => {
        const w = window as HW, all = w.__items as R[], d = (id: string) => document.querySelector(`.column:not(.hidden) #item-${id}`)?.textContent ?? '', si = all.find(i => i.savedId === h), ri = all.find(i => i.savedId === r)
        return [si?.text, si?.savedText, ri?.text, ri?.savedText, d(h).includes('saved') && !d(h).includes('withheld') && d(r).includes('new') && !d(r).includes('old'), (w.__hk ?? []).filter(e => e[4]), w._server_current && w._server_confirmed && w.__pushIdle?.() && w.__pushV2Fake!.counts().takeTap > tp && !all.some(i => i.saving || i.saveTask || i.unackedWrites?.length || i.remoteConflict || i.pendingRemoteBase != null) && !document.querySelector('.saving,.remote-conflict')]
      }, [tid, rid, t0] as const), T).toEqual([sNew, sNew, rNew, rNew, true, [[rid, '#bgr', '#bgr', false, true, false]], true])
      const [ds, dr, hs] = await Promise.all([itemDoc(tid).get(), itemDoc(rid).get(), hQ(tid, rid)]), hd = hs.docs[0]?.data()
      expect([await dec(ds.data()), await dec(dr.data(), true), hs.size, hd?.user, hd?.item, !!hd?.saved_at, await dec(hd)]).toEqual([[null, sNew], [null, rNew], 1, ADMIN.uid, tid, true, [null, sNew]])
      expect(await bg(a2)).toEqual([{ attemptId: a2, outcome: 'no_change' }, 6, [[`items/${rid}`, true, true]], 1, 1])
    } finally { await page.evaluate(() => (window as HW).__bgH?.rel()).catch(() => {}); await ctx.close().catch(() => {}) }
    expect(errs).toEqual([])
  } finally {
    for (const r of [tid, sid, rid, lid].map(itemDoc).concat((await hQ(tid, rid, lid)).docs.map(d => d.ref))) await r.delete().catch(() => { refused++ })
    await restoreAdmin(snap)
  }
  expect(refused).toBe(0)
})
