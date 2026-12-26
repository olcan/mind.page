// Temporary bounded diagnostic for sync-sign green decisions (`green1 ` via `warnDiagnostic`).
// Owner-only, capped, fixed expiry; `w=other` means all three cheap flags were false or `readWorkFlags` was absent/threw.
import type { SyncSignGreenDecision } from './sync_sign.js'

const END_ISO = '2027-01-08T08:00:00Z'
export const SYNC_GREEN_DIAG = Object.freeze({ maxLines: 8, maxDelayMs: 9_999_999, endIso: END_ISO, endMs: Date.parse(END_ISO) })
export const SYNC_GREEN_DIAG_RE =
  /^green1 at=(?:0|[1-9]\d{0,12}) d=(?:0|[1-9]\d{0,6}) (?:r=(?:display-blocked|receipt-blocked|shown) w=-|r=work-blocked w=(?:ops(?:,pr)?(?:,def)?|pr(?:,def)?|def|other))$/
export type SyncGreenWorkFlags = { readonly ops?: boolean; readonly pr?: boolean; readonly def?: boolean }
export type PersonalOwnerState = {
  readonly ownerUid: string; readonly authStateReceived: boolean
  readonly confirmedUid: string | null | undefined; readonly currentUid: string | null | undefined; readonly actingUid: string | null | undefined
  readonly signedIn: boolean; readonly fixed: boolean; readonly sharedOrigin: boolean; readonly admin: boolean; readonly anonymous: boolean; readonly readonly: boolean
  readonly signingIn: boolean; readonly signingOut: boolean; readonly signedOut: boolean; readonly accountLeft: boolean
}
export const isPersonalOwner = (s: PersonalOwnerState): boolean =>
  !!s.ownerUid && s.authStateReceived && s.confirmedUid === s.ownerUid && s.currentUid === s.ownerUid && s.actingUid === s.ownerUid &&
  s.signedIn && !s.fixed && !s.sharedOrigin && !s.admin && !s.anonymous && !s.readonly &&
  !s.signingIn && !s.signingOut && !s.signedOut && !s.accountLeft
export type SyncGreenDiagDeps = {
  readonly sink: (line: string) => void; readonly isOwner: () => boolean
  readonly readWorkFlags?: () => SyncGreenWorkFlags; readonly wallNow?: () => number
}
const clampInt = (n: number, max: number): number => (typeof n === 'number' ? Math.max(0, Math.min(max, Math.round(n))) || 0 : 0)

export function formatSyncGreenDecision(d: SyncSignGreenDecision, work?: SyncGreenWorkFlags): string {
  const at = clampInt(d.wakeAt, SYNC_GREEN_DIAG.endMs), delay = clampInt(d.delayMs, SYNC_GREEN_DIAG.maxDelayMs)
  const w = d.result !== 'work-blocked' ? '-' : [work?.ops && 'ops', work?.pr && 'pr', work?.def && 'def'].filter(Boolean).join(',') || 'other'
  return `green1 at=${at} d=${delay} r=${d.result} w=${w}`
}
export function createSyncGreenDiag(deps: SyncGreenDiagDeps): (d: SyncSignGreenDecision) => void {
  const wallNow = deps.wallNow ?? Date.now
  let emitted = 0
  return d => {
    if (emitted >= SYNC_GREEN_DIAG.maxLines) return
    let t: number
    try { if (deps.isOwner() !== true) return; t = wallNow() } catch { return }
    if (typeof t !== 'number' || !Number.isFinite(t) || t >= SYNC_GREEN_DIAG.endMs) return
    let work: SyncGreenWorkFlags | undefined
    if (d.result === 'work-blocked' && deps.readWorkFlags) try { work = deps.readWorkFlags() } catch {}
    const line = formatSyncGreenDecision(d, work)
    if (!SYNC_GREEN_DIAG_RE.test(line)) return
    emitted++
    try { deps.sink(line) } catch {}
  }
}
