import { readFileSync } from 'fs'
import { readHiddenMembership } from '../../src/hidden_delivery.js'
import { expect, test } from '@playwright/test'
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing'
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  where,
} from 'firebase/firestore'
import { deleteObject, getBytes, getMetadata, listAll, ref, uploadBytes } from 'firebase/storage'

// firestore.rules tests against the emulator (no browser); they use their own project so that the
// documents they create are invisible to the app, which uses the seeded project (see seed.mjs)
const PROJECT = 'rules-test'
const ADMIN = 'y2swh7JY2ScO5soV7mJMHVltAOX2' // admin uid hard-coded in firestore.rules and index.svelte
let env: RulesTestEnvironment

test.beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { rules: readFileSync('firestore.rules', 'utf8'), host: '127.0.0.1', port: 8080 },
  })
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore()
    await setDoc(doc(db, 'items/rules-anon'), { user: 'anonymous', text: 'public', time: 1, attr: null })
    await setDoc(doc(db, 'items/rules-alice'), { user: 'alice', text: 'private', time: 1, attr: null })
    await setDoc(doc(db, 'items/rules-shared'), {
      user: 'alice',
      text: 'shared',
      time: 1,
      attr: { shared: { keys: ['k'] } },
    })
    await setDoc(doc(db, 'items/rules-blocked'), { user: 'mallory', text: 'x', time: 1, attr: null })
    await setDoc(doc(db, 'blocked_users/mallory'), { time: 1 })
  })
})
test.afterAll(async () => env?.cleanup())

test('anonymous items are readable without auth, but not writable', async () => {
  const db = env.unauthenticatedContext().firestore()
  await assertSucceeds(getDoc(doc(db, 'items/rules-anon')))
  await assertFails(updateDoc(doc(db, 'items/rules-anon'), { text: 'defaced' }))
  await assertFails(setDoc(doc(db, 'items/rules-new'), { user: 'anonymous', text: 'x', time: 1 }))
})

test('private items are readable only by their owner; shared items by anyone', async () => {
  const anon = env.unauthenticatedContext().firestore()
  const alice = env.authenticatedContext('alice').firestore()
  const bob = env.authenticatedContext('bob').firestore()
  await assertFails(getDoc(doc(anon, 'items/rules-alice')))
  await assertFails(getDoc(doc(bob, 'items/rules-alice')))
  await assertSucceeds(getDoc(doc(alice, 'items/rules-alice')))
  await assertSucceeds(getDoc(doc(anon, 'items/rules-shared')))
  await assertSucceeds(getDoc(doc(bob, 'items/rules-shared')))
})

test('owners can create, update and delete their own items only', async () => {
  const alice = env.authenticatedContext('alice').firestore()
  const bob = env.authenticatedContext('bob').firestore()
  await assertSucceeds(setDoc(doc(alice, 'items/rules-alice2'), { user: 'alice', text: 'y', time: 2, attr: null }))
  await assertFails(setDoc(doc(bob, 'items/rules-bob-as-alice'), { user: 'alice', text: 'y', time: 2 }))
  await assertFails(updateDoc(doc(bob, 'items/rules-alice'), { text: 'z' }))
  await assertFails(updateDoc(doc(alice, 'items/rules-alice'), { user: 'bob' })) // cannot hand off
  await assertFails(deleteDoc(doc(bob, 'items/rules-alice')))
  await assertSucceeds(deleteDoc(doc(alice, 'items/rules-alice2')))
})

test('admin can write anonymous items; blocked users are denied', async () => {
  const admin = env.authenticatedContext(ADMIN).firestore()
  const bob = env.authenticatedContext('bob').firestore()
  await assertSucceeds(setDoc(doc(admin, 'items/rules-anon2'), { user: 'anonymous', text: 'w', time: 3, attr: null }))
  await assertSucceeds(updateDoc(doc(admin, 'items/rules-anon2'), { text: 'w2' }))
  await assertFails(setDoc(doc(bob, 'items/rules-anon3'), { user: 'anonymous', text: 'w', time: 3 }))
  const mallory = env.authenticatedContext('mallory').firestore()
  await assertFails(getDoc(doc(mallory, 'items/rules-blocked')))
  await assertFails(getDoc(doc(mallory, 'items/rules-anon')))
})

// HOW A CLIENT ESTABLISHES ABSENCE (review 75). A delivery whose payload cannot speak for the
// hidden side takes one fresh read, and "the document is gone" has to be a real answer rather than
// a denial it cannot tell apart from a failure — a denied read blocks the delivery, and nothing is
// guaranteed to heal it. Signed-in unblocked users now have narrow `allow get` on missing `items`
// documents for Firestore's limbo checks; `list` queries constrained by `documentId()` stay denied
// below, so the hidden membership adapter keeps the owner hidden-set query.
test('getting a MISSING id succeeds for signed-in unblocked users in items only', async () => {
  // the client's limbo listen on a deleted item must answer absent (resource == null), or
  // PERMISSION_DENIED writes a readTime-0 sentinel that sibling tabs never read; signed-out and
  // blocked gets, non-items collections, existing foreign items, and list queries stay refused
  const anon = env.unauthenticatedContext().firestore()
  const alice = env.authenticatedContext('alice').firestore()
  const bob = env.authenticatedContext('bob').firestore()
  const mallory = env.authenticatedContext('mallory').firestore()
  const missing = await assertSucceeds(getDoc(doc(alice, 'items/rules-does-not-exist')))
  expect(missing.exists(), 'missing items get returns no document').toBe(false)
  await assertFails(getDoc(doc(anon, 'items/rules-does-not-exist')))
  await assertFails(getDoc(doc(mallory, 'items/rules-does-not-exist')))
  await assertFails(getDoc(doc(bob, 'items/rules-alice')))
  for (const col of ['history', 'instances'])
    for (const db of [alice, anon, mallory])
      await assertFails(getDoc(doc(db, `${col}/rules-does-not-exist`)))
  for (const col of ['surprise', 'webhooks', 'users'])
    await assertFails(getDoc(doc(alice, `${col}/rules-does-not-exist`)))
  // list queries stay refused (if the new rule were written on `read` instead of `get`, a
  // documentId() list query on a missing items id would pass)
  await assertFails(getDocs(query(collection(alice, 'items'), where(documentId(), '==', 'rules-does-not-exist'))))
  await assertFails(getDocs(collection(alice, 'items')))
})

test('deleting a MISSING id succeeds for signed-in unblocked users in items only', async () => {
  // a repeat of an items delete that already landed must succeed (resource == null), or the
  // Firestore client treats PERMISSION_DENIED as final and undoes the delete locally; history
  // and instances stay denied because the client never deletes them and instance ids are
  // predictable (uid + initTime)
  const anon = env.unauthenticatedContext().firestore()
  const alice = env.authenticatedContext('alice').firestore()
  const bob = env.authenticatedContext('bob').firestore()
  const mallory = env.authenticatedContext('mallory').firestore()
  await assertSucceeds(deleteDoc(doc(alice, 'items/rules-missing-del')))
  await assertSucceeds(setDoc(doc(alice, 'items/rules-repeat-del'), { user: 'alice', text: 'r', time: 1, attr: null }))
  await assertSucceeds(deleteDoc(doc(alice, 'items/rules-repeat-del')))
  await assertSucceeds(deleteDoc(doc(alice, 'items/rules-repeat-del')))
  await assertFails(deleteDoc(doc(anon, 'items/rules-missing-del')))
  await assertFails(deleteDoc(doc(mallory, 'items/rules-missing-del')))
  const nonItemMissing = await Promise.all(
    (['history', 'instances'] as const).map(async col => [
      col,
      await deleteDoc(doc(alice, `${col}/rules-missing-del`)).then(
        () => 'succeeded',
        (e: { code?: string }) => e.code ?? 'failed'
      ),
    ])
  )
  expect(Object.fromEntries(nonItemMissing), 'missing deletes in history and instances stay denied').toEqual({
    history: 'permission-denied',
    instances: 'permission-denied',
  })
  for (const col of ['history', 'instances']) {
    await assertFails(deleteDoc(doc(anon, `${col}/rules-missing-del`)))
    await assertFails(deleteDoc(doc(mallory, `${col}/rules-missing-del`)))
  }
  // deleting another user's EXISTING document is still refused, and collections outside the
  // allowlist remain denied even for a missing id
  await assertFails(deleteDoc(doc(bob, 'items/rules-alice')))
  await assertFails(deleteDoc(doc(bob, 'items/rules-anon')))
  for (const col of ['surprise', 'webhooks', 'github_webhooks', 'users'])
    await assertFails(deleteDoc(doc(alice, `${col}/rules-missing-del`)))
})

test('the OWNER HIDDEN-SET query answers TARGET-ID absence in a NONEMPTY set, through the real adapter', async () => {
  // the shape the app reads hidden documents with, driven through the REAL membership adapter
  // (readHiddenMembership): "is this id currently hidden?" is the whole question a delivery asks.
  // an unrelated hidden document stays PRESENT throughout — production finds the target id in the
  // returned set, and an assertion on set emptiness would stay green for an adapter that read
  // rows[0] instead
  await env.withSecurityRulesDisabled(async ctx => {
    await setDoc(doc(ctx.firestore(), 'items/rules-alice-hidden'), {
      user: 'alice',
      hidden: true,
      cipher: 'x',
      time: 1,
      attr: null,
    })
    await setDoc(doc(ctx.firestore(), 'items/rules-alice-hidden-other'), {
      user: 'alice',
      hidden: true,
      cipher: 'y',
      time: 1,
      attr: null,
    })
  })
  const db = env.authenticatedContext('alice').firestore()
  const membership = (id: string) =>
    readHiddenMembership(id, {
      queryHiddenSet: async () =>
        // getDocsFromServer, as production's adapter uses: the answer must be server-confirmed
        (
          await getDocsFromServer(
            query(collection(db, 'items'), where('user', '==', 'alice'), where('hidden', '==', true))
          )
        ).docs,
      stopped: () => false,
      // the emulator documents are not really encrypted; classification needs a hidden wrapper
      decrypt: async data => ({ ...data, text: JSON.stringify({ name: 'global_store_x' }) }),
    })
  const present = await membership('rules-alice-hidden')
  expect(present.kind, 'the present target is found among others').toBe('hidden')
  // the target is deleted; the unrelated document REMAINS. absence must be target-specific
  await env.withSecurityRulesDisabled(async ctx => deleteDoc(doc(ctx.firestore(), 'items/rules-alice-hidden')))
  expect(await membership('rules-alice-hidden'), 'target-id absence in a nonempty authorized set').toEqual({
    kind: 'not-hidden',
  })
})

test('the owner hidden-set query does not become a way to read someone else‘s documents', async () => {
  const db = env.authenticatedContext('mallory-ok').firestore()
  await assertFails(getDocs(query(collection(db, 'items'), where('user', '==', 'alice'), where('hidden', '==', true))))
})

test('an exact-id query for a MISSING id is denied too: the shape must stay the plain owner set', async () => {
  // documented here because it is not obvious and it decides the client's read shape: for a
  // missing id, constraining by documentId() makes the list rule evaluate against a resource it
  // cannot read fields from, and the request is denied — so "read one document" and "read the
  // owner's hidden set" have to be the same call. (this row proves the MISSING-id denial; it does
  // not claim an exact-id query for an existing owner document fails)
  const db = env.authenticatedContext('alice').firestore()
  await assertFails(
    getDocs(
      query(
        collection(db, 'items'),
        where('user', '==', 'alice'),
        where('hidden', '==', true),
        where(documentId(), '==', 'rules-does-not-exist')
      )
    )
  )
})

// ---- the round-83 rules refactor: positive allowlist + users/kdf protection --------------------
// the recursive /{document=**} match overlapped every dedicated rule, and Firestore grants on ANY
// matching allow — so a client-written `user` field could authorize webhook writes and every future
// collection was owner-writable by default. the shared owner policy now names its collections.

test('the shared owner policy still covers items, history and instances', async () => {
  const db = env.authenticatedContext('alice').firestore()
  await assertSucceeds(setDoc(doc(db, 'history/rules-h1'), { user: 'alice', item: 'x', time: 1 }))
  await assertSucceeds(setDoc(doc(db, 'instances/rules-i1'), { user: 'alice', init_time: 1 }))
  await assertSucceeds(getDoc(doc(db, 'history/rules-h1')))
  await assertSucceeds(deleteDoc(doc(db, 'instances/rules-i1')))
})

test('an UNKNOWN collection with a matching user field is denied: new collections are deny-by-default', async () => {
  // the read denial must be about the RULE, not about the document not existing (the old generic
  // rule also denied a missing document for want of resource.data.user) — so the document EXISTS
  await env.withSecurityRulesDisabled(async ctx =>
    setDoc(doc(ctx.firestore(), 'surprise/rules-s1'), { user: 'alice', data: 1 })
  )
  const db = env.authenticatedContext('alice').firestore()
  await assertFails(getDoc(doc(db, 'surprise/rules-s1')))
  await assertFails(updateDoc(doc(db, 'surprise/rules-s1'), { data: 2 }))
  await assertFails(deleteDoc(doc(db, 'surprise/rules-s1')))
  await assertFails(setDoc(doc(db, 'surprise/rules-s2'), { user: 'alice', data: 1 }))
})

test('webhook collections: reads as documented, and a client user-field injection cannot write', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    await setDoc(doc(ctx.firestore(), 'webhooks/rules-w1'), { user: 'alice', hook: 1 })
    // user: 'alice' INJECTED (review 85 §6): the OLD recursive rule granted writes for any
    // document carrying user == uid, and a user-less seed would let that bypass regress unseen —
    // the delete denial below must hold even when the field matches
    await setDoc(doc(ctx.firestore(), 'github_webhooks/rules-g1'), { user: 'alice', repo: 'r' })
  })
  const alice = env.authenticatedContext('alice').firestore()
  await assertSucceeds(getDoc(doc(alice, 'webhooks/rules-w1')))
  await assertSucceeds(getDoc(doc(alice, 'github_webhooks/rules-g1')))
  const mallory = env.authenticatedContext('mallory-ok').firestore()
  await assertFails(getDoc(doc(mallory, 'webhooks/rules-w1'))) // not their webhook
  // the OLD bypass: the generic rule granted a write for any document carrying user == uid.
  // create, update AND delete — "no client writes" means all three
  await assertFails(setDoc(doc(alice, 'webhooks/rules-w2'), { user: 'alice', hook: 2 }))
  await assertFails(setDoc(doc(alice, 'github_webhooks/rules-g2'), { user: 'alice', repo: 'r' }))
  await assertFails(updateDoc(doc(alice, 'webhooks/rules-w1'), { user: 'alice', hook: 3 }))
  await assertFails(deleteDoc(doc(alice, 'webhooks/rules-w1')))
  await assertFails(deleteDoc(doc(alice, 'github_webhooks/rules-g1')))
})

test('users: owner-only read/create/update; NO client delete; injected user field buys nothing', async () => {
  const alice = env.authenticatedContext('alice').firestore()
  await assertSucceeds(setDoc(doc(alice, 'users/alice'), { email: 'a@x', user: 'alice' }))
  await assertSucceeds(getDoc(doc(alice, 'users/alice')))
  const mallory = env.authenticatedContext('mallory-ok').firestore()
  await assertFails(getDoc(doc(mallory, 'users/alice')))
  await assertFails(setDoc(doc(mallory, 'users/alice'), { user: 'mallory-ok' })) // injection buys nothing
  // delete denied even for the owner: delete/recreate would re-provision a fresh salt over data
  // encrypted under the old one
  await assertFails(deleteDoc(doc(alice, 'users/alice')))
})

test('kdf metadata: exact shape enforced, immutable once set, and merge refreshes preserve it', async () => {
  const alice = env.authenticatedContext('alice').firestore()
  const SALT = 'BwcHBwcHBwcHBwcHBwcHBw==' // canonical base64 of 16x0x07
  // PRECONDITIONS INSIDE THE ROW (review 84: a focused --grep run must still prove everything):
  // the profile exists and carries an injected user field, so the old overlapping-rule bypass is
  // exercised here, not via state another test happened to leave
  await env.withSecurityRulesDisabled(async ctx =>
    setDoc(doc(ctx.firestore(), 'users/alice'), { email: 'a@x', user: 'alice' })
  )
  // exact-shape rejections
  for (const kdf of [
    { v: 2, salt: SALT },
    { v: '1', salt: SALT },
    { v: 1 },
    { salt: SALT },
    { v: 1, salt: SALT, extra: 1 },
    { v: 1, salt: 'not base64' },
    { v: 1, salt: 'BwcHBwcHBwcHBwcHBwcHBx==' }, // SAME 16 bytes, noncanonical pad bits
  ])
    await assertFails(setDoc(doc(alice, 'users/alice'), { kdf }, { merge: true }))
  // explicit null is present-invalid on the server too, matching decodeKdfMetadata (review 84)
  await assertFails(setDoc(doc(alice, 'users/alice'), { kdf: null }, { merge: true }))
  // FIRST PROVISIONING on a document that does not exist yet — the branch that can race the
  // fire-and-forget sign-in profile merge (a fresh uid, so no earlier row's state)
  const fresh = env.authenticatedContext('freshuser').firestore()
  await assertSucceeds(setDoc(doc(fresh, 'users/freshuser'), { kdf: { v: 1, salt: SALT } }, { merge: true }))
  // the valid shape lands on the existing profile
  await assertSucceeds(setDoc(doc(alice, 'users/alice'), { kdf: { v: 1, salt: SALT } }, { merge: true }))
  // IMMUTABLE: mutation, deletion, and a non-merge replace that would drop it are all denied
  await assertFails(
    setDoc(doc(alice, 'users/alice'), { kdf: { v: 1, salt: 'CAgICAgICAgICAgICAgICA==' } }, { merge: true })
  )
  await assertFails(setDoc(doc(alice, 'users/alice'), { email: 'a@x' })) // bare set = replace = kdf loss
  // an ordinary MERGE profile refresh without kdf preserves it and is allowed — the sign-in path
  await assertSucceeds(setDoc(doc(alice, 'users/alice'), { email: 'new@x', lastUpdateAt: 2 }, { merge: true }))
  const after = await getDoc(doc(alice, 'users/alice'))
  expect(after.data()?.kdf).toEqual({ v: 1, salt: SALT })
})

test('users nativePushV1: owner add, replace, and delete preserve kdf and sibling; foreign and blocked denied', async () => {
  const SALT = 'BwcHBwcHBwcHBwcHBwcHBw=='
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore()
    await setDoc(doc(db, 'users/push-owner'), { email: 'owner@e2e.test', sibling: 'keep-me', kdf: { v: 1, salt: SALT } })
    await setDoc(doc(db, 'users/mallory'), { email: 'm@e2e.test', sibling: 'keep-blocked', kdf: { v: 1, salt: SALT } })
  })
  const owner = env.authenticatedContext('push-owner').firestore()
  const bob = env.authenticatedContext('bob').firestore()
  const mallory = env.authenticatedContext('mallory').firestore() // seeded in blocked_users/mallory

  // Owner add, replace, and delete of nativePushV1 preserve kdf and sibling
  await assertSucceeds(updateDoc(doc(owner, 'users/push-owner'), { nativePushV1: '1!000000000000000000000000AAAAAAAAAAAAAAAAAAAAAA==' }))
  let snap = await getDoc(doc(owner, 'users/push-owner'))
  expect(snap.data()).toEqual({
    email: 'owner@e2e.test',
    sibling: 'keep-me',
    kdf: { v: 1, salt: SALT },
    nativePushV1: '1!000000000000000000000000AAAAAAAAAAAAAAAAAAAAAA==',
  })

  await assertSucceeds(updateDoc(doc(owner, 'users/push-owner'), { nativePushV1: '1!111111111111111111111111BBBBBBBBBBBBBBBBBBBBBB==' }))
  snap = await getDoc(doc(owner, 'users/push-owner'))
  expect(snap.data()?.nativePushV1).toBe('1!111111111111111111111111BBBBBBBBBBBBBBBBBBBBBB==')
  expect(snap.data()?.kdf).toEqual({ v: 1, salt: SALT })
  expect(snap.data()?.sibling).toBe('keep-me')

  await assertSucceeds(updateDoc(doc(owner, 'users/push-owner'), { nativePushV1: deleteField() }))
  snap = await getDoc(doc(owner, 'users/push-owner'))
  expect('nativePushV1' in (snap.data() ?? {})).toBe(false)
  expect(snap.data()?.kdf).toEqual({ v: 1, salt: SALT })
  expect(snap.data()?.sibling).toBe('keep-me')
  await assertFails(deleteDoc(doc(owner, 'users/push-owner')))

  // Foreign and blocked controls: add on absent field denied, then seed a present field on both
  // targets and verify read, replace, and delete are all denied while leaving the field intact.
  const SEEDED_PUSH = '1!333333333333333333333333DDDDDDDDDDDDDDDDDDDDDD=='
  const ATTACK_PUSH = '1!222222222222222222222222CCCCCCCCCCCCCCCCCCCCCC=='
  for (const [who, db, target] of [
    ['foreign', bob, 'users/push-owner'],
    ['blocked-foreign', mallory, 'users/push-owner'],
    ['blocked-own', mallory, 'users/mallory'],
  ] as const) {
    await assertFails(updateDoc(doc(db, target), { nativePushV1: ATTACK_PUSH })).catch(() => { throw new Error(`${who} add allowed`) })
  }
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore()
    await updateDoc(doc(db, 'users/push-owner'), { nativePushV1: SEEDED_PUSH })
    await updateDoc(doc(db, 'users/mallory'), { nativePushV1: SEEDED_PUSH })
  })
  for (const [who, db, target] of [
    ['foreign', bob, 'users/push-owner'],
    ['blocked-foreign', mallory, 'users/push-owner'],
    ['blocked-own', mallory, 'users/mallory'],
  ] as const) {
    await assertFails(getDoc(doc(db, target))).catch(() => { throw new Error(`${who} read allowed`) })
    await assertFails(updateDoc(doc(db, target), { nativePushV1: ATTACK_PUSH })).catch(() => { throw new Error(`${who} replace allowed`) })
    await assertFails(updateDoc(doc(db, target), { nativePushV1: deleteField() })).catch(() => { throw new Error(`${who} delete allowed`) })
  }
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore()
    expect((await getDoc(doc(db, 'users/push-owner'))).data()?.nativePushV1).toBe(SEEDED_PUSH)
    expect((await getDoc(doc(db, 'users/mallory'))).data()?.nativePushV1).toBe(SEEDED_PUSH)
  })
})

// ---- H0: history and instances are readable ONLY by their authenticated matching owner --------
// Both public read branches (`user == "anonymous"` and non-null `attr.shared`) stay scoped to
// `items`. Every denial check below uses a single-doc get or a query shape the old rule allowed
// (never an unrestricted collection list, which already failed under the old rule).

async function expectDenied(request: Promise<unknown>, message: string) {
  const outcome = await request.then(
    () => 'allowed',
    (e: { code?: string }) => e?.code ?? 'denied'
  )
  expect(outcome, message).toBe('permission-denied')
}

async function expectAllowed<T>(request: Promise<T>, message: string): Promise<T> {
  const result = await request.then(
    value => ({ ok: true as const, value }),
    (e: { code?: string; message?: string }) => ({ ok: false as const, error: e?.code ?? e?.message ?? String(e) })
  )
  expect(result.ok, `${message}${result.ok ? '' : ` (${result.error})`}`).toBe(true)
  if (!result.ok) throw new Error(message)
  return result.value
}

test('H0 history: owner reads both orders and absent-attr rows; signed-out, foreign, blocked and publisher are denied on legacy shared and demo rows', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore()
    await setDoc(doc(db, 'history/h0-shared'), {
      user: 'alice',
      item: 'rules-alice',
      text: 'legacy shared history copy',
      time: 100,
      saved_at: 200,
      attr: { shared: { keys: ['k'], indices: { k: 0 } } },
    })
    await setDoc(doc(db, 'history/h0-priv'), {
      user: 'alice',
      item: 'rules-alice',
      cipher: 'v1:enc-copy',
      text: null,
      attr: null,
      time: 90,
      saved_at: 190,
    })
    await setDoc(doc(db, 'history/h0-noattr'), {
      user: 'alice',
      item: 'rules-alice',
      text: 'legacy copy without attr field',
      time: 80,
    })
    await setDoc(doc(db, 'history/h0-anon'), {
      user: 'anonymous',
      item: 'rules-anon',
      text: 'demo history copy',
      time: 100,
      saved_at: 200,
      attr: null,
    })
    await setDoc(doc(db, 'history/h0-blocked'), {
      user: 'mallory',
      item: 'rules-blocked',
      text: 'blocked owner history copy',
      time: 100,
      saved_at: 200,
      attr: { shared: { keys: ['km'] } },
    })
  })

  const anon = env.unauthenticatedContext().firestore()
  const bob = env.authenticatedContext('bob').firestore()
  const mallory = env.authenticatedContext('mallory').firestore()
  const alice = env.authenticatedContext('alice').firestore()
  const admin = env.authenticatedContext(ADMIN).firestore()

  // Signed-out, foreign, blocked, and publisher clients are denied single reads and shared/demo queries
  for (const [who, db] of [
    ['signed-out', anon],
    ['foreign', bob],
    ['blocked', mallory],
    ['publisher', admin],
  ] as const) {
    await expectDenied(getDoc(doc(db, 'history/h0-shared')), `${who} get on legacy shared history row is denied`)
    await expectDenied(getDoc(doc(db, 'history/h0-priv')), `${who} get on private history row is denied`)
    await expectDenied(getDoc(doc(db, 'history/h0-noattr')), `${who} get on absent-attr history row is denied`)
    await expectDenied(getDoc(doc(db, 'history/h0-anon')), `${who} get on anonymous demo history row is denied`)
    await expectDenied(
      getDocs(query(collection(db, 'history'), where('attr.shared', '!=', null))),
      `${who} query on shared history (attr.shared != null) is denied`
    )
    await expectDenied(
      getDocs(
        query(collection(db, 'history'), where('user', '==', 'alice'), where('attr.shared.keys', 'array-contains', 'k'))
      ),
      `${who} query on shared history by owner and key is denied`
    )
    await expectDenied(
      getDocs(query(collection(db, 'history'), where('user', '==', 'anonymous'))),
      `${who} query on anonymous demo history is denied`
    )
    await expectDenied(
      getDocs(query(collection(db, 'history'), where('user', '==', 'alice'), where('item', '==', 'rules-alice'))),
      `${who} query on alice history is denied`
    )
  }

  // Blocked owner cannot read their own history rows either
  await expectDenied(getDoc(doc(mallory, 'history/h0-blocked')), 'blocked owner get on own history row is denied')
  await expectDenied(
    getDocs(query(collection(mallory, 'history'), where('user', '==', 'mallory'), where('item', '==', 'rules-blocked'))),
    'blocked owner query on own history is denied'
  )

  // Owner reads single rows (shared, encrypted, absent attr) and BOTH last-change query orders
  await expectAllowed(getDoc(doc(alice, 'history/h0-shared')), 'owner get on own legacy shared history row succeeds')
  await expectAllowed(getDoc(doc(alice, 'history/h0-priv')), 'owner get on own encrypted history row succeeds')
  await expectAllowed(getDoc(doc(alice, 'history/h0-noattr')), 'owner get on own absent-attr history row succeeds')
  const stamped = await expectAllowed(
    getDocs(
      query(
        collection(alice, 'history'),
        where('user', '==', 'alice'),
        where('item', '==', 'rules-alice'),
        orderBy('saved_at', 'desc'),
        limit(2)
      )
    ),
    'owner history query ordered by saved_at desc succeeds'
  )
  expect(
    stamped.docs.map(d => d.id),
    'owner saved_at desc history query returns stamped rows in order'
  ).toEqual(['h0-shared', 'h0-priv'])
  const legacy = await expectAllowed(
    getDocs(
      query(
        collection(alice, 'history'),
        where('user', '==', 'alice'),
        where('item', '==', 'rules-alice'),
        orderBy('time', 'desc'),
        limit(6)
      )
    ),
    'owner history query ordered by time desc succeeds'
  )
  expect(
    legacy.docs.map(d => d.id),
    'owner time desc history query returns all three rows including absent-attr row'
  ).toEqual(['h0-shared', 'h0-priv', 'h0-noattr'])

  // Demo writes on history remain allowed for publisher only
  await expectAllowed(
    setDoc(doc(admin, 'history/h0-anon-write'), { user: 'anonymous', item: 'rules-anon', text: 'w', time: 101 }),
    'publisher create on anonymous demo history row succeeds'
  )
  await expectDenied(
    setDoc(doc(bob, 'history/h0-anon-bob'), { user: 'anonymous', item: 'rules-anon', text: 'w', time: 101 }),
    'foreign create on anonymous demo history row is denied'
  )
})

test('H0 instances: owner listener, wake read, gc query and heartbeat succeed; signed-out, foreign, blocked and publisher are denied on shared-marked and demo rows', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore()
    await setDoc(doc(db, 'instances/alice-1000'), {
      user: 'alice',
      init_time: 1000,
      update_time: 2000,
      focus_time: 2000,
    })
    await setDoc(doc(db, 'instances/h0-i-shared'), {
      user: 'alice',
      init_time: 1001,
      update_time: 2001,
      focus_time: 2001,
      attr: { shared: { keys: ['k'] } },
    })
    await setDoc(doc(db, 'instances/h0-i-anon'), {
      user: 'anonymous',
      init_time: 1002,
      update_time: 2002,
    })
    await setDoc(doc(db, 'instances/mallory-1000'), {
      user: 'mallory',
      init_time: 1000,
      update_time: 2000,
      attr: { shared: { keys: ['km'] } },
    })
  })

  const anon = env.unauthenticatedContext().firestore()
  const bob = env.authenticatedContext('bob').firestore()
  const mallory = env.authenticatedContext('mallory').firestore()
  const alice = env.authenticatedContext('alice').firestore()
  const admin = env.authenticatedContext(ADMIN).firestore()

  for (const [who, db] of [
    ['signed-out', anon],
    ['foreign', bob],
    ['blocked', mallory],
    ['publisher', admin],
  ] as const) {
    await expectDenied(getDoc(doc(db, 'instances/alice-1000')), `${who} get on owner instance row is denied`)
    await expectDenied(getDoc(doc(db, 'instances/h0-i-shared')), `${who} get on shared-marked instance row is denied`)
    await expectDenied(getDoc(doc(db, 'instances/h0-i-anon')), `${who} get on anonymous demo instance row is denied`)
    await expectDenied(
      getDocs(query(collection(db, 'instances'), where('attr.shared', '!=', null))),
      `${who} query on shared-marked instances (attr.shared != null) is denied`
    )
    await expectDenied(
      getDocs(
        query(collection(db, 'instances'), where('user', '==', 'alice'), where('attr.shared.keys', 'array-contains', 'k'))
      ),
      `${who} query on shared-marked instances by owner and key is denied`
    )
    await expectDenied(
      getDocs(query(collection(db, 'instances'), where('user', '==', 'anonymous'))),
      `${who} query on anonymous demo instances is denied`
    )
    await expectDenied(
      getDocs(
        query(
          collection(db, 'instances'),
          where('user', '==', 'alice'),
          where('update_time', '>', 0),
          orderBy('update_time', 'desc')
        )
      ),
      `${who} query on alice instances listener shape is denied`
    )
  }

  // Blocked owner denied on own instance read & listener query
  await expectDenied(getDoc(doc(mallory, 'instances/mallory-1000')), 'blocked owner get on own instance row is denied')
  await expectDenied(
    getDocs(
      query(
        collection(mallory, 'instances'),
        where('user', '==', 'mallory'),
        where('update_time', '>', 0),
        orderBy('update_time', 'desc')
      )
    ),
    'blocked owner instances listener query is denied'
  )

  // Owner wake read, listener query, /_gc duplicate query, and heartbeat write all succeed
  await expectAllowed(getDoc(doc(alice, 'instances/alice-1000')), 'owner wake get on own absent-attr instance succeeds')
  const live = await expectAllowed(
    getDocs(
      query(
        collection(alice, 'instances'),
        where('user', '==', 'alice'),
        where('update_time', '>', 1500),
        orderBy('update_time', 'desc')
      )
    ),
    'owner instances listener query succeeds'
  )
  expect(
    live.docs.map(d => d.id),
    'owner instances listener returns own live instances in descending update_time order'
  ).toEqual(['h0-i-shared', 'alice-1000'])
  await expectAllowed(
    getDocs(
      query(
        collection(alice, 'instances'),
        where('user', '==', 'alice'),
        where('update_time', '>=', 2000),
        orderBy('update_time', 'desc')
      )
    ),
    'owner /_gc duplicate-cleanup instances query succeeds'
  )
  await expectAllowed(
    setDoc(doc(alice, 'instances/alice-1000'), {
      user: 'alice',
      init_time: 1000,
      update_time: 2500,
      focus_time: 2500,
    }),
    'owner instance heartbeat setDoc succeeds'
  )
  await expectDenied(
    setDoc(doc(bob, 'instances/alice-1000'), {
      user: 'alice',
      init_time: 1000,
      update_time: 2600,
      focus_time: 2600,
    }),
    'foreign instance heartbeat overwrite is denied'
  )
})

test('H0 items preserved: shared-page query, anonymous demo query and absent-attr owner read stay intact', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    await setDoc(doc(ctx.firestore(), 'items/h0-alice-noattr'), { user: 'alice', text: 'no attr item', time: 1 })
  })

  const anon = env.unauthenticatedContext().firestore()
  const bob = env.authenticatedContext('bob').firestore()
  const mallory = env.authenticatedContext('mallory').firestore()
  const alice = env.authenticatedContext('alice').firestore()

  // Shared-page query stays allowed for signed-out, foreign, and owner; denied for blocked
  for (const [who, db] of [
    ['signed-out', anon],
    ['foreign', bob],
    ['owner', alice],
  ] as const) {
    const shared = await expectAllowed(
      getDocs(
        query(collection(db, 'items'), where('user', '==', 'alice'), where('attr.shared.keys', 'array-contains', 'k'))
      ),
      `${who} shared-page items query succeeds`
    )
    expect(shared.docs.map(d => d.id), `${who} shared-page query returns shared item`).toEqual(['rules-shared'])
    const demo = await expectAllowed(
      getDocs(query(collection(db, 'items'), where('user', '==', 'anonymous'), orderBy('time', 'desc'))),
      `${who} anonymous demo items query succeeds`
    )
    expect(demo.docs.some(d => d.id === 'rules-anon'), `${who} demo items query includes seeded demo item`).toBe(true)
  }
  await expectDenied(
    getDocs(
      query(collection(mallory, 'items'), where('user', '==', 'alice'), where('attr.shared.keys', 'array-contains', 'k'))
    ),
    'blocked user shared-page items query is denied'
  )
  await expectDenied(
    getDocs(query(collection(mallory, 'items'), where('user', '==', 'anonymous'), orderBy('time', 'desc'))),
    'blocked user anonymous demo items query is denied'
  )

  // Absent-attr item stays owner-only
  await expectAllowed(getDoc(doc(alice, 'items/h0-alice-noattr')), 'owner get on absent-attr item succeeds')
  await expectDenied(getDoc(doc(anon, 'items/h0-alice-noattr')), 'signed-out get on absent-attr item is denied')
  await expectDenied(getDoc(doc(bob, 'items/h0-alice-noattr')), 'foreign get on absent-attr item is denied')
  await expectDenied(getDoc(doc(mallory, 'items/h0-alice-noattr')), 'blocked get on absent-attr item is denied')
})

// ---- Slice 2: Storage rules (personal public uploads are fetchable by known path, not listable) --
// The Storage emulator evaluates cross-service `firestore.exists(/databases/(default)/documents/blocked_users/...)`
// against the emulator's active project (`olcanswiki`, from `.firebaserc`). Using that single project
// for both Firestore and Storage makes blocked-user enforcement real; this row seeds only its own
// unique blocked-user doc and storage paths and cleans them up in `finally` without touching seeded items.

async function expectStorageDenied(request: Promise<unknown>, message: string) {
  const outcome = await request.then(
    () => 'allowed',
    (e: { code?: string }) => e?.code ?? 'denied'
  )
  expect(outcome, message).toBe('storage/unauthorized')
}

test('Storage rules: personal uploads/public allows get only to visitors (no list), keeps owner and demo list, and denies blocked users', async () => {
  const STORAGE_PROJECT = 'olcanswiki'
  const OWNER = 'rules-storage-alice'
  const FOREIGN = 'rules-storage-bob'
  const BLOCKED = 'rules-storage-mallory'
  const rulesText = readFileSync('firestore.rules', 'utf8')
  const storageEnv = await initializeTestEnvironment({
    projectId: STORAGE_PROJECT,
    firestore: { rules: rulesText, host: '127.0.0.1', port: 8080 },
    storage: { rules: rulesText, host: '127.0.0.1', port: 9199 },
  })

  const seededObjects = [
    `${OWNER}/images/img-priv`,
    `${OWNER}/uploads/private.txt`,
    `${OWNER}/uploads/public/images/img-pub`,
    `${OWNER}/uploads/public/note-pub.txt`,
    `${BLOCKED}/uploads/public/images/img-blocked`,
    'anonymous/images/rules-storage-anon-img',
    'anonymous/uploads/public/rules-storage-demo.txt',
  ]
  const createdObjects = [
    `${OWNER}/uploads/public/owner-write.txt`,
    'anonymous/uploads/public/rules-storage-pub-write.txt',
  ]

  try {
    await storageEnv.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(), `blocked_users/${BLOCKED}`), { time: 1 })
      const st = ctx.storage()
      for (const path of seededObjects) {
        await uploadBytes(ref(st, path), new TextEncoder().encode(`body:${path}`))
      }
    })

    const anon = storageEnv.unauthenticatedContext().storage()
    const bob = storageEnv.authenticatedContext(FOREIGN).storage()
    const alice = storageEnv.authenticatedContext(OWNER).storage()
    const mallory = storageEnv.authenticatedContext(BLOCKED).storage()
    const admin = storageEnv.authenticatedContext(ADMIN).storage()

    // 1. Personal uploads/public: signed-out and foreign clients can fetch known files, CANNOT list or write
    for (const [who, st] of [
      ['signed-out', anon],
      ['foreign', bob],
    ] as const) {
      const bytes = await expectAllowed(
        getBytes(ref(st, `${OWNER}/uploads/public/images/img-pub`)),
        `${who} get on personal uploads/public image succeeds`
      )
      expect(bytes.byteLength, `${who} fetched personal uploads/public image bytes`).toBeGreaterThan(0)
      await expectAllowed(
        getMetadata(ref(st, `${OWNER}/uploads/public/note-pub.txt`)),
        `${who} getMetadata on personal uploads/public file succeeds`
      )
      await expectStorageDenied(
        listAll(ref(st, `${OWNER}/uploads/public`)),
        `${who} listAll on personal uploads/public root is denied`
      )
      await expectStorageDenied(
        listAll(ref(st, `${OWNER}/uploads/public/images`)),
        `${who} listAll on personal uploads/public/images is denied`
      )
      await expectStorageDenied(
        uploadBytes(ref(st, `${OWNER}/uploads/public/hijack.txt`), new TextEncoder().encode('x')),
        `${who} write to personal uploads/public is denied`
      )
      await expectStorageDenied(
        deleteObject(ref(st, `${OWNER}/uploads/public/note-pub.txt`)),
        `${who} delete on personal uploads/public is denied`
      )
    }

    // 2. Owner retains full get, list, write, and delete on personal uploads/public (via overlapping /{owner}/uploads/{path=**})
    await expectAllowed(
      getBytes(ref(alice, `${OWNER}/uploads/public/images/img-pub`)),
      'owner get on personal uploads/public image succeeds'
    )
    const ownerPublicList = await expectAllowed(
      listAll(ref(alice, `${OWNER}/uploads/public/images`)),
      'owner listAll on personal uploads/public/images succeeds'
    )
    expect(
      ownerPublicList.items.map(i => i.fullPath),
      'owner listAll returns personal public image'
    ).toEqual([`${OWNER}/uploads/public/images/img-pub`])
    await expectAllowed(
      listAll(ref(alice, `${OWNER}/uploads/public`)),
      'owner listAll on personal uploads/public root succeeds'
    )
    await expectAllowed(
      uploadBytes(ref(alice, `${OWNER}/uploads/public/owner-write.txt`), new TextEncoder().encode('ok')),
      'owner write to personal uploads/public succeeds'
    )
    await expectAllowed(
      deleteObject(ref(alice, `${OWNER}/uploads/public/owner-write.txt`)),
      'owner delete on personal uploads/public succeeds'
    )

    // 3. Private personal scopes stay owner-only (both get and list)
    await expectAllowed(getBytes(ref(alice, `${OWNER}/images/img-priv`)), 'owner get on private image succeeds')
    await expectAllowed(listAll(ref(alice, `${OWNER}/images`)), 'owner listAll on private images succeeds')
    await expectAllowed(getBytes(ref(alice, `${OWNER}/uploads/private.txt`)), 'owner get on private upload succeeds')
    for (const [who, st] of [
      ['signed-out', anon],
      ['foreign', bob],
      ['blocked', mallory],
    ] as const) {
      await expectStorageDenied(getBytes(ref(st, `${OWNER}/images/img-priv`)), `${who} get on private image is denied`)
      await expectStorageDenied(listAll(ref(st, `${OWNER}/images`)), `${who} listAll on private images is denied`)
      await expectStorageDenied(
        getBytes(ref(st, `${OWNER}/uploads/private.txt`)),
        `${who} get on private upload is denied`
      )
      await expectStorageDenied(listAll(ref(st, `${OWNER}/uploads`)), `${who} listAll on private uploads is denied`)
    }

    // 4. Demo (`anonymous`) scope: signed-out and unblocked signed-in keep get AND list via overlapping /{owner}/uploads/{path=**}; only publisher writes
    for (const [who, st] of [
      ['signed-out', anon],
      ['foreign', bob],
    ] as const) {
      await expectAllowed(
        getBytes(ref(st, 'anonymous/images/rules-storage-anon-img')),
        `${who} get on anonymous image succeeds`
      )
      await expectAllowed(
        getBytes(ref(st, 'anonymous/uploads/public/rules-storage-demo.txt')),
        `${who} get on anonymous uploads/public file succeeds`
      )
      const demoList = await expectAllowed(
        listAll(ref(st, 'anonymous/uploads/public')),
        `${who} listAll on anonymous uploads/public succeeds via overlapping rule`
      )
      expect(
        demoList.items.map(i => i.fullPath),
        `${who} listAll on anonymous uploads/public includes seeded demo file`
      ).toContain('anonymous/uploads/public/rules-storage-demo.txt')
      await expectStorageDenied(
        uploadBytes(ref(st, 'anonymous/uploads/public/rules-storage-bob.txt'), new TextEncoder().encode('x')),
        `${who} write to anonymous uploads/public is denied`
      )
    }
    await expectAllowed(
      uploadBytes(ref(admin, 'anonymous/uploads/public/rules-storage-pub-write.txt'), new TextEncoder().encode('ok')),
      'publisher write to anonymous uploads/public succeeds'
    )
    await expectAllowed(
      deleteObject(ref(admin, 'anonymous/uploads/public/rules-storage-pub-write.txt')),
      'publisher delete on anonymous uploads/public succeeds'
    )

    // 5. Blocked identity (verified in the SAME emulator project `olcanswiki`): denied across personal, own, and demo public scopes
    await expectStorageDenied(
      getBytes(ref(mallory, `${OWNER}/uploads/public/images/img-pub`)),
      'blocked user get on foreign personal uploads/public image is denied'
    )
    await expectStorageDenied(
      listAll(ref(mallory, `${OWNER}/uploads/public/images`)),
      'blocked user listAll on foreign personal uploads/public/images is denied'
    )
    await expectStorageDenied(
      getBytes(ref(mallory, `${BLOCKED}/uploads/public/images/img-blocked`)),
      'blocked owner get on own uploads/public image is denied'
    )
    await expectStorageDenied(
      listAll(ref(mallory, `${BLOCKED}/uploads/public/images`)),
      'blocked owner listAll on own uploads/public/images is denied'
    )
    await expectStorageDenied(
      getBytes(ref(mallory, 'anonymous/uploads/public/rules-storage-demo.txt')),
      'blocked user get on anonymous uploads/public file is denied'
    )
    await expectStorageDenied(
      listAll(ref(mallory, 'anonymous/uploads/public')),
      'blocked user listAll on anonymous uploads/public is denied'
    )
  } finally {
    await storageEnv
      .withSecurityRulesDisabled(async ctx => {
        await deleteDoc(doc(ctx.firestore(), `blocked_users/${BLOCKED}`)).catch(() => {})
        const st = ctx.storage()
        for (const path of [...seededObjects, ...createdObjects]) {
          await deleteObject(ref(st, path)).catch(() => {})
        }
      })
      .catch(() => {})
    await storageEnv.cleanup()
  }
})
