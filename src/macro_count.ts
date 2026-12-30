// Temporary totals-only counter for the background macro pass (`macro1 ` via `warnDiagnostic`).
// Emits at most one printable-ASCII line (< 200 bytes) per load for the top-level personal owner
// before the fixed UTC cutoff; zero timers, zero per-item state, zero forced writes.

import { normPlatform } from './wake_trace.js'

export const MACRO_COUNT_BUILD = 'macro1a'
export const MACRO_COUNT_END_ISO = '2027-01-07T00:00:00Z'
export const MACRO_COUNT_END_MS = Date.parse(MACRO_COUNT_END_ISO)
export const MACRO_COUNT_LIMIT_MS = 120_000
export const MACRO_COUNT_LINE_MAX = 199

const COUNT_MAX = 999_999
const MS_MAX = 999_999_999
const BUILD_RE = /^[0-9a-z]{1,12}$/
const PL_RE = /^(?:iph|ipa|ipo|mac|win|lin|oth)$/

export const MACRO_COUNT_RE =
  /^macro1 b=([0-9a-z]{1,12}) sh=([01]) pl=(iph|ipa|ipo|mac|win|lin|oth) h=([01]) end=(done|lim) n=(0|[1-9]\d{0,5}) s=([1-9]\d{0,5}) r=(0|[1-9]\d{0,5}) x=(0|[1-9]\d{0,5}) span=(0|[1-9]\d{0,8}) scan=(0|[1-9]\d{0,8})$/

export type MacroCountSample = {
  readonly build: string
  readonly shell: boolean
  readonly platform: string
  readonly hidden: boolean
  readonly end: 'done' | 'lim'
  readonly listLength: number
  readonly scans: number
  readonly attempts: number
  readonly catches: number
  readonly spanMs: number
  readonly scanMs: number
}

export type MacroCountDeps = {
  readonly now: () => number
  readonly wallNow?: () => number
  readonly isEligible: () => boolean
  readonly isHidden: () => boolean
  readonly shell: () => boolean
  readonly platform: () => unknown
  readonly warn: (line: string) => void
}

const isIntIn = (v: number, min: number, max: number): boolean =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

export function formatMacroCountLine(s: MacroCountSample): string | null {
  if (s.build !== MACRO_COUNT_BUILD || !BUILD_RE.test(s.build) || !PL_RE.test(s.platform)) return null
  if (typeof s.shell !== 'boolean' || typeof s.hidden !== 'boolean') return null
  if (s.end !== 'done' && s.end !== 'lim') return null
  if (
    !isIntIn(s.listLength, 0, COUNT_MAX) ||
    !isIntIn(s.scans, 1, COUNT_MAX) ||
    !isIntIn(s.attempts, 0, COUNT_MAX) ||
    !isIntIn(s.catches, 0, s.attempts)
  )
    return null
  if (typeof s.spanMs !== 'number' || !Number.isFinite(s.spanMs) || s.spanMs < 0) return null
  if (typeof s.scanMs !== 'number' || !Number.isFinite(s.scanMs) || s.scanMs < 0) return null
  const span = Math.round(s.spanMs) || 0
  const scan = Math.round(s.scanMs) || 0
  if (!isIntIn(span, 0, MS_MAX) || !isIntIn(scan, 0, span)) return null
  if (s.end === 'lim' && span < MACRO_COUNT_LIMIT_MS) return null
  const line =
    `macro1 b=${s.build} sh=${s.shell ? 1 : 0} pl=${s.platform} h=${s.hidden ? 1 : 0} end=${s.end}` +
    ` n=${s.listLength} s=${s.scans} r=${s.attempts} x=${s.catches} span=${span} scan=${scan}`
  return line.length <= MACRO_COUNT_LINE_MAX && MACRO_COUNT_RE.test(line) ? line : null
}

export function createMacroCount(deps: MacroCountDeps) {
  const wallNow = deps.wallNow ?? Date.now
  let state: 'idle' | 'active' | 'done' = 'idle'
  let firstStart = NaN
  let scanStart = NaN
  let prevEnd = NaN
  let scans = 0
  let attempts = 0
  let catches = 0
  let scanMs = 0
  let seenHidden = false

  const activeNow = (): boolean => {
    const w = wallNow()
    return typeof w === 'number' && Number.isFinite(w) && w < MACRO_COUNT_END_MS && deps.isEligible() === true
  }

  return {
    beginScan(): boolean {
      if (state === 'done') return false
      try {
        if (!activeNow()) {
          state = 'done'
          return false
        }
        if (deps.isHidden() === true) seenHidden = true
        const t0 = deps.now()
        if (typeof t0 !== 'number' || !Number.isFinite(t0) || (state === 'active' && t0 < prevEnd)) {
          state = 'done'
          return false
        }
        if (state === 'idle') {
          state = 'active'
          firstStart = t0
        }
        scanStart = t0
        return true
      } catch {
        state = 'done'
        return false
      }
    },
    endScan(yielded: boolean, listLength: number, readAttempts: number, caughtFailures: number): void {
      if (state !== 'active') return
      try {
        const t1 = deps.now()
        if (typeof t1 !== 'number' || !Number.isFinite(t1) || t1 < scanStart) {
          state = 'done'
          return
        }
        if (deps.isHidden() === true) seenHidden = true
        scans++
        attempts += readAttempts
        catches += caughtFailures
        scanMs += t1 - scanStart
        prevEnd = t1
        if (!activeNow()) {
          state = 'done'
          return
        }
        const spanMs = t1 - firstStart
        const end: 'done' | 'lim' | null = !yielded ? 'done' : spanMs >= MACRO_COUNT_LIMIT_MS ? 'lim' : null
        if (!end) return
        const line = formatMacroCountLine({
          build: MACRO_COUNT_BUILD,
          shell: deps.shell() === true,
          platform: normPlatform(deps.platform()),
          hidden: seenHidden,
          end,
          listLength,
          scans,
          attempts,
          catches,
          spanMs,
          scanMs,
        })
        if (!line || !activeNow()) {
          state = 'done'
          return
        }
        state = 'done'
        deps.warn(line)
      } catch {
        state = 'done'
      }
    },
  }
}
