import { expect, test } from '@playwright/test'
import { authStateAction, permissionDeniedAction, promptRequiredInput, runFixedRetryPrompt, runNewPhrasePrompt, type AuthStateFacts } from '../../src/session.js'

// table tests for the auth-state decision (see src/session.ts); each case documents a session
// transition the callback in index.svelte acts on

const base: AuthStateFacts = {
  signingIn: false,
  signingOut: false,
  authStateReceived: false,
  hasUser: true,
  anonymous: false,
}

const cases: [string, Partial<AuthStateFacts>, ReturnType<typeof authStateAction>][] = [
  ['a user on first auth state applies', {}, 'apply_user'],
  ['no user on the anonymous page starts the signed-out visitor', { hasUser: false, anonymous: true }, 'anonymous'],
  ['no user on a personal page offers retry', { hasUser: false }, 'signin_failed'],
  // sign-in/out flows in this tab end in a reload; their auth events are not external changes
  ['events during sign-in are ignored', { signingIn: true }, 'ignore_transition'],
  ['events during sign-out are ignored', { signingOut: true, hasUser: false }, 'ignore_transition'],
  // any auth change after this page load initialized is external (another tab): re-enter clean
  ['a second auth state reloads', { authStateReceived: true }, 'reload'],
  [
    'a second auth state reloads even without a user',
    { authStateReceived: true, hasUser: false, anonymous: true },
    'reload',
  ],
  // the in-tab flows win over staleness: a mid-sign-out event never triggers the reload branch
  [
    'sign-out in progress beats the external-change reload',
    { signingOut: true, authStateReceived: true },
    'ignore_transition',
  ],
]

for (const [name, overrides, expected] of cases)
  test(name, () => {
    expect(authStateAction({ ...base, ...overrides })).toBe(expected)
  })

test('permissionDeniedAction covers personal and publisher sessions while excluding anonymous visitors', () => {
  expect(permissionDeniedAction({ hasConfirmedUser: true, hasCurrentUser: false, accountLeft: false })).toBe('expired_session')
  expect(permissionDeniedAction({ hasConfirmedUser: true, hasCurrentUser: true, accountLeft: true })).toBe('expired_session')
  expect(permissionDeniedAction({ hasConfirmedUser: true, hasCurrentUser: true, accountLeft: false })).toBe('activation_required')
  expect(permissionDeniedAction({ hasConfirmedUser: false, hasCurrentUser: false, accountLeft: false })).toBe('activation_required')
  expect(permissionDeniedAction({ hasConfirmedUser: false, hasCurrentUser: false, accountLeft: true })).toBe('activation_required')
})

test('runFixedRetryPrompt: only literal false enters discard guard; Try Again and programmatic close retry safely', async () => {
  let discardCalls = 0
  const askDiscard = (res: boolean) => async () => { discardCalls++; return res }

  expect(await runFixedRetryPrompt(async () => true, askDiscard(true)), 'Try Again retries without warning').toBe(true)
  expect(await runFixedRetryPrompt(async () => undefined, askDiscard(true)), 'programmatic close retries safely').toBe(true)
  expect(discardCalls, 'no discard warning for Try Again or programmatic close').toBe(0)

  expect(await runFixedRetryPrompt(async () => false, askDiscard(false)), 'Cancel + Back retries').toBe(true)
  expect(await runFixedRetryPrompt(async () => false, askDiscard(true)), 'Cancel + Sign Out & Discard signs out').toBe(false)
  expect(discardCalls, 'discard guard consulted on both literal-false cancels').toBe(2)
})

test('runNewPhrasePrompt and promptRequiredInput: mismatch scopes attempts and Back reopens the same prompt', async () => {
  const next = <T>(q: T[], label: string): T => {
    if (!q.length) throw new Error(`unexpected extra ${label} prompt`)
    return q.shift()!
  }
  // Exact Hold 4 sequence: choose X, confirm Y, mismatch, choose Y, cancel confirm, Back -> must re-ask confirm (not return Y)
  const chooses: (string | null)[] = ['', 'X', 'Y']
  const confirms: (string | null)[] = ['Y', null, 'Y']
  const discards: boolean[] = [false]
  let mismatches = 0
  const chosen = await runNewPhrasePrompt({
    askChoose: async () => next(chooses, 'choose'),
    askConfirm: async () => next(confirms, 'confirm'),
    reportMismatch: async () => { mismatches++ },
    askDiscard: async () => next(discards, 'discard'),
  })
  expect(chosen, 'completed after reopening confirmation').toBe('Y')
  expect([chooses.length, confirms.length, discards.length, mismatches], 'all scripted steps consumed').toEqual([0, 0, 0, 1])

  // Cancel confirm + explicit discard returns null
  const abortChoose: (string | null)[] = ['secret']
  const abortConfirm: (string | null)[] = [null]
  const abortDiscard = [true]
  const aborted = await runNewPhrasePrompt({
    askChoose: async () => next(abortChoose, 'abort choose'),
    askConfirm: async () => next(abortConfirm, 'abort confirm'),
    reportMismatch: async () => { throw new Error('unexpected mismatch') },
    askDiscard: async () => next(abortDiscard, 'abort discard'),
  })
  expect(aborted, 'explicit discard returns null').toBeNull()
  expect([abortChoose.length, abortConfirm.length, abortDiscard.length]).toEqual([0, 0, 0])

  // Existing phrase prompt: cancel + Back reopens, then cancel + discard returns null
  const inputs: (string | null)[] = [null, null]
  const decisions = [false, true]
  expect(
    await promptRequiredInput(async () => next(inputs, 'existing input'), async () => next(decisions, 'existing discard')),
    'Back then discard'
  ).toBeNull()
  expect([inputs.length, decisions.length]).toEqual([0, 0])
})
