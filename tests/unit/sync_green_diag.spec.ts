import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import {
  SYNC_GREEN_DIAG,
  SYNC_GREEN_DIAG_RE,
  SYNC_GREEN_DIAG_V1_RE,
  createSaveTaskCounter,
  isPersonalOwner,
  type PersonalOwnerState,
} from '../../src/sync_green_diag.js'

test('sync green diagnostic: historical green1 and green2 readers accept valid records and reject malformed lines', () => {
  expect(SYNC_GREEN_DIAG.maxLines).toBe(8)
  expect(SYNC_GREEN_DIAG.maxDelayMs).toBe(9_999_999)
  expect(SYNC_GREEN_DIAG.endIso).toBe('2027-01-08T08:00:00Z')
  expect(SYNC_GREEN_DIAG.endMs).toBe(Date.parse('2027-01-08T08:00:00Z'))

  const validV2 = [
    'green2 at=1766700000000 d=2761 r=shown w=- wait=1 saves=0',
    'green2 at=0 d=0 r=display-blocked w=- wait=0 saves=unknown',
    'green2 at=1766700000000 d=42 r=receipt-blocked w=- wait=1 saves=1',
    'green2 at=1000 d=1 r=work-blocked w=other wait=0 saves=0',
    'green2 at=1000 d=3 r=work-blocked w=ops wait=1 saves=multi',
    'green2 at=1000 d=4 r=work-blocked w=pr wait=0 saves=unknown',
    'green2 at=1000 d=5 r=work-blocked w=def wait=1 saves=0',
    'green2 at=1000 d=6 r=work-blocked w=ops,pr wait=0 saves=1',
    'green2 at=1000 d=7 r=work-blocked w=ops,def wait=1 saves=multi',
    'green2 at=1000 d=8 r=work-blocked w=pr,def wait=0 saves=unknown',
    'green2 at=1000 d=9 r=work-blocked w=ops,pr,def wait=1 saves=1',
    `green2 at=${SYNC_GREEN_DIAG.endMs} d=9999999 r=work-blocked w=ops,pr,def wait=1 saves=unknown`,
    `green2 at=${SYNC_GREEN_DIAG.endMs} d=9999999 r=shown w=- wait=0 saves=multi`,
  ]
  for (const line of validV2) {
    expect(line.length).toBeLessThan(200)
    expect(SYNC_GREEN_DIAG_RE.test(line), line).toBe(true)
    expect(SYNC_GREEN_DIAG_V1_RE.test(line), line).toBe(false)
  }

  const invalidV2 = [
    'green1 at=100 d=0 r=shown w=-',
    'green2 at=100 d=0 r=shown w=-',
    'green2 at=100 d=0 r=shown w=- wait=0',
    'green2 at=100 d=0 r=shown w=- saves=0 wait=0',
    'green2 at=100 d=0 r=shown w=- wait=? saves=0',
    'green2 at=100 d=0 r=shown w=- wait=2 saves=0',
    'green2 at=100 d=0 r=shown w=- wait=0 saves=2',
    'green2 at=100 d=0 r=shown w=- wait=0 saves=-',
    'green2 at=01 d=0 r=shown w=- wait=0 saves=0',
    'green2 at=100 d=01 r=shown w=- wait=0 saves=0',
    'green2 at=-1 d=0 r=shown w=- wait=0 saves=0',
    'green2 at=100 d=-1 r=shown w=- wait=0 saves=0',
    'green2 at=10000000000000 d=0 r=shown w=- wait=0 saves=0',
    'green2 at=100 d=10000000 r=shown w=- wait=0 saves=0',
    'green2 at=100 d=0 r=shown w=ops wait=0 saves=0',
    'green2 at=100 d=0 r=display-blocked w=other wait=0 saves=0',
    'green2 at=100 d=0 r=receipt-blocked w=def wait=0 saves=0',
    'green2 at=100 d=0 r=work-blocked w=- wait=0 saves=0',
    'green2 at=100 d=0 r=work-blocked w=pr,ops wait=0 saves=0',
    'green2 at=100 d=0 r=work-blocked w=ops,ops wait=0 saves=0',
    'green2 at=100 d=0 r=work-blocked w=ops,other wait=0 saves=0',
    'green2 at=100 d=0 r=unknown w=- wait=0 saves=0',
    'green2 at=100 d=0 r=shown w=- wait=0 saves=0 extra',
    ' green2 at=100 d=0 r=shown w=- wait=0 saves=0',
    'green2 at=100 d=0 r=shown w=- wait=0 saves=0\n',
  ]
  for (const bad of invalidV2) {
    expect(SYNC_GREEN_DIAG_RE.test(bad), bad).toBe(false)
  }

  for (const line of ['green1 at=1766700000000 d=2761 r=shown w=-', 'green1 at=1000 d=9 r=work-blocked w=ops,pr,def']) {
    expect(SYNC_GREEN_DIAG_V1_RE.test(line), line).toBe(true)
    expect(SYNC_GREEN_DIAG_RE.test(line), line).toBe(false)
  }
  for (const bad of ['green2 at=100 d=0 r=shown w=-', 'green1 at=100 d=0 r=shown w=- wait=0 saves=0', 'green1 at=100 d=0 r=work-blocked w=-']) {
    expect(SYNC_GREEN_DIAG_V1_RE.test(bad), bad).toBe(false)
  }
})

test('sync green diagnostic: personal owner check requires live current user, no departure, and signed-in personal context', () => {
  const OWNER = 'owner_test_uid'
  const OTHER = 'visitor_test_uid'
  const valid: PersonalOwnerState = {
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
  }

  expect(isPersonalOwner(valid)).toBe(true)

  const refused: readonly [string, Partial<PersonalOwnerState>][] = [
    ['missing current user (null)', { currentUid: null }],
    ['missing current user (undefined)', { currentUid: undefined }],
    ['different current user', { currentUid: OTHER }],
    ['departed document', { accountLeft: true }],
    ['unresolved auth', { authStateReceived: false }],
    ['missing confirmed uid', { confirmedUid: null }],
    ['different confirmed uid', { confirmedUid: OTHER }],
    ['missing acting uid', { actingUid: null }],
    ['different acting uid', { actingUid: OTHER }],
    ['empty owner uid', { ownerUid: '', confirmedUid: '', currentUid: '', actingUid: '' }],
    ['not signed in', { signedIn: false }],
    ['fixed view', { fixed: true }],
    ['shared origin', { sharedOrigin: true }],
    ['admin mode', { admin: true }],
    ['anonymous account', { anonymous: true }],
    ['readonly mode', { readonly: true }],
    ['signing in', { signingIn: true }],
    ['signing out', { signingOut: true }],
    ['signed out', { signedOut: true }],
  ]
  for (const [label, patch] of refused) {
    const state: PersonalOwnerState = { ...valid, ...patch }
    expect(isPersonalOwner(state), label).toBe(false)
  }
})

test('sync green diagnostic: save-task counter observes rejection before manual release and counts silent saves at enqueue', async () => {
  const c = createSaveTaskCounter()
  const r1 = c.begin()
  const r2 = c.begin()
  expect(c.count()).toBe(2)

  // Observe rejection directly in finally BEFORE any manual release call
  await Promise.reject(new Error('fail'))
    .finally(r1)
    .catch(() => {})
  expect(c.count(), 'rejection decrements counter before manual release').toBe(1)
  r1()
  expect(c.count(), 'repeat release after rejection is idempotent').toBe(1)

  await Promise.resolve().finally(r2)
  expect(c.count(), 'resolution decrements counter before manual release').toBe(0)
  r2()
  expect(c.count(), 'repeat release after resolution is idempotent').toBe(0)

  // Native admission wiring (enqueue & drain of normal/silent saves through real saveItem are proved in sync_bar_proof.spec.ts)
  const src = readFileSync(new URL('../../src/routes/index.svelte', import.meta.url), 'utf8')
  expect(src).toMatch(/const saveTasks = createSaveTaskCounter\(\)/)
  expect(src).toMatch(/function hasBackgroundBlocker\(\): boolean \{[\s\S]{0,200}saveTasks\.count\(\) > 0/)
})
