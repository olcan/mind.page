import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'fs'
import { resolve } from 'path'
import { firestore, waitForApp, type TestUser } from './helpers.js'

// helpers shared by the three serial tasks specs (tasks.spec.ts on the `tasks` lane, tasks2.spec.ts
// on `admin`, and tasks3.spec.ts on `contract`; see playwright.config.ts). Every Firestore access
// resolves the lane inside the call (never at module load), and every store/text helper takes its
// caller's explicit user and secret so moved rows never fall back to file one's account
export const PHRASE = 'tasks e2e phrase'

export type Command = { doc: string; wrapper: { name: string; item: Record<string, any> }; raw: Record<string, any> }

export async function cleanupUsers(users: TestUser[]) {
  const db = firestore()
  for (const { uid } of users) {
    // (in batches: deleted one by one, the hundreds of documents a tasks spec leaves took 30 to 120 ms
    // each on a quiet machine, the best part of a minute in all, and each file has two hooks)
    const docs = (await db.collection('items').where('user', '==', uid).get()).docs
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch()
      for (const doc of docs.slice(i, i + 400)) batch.delete(doc.ref)
      await batch.commit()
    }
    await db.collection('users').doc(uid).delete()
  }
}

export async function enterPhrase(page: Page, prompt: RegExp, phrase: string, button: string) {
  await expect(page.getByText(prompt)).toBeVisible({ timeout: 60_000 })
  await page.fill('#modal-input', phrase)
  await page.locator('.modal .button.confirm', { hasText: button }).click()
}

// every command document of the account (the wrapper names start with the command prefix),
// decrypted with the account's stored secret (the app writes v0 under its default write gate)
export async function commands(user: TestUser, secret: string): Promise<Command[]> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  const out: Command[] = []
  for (const doc of snap.docs) {
    try {
      const raw = doc.data()
      const plain = JSON.parse(await decryptWithSecret(raw.cipher, secret))
      const wrapper = JSON.parse(plain.text)
      if (typeof wrapper.name == 'string' && wrapper.name.startsWith('task_command_')) out.push({ doc: doc.id, wrapper, raw })
    } catch {} // an unrelated or differently keyed record
  }
  return out.sort((a, b) => (a.wrapper.item.at as number) - (b.wrapper.item.at as number))
}

// the bridge's store write behind the app (the app's hidden document shape, v0)
export async function writeStore(id: string, name: string, item: unknown, user: TestUser, secret: string) {
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const time = Date.now()
  const cipher = await encryptWithSecret(JSON.stringify({ hidden: true, time, attr: null, text: JSON.stringify({ name, item }) }), secret)
  await firestore().collection('items').doc(id).set({ user: user.uid, time, hidden: true, text: null, attr: null, cipher })
}

// the decrypted text of a visible document as the SERVER holds it (the raw bytes, inert regions
// included, unlike the app's grammar-view read)
export async function serverText(id: string, secret: string): Promise<string | null> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const data = (await firestore().collection('items').doc(id).get()).data()
  if (!data?.cipher) return data?.text ?? null
  return JSON.parse(await decryptWithSecret(data.cipher, secret)).text ?? null
}

// the hidden document that holds a wrapper name (to rewrite a store in place, as another tab would)
export async function storeDocId(name: string, user: TestUser, secret: string): Promise<string | null> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  for (const doc of snap.docs) {
    try {
      const wrapper = JSON.parse(JSON.parse(await decryptWithSecret(doc.data().cipher, secret)).text)
      if (wrapper.name == name) return doc.id
    } catch {}
  }
  return null
}

// the store value the server holds under a wrapper name (decrypting every hidden document of
// the account, since names live inside the ciphertext), or null when none does
export async function serverStore(name: string, user: TestUser, secret: string): Promise<any> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  for (const doc of snap.docs) {
    try {
      const plain = JSON.parse(await decryptWithSecret(doc.data().cipher, secret))
      const wrapper = JSON.parse(plain.text)
      if (wrapper.name == name) return wrapper.item
    } catch {} // an unrelated or differently keyed record
  }
  return null
}

// the bridge's text write behind the app: the visible document's decrypted text replaced
export async function rewriteText(id: string, edit: (text: string) => string, secret: string) {
  const { decryptWithSecret, encryptWithSecret } = await import('../../src/crypto.js')
  const ref = firestore().collection('items').doc(id)
  const data = (await ref.get()).data()!
  const inner = JSON.parse(await decryptWithSecret(data.cipher, secret))
  inner.text = edit(inner.text)
  inner.time = Date.now()
  await ref.update({ time: inner.time, cipher: await encryptWithSecret(JSON.stringify(inner), secret) })
}

export const read = (page: Page, name: string) => page.evaluate(name => window._item(name, true)?.read('') ?? null, name)
export const savedId = (page: Page, name: string) => page.evaluate(name => window._item(name, true)?.saved_id ?? null, name)

const AUTHORITY_STATE_UNAVAILABLE = 'unavailable'

export const loaded = async (page: Page) => {
  await waitForApp(page)
  let lastFailed: unknown = null
  try {
    await expect
      .poll(
        async () => {
          const result = await page.evaluate(unavailable => {
            const w = window as any
            const authoritative = w.__hiddenAuthoritative
            if (authoritative === true) return true
            let state: unknown = unavailable
            if (typeof w.__hiddenAuthorityState === 'function') {
              try {
                state = w.__hiddenAuthorityState()
              } catch {
                state = unavailable
              }
            }
            return { authoritative, state }
          }, AUTHORITY_STATE_UNAVAILABLE)
          if (result !== true) lastFailed = result
          return result
        },
        { message: 'hidden-index authority (__hiddenAuthoritative)', timeout: 30_000 },
      )
      .toBe(true)
  } catch (err) {
    if (lastFailed !== null) {
      try {
        await test.info().attach('hidden-authority-timeout.json', {
          body: JSON.stringify(lastFailed, null, 2),
          contentType: 'application/json',
        })
      } catch {}
    }
    throw err
  }
}

export const top = (page: Page) => page.evaluate(() => document.body.scrollTop)
export const header = (page: Page) => page.evaluate(() => (document.querySelector('.header') as HTMLElement).offsetTop)
// within 2 px (scrollTo lands a fractional scrollTop); a failure names both positions
export const at = (page: Page, y: () => Promise<number>, message: string) =>
  expect
    .poll(async () => ((now, want) => (Math.abs(now - want) <= 2 ? 'there' : `at ${now}, not ${want}`))(await top(page), await y()), { message, timeout: 10_000 })
    .toBe('there')

// the current entry holds the position shown, any traversal restore and the scroll listener's write done
// (waiting on !_popstate_scroll_pending too: the early restore frame reaches scrollPosition before the
// second frame delivers its scroll event and runs the late pass, so without it recorded() can return
// between Frame 1 and Frame 2 while both are still queued)
export const recorded = (page: Page) =>
  expect
    .poll(
      () =>
        page.evaluate(
          () =>
            !(window as any)._popstate_scroll_pending &&
            !(window as any)._history_update_pending &&
            (window as any)._history[(window as any)._history_index].scrollPosition === document.body.scrollTop,
        ),
      {
        message: 'the position shown is recorded',
        timeout: 10_000,
      },
    )
    .toBe(true)

// pictures of selected-row states, written only where TASKS_SHOTS names a directory for them
export const TASKS_SHOTS = process.env.TASKS_SHOTS
export const taskShot = async (page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) => {
  if (!TASKS_SHOTS) return
  mkdirSync(TASKS_SHOTS, { recursive: true })
  await page.screenshot({ path: resolve(TASKS_SHOTS, `${name}.png`), ...(clip ? { clip } : {}) })
}
