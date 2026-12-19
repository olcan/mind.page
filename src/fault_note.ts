// Closed-vocabulary pre-reload fault notes persisted in one bounded sessionStorage key.
export const FAULT_NOTE_KEY = 'mindpage_fault_notes', MAX_FAULT_TOKENS = 24
export type FaultEntry = { count: number; first: number; last: number }; export type FaultRecord = Record<string, FaultEntry>
export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; export type DialogErrorKind = 'dlg:save-new' | 'dlg:save-hidden' | 'dlg:rejection'
const FS = new Set('cancelled unknown invalid-argument deadline-exceeded not-found already-exists permission-denied resource-exhausted failed-precondition aborted out-of-range unimplemented internal unavailable data-loss unauthenticated'.split(' '))
const BARE = new Set('pagehide return dlg:shutdown dlg:restore dlg:probe sdk:other'.split(' ')), PREF = new Set('dlg:save-new dlg:save-hidden dlg:rejection sdk:unhandled sdk:assert sdk:lease sdk:idb sdk:other'.split(' '))
const IDB = /indexed\s*db|indexed\s+database|\bidb(?:database|transaction|request)\b/i
// the one assertion id that is ever recorded, as a literal, and only from the SDK's own assertion line: the failed async
// queue's. any other id, and id-like text anywhere else, is `other` (such text can come from an item's name or text)
const QUEUE_FAILED = 'b815', ASSERT_HEAD = /^Firestore \([^)]*\): FIRESTORE \([^)]*\) INTERNAL ASSERTION FAILED: /
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isTok = (s: string) => { const i = s.lastIndexOf(':'), p = s.slice(0, i), u = s.slice(i + 1); return BARE.has(s) || (i > 0 && PREF.has(p) && ((u === 'other' && p !== 'sdk:other') || FS.has(u) || (p === 'sdk:assert' && u === QUEUE_FAILED))) }
const prop = (v: unknown, k: string): unknown => { try { return v != null && (typeof v === 'object' || typeof v === 'function') ? (v as Record<string, unknown>)[k] : undefined } catch { return undefined } }
const code = (v: unknown) => { const c = typeof v === 'string' ? (v.startsWith('firestore/') ? v.slice(10) : v) : ''; return FS.has(c) ? c : null }
const text = (v: unknown) => typeof v === 'string' ? v : [prop(v, 'name'), prop(v, 'message')].filter((x): x is string => typeof x === 'string').join(' ')
const suffix = (vals: unknown[], t: string): string => {
  for (const v of vals) { const c = code(prop(v, 'code')); if (c) return c }
  return code(t.match(/\[code=([a-z-]+)\]|\(firestore\/([a-z-]+)\)/)?.slice(1).find(Boolean)) ?? 'other'
}
export const faultToken = (kind: DialogErrorKind, err: unknown) => { const v = [prop(err, 'reason'), prop(err, 'error'), err]; return `${kind}:${suffix(v, v.map(text).join(' '))}` }
export const sdkFaultToken = (msg: unknown, args?: unknown[], type?: unknown) => {
  const a = Array.isArray(args) ? args : [], head = a[0]
  if (type === '@firebase/firestore' && typeof head === 'string' && ASSERT_HEAD.test(head))
    return `sdk:assert:${head.split(' CONTEXT:')[0].endsWith(` (ID: ${QUEUE_FAILED})`) ? QUEUE_FAILED : 'other'}`
  const v = [msg, ...a], t = v.map(text).join(' '), s = suffix(v, t)
  const k = t.includes('INTERNAL UNHANDLED ERROR') ? 'sdk:unhandled' : t.includes('INTERNAL ASSERTION FAILED') ? 'sdk:assert' : t.includes('Failed to obtain primary lease') ? 'sdk:lease' : IDB.test(t) ? 'sdk:idb' : 'sdk:other'
  return k === 'sdk:other' && s === 'other' ? 'sdk:other' : `${k}:${s}`
}
const parse = (raw: string | null): FaultRecord => {
  const out: FaultRecord = Object.create(null)
  try { const obj = raw && JSON.parse(raw); if (obj && typeof obj === 'object' && !Array.isArray(obj)) for (const [k, v] of Object.entries(obj)) {
    const { count, first, last } = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    if (Object.keys(out).length < MAX_FAULT_TOKENS && isTok(k) && num(count) && count >= 1 && num(first) && num(last)) out[k] = { count: Math.floor(count), first, last: Math.max(first, last) }
  } } catch {}; return out
}
export const formatFaultNotes = (rec: FaultRecord, now: number): string | null => {
  // dialogs first, then the SDK's fatal lines, then the rest: the published console record cuts a line at 200 characters
  const rank = (k: string) => (k.startsWith('dlg:') ? 0 : k.startsWith('sdk:assert') || k.startsWith('sdk:unhandled') ? 1 : 2)
  const rows = Object.entries(rec).filter(([k]) => isTok(k)).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1].first - b[1].first || a[1].last - b[1].last || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const age = (t: number) => `${Math.max(0, Math.round((now - t) / 1000))}s`
  return rows.length ? `app: prior faults: ${rows.map(([k, { count, first, last }]) => { const a = age(first), b = age(last); return `${k} x${count} (${a === b ? a : `${a}..${b}`})` }).join(', ')}` : null
}
export function createFaultNotes(get?: () => StorageLike | null | undefined, now: () => number = Date.now) {
  let hidden: FaultEntry | null = null, awaitingReturn = false
  const put = (tok: string, first: number, last = first, count = 1) => {
    if (!isTok(tok)) return; try { const s = get?.(); if (!s) return; const rec = parse(s.getItem(FAULT_NOTE_KEY)), cur = rec[tok], keys = Object.keys(rec)
      if (!cur && keys.length >= MAX_FAULT_TOKENS) delete rec[keys.reduce((a, b) => (rec[b].last < rec[a].last ? b : a))]
      rec[tok] = cur ? { count: cur.count + count, first: Math.min(cur.first, first), last: Math.max(cur.last, last) } : { count, first, last: Math.max(first, last) }
      s.setItem(FAULT_NOTE_KEY, JSON.stringify(rec)) } catch {} }
  const flush = () => { if (!hidden) return; const h = hidden; hidden = null; put('pagehide', h.first, h.last, h.count) }
  return { note(tok: string) { flush(); put(tok, now()) }, pagehide() { const t = now(); awaitingReturn = true; hidden = hidden ? { count: hidden.count + 1, first: hidden.first, last: t } : { count: 1, first: t, last: t } }, visible() { if (!awaitingReturn) return; awaitingReturn = false; flush(); put('return', now()) }, take(): FaultRecord { try { const s = get?.(), raw = s?.getItem(FAULT_NOTE_KEY) ?? null; if (s && raw != null) s.removeItem(FAULT_NOTE_KEY); return parse(raw) } catch { return Object.create(null) } } }
}
