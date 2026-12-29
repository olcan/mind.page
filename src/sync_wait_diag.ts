// Temporary bounded diagnostic for long sync waits (`wait1 ` via `warnDiagnostic`).
// Emits at most 3 ASCII lines per load (< 200 chars each, <= 597 bytes total before framing),
// owner-only at emission, fixed expiry, zero timers, zero forced publications, zero state
// transitions, and at most one read-only pass over items and reload holds per emitted line.
// Excludes item text, identifiers, labels, and hashes.

import type { Gate } from './hidden_ingress.js'
import type { SyncSignLongWait, SyncSignWakePhase } from './sync_sign.js'

export const SYNC_WAIT_DIAG_VERSION = 'wait1'
export const SYNC_WAIT_DIAG_BUILD = '20261229a'
export const SYNC_WAIT_DIAG_END_ISO = '2027-01-12T08:00:00Z'
export const SYNC_WAIT_DIAG_END_MS = Date.parse(SYNC_WAIT_DIAG_END_ISO)
export const SYNC_WAIT_DIAG_MIN_AGE_MS = 60_000
export const SYNC_WAIT_DIAG_MAX_AGE_MS = 999_999_999
export const SYNC_WAIT_DIAG_MAX_LINES = 3
export const SYNC_WAIT_DIAG_LINE_MAX = 199

const BUILD_RE = /^[0-9a-z]{1,12}$/
const HOLD_BITS_PAT = '(?:-|w(?:p)?(?:u)?|p(?:u)?|u)'

export const SYNC_WAIT_DIAG_RE = new RegExp(
  [
    '^wait1',
    'b=([0-9a-z]{1,12})',
    'a=([6-9]\\d{4}|[1-9]\\d{5,8})',
    'cf=([01])',
    'cu=([01])',
    'lc=([01])',
    'ca=([01])',
    'db=([01])',
    'wp=(idle|pend|sync)',
    'ed=([01])',
    'wb=([01])',
    'at=([01])',
    'ro=([01])',
    'hs=([01])',
    'hw=([01])',
    'hg=(writable|pending|blocked)',
    'df=([01])',
    'bl=([01])',
    'dc=([01])',
    'pw=([01])',
    'oe=([01])',
    'dd=([01])',
    `rho=(${HOLD_BITS_PAT})`,
    `rhe=(${HOLD_BITS_PAT})$`,
  ].join(' '),
)

export type SyncWaitWakeToken = 'idle' | 'pend' | 'sync'
export type SyncWaitHoldBits = '-' | 'w' | 'p' | 'u' | 'wp' | 'wu' | 'pu' | 'wpu'

export type SyncWaitRouteFacts = {
  readonly activeTasks: boolean
  readonly rawOps: boolean
  readonly hiddenSaving: boolean
  readonly hiddenOwed: boolean
  readonly hiddenGate: Gate
  readonly deferred: boolean
  readonly blind: boolean
  readonly deleteCommand: boolean
  readonly pendingWrite: boolean
  readonly openEditor: boolean
  readonly dirtyDraft: boolean
  readonly holdOpen: SyncWaitHoldBits
  readonly holdOther: SyncWaitHoldBits
}

export type SyncWaitDiagSample = {
  readonly build: string
  readonly ageMs: number
  readonly confirmed: boolean
  readonly current: boolean
  readonly latestConfirmed: boolean
  readonly inCache: boolean
  readonly doubt: boolean
  readonly wakePhase: SyncSignWakePhase
  readonly endingDue: boolean
  readonly workBlocked: boolean
  readonly activeTasks: boolean
  readonly rawOps: boolean
  readonly hiddenSaving: boolean
  readonly hiddenOwed: boolean
  readonly hiddenGate: Gate
  readonly deferred: boolean
  readonly blind: boolean
  readonly deleteCommand: boolean
  readonly pendingWrite: boolean
  readonly openEditor: boolean
  readonly dirtyDraft: boolean
  readonly holdOpen: SyncWaitHoldBits
  readonly holdOther: SyncWaitHoldBits
}

export type SyncWaitItemLike = {
  readonly id?: unknown
  readonly editing?: unknown
}

export type SyncWaitHoldLike = {
  readonly id?: unknown
}

export type SyncWaitRouteInputs<Item extends SyncWaitItemLike = SyncWaitItemLike> = {
  readonly activeTasks: boolean
  readonly rawOps: boolean
  readonly hiddenSaving: boolean
  readonly hiddenOwed: boolean
  readonly hiddenGate: Gate
  readonly deferred: boolean
  readonly blind: boolean
  readonly deleteCommand: boolean
  readonly processed: boolean
  readonly items: readonly Item[]
  readonly itemWritePending: (item: Item) => boolean
  readonly editorUnsaved: (item: Item) => boolean
  readonly reloadHolds: ReadonlySet<SyncWaitHoldLike>
  readonly pusherHost?: unknown
}

export const isSyncWaitDiagActiveAt = (wallMs: number): boolean =>
  typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs < SYNC_WAIT_DIAG_END_MS

const bit = (v: boolean): '0' | '1' => (v ? '1' : '0')

const wakeTokenOf = (phase: SyncSignWakePhase): SyncWaitWakeToken =>
  phase === 'pending' ? 'pend' : phase === 'awaiting_sync' ? 'sync' : 'idle'

const wakePhaseOf = (token: string): SyncSignWakePhase =>
  token === 'pend' ? 'pending' : token === 'sync' ? 'awaiting_sync' : 'idle'

const normGate = (gate: Gate): Gate =>
  gate === 'pending' ? 'pending' : gate === 'blocked' ? 'blocked' : 'writable'

export function encodeHoldBits(waiting: boolean, pushing: boolean, unknown: boolean): SyncWaitHoldBits {
  const s = `${waiting ? 'w' : ''}${pushing ? 'p' : ''}${unknown ? 'u' : ''}`
  return (s || '-') as SyncWaitHoldBits
}

const normHoldBits = (bits: SyncWaitHoldBits): SyncWaitHoldBits =>
  bits === '-' ||
  bits === 'w' ||
  bits === 'p' ||
  bits === 'u' ||
  bits === 'wp' ||
  bits === 'wu' ||
  bits === 'pu' ||
  bits === 'wpu'
    ? bits
    : 'u'

function clampAgeMs(ageMs: number): number {
  const n = typeof ageMs === 'number' && Number.isFinite(ageMs) ? Math.floor(ageMs) : SYNC_WAIT_DIAG_MIN_AGE_MS
  if (n < SYNC_WAIT_DIAG_MIN_AGE_MS) return SYNC_WAIT_DIAG_MIN_AGE_MS
  if (n > SYNC_WAIT_DIAG_MAX_AGE_MS) return SYNC_WAIT_DIAG_MAX_AGE_MS
  return n
}

export function formatSyncWaitLine(sample: SyncWaitDiagSample): string {
  const b = sample.build && BUILD_RE.test(sample.build) ? sample.build : SYNC_WAIT_DIAG_BUILD
  return (
    `${SYNC_WAIT_DIAG_VERSION} b=${b} a=${clampAgeMs(sample.ageMs)}` +
    ` cf=${bit(sample.confirmed)} cu=${bit(sample.current)} lc=${bit(sample.latestConfirmed)}` +
    ` ca=${bit(sample.inCache)} db=${bit(sample.doubt)} wp=${wakeTokenOf(sample.wakePhase)}` +
    ` ed=${bit(sample.endingDue)} wb=${bit(sample.workBlocked)}` +
    ` at=${bit(sample.activeTasks)} ro=${bit(sample.rawOps)}` +
    ` hs=${bit(sample.hiddenSaving)} hw=${bit(sample.hiddenOwed)} hg=${normGate(sample.hiddenGate)}` +
    ` df=${bit(sample.deferred)} bl=${bit(sample.blind)} dc=${bit(sample.deleteCommand)}` +
    ` pw=${bit(sample.pendingWrite)} oe=${bit(sample.openEditor)} dd=${bit(sample.dirtyDraft)}` +
    ` rho=${normHoldBits(sample.holdOpen)} rhe=${normHoldBits(sample.holdOther)}`
  )
}

export function parseSyncWaitDiagLine(line: string): SyncWaitDiagSample | null {
  if (typeof line !== 'string' || line.length === 0 || line.length > SYNC_WAIT_DIAG_LINE_MAX) return null
  const m = SYNC_WAIT_DIAG_RE.exec(line)
  if (!m) return null
  const ageMs = Number(m[2])
  if (!Number.isInteger(ageMs) || ageMs < SYNC_WAIT_DIAG_MIN_AGE_MS || ageMs > SYNC_WAIT_DIAG_MAX_AGE_MS) return null
  return {
    build: m[1],
    ageMs,
    confirmed: m[3] === '1',
    current: m[4] === '1',
    latestConfirmed: m[5] === '1',
    inCache: m[6] === '1',
    doubt: m[7] === '1',
    wakePhase: wakePhaseOf(m[8]),
    endingDue: m[9] === '1',
    workBlocked: m[10] === '1',
    activeTasks: m[11] === '1',
    rawOps: m[12] === '1',
    hiddenSaving: m[13] === '1',
    hiddenOwed: m[14] === '1',
    hiddenGate: m[15] as Gate,
    deferred: m[16] === '1',
    blind: m[17] === '1',
    deleteCommand: m[18] === '1',
    pendingWrite: m[19] === '1',
    openEditor: m[20] === '1',
    dirtyDraft: m[21] === '1',
    holdOpen: m[22] as SyncWaitHoldBits,
    holdOther: m[23] as SyncWaitHoldBits,
  }
}

export function readSyncWaitRouteFacts<Item extends SyncWaitItemLike>(
  inputs: SyncWaitRouteInputs<Item>,
): SyncWaitRouteFacts {
  let pendingWrite = false
  let openEditor = false
  let dirtyDraft = false
  let openIds: Set<string> | null = null
  if (inputs.processed) {
    for (const item of inputs.items) {
      if (!pendingWrite && inputs.itemWritePending(item)) pendingWrite = true
      if (item && item.editing) {
        openEditor = true
        if (typeof item.id === 'string' && item.id) {
          openIds ??= new Set<string>()
          openIds.add(item.id)
        }
        if (!dirtyDraft && inputs.editorUnsaved(item)) dirtyDraft = true
      }
    }
  }
  let openWait = false
  let openPush = false
  let openUnknown = false
  let otherWait = false
  let otherPush = false
  let otherUnknown = false
  if (inputs.reloadHolds.size > 0) {
    const ph = readPusherHolds(inputs.pusherHost)
    const seenPusherIds = ph ? new Set<string>() : null
    for (const hold of inputs.reloadHolds) {
      const idRead = readOwnDataProp(hold, 'id')
      const id = idRead.kind === 'value' && typeof idRead.value === 'string' ? idRead.value : ''
      const isOpen = !!id && !!openIds?.has(id)
      let w = false
      let p = false
      let u = false
      if (ph && id && !seenPusherIds!.has(id)) {
        const heldEntry = readOwnDataProp(ph.held, id)
        if (heldEntry.kind === 'value' && typeof heldEntry.value === 'function') {
          seenPusherIds!.add(id)
          const wRead = readPusherCount(ph.waiting, id)
          const pRead = readPusherCount(ph.pushing, id)
          w = wRead === 'positive'
          p = pRead === 'positive'
          if (wRead === 'unreadable' || pRead === 'unreadable' || (!w && !p)) u = true
        } else {
          u = true
        }
      } else {
        u = true
      }
      if (isOpen) {
        if (w) openWait = true
        if (p) openPush = true
        if (u) openUnknown = true
      } else {
        if (w) otherWait = true
        if (p) otherPush = true
        if (u) otherUnknown = true
      }
    }
  }
  return {
    activeTasks: !!inputs.activeTasks,
    rawOps: !!inputs.rawOps,
    hiddenSaving: !!inputs.hiddenSaving,
    hiddenOwed: !!inputs.hiddenOwed,
    hiddenGate: normGate(inputs.hiddenGate),
    deferred: !!inputs.deferred,
    blind: !!inputs.blind,
    deleteCommand: !!inputs.deleteCommand,
    pendingWrite,
    openEditor,
    dirtyDraft,
    holdOpen: encodeHoldBits(openWait, openPush, openUnknown),
    holdOther: encodeHoldBits(otherWait, otherPush, otherUnknown),
  }
}

type PusherHoldsLike = {
  readonly held: Record<string, unknown>
  readonly waiting: Record<string, unknown>
  readonly pushing: Record<string, unknown>
}

type OwnDataRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'unreadable' }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

function readOwnDataProp(obj: unknown, key: string): OwnDataRead {
  if (!isRecord(obj)) return { kind: 'unreadable' }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    if (desc === undefined) return { kind: 'missing' }
    if ('get' in desc || 'set' in desc || !('value' in desc)) return { kind: 'unreadable' }
    return { kind: 'value', value: desc.value }
  } catch {
    return { kind: 'unreadable' }
  }
}

type PusherCountRead = 'zero' | 'positive' | 'unreadable'

function readPusherCount(map: Record<string, unknown>, id: string): PusherCountRead {
  const entry = readOwnDataProp(map, id)
  if (entry.kind === 'missing') return 'zero'
  if (entry.kind === 'unreadable') return 'unreadable'
  const v = entry.value
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v > 0 ? 'positive' : 'zero'
  return 'unreadable'
}

function readPusherHolds(host: unknown): PusherHoldsLike | null {
  const top = readOwnDataProp(host, '_pusher_holds')
  if (top.kind !== 'value' || !isRecord(top.value)) return null
  const held = readOwnDataProp(top.value, 'held')
  const waiting = readOwnDataProp(top.value, 'waiting')
  const pushing = readOwnDataProp(top.value, 'pushing')
  if (
    held.kind !== 'value' ||
    !isRecord(held.value) ||
    waiting.kind !== 'value' ||
    !isRecord(waiting.value) ||
    pushing.kind !== 'value' ||
    !isRecord(pushing.value)
  ) {
    return null
  }
  return { held: held.value, waiting: waiting.value, pushing: pushing.value }
}

export type SyncWaitDiagDeps = {
  readonly now?: () => number
  readonly isOwner: () => boolean
  readonly sampleRoute: () => SyncWaitRouteFacts
  readonly warn: (line: string) => void
}

export function createSyncWaitDiag(deps: SyncWaitDiagDeps) {
  const nowFn = deps.now ?? Date.now
  let emitted = 0

  const safeBool = (fn: () => boolean): boolean => {
    try {
      return fn() === true
    } catch {
      return false
    }
  }

  const safeNow = (): number => {
    try {
      return nowFn()
    } catch {
      return NaN
    }
  }

  return {
    emittedCount: (): number => emitted,
    onLongWait: (snap: SyncSignLongWait): void => {
      if (emitted >= SYNC_WAIT_DIAG_MAX_LINES) return
      if (typeof snap.ageMs !== 'number' || !Number.isFinite(snap.ageMs) || snap.ageMs < SYNC_WAIT_DIAG_MIN_AGE_MS) {
        return
      }
      if (!isSyncWaitDiagActiveAt(safeNow())) return
      if (!safeBool(deps.isOwner)) return
      let route: SyncWaitRouteFacts
      try {
        route = deps.sampleRoute()
      } catch {
        return
      }
      const line = formatSyncWaitLine({
        build: SYNC_WAIT_DIAG_BUILD,
        ageMs: snap.ageMs,
        confirmed: snap.confirmed,
        current: snap.current,
        latestConfirmed: snap.latestConfirmed,
        inCache: snap.inCache,
        doubt: snap.doubt,
        wakePhase: snap.wakePhase,
        endingDue: snap.endingDue,
        workBlocked: snap.workBlocked,
        ...route,
      })
      if (line.length > SYNC_WAIT_DIAG_LINE_MAX || !SYNC_WAIT_DIAG_RE.test(line)) return
      if (emitted >= SYNC_WAIT_DIAG_MAX_LINES || !isSyncWaitDiagActiveAt(safeNow()) || !safeBool(deps.isOwner)) return
      emitted++
      try {
        deps.warn(line)
      } catch {
        // diagnostic sink must never disrupt sync_sign
      }
    },
  }
}
