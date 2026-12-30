// Bounded observation-only diagnostic trace for slow wake returns (`wake1 ` via `warnDiagnostic`).
// Cautions for readers: `ch=` counts requests by category without arrival order; `n` includes unknown
// or pre-hide-absent sessions; fetch sees HTTP headers only (a 200 can precede a stalled body); and
// `end=lim` can carry a read answer `a` while an already-received snapshot's application `p` stayed open.
// Issues no fetch, read, write, listener, storage write, or timer beyond one 60 s deadline timer.
// Session IDs are compared in memory only and never leave it.

import { EMULATOR_FIRESTORE_ORIGIN, PROD_FIRESTORE_ORIGIN } from './fetch_policy.js'
import { WAKE_NUDGE_LATE_TIMEOUT_MS, type TabLockSnapshot } from './page_lifecycle.js'

export const WAKE_TRACE_END_ISO = '2027-01-01T08:00:00Z'
export const WAKE_TRACE_END_MS = Date.parse(WAKE_TRACE_END_ISO)
export const WAKE_TRACE_MAX_LINES = 6
export const WAKE_TRACE_LINE_MAX = 199
export const WAKE_TRACE_LIMIT_MS = WAKE_NUDGE_LATE_TIMEOUT_MS

const COUNT_MAX = 999
const WIN_MAX = 99
const LISTEN_PATH = '/google.firestore.v1.Firestore/Listen/channel'
const WRITE_PATH = '/google.firestore.v1.Firestore/Write/channel'
const POS_DEC = /^[1-9]\d*$/
const OUT_RANK = ['400', '4x', '5x', 'e', 'u', 'ox', '3', '2']

export type WakeTraceEnv = {
  shell?: unknown
  platform?: unknown
  standalone?: unknown
}

export type WakeTraceFetchHandle = {
  onResponse: (status: unknown) => void
  onReject: () => void
}

export const isWakeTraceActiveAt = (wallMs: number): boolean =>
  typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs < WAKE_TRACE_END_MS

export function normPlatform(platform: unknown): string {
  if (typeof platform !== 'string') return 'oth'
  if (platform === 'iPhone') return 'iph'
  if (platform === 'iPad') return 'ipa'
  if (platform === 'iPod') return 'ipo'
  if (platform.startsWith('Mac')) return 'mac'
  if (platform.startsWith('Win')) return 'win'
  if (platform.startsWith('Linux')) return 'lin'
  return 'oth'
}

const normStandalone = (v: unknown): string => (v === true ? '1' : v === false ? '0' : 'u')

function statusClass(status: unknown): string {
  if (typeof status !== 'number' || !Number.isFinite(status)) return 'ox'
  const c = Math.trunc(status)
  if (c === 400) return '400'
  if (c >= 200 && c < 300) return '2'
  if (c >= 300 && c < 400) return '3'
  if (c >= 400 && c < 500) return '4x'
  if (c >= 500 && c < 600) return '5x'
  return 'ox'
}

function classifyChannel(target: URL | null, method: string, usingEmulators: boolean) {
  if (!target || target.username !== '' || target.password !== '') return null
  if (target.origin !== (usingEmulators ? EMULATOR_FIRESTORE_ORIGIN : PROD_FIRESTORE_ORIGIN)) return null
  const channel: 'L' | 'W' | null =
    target.pathname === LISTEN_PATH ? 'L' : target.pathname === WRITE_PATH ? 'W' : null
  if (!channel) return null
  const m = method === 'GET' ? 'G' : method === 'POST' ? 'P' : 'O'
  const isTerminate = target.searchParams.getAll('TYPE').some(t => t.toLowerCase() === 'terminate')
  const sids = target.searchParams.getAll('SID')
  const sid = sids.length === 1 && sids[0].length > 0 ? sids[0] : null
  const rids = target.searchParams.getAll('RID')
  const rpcOk = m !== 'G' || (rids.length === 1 && rids[0] === 'rpc')
  const aids = target.searchParams.getAll('AID')
  const aid = aids.length === 1 ? aids[0] : null
  const frame: 'i' | 'l' | 't' | 'o' = isTerminate
    ? 't'
    : sids.length === 0 || (sid !== null && aid === '0' && rpcOk)
      ? 'i'
      : sid !== null && aid !== null && POS_DEC.test(aid) && rpcOk
        ? 'l'
        : 'o'
  return { channel, m, frame, sid, isTerminate }
}

const bucketRank = (k: string) =>
  'LW'.indexOf(k[0]) * 1000 +
  'sn'.indexOf(k[3]) * 500 +
  'GPO'.indexOf(k[1]) * 100 +
  'lito'.indexOf(k[2]) * 20 +
  OUT_RANK.indexOf(k.slice(4))

const fmtDelta = (ms: number | null): string =>
  ms !== null && Number.isFinite(ms) && ms >= 0 && ms < WAKE_TRACE_LIMIT_MS ? String(Math.round(ms)) : '-'

const fmtEpoch = (ms: number): string =>
  Number.isFinite(ms) && ms >= 0 ? String(Math.min(WAKE_TRACE_END_MS, Math.round(ms))) : '0'

function formatBuckets(head: string, buckets: ReadonlyMap<string, number>): string {
  const entries: Array<{ key: string; count: number }> = []
  for (const [key, raw] of buckets) {
    if (raw > 0) entries.push({ key, count: Math.min(COUNT_MAX, Math.trunc(raw)) })
  }
  if (entries.length === 0) return (head + '-').slice(0, WAKE_TRACE_LINE_MAX)

  entries.sort((a, b) => bucketRank(a.key) - bucketRank(b.key))
  let out = head
  let remaining = entries.reduce((sum, e) => sum + e.count, 0)
  let kept = 0
  for (const e of entries) {
    const sep = kept > 0 ? ',' : ''
    const tok = `${e.key}:${e.count}`
    const remAfter = remaining - e.count
    const tail = remAfter > 0 ? `,+${Math.min(COUNT_MAX, remAfter)}` : ''
    if (out.length + sep.length + tok.length + tail.length > WAKE_TRACE_LINE_MAX) break
    out += sep + tok
    remaining = remAfter
    kept++
  }
  if (remaining > 0) out += `${kept > 0 ? ',' : ''}+${Math.min(COUNT_MAX, remaining)}`
  return out.slice(0, WAKE_TRACE_LINE_MAX)
}

function readTime(fn: () => number): number {
  try {
    const t = fn()
    return typeof t === 'number' && Number.isFinite(t) ? t : NaN
  } catch {
    return NaN
  }
}

export function createWakeTrace<Timer = ReturnType<typeof setTimeout>>(deps: {
  now?: () => number
  wallNow?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (id: Timer | undefined) => void
  warn: (line: string) => void
  env: () => WakeTraceEnv
}) {
  const nowFn = deps.now ?? Date.now
  const wallFn = deps.wallNow ?? nowFn
  const setT =
    deps.setTimer ?? (((fn: () => void, ms: number) => setTimeout(fn, ms)) as unknown as (fn: () => void, ms: number) => Timer)
  const clearT =
    deps.clearTimer ?? ((id: Timer | undefined) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))

  if (!isWakeTraceActiveAt(readTime(wallFn))) return null

  let disabled = false
  let emitted = 0
  let isHidden = false
  const lastSid: Record<'L' | 'W', string | null> = { L: null, W: null }
  let preHideSid: Record<'L' | 'W', string | null> = { L: null, W: null }

  const disable = () => {
    disabled = true
    lastSid.L = lastSid.W = preHideSid.L = preHideSid.W = null
  }

  const activeWall = (): number | null => {
    if (disabled) return null
    const wall = readTime(wallFn)
    if (emitted < WAKE_TRACE_MAX_LINES && isWakeTraceActiveAt(wall)) return wall
    disable()
    return null
  }

  const makeTrace = (visWall: number, startedAt: number, readMs: number | null) => ({
    visWall,
    startedAt,
    readMs,
    slow: false,
    pushProfilePending: null as boolean | null,
    win: '-' as '-' | 'u' | number,
    iw: '-' as '-' | 'p' | 'e' | 'nt' | number,
    ansMs: null as number | null,
    readOutcome: null as 'ok' | 'err' | null,
    firstSnapReceipt: null as number | null,
    firstSnapMs: null as number | null,
    firstSnapKind: '-' as 'c' | 'm' | '-',
    firstApp: undefined as number | null | undefined,
    preHideSid: { L: preHideSid.L, W: preHideSid.W },
    buckets: new Map<string, number>(),
    timer: undefined as Timer | undefined,
  })
  type Trace = ReturnType<typeof makeTrace>
  let active: Trace | null = null

  const bump = (buckets: Map<string, number>, key: string, delta: number) => {
    const next = (buckets.get(key) ?? 0) + delta
    if (next <= 0) buckets.delete(key)
    else buckets.set(key, next)
  }

  const closeActive = (end: 'ok' | 'err' | 'lim' | 'hide' | 'off' | 'can') => {
    const tr = active
    if (!tr) return
    const elapsed = readTime(nowFn) - tr.startedAt
    const finalEnd = Number.isFinite(elapsed) && elapsed >= WAKE_TRACE_LIMIT_MS ? 'lim' : end
    active = null
    if (tr.timer !== undefined) {
      try {
        clearT(tr.timer)
      } catch {}
    }
    if (!tr.slow || activeWall() === null) return
    let envFacts: WakeTraceEnv = {}
    try {
      envFacts = deps.env() ?? {}
    } catch {}
    const iw = tr.iw === 'nt' ? '-' : typeof tr.iw === 'number' ? fmtDelta(tr.iw) : tr.iw
    const pr = tr.pushProfilePending === null ? '-' : tr.pushProfilePending ? '1' : '0'
    const head =
      `wake1 v=${fmtEpoch(tr.visWall)} r=${fmtDelta(tr.readMs)} a=${fmtDelta(tr.ansMs)}` +
      ` s=${fmtDelta(tr.firstSnapMs)} p=${fmtDelta(tr.firstApp ?? null)} k=${tr.firstSnapKind}` +
      ` end=${finalEnd} sh=${envFacts.shell ? 1 : 0}` +
      ` pl=${normPlatform(envFacts.platform)} st=${normStandalone(envFacts.standalone)}` +
      ` w=${tr.win} pr=${pr} iw=${iw} ch=`
    const line = formatBuckets(head, tr.buckets)
    if (activeWall() === null) return
    emitted++
    if (emitted >= WAKE_TRACE_MAX_LINES) disable()
    try {
      deps.warn(line)
    } catch {
      // diagnostic sink must never disrupt caller control flow
    }
  }

  const step = (tr: Trace): number | null | 'expired' => {
    const d = readTime(nowFn) - tr.startedAt
    if (!Number.isFinite(d)) return null
    if (d >= WAKE_TRACE_LIMIT_MS) {
      closeActive('lim')
      return 'expired'
    }
    return d < 0 ? null : Math.round(d)
  }

  const onReadSettled = (tr: Trace, outcome: 'ok' | 'err') => {
    if (active !== tr || tr.readOutcome !== null) return
    const ms = step(tr)
    if (ms === 'expired') return
    tr.readOutcome = outcome
    tr.ansMs = ms
    if (!tr.slow || outcome === 'err' || tr.firstSnapReceipt === null || tr.firstApp !== undefined) {
      closeActive(outcome)
    }
  }

  return {
    onVisibility(hidden: boolean) {
      if (!hidden) {
        isHidden = false
        return
      }
      if (active) closeActive('hide')
      if (activeWall() === null || isHidden) return
      isHidden = true
      preHideSid = { L: lastSid.L, W: lastSid.W }
    },
    onWakeStart(visAt: number, readAt: number, read: Promise<unknown>) {
      if (active) closeActive('can')
      isHidden = false
      const wall = activeWall()
      if (wall === null) return
      const startedAt = Number.isFinite(visAt) ? visAt : readTime(nowFn)
      const tr = makeTrace(deps.wallNow ? wall : startedAt, startedAt, readAt - startedAt)
      active = tr
      void Promise.resolve(read).then(
        () => onReadSettled(tr, 'ok'),
        () => onReadSettled(tr, 'err')
      )
    },
    onSlow(pushProfilePending: boolean) {
      const tr = active
      if (!tr || tr.slow) return
      tr.slow = true
      const ms = step(tr)
      if (ms === 'expired') return
      tr.pushProfilePending = Boolean(pushProfilePending)
      try {
        tr.timer = setT(() => {
          if (active === tr) closeActive('lim')
        }, Math.max(0, WAKE_TRACE_LIMIT_MS - (ms ?? 0)))
      } catch {}
    },
    onInstanceWrite(write: Promise<unknown>) {
      const tr = active
      if (!tr || !tr.slow || tr.readOutcome !== null || tr.iw !== '-') return
      if (step(tr) === 'expired') return
      tr.iw = 'p'
      void Promise.resolve(write).then(
        () => {
          if (active !== tr || tr.readOutcome !== null || tr.iw !== 'p') return
          const ms = step(tr)
          if (ms === 'expired') return
          tr.iw = ms === null ? 'nt' : ms
        },
        () => {
          if (active !== tr || tr.readOutcome !== null || tr.iw !== 'p') return
          if (step(tr) === 'expired') return
          tr.iw = 'e'
        }
      )
    },
    onLockQuery(query: Promise<TabLockSnapshot | null>) {
      const tr = active
      if (!tr || tr.readOutcome !== null || readTime(nowFn) - tr.startedAt >= WAKE_TRACE_LIMIT_MS) return
      const record = (snap: TabLockSnapshot | null) => {
        if (active !== tr || tr.readOutcome !== null || readTime(nowFn) - tr.startedAt >= WAKE_TRACE_LIMIT_MS) return
        tr.win =
          !snap || !snap.ownHeld
            ? 'u'
            : Math.min(WIN_MAX, 1 + Math.max(0, Math.trunc(snap.otherHeld || 0)) + Math.max(0, Math.trunc(snap.otherPending || 0)))
      }
      void Promise.resolve(query).then(record, () => record(null))
    },
    onServerReceipt(receiptN: number, hasChanges: boolean) {
      const tr = active
      if (!tr || tr.firstSnapReceipt !== null) return
      const ms = step(tr)
      if (ms === 'expired') return
      tr.firstSnapReceipt = receiptN
      tr.firstSnapMs = ms
      tr.firstSnapKind = hasChanges ? 'c' : 'm'
    },
    onServerApplied(receiptN: number, sealed: boolean) {
      const tr = active
      if (!tr || tr.firstSnapReceipt !== receiptN || tr.firstApp !== undefined) return
      const ms = step(tr)
      if (ms === 'expired') return
      tr.firstApp = sealed ? ms : null
      if (tr.readOutcome !== null) closeActive(tr.readOutcome)
    },
    onCancel(reason: 'off' | 'can' = 'can') {
      if (active) closeActive(reason)
    },
    onFetchStart(target: URL | null, method: string, usingEmulators: boolean): WakeTraceFetchHandle | null {
      if (activeWall() === null) return null
      const info = classifyChannel(target, method, usingEmulators)
      if (!info) return null
      if (info.sid !== null && !info.isTerminate) lastSid[info.channel] = info.sid
      const tr = active
      if (!tr || tr.readOutcome !== null || step(tr) === 'expired') return null
      const sess = info.sid !== null && info.sid === tr.preHideSid[info.channel] ? 's' : 'n'
      const prefix = `${info.channel}${info.m}${info.frame}${sess}`
      const pendingKey = `${prefix}u`
      bump(tr.buckets, pendingKey, 1)
      let done = false
      const settle = (out: string) => {
        if (done) return
        done = true
        if (active !== tr || tr.readOutcome !== null || step(tr) === 'expired') return
        bump(tr.buckets, pendingKey, -1)
        bump(tr.buckets, `${prefix}${out}`, 1)
      }
      return {
        onResponse: status => settle(statusClass(status)),
        onReject: () => settle('e'),
      }
    },
  }
}

export type WakeTrace = NonNullable<ReturnType<typeof createWakeTrace>>
