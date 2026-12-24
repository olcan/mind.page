// Top-level main-thread busyness record (pure, no globals): tracks synchronous work pieces in a
// fixed-size ring and emits at most one console.warn line per 60 s when pieces ending within the
// last 2 s sum to >= 1,000 ms.
export const BUSY_WINDOW_MS = 2_000
export const BUSY_THRESHOLD_MS = 1_000
export const BUSY_QUIET_MS = 60_000
export const BUSY_LABEL_MAX = 40
export const BUSY_LINE_MAX = 200
export const BUSY_TOP_N = 3
export const BUSY_RING_SIZE = 512

// Fixed labels for the app's own wrapped heavy steps (disjoint from item names `#...` / `id:...`).
export const BUSY_STEPS = {
  layout: 'layout',
  search: 'search',
  index: 'index',
  snapshot: 'snapshot',
  init: 'init',
} as const
export type BusyStep = (typeof BUSY_STEPS)[keyof typeof BUSY_STEPS]

export type BusyEntry = { label: string; count: number; ms: number }

export type BusyRecordOptions = {
  now: () => number
  warn: (line: string) => void
  isHidden?: () => boolean
  boxMs?: () => number
  ringSize?: number
}

export function createDialogTimer(now: () => number) {
  let total = 0
  let depth = 0
  let startedAt = NaN
  const safeNow = () => {
    try { const t = now(); return Number.isFinite(t) ? t : NaN } catch { return NaN }
  }
  return {
    ms: () => total,
    time<T>(fn: () => T): T {
      const outer = depth++ === 0
      if (outer) startedAt = safeNow()
      try { return fn() } finally {
        depth--
        if (outer) {
          const delta = safeNow() - startedAt
          startedAt = NaN
          if (delta > 0 && Number.isFinite(delta)) total += delta
        }
      }
    },
  }
}

// Same cleaning as console_record.ts (`item` field): cut to `n` UTF-16 units, then replace
// control characters, lone surrogates, and Unicode line/paragraph separators with spaces.
export const cleanCut = (s: string, n: number): string =>
  (typeof s === 'string' ? s : '').slice(0, n).replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, ' ')

export const cleanBusyLabel = (raw: string): string => cleanCut(raw, BUSY_LABEL_MAX) || 'unknown'

export function formatBusyLine(totalMs: number, top: BusyEntry[], hidden: boolean, boxMs: number | null = null): string {
  const prefix = `app: busy ${Math.round(totalMs)} ms: `
  const box = boxMs !== null && Number.isFinite(boxMs) && boxMs >= 0 ? ` (box ${Math.round(boxMs)} ms)` : ''
  const suffix = box + (hidden ? ' (window hidden)' : '')
  for (let take = top.length; take >= 1; take--) {
    const slice = top.slice(0, take)
    const tails = slice.map(e => ` x${e.count} ${Math.round(e.ms)} ms`)
    const fixedLen =
      prefix.length + suffix.length + (take - 1) * 2 + tails.reduce((acc, t) => acc + t.length, 0)
    const avail = BUSY_LINE_MAX - fixedLen
    if (avail < take) continue
    const perLabel = Math.floor(avail / take)
    const totalLabel = slice.reduce((acc, e) => acc + e.label.length, 0)
    const body = slice
      .map((e, i) => (totalLabel > avail && e.label.length > perLabel ? cleanCut(e.label, perLabel) : e.label) + tails[i])
      .join('; ')
    return prefix + body + suffix
  }
  return cleanCut(prefix + suffix, BUSY_LINE_MAX)
}

export function createBusyRecord(opts: BusyRecordOptions) {
  const { now, warn } = opts
  const isHidden = opts.isHidden ?? (() => false)
  const readBox = opts.boxMs
  const capacity = Math.max(1, opts.ringSize ?? BUSY_RING_SIZE)
  const ringEnd = new Float64Array(capacity)
  const ringMs = new Float64Array(capacity)
  const ringBox = readBox ? new Float64Array(capacity) : null
  const ringLabel: string[] = new Array<string>(capacity).fill('')

  let head = 0
  let count = 0
  let windowMs = 0
  let depth = 0
  let openStart = 0
  let openBox = 0
  let openLabel = ''
  let lastWarnAt = -Infinity

  return {
    start(label: string): void {
      if (depth++ > 0) return
      openLabel = typeof label === 'string' ? label : ''
      openStart = now()
      if (readBox) openBox = readBox()
    },
    end(): void {
      if (depth <= 0 || --depth > 0) return
      const endedAt = now()
      const label = openLabel
      openLabel = ''
      const ms = endedAt - openStart
      if (!(ms > 0)) return

      const cutoff = endedAt - BUSY_WINDOW_MS
      while (count > 0 && ringEnd[head] < cutoff) {
        windowMs -= ringMs[head]
        ringLabel[head] = ''
        head = (head + 1) % capacity
        count--
      }
      if (count === 0) windowMs = 0
      if (count === capacity) {
        windowMs -= ringMs[head]
        ringLabel[head] = ''
        head = (head + 1) % capacity
        count--
      }

      const tail = (head + count) % capacity
      ringEnd[tail] = endedAt
      ringMs[tail] = ms
      if (ringBox && readBox) {
        const d = readBox() - openBox
        ringBox[tail] = d > 0 && Number.isFinite(d) ? d : 0
      }
      ringLabel[tail] = label
      count++
      windowMs += ms

      if (windowMs >= BUSY_THRESHOLD_MS - 1e-6 && endedAt - lastWarnAt >= BUSY_QUIET_MS) {
        let total = 0
        let boxTotal = 0
        for (let i = 0; i < count; i++) {
          const idx = (head + i) % capacity
          total += ringMs[idx]
          if (ringBox) boxTotal += ringBox[idx]
        }
        windowMs = total
        if (total >= BUSY_THRESHOLD_MS) {
          lastWarnAt = endedAt
          const byLabel = new Map<string, { ms: number; count: number }>()
          for (let i = 0; i < count; i++) {
            const idx = (head + i) % capacity
            const raw = ringLabel[idx]
            const prev = byLabel.get(raw)
            if (prev) {
              prev.ms += ringMs[idx]
              prev.count++
            } else {
              byLabel.set(raw, { ms: ringMs[idx], count: 1 })
            }
          }
          const top: BusyEntry[] = Array.from(byLabel, ([raw, v]) => ({
            raw,
            count: v.count,
            ms: v.ms,
          }))
            .sort(
              (a, b) =>
                b.ms - a.ms || b.count - a.count || (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0)
            )
            .slice(0, BUSY_TOP_N)
            .map(({ raw, count: n, ms: totalEntryMs }) => ({
              label: cleanBusyLabel(raw),
              count: n,
              ms: totalEntryMs,
            }))
          const line = formatBusyLine(total, top, isHidden(), ringBox ? boxTotal : null)
          try {
            warn(line)
          } catch {
            // diagnostic sink must never disrupt caller control flow
          }
        }
      }
    },
  }
}
