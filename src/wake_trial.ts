// Single-pass wake trial for the Firestore Listen backchannel (controller starts off; route
// enables once after confirmed owner sign-in at the main address on an iPhone, off in this window until reload).
// Kept independent of wake_trace.ts (no six-line cap, no removal date, strict SID/database tracking)
// and of fetch_policy.ts (initial AID=0, Write, POST, auth, and proxy rules stay untouched).
// Adds zero timers, zero storage writes, zero network requests, and zero publications.

import { EMULATOR_FIRESTORE_ORIGIN, PROD_FIRESTORE_ORIGIN } from './fetch_policy.js'
import { RESUME_PROBE_AFTER_MS, WAKE_NUDGE_AFTER_MS, wakeNudgePhoneApp, type WakeNudgeAction } from './page_lifecycle.js'
import { isAllowedNativeSignInUrl } from './signin_trial.js'

export const WAKE_TRIAL_WINDOW_MS = 5_000
export const WAKE_TRIAL_MIN_HIDE_MS = WAKE_NUDGE_AFTER_MS
export const WAKE_TRIAL_MAX_HIDE_MS = RESUME_PROBE_AFTER_MS

export type WakeTrialLoadFacts = {
  readonly platform: unknown
  readonly isTopLevel: boolean
  readonly fixed: boolean
  readonly sharedOrigin: boolean
  readonly href: string
}

export function isWakeTrialLoadEligible(facts: WakeTrialLoadFacts): boolean {
  return (
    wakeNudgePhoneApp({ platform: facts.platform }) &&
    facts.isTopLevel === true &&
    facts.fixed === false &&
    facts.sharedOrigin === false &&
    isAllowedNativeSignInUrl(facts.href)
  )
}

export type WakeTrialCommand = 'on' | 'off' | 'status' | 'invalid'

export const WAKE_TRIAL_MESSAGES = Object.freeze({
  invalidSyntax: 'Use /_wake_trial on, /_wake_trial off or /_wake_trial status.',
  requiresApp: 'Wake trial requires your signed-in notebook opened at the main address on an iPhone.',
})

export type WakeTrialResult = {
  readonly wakeTime: number
  readonly used: boolean
  readonly elapsedMs: number | null
}

export type WakeTrialResponseLike = {
  readonly status: number
  readonly redirected?: boolean
  readonly url?: string
}

export type WakeTrialFetchHandle = {
  onResponse: (resp: WakeTrialResponseLike) => boolean
}

export type WakeTrialArmInput = {
  readonly wakeTime: number
  readonly hiddenMs: number
  readonly online: boolean
  readonly visible: boolean
  readonly nudge: WakeNudgeAction
  readonly dueProbe: boolean
  readonly recovering: boolean
  readonly stopped: boolean
  readonly read: Promise<unknown> | undefined
}

export type ListenRequestInfo =
  | { readonly kind: 'handshake' }
  | { readonly kind: 'terminate'; readonly sid: string }
  | { readonly kind: 'backchannel'; readonly sid: string; readonly laterAid: boolean }
  | { readonly kind: 'forward'; readonly sid: string }

const LISTEN_PATH = '/google.firestore.v1.Firestore/Listen/channel'
const CMD_RE = /^\/_wake_trial(?:\s|$)/
const DIGITS_RE = /^\d+$/
const CANONICAL_AID_RE = /^(?:0|[1-9]\d*)$/

export function parseWakeTrialCommand(text: string): WakeTrialCommand | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!CMD_RE.test(trimmed)) return null
  const arg = trimmed.slice('/_wake_trial'.length).trim()
  return arg === '' || arg === 'status' ? 'status' : arg === 'on' || arg === 'off' ? arg : 'invalid'
}

export function formatWakeTrialStatus(enabled: boolean, lastResult: WakeTrialResult | null): string {
  const mode = enabled ? 'Wake trial: on.' : 'Wake trial: off in this window until reload.'
  if (!lastResult) return `${mode} Last armed wake: none.`
  const iso = Number.isFinite(lastResult.wakeTime) ? new Date(lastResult.wakeTime).toISOString() : 'unknown'
  const detail = lastResult.used ? `pass used in ${lastResult.elapsedMs} ms` : 'pass not used'
  return `${mode} Last armed wake: ${lastResult.wakeTime} (${iso}), ${detail}.`
}

// Strict parser for well-formed Firestore Listen WebChannel requests against the single configured
// origin, exact Listen path, and exact app database. Returns null for Write/channel, other origins,
// URL credentials, wrong/missing/duplicate database, or malformed parameters.
export function classifyListenRequest(
  target: URL | null,
  method: string,
  usingEmulators: boolean,
  appDatabase: string | null
): ListenRequestInfo | null {
  if (!target || !appDatabase) return null
  if (target.username !== '' || target.password !== '') return null
  const configuredOrigin = usingEmulators ? EMULATOR_FIRESTORE_ORIGIN : PROD_FIRESTORE_ORIGIN
  if (target.origin !== configuredOrigin) return null
  if (target.pathname !== LISTEN_PATH) return null
  const dbs = target.searchParams.getAll('database')
  if (dbs.length !== 1 || dbs[0] !== appDatabase) return null

  const isTerminate = target.searchParams.getAll('TYPE').some(t => t.toLowerCase() === 'terminate')
  const sids = target.searchParams.getAll('SID')
  const rids = target.searchParams.getAll('RID')
  const aids = target.searchParams.getAll('AID')
  const singleSid = sids.length === 1 && sids[0].trim().length > 0 ? sids[0] : null

  if (isTerminate) {
    if (method !== 'GET' && method !== 'POST') return null
    if (!singleSid) return null
    if (rids.length !== 1 || (rids[0] !== 'rpc' && !DIGITS_RE.test(rids[0]))) return null
    return { kind: 'terminate', sid: singleSid }
  }
  if (method === 'POST' && sids.length === 0) {
    if (rids.length !== 1 || !DIGITS_RE.test(rids[0])) return null
    if (aids.length !== 0) return null
    return { kind: 'handshake' }
  }
  if (!singleSid) return null
  if (method === 'GET') {
    if (rids.length !== 1 || rids[0] !== 'rpc') return null
    if (aids.length !== 1 || !CANONICAL_AID_RE.test(aids[0])) return null
    return { kind: 'backchannel', sid: singleSid, laterAid: aids[0] !== '0' }
  }
  if (method === 'POST') {
    if (rids.length !== 1 || !DIGITS_RE.test(rids[0])) return null
    if (aids.length !== 1 || !CANONICAL_AID_RE.test(aids[0])) return null
    return { kind: 'forward', sid: singleSid }
  }
  return null
}

function readNow(fn: () => number): number {
  try {
    const t = fn()
    return typeof t === 'number' && Number.isFinite(t) ? t : Number.NaN
  } catch {
    return Number.NaN
  }
}

export function createWakeTrial(deps: {
  now?: () => number
  usingEmulators: boolean
  appDatabase: string | null
  initialHidden?: boolean
  isEligibleContext: () => boolean
  isVisible: () => boolean
  isOnline: () => boolean
}) {
  const nowFn = deps.now ?? Date.now
  let enabled = false
  let isHidden = deps.initialHidden === true
  let currentSid: string | null = null
  let preHideSid: string | null = null
  let lastResult: WakeTrialResult | null = null

  type ActiveAttempt = {
    readonly sid: string
    readonly wakeTime: number
    readonly startedAt: number
  }
  let active: ActiveAttempt | null = null

  const safeCheck = (fn: () => boolean): boolean => {
    try {
      return fn() === true
    } catch {
      return false
    }
  }

  const retire = () => {
    active = null
  }

  const inWindow = (attempt: ActiveAttempt): number | null => {
    const elapsed = readNow(nowFn) - attempt.startedAt
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= WAKE_TRIAL_WINDOW_MS) return null
    return elapsed
  }

  return {
    isEnabled: () => enabled,
    getLastResult: () => lastResult,
    setEnabled(on: boolean): { ok: boolean; enabled: boolean; status: string } {
      if (!safeCheck(deps.isEligibleContext)) {
        enabled = false
        retire()
        return { ok: false, enabled: false, status: WAKE_TRIAL_MESSAGES.requiresApp }
      }
      enabled = on === true
      if (!enabled) retire()
      return { ok: true, enabled, status: formatWakeTrialStatus(enabled, lastResult) }
    },
    status(): { ok: boolean; enabled: boolean; status: string } {
      if (!safeCheck(deps.isEligibleContext)) {
        return { ok: false, enabled: false, status: WAKE_TRIAL_MESSAGES.requiresApp }
      }
      return { ok: true, enabled, status: formatWakeTrialStatus(enabled, lastResult) }
    },
    onHidden(): void {
      retire()
      if (isHidden) return
      isHidden = true
      preHideSid = currentSid
    },
    onVisibleReturn(input?: WakeTrialArmInput): boolean {
      isHidden = false
      const candidateSid = preHideSid
      preHideSid = null
      retire()
      if (!input || !enabled || !candidateSid) return false
      if (!safeCheck(deps.isEligibleContext)) return false
      if (!input.online || !input.visible || !safeCheck(deps.isOnline) || !safeCheck(deps.isVisible)) return false
      if (input.nudge !== 'nudge') return false
      if (
        !Number.isFinite(input.hiddenMs) ||
        input.hiddenMs < WAKE_TRIAL_MIN_HIDE_MS ||
        input.hiddenMs >= WAKE_TRIAL_MAX_HIDE_MS
      ) {
        return false
      }
      if (input.dueProbe || input.recovering || input.stopped) return false
      if (!input.read) return false
      const startedAt = Number.isFinite(input.wakeTime) ? input.wakeTime : readNow(nowFn)
      if (!Number.isFinite(startedAt)) return false
      const attempt: ActiveAttempt = {
        sid: candidateSid,
        wakeTime: Math.round(startedAt),
        startedAt,
      }
      active = attempt
      lastResult = Object.freeze({ wakeTime: attempt.wakeTime, used: false, elapsedMs: null })
      void Promise.resolve(input.read).then(
        () => {
          if (active === attempt) active = null
        },
        () => {
          if (active === attempt) active = null
        }
      )
      return true
    },
    onOffline: retire,
    onNetworkRestart: retire,
    onStop: retire,
    cancel: retire,
    clear(): void {
      enabled = false
      active = null
      lastResult = null
      currentSid = null
      preHideSid = null
    },
    onFetchStart(target: URL | null, method: string, usingEmulators: boolean): WakeTrialFetchHandle | null {
      if (usingEmulators !== deps.usingEmulators) return null
      const info = classifyListenRequest(target, method, usingEmulators, deps.appDatabase)
      if (!info) return null
      if (info.kind === 'handshake') {
        currentSid = null
        preHideSid = null
        retire()
        return null
      }
      if (info.kind === 'terminate') {
        if (currentSid === info.sid) currentSid = null
        if (preHideSid === info.sid) preHideSid = null
        if (active && active.sid === info.sid) retire()
        return null
      }
      currentSid = info.sid
      if (preHideSid !== null && preHideSid !== info.sid) preHideSid = null
      if (active && active.sid !== info.sid) retire()

      if (info.kind !== 'backchannel' || !info.laterAid) return null
      const attempt = active
      if (!attempt) return null
      if (!enabled || !safeCheck(deps.isEligibleContext) || !safeCheck(deps.isVisible) || !safeCheck(deps.isOnline)) {
        retire()
        return null
      }
      if (inWindow(attempt) === null) {
        retire()
        return null
      }
      let handled = false
      return {
        onResponse(resp: WakeTrialResponseLike): boolean {
          if (handled) return false
          handled = true
          if (active !== attempt) return false
          if (!enabled || !safeCheck(deps.isEligibleContext) || !safeCheck(deps.isVisible) || !safeCheck(deps.isOnline)) {
            retire()
            return false
          }
          const elapsed = inWindow(attempt)
          if (elapsed === null) {
            retire()
            return false
          }
          if (resp.status !== 400) return false
          if (resp.redirected !== false) return false
          if (typeof resp.url === 'string' && resp.url.length > 0) {
            let respUrl: URL
            try {
              respUrl = new URL(resp.url)
            } catch {
              return false
            }
            const respInfo = classifyListenRequest(respUrl, 'GET', deps.usingEmulators, deps.appDatabase)
            if (!respInfo || respInfo.kind !== 'backchannel' || !respInfo.laterAid || respInfo.sid !== attempt.sid) {
              return false
            }
          }
          active = null
          lastResult = Object.freeze({
            wakeTime: attempt.wakeTime,
            used: true,
            elapsedMs: Math.round(elapsed),
          })
          return true
        },
      }
    },
  }
}

export type WakeTrial = ReturnType<typeof createWakeTrial>
