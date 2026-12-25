import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { inflateRawSync } from 'zlib'
import { decryptWithSecret, importV1Key } from '../../src/crypto.js'
import {
  NATIVE_PUSH_FIELD,
  PUSH_MESSAGES,
  formatPushStatus,
  openPushRecord,
  sealPushRecord,
} from '../../src/native_push.js'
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

// Spies on firebase.firestore.getDocFromServer, firebase.firestore.runTransaction, and
// firebase.auth.getAuth().signOut BEFORE index.svelte destructures them (as in lifecycle.spec.ts).
async function installFirebaseSpies(target: Page | BrowserContext) {
  await target.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    const docTag = `doc-${Math.random().toString(36).slice(2)}-${Date.now()}`
    w.__pushDocTag = docTag
    w.__e2e_server_reads = [] as string[]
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
                  return rawRead!.call(this, ref, ...rest)
                },
              set(fn: (...args: unknown[]) => unknown) { rawRead = fn },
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
  })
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

async function dismissAlertModal(page: Page, expectedText: string) {
  const modal = page.locator('.background.visible .modal')
  await expect(modal).toBeVisible({ timeout: 15_000 })
  await expect(modal).toContainText(expectedText)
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

test('browser, older shell, invalid syntax, synthetic vs real Create & trusted keyboard /_push on, fresh status', async ({ browser }) => {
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

    // 2. Native shell (both mindPageAuthV1 and mindPagePushV1): synthetic rejections + real Create + trusted keyboard
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await installFirebaseSpies(page)
    await installFakePushHandler(page, { nextEnableIndex: 1 })
    await openUnlockedAdminAtRoot(page)
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

    const itemsBefore = await page.evaluate(() => window.__items.length)
    const countsBeforeSynthetic = await page.evaluate(() => (window as unknown as { __pushFake: { counts: () => Record<string, number> } }).__pushFake.counts())
    const spyBeforeSynthetic = await readProfileSpyCounts(page)
    // Synthetic mousedown on header Create
    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.evaluate(() => document.querySelector('.header-container .button.create')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })))
    await dismissAlertModal(page, PUSH_MESSAGES.useCreateInMindbox)

    // Synthetic Shift+Enter on MindBox textarea
    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox')!
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
      ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', bubbles: true, cancelable: true }))
    })
    await dismissAlertModal(page, PUSH_MESSAGES.useCreateInMindbox)

    // _create with command, history, emulate_button, and both return_alerts values
    for (const opts of [
      { command: true, return_alerts: true },
      { command: true, history: true, return_alerts: true },
      { command: true, emulate_button: true, return_alerts: true },
    ]) {
      expect(await page.evaluate(o => window._create('/_push on', o), opts)).toBe(PUSH_MESSAGES.useCreateInMindbox)
    }
    for (const opts of [{ command: true, return_alerts: false }, { command: true, emulate_button: true, return_alerts: false }]) {
      await page.evaluate(o => window._create('/_push on', o), opts)
      await dismissAlertModal(page, PUSH_MESSAGES.useCreateInMindbox)
    }

    // Inside an unrelated REAL user gesture (navigator.userActivation.isActive === true)
    await page.evaluate(() => {
      const btn = document.createElement('button')
      btn.id = 'e2e-gesture-btn'
      btn.textContent = 'Trigger'
      btn.style.cssText = 'position:fixed;top:60px;right:10px;z-index:9999'
      btn.addEventListener('click', () => {
        ;(window as unknown as Record<string, unknown>).__gestureResult = {
          active: navigator.userActivation?.isActive ?? true,
          ret: window._create('/_push on', { command: true, emulate_button: true, return_alerts: true }),
        }
      })
      document.body.appendChild(btn)
    })
    await page.locator('#e2e-gesture-btn').click()
    expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__gestureResult)).toEqual({
      active: true,
      ret: PUSH_MESSAGES.useCreateInMindbox,
    })

    // Assert zero push calls (any op), zero getDocFromServer/runTransaction calls, zero item fallbacks from all synthetic paths
    expect(await page.evaluate(() => (window as unknown as { __pushFake: { counts: () => Record<string, number> } }).__pushFake.counts())).toEqual(countsBeforeSynthetic)
    expect(await readProfileSpyCounts(page), 'zero getDocFromServer/runTransaction on synthetic enrollment').toEqual(spyBeforeSynthetic)
    expect(await page.evaluate(() => window.__items.length)).toBe(itemsBefore)
    expect((await firestore().collection('users').doc(ADMIN.uid).get()).data()?.[NATIVE_PUSH_FIELD]).toBeUndefined()

    // Real header Create submission -> enrolled! Also proves both spies increment on the positive path.
    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.locator('.header-container .button.create').click()
    await dismissAlertModal(page, PUSH_MESSAGES.enrolled)
    const spyAfterEnroll = await readProfileSpyCounts(page)
    expect(spyAfterEnroll.userReads, 'positive path increments getDocFromServer spy').toBeGreaterThan(spyBeforeSynthetic.userReads)
    expect(spyAfterEnroll.transactions, 'positive path increments runTransaction spy').toBeGreaterThan(spyBeforeSynthetic.transactions)
    expect(await page.evaluate(() => (window as unknown as { __pushFake: { counts: () => { authCalls: number } } }).__pushFake.counts().authCalls), 'push never touches auth handler').toBe(0)
    const server1 = (await firestore().collection('users').doc(ADMIN.uid).get()).data()!
    const rec1 = await openPushRecord(server1[NATIVE_PUSH_FIELD], ADMIN.uid, key, Date.now())
    expect(rec1?.enrollmentId).toBe(makeSentinelId(1))
    expect(rec1?.token).toBe(makeSentinelToken(1))
    expect(server1.kdf).toEqual({ v: 1, salt: SALT })
    expect(server1.sibling).toBe('push-keep')
    expect(await page.evaluate(() => localStorage.getItem('mindpage_kdf_write'))).toBeNull()

    // Fresh /_push status -> matched
    expect(await page.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(
      formatPushStatus('ready', 'matched'),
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
    expect(await page1.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(
      formatPushStatus('ready', 'matched'),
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
    await installFakePushHandler(page2, { nextEnableIndex: 5 })
    await openUnlockedAdminAtRoot(page2)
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
      formatPushStatus('off', 'Entry present, match unverified'),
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
    await installFakePushHandler(page, { nextEnableIndex: 10 })
    await openUnlockedAdminAtRoot(page)

    await ensureMindboxFocused(page)
    await mindbox(page).fill('/_push on')
    await page.locator('.header-container .button.create').click()
    await dismissAlertModal(page, PUSH_MESSAGES.enrolled)
    expect(await page.evaluate(() => window._create('/_push status', { command: true, return_alerts: true }))).toBe(formatPushStatus('ready', 'matched'))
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
