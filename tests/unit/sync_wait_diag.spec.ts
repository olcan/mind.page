import { expect, test } from '@playwright/test'
import {
  SYNC_WAIT_DIAG_BUILD,
  SYNC_WAIT_DIAG_END_ISO,
  SYNC_WAIT_DIAG_END_MS,
  SYNC_WAIT_DIAG_LINE_MAX,
  SYNC_WAIT_DIAG_MAX_AGE_MS,
  SYNC_WAIT_DIAG_MAX_LINES,
  SYNC_WAIT_DIAG_MIN_AGE_MS,
  SYNC_WAIT_DIAG_RE,
  createSyncWaitDiag,
  encodeHoldBits,
  formatSyncWaitLine,
  isSyncWaitDiagActiveAt,
  parseSyncWaitDiagLine,
  readSyncWaitRouteFacts,
  type SyncWaitDiagSample,
  type SyncWaitHoldBits,
  type SyncWaitRouteFacts,
} from '../../src/sync_wait_diag.js'
import type { Gate } from '../../src/hidden_ingress.js'
import type { SyncSignLongWait, SyncSignWakePhase } from '../../src/sync_sign.js'

const BASE_SAMPLE: SyncWaitDiagSample = {
  build: SYNC_WAIT_DIAG_BUILD,
  ageMs: 60_000,
  confirmed: false,
  current: false,
  latestConfirmed: false,
  inCache: false,
  doubt: false,
  wakePhase: 'idle',
  endingDue: false,
  workBlocked: false,
  activeTasks: false,
  rawOps: false,
  hiddenSaving: false,
  hiddenOwed: false,
  hiddenGate: 'writable',
  deferred: false,
  blind: false,
  deleteCommand: false,
  pendingWrite: false,
  openEditor: false,
  dirtyDraft: false,
  holdOpen: '-',
  holdOther: '-',
}

const BASE_SIGN_SNAP: SyncSignLongWait = {
  ageMs: 60_000,
  confirmed: true,
  current: true,
  latestConfirmed: true,
  inCache: false,
  doubt: false,
  wakePhase: 'idle',
  endingDue: true,
  workBlocked: true,
}

const BASE_ROUTE_FACTS: SyncWaitRouteFacts = {
  activeTasks: false,
  rawOps: false,
  hiddenSaving: false,
  hiddenOwed: false,
  hiddenGate: 'writable',
  deferred: false,
  blind: false,
  deleteCommand: false,
  pendingWrite: false,
  openEditor: true,
  dirtyDraft: true,
  holdOpen: 'u',
  holdOther: '-',
}

test('sync wait diagnostic: constants, exact grammar, round-trip reader for every flag value, max length, and strict rejection', () => {
  expect(SYNC_WAIT_DIAG_END_ISO).toBe('2027-01-12T08:00:00Z')
  expect(SYNC_WAIT_DIAG_END_MS).toBe(Date.parse('2027-01-12T08:00:00Z'))
  expect(SYNC_WAIT_DIAG_MIN_AGE_MS).toBe(60_000)
  expect(SYNC_WAIT_DIAG_MAX_LINES).toBe(3)
  expect(SYNC_WAIT_DIAG_LINE_MAX).toBe(199)

  // Every boolean flag's two values (false and true) round-trip cleanly
  const boolKeys = [
    'confirmed',
    'current',
    'latestConfirmed',
    'inCache',
    'doubt',
    'endingDue',
    'workBlocked',
    'activeTasks',
    'rawOps',
    'hiddenSaving',
    'hiddenOwed',
    'deferred',
    'blind',
    'deleteCommand',
    'pendingWrite',
    'openEditor',
    'dirtyDraft',
  ] as const

  const baseline = formatSyncWaitLine(BASE_SAMPLE)
  expect(baseline.length).toBeLessThanOrEqual(SYNC_WAIT_DIAG_LINE_MAX)
  expect(baseline).toMatch(/^[\x20-\x7e]+$/)
  expect(SYNC_WAIT_DIAG_RE.test(baseline)).toBe(true)
  expect(parseSyncWaitDiagLine(baseline)).toEqual(BASE_SAMPLE)

  for (const key of boolKeys) {
    const toggled: SyncWaitDiagSample = { ...BASE_SAMPLE, [key]: true }
    const line = formatSyncWaitLine(toggled)
    expect(line).not.toBe(baseline)
    expect(line.length).toBeLessThanOrEqual(SYNC_WAIT_DIAG_LINE_MAX)
    expect(SYNC_WAIT_DIAG_RE.test(line), `${key}=true matches grammar`).toBe(true)
    expect(parseSyncWaitDiagLine(line), `${key}=true round-trips`).toEqual(toggled)
  }

  // All 3 wakePhase values
  for (const wakePhase of ['idle', 'pending', 'awaiting_sync'] as const satisfies readonly SyncSignWakePhase[]) {
    const sample: SyncWaitDiagSample = { ...BASE_SAMPLE, wakePhase }
    const line = formatSyncWaitLine(sample)
    expect(SYNC_WAIT_DIAG_RE.test(line), `wakePhase=${wakePhase}`).toBe(true)
    expect(parseSyncWaitDiagLine(line)).toEqual(sample)
  }

  // All 3 hiddenGate values
  for (const hiddenGate of ['writable', 'pending', 'blocked'] as const satisfies readonly Gate[]) {
    const sample: SyncWaitDiagSample = { ...BASE_SAMPLE, hiddenGate }
    const line = formatSyncWaitLine(sample)
    expect(SYNC_WAIT_DIAG_RE.test(line), `hiddenGate=${hiddenGate}`).toBe(true)
    expect(parseSyncWaitDiagLine(line)).toEqual(sample)
  }

  // All 8 hold-bit values for both rho and rhe (preserving overlap and unknown)
  const allHoldBits: readonly SyncWaitHoldBits[] = ['-', 'w', 'p', 'u', 'wp', 'wu', 'pu', 'wpu']
  expect(encodeHoldBits(false, false, false)).toBe('-')
  expect(encodeHoldBits(true, false, false)).toBe('w')
  expect(encodeHoldBits(false, true, false)).toBe('p')
  expect(encodeHoldBits(false, false, true)).toBe('u')
  expect(encodeHoldBits(true, true, false)).toBe('wp')
  expect(encodeHoldBits(true, false, true)).toBe('wu')
  expect(encodeHoldBits(false, true, true)).toBe('pu')
  expect(encodeHoldBits(true, true, true)).toBe('wpu')
  for (const bits of allHoldBits) {
    const sampleOpen: SyncWaitDiagSample = { ...BASE_SAMPLE, holdOpen: bits }
    const lineOpen = formatSyncWaitLine(sampleOpen)
    expect(SYNC_WAIT_DIAG_RE.test(lineOpen), `rho=${bits}`).toBe(true)
    expect(parseSyncWaitDiagLine(lineOpen)).toEqual(sampleOpen)

    const sampleOther: SyncWaitDiagSample = { ...BASE_SAMPLE, holdOther: bits }
    const lineOther = formatSyncWaitLine(sampleOther)
    expect(SYNC_WAIT_DIAG_RE.test(lineOther), `rhe=${bits}`).toBe(true)
    expect(parseSyncWaitDiagLine(lineOther)).toEqual(sampleOther)
  }

  // Longest possible line fits well under 200 chars and 3 * max <= 597 bytes
  const longest: SyncWaitDiagSample = {
    build: '1234567890ab',
    ageMs: SYNC_WAIT_DIAG_MAX_AGE_MS,
    confirmed: true,
    current: true,
    latestConfirmed: true,
    inCache: true,
    doubt: true,
    wakePhase: 'awaiting_sync',
    endingDue: true,
    workBlocked: true,
    activeTasks: true,
    rawOps: true,
    hiddenSaving: true,
    hiddenOwed: true,
    hiddenGate: 'writable',
    deferred: true,
    blind: true,
    deleteCommand: true,
    pendingWrite: true,
    openEditor: true,
    dirtyDraft: true,
    holdOpen: 'wpu',
    holdOther: 'wpu',
  }
  const longestLine = formatSyncWaitLine(longest)
  expect(longestLine.length).toBe(153)
  expect(longestLine.length).toBeLessThanOrEqual(SYNC_WAIT_DIAG_LINE_MAX)
  expect(longestLine.length * SYNC_WAIT_DIAG_MAX_LINES).toBeLessThanOrEqual(597)
  expect(parseSyncWaitDiagLine(longestLine)).toEqual(longest)

  // Strict allow-list rejection of malformed lines
  const badLines = [
    '',
    baseline.replace('wait1 ', 'wait2 '),
    baseline.replace(`b=${SYNC_WAIT_DIAG_BUILD}`, 'b=BAD_UPPER'),
    baseline.replace(`b=${SYNC_WAIT_DIAG_BUILD}`, 'b=1234567890abc'),
    baseline.replace('a=60000', 'a=59999'),
    baseline.replace('a=60000', 'a=060000'),
    baseline.replace('a=60000', 'a=1000000000'),
    baseline.replace('a=60000', 'a=-60000'),
    baseline.replace('cf=0', 'cf=2'),
    baseline.replace('wp=idle', 'wp=waiting'),
    baseline.replace('hg=writable', 'hg=open'),
    baseline.replace('rho=-', 'rho=pw'),
    baseline.replace('rho=-', 'rho=ww'),
    baseline.replace('rho=-', 'rho=-w'),
    baseline.replace('rho=-', 'rho='),
    baseline.replace('rhe=-', 'rhe=up'),
    baseline.replace('cf=0 cu=0', 'cu=0 cf=0'),
    `${baseline} extra=1`,
    ` ${baseline}`,
    `${baseline}\n`,
    baseline.replace(' rhe=-', ''),
    `${baseline}${'x'.repeat(80)}`,
  ]
  for (const bad of badLines) {
    expect(SYNC_WAIT_DIAG_RE.test(bad), `regex rejects: ${JSON.stringify(bad)}`).toBe(false)
    expect(parseSyncWaitDiagLine(bad), `parser rejects: ${JSON.stringify(bad)}`).toBeNull()
  }
})

test('sync wait diagnostic: cap of 3 per load, fixed expiry, owner exclusion, age guard, and zero scan when gated out', () => {
  expect(isSyncWaitDiagActiveAt(SYNC_WAIT_DIAG_END_MS - 1)).toBe(true)
  expect(isSyncWaitDiagActiveAt(SYNC_WAIT_DIAG_END_MS)).toBe(false)
  expect(isSyncWaitDiagActiveAt(SYNC_WAIT_DIAG_END_MS + 1)).toBe(false)
  expect(isSyncWaitDiagActiveAt(NaN)).toBe(false)
  expect(isSyncWaitDiagActiveAt(Infinity)).toBe(false)

  // Cap at 3 lines per load; 4th neither scans nor emits
  {
    let now = SYNC_WAIT_DIAG_END_MS - 10_000
    let scans = 0
    const lines: string[] = []
    const diag = createSyncWaitDiag({
      now: () => now,
      isOwner: () => true,
      sampleRoute: () => {
        scans++
        return BASE_ROUTE_FACTS
      },
      warn: line => lines.push(line),
    })

    for (let i = 0; i < 5; i++) {
      diag.onLongWait({ ...BASE_SIGN_SNAP, ageMs: 60_000 + i * 1_000 })
    }
    expect(lines).toHaveLength(3)
    expect(scans).toBe(3)
    expect(diag.emittedCount()).toBe(3)
    expect(lines.map(l => parseSyncWaitDiagLine(l)?.ageMs)).toEqual([60_000, 61_000, 62_000])
    expect(lines.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(597)
  }

  // Expiry: emits before endMs, stops scanning and emitting at/after endMs
  {
    let now = SYNC_WAIT_DIAG_END_MS - 1
    let scans = 0
    const lines: string[] = []
    const diag = createSyncWaitDiag({
      now: () => now,
      isOwner: () => true,
      sampleRoute: () => {
        scans++
        return BASE_ROUTE_FACTS
      },
      warn: line => lines.push(line),
    })

    diag.onLongWait(BASE_SIGN_SNAP)
    expect(lines).toHaveLength(1)
    expect(scans).toBe(1)

    now = SYNC_WAIT_DIAG_END_MS
    diag.onLongWait({ ...BASE_SIGN_SNAP, ageMs: 120_000 })
    expect(lines).toHaveLength(1)
    expect(scans).toBe(1)
  }

  // Owner exclusion: false or throwing isOwner never scans, never emits, and never consumes cap
  {
    let owner = false
    let throwOwner = false
    let scans = 0
    const lines: string[] = []
    const diag = createSyncWaitDiag({
      now: () => SYNC_WAIT_DIAG_END_MS - 1_000,
      isOwner: () => {
        if (throwOwner) throw new Error('owner check boom')
        return owner
      },
      sampleRoute: () => {
        scans++
        return BASE_ROUTE_FACTS
      },
      warn: line => lines.push(line),
    })

    diag.onLongWait(BASE_SIGN_SNAP)
    throwOwner = true
    diag.onLongWait(BASE_SIGN_SNAP)
    expect(lines).toEqual([])
    expect(scans).toBe(0)
    expect(diag.emittedCount()).toBe(0)

    throwOwner = false
    owner = true
    diag.onLongWait(BASE_SIGN_SNAP)
    expect(lines).toHaveLength(1)
    expect(scans).toBe(1)
  }

  // Under 60 s or non-finite age never scans or emits; throwing warn/sampleRoute never propagates
  {
    let scans = 0
    const lines: string[] = []
    const diag = createSyncWaitDiag({
      now: () => SYNC_WAIT_DIAG_END_MS - 1_000,
      isOwner: () => true,
      sampleRoute: () => {
        scans++
        return BASE_ROUTE_FACTS
      },
      warn: line => lines.push(line),
    })
    diag.onLongWait({ ...BASE_SIGN_SNAP, ageMs: 59_999 })
    diag.onLongWait({ ...BASE_SIGN_SNAP, ageMs: NaN })
    expect(scans).toBe(0)
    expect(lines).toEqual([])

    const throwingDiag = createSyncWaitDiag({
      now: () => SYNC_WAIT_DIAG_END_MS - 1_000,
      isOwner: () => true,
      sampleRoute: () => BASE_ROUTE_FACTS,
      warn: () => {
        throw new Error('sink boom')
      },
    })
    expect(() => throwingDiag.onLongWait(BASE_SIGN_SNAP)).not.toThrow()
    expect(throwingDiag.emittedCount()).toBe(1)
  }

  // Recheck owner and cutoff immediately before charging cap and emitting warning
  for (const reason of ['owner-lost', 'expired'] as const) {
    let owner = true
    let now = SYNC_WAIT_DIAG_END_MS - 1
    const lines: string[] = []
    const diag = createSyncWaitDiag({
      now: () => now,
      isOwner: () => owner,
      sampleRoute: () => {
        if (reason === 'owner-lost') owner = false
        else now = SYNC_WAIT_DIAG_END_MS
        return BASE_ROUTE_FACTS
      },
      warn: line => lines.push(line),
    })
    diag.onLongWait(BASE_SIGN_SNAP)
    expect(lines, `${reason}: post-sample recheck stops emission`).toEqual([])
    expect(diag.emittedCount(), `${reason}: post-sample recheck does not charge cap`).toBe(0)
  }
})

test('sync wait diagnostic: readSyncWaitRouteFacts makes at most one read-only pass over items and holds without touching text/labels/names', () => {
  type SecretItem = {
    id: string
    editing: boolean
    pending: boolean
    dirty: boolean
    readonly text: string
    readonly label: string
  }
  let itemReads = 0
  let writeChecks = 0
  let draftChecks = 0
  const makeItem = (id: string, opts: { editing?: boolean; pending?: boolean; dirty?: boolean } = {}): SecretItem => ({
    id,
    editing: !!opts.editing,
    pending: !!opts.pending,
    dirty: !!opts.dirty,
    get text(): string {
      throw new Error('must not read item.text')
    },
    get label(): string {
      throw new Error('must not read item.label')
    },
  })
  const makeHold = (id: string) => ({
    id,
    get name(): string {
      throw new Error('must not read hold.name')
    },
  })

  const rawItems = [
    makeItem('a', { editing: false, pending: false }),
    makeItem('b', { editing: true, pending: true, dirty: true }),
    makeItem('c', { editing: false, pending: false }),
  ]
  const countedItems = new Proxy(rawItems, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) itemReads++
      return Reflect.get(target, prop, receiver)
    },
  })
  const holds = new Set([makeHold('b'), makeHold('closed-or-deleted')])

  const facts = readSyncWaitRouteFacts({
    activeTasks: true,
    rawOps: true,
    hiddenSaving: true,
    hiddenOwed: true,
    hiddenGate: 'pending',
    deferred: true,
    blind: true,
    deleteCommand: true,
    processed: true,
    items: countedItems,
    itemWritePending: it => {
      writeChecks++
      return it.pending
    },
    editorUnsaved: it => {
      draftChecks++
      return it.dirty
    },
    reloadHolds: holds,
  })

  expect(itemReads, 'single pass over items').toBe(3)
  expect(writeChecks, 'short-circuits itemWritePending after first true').toBe(2)
  expect(draftChecks, 'only checks editorUnsaved on open editors').toBe(1)
  expect(facts).toEqual({
    activeTasks: true,
    rawOps: true,
    hiddenSaving: true,
    hiddenOwed: true,
    hiddenGate: 'pending',
    deferred: true,
    blind: true,
    deleteCommand: true,
    pendingWrite: true,
    openEditor: true,
    dirtyDraft: true,
    holdOpen: 'u',
    holdOther: 'u',
  })

  // When !processed, skips items pass completely and treats holds as elsewhere
  itemReads = 0
  const unprocessed = readSyncWaitRouteFacts({
    activeTasks: false,
    rawOps: false,
    hiddenSaving: false,
    hiddenOwed: false,
    hiddenGate: 'blocked',
    deferred: false,
    blind: false,
    deleteCommand: false,
    processed: false,
    items: countedItems,
    itemWritePending: () => true,
    editorUnsaved: () => true,
    reloadHolds: new Set([makeHold('b')]),
  })
  expect(itemReads).toBe(0)
  expect(unprocessed).toEqual({
    activeTasks: false,
    rawOps: false,
    hiddenSaving: false,
    hiddenOwed: false,
    hiddenGate: 'blocked',
    deferred: false,
    blind: false,
    deleteCommand: false,
    pendingWrite: false,
    openEditor: false,
    dirtyDraft: false,
    holdOpen: '-',
    holdOther: 'u',
  })
})

test('sync wait diagnostic: reads window._pusher_holds waiting/pushing bits with overlap and unknown preservation, never touches wanted hashes, and ignores prototype keys', () => {
  const mkDict = <T extends Record<string, unknown>>(entries: T): T => Object.assign(Object.create(null), entries)
  const makeItems = () => [
    { id: 'open-1', editing: true },
    { id: 'closed-1', editing: false },
  ]
  const sampleHost = (reloadHolds: ReadonlySet<{ id?: unknown }>, pusherHost?: unknown) =>
    readSyncWaitRouteFacts({
      activeTasks: false,
      rawOps: false,
      hiddenSaving: false,
      hiddenOwed: false,
      hiddenGate: 'writable',
      deferred: false,
      blind: false,
      deleteCommand: false,
      processed: true,
      items: makeItems(),
      itemWritePending: () => false,
      editorUnsaved: () => false,
      reloadHolds,
      pusherHost,
    })
  const sample = (reloadHolds: ReadonlySet<{ id?: unknown }>, pusherHolds?: unknown) =>
    sampleHost(reloadHolds, pusherHolds === undefined ? undefined : { _pusher_holds: pusherHolds })

  // Guard: wanted map must NEVER be read (contains hashes)
  const withForbiddenWanted = (obj: { held: unknown; waiting: unknown; pushing: unknown }) => ({
    ...obj,
    get wanted() {
      throw new Error('must not read _pusher_holds.wanted')
    },
  })

  // 1. Open item hold with pusher waiting=1, pushing absent -> rho=w, rhe=-
  expect(
    sample(
      new Set([{ id: 'open-1' }]),
      withForbiddenWanted({
        held: mkDict({ 'open-1': () => {} }),
        waiting: mkDict({ 'open-1': 1 }),
        pushing: mkDict({}),
      }),
    ),
  ).toMatchObject({ holdOpen: 'w', holdOther: '-' })

  // 2. Open item hold with pusher pushing=1 -> rho=p, rhe=-
  expect(
    sample(
      new Set([{ id: 'open-1' }]),
      withForbiddenWanted({
        held: mkDict({ 'open-1': () => {} }),
        waiting: mkDict({}),
        pushing: mkDict({ 'open-1': 1 }),
      }),
    ),
  ).toMatchObject({ holdOpen: 'p', holdOther: '-' })

  // 3. Open item hold with BOTH waiting=1 and pushing=1 (overlap) + closed item pushing=1 -> rho=wp, rhe=p
  expect(
    sample(
      new Set([{ id: 'open-1' }, { id: 'closed-1' }]),
      withForbiddenWanted({
        held: mkDict({ 'open-1': () => {}, 'closed-1': () => {} }),
        waiting: mkDict({ 'open-1': 1 }),
        pushing: mkDict({ 'open-1': 1, 'closed-1': 2 }),
      }),
    ),
  ).toMatchObject({ holdOpen: 'wp', holdOther: 'p' })

  // 4. Two holds on same open item (pusher sync_hold waiting + another caller / delete_item_files) -> rho=wu
  expect(
    sample(
      new Set([{ id: 'open-1' }, { id: 'open-1' }]),
      withForbiddenWanted({
        held: mkDict({ 'open-1': () => {} }),
        waiting: mkDict({ 'open-1': 1 }),
        pushing: mkDict({}),
      }),
    ),
  ).toMatchObject({ holdOpen: 'wu', holdOther: '-' })

  // 5. Two holds on same open item (pusher waiting + pushing AND another caller) -> rho=wpu
  expect(
    sample(
      new Set([{ id: 'open-1' }, { id: 'open-1' }]),
      withForbiddenWanted({
        held: mkDict({ 'open-1': () => {} }),
        waiting: mkDict({ 'open-1': 1 }),
        pushing: mkDict({ 'open-1': 1 }),
      }),
    ),
  ).toMatchObject({ holdOpen: 'wpu', holdOther: '-' })

  // 6. Non-pusher hold (or delete_item_files) where held[id] is absent even if waiting[id]>0 -> u
  expect(
    sample(
      new Set([{ id: 'open-1' }, { id: 'deleted-item' }]),
      withForbiddenWanted({
        held: mkDict({}),
        waiting: mkDict({ 'open-1': 1 }),
        pushing: mkDict({}),
      }),
    ),
  ).toMatchObject({ holdOpen: 'u', holdOther: 'u' })

  // 7. held[id] present but waiting=0 and pushing=0 (or NaN) -> u (never silently dropped)
  expect(
    sample(
      new Set([{ id: 'open-1' }]),
      withForbiddenWanted({
        held: mkDict({ 'open-1': () => {} }),
        waiting: mkDict({ 'open-1': 0 }),
        pushing: mkDict({ 'open-1': NaN }),
      }),
    ),
  ).toMatchObject({ holdOpen: 'u', holdOther: '-' })

  // 8. Missing or malformed _pusher_holds -> u; prototype keys (toString) cannot match
  expect(sample(new Set([{ id: 'open-1' }]), undefined)).toMatchObject({ holdOpen: 'u', holdOther: '-' })
  expect(sample(new Set([{ id: 'open-1' }]), { held: {} })).toMatchObject({ holdOpen: 'u', holdOther: '-' })
  expect(
    sample(
      new Set([{ id: 'toString' }]),
      { held: {}, waiting: {}, pushing: {} },
    ),
  ).toMatchObject({ holdOpen: '-', holdOther: 'u' })

  // 9. Accessors at window, map, and entry levels never run (0 calls) and fall back to u / -; throwing descriptor trap is unavailable
  let getterCalls = 0
  const winWithGetter: Record<string, unknown> = {}
  Object.defineProperty(winWithGetter, '_pusher_holds', {
    get() {
      getterCalls++
      throw new Error('window getter boom')
    },
  })
  expect(sampleHost(new Set(), winWithGetter)).toMatchObject({ holdOpen: '-', holdOther: '-' })
  expect(sampleHost(new Set([{ id: 'open-1' }]), winWithGetter)).toMatchObject({ holdOpen: 'u', holdOther: '-' })

  const mapWithGetter = {
    get held() {
      getterCalls++
      throw new Error('map getter boom')
    },
    waiting: {},
    pushing: {},
  }
  expect(sample(new Set([{ id: 'open-1' }]), mapWithGetter)).toMatchObject({ holdOpen: 'u', holdOther: '-' })

  const heldWithGetter = Object.create(null) as Record<string, unknown>
  Object.defineProperty(heldWithGetter, 'open-1', {
    get() {
      getterCalls++
      return () => {}
    },
  })
  expect(
    sample(new Set([{ id: 'open-1' }]), { held: heldWithGetter, waiting: mkDict({ 'open-1': 1 }), pushing: mkDict({}) }),
  ).toMatchObject({ holdOpen: 'u', holdOther: '-' })

  const trapHost = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error('descriptor trap boom')
      },
    },
  )
  expect(sampleHost(new Set([{ id: 'open-1' }]), trapHost)).toMatchObject({ holdOpen: 'u', holdOther: '-' })
  expect(getterCalls, 'zero getter invocations across window, map, and entry accessors').toBe(0)

  // 10. Known wait with unreadable/malformed push count preserves wu (and known push with unreadable wait preserves pu),
  //     while a missing count or plain 0 stays clean w / p
  const pushingGetter = Object.create(null) as Record<string, unknown>
  Object.defineProperty(pushingGetter, 'open-1', {
    get() {
      getterCalls++
      return 1
    },
  })
  expect(
    sample(new Set([{ id: 'open-1' }]), {
      held: mkDict({ 'open-1': () => {} }),
      waiting: mkDict({ 'open-1': 1 }),
      pushing: pushingGetter,
    }),
    'valid waiting + getter pushing preserves wu without running getter',
  ).toMatchObject({ holdOpen: 'wu', holdOther: '-' })
  for (const badVal of [NaN, Infinity, -1, '1', null, undefined, {}]) {
    expect(
      sample(new Set([{ id: 'open-1' }]), {
        held: mkDict({ 'open-1': () => {} }),
        waiting: mkDict({ 'open-1': 1 }),
        pushing: mkDict({ 'open-1': badVal }),
      }),
      `valid waiting + malformed pushing (${String(badVal)}) preserves wu`,
    ).toMatchObject({ holdOpen: 'wu', holdOther: '-' })
  }
  expect(
    sample(new Set([{ id: 'open-1' }]), {
      held: mkDict({ 'open-1': () => {} }),
      waiting: mkDict({ 'open-1': NaN }),
      pushing: mkDict({ 'open-1': 1 }),
    }),
    'valid pushing + malformed waiting preserves pu',
  ).toMatchObject({ holdOpen: 'pu', holdOther: '-' })
  expect(
    sample(new Set([{ id: 'open-1' }]), {
      held: mkDict({ 'open-1': () => {} }),
      waiting: mkDict({ 'open-1': 1 }),
      pushing: mkDict({ 'open-1': 0 }),
    }),
    'valid waiting + plain zero pushing stays w',
  ).toMatchObject({ holdOpen: 'w', holdOther: '-' })
  expect(getterCalls, 'still zero getter invocations').toBe(0)
})
