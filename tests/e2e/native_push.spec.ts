import { expect, test as baseTest, type BrowserContext, type CDPSession, type Page } from '@playwright/test'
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
  else await db.collection('users').doc(ADMIN.uid).delete()
}

async function deleteItemIds(ids: string[]) {
  const deleteErrs: unknown[] = []
  for (const id of ids) {
    await firestore().collection('items').doc(id).delete().catch(err => deleteErrs.push(err))
  }
  if (deleteErrs.length > 0) throw new AggregateError(deleteErrs, `${deleteErrs.length} created item delete(s) refused`)
}

async function seedAdminKdfProfile() {
  const db = firestore()
  const ref = db.collection('users').doc(ADMIN.uid)
  const existing = (await ref.get()).data() ?? {}
  const next: Record<string, unknown> = { ...existing, email: ADMIN.email, kdf: { v: 1, salt: SALT }, sibling: 'push-keep' }
  delete next[NATIVE_PUSH_FIELD]
  await ref.set(next)
}

let seedItemSeq = 0

async function seedAdminInertItem(prefix: string): Promise<string> {
  const id = `${prefix}_${Date.now()}_${++seedItemSeq}`
  await firestore().collection('items').doc(id).set({
    user: ADMIN.uid,
    time: Date.now() - 60_000,
    attr: null,
    text: `#${id} baseline item`,
  })
  return id
}

const CLEANUP_TIMEOUT_MS = 15_000

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function withHostTimeout<T>(promise: Promise<T>, label: string, timeoutMs = CLEANUP_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    void promise.catch(() => {})
  }
}

async function drainPageWrites(page: Page, timeoutMs = CLEANUP_TIMEOUT_MS) {
  if (page.isClosed()) return
  await withHostTimeout(
    page.evaluate(async () => {
      const w = window as unknown as {
        _readonly?: boolean
        firebase?: {
          auth?: { getAuth?: (app: unknown) => { currentUser?: unknown } | null }
          firestore?: { getFirestore?: (app: unknown) => unknown; waitForPendingWrites?: (db: unknown) => Promise<void> }
        }
      }
      const fb = w.firebase
      const fs = fb?.firestore
      if (!navigator.onLine || w._readonly === true || !fb?.auth?.getAuth?.(fb)?.currentUser || !fs?.getFirestore || !fs?.waitForPendingWrites) return
      await fs.waitForPendingWrites(fs.getFirestore(fb))
    }),
    'waitForPendingWrites',
    timeoutMs,
  )
}

function createAdminCleanup(snap: AccountSnapshot) {
  const contexts = new Set<BrowserContext>()
  const confirmedClosed = new Set<BrowserContext>()
  const offline = new Set<BrowserContext>()
  const releases = new Map<BrowserContext, Array<() => Promise<void>>>()
  const inFlightClose = new Map<BrowserContext, Promise<unknown[]>>()
  const afterClose: Array<() => Promise<void>> = []
  let finishing = false

  const markConfirmedClosed = (ctx: BrowserContext) => {
    confirmedClosed.add(ctx)
    contexts.delete(ctx)
    offline.delete(ctx)
    releases.delete(ctx)
  }

  const releaseContext = async (ctx: BrowserContext, errs: unknown[]) => {
    const fns = releases.get(ctx) ?? []
    releases.delete(ctx)
    if (confirmedClosed.has(ctx)) return
    for (const fn of fns) {
      try { await withHostTimeout(fn(), 'release held work') } catch (err) { errs.push(err) }
    }
  }

  const teardownContext = (ctx: BrowserContext): Promise<unknown[]> => {
    const existing = inFlightClose.get(ctx)
    if (existing) return existing
    const run = (async (): Promise<unknown[]> => {
      const errs: unknown[] = []
      await releaseContext(ctx, errs)
      if (!confirmedClosed.has(ctx)) {
        if (!offline.has(ctx)) {
          for (const p of ctx.pages()) {
            if (p.isClosed()) continue
            try { await drainPageWrites(p) } catch (err) { errs.push(err) }
          }
        }
        if (!confirmedClosed.has(ctx)) {
          try {
            await ctx.close()
          } catch (err) {
            errs.push(err)
          }
        }
      }
      return errs
    })().finally(() => {
      inFlightClose.delete(ctx)
    })
    inFlightClose.set(ctx, run)
    return run
  }

  return {
    snap,
    track(ctx: BrowserContext) {
      contexts.add(ctx)
      ctx.on('close', () => markConfirmedClosed(ctx))
      return ctx
    },
    async setOffline(ctx: BrowserContext, isOffline: boolean) {
      if (isOffline) offline.add(ctx)
      await ctx.setOffline(isOffline)
      if (!isOffline) offline.delete(ctx)
    },
    addRelease(ctx: BrowserContext, fn: () => Promise<void>) {
      const list = releases.get(ctx)
      if (list) list.push(fn)
      else releases.set(ctx, [fn])
    },
    onAfterClose(fn: () => Promise<void>) {
      afterClose.push(fn)
    },
    async closeContext(ctx: BrowserContext) {
      if (finishing) throw new Error('Test teardown already in progress')
      const errs = await teardownContext(ctx)
      if (finishing) throw new Error('Test teardown already in progress')
      if (errs.length === 1) throw errs[0]
      if (errs.length > 1) throw new AggregateError(errs, `Context cleanup failed: ${errs.map(errMsg).join('; ')}`)
    },
    async finish() {
      finishing = true
      const cleanupErrs: unknown[] = []
      while (inFlightClose.size > 0) {
        for (const pending of [...inFlightClose.values()]) cleanupErrs.push(...(await pending))
      }
      for (const ctx of [...contexts]) await releaseContext(ctx, cleanupErrs)
      for (const ctx of [...contexts]) cleanupErrs.push(...(await teardownContext(ctx)))
      const unclosedLive = [...contexts].filter(ctx => !confirmedClosed.has(ctx) && ctx.browser()?.isConnected() !== false)
      if (unclosedLive.length > 0) {
        cleanupErrs.push(new Error(`${unclosedLive.length} browser context(s) still open on a live browser; skipping deletes and restoreAdmin`))
      } else {
        for (const fn of afterClose) {
          try { await fn() } catch (err) { cleanupErrs.push(err) }
        }
        try { await restoreAdmin(snap) } catch (err) { cleanupErrs.push(err) }
      }
      if (cleanupErrs.length === 1) throw cleanupErrs[0]
      if (cleanupErrs.length > 1) throw new AggregateError(cleanupErrs, `Admin cleanup failed: ${cleanupErrs.map(errMsg).join('; ')}`)
    },
  }
}

type AdminCleanup = ReturnType<typeof createAdminCleanup>

const test = baseTest.extend<{ cleanup: AdminCleanup }>({
  cleanup: async ({ browser: _browser }, use) => {
    const snap = await snapshotAdmin()
    const cleanup = createAdminCleanup(snap)
    await use(cleanup)
    await cleanup.finish()
  },
})

test.describe.configure({ mode: 'serial' })

async function openUnlockedAdminAtRoot(page: Page) {
  await page.goto('/')
  await page.evaluate(
    ([uid, salt, key, v0, prefKey]) => {
      localStorage.removeItem('mindpage_kdf')
      localStorage.removeItem('mindpage_kdf_write')
      localStorage.removeItem(prefKey)
      localStorage.setItem('mindpage_secret', v0)
      localStorage.setItem('mindpage_key1', JSON.stringify({ uid, v: 1, salt, key, v0 }))
    },
    [ADMIN.uid, SALT, KEY_B64, ADMIN_SECRET, SCROLLER_PREF_KEY],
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

test('browser, older shell, invalid syntax, synthetic Shift+Enter, _create, rendered link & real Create/keyboard /_push on, fresh status', async ({ browser, cleanup }) => {
  const key = await importV1Key(KEY_BYTES)
  await seedAdminKdfProfile()
  const seedId = await seedAdminInertItem('push_seed_r1')
  const expectedIds = [seedId]
  // 1. Ordinary browser (no webkit handler) & older shell (only mindPageAuthV1): push requires app, zero profile calls or item fallbacks
  for (const onlyAuthHandler of [false, true]) {
    const ctx = cleanup.track(await browser.newContext())
    const page = await ctx.newPage()
    await installFirebaseSpies(page)
    if (onlyAuthHandler) await installFakePushHandler(page, { onlyAuthHandler: true })
    await openUnlockedAdminAtRoot(page)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    const beforeIds = await page.evaluate(() =>
      (window.__items as Array<{ id: string; savedId?: string | null }>).map(i => i.savedId ?? i.id),
    )
    expect(beforeIds.length, 'baseline item count before unsupported commands').toBe(cleanup.snap.itemIds.size + expectedIds.length)
    for (const id of expectedIds) expect(beforeIds, 'baseline contains seeded item').toContain(id)
    const beforeCount = beforeIds.length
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
    const createdLocalId = await page.evaluate(() => (window._create('/_push on') as { id?: string } | null)?.id ?? null)
    expect(createdLocalId, 'literal _create returned item handle').toBeTruthy()
    expect(await page.evaluate(() => window.__items.length)).toBe(beforeCount + 1)
    let literalSavedId: string | null = null
    await expect.poll(async () => {
      const s = await page.evaluate(localId => {
        const raw = (window.__items as Array<{
          id: string; savedId?: string | null; saving?: boolean; saveTask?: unknown
          unackedWrites?: unknown[]; text?: string; savedText?: string | null
        }>).find(i => i.id === localId)
        return raw && {
          count: window.__items.length,
          savedId: raw.savedId ?? null,
          settled: !raw.saving && !raw.saveTask && (raw.unackedWrites?.length ?? 0) === 0 && raw.text === '/_push on' && raw.savedText === '/_push on',
        }
      }, createdLocalId!)
      if (!s?.savedId || !s.settled) return null
      literalSavedId = s.savedId
      return s.count
    }, { message: 'literal /_push on saved with persisted ID', timeout: 30_000 }).toBe(beforeCount + 1)
    expect(literalSavedId, 'literal /_push on obtained persisted savedId').toBeTruthy()
    expect(beforeIds, 'literal /_push on savedId is new').not.toContain(literalSavedId!)
    expect((await firestore().collection('items').doc(literalSavedId!).get()).exists, 'literal /_push on persisted on server').toBe(true)
    expectedIds.push(literalSavedId!)
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBeUndefined()
    await cleanup.closeContext(ctx)
  }

  // 2. Native shell (both mindPageAuthV1 and mindPagePushV1): synthetic Shift+Enter, awaited _create,
  //    rendered command link (Cancel vs Run preserving draft), plus real Create & trusted keyboard
  const ctx = cleanup.track(await browser.newContext())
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
  await cleanup.closeContext(ctx)
})

test('same-ID rotation, voluntary sign-out Stay vs Discard, offline off + relaunch retry on replaced and matching slots', async ({ browser, cleanup }) => {
  const key = await importV1Key(KEY_BYTES)
  await seedAdminKdfProfile()
  await seedAdminInertItem('push_seed_r2')
  // 1. Enroll, same-ID rotation, Stay vs Discard voluntary sign-out (new shell with both auth + push handlers)
  const events: Array<{ kind: string; docTag: string | null; hasKey1?: boolean; hasV0?: boolean; kdfReady?: boolean }> = []
  const ctx1 = cleanup.track(await browser.newContext())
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
  const draftId = await page1.evaluate(() => {
    const item = window._item('#push_so_draft', true) as unknown as { id: string; select: () => boolean }
    item.select()
    return item.id
  })
  await page1.locator(`.column:not(.hidden) #item-${draftId}`).first().click({ position: { x: 12, y: 12 }, timeout: 10_000 })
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
  await cleanup.closeContext(ctx1)

  // 2. Offline off -> recreate page + fake shell retaining ONLY durable off record -> online retry on replaced & matching slots
  await seedAdminKdfProfile()
  const ctx2 = cleanup.track(await browser.newContext())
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

  await cleanup.setOffline(ctx2, true)
  expect(await page2.evaluate(() => window._create('/_push off', { command: true, return_alerts: true }))).toBe(PUSH_MESSAGES.offSaved)
  expect(await page2.evaluate(() => [
    (window as unknown as { __pushFake: { state: () => string; hasDurableId: () => boolean } }).__pushFake.state(),
    (window as unknown as { __pushFake: { state: () => string; hasDurableId: () => boolean } }).__pushFake.hasDurableId(),
  ])).toEqual(['off', true])
  expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBe(enrolledCipher)
  await cleanup.closeContext(ctx2)

  // Recreate page and fake shell retaining ONLY durable {state: 'off', enrollmentId: id(5)} (no token/time)
  const ctx3 = cleanup.track(await browser.newContext())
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
  await cleanup.closeContext(ctx3)
})

test('disclosure & explicitly retained Playwright trace inspection + deliberate-leak detector control', async ({ browser, cleanup }, testInfo) => {
  const key = await importV1Key(KEY_BYTES)
  const cleanNeedles = [makeSentinelId(10), makeSentinelToken(10), makeSentinelToken(11)]
  const leakNeedle = makeSentinelToken(99)
  const cleanTracePath = join(testInfo.outputDir, 'push_clean_trace.zip')
  const leakTracePath = join(testInfo.outputDir, 'push_leak_trace.zip')
  await seedAdminKdfProfile()
  await seedAdminInertItem('push_seed_r3')
  // 1. Traced full cycle: on -> status -> rotation -> off, returning only safe counts/booleans
  const ctx = cleanup.track(await browser.newContext())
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
  await cleanup.closeContext(ctx)

  const cleanZip = scanZipForNeedles(cleanTracePath, cleanNeedles)
  expect(cleanZip.entries, 'retained trace archive is non-empty').toBeGreaterThan(0)
  expect(cleanZip.hits, 'retained trace contains zero plaintext sentinels').toEqual([])

  // 2. Deliberate-leak control: confirm detector catches sentinel in BOTH live console AND retained trace zip
  const ctxLeak = cleanup.track(await browser.newContext())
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
  await cleanup.closeContext(ctxLeak)

  const leakZip = scanZipForNeedles(leakTracePath, [leakNeedle])
  expect(leakZip.entries).toBeGreaterThan(0)
  expect(leakZip.hits.length, 'trace zip detector catches deliberate leak').toBeGreaterThan(0)
})

const FIXTURE_ALERT_KEY_B64 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
type TapTestWin = Window & {
  _mindboxApplied?: string
  _mindboxDebounced?: boolean
  _editor_change_pending?: boolean
  _history_update_pending?: boolean
  _popstate_scroll_pending?: boolean
  _history_index?: number
  _launch_fragment_done?: boolean
  _launch_fragment_gate?: Promise<void>
  _release_launch_fragment?: () => void
  _mindbox_history?: string[]
  _mindbox_history_index?: number
  _page_top?: () => number
  _scroller?: () => HTMLElement
  _scroll_to?: (y: number) => void
  _mindbox_clear?: () => boolean
  _modal?: (content: string, options?: Record<string, unknown>) => Promise<unknown>
  _modal_close?: () => Promise<unknown>
  _modal_visible?: () => boolean
  _server_check?: () => Promise<boolean>
  __kdfReady?: boolean
  __pushIdle?: () => boolean
  __tapServerChecks?: number
  __tapHoldCheck?: boolean
  __tapCheckEntered?: boolean
  __tapRealCheckSettled?: boolean
  __tapRealCheckValue?: boolean | null
  __tapCheckResolved?: number
  __tapLastCheckResult?: boolean | null
  __tapReleaseCheck?: (() => void) | null
  __tapReleaseQueue?: Array<() => void>
  __e2eUnderEvs?: { mousedown: number; click: number }
  __e2eUnderCleanup?: () => void
  __e2eHeldCueEl?: HTMLElement | null
  __e2eExpectedUnderEl?: Element | null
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

test('V2 enrollment, tap snapshot application, Back step, and draft guard in Body and Page layouts', async ({ browser, browserName, cleanup }) => {
  const key = await importV1Key(KEY_BYTES)
  const createdIds: string[] = []
  cleanup.onAfterClose(() => deleteItemIds(createdIds))
  const otherId = `push_tap_other_${Date.now()}`
  const targetId = `push_tap_target_${Date.now()}`
  const isWebKit = browserName === 'webkit' || process.env.E2E_WEBKIT === '1'
  const pageErrors: string[] = []
  const WAIT_TEXT = 'Opening alert item\u2026  Touching or typing cancels'
  const REPLACE_WAIT_TEXT = 'Previous jump cancelled · Opening alert item\u2026  Touch or type to cancel'
  const OFFLINE_LABEL = 'Offline · edits may be unsent'
  await seedAdminKdfProfile()
  // Seed context item ahead of load so it renders above the fold.
  createdIds.push(otherId)
  await firestore().collection('items').doc(otherId).set({
    user: ADMIN.uid, time: Date.now() + 60_000, attr: null, text: '#push_tap_other context item',
  })

  // --- Phase A: Old (Body) layout with hasTouch and marked native shell before load ---
  const ctx1 = cleanup.track(await browser.newContext({ hasTouch: true }))
  if (browserName === 'chromium') await ctx1.grantPermissions(['local-network-access'])
  const page1 = await ctx1.newPage()
  cleanup.addRelease(ctx1, async () => {
    if (page1.isClosed()) return
    await page1.evaluate(() => {
      const w = window as TapTestWin
      w.__tapHoldCheck = false
      while (w.__tapReleaseQueue?.length) w.__tapReleaseQueue.shift()?.()
      w.__tapReleaseCheck?.()
      w.__tapReleaseCheck = null
    })
  })
  let reloading1 = true
  page1.on('pageerror', e => {
    if (isWebKit && reloading1 && WEBKIT_RELOAD_ABORT_RE.test(e.message)) return
    pageErrors.push(`page1: ${e.message}`)
  })
  const markShellRoute = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    const req = route.request()
    const u = new URL(req.url())
    if (req.resourceType() === 'document' && u.pathname === '/' && u.search === '') {
      const res = await route.fetch()
      await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
      return
    }
    await route.fallback()
  }
  await page1.route('**/*', markShellRoute)
  await installFirebaseSpies(page1)
  await installFakePushV2Handler(page1, { nextEnableIndex: 21 })
  await openUnlockedAdminAtRoot(page1)
  await page1.unroute('**/*', markShellRoute)
  reloading1 = false
  const cdp: CDPSession | null = browserName === 'chromium' ? await ctx1.newCDPSession(page1) : null
  await expect.poll(() => page1.evaluate(() => (window as unknown as { _launch_fragment_done?: boolean })._launch_fragment_done), { timeout: 20_000 }).toBe(true)
  await expect.poll(() => page1.evaluate(() => window._server_current), { timeout: 20_000 }).toBe(true)
  // Startup pullTap runs once signInRecovery clears on the successful owner path; empty pull shows no cue
  await expect.poll(() => page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().takeTap), { timeout: 10_000 }).toBe(1)
  await expect(page1.locator('.tap-cue'), 'empty startup pull keeps cue silent').toHaveCount(0)
  expect(
    await page1.evaluate(() => ({
      marked: document.documentElement.hasAttribute('data-mindpage-edges'),
      swipePresent: document.querySelector('.swipe-cue') !== null,
    })),
    'marked native shell mounts swipe-cue envelope in Body layout',
  ).toEqual({ marked: true, swipePresent: true })

  const setOfflineState = async (offline: boolean) => {
    await cleanup.setOffline(ctx1, offline)
    const needSynthetic = await page1.evaluate(wantOff => navigator.onLine === wantOff, offline)
    if (needSynthetic) {
      await page1.evaluate(wantOff => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !wantOff })
        window.dispatchEvent(new Event(wantOff ? 'offline' : 'online'))
      }, offline)
    }
  }

  const waitTwoFrames = (p: Page) => p.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

  const assertSettledMindboxTapFlow = async (opts: {
    page: Page
    layout: 'body' | 'page'
    draft: string
    targetItemId: string
    targetQuery: string
    successTapId: string
    checkServerChecks: boolean
    refusePushTapId?: string
    recallTapId?: string
  }) => {
    const {
      page,
      layout,
      draft,
      targetItemId,
      targetQuery,
      successTapId,
      checkServerChecks,
      refusePushTapId,
      recallTapId,
    } = opts

    expect(
      await page.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      `${layout}: expected scroller layout before settled MindBox case`,
    ).toEqual(layout === 'page' ? ['page', 'page'] : ['body', null])

    const readDraftState = () =>
      page.evaluate(() => {
        const w = window as TapTestWin
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const state = history.state as { editorText?: string; final?: boolean; index?: number; run?: number } | null
        const browserIdx = state?.index ?? -1
        const histIdx = w._history_index ?? -2
        return {
          box: ta.value.replace(/\u200B/g, ''),
          applied: w._mindboxApplied ?? null,
          slot0: w._mindbox_history?.[0] ?? null,
          browser: state?.editorText ?? null,
          final: state?.final,
          recallIdx: w._mindbox_history_index ?? -1,
          idxMatch: browserIdx === histIdx,
          browserIdx,
          histIdx,
          run: typeof state?.run === 'number' ? state.run : -1,
          editorPending: Boolean(w._editor_change_pending),
          debounced: Boolean(w._mindboxDebounced),
          histPending: Boolean(w._history_update_pending),
          popPending: Boolean(w._popstate_scroll_pending),
        }
      })

    const pollSettledDraft = async (label: string, wantIdx?: number, wantRun?: number) => {
      await expect.poll(readDraftState, { message: `${layout}: ${label}`, timeout: 15_000 }).toEqual(
        expect.objectContaining({
          box: draft,
          applied: draft,
          slot0: draft,
          browser: draft,
          final: false,
          recallIdx: 0,
          idxMatch: true,
          editorPending: false,
          debounced: false,
          histPending: false,
          popPending: false,
          ...(wantIdx !== undefined ? { browserIdx: wantIdx, histIdx: wantIdx } : {}),
          ...(wantRun !== undefined ? { run: wantRun } : {}),
        }),
      )
      const snap = await page.evaluate(() => {
        const w = window as TapTestWin
        const state = history.state as { index?: number; run?: number } | null
        const c = w.__pushV2Fake!.counts()
        return {
          idx: w._history_index ?? -1,
          browserIdx: state?.index ?? -1,
          run: typeof state?.run === 'number' ? state.run : -1,
          takes: c.takeTap,
          claims: c.claimTap,
          badReq: c.badReq,
          claimedCount: w.__pushV2Fake!.claimedTapIds().length,
          checks: w.__tapServerChecks ?? 0,
        }
      })
      expect(snap.browserIdx, `${layout}: ${label} browser index equals _history_index`).toBe(snap.idx)
      expect(snap.run, `${layout}: ${label} valid run`).toBeGreaterThan(0)
      return snap
    }

    await ensureMindboxFocused(page)
    await mindbox(page).fill(draft)
    const initial = await pollSettledDraft('settled nonfinal D before tap')

    const cue = page.locator('.tap-cue')
    const cueText = page.locator('.tap-cue .tap-cue-text')

    // Body-only: refuse just the destination history.pushState once and prove D and indices recover intact
    if (refusePushTapId) {
      await page.evaluate(wantTarget => {
        const w = window as TapTestWin & {
          __tapOrigPushState?: typeof history.pushState
          __tapPushRefusals?: number
        }
        const orig = history.pushState.bind(history)
        w.__tapOrigPushState = orig
        w.__tapPushRefusals = 0
        history.pushState = function (data: unknown, unused: string, url?: string | URL | null) {
          const st = data as { editorText?: string } | null
          if (st?.editorText === wantTarget) {
            try {
              w.__tapPushRefusals = (w.__tapPushRefusals ?? 0) + 1
              throw new DOMException('Attempt to use history.pushState() more than 100 times per 10 seconds', 'SecurityError')
            } finally {
              history.pushState = orig
              w.__tapOrigPushState = undefined
            }
          }
          return orig(data, unused, url)
        }
      }, targetQuery)
      try {
        await page.evaluate(([tid, itemId]) => {
          ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
        }, [refusePushTapId, targetItemId] as const)
        await expect(cueText, `${layout}: refused destination push shows interruption notice`).toHaveText('Alert jump interrupted', { timeout: 15_000 })
      } finally {
        await page.evaluate(() => {
          const w = window as TapTestWin & { __tapOrigPushState?: typeof history.pushState }
          if (w.__tapOrigPushState) {
            history.pushState = w.__tapOrigPushState
            w.__tapOrigPushState = undefined
          }
        })
      }
      const afterRefuse = await pollSettledDraft('recovered D after refused destination push', initial.idx, initial.run)
      const refuseCounts = await page.evaluate(
        ([tid, prevClaimedCount]) => {
          const w = window as TapTestWin & { __tapPushRefusals?: number }
          return {
            refusals: w.__tapPushRefusals ?? 0,
            newClaims: w.__pushV2Fake!.claimedTapIds().slice(prevClaimedCount),
            targetSelected: document.querySelector(`.column:not(.hidden) .container.target[data-item-id="${tid}"]`) !== null,
          }
        },
        [targetItemId, initial.claimedCount] as const,
      )
      expect(refuseCounts.refusals, `${layout}: exactly one destination push refusal`).toBe(1)
      expect(afterRefuse.takes - initial.takes, `${layout}: one take on refused push`).toBe(1)
      expect(afterRefuse.claims - initial.claims, `${layout}: one claim on refused push`).toBe(1)
      expect(refuseCounts.newClaims, `${layout}: matching claim id on refused push`).toEqual([refusePushTapId])
      expect(afterRefuse.badReq - initial.badReq, `${layout}: zero bad requests on refused push`).toBe(0)
      if (checkServerChecks) {
        expect(afterRefuse.checks - initial.checks, `${layout}: one server check on refused push`).toBe(1)
      }
      expect(refuseCounts.targetSelected, `${layout}: alert target not selected after refused push`).toBe(false)

      // Refocus MindBox before the fresh success tap
      await page.evaluate(() => {
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        ta.focus({ preventScroll: true })
      })
      expect(await page.evaluate(() => document.activeElement?.id ?? ''), `${layout}: MindBox refocused after refusal`).toBe('textarea-mindbox')
    }

    // Fresh tap succeeds over settled nonfinal D, pushing one final step
    const beforeSuccess = await pollSettledDraft('settled D before success tap', initial.idx, initial.run)
    await page.evaluate(([tid, itemId]) => {
      ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
    }, [successTapId, targetItemId] as const)
    await expect.poll(
      () =>
        page.evaluate(
          ([prevTakes, prevClaims, prevBad, prevClaimedCount, prevChecks, wantChecks]) => {
            const w = window as TapTestWin
            const c = w.__pushV2Fake!.counts()
            const state = history.state as { editorText?: string; final?: boolean; index?: number; run?: number } | null
            return {
              takeDelta: c.takeTap - prevTakes,
              claimDelta: c.claimTap - prevClaims,
              badReqDelta: c.badReq - prevBad,
              newClaims: w.__pushV2Fake!.claimedTapIds().slice(prevClaimedCount),
              checkDelta: wantChecks ? (w.__tapServerChecks ?? 0) - prevChecks : 1,
              applied: w._mindboxApplied ?? null,
              browser: state?.editorText ?? null,
              final: state?.final,
              browserIdx: state?.index ?? -1,
              histIdx: w._history_index ?? -2,
              run: typeof state?.run === 'number' ? state.run : -1,
              editorPending: Boolean(w._editor_change_pending),
              debounced: Boolean(w._mindboxDebounced),
              histPending: Boolean(w._history_update_pending),
              popPending: Boolean(w._popstate_scroll_pending),
            }
          },
          [
            beforeSuccess.takes,
            beforeSuccess.claims,
            beforeSuccess.badReq,
            beforeSuccess.claimedCount,
            beforeSuccess.checks,
            checkServerChecks,
          ] as const,
        ),
      { message: `${layout}: tap opens target over settled nonfinal D`, timeout: 20_000 },
    ).toEqual({
      takeDelta: 1,
      claimDelta: 1,
      badReqDelta: 0,
      newClaims: [successTapId],
      checkDelta: 1,
      applied: targetQuery,
      browser: targetQuery,
      final: true,
      browserIdx: beforeSuccess.idx + 1,
      histIdx: beforeSuccess.idx + 1,
      run: beforeSuccess.run,
      editorPending: false,
      debounced: false,
      histPending: false,
      popPending: false,
    })
    await expect(
      page.locator(`.column:not(.hidden) .container.target[data-item-id="${targetItemId}"]`),
      `${layout}: target item selected after tap over settled D`,
    ).toBeVisible({ timeout: 15_000 })
    await expect(cue, `${layout}: cue cleared on selection over settled D`).toHaveCount(0, { timeout: 5_000 })

    // One real Back restores exact D, run, index, recall index 0, and nonfinal state
    await page.goBack()
    await pollSettledDraft('real Back restores exact D, run, index and nonfinal state', beforeSuccess.idx, beforeSuccess.run)

    // Body-only: recall real previous submission R ('/_push on') over D, scroll away, Ctrl+Alt+Up -> final R at recall index 1 -> tap cancels -> Ctrl+Down retrieves D without revival -> clear
    if (recallTapId) {
      const recalledText = '/_push on'
      expect(
        await page.evaluate(() => {
          const w = window as TapTestWin
          return [w._mindbox_history?.[0], w._mindbox_history?.[1], w._mindbox_history_index]
        }),
        `${layout}: slot 0 holds D and slot 1 holds earlier /_push on`,
      ).toEqual([draft, recalledText, 0])

      await page.evaluate(() => {
        const w = window as TapTestWin
        w._scroll_to?.(w._page_top?.() ?? 0)
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(0, 0)
      })
      await expect.poll(
        () =>
          page.evaluate(() => {
            const w = window as TapTestWin
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            const top = w._page_top?.() ?? 0
            const curTop = w._scroller?.().scrollTop ?? -1
            return [
              Math.abs(curTop - top) <= 2,
              document.activeElement?.id ?? '',
              ta.selectionStart,
              ta.selectionEnd,
              Boolean(w._history_update_pending),
            ]
          }),
        { timeout: 10_000 },
      ).toEqual([true, 'textarea-mindbox', 0, 0, false])

      await page.keyboard.press('Control+ArrowUp')
      await expect.poll(
        () =>
          page.evaluate(() => {
            const w = window as TapTestWin
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            const state = history.state as { editorText?: string; final?: boolean } | null
            return [
              ta.value.replace(/\u200B/g, ''),
              w._mindboxApplied ?? null,
              w._mindbox_history_index ?? -1,
              w._mindbox_history?.[0] ?? null,
              state?.editorText ?? null,
              state?.final,
              Boolean(w._editor_change_pending),
              Boolean(w._mindboxDebounced),
              Boolean(w._history_update_pending),
            ]
          }),
        { message: `${layout}: Ctrl+Up recalls real previous submission R over D`, timeout: 10_000 },
      ).toEqual([recalledText, recalledText, 1, draft, recalledText, false, false, false, false])

      const idxBeforeFinal = await page.evaluate(() => (window as TapTestWin)._history_index ?? -1)
      const scrollAway = await page.evaluate(() => {
        const w = window as TapTestWin
        const sc = w._scroller!()
        const top = w._page_top!()
        const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight)
        const target = maxScroll >= top + 80 ? top + 80 : 0
        w._scroll_to!(target)
        return { top, target }
      })
      expect(Math.abs(scrollAway.target - scrollAway.top), `${layout}: scrolled away from header`).toBeGreaterThan(20)
      await expect.poll(
        () =>
          page.evaluate(top => {
            const w = window as TapTestWin
            return Math.abs((w._scroller?.().scrollTop ?? top) - top) > 20
          }, scrollAway.top),
        { timeout: 10_000 },
      ).toBe(true)

      await page.keyboard.press('Control+Alt+ArrowUp')
      await expect.poll(
        () =>
          page.evaluate(() => {
            const w = window as TapTestWin
            const state = history.state as { editorText?: string; final?: boolean; index?: number } | null
            const top = w._page_top?.() ?? 0
            const curTop = w._scroller?.().scrollTop ?? -1
            return [
              w._history_index ?? -1,
              state?.index ?? -2,
              state?.editorText ?? null,
              state?.final,
              w._mindbox_history_index ?? -1,
              w._mindbox_history?.[0] ?? null,
              Math.abs(curTop - top) <= 2,
              Boolean(w._editor_change_pending),
              Boolean(w._mindboxDebounced),
              Boolean(w._history_update_pending),
              Boolean(w._popstate_scroll_pending),
            ]
          }),
        { message: `${layout}: Ctrl+Alt+Up pushes final R at recall index 1`, timeout: 10_000 },
      ).toEqual([
        idxBeforeFinal + 1,
        idxBeforeFinal + 1,
        recalledText,
        true,
        1,
        draft,
        true,
        false,
        false,
        false,
        false,
      ])

      await page.evaluate(() => {
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(2, 6)
      })
      const recallBase = await page.evaluate(() => {
        const w = window as TapTestWin
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const c = w.__pushV2Fake!.counts()
        return {
          takes: c.takeTap,
          claims: c.claimTap,
          badReq: c.badReq,
          checks: w.__tapServerChecks ?? 0,
          idx: w._history_index ?? -1,
          activeId: document.activeElement?.id ?? '',
          selStart: ta.selectionStart,
          selEnd: ta.selectionEnd,
          text: ta.value.replace(/\u200B/g, ''),
          applied: w._mindboxApplied ?? null,
          recallIdx: w._mindbox_history_index ?? -1,
        }
      })
      expect(
        [recallBase.activeId, recallBase.selStart, recallBase.selEnd, recallBase.text, recallBase.applied, recallBase.recallIdx],
        `${layout}: recall focus/range baseline on final R`,
      ).toEqual(['textarea-mindbox', 2, 6, recalledText, recalledText, 1])

      await page.evaluate(([tid, itemId]) => {
        ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
      }, [recallTapId, targetItemId] as const)
      await expect.poll(
        () => page.evaluate(prev => (window as TapTestWin).__pushV2Fake!.counts().takeTap - prev, recallBase.takes),
        { timeout: 10_000 },
      ).toBe(1)

      await expect(cueText, `${layout}: active recall on final R cancels tap`).toBeVisible({ timeout: 5_000 })
      await expect(cueText, `${layout}: active recall cancellation wording`).toHaveText('Alert jump cancelled · To keep MindBox text')
      await expect(cue).toHaveAttribute('role', 'status')
      await expect(cue).toHaveAttribute('aria-live', 'polite')
      await expect(cue).toHaveAttribute('aria-atomic', 'true')
      await waitTwoFrames(page)

      const afterRecall = await page.evaluate(tid => {
        const w = window as TapTestWin
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const c = w.__pushV2Fake!.counts()
        return {
          checks: w.__tapServerChecks ?? 0,
          claims: c.claimTap,
          badReq: c.badReq,
          targetSelected: document.querySelector(`.column:not(.hidden) .container.target[data-item-id="${tid}"]`) !== null,
          activeId: document.activeElement?.id ?? '',
          selStart: ta.selectionStart,
          selEnd: ta.selectionEnd,
          text: ta.value.replace(/\u200B/g, ''),
          applied: w._mindboxApplied ?? null,
          recallIdx: w._mindbox_history_index ?? -1,
          idx: w._history_index ?? -1,
        }
      }, targetItemId)
      expect(afterRecall.checks, `${layout}: zero server checks on recall cancellation`).toBe(recallBase.checks)
      expect(
        [
          afterRecall.claims,
          afterRecall.badReq,
          afterRecall.targetSelected,
          afterRecall.activeId,
          afterRecall.selStart,
          afterRecall.selEnd,
          afterRecall.text,
          afterRecall.applied,
          afterRecall.recallIdx,
          afterRecall.idx,
        ],
        `${layout}: recall cancellation leaves claim, badReq, target, focus, range, text, applied, recallIdx and index untouched`,
      ).toEqual([
        recallBase.claims,
        recallBase.badReq,
        false,
        'textarea-mindbox',
        2,
        6,
        recalledText,
        recalledText,
        1,
        recallBase.idx,
      ])

      // At header with caret at end, Ctrl+Down retrieves D at recall index 0 without reviving the cancelled tap
      await page.evaluate(() => {
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(ta.value.length, ta.value.length)
      })
      await page.keyboard.press('Control+ArrowDown')
      await expect.poll(
        () =>
          page.evaluate(() => {
            const w = window as TapTestWin
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            const state = history.state as { editorText?: string } | null
            return [
              ta.value.replace(/\u200B/g, ''),
              w._mindboxApplied ?? null,
              w._mindbox_history?.[0] ?? null,
              w._mindbox_history_index ?? -1,
              state?.editorText ?? null,
              Boolean(w._editor_change_pending),
              Boolean(w._mindboxDebounced),
              Boolean(w._history_update_pending),
            ]
          }),
        { message: `${layout}: Ctrl+Down retrieves exact D at slot 0`, timeout: 10_000 },
      ).toEqual([draft, draft, draft, 0, draft, false, false, false])
      await waitTwoFrames(page)
      const afterNext = await page.evaluate(tid => {
        const w = window as TapTestWin
        const c = w.__pushV2Fake!.counts()
        return {
          checks: w.__tapServerChecks ?? 0,
          claims: c.claimTap,
          badReq: c.badReq,
          targetSelected: document.querySelector(`.column:not(.hidden) .container.target[data-item-id="${tid}"]`) !== null,
        }
      }, targetItemId)
      expect(
        [afterNext.checks, afterNext.claims, afterNext.badReq, afterNext.targetSelected],
        `${layout}: retrieving D via Ctrl+Down never revives cancelled tap`,
      ).toEqual([recallBase.checks, recallBase.claims, recallBase.badReq, false])

      // Clear MindBox before the dialog step and let the single Body cancellation notice expire
      await page.evaluate(() => (window as TapTestWin)._mindbox_clear?.())
      await expect.poll(
        () =>
          page.evaluate(() => {
            const w = window as TapTestWin
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            return [
              ta.value.replace(/\u200B/g, ''),
              w._mindboxApplied ?? null,
              Boolean(w._editor_change_pending),
              Boolean(w._mindboxDebounced),
              Boolean(w._history_update_pending),
            ]
          }),
        { timeout: 10_000 },
      ).toEqual(['', '', false, false, false])
      await expect(cue, `${layout}: recall cancellation expires after 3 visible seconds`).toHaveCount(0, { timeout: 6_000 })
    }
  }

  const resetUnderEvents = () =>
    page1.evaluate(() => {
      const w = window as TapTestWin
      w.__e2eUnderCleanup?.()
      const rec = { mousedown: 0, click: 0 }
      const outsideRows = (t: EventTarget | null) => {
        const el = t instanceof Element ? t : null
        return !el?.closest('.tap-cue, .sync-sign')
      }
      const onMd = (e: Event) => { if (outsideRows(e.target)) rec.mousedown++ }
      const onCk = (e: Event) => { if (outsideRows(e.target)) rec.click++ }
      window.addEventListener('mousedown', onMd, { capture: true })
      window.addEventListener('click', onCk, { capture: true })
      w.__e2eUnderEvs = rec
      w.__e2eUnderCleanup = () => {
        window.removeEventListener('mousedown', onMd, { capture: true })
        window.removeEventListener('click', onCk, { capture: true })
      }
    })

  const readUnderEvents = () =>
    page1.evaluate(() => {
      const w = window as TapTestWin
      w.__e2eUnderCleanup?.()
      w.__e2eUnderCleanup = undefined
      return w.__e2eUnderEvs ?? { mousedown: -1, click: -1 }
    })

  const focusSettledOther = async () => {
    await page1.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(0, 5)
    })
    await expect.poll(() => page1.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      return [document.activeElement?.id ?? '', ta.value.replace(/\u200B/g, ''), ta.selectionStart, ta.selectionEnd]
    }), { timeout: 10_000 }).toEqual(['textarea-mindbox', '#push_tap_other', 0, 5])
  }

  const readFocusSnap = () =>
    page1.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      return {
        activeId: document.activeElement?.id ?? '',
        value: ta.value.replace(/\u200B/g, ''),
        selStart: ta.selectionStart,
        selEnd: ta.selectionEnd,
      }
    })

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

  // Wrap real window._server_check to count calls and optionally hold delivery of a real check's result
  await page1.evaluate(() => {
    const w = window as TapTestWin
    w.__tapServerChecks = 0
    w.__tapHoldCheck = false
    w.__tapCheckEntered = false
    w.__tapRealCheckSettled = false
    w.__tapRealCheckValue = null
    w.__tapCheckResolved = 0
    w.__tapLastCheckResult = null
    w.__tapReleaseCheck = null
    w.__tapReleaseQueue = []
    const orig = w._server_check!
    w._server_check = () => {
      w.__tapServerChecks = (w.__tapServerChecks ?? 0) + 1
      const realPromise = orig()
      if (!w.__tapHoldCheck) {
        return realPromise.then(ok => {
          w.__tapCheckResolved = (w.__tapCheckResolved ?? 0) + 1
          w.__tapLastCheckResult = ok
          return ok
        })
      }
      w.__tapCheckEntered = true
      w.__tapRealCheckSettled = false
      w.__tapRealCheckValue = null
      void realPromise.then(
        ok => { w.__tapRealCheckSettled = true; w.__tapRealCheckValue = ok },
        () => { w.__tapRealCheckSettled = true; w.__tapRealCheckValue = false },
      )
      const gate = new Promise<void>(resolve => {
        const release = () => resolve()
        w.__tapReleaseCheck = release
        ;(w.__tapReleaseQueue ??= []).push(release)
      })
      return Promise.all([realPromise, gate]).then(([ok]) => {
        w.__tapCheckResolved = (w.__tapCheckResolved ?? 0) + 1
        w.__tapLastCheckResult = ok
        return ok
      })
    }
  })

  const armAndHoldPresentTap = async (tapId: string) => {
    const snapBefore = await page1.evaluate(() => {
      const w = window as TapTestWin
      w.__tapHoldCheck = true
      w.__tapCheckEntered = false
      w.__tapRealCheckSettled = false
      w.__tapRealCheckValue = null
      return {
        claims: w.__pushV2Fake!.counts().claimTap,
        resolved: w.__tapCheckResolved ?? 0,
        hist: w._history_index ?? 0,
        q: w._mindboxApplied ?? '',
      }
    })
    await page1.evaluate(([tid, itemId]) => {
      ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
    }, [tapId, targetId] as const)
    await expect.poll(() => page1.evaluate(() => {
      const w = window as TapTestWin
      return [Boolean(w.__tapCheckEntered), Boolean(w.__tapRealCheckSettled), w.__tapRealCheckValue]
    }), { timeout: 15_000 }).toEqual([true, true, true])
    return snapBefore
  }

  const releaseOldestHeldCheck = async (expectedResolvedAfter: number) => {
    await page1.evaluate(() => {
      const w = window as TapTestWin
      w.__tapReleaseQueue?.shift()?.()
    })
    await expect.poll(() => page1.evaluate(() => (window as TapTestWin).__tapCheckResolved ?? 0), { timeout: 10_000 }).toBe(expectedResolvedAfter)
  }

  const releaseHeldCheckOnline = async (snapBefore: { claims: number; resolved: number; hist: number; q: string }) => {
    await expect.poll(() => page1.evaluate(() => window._server_current), { timeout: 20_000 }).toBe(true)
    await page1.evaluate(() => {
      const w = window as TapTestWin
      w.__tapHoldCheck = false
      const fn = w.__tapReleaseQueue?.shift() ?? w.__tapReleaseCheck
      w.__tapReleaseCheck = null
      fn?.()
    })
    await expect.poll(() => page1.evaluate(() => {
      const w = window as TapTestWin
      return [w.__tapCheckResolved ?? 0, w.__tapLastCheckResult, window._server_current]
    }), { timeout: 15_000 }).toEqual([snapBefore.resolved + 1, true, true])
    await waitTwoFrames(page1)
    expect(await page1.evaluate(() => {
      const w = window as TapTestWin
      return [w.__pushV2Fake!.counts().claimTap, w._history_index ?? 0, w._mindboxApplied ?? '']
    }), 'held positive check settling after cancellation makes no extra claim or history change').toEqual([
      snapBefore.claims,
      snapBefore.hist,
      snapBefore.q,
    ])
  }

  // Queue tap for an item NOT YET in the account (outside current search), assert waiting cue before write, then write it via Admin SDK
  const tapId1 = makeSentinelId(31)
  const takesBeforeTap1 = await page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().takeTap)
  await page1.evaluate(([tid, itemId]) => {
    ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
  }, [tapId1, targetId] as const)
  await expect.poll(() => page1.evaluate(prev => [
    (window as TapTestWin).__pushV2Fake!.counts().takeTap - prev,
    (window as TapTestWin).__tapServerChecks ?? 0,
    (window as TapTestWin).__pushV2Fake!.counts().claimTap,
  ], takesBeforeTap1), { timeout: 15_000 }).toEqual([1, 1, 0])

  const cue1 = page1.locator('.tap-cue')
  const cueText1 = page1.locator('.tap-cue .tap-cue-text')
  await expect(cue1, 'waiting cue visible before missing item arrives').toBeVisible({ timeout: 5_000 })
  await expect(cueText1, 'waiting words visible before missing item arrives').toBeVisible({ timeout: 5_000 })
  await expect(cueText1).toHaveText(WAIT_TEXT)
  await expect(cue1).toHaveAttribute('role', 'status')
  await expect(cue1).toHaveAttribute('aria-live', 'polite')
  await expect(cue1).toHaveAttribute('aria-atomic', 'true')
  expect(await page1.evaluate(() => (window as TapTestWin).__pushIdle?.()), '__pushIdle omits live tap wait').toBe(true)

  createdIds.push(targetId)
  await firestore().collection('items').doc(targetId).set({
    user: ADMIN.uid, time: Date.now(), attr: null, text: '#push_tap_body_target arrived via snapshot',
  })
  await expect.poll(() => page1.evaluate(() => {
    const w = window as TapTestWin
    return [w._mindboxApplied, w._history_index, w.__pushV2Fake!.claimedTapIds(), w.__tapServerChecks ?? 0]
  }), { timeout: 20_000 }).toEqual(['#push_tap_body_target', beforeBody.idx + 1, [tapId1], 1])
  await expect(page1.locator(`.column:not(.hidden) .container.target[data-item-id="${targetId}"]`)).toBeVisible({ timeout: 15_000 })
  await expect(cue1, 'cue clears on selection').toHaveCount(0, { timeout: 5_000 })

  // One Back step returns to the prior view (#push_tap_other) in Body layout
  await page1.goBack()
  await expect.poll(() => page1.evaluate(() => {
    const w = window as TapTestWin
    return [w._history_index, w._mindboxApplied, w._popstate_scroll_pending, w._history_update_pending]
  }), { timeout: 15_000 }).toEqual([beforeBody.idx, beforeBody.q, false, false])

  // Settled nonfinal MindBox text in Body layout (page layout off): refused destination push recovers D; fresh tap opens target; Back restores exact D; active recall on final R cancels tap and Ctrl+Down retrieves D
  await assertSettledMindboxTapFlow({
    page: page1,
    layout: 'body',
    draft: 'Body Mixed Draft ',
    targetItemId: targetId,
    targetQuery: '#push_tap_body_target',
    refusePushTapId: makeSentinelId(51),
    successTapId: makeSentinelId(52),
    recallTapId: makeSentinelId(53),
    checkServerChecks: true,
  })

  // Re-establish #push_tap_other settled before dialog and row-press checks
  await expect(async () => {
    if (!(await otherIdxBtn.isVisible())) {
      const showToggle = page1.locator('.toggle.show').first()
      if (await showToggle.isVisible()) await showToggle.click()
    }
    await expect(otherIdxBtn).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  await otherIdxBtn.click()
  await expect.poll(() => page1.evaluate(() => {
    const w = window as TapTestWin
    return [w._mindboxApplied, w._editor_change_pending, w._history_update_pending]
  }), { timeout: 15_000 }).toEqual(['#push_tap_other', false, false])

  const expectOfflineSignVisible = async (msg: string) => {
    await expect(page1.locator('.sync-sign.warn'), msg).toBeVisible({ timeout: 5_000 })
    await expect(page1.locator('.sync-sign .sync-sign-label'), `${msg} (Offline label)`).toHaveText(OFFLINE_LABEL)
  }

  // Still-open tall ordinary dialog with Offline sync present:
  // narrow 210x400 forces dialog cancellation text to wrap; probe real sync dismiss button center BEFORE queuing tap
  // to prove the modal layer covers sync; verify wrapped height clearance & hit-test on first action; recheck claims/query/history online
  await page1.setViewportSize({ width: 210, height: 400 })
  await setOfflineState(true)
  await expectOfflineSignVisible('Offline sign present before opening dialog')
  const claimsBeforeDialog = await page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().claimTap)
  const histBeforeDialog = await page1.evaluate(() => (window as TapTestWin)._history_index ?? 0)
  await page1.evaluate(() => {
    const w = window as TapTestWin
    void w._modal?.(
      '<button type="button" id="e2e-tall-first-btn">First dialog action</button><div style="height: 900px">Tall modal panel</div>',
      { confirm: 'Close' },
    )
  })
  await expect(page1.locator('.background.visible')).toBeVisible({ timeout: 5_000 })
  await expect(page1.locator('#e2e-tall-first-btn')).toBeVisible({ timeout: 5_000 })
  // Probe the actual sync dismiss button center while dialog is open BEFORE queuing any tap
  const preTapDialog = await page1.evaluate(() => {
    const sync = document.querySelector<HTMLElement>('.sync-sign')!
    const syncBtn = document.querySelector<HTMLElement>('.sync-sign-dismiss')!
    const bR = syncBtn.getBoundingClientRect()
    const hit = document.elementFromPoint(Math.round(bR.left + bR.width / 2), Math.round(bR.top + bR.height / 2))
    return {
      syncDisplay: getComputedStyle(sync).display,
      btnWidth: bR.width,
      btnHeight: bR.height,
      hitInModalLayer: !!hit?.closest('.background.visible'),
      hitInSyncSign: !!hit?.closest('.sync-sign'),
    }
  })
  expect(preTapDialog.syncDisplay, 'sync sign stays mounted behind open modal (not display:none)').not.toBe('none')
  expect(preTapDialog.btnWidth, 'sync dismiss button retains nonzero width behind modal').toBeGreaterThan(0)
  expect(preTapDialog.btnHeight, 'sync dismiss button retains nonzero height behind modal').toBeGreaterThan(0)
  expect(preTapDialog.hitInModalLayer, 'sync dismiss button center hits modal layer before tap arrives').toBe(true)
  expect(preTapDialog.hitInSyncSign, 'sync dismiss button is unreachable through modal backdrop').toBe(false)

  const takesBeforeDialog = await page1.evaluate(() => (window as TapTestWin).__pushV2Fake!.counts().takeTap)
  await page1.evaluate(([tid, itemId]) => {
    ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
  }, [makeSentinelId(33), targetId] as const)
  await expect.poll(() => page1.evaluate(prev => (window as TapTestWin).__pushV2Fake!.counts().takeTap - prev, takesBeforeDialog), { timeout: 10_000 }).toBe(1)
  await expect(cueText1, 'dialog cancellation shows while dialog is open').toBeVisible({ timeout: 5_000 })
  await expect(cueText1).toHaveText('Alert jump cancelled · Dialog was open')
  await expect.poll(() => page1.evaluate(() => {
    const cue = document.querySelector<HTMLElement>('.tap-cue')
    const btn = document.querySelector<HTMLElement>('#e2e-tall-first-btn')
    if (!cue || !btn) return false
    return btn.getBoundingClientRect().top >= cue.getBoundingClientRect().bottom - 0.5
  }), { timeout: 5_000 }).toBe(true)
  const dialogGeom = await page1.evaluate(() => {
    const cue = document.querySelector<HTMLElement>('.tap-cue')!
    const txt = document.querySelector<HTMLElement>('.tap-cue-text')!
    const sync = document.querySelector<HTMLElement>('.sync-sign')!
    const syncBtn = document.querySelector<HTMLElement>('.sync-sign-dismiss')!
    const btn = document.querySelector<HTMLElement>('#e2e-tall-first-btn')!
    const cueR = cue.getBoundingClientRect()
    const syncBtnR = syncBtn.getBoundingClientRect()
    const btnR = btn.getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(txt)
    const stripHit = document.elementFromPoint(Math.round(cueR.left + cueR.width / 2), Math.round(cueR.top + cueR.height / 2))
    const actionHit = document.elementFromPoint(Math.round(btnR.left + btnR.width / 2), Math.round(btnR.top + btnR.height / 2))
    return {
      syncDisplay: getComputedStyle(sync).display,
      syncBtnWidth: syncBtnR.width,
      syncBtnHeight: syncBtnR.height,
      cueTop: cueR.top,
      cueHeight: cueR.height,
      cueBottom: cueR.bottom,
      textRects: range.getClientRects().length,
      textNoOverflow: txt.scrollWidth <= txt.clientWidth + 1,
      btnTop: btnR.top,
      stripIsCue: stripHit === cue,
      actionIsBtn: actionHit === btn,
    }
  })
  expect(dialogGeom.syncDisplay, 'sync sign stays mounted behind modal with cue visible').not.toBe('none')
  expect(dialogGeom.syncBtnWidth, 'sync button keeps nonzero width behind modal').toBeGreaterThan(0)
  expect(dialogGeom.syncBtnHeight, 'sync button keeps nonzero height behind modal').toBeGreaterThan(0)
  expect(dialogGeom.cueTop, 'cue sits at top over modal').toBeLessThanOrEqual(1)
  expect(dialogGeom.textRects, 'dialog cancellation text actually wraps at 210 px').toBeGreaterThan(1)
  expect(dialogGeom.cueHeight, 'wrapped dialog cue grows past single-line 28 px').toBeGreaterThan(32)
  expect(dialogGeom.textNoOverflow, 'wrapped dialog cue text does not overflow horizontally').toBe(true)
  expect(dialogGeom.btnTop, 'tall modal first action clears wrapped dialog cue height').toBeGreaterThanOrEqual(dialogGeom.cueBottom - 0.5)
  expect(dialogGeom.stripIsCue, 'top strip hits tap-cue over modal').toBe(true)
  expect(dialogGeom.actionIsBtn, 'tall modal first action is directly hit-testable').toBe(true)
  await page1.evaluate(() => void (window as TapTestWin)._modal_close?.())
  await expect(page1.locator('.background.visible')).toHaveCount(0, { timeout: 5_000 })
  await expectOfflineSignVisible('sync sign remains visible after closing dialog')
  await waitTwoFrames(page1)
  expect(await page1.evaluate(() => {
    const w = window as TapTestWin
    return [w.__pushV2Fake!.counts().claimTap, w._mindboxApplied ?? '', w._history_index ?? 0]
  }), 'closing dialog offline does not revive jump').toEqual([claimsBeforeDialog, '#push_tap_other', histBeforeDialog])
  await setOfflineState(false)
  await expect(page1.locator('.sync-sign')).toHaveCount(0, { timeout: 10_000 })
  await expect.poll(() => page1.evaluate(() => window._server_current), { timeout: 20_000 }).toBe(true)
  await waitTwoFrames(page1)
  expect(await page1.evaluate(() => {
    const w = window as TapTestWin
    return [w.__pushV2Fake!.counts().claimTap, w._mindboxApplied ?? '', w._history_index ?? 0]
  }), 'restoring online with current view after closing dialog still does not revive jump').toEqual([
    claimsBeforeDialog,
    '#push_tap_other',
    histBeforeDialog,
  ])
  await expect(cue1).toHaveCount(0, { timeout: 6_000 })

  // --- Separate trusted presses on each row (held real check first, then independent Offline sign) ---
  // Attempt 1: narrow 240x400 for real text wrapping, real top safe-area inset check on Chromium, swipe clearance, and real touch press on alert row
  await page1.setViewportSize({ width: 240, height: 400 })
  await focusSettledOther()
  const beforePressCue = await armAndHoldPresentTap(makeSentinelId(34))
  await setOfflineState(true)
  await expectOfflineSignVisible('Offline sync row shown independently')
  await expect(cueText1, 'alert waiting row shown below sync row').toBeVisible({ timeout: 5_000 })
  await expect(cueText1).toHaveText(WAIT_TEXT)
  expect(await page1.evaluate(() => (window as TapTestWin).__pushIdle?.()), '__pushIdle remains true during held tap check').toBe(true)

  const measureSafeInset = () =>
    page1.evaluate(() => {
      const probe = document.createElement('div')
      probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px)'
      document.body.appendChild(probe)
      const top = Math.round(parseFloat(getComputedStyle(probe).paddingTop))
      probe.remove()
      return top
    })

  if (cdp) {
    const REAL_INSET = 47
    try {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: REAL_INSET, left: 0, right: 0, bottom: 0 },
      })
      await expect.poll(measureSafeInset, { timeout: 10_000 }).toBe(REAL_INSET)
      await expect.poll(() => page1.evaluate(() => {
        const sync = document.querySelector<HTMLElement>('.sync-sign')
        const cue = document.querySelector<HTMLElement>('.tap-cue')
        const swipe = document.querySelector<HTMLElement>('.swipe-cue')
        if (!sync || !cue || !swipe) return false
        return swipe.getBoundingClientRect().top >= cue.getBoundingClientRect().bottom + 7
      }), { timeout: 5_000 }).toBe(true)
      const insetGeom = await page1.evaluate(() => {
        const sync = document.querySelector<HTMLElement>('.sync-sign')!
        const cue = document.querySelector<HTMLElement>('.tap-cue')!
        const swipe = document.querySelector<HTMLElement>('.swipe-cue')!
        const sR = sync.getBoundingClientRect()
        const cR = cue.getBoundingClientRect()
        const swR = swipe.getBoundingClientRect()
        return {
          syncTop: sR.top,
          syncPadTop: parseFloat(getComputedStyle(sync).paddingTop),
          syncBottom: sR.bottom,
          cueTop: cR.top,
          cuePadTop: parseFloat(getComputedStyle(cue).paddingTop),
          cueBottom: cR.bottom,
          swipeTop: swR.top,
        }
      })
      expect(insetGeom.syncTop, 'first row starts at viewport top under real inset').toBeLessThanOrEqual(1)
      expect(Math.abs(insetGeom.syncPadTop - (REAL_INSET + 6)), 'first row takes safe-area inset once').toBeLessThanOrEqual(1)
      expect(Math.abs(insetGeom.cuePadTop - 6), 'second row does not double-count safe-area inset').toBeLessThanOrEqual(1)
      expect(Math.abs(insetGeom.cueTop - insetGeom.syncBottom), 'second row sits flush below first row under real inset').toBeLessThanOrEqual(1.5)
      expect(insetGeom.swipeTop, 'swipe cue clears combined top rows under real inset').toBeGreaterThanOrEqual(insetGeom.cueBottom + 7)
    } finally {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: 0, left: 0, right: 0, bottom: 0 },
      })
      await expect.poll(measureSafeInset, { timeout: 10_000 }).toBe(0)
    }
  }

  await expect.poll(() => page1.evaluate(() => {
    const sync = document.querySelector<HTMLElement>('.sync-sign')
    const cue = document.querySelector<HTMLElement>('.tap-cue')
    const swipe = document.querySelector<HTMLElement>('.swipe-cue')
    if (!sync || !cue || !swipe) return false
    return swipe.getBoundingClientRect().top >= cue.getBoundingClientRect().bottom + 7
  }), { timeout: 5_000 }).toBe(true)
  const stackedGeom = await page1.evaluate(() => {
    const sync = document.querySelector<HTMLElement>('.sync-sign')!
    const cue = document.querySelector<HTMLElement>('.tap-cue')!
    const txt = document.querySelector<HTMLElement>('.tap-cue-text')!
    const swipe = document.querySelector<HTMLElement>('.swipe-cue')!
    const sR = sync.getBoundingClientRect()
    const cR = cue.getBoundingClientRect()
    const swR = swipe.getBoundingClientRect()
    return {
      syncTop: sR.top,
      syncBottom: sR.bottom,
      cueTop: cR.top,
      cueHeight: cR.height,
      cueBottom: cR.bottom,
      cueMidX: Math.round(cR.left + cR.width / 2),
      cueMidY: Math.round(cR.top + cR.height / 2),
      textRects: (() => {
        const range = document.createRange()
        range.selectNodeContents(txt)
        return range.getClientRects().length
      })(),
      textNoOverflow: txt.scrollWidth <= txt.clientWidth + 1,
      swipeTop: swR.top,
      cueHitIsSelf: document.elementFromPoint(Math.round(cR.left + cR.width / 2), Math.round(cR.top + cR.height / 2)) === cue,
    }
  })
  expect(stackedGeom.syncTop, 'sync row sits at top inset once').toBeLessThanOrEqual(1)
  expect(Math.abs(stackedGeom.cueTop - stackedGeom.syncBottom), 'alert row sits directly below sync row with no double inset').toBeLessThanOrEqual(1.5)
  expect(stackedGeom.textRects, 'waiting alert words wrap across lines at 240 px').toBeGreaterThan(1)
  expect(stackedGeom.cueHeight, 'wrapped alert row grows past single-line 28 px').toBeGreaterThan(32)
  expect(stackedGeom.textNoOverflow, 'wrapped alert text does not overflow horizontally').toBe(true)
  expect(stackedGeom.swipeTop, 'swipe cue clears combined wrapped top rows on short 400 px viewport').toBeGreaterThanOrEqual(stackedGeom.cueBottom + 7)
  expect(stackedGeom.cueHitIsSelf, 'stable .tap-cue receives hit directly over its text').toBe(true)

  await resetUnderEvents()
  if (cdp) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: stackedGeom.cueMidX, y: stackedGeom.cueMidY, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
    })
    await expect(cueText1, 'press down on alert row cancels live jump before lift').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
    await expectOfflineSignVisible('sync row stays up while alert row is pressed')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } else {
    await page1.touchscreen.tap(stackedGeom.cueMidX, stackedGeom.cueMidY)
    await expect(cueText1, 'tap on alert row cancels live jump').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
  }
  await waitTwoFrames(page1)
  expect(await readUnderEvents(), 'press on alert row leaks no underlying mousedown or click').toEqual({ mousedown: 0, click: 0 })
  expect(await readFocusSnap(), 'press on alert row steals no focus or selection').toEqual({
    activeId: 'textarea-mindbox', value: '#push_tap_other', selStart: 0, selEnd: 5,
  })
  await expectOfflineSignVisible('alert row press leaves sync row untouched')
  await setOfflineState(false)
  await releaseHeldCheckOnline(beforePressCue)
  await expect(page1.locator('.sync-sign')).toHaveCount(0, { timeout: 10_000 })

  // Attempt 2: trusted presses on sync row (aborted touch on Chromium does NOT dismiss sync; completed tap dismisses ONLY original sync on both engines)
  await page1.setViewportSize({ width: 1280, height: 720 })
  if (cdp) {
    await focusSettledOther()
    const beforeAbortSync = await armAndHoldPresentTap(makeSentinelId(35))
    await setOfflineState(true)
    await expectOfflineSignVisible('Offline sign visible for aborted sync press')
    await expect(cueText1).toHaveText(WAIT_TEXT, { timeout: 5_000 })
    const syncPt = await page1.evaluate(() => {
      const r = document.querySelector<HTMLElement>('.sync-sign')!.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })
    await resetUnderEvents()
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: syncPt.x, y: syncPt.y, radiusX: 4, radiusY: 4, force: 1, id: 2 }],
    })
    await expect(cueText1, 'aborted press down on sync row still cancels live jump').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await waitTwoFrames(page1)
    await expectOfflineSignVisible('cancelled touch on sync row does not dismiss sync sign')
    expect(await readUnderEvents(), 'aborted touch on sync row leaks no underlying events').toEqual({ mousedown: 0, click: 0 })
    expect(await readFocusSnap(), 'aborted touch on sync row steals no focus').toEqual({
      activeId: 'textarea-mindbox', value: '#push_tap_other', selStart: 0, selEnd: 5,
    })
    await setOfflineState(false)
    await releaseHeldCheckOnline(beforeAbortSync)
    await expect(page1.locator('.sync-sign')).toHaveCount(0, { timeout: 10_000 })
  }

  await focusSettledOther()
  const beforeTapSync = await armAndHoldPresentTap(makeSentinelId(36))
  await setOfflineState(true)
  await expectOfflineSignVisible('Offline sign visible for completed sync tap')
  await expect(cueText1).toHaveText(WAIT_TEXT, { timeout: 5_000 })
  const syncPt2 = await page1.evaluate(() => {
    const r = document.querySelector<HTMLElement>('.sync-sign')!.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })
  await resetUnderEvents()
  if (cdp) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: syncPt2.x, y: syncPt2.y, radiusX: 4, radiusY: 4, force: 1, id: 3 }],
    })
    await expect(cueText1, 'sync press down cancels jump before lift').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
    await expectOfflineSignVisible('sync row still visible before lift')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } else {
    await page1.touchscreen.tap(syncPt2.x, syncPt2.y)
  }
  await expect(page1.locator('.sync-sign'), 'completed tap on sync row dismisses original sync sign').toHaveCount(0, { timeout: 5_000 })
  await expect(cueText1, 'alert cancellation remains visible after sync sign dismissal').toHaveText('Alert jump cancelled · Input or navigation')
  await waitTwoFrames(page1)
  expect(await readUnderEvents(), 'completed tap on sync row leaks no underlying events').toEqual({ mousedown: 0, click: 0 })
  expect(await readFocusSnap(), 'completed tap on sync row steals no focus').toEqual({
    activeId: 'textarea-mindbox', value: '#push_tap_other', selStart: 0, selEnd: 5,
  })
  await setOfflineState(false)
  await releaseHeldCheckOnline(beforeTapSync)
  await expect(page1.locator('.sync-sign')).toHaveCount(0, { timeout: 10_000 })

  // --- Chromium split-touch press-lifetime proofs (discriminating shrink + visible shift + 3s expiry, then second held wait before lift) ---
  if (cdp) {
    // Sub-case A: at 320x480 a live replacement wait wraps (28..72) while cancellation shrinks (28..56).
    // Establish expected underlying DOM target at the bottom-line point (160, 60) beforehand, press that bottom line,
    // verify actual shrink and same-node hit below the new bottom BEFORE removing sync, require unconditional visible shift,
    // then 3rd-second expiry, same hit, lift, removal, and exact pre-established target restoration.
    await page1.setViewportSize({ width: 320, height: 480 })
    await focusSettledOther()
    await expect(page1.locator('.sync-sign')).toHaveCount(0, { timeout: 5_000 })
    const PRESS_X = 160
    const PRESS_Y = 60
    const preUnder = await page1.evaluate(([x, y]) => {
      const hit = document.elementFromPoint(x, y)
      ;(window as TapTestWin).__e2eExpectedUnderEl = hit
      return {
        found: hit !== null,
        connected: Boolean(hit?.isConnected),
        inApp: Boolean(hit?.closest('#sapper')),
        notCue: !hit?.closest('.tap-cue'),
      }
    }, [PRESS_X, PRESS_Y] as const)
    expect(preUnder, 'expected underlying target established at bottom-line point before overlay mounts').toEqual({
      found: true,
      connected: true,
      inApp: true,
      notCue: true,
    })

    const beforeA1 = await armAndHoldPresentTap(makeSentinelId(37))
    await expect(cueText1).toHaveText(WAIT_TEXT, { timeout: 5_000 })
    // Live replacement wait (longer text) displaces A1; release superseded A1 check online and keep A2's check held
    const beforeA2 = await armAndHoldPresentTap(makeSentinelId(42))
    await releaseOldestHeldCheck(beforeA1.resolved + 1)
    beforeA2.resolved = beforeA1.resolved + 1
    await expect(cueText1, 'live replacement wait shows longer text').toHaveText(REPLACE_WAIT_TEXT, { timeout: 5_000 })
    await setOfflineState(true)
    await expectOfflineSignVisible('Offline sign visible above wrapped replacement wait')

    const shiftStart = await page1.evaluate(([x, y]) => {
      const cue = document.querySelector<HTMLElement>('.tap-cue')!
      const txt = document.querySelector<HTMLElement>('.tap-cue-text')!
      const cR = cue.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(txt)
      const lineRects = Array.from(range.getClientRects())
      const lastLine = lineRects[lineRects.length - 1]
      ;(window as TapTestWin).__e2eHeldCueEl = cue
      return {
        origTop: cR.top,
        origHeight: cR.height,
        origBottom: cR.bottom,
        lineCount: lineRects.length,
        onLastLine: Boolean(lastLine && y >= lastLine.top - 1 && y <= cR.bottom - 1),
        hitIsCue: document.elementFromPoint(x, y) === cue,
      }
    }, [PRESS_X, PRESS_Y] as const)
    expect(shiftStart.origTop, 'wrapped replacement wait starts on row 2 below sync').toBeGreaterThanOrEqual(27)
    expect(shiftStart.lineCount, 'replacement wait wraps across lines at 320 px').toBeGreaterThan(1)
    expect(shiftStart.origHeight, 'wrapped replacement wait is taller than single line').toBeGreaterThan(36)
    expect(shiftStart.onLastLine, 'press point (160, 60) lies on the last line of wrapped wait').toBe(true)
    expect(shiftStart.hitIsCue, 'bottom-line point hits connected .tap-cue before down').toBe(true)

    await resetUnderEvents()
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: PRESS_X, y: PRESS_Y, radiusX: 4, radiusY: 4, force: 1, id: 21 }],
    })
    await expect(cueText1, 'touchStart on last line cancels replacement wait immediately').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
    await waitTwoFrames(page1)

    // BEFORE removing sync: verify actual shrink (28..72 -> 28..56) and same-node hit below the new bottom
    await expectOfflineSignVisible('sync row still present while verifying shrink')
    const afterShrink = await page1.evaluate(([x, y]) => {
      const el = (window as TapTestWin).__e2eHeldCueEl!
      const r = el.getBoundingClientRect()
      return {
        connected: el.isConnected,
        top: r.top,
        height: r.height,
        bottom: r.bottom,
        sameTargetAtOrig: document.elementFromPoint(x, y) === el,
      }
    }, [PRESS_X, PRESS_Y] as const)
    expect(afterShrink.connected, 'same .tap-cue stays connected after shrink').toBe(true)
    expect(afterShrink.top, 'shrunk row still sits on row 2 while sync is visible').toBeGreaterThanOrEqual(27)
    expect(afterShrink.height, 'cancellation actually shrinks row height from wrapped wait').toBeLessThan(shiftStart.origHeight - 10)
    expect(PRESS_Y, 'bottom-line press point sits strictly below shrunk row bottom').toBeGreaterThan(afterShrink.bottom)
    expect(afterShrink.sameTargetAtOrig, 'original bottom-line point still hits exact same .tap-cue below new bottom').toBe(true)

    // Dismiss sync row immediately via its button while finger stays down -> unconditional visible shift to top:0
    await page1.evaluate(() => document.querySelector<HTMLButtonElement>('.sync-sign-dismiss')?.click())
    await expect(page1.locator('.sync-sign'), 'sync row clears immediately to shift alert row up').toHaveCount(0, { timeout: 2_000 })
    const afterShift = await page1.evaluate(([x, y]) => {
      const el = (window as TapTestWin).__e2eHeldCueEl!
      const r = el.getBoundingClientRect()
      return {
        connected: el.isConnected,
        top: r.top,
        bottom: r.bottom,
        hasText: el.querySelector('.tap-cue-text') !== null,
        sameTargetAtOrig: document.elementFromPoint(x, y) === el,
      }
    }, [PRESS_X, PRESS_Y] as const)
    expect(afterShift.connected, 'same .tap-cue stays connected across visible shift').toBe(true)
    expect(afterShift.hasText, 'notice words remain visible during the row shift').toBe(true)
    expect(afterShift.top, 'visible alert bar shifted up to top:0').toBeLessThanOrEqual(1)
    expect(PRESS_Y, 'original bottom-line point sits well below shifted bar bottom').toBeGreaterThan(afterShift.bottom + 20)
    expect(afterShift.sameTargetAtOrig, 'original bottom-line point still hits same .tap-cue after visible shift').toBe(true)

    // Wait for 3rd-second expiry while finger remains held down (no sleep)
    await expect(cueText1, 'notice words disappear at 3rd second while finger stays down').toHaveCount(0, { timeout: 6_000 })
    const atExpiry = await page1.evaluate(([x, y]) => {
      const el = (window as TapTestWin).__e2eHeldCueEl!
      return {
        connected: el.isConnected,
        shield: el.classList.contains('tap-cue-shield'),
        role: el.getAttribute('role'),
        ariaLive: el.getAttribute('aria-live'),
        ariaAtomic: el.getAttribute('aria-atomic'),
        ariaHidden: el.getAttribute('aria-hidden'),
        sameTargetAtOrig: document.elementFromPoint(x, y) === el,
      }
    }, [PRESS_X, PRESS_Y] as const)
    expect(atExpiry, 'expired held row drops words/status and keeps exact same connected target at original bottom-line point').toEqual({
      connected: true,
      shield: true,
      role: null,
      ariaLive: null,
      ariaAtomic: null,
      ariaHidden: 'true',
      sameTargetAtOrig: true,
    })

    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(cue1, 'releasing held shield removes .tap-cue').toHaveCount(0, { timeout: 3_000 })
    await waitTwoFrames(page1)
    const afterLiftA = await page1.evaluate(([x, y]) => {
      const el = (window as TapTestWin).__e2eHeldCueEl!
      const expected = (window as TapTestWin).__e2eExpectedUnderEl
      const hit = document.elementFromPoint(x, y)
      return {
        disconnected: !el.isConnected,
        restoredExactExpected: hit !== null && hit === expected,
      }
    }, [PRESS_X, PRESS_Y] as const)
    expect(afterLiftA, 'old target disconnects and exact pre-established underlying target is restored').toEqual({
      disconnected: true,
      restoredExactExpected: true,
    })
    expect(await readUnderEvents(), 'straddling shrink + visible shift + expiry touch leaks zero underlying events').toEqual({ mousedown: 0, click: 0 })
    await setOfflineState(false)
    await releaseHeldCheckOnline(beforeA2)
    await expect(page1.locator('.sync-sign')).toHaveCount(0, { timeout: 10_000 })
    await page1.setViewportSize({ width: 1280, height: 720 })

    // Sub-case B: hold across expiry -> second HELD wait arrives before lift -> release cancels second tap -> settle held check & observe cleanup
    await focusSettledOther()
    const beforeHoldA = await armAndHoldPresentTap(makeSentinelId(38))
    await expect(cueText1).toHaveText(WAIT_TEXT, { timeout: 5_000 })
    const ptB = await page1.evaluate(() => {
      const cue = document.querySelector<HTMLElement>('.tap-cue')!
      const txt = document.querySelector<HTMLElement>('.tap-cue-text')!
      const tR = txt.getBoundingClientRect()
      const x = Math.round(tR.left + tR.width / 2)
      const y = Math.round(tR.top + tR.height / 2)
      ;(window as TapTestWin).__e2eHeldCueEl = cue
      return { x, y, hitIsCue: document.elementFromPoint(x, y) === cue }
    })
    expect(ptB.hitIsCue).toBe(true)

    await resetUnderEvents()
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: ptB.x, y: ptB.y, radiusX: 4, radiusY: 4, force: 1, id: 22 }],
    })
    await expect(cueText1, 'touchStart cancels first tap and starts 3s notice').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
    await releaseHeldCheckOnline(beforeHoldA)
    await expect(cueText1, 'first notice expires while finger remains down').toHaveCount(0, { timeout: 6_000 })
    expect(await page1.evaluate(([x, y]) => {
      const el = (window as TapTestWin).__e2eHeldCueEl!
      return el.isConnected && el.classList.contains('tap-cue-shield') && document.elementFromPoint(x, y) === el
    }, [ptB.x, ptB.y] as const), 'shield holds original target before second tap arrives').toBe(true)

    // Deliver a second HELD wait while the finger is still down
    const beforeHoldB = await armAndHoldPresentTap(makeSentinelId(39))
    await expect(cueText1, 'second held wait appears while finger stays down').toHaveText(WAIT_TEXT, { timeout: 5_000 })
    expect(await page1.evaluate(([x, y]) => {
      const el = (window as TapTestWin).__e2eHeldCueEl!
      return el.isConnected && document.elementFromPoint(x, y) === el
    }, [ptB.x, ptB.y] as const), 'same connected .tap-cue hosts second wait while held').toBe(true)

    // Lifting the finger cancels the second wait via trusted window capture
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(cueText1, 'real release cancels second held wait').toHaveText('Alert jump cancelled · Input or navigation', { timeout: 5_000 })
    await releaseHeldCheckOnline(beforeHoldB)
    await waitTwoFrames(page1)
    expect(await readUnderEvents(), 'release cancelling second tap leaks zero underlying events').toEqual({ mousedown: 0, click: 0 })
    await expect(cue1, 'second cancellation notice cleans up cleanly after 3s').toHaveCount(0, { timeout: 6_000 })
  }

  await cleanup.closeContext(ctx1)

  // --- Phase B: Page layout (window._scroller_mode === 'page') reload with retained query, pending startup tap, and _launch_fragment_gate ---
  const ctx2 = cleanup.track(await browser.newContext())
  const page2 = await ctx2.newPage()
  cleanup.addRelease(ctx2, async () => {
    if (page2.isClosed()) return
    await page2.evaluate(() => (window as TapTestWin)._release_launch_fragment?.())
  })
  let reloading2 = true
  page2.on('pageerror', e => {
    if (isWebKit && reloading2 && WEBKIT_RELOAD_ABORT_RE.test(e.message)) return
    pageErrors.push(`page2: ${e.message}`)
  })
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

  const tapIdPage = makeSentinelId(40)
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
  reloading2 = false
  // While _launch_fragment_gate holds launch over the retained #push_tap_other query: startup takeTap runs, waiting cue visible, ZERO early claim
  await expect.poll(() => page2.evaluate(() => {
    const w = window as TapTestWin
    return [window._scroller_mode, document.documentElement.getAttribute('data-scroller'), window._server_confirmed, window._server_current, w.__pushV2Fake!.counts().takeTap]
  }), { timeout: 30_000 }).toEqual(['page', 'page', true, true, 1])
  const cue2 = page2.locator('.tap-cue')
  const cueText2 = page2.locator('.tap-cue .tap-cue-text')
  await expect(cue2, 'waiting cue visible during Page launch hold').toBeVisible({ timeout: 5_000 })
  await expect(cueText2, 'waiting words visible during Page launch hold').toBeVisible({ timeout: 5_000 })
  await expect(cueText2).toHaveText(WAIT_TEXT)
  await expect(cue2).toHaveAttribute('role', 'status')
  await expect(cue2).toHaveAttribute('aria-live', 'polite')
  await expect(cue2).toHaveAttribute('aria-atomic', 'true')
  await page2.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
  expect(await page2.evaluate(() => {
    const w = window as TapTestWin
    const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
    const state = history.state as { editorText?: string; final?: boolean; index?: number } | null
    return [
      Boolean(w._launch_fragment_done),
      (state?.editorText ?? '').replace(/\u200B/g, '').trim(),
      state?.final,
      state?.index ?? -1,
      ta.value.replace(/\u200B/g, ''),
      w._mindboxApplied ?? '',
      w.__pushV2Fake!.counts().claimTap,
      w.__pushV2Fake!.claimedTapIds(),
      Boolean(w._modal_visible?.()),
    ]
  }), 'retained final entry with empty box & applied text and no early claim while _launch_fragment_gate holds').toEqual([
    false,
    beforePage.q,
    true,
    beforePage.idx,
    '',
    '',
    0,
    [],
    false,
  ])

  // Release _launch_fragment_gate -> retained #push_tap_other applies, then exactly one claim & selection, cue clears
  await page2.evaluate(() => (window as TapTestWin)._release_launch_fragment?.())
  await expect.poll(() => page2.evaluate(() => {
    const w = window as TapTestWin
    return [
      Boolean(w._launch_fragment_done),
      w._mindboxApplied,
      w._history_index,
      w._editor_change_pending,
      w._history_update_pending,
      w.__pushV2Fake!.claimedTapIds(),
      w.__pushV2Fake!.counts().claimTap,
    ]
  }), { timeout: 20_000 }).toEqual([true, '#push_tap_body_target', beforePage.idx + 1, false, false, [tapIdPage], 1])
  await expect(page2.locator(`.column:not(.hidden) .container.target[data-item-id="${targetId}"]`)).toBeVisible({ timeout: 15_000 })
  await waitTwoFrames(page2)
  expect(await page2.evaluate(() => document.querySelector('.tap-cue')), 'cue clears immediately after first Page selection').toBeNull()

  // Real repeat tap for the already-selected target before Back: focuses settled MindBox without editing,
  // queues a second tap for the same targetId, observes blur + immediate cue clear + unchanged history index
  await page2.evaluate(() => {
    const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
    ta.focus({ preventScroll: true })
  })
  expect(await page2.evaluate(() => ({
    activeId: document.activeElement?.id ?? '',
    value: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value.replace(/\u200B/g, ''),
  })), 'settled MindBox focused before repeat tap').toEqual({
    activeId: 'textarea-mindbox',
    value: '#push_tap_body_target',
  })
  const tapIdPageRepeat = makeSentinelId(41)
  await page2.evaluate(([tid, itemId]) => {
    ;(window as TapTestWin).__pushV2Fake!.queueTap(tid, itemId)
  }, [tapIdPageRepeat, targetId] as const)
  await expect.poll(() => page2.evaluate(() => {
    const w = window as TapTestWin
    return [
      w.__pushV2Fake!.counts().claimTap,
      w.__pushV2Fake!.claimedTapIds(),
      document.activeElement?.id !== 'textarea-mindbox',
    ]
  }), { timeout: 15_000 }).toEqual([2, [tapIdPage, tapIdPageRepeat], true])
  await waitTwoFrames(page2)
  expect(await page2.evaluate(() => {
    const w = window as TapTestWin
    return {
      cuePresent: document.querySelector('.tap-cue') !== null,
      query: (w._mindboxApplied ?? '').trim(),
      historyIndex: w._history_index ?? -1,
      editorPending: Boolean(w._editor_change_pending),
      historyPending: Boolean(w._history_update_pending),
    }
  }), 'repeat tap clears cue immediately without pushing a duplicate history entry').toEqual({
    cuePresent: false,
    query: '#push_tap_body_target',
    historyIndex: beforePage.idx + 1,
    editorPending: false,
    historyPending: false,
  })
  await expect(page2.locator(`.column:not(.hidden) .container.target[data-item-id="${targetId}"]`)).toBeVisible({ timeout: 5_000 })

  // One Back step returns to #push_tap_other (final) in Page layout
  await page2.goBack()
  await expect.poll(() => page2.evaluate(() => {
    const w = window as TapTestWin
    const state = history.state as { editorText?: string; final?: boolean } | null
    return [w._history_index, (w._mindboxApplied ?? '').trim(), state?.final, w._popstate_scroll_pending, w._history_update_pending]
  }), { timeout: 15_000 }).toEqual([beforePage.idx, beforePage.q, true, false, false])

  // Settled nonfinal MindBox text in Page layout after reload, repeat and Back: tap opens target and Back restores exact D
  await assertSettledMindboxTapFlow({
    page: page2,
    layout: 'page',
    draft: 'Page Mixed Draft ',
    targetItemId: targetId,
    targetQuery: '#push_tap_body_target',
    successTapId: makeSentinelId(54),
    checkServerChecks: false,
  })
  await cleanup.closeContext(ctx2)
  expect(pageErrors, 'no uncaught page errors across Body and Page runs').toEqual([])
})

test('two-window tap revocation: Window B stops push while Window A waits', async ({ browser, cleanup }) => {
  const key = await importV1Key(KEY_BYTES)
  const createdIds: string[] = []
  cleanup.onAfterClose(() => deleteItemIds(createdIds))
  const targetId = `push_tw_target_${Date.now()}`
  const isWebKit = process.env.E2E_WEBKIT === '1'
  const pageErrors: string[] = []
  await seedAdminKdfProfile()
  createdIds.push(targetId)
  await firestore().collection('items').doc(targetId).set({
    user: ADMIN.uid, time: Date.now() + 60_000, attr: null, text: '#push_tw_target two-window target',
  })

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

  const ctx = cleanup.track(await browser.newContext())
  const pageA = await ctx.newPage()
  cleanup.addRelease(ctx, async () => {
    if (pageA.isClosed()) return
    await pageA.evaluate(() => (window as unknown as { __twReleaseCheck?: () => void }).__twReleaseCheck?.())
  })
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
        w.__twReleaseCheck = () => {
          w.__twReleaseCheck = undefined
          void orig().then(resolve, () => resolve(false))
        }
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
  await cleanup.closeContext(ctx)
  expect(pageErrors, 'zero unexpected pageerrors across both windows').toEqual([])
})

test('background catch-up: visible edit, store-only transition, unchanged control, and withheld-direct credit pin', async ({ browser, cleanup }) => {
  const key = await importV1Key(KEY_BYTES)
  const ts = Date.now()
  const tid = `push_bg_vis_${ts}`
  const sid = `push_bg_st_${ts}`
  const rid = `bgr_${ts}`, lid = `bgl_${ts}`, hQ = (...i: string[]) => firestore().collection('history').where('item', 'in', i).get()
  const errs: string[] = []
  const itemDoc = (id: string) => firestore().collection('items').doc(id)
  cleanup.onAfterClose(async () => {
    const deleteErrs: unknown[] = []
    const refs = [tid, sid, rid, lid].map(itemDoc)
    try { refs.push(...(await hQ(tid, rid, lid)).docs.map(d => d.ref)) } catch (err) { deleteErrs.push(err) }
    for (const r of refs) await r.delete().catch(err => deleteErrs.push(err))
    if (deleteErrs.length > 0) throw new AggregateError(deleteErrs, `${deleteErrs.length} background cleanup delete(s) failed`)
  })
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
  await seedAdminKdfProfile()
  await itemDoc(tid).set(await enc('#bg_catchup old'))
  await itemDoc(sid).set(await encSt({ _agent: ag1 }))
  await itemDoc(rid).set(await enc('#bgr old')); await itemDoc(lid).set(await enc('#bgl #_listen\n```js\nfunction _on_item_change(...a){(window.__hk??=[]).push(a)}\n```'))
  const ctx = cleanup.track(await browser.newContext())
  const page = await ctx.newPage()
  cleanup.addRelease(ctx, async () => {
    if (page.isClosed()) return
    await page.evaluate(async () => {
      const w = window as W & { __bgH?: { rel: () => void } }
      if (w.__bgSpy) { w.__bgSpy.mode = 'pass'; w.__bgSpy.releaseW(); w.__bgSpy.releaseDec() }
      w.__bgH?.rel()
      await Promise.resolve()
      await Promise.resolve()
    })
  })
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
  const withheldDoc = await enc('#bg_catchup withheld')
  await startBg(a4, 'withhold', 4_000)
  await expect.poll(() => page.evaluate(() => (window as W).__bgSpy!.watches.length), T).toBe(2)
  await itemDoc(tid).set(withheldDoc)
  await expect.poll(() => page.evaluate(() => (window as W).__bgState?.done), T).toBe(true)
  expect(await page.evaluate(() => (window as W).__bgState)).toEqual({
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
  await cleanup.closeContext(ctx)
  expect(errs).toEqual([])
})
