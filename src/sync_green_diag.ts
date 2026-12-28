// Historical readers for retired sync-sign green diagnostics (`green1 ` and `green2 `),
// plus the personal-owner predicate and balanced active save-task counter.

const END_ISO = '2027-01-08T08:00:00Z'
export const SYNC_GREEN_DIAG = Object.freeze({ maxLines: 8, maxDelayMs: 9_999_999, endIso: END_ISO, endMs: Date.parse(END_ISO) })
export const SYNC_GREEN_DIAG_V1_RE =
  /^green1 at=(?:0|[1-9]\d{0,12}) d=(?:0|[1-9]\d{0,6}) (?:r=(?:display-blocked|receipt-blocked|shown) w=-|r=work-blocked w=(?:ops(?:,pr)?(?:,def)?|pr(?:,def)?|def|other))$/
export const SYNC_GREEN_DIAG_RE =
  /^green2 at=(?:0|[1-9]\d{0,12}) d=(?:0|[1-9]\d{0,6}) (?:r=(?:display-blocked|receipt-blocked|shown) w=-|r=work-blocked w=(?:ops(?:,pr)?(?:,def)?|pr(?:,def)?|def|other)) wait=[01] saves=(?:0|1|multi|unknown)$/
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
export function createSaveTaskCounter() {
  let active = 0
  return {
    count: (): number => active,
    begin: (): (() => void) => {
      active++
      let settled = false
      return () => {
        if (!settled) {
          settled = true
          active--
        }
      }
    },
  }
}
