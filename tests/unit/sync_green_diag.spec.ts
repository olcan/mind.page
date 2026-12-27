import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import { createSyncSign, type SyncSignContext, type SyncSignGreenDecision, type SyncSignWakeSaves } from '../../src/sync_sign.js'
import {
  SYNC_GREEN_DIAG,
  SYNC_GREEN_DIAG_RE,
  SYNC_GREEN_DIAG_V1_RE,
  createSaveTaskCounter,
  createSyncGreenDiag,
  formatSyncGreenDecision,
  isPersonalOwner,
  type PersonalOwnerState,
  type SyncGreenWorkFlags,
} from '../../src/sync_green_diag.js'

const LIVE: SyncSignContext = { eligible: true, visible: true, suppressed: false }

test('sync green diagnostic: grammar, field ranges, work flags, and negative grammar checks', () => {
  expect(SYNC_GREEN_DIAG.maxLines).toBe(8)
  expect(SYNC_GREEN_DIAG.maxDelayMs).toBe(9_999_999)
  expect(SYNC_GREEN_DIAG.endIso).toBe('2027-01-08T08:00:00Z')
  expect(SYNC_GREEN_DIAG.endMs).toBe(Date.parse('2027-01-08T08:00:00Z'))

  // All 4 results, wait=0/1, saves=0/1/multi/unknown, and non-work-blocked always emit w=- (even if work flags are passed)
  const cases: readonly [SyncSignGreenDecision, SyncGreenWorkFlags | undefined, string][] = [
    [{ wakeAt: 1766700000000, delayMs: 2761, result: 'shown', waitActive: true, wakeSaves: '0' }, { ops: true, pr: true, def: true }, 'green2 at=1766700000000 d=2761 r=shown w=- wait=1 saves=0'],
    [{ wakeAt: 0, delayMs: 0, result: 'display-blocked', waitActive: false, wakeSaves: 'unknown' }, { ops: true }, 'green2 at=0 d=0 r=display-blocked w=- wait=0 saves=unknown'],
    [{ wakeAt: 1766700000000, delayMs: 42, result: 'receipt-blocked', waitActive: true, wakeSaves: '1' }, { def: true }, 'green2 at=1766700000000 d=42 r=receipt-blocked w=- wait=1 saves=1'],
    // All 8 work-flag combinations on work-blocked
    [{ wakeAt: 1000, delayMs: 1, result: 'work-blocked', waitActive: false, wakeSaves: '0' }, undefined, 'green2 at=1000 d=1 r=work-blocked w=other wait=0 saves=0'],
    [{ wakeAt: 1000, delayMs: 2, result: 'work-blocked', waitActive: true, wakeSaves: '1' }, { ops: false, pr: false, def: false }, 'green2 at=1000 d=2 r=work-blocked w=other wait=1 saves=1'],
    [{ wakeAt: 1000, delayMs: 3, result: 'work-blocked', waitActive: true, wakeSaves: 'multi' }, { ops: true }, 'green2 at=1000 d=3 r=work-blocked w=ops wait=1 saves=multi'],
    [{ wakeAt: 1000, delayMs: 4, result: 'work-blocked', waitActive: false, wakeSaves: 'unknown' }, { pr: true }, 'green2 at=1000 d=4 r=work-blocked w=pr wait=0 saves=unknown'],
    [{ wakeAt: 1000, delayMs: 5, result: 'work-blocked', waitActive: true, wakeSaves: '0' }, { def: true }, 'green2 at=1000 d=5 r=work-blocked w=def wait=1 saves=0'],
    [{ wakeAt: 1000, delayMs: 6, result: 'work-blocked', waitActive: false, wakeSaves: '1' }, { ops: true, pr: true }, 'green2 at=1000 d=6 r=work-blocked w=ops,pr wait=0 saves=1'],
    [{ wakeAt: 1000, delayMs: 7, result: 'work-blocked', waitActive: true, wakeSaves: 'multi' }, { ops: true, def: true }, 'green2 at=1000 d=7 r=work-blocked w=ops,def wait=1 saves=multi'],
    [{ wakeAt: 1000, delayMs: 8, result: 'work-blocked', waitActive: false, wakeSaves: 'unknown' }, { pr: true, def: true }, 'green2 at=1000 d=8 r=work-blocked w=pr,def wait=0 saves=unknown'],
    [{ wakeAt: 1000, delayMs: 9, result: 'work-blocked', waitActive: true, wakeSaves: '1' }, { ops: true, pr: true, def: true }, 'green2 at=1000 d=9 r=work-blocked w=ops,pr,def wait=1 saves=1'],
    // Clamping, rounding, -0, NaN, Infinity, upper bounds
    [{ wakeAt: -0.2, delayMs: -5, result: 'shown', waitActive: false, wakeSaves: '0' }, undefined, 'green2 at=0 d=0 r=shown w=- wait=0 saves=0'],
    [{ wakeAt: Number.NaN, delayMs: Number.NaN, result: 'shown', waitActive: false, wakeSaves: '0' }, undefined, 'green2 at=0 d=0 r=shown w=- wait=0 saves=0'],
    [{ wakeAt: -Infinity, delayMs: -Infinity, result: 'shown', waitActive: false, wakeSaves: '0' }, undefined, 'green2 at=0 d=0 r=shown w=- wait=0 saves=0'],
    [{ wakeAt: Infinity, delayMs: Infinity, result: 'work-blocked', waitActive: true, wakeSaves: 'unknown' }, { ops: true, pr: true, def: true }, `green2 at=${SYNC_GREEN_DIAG.endMs} d=9999999 r=work-blocked w=ops,pr,def wait=1 saves=unknown`],
    [{ wakeAt: SYNC_GREEN_DIAG.endMs + 500, delayMs: 12_000_000, result: 'shown', waitActive: false, wakeSaves: 'multi' }, undefined, `green2 at=${SYNC_GREEN_DIAG.endMs} d=9999999 r=shown w=- wait=0 saves=multi`],
    [{ wakeAt: 1234.6, delayMs: 2761.4, result: 'shown', waitActive: true, wakeSaves: '1' }, undefined, 'green2 at=1235 d=2761 r=shown w=- wait=1 saves=1'],
  ]
  for (const [decision, flags, expected] of cases) {
    const line = formatSyncGreenDecision(decision, flags)
    expect(line).toBe(expected)
    expect(line.length).toBeLessThan(200)
    expect(SYNC_GREEN_DIAG_RE.test(line)).toBe(true)
    expect(SYNC_GREEN_DIAG_V1_RE.test(line)).toBe(false)
  }

  const invalid = [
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
  for (const bad of invalid) {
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

test('sync green diagnostic: owner-only gate, cap, expiry boundary, lazy work flags, and error isolation', () => {
  const beforeEnd = SYNC_GREEN_DIAG.endMs - 1
  const sample: SyncSignGreenDecision = { wakeAt: beforeEnd - 500, delayMs: 250, result: 'shown', waitActive: false, wakeSaves: '0' }

  // 1. Owner-only: non-owner, throwing, or non-boolean truthy emits nothing, reads neither clock nor work flags, and does not spend cap
  {
    let owner: unknown = false
    let wallReads = 0
    let flagReads = 0
    const lines: string[] = []
    const diag = createSyncGreenDiag({
      sink: line => lines.push(line),
      isOwner: () => owner as boolean,
      readWorkFlags: () => {
        flagReads++
        return { ops: true }
      },
      wallNow: () => {
        wallReads++
        return beforeEnd
      },
    })
    diag({ ...sample, result: 'work-blocked' })
    owner = 1
    diag({ ...sample, result: 'work-blocked' })
    expect(lines).toEqual([])
    expect(wallReads).toBe(0)
    expect(flagReads).toBe(0)

    // Turning owner on still has full cap available
    owner = true
    diag({ ...sample, result: 'work-blocked' })
    expect(lines).toEqual([`green2 at=${sample.wakeAt} d=250 r=work-blocked w=ops wait=0 saves=0`])
    expect(wallReads).toBe(1)
    expect(flagReads).toBe(1)

    const throwOwnerLines: string[] = []
    const throwOwner = createSyncGreenDiag({
      sink: l => throwOwnerLines.push(l),
      isOwner: () => {
        throw new Error('auth unavailable')
      },
      wallNow: () => beforeEnd,
    })
    throwOwner(sample)
    expect(throwOwnerLines).toEqual([])
  }

  // 2. Cap: emits exactly maxLines (8) per document; 9th+ suppressed without reading owner, clock, or work flags
  {
    let ownerChecks = 0
    let flagReads = 0
    const lines: string[] = []
    const diag = createSyncGreenDiag({
      sink: l => lines.push(l),
      isOwner: () => {
        ownerChecks++
        return true
      },
      readWorkFlags: () => {
        flagReads++
        return { ops: true, pr: true }
      },
      wallNow: () => beforeEnd,
    })
    for (let i = 0; i < SYNC_GREEN_DIAG.maxLines + 3; i++) {
      diag({ wakeAt: 10_000 + i, delayMs: i, result: 'work-blocked', waitActive: true, wakeSaves: '1' })
    }
    expect(lines).toHaveLength(SYNC_GREEN_DIAG.maxLines)
    expect(lines[0]).toBe('green2 at=10000 d=0 r=work-blocked w=ops,pr wait=1 saves=1')
    expect(lines[SYNC_GREEN_DIAG.maxLines - 1]).toBe(
      `green2 at=${10_000 + SYNC_GREEN_DIAG.maxLines - 1} d=${SYNC_GREEN_DIAG.maxLines - 1} r=work-blocked w=ops,pr wait=1 saves=1`,
    )
    expect(ownerChecks).toBe(SYNC_GREEN_DIAG.maxLines)
    expect(flagReads).toBe(SYNC_GREEN_DIAG.maxLines)
  }

  // 3. Expiry: emits at endMs - 1, stops at endMs, endMs + 1, NaN, Infinity, or throwing wallNow
  {
    let now = SYNC_GREEN_DIAG.endMs - 1
    let flagReads = 0
    const lines: string[] = []
    const diag = createSyncGreenDiag({
      sink: l => lines.push(l),
      isOwner: () => true,
      readWorkFlags: () => {
        flagReads++
        return { def: true }
      },
      wallNow: () => now,
    })
    diag({ wakeAt: 1000, delayMs: 10, result: 'work-blocked', waitActive: true, wakeSaves: '1' })
    now = SYNC_GREEN_DIAG.endMs
    diag({ wakeAt: 1001, delayMs: 11, result: 'work-blocked', waitActive: true, wakeSaves: '1' })
    now = SYNC_GREEN_DIAG.endMs + 1
    diag({ wakeAt: 1002, delayMs: 12, result: 'work-blocked', waitActive: true, wakeSaves: '1' })
    now = Number.NaN
    diag({ wakeAt: 1003, delayMs: 13, result: 'work-blocked', waitActive: true, wakeSaves: '1' })
    now = Infinity
    diag({ wakeAt: 1004, delayMs: 14, result: 'work-blocked', waitActive: true, wakeSaves: '1' })
    expect(lines).toEqual(['green2 at=1000 d=10 r=work-blocked w=def wait=1 saves=1'])
    expect(flagReads).toBe(1)

    const throwClockLines: string[] = []
    const throwClock = createSyncGreenDiag({
      sink: l => throwClockLines.push(l),
      isOwner: () => true,
      wallNow: () => {
        throw new Error('clock boom')
      },
    })
    throwClock(sample)
    expect(throwClockLines).toEqual([])
  }

  // 4. Lazy work-flag reads: never called for display-blocked, receipt-blocked, or shown; throwing readWorkFlags degrades to other
  {
    let flagReads = 0
    const lines: string[] = []
    const diag = createSyncGreenDiag({
      sink: l => lines.push(l),
      isOwner: () => true,
      readWorkFlags: () => {
        flagReads++
        throw new Error('flag boom')
      },
      wallNow: () => beforeEnd,
    })
    diag({ wakeAt: 500, delayMs: 1, result: 'display-blocked', waitActive: false, wakeSaves: '0' })
    diag({ wakeAt: 501, delayMs: 2, result: 'receipt-blocked', waitActive: true, wakeSaves: '1' })
    diag({ wakeAt: 502, delayMs: 3, result: 'shown', waitActive: false, wakeSaves: 'multi' })
    expect(flagReads).toBe(0)
    diag({ wakeAt: 503, delayMs: 4, result: 'work-blocked', waitActive: true, wakeSaves: 'unknown' })
    expect(flagReads).toBe(1)
    expect(lines).toEqual([
      'green2 at=500 d=1 r=display-blocked w=- wait=0 saves=0',
      'green2 at=501 d=2 r=receipt-blocked w=- wait=1 saves=1',
      'green2 at=502 d=3 r=shown w=- wait=0 saves=multi',
      'green2 at=503 d=4 r=work-blocked w=other wait=1 saves=unknown',
    ])
  }

  // 5. Invalid runtime result is dropped without spending cap; throwing sink is swallowed and still counts toward cap
  {
    let sinkCalls = 0
    const diag = createSyncGreenDiag({
      sink: () => {
        sinkCalls++
        throw new Error('sink boom')
      },
      isOwner: () => true,
      wallNow: () => beforeEnd,
    })
    diag({ wakeAt: 500, delayMs: 1, result: 'bad-result' as SyncSignGreenDecision['result'], waitActive: false, wakeSaves: '0' })
    diag({ wakeAt: 500, delayMs: 1, result: 'shown', waitActive: 'yes' as unknown as boolean, wakeSaves: '0' })
    diag({ wakeAt: 500, delayMs: 1, result: 'shown', waitActive: false, wakeSaves: '2' as unknown as SyncSignWakeSaves })
    expect(sinkCalls).toBe(0)
    for (let i = 0; i < SYNC_GREEN_DIAG.maxLines + 2; i++) diag(sample)
    expect(sinkCalls).toBe(SYNC_GREEN_DIAG.maxLines)
  }
})

test('sync green diagnostic: integrated with createSyncSign preserves lazy veto checks across all four results', async () => {
  let time = 1_766_700_000_000
  let ops = false
  let pr = false
  let def = false
  let otherWork = false
  let pendingWorkCalls = 0
  let flagReads = 0
  const lines: string[] = []

  const sign = createSyncSign({
    now: () => time,
    setTimer: () => 1,
    clearTimer: () => {},
    online: true,
    context: LIVE,
    hasPendingWork: () => {
      pendingWorkCalls++
      return ops || def || otherWork
    },
    onGreenDecision: createSyncGreenDiag({
      sink: line => lines.push(line),
      isOwner: () => true,
      readWorkFlags: () => {
        flagReads++
        return { ops, pr, def }
      },
      wallNow: () => time,
    }),
  })
  let receipt: Receipt = { n: 0, current: false }
  const apply = (fromCache: boolean, confirmsServer: boolean) => {
    receipt = receiveSnapshot(receipt, fromCache)
    sign.onReceipt(receipt)
    if (!fromCache) sign.onApplied(receipt, confirmsServer)
  }
  apply(false, true)
  sign.onConfirmed()

  const runWake = async (ms: number, afterResolveMs = 0) => {
    let resolve!: () => void
    const p = new Promise<void>(r => {
      resolve = r
    })
    sign.onWakeStart(p)
    time += ms
    resolve()
    for (let i = 0; i < 4; i++) await Promise.resolve()
    time += afterResolveMs
    sign.onSnapshotsInSync()
  }

  // display-blocked -> neither hasPendingWork nor readWorkFlags runs
  ops = true
  pr = true
  apply(false, false)
  sign.setContext({ ...LIVE, suppressed: true })
  const t1 = time
  await runWake(50)
  expect(pendingWorkCalls).toBe(0)
  expect(flagReads).toBe(0)

  // receipt-blocked -> neither hasPendingWork nor readWorkFlags runs
  sign.setContext(LIVE)
  const t2 = time
  await runWake(60)
  expect(pendingWorkCalls).toBe(0)
  expect(flagReads).toBe(0)

  // work-blocked with overlapping ops + pr
  apply(false, true)
  const t3 = time
  await runWake(2_761)
  expect(pendingWorkCalls).toBe(1)
  expect(flagReads).toBe(1)

  // shown -> hasPendingWork runs, readWorkFlags does not
  ops = false
  pr = false
  const t4 = time
  await runWake(120)
  expect(pendingWorkCalls).toBe(2)
  expect(flagReads).toBe(1)

  // Early read resolution (+100 ms) followed by 1900 ms without timer firing keeps wait=0 despite d=2000
  const t5 = time
  await runWake(100, 1_900)
  expect(pendingWorkCalls).toBe(3)
  expect(flagReads).toBe(1)

  expect(lines).toEqual([
    `green2 at=${t1} d=50 r=display-blocked w=- wait=0 saves=unknown`,
    `green2 at=${t2} d=60 r=receipt-blocked w=- wait=0 saves=unknown`,
    `green2 at=${t3} d=2761 r=work-blocked w=ops,pr wait=1 saves=unknown`,
    `green2 at=${t4} d=120 r=shown w=- wait=0 saves=unknown`,
    `green2 at=${t5} d=2000 r=shown w=- wait=0 saves=unknown`,
  ])
  for (const line of lines) expect(SYNC_GREEN_DIAG_RE.test(line)).toBe(true)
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
  const beforeEnd = SYNC_GREEN_DIAG.endMs - 1
  const sample: SyncSignGreenDecision = { wakeAt: beforeEnd - 100, delayMs: 42, result: 'shown', waitActive: false, wakeSaves: '0' }

  const emitFor = (state: PersonalOwnerState, decision: SyncSignGreenDecision = sample): string[] => {
    const out: string[] = []
    createSyncGreenDiag({
      sink: l => out.push(l),
      isOwner: () => isPersonalOwner(state),
      wallNow: () => beforeEnd,
    })(decision)
    return out
  }

  // All valid inputs hold -> true and emits a line (including display-blocked for suppressed/hidden owner)
  expect(isPersonalOwner(valid)).toBe(true)
  expect(emitFor(valid)).toEqual([`green2 at=${sample.wakeAt} d=42 r=shown w=- wait=0 saves=0`])
  expect(emitFor(valid, { ...sample, result: 'display-blocked' })).toEqual([
    `green2 at=${sample.wakeAt} d=42 r=display-blocked w=- wait=0 saves=0`,
  ])

  // Each single-input violation with every other input still valid -> false and emits nothing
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
    expect(emitFor(state), label).toEqual([])
  }
})

test('sync green diagnostic: save-task counter and saveItem wiring', async () => {
  const c = createSaveTaskCounter()
  const r1 = c.begin()
  const r2 = c.begin()
  expect(c.count()).toBe(2)
  await Promise.reject(new Error('fail')).catch(() => {}).finally(r1)
  r1()
  expect(c.count()).toBe(1)
  await Promise.resolve().finally(r2)
  r2()
  expect(c.count()).toBe(0)

  const src = readFileSync(new URL('../../src/routes/index.svelte', import.meta.url), 'utf8')
  const start = src.indexOf('function saveItem(')
  const slice = src.slice(start, src.indexOf('\n    return task', start) + 16)
  expect(slice).toMatch(/if \(!silent\) \{[^}]+\}\s*(?:\/\/[^\n]*\n\s*)*let endSaveTask:[^\n]+\n\s*const seq =/)
  expect(slice).toMatch(/\.finally\(\(\) => \{\n\s*endSaveTask\?\.\(\)\n\s*if \(item\.saveTask == task\) \{/)
  expect(slice).toContain('endSaveTask = saveTasks.begin()\n\n    return task')
  expect(src).toMatch(/const saveTasks = createSaveTaskCounter\(\)[\s\S]{0,600}readActiveSaves: saveTasks\.count,/)
})
