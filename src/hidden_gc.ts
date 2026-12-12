// explicit /_gc maintenance (design: notes/design/mind_page_hidden_gc.md in the vault repo;
// reviews 129-130, and §9 for duplicate naming and identical-copy removal): candidate projection
// over a COORDINATED scan's classified rows — unique ownerless global_store_* orphans
// (gcCandidates), duplicate projection (gcDuplicates, sameHiddenContent, hasUnsafeInteger), local
// and instance-record window checks (a safety net beside the owner's preparation, never a proof
// that no other window holds a copy: gcEvaluateDuplicatesLocal, gcResolveDuplicateWindows), the
// exact preview/execution intersections the confirm modal authorizes (gcIntersect,
// gcIntersectDuplicates), the pure two-document transaction decision for removing one identical
// duplicate (gcExtraDeleteDecision), and preview/alert/summary formatting (formatGcPreview,
// formatGcEmptyAlert, formatGcSummary), plus device-local owed store cleanup helpers (§8).
// pure — the scan has already fail-closed indeterminate rows and excluded admitted ids
// (scanHiddenDocuments); Firestore reads and delete transactions stay in index.svelte

import { compareIds } from './hidden.js'
import { literalText } from './command_links.js'
import type { Classification } from './hidden_confirm.js'

// margins for the instance-record safety net (design §9): heartbeats rewrite
// `instances/<uid>-<init_time>` roughly every 60 seconds, later in a background tab. this net
// catches common overlap windows and hints where unsent edits may live, but cannot find every
// window that holds a larger copy (a heartbeat records what was, not what is now).
// START_MARGIN: slack after max(row.time, kept.time) for init_time (10 minutes)
export const START_MARGIN = 10 * 60 * 1000
// ALIVE_MARGIN: slack before row.time for update_time (5 minutes)
export const ALIVE_MARGIN = 5 * 60 * 1000
// LIVE: recent-heartbeat cutoff for update_time >= now - LIVE (5 minutes)
export const LIVE = 5 * 60 * 1000

export type GcRow = { id: string; name: string }
export type GcTarget = { id: string; name: string }
export type GcScanRow = { id: string; name: string; wrapper: unknown; time?: unknown }
export type GcDuplicate = { id: string; name: string; smallestId: string; identical: boolean }
export type GcLocalHolder = { id: string; pending_create?: boolean | null; adopt_id?: string | null }
export type GcInstance = { id: string; init_time?: unknown; update_time?: unknown; device_name?: unknown }
export type GcWindow = { id: string; deviceName: string | null; initTime: number | null; updateTime: number }
export type GcKeptReason =
  | { kind: 'differs' }
  | { kind: 'unsafe-integer' }
  | { kind: 'no-write-time' }
  | { kind: 'local-holder' }
  | { kind: 'instances-unavailable' }
  | { kind: 'seen-recently'; windows: GcWindow[] }
export type GcKeptDuplicate = GcDuplicate & { reason: GcKeptReason }
export type GcLeftDuplicate = GcDuplicate & { reason?: GcKeptReason }
export type GcDuplicateTarget = {
  id: string
  name: string
  keptId: string
  time: number
  hintWindows: GcWindow[]
}
export type GcPendingDuplicate = {
  id: string
  name: string
  smallestId: string
  time: number
  startBound: number | null
}
export type GcDuplicateLocalPlan = {
  pending: GcPendingDuplicate[]
  kept: GcKeptDuplicate[]
  minTime: number | null
  entries: ({ kind: 'pending'; row: GcPendingDuplicate } | { kind: 'kept'; row: GcKeptDuplicate })[]
}
export type GcInstancesRead = { ok: true; instances: readonly GcInstance[] } | { ok: false }
export type GcDuplicateResolution = { targets: GcDuplicateTarget[]; left: GcKeptDuplicate[] }
export type GcExtraDoc =
  | { exists: false }
  | { exists: true; user: unknown; time?: unknown; classification?: Classification }
export type GcExtraDecision = 'delete' | 'gone' | 'revalidated'
export type GcPreviewDuplicates = {
  targets?: readonly GcDuplicateTarget[]
  left?: readonly GcLeftDuplicate[]
}

// unique canonical ownerless global_store_* records only (design §2.4): a name held by MORE
// than one server document is excluded entirely — deleting the canonical beside a same-name
// duplicate would let the old record become canonical on reload (the resurrection class), and
// deleting the group would widen v1 into duplicate cleanup
export function gcCandidates(rows: GcRow[], ownerExists: (id: string) => boolean): GcTarget[] {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
  return rows.filter(row => {
    if (counts.get(row.name) != 1) return false
    const owner = row.name.match(/^global_store_(.+)$/)?.[1]
    return !!owner && !ownerExists(owner)
  })
}

// the modal authorizes an exact preview: execution targets only the (id, name) pairs present in
// BOTH sets — direct equality, deliberately no key encoding (review 130 §2.5: neither ids nor
// stored names are constrained to exclude any delimiter character)
export function gcIntersect(preview: GcTarget[], execution: GcTarget[]): GcTarget[] {
  return execution.filter(t => preview.some(p => p.id === t.id && p.name === t.name))
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a == 'number' && typeof b == 'number' && Number.isNaN(a) && Number.isNaN(b)) return true
  if (a == null || b == null || typeof a != 'object' || typeof b != 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length != b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao)
  const bKeys = Object.keys(bo)
  if (aKeys.length != bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false
    if (!deepEqual(ao[k], bo[k])) return false
  }
  return true
}

// compares parsed `name` and `item` directly without copying the wrapper (classifyHiddenDocument
// projects every hidden document to `{ id, name, item }`). equal means equal parsed JSON values
// with numbers as JavaScript parses them (integers beyond 2^53 that differ in stored text can
// compare equal)
export function sameHiddenContent(a: unknown, b: unknown): boolean {
  if (a && b && typeof a == 'object' && typeof b == 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ao = a as Record<string, unknown>
    const bo = b as Record<string, unknown>
    return ao.name === bo.name && deepEqual(ao.item, bo.item)
  }
  return deepEqual(a, b)
}

const wrapperValue = (wrapper: unknown): unknown =>
  wrapper && typeof wrapper == 'object' && !Array.isArray(wrapper)
    ? (wrapper as Record<string, unknown>).item
    : wrapper

// true when `value` contains any JavaScript integer outside the safe-integer range (|n| >= 2^53):
// two distinct stored JSON integers at or above 2^53 (e.g. 9007199254740992 and 9007199254740993)
// round to the same IEEE-754 number and compare equal after JSON.parse, so removal declines them
export function hasUnsafeInteger(value: unknown): boolean {
  if (typeof value == 'number') return Number.isInteger(value) && !Number.isSafeInteger(value)
  if (!value || typeof value != 'object') return false
  if (Array.isArray(value)) return value.some(hasUnsafeInteger)
  for (const v of Object.values(value as Record<string, unknown>)) if (hasUnsafeInteger(v)) return true
  return false
}

// names every larger-id duplicate hidden record for any hidden name held by more than one
// scanned row (any name, not only global_store_*; design §9): the minimum id by compareIds is
// the comparison id (the record a fresh load indexes while the name's owner item exists; with
// no owner item a load classifies every record of the name as orphaned and indexes none);
// every other row is listed with its id, that smallest id, and whether its parsed (name, item)
// equals the smallest id's. nothing is excluded for this window's own index
export function gcDuplicates(rows: readonly GcScanRow[]): GcDuplicate[] {
  const byName = new Map<string, GcScanRow[]>()
  for (const row of rows) {
    const group = byName.get(row.name)
    if (group) group.push(row)
    else byName.set(row.name, [row])
  }
  const duplicates: GcDuplicate[] = []
  for (const [name, group] of byName) {
    if (group.length < 2) continue
    const sorted = [...group].sort((a, b) => compareIds(a.id, b.id))
    const smallest = sorted[0]
    for (let i = 1; i < sorted.length; i++) {
      const row = sorted[i]
      if (row.id === smallest.id) continue
      duplicates.push({
        id: row.id,
        name,
        smallestId: smallest.id,
        identical: sameHiddenContent(row.wrapper, smallest.wrapper),
      })
    }
  }
  return duplicates
}

const localHolderConflicts = (holder: GcLocalHolder | undefined, smallestId: string): boolean =>
  !!holder && (!!holder.pending_create || !!holder.adopt_id || holder.id !== smallestId)

// stage 1 of duplicate removal selection (design §9): starting from gcDuplicates, checks
// everything decidable from the scan and this window's own holder map BEFORE reading instance
// records — identical content, safe integers only, a finite numeric write `time` on THAT
// larger-id copy itself (the kept copy's `time` is not required; when finite, `max(row.time,
// kept.time)` sets the upper start-time bound, and when absent there is no upper bound), and no
// local-holder conflict (a pending create, an adopt_id, or a holder whose id != smallestId keeps
// the WHOLE group; no holder is no conflict). rows that pass all four wait in `pending` for the
// server instances check; all others are kept with their reason
export function gcEvaluateDuplicatesLocal(
  rows: readonly GcScanRow[],
  holderFor?: (name: string) => GcLocalHolder | undefined
): GcDuplicateLocalPlan {
  const duplicates = gcDuplicates(rows)
  const byName = new Map<string, GcScanRow[]>()
  for (const row of rows) {
    const group = byName.get(row.name)
    if (group) group.push(row)
    else byName.set(row.name, [row])
  }
  const pending: GcPendingDuplicate[] = []
  const kept: GcKeptDuplicate[] = []
  const entries: GcDuplicateLocalPlan['entries'] = []
  let minTime: number | null = null
  for (const dup of duplicates) {
    if (!dup.identical) {
      const row: GcKeptDuplicate = { ...dup, reason: { kind: 'differs' } }
      kept.push(row)
      entries.push({ kind: 'kept', row })
      continue
    }
    const group = byName.get(dup.name) ?? []
    const rowScan = group.find(r => r.id === dup.id)
    const smallestScan = group.find(r => r.id === dup.smallestId)
    if (
      hasUnsafeInteger(wrapperValue(rowScan?.wrapper)) ||
      hasUnsafeInteger(wrapperValue(smallestScan?.wrapper))
    ) {
      const row: GcKeptDuplicate = { ...dup, reason: { kind: 'unsafe-integer' } }
      kept.push(row)
      entries.push({ kind: 'kept', row })
      continue
    }
    const writeTime = typeof rowScan?.time == 'number' && Number.isFinite(rowScan.time) ? rowScan.time : null
    if (writeTime === null) {
      const row: GcKeptDuplicate = { ...dup, reason: { kind: 'no-write-time' } }
      kept.push(row)
      entries.push({ kind: 'kept', row })
      continue
    }
    if (localHolderConflicts(holderFor?.(dup.name), dup.smallestId)) {
      const row: GcKeptDuplicate = { ...dup, reason: { kind: 'local-holder' } }
      kept.push(row)
      entries.push({ kind: 'kept', row })
      continue
    }
    const keptTime =
      typeof smallestScan?.time == 'number' && Number.isFinite(smallestScan.time) ? smallestScan.time : null
    const startBound = keptTime === null ? null : Math.max(writeTime, keptTime)
    const row: GcPendingDuplicate = {
      id: dup.id,
      name: dup.name,
      smallestId: dup.smallestId,
      time: writeTime,
      startBound,
    }
    pending.push(row)
    entries.push({ kind: 'pending', row })
    if (minTime === null || writeTime < minTime) minTime = writeTime
  }
  return { pending, kept, minTime, entries }
}

const normalizeDeviceName = (raw: unknown): string | null => {
  if (typeof raw != 'string') return null
  const clean = raw.replace(/[\r\n]+/g, ' ').trim()
  return clean || null
}

const sortWindows = (windows: GcWindow[]): GcWindow[] =>
  windows.sort((a, b) => b.updateTime - a.updateTime || compareIds(a.id, b.id))

const classifyRowWindows = (
  rowTime: number,
  startBound: number | null,
  instances: readonly GcInstance[],
  selfInstanceId: string | null | undefined,
  now: number
): { recent: GcWindow[]; older: GcWindow[] } => {
  const seen = new Set<string>()
  const recent: GcWindow[] = []
  const older: GcWindow[] = []
  for (const rec of instances) {
    if (!rec || typeof rec.id != 'string' || !rec.id) continue
    if (selfInstanceId && rec.id === selfInstanceId) continue
    if (seen.has(rec.id)) continue
    if (typeof rec.update_time != 'number' || !Number.isFinite(rec.update_time)) continue
    const initTime = typeof rec.init_time == 'number' && Number.isFinite(rec.init_time) ? rec.init_time : null
    if (startBound !== null && initTime !== null && initTime > startBound + START_MARGIN) continue
    if (rec.update_time < rowTime - ALIVE_MARGIN) continue
    seen.add(rec.id)
    const win: GcWindow = {
      id: rec.id,
      deviceName: normalizeDeviceName(rec.device_name),
      initTime,
      updateTime: rec.update_time,
    }
    if (rec.update_time >= now - LIVE) recent.push(win)
    else older.push(win)
  }
  return { recent: sortWindows(recent), older: sortWindows(older) }
}

// stage 2 of duplicate removal selection (design §9): checks each pending row against windows
// matching `init_time <= max(row.time, kept.time) + START_MARGIN` (no upper bound when kept has
// no finite time) and `update_time >= row.time - ALIVE_MARGIN`, then forms one verdict per group
// over all its pending rows. a failed read keeps every pending row with 'instances-unavailable';
// a relevant window seen within LIVE keeps every pending row of the group; an optional
// post-read `holderFor` rechecks this window's canonical holder for each remaining target's name
// (moving a newly conflicting group to 'local-holder'); otherwise each pending row becomes a
// target carrying its write `time` and the union of older relevant hint windows for its group
export function gcResolveDuplicateWindows(
  plan: GcDuplicateLocalPlan,
  read: GcInstancesRead,
  {
    selfInstanceId = null,
    now,
    holderFor,
  }: {
    selfInstanceId?: string | null
    now: number
    holderFor?: (name: string) => GcLocalHolder | undefined
  }
): GcDuplicateResolution {
  const targets: GcDuplicateTarget[] = []
  const left: GcKeptDuplicate[] = []
  const byGroup = new Map<string, { recent: GcWindow[]; older: GcWindow[] }>()
  if (read.ok) {
    const pendingByGroup = new Map<string, GcPendingDuplicate[]>()
    for (const p of plan.pending) {
      const list = pendingByGroup.get(p.name)
      if (list) list.push(p)
      else pendingByGroup.set(p.name, [p])
    }
    for (const [name, rows] of pendingByGroup) {
      const recentById = new Map<string, GcWindow>()
      const olderById = new Map<string, GcWindow>()
      for (const p of rows) {
        const res = classifyRowWindows(p.time, p.startBound, read.instances, selfInstanceId, now)
        for (const w of res.recent) if (!recentById.has(w.id)) recentById.set(w.id, w)
        for (const w of res.older) if (!olderById.has(w.id)) olderById.set(w.id, w)
      }
      byGroup.set(name, {
        recent: sortWindows([...recentById.values()]),
        older: sortWindows([...olderById.values()]),
      })
    }
  }
  for (const entry of plan.entries) {
    if (entry.kind == 'kept') {
      left.push(entry.row)
      continue
    }
    const p = entry.row
    if (!read.ok) {
      left.push({
        id: p.id,
        name: p.name,
        smallestId: p.smallestId,
        identical: true,
        reason: { kind: 'instances-unavailable' },
      })
      continue
    }
    const groupWindows = byGroup.get(p.name) ?? { recent: [], older: [] }
    if (groupWindows.recent.length) {
      left.push({
        id: p.id,
        name: p.name,
        smallestId: p.smallestId,
        identical: true,
        reason: { kind: 'seen-recently', windows: groupWindows.recent },
      })
      continue
    }
    if (holderFor && localHolderConflicts(holderFor(p.name), p.smallestId)) {
      left.push({
        id: p.id,
        name: p.name,
        smallestId: p.smallestId,
        identical: true,
        reason: { kind: 'local-holder' },
      })
      continue
    }
    targets.push({
      id: p.id,
      name: p.name,
      keptId: p.smallestId,
      time: p.time,
      hintWindows: groupWindows.older,
    })
  }
  return { targets, left }
}

export const sameDuplicateTargetIdentity = (
  a: Pick<GcDuplicateTarget, 'id' | 'name' | 'keptId'>,
  b: Pick<GcDuplicateTarget, 'id' | 'name' | 'keptId'>
): boolean => a.id === b.id && a.name === b.name && a.keptId === b.keptId

const hintWindowsCovered = (preview: readonly GcWindow[], execution: readonly GcWindow[]): boolean =>
  execution.every(ew => preview.some(pw => pw.id === ew.id && pw.updateTime === ew.updateTime))

// the modal authorizes an exact duplicate preview (design §9): execution acts on a previewed
// target only when it is a target again with the same (id, name, keptId) AND every hint window
// the second look finds for its group was listed for it in the preview
export function gcIntersectDuplicates(
  preview: readonly GcDuplicateTarget[],
  execution: readonly GcDuplicateTarget[]
): GcDuplicateTarget[] {
  return execution.filter(e =>
    preview.some(p => sameDuplicateTargetIdentity(p, e) && hintWindowsCovered(p.hintWindows, e.hintWindows))
  )
}

// pure transaction decision for deleting ONE identical duplicate hidden record (design §9):
// given both documents as read and classified inside ONE transaction before any write, the
// target (carrying its execution-scan write `time`) and the captured principal, returns 'gone',
// 'revalidated', or 'delete'. a changed or missing target `time` is 'revalidated'.
// GUARANTEE: only the equality of the two parsed server values at the commit, with a smaller
// record of that name present (plus unchanged target write time)
export function gcExtraDeleteDecision(
  targetDoc: GcExtraDoc,
  keptDoc: GcExtraDoc,
  target: Pick<GcDuplicateTarget, 'id' | 'name' | 'keptId' | 'time'>,
  principal: string
): GcExtraDecision {
  if (!targetDoc.exists) return 'gone'
  if (targetDoc.user !== principal) return 'revalidated'
  if (typeof targetDoc.time != 'number' || !Number.isFinite(targetDoc.time) || targetDoc.time !== target.time)
    return 'revalidated'
  if (targetDoc.classification?.kind != 'hidden') return 'revalidated'
  if (targetDoc.classification.wrapper.name !== target.name) return 'revalidated'
  if (!keptDoc.exists) return 'revalidated'
  if (keptDoc.user !== principal) return 'revalidated'
  if (keptDoc.classification?.kind != 'hidden') return 'revalidated'
  if (keptDoc.classification.wrapper.name !== target.name) return 'revalidated'
  if (!(compareIds(target.keptId, target.id) < 0)) return 'revalidated'
  if (
    hasUnsafeInteger(wrapperValue(targetDoc.classification.wrapper)) ||
    hasUnsafeInteger(wrapperValue(keptDoc.classification.wrapper))
  )
    return 'revalidated'
  if (!sameHiddenContent(targetDoc.classification.wrapper, keptDoc.classification.wrapper)) return 'revalidated'
  return 'delete'
}

// local date and time to the minute (`YYYY-MM-DD HH:MM`), or `unknown` when no finite timestamp
export function formatLocalMinute(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'unknown'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// local time to the minute (`HH:MM`)
export function formatLocalHourMinute(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// first whole minute strictly after the newest heartbeat plus LIVE (equality still blocks, so
// round up past the cutoff minute)
export function retryAfterMinute(windows: readonly GcWindow[]): string {
  const newest = Math.max(...windows.map(w => w.updateTime))
  return formatLocalHourMinute((Math.floor((newest + LIVE) / 60_000) + 1) * 60_000)
}

const deviceLabel = (w: GcWindow): string => w.deviceName ?? 'unnamed device'

const formatKeptReason = (reason: GcKeptReason, formatDevice: (w: GcWindow) => string): string => {
  switch (reason.kind) {
    case 'differs':
      return 'differs'
    case 'unsafe-integer':
      return 'a number beyond 2^53'
    case 'no-write-time':
      return 'no write time'
    case 'local-holder':
      return 'this window uses another copy'
    case 'instances-unavailable':
      return 'the instance records could not be read'
    case 'seen-recently': {
      const shown = reason.windows
        .slice(0, 3)
        .map(
          w =>
            `${formatDevice(w)} (started ${formatLocalMinute(w.initTime)}, last seen ${formatLocalMinute(w.updateTime)})`
        )
        .join(', ')
      const extra = reason.windows.length > 3 ? ` and ${reason.windows.length - 3} more` : ''
      return `seen in the last 5 minutes: ${shown}${extra}: if open, reload; then run /_gc again after ${retryAfterMinute(reason.windows)}`
    }
  }
}

const formatDuplicateLine = (d: GcLeftDuplicate, formatDevice: (w: GcWindow) => string): string => {
  if (!d.identical) return `\`${d.name}\` (${d.id}, smallest id: ${d.smallestId}, differs)`
  if (!d.reason || d.reason.kind == 'differs')
    return `\`${d.name}\` (${d.id}, smallest id: ${d.smallestId}, identical)`
  return `\`${d.name}\` (${d.id}, smallest id: ${d.smallestId}, identical; ${formatKeptReason(d.reason, formatDevice)})`
}

const formatDuplicateList = (
  duplicates: readonly GcLeftDuplicate[],
  joiner: string,
  formatDevice: (w: GcWindow) => string
) => duplicates.map(d => formatDuplicateLine(d, formatDevice)).join(joiner)

const collectHintWindows = (targets: readonly GcDuplicateTarget[]): GcWindow[] => {
  const byId = new Map<string, GcWindow>()
  for (const t of targets) {
    for (const w of t.hintWindows) {
      const prev = byId.get(w.id)
      if (!prev || w.updateTime > prev.updateTime) byId.set(w.id, w)
    }
  }
  return sortWindows([...byId.values()])
}

export const GC_DUPLICATE_CONFIRM_NOTICE =
  'This check can miss a window. Deleting a copy can leave its store empty in another window until reload. ' +
  'Unsent edits can be lost even from a closed browser profile. Before Delete, pause edits and other writers. ' +
  'Open MindPage online with this account in every browser profile you use on each device. Wait for all saves to ' +
  'reach the server. Close the other windows, reload this one and wait for current server data. If you skipped a ' +
  'step or are unsure, cancel.'

// preview modal body for /_gc (design §9): with NO duplicates at all, character-for-character
// identical to the orphan-only text. otherwise lists orphans first (when any), then identical
// duplicate targets, any older relevant hint windows (uncapped, device labels encoded literally
// for Modal.svelte Markdown rendering), the standing preparation notice whenever a target exists,
// and the Not deleted paragraph for every left-alone duplicate with its reason
export function formatGcPreview(
  orphans: readonly GcTarget[],
  { targets = [], left = [] }: GcPreviewDuplicates = {}
): string {
  const formatModalDevice = (w: GcWindow) => literalText(deviceLabel(w))
  const parts: string[] = []
  if (orphans.length) {
    parts.push(`Permanently delete ${orphans.length} orphaned hidden store record(s)?`)
    parts.push(orphans.map(t => `\`${t.name}\` (${t.id})`).join('  \n'))
  }
  if (targets.length) {
    const targetLines = targets.map(t => `\`${t.name}\` (${t.id}, keeping ${t.keptId})`).join('  \n')
    if (orphans.length) {
      parts.push(
        `Also delete ${targets.length} identical duplicate hidden record(s) (the smallest id of each name is kept):  \n` +
          targetLines
      )
    } else {
      parts.push(
        `Permanently delete ${targets.length} identical duplicate hidden record(s)? The smallest id of each name is kept.`
      )
      parts.push(targetLines)
    }
    const hintWindows = collectHintWindows(targets)
    if (hintWindows.length) {
      parts.push(
        `Older window records to check for unsent changes:  \n` +
          hintWindows
            .map(
              w =>
                `${formatModalDevice(w)} (started ${formatLocalMinute(w.initTime)}, last seen ${formatLocalMinute(w.updateTime)})`
            )
            .join('  \n')
      )
    }
    parts.push(GC_DUPLICATE_CONFIRM_NOTICE)
  }
  if (left.length) {
    parts.push(
      `Not deleted: ${left.length} duplicate hidden record(s):  \n` +
        formatDuplicateList(left, '  \n', formatModalDevice)
    )
  }
  return parts.join('\n\n')
}

// plain-text alert when /_gc finds no orphans and no duplicate targets to delete (no Delete
// confirmation; interactive alert() wraps this in literalText, while return_alerts returns plain
// text): with NO duplicates, character-for-character identical to the orphan-only alert; with
// left-alone duplicates, uses the eligible-orphan prefix and names each duplicate with its reason
export function formatGcEmptyAlert(cmd: string, duplicates: readonly GcLeftDuplicate[] = []): string {
  if (!duplicates.length) return `${cmd}: no orphaned hidden store records found`
  return (
    `${cmd}: no eligible orphaned hidden store records found; ` +
    `not deleted: ${duplicates.length} duplicate hidden record(s):\n` +
    formatDuplicateList(duplicates, '\n', deviceLabel)
  )
}

// summary line after a confirmed /_gc run: with no duplicates, character-for-character identical
// to the orphan-only summary; with duplicates, notes how many were left alone
export function formatGcSummary(
  cmd: string,
  {
    deleted,
    previewed,
    skipped,
    duplicates,
    failed,
  }: { deleted: number; previewed: number; skipped: number; duplicates: number; failed: readonly string[] }
): string {
  return (
    `${cmd}: deleted ${deleted} of ${previewed} previewed` +
    (skipped ? `, skipped ${skipped} revalidated` : '') +
    (duplicates ? `, left ${duplicates} duplicate(s) alone` : '') +
    (failed.length ? `, FAILED ${failed.length}: ${failed.join('; ')}` : '')
  )
}

// device-local note of hidden stores owed cleanup after a deleteItem whose window may go away
// before the store transaction commits: JSON list of { name, id, user } under one localStorage key
export const OWED_STORE_CLEANUPS_KEY = 'mindpage_owed_store_cleanups'
export type OwedStoreCleanup = { name: string; id: string; user: string }
export type OwedCleanupStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const sameOwedCleanup = (a: OwedStoreCleanup, b: OwedStoreCleanup) =>
  a.name === b.name && a.id === b.id && a.user === b.user

// parses the stored JSON list; any damaged value yields [] and never throws
export function parseOwedStoreCleanups(raw: string | null | undefined): OwedStoreCleanup[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const entries: OwedStoreCleanup[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const { name, id, user } = item as Record<string, unknown>
    if (typeof name !== 'string' || !name || typeof id !== 'string' || !id || typeof user !== 'string' || !user)
      continue
    const entry = { name, id, user }
    if (!entries.some(e => sameOwedCleanup(e, entry))) entries.push(entry)
  }
  return entries
}

export function addOwedStoreCleanup(entries: OwedStoreCleanup[], entry: OwedStoreCleanup): OwedStoreCleanup[] {
  if (entries.some(e => sameOwedCleanup(e, entry))) return entries
  return [...entries, { name: entry.name, id: entry.id, user: entry.user }]
}

export function removeOwedStoreCleanups(
  entries: OwedStoreCleanup[],
  remove: readonly OwedStoreCleanup[]
): OwedStoreCleanup[] {
  if (!remove.length) return entries
  const next = entries.filter(e => !remove.some(r => sameOwedCleanup(e, r)))
  return next.length === entries.length ? entries : next
}

export function owedStoreCleanupsForUser(entries: readonly OwedStoreCleanup[], user: string): OwedStoreCleanup[] {
  return entries.filter(e => e.user === user)
}

export function readOwedStoreCleanups(getStorage: () => OwedCleanupStorage): OwedStoreCleanup[] {
  try {
    return parseOwedStoreCleanups(getStorage().getItem(OWED_STORE_CLEANUPS_KEY))
  } catch {
    return []
  }
}

export function updateOwedStoreCleanups(
  getStorage: () => OwedCleanupStorage,
  transform: (entries: OwedStoreCleanup[]) => OwedStoreCleanup[]
): boolean {
  try {
    const storage = getStorage()
    const current = parseOwedStoreCleanups(storage.getItem(OWED_STORE_CLEANUPS_KEY))
    const next = transform(current)
    if (next === current) return true
    if (next.length) storage.setItem(OWED_STORE_CLEANUPS_KEY, JSON.stringify(next))
    else storage.removeItem(OWED_STORE_CLEANUPS_KEY)
    return true
  } catch {
    return false
  }
}

export type OwedCleanupOutcome =
  | { kind: 'scan-failed' }
  | { kind: 'withdrawn' }
  | { kind: 'not-candidate'; presentOnServer: boolean }
  | { kind: 'tx'; result: 'deleted' | 'gone' | 'revalidated' | 'owner-present' }
  | { kind: 'tx-failed' }

export type OwedCleanupVerdict = {
  retireNote: boolean
  clearInvalid: boolean
  warn: 'none' | 'orphan' | 'unconfirmed'
}

// one verdict per noted store cleanup: deleted or gone retires the note and clears startup-invalid
// state quietly; a note withdrawn before its transaction starts writes nothing to the note, claims
// nothing absent, and releases its held-back startup warning; a surviving non-candidate (duplicate)
// or revalidated record retires the note and releases its held-back startup warning; owner-present
// retires the note quietly; any scan or transaction failure keeps the note for the next load and
// warns that cleanup is unconfirmed
export function owedCleanupVerdict(outcome: OwedCleanupOutcome): OwedCleanupVerdict {
  if (outcome.kind == 'scan-failed' || outcome.kind == 'tx-failed')
    return { retireNote: false, clearInvalid: false, warn: 'unconfirmed' }
  if (outcome.kind == 'withdrawn') return { retireNote: false, clearInvalid: false, warn: 'orphan' }
  if (outcome.kind == 'not-candidate')
    return outcome.presentOnServer
      ? { retireNote: true, clearInvalid: false, warn: 'orphan' }
      : { retireNote: true, clearInvalid: true, warn: 'none' }
  if (outcome.result == 'deleted' || outcome.result == 'gone')
    return { retireNote: true, clearInvalid: true, warn: 'none' }
  if (outcome.result == 'owner-present') return { retireNote: true, clearInvalid: false, warn: 'none' }
  return { retireNote: true, clearInvalid: false, warn: 'orphan' }
}
