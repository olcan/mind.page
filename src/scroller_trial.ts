// Opt-in retained-height Page scrolling with remember/reset here (notes/design/page_scrolls.md §10–11,
// page_default review rounds 0–1).
//
// Invariants:
// - Body stays the default for every document, including reloads during startup, sign-in,
//   recovery, and cold Home Screen launches.
// - `/_scroller` writes only a short-lived versioned invitation (`{ v: 1, at, scope }`) to
//   sessionStorage at the final accepted step before reloading; a failed write cancels reload,
//   and a failed/timed-out reload removes only its matching invitation best-effort.
// - On load (browser branch of +page.js, after crawler removal and before client-globals), guarded
//   once per document and skipped on isolated shared origins: the key is read once and removed
//   BEFORE acting (including invalid invitations); getter/read/removal errors fail closed to Body.
// - Only a fresh, matching-scope, visible, top-level reload with no shared/anonymous query and no
//   pending sign-in or recovery stamp (checked without consuming those other keys) shows a
//   temporary chooser OUTSIDE #sapper.
// - Common vetoes (frame, `?shared`, `mindbox.io`, any anonymous `user`, `?scroller=body`, pending
//   stamps left unconsumed, cached UID !== owner) apply to both invitations and `mindpage_scroller_v1`.
// - Only trusted clicks start Page, save (`attempt` pending -> `null` ready), or reset; dismissal,
//   Escape, timeout, visibility loss, and `pagehide` give Body for this load and leave storage alone.
import { PROBE_RELOAD_KEY, RESTORED_RELOAD_KEY } from './page_lifecycle.js'

export const PUBLISHER_UID = 'y2swh7JY2ScO5soV7mJMHVltAOX2'
export const CACHED_USER_KEY = 'mindpage_user'
export const SCROLLER_INVITE_KEY = 'mindpage_scroller_trial_v1'
export const SCROLLER_PREF_KEY = 'mindpage_scroller_v1'
export const SCROLLER_PREF_VERSION = 1
export const SCROLLER_INVITE_VERSION = 1
export const SCROLLER_INVITE_MAX_AGE_MS = 20_000
export const SCROLLER_CHOOSER_TIMEOUT_MS = 30_000
export const SCROLLER_CHOOSER_ID = 'scroller-trial-chooser'
export const SCROLLER_VIEWPORT_GAP_PX = 24
export const TOP_BAND_MIN_PX = 4
export const TOP_BAND_MAX_PX = 60
export const SIGNIN_PENDING_KEY = 'mindpage_signin_pending'

export const SCROLLER_MODE_ATTR = 'data-scroller'
export const SCROLLER_HIDE_EDGE_ATTR = 'data-scroller-hide-edge'
export const SCROLLER_HIDE_BACKDROP_ATTR = 'data-scroller-hide-backdrop'

export type ScrollerMode = 'body' | 'page'

export type ScrollerTrialState = {
  readonly mode: ScrollerMode
  readonly hideTopEdge: boolean
  readonly hideModalBackdrop: boolean
}

export const BODY_SCROLLER_STATE: ScrollerTrialState = Object.freeze({
  mode: 'body',
  hideTopEdge: false,
  hideModalBackdrop: false,
})

export type ScrollerInvite = {
  v: 1
  at: number
  scope: string
}

export type ViewportLike = {
  height?: number | null
  width?: number | null
}

export type StorageLike = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export type ScrollerPrefRecord = {
  readonly v: 1
  readonly hideTopEdge: boolean
  readonly hideModalBackdrop: boolean
  readonly attempt: string | null
}
export type ScrollerViewport = {
  innerHeight: number | null | undefined
  layoutWidth: number | null | undefined
  visualViewport: ViewportLike | null | undefined
}
export type ScrollerLoadEnv = {
  getSessionStorage: () => StorageLike | null | undefined
  getLocalStorage: () => StorageLike | null | undefined
  now: number
  hostname: string
  pathname: string
  search: string
  visibilityState: string
  isTopLevel: boolean
  navigationType: string
  getViewport?: () => ScrollerViewport | null
  createAttemptId?: () => string
}
export type ScrollerBodyReason =
  | 'pending'
  | 'invalid'
  | 'veto'
  | 'stamp'
  | 'account'
  | 'chooser'
  | 'short'
  | 'changed'
  | 'storage'
  | 'apply'

const SCROLLER_BODY_LINES: Readonly<Record<ScrollerBodyReason, string>> = Object.freeze({
  pending: 'scroller body pending',
  invalid: 'scroller body invalid',
  veto: 'scroller body veto',
  stamp: 'scroller body stamp',
  account: 'scroller body account',
  chooser: 'scroller body chooser',
  short: 'scroller body short',
  changed: 'scroller body changed',
  storage: 'scroller body storage',
  apply: 'scroller body apply',
})

export const SCROLLER_BODY_REASONS: readonly ScrollerBodyReason[] = Object.freeze([
  'pending',
  'invalid',
  'veto',
  'stamp',
  'account',
  'chooser',
  'short',
  'changed',
  'storage',
  'apply',
])

export function scrollerBodyDiagnosticLine(reason: ScrollerBodyReason | null | undefined): string | null {
  return reason && Object.prototype.hasOwnProperty.call(SCROLLER_BODY_LINES, reason)
    ? SCROLLER_BODY_LINES[reason]
    : null
}

export type ScrollerOutcome = {
  state: ScrollerTrialState
  pendingRaw: string | null
  reason?: ScrollerBodyReason | null
}
export type MarkReadyResult = 'ready' | 'superseded' | 'failed'

// Markers present in the stage 1a updated versions of the four scroller-aware items
// (external/mind.items commit c7a2336): any installed copy lacking these still targets document.body.
const SCROLLER_ITEM_MARKERS: ReadonlyArray<{ label: string; markers: readonly string[] }> = [
  { label: '#todoer', markers: ['window._scroller?.()', 'scroller === document.body'] },
  { label: '#util/core', markers: ['window._scroller?.()'] },
  { label: '#key_buttons', markers: ['window._scroller?.()'] },
  { label: '#talker', markers: ['window._scroller?.()', 'active !== document.body'] },
]

export function pageModeViewportRefusal(
  innerHeight: number | null | undefined,
  layoutWidth: number | null | undefined,
  visualViewport: ViewportLike | null | undefined,
): string | null {
  if (
    typeof innerHeight !== 'number' ||
    !Number.isFinite(innerHeight) ||
    innerHeight <= 0 ||
    typeof layoutWidth !== 'number' ||
    !Number.isFinite(layoutWidth) ||
    layoutWidth <= 0
  ) {
    return null
  }
  if (!visualViewport) return null
  const { height, width } = visualViewport
  if (
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0 ||
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return null
  }
  if (Math.abs(layoutWidth - width) >= 1) return null
  if (innerHeight - height <= SCROLLER_VIEWPORT_GAP_PX) return null
  return (
    `Page mode stays off. Only ${Math.round(height)} of ${Math.round(innerHeight)} pixels are visible, ` +
    'so the toolbar could scroll out of view. Continue with Body or try another window.'
  )
}

export function normalizeScopePath(pathname: unknown): string | null {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null
  if (pathname.includes('?') || pathname.includes('#') || pathname.includes('..')) return null
  return pathname.endsWith('/') ? pathname : pathname + '/'
}

export function staleScrollerItems(items: ReadonlyArray<{ label?: string | null; text?: string | null }>): string[] {
  const stale = new Set<string>()
  for (const item of items) {
    const label = typeof item?.label === 'string' ? item.label.toLowerCase() : ''
    if (!label) continue
    const spec = SCROLLER_ITEM_MARKERS.find(entry => entry.label === label)
    if (!spec) continue
    const text = typeof item.text === 'string' ? item.text : ''
    if (!spec.markers.every(marker => text.includes(marker))) stale.add(spec.label)
  }
  return [...stale].sort()
}

export function writeScrollerInvite(
  getStorage: () => StorageLike | null | undefined,
  { now, pathname }: { now: number; pathname: string },
): { ok: boolean; raw: string | null } {
  const scope = normalizeScopePath(pathname)
  if (!scope || !Number.isFinite(now)) return { ok: false, raw: null }
  const raw = JSON.stringify({ v: SCROLLER_INVITE_VERSION, at: Math.floor(now), scope })
  try {
    const storage = getStorage()
    if (!storage) return { ok: false, raw: null }
    storage.setItem(SCROLLER_INVITE_KEY, raw)
    return { ok: true, raw }
  } catch {
    return { ok: false, raw: null }
  }
}

export function removeScrollerInviteIfMatch(
  getStorage: () => StorageLike | null | undefined,
  expectedRaw: string,
): boolean {
  try {
    const storage = getStorage()
    if (!storage) return false
    if (storage.getItem(SCROLLER_INVITE_KEY) !== expectedRaw) return false
    storage.removeItem(SCROLLER_INVITE_KEY)
    return true
  } catch {
    return false
  }
}

function parseScrollerInvite(
  raw: string,
  { now, pathname }: { now: number; pathname: string },
): ScrollerInvite | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  const keys = Object.keys(rec)
  if (keys.length !== 3 || !('v' in rec) || !('at' in rec) || !('scope' in rec)) return null
  if (rec.v !== SCROLLER_INVITE_VERSION) return null
  if (typeof rec.at !== 'number' || !Number.isFinite(rec.at) || typeof rec.scope !== 'string') return null
  const inviteScope = normalizeScopePath(rec.scope)
  const currentScope = normalizeScopePath(pathname)
  if (!inviteScope || !currentScope) return null
  if (!Number.isFinite(now) || rec.at > now) return null
  if (now - rec.at > SCROLLER_INVITE_MAX_AGE_MS) return null
  if (inviteScope !== currentScope) return null
  return { v: SCROLLER_INVITE_VERSION, at: rec.at, scope: inviteScope }
}

function searchParams(search: string): URLSearchParams {
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
}

export function hasScrollerBodyOverride(search: string): boolean {
  return searchParams(search).getAll('scroller').some(v => v === 'body')
}
export function hasScrollerUrlVeto(hostname: string, search: string): boolean {
  const params = searchParams(search)
  return params.has('shared') || hostname.toLowerCase() === 'mindbox.io' || params.getAll('user').some(v => v === 'anonymous')
}
function checkCachedPublisherUser(getLocalStorage: () => StorageLike | null | undefined): 'owner' | 'account' | 'storage' {
  let raw: string | null
  try {
    const storage = getLocalStorage()
    if (!storage) return 'storage'
    raw = storage.getItem(CACHED_USER_KEY)
  } catch {
    return 'storage'
  }
  if (raw === null) return 'account'
  try {
    const parsed: unknown = JSON.parse(raw)
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).uid === PUBLISHER_UID
      ? 'owner'
      : 'account'
  } catch {
    return 'account'
  }
}
export function isCachedPublisherUser(getLocalStorage: () => StorageLike | null | undefined): boolean {
  return checkCachedPublisherUser(getLocalStorage) === 'owner'
}
export function shouldRestartBodyForConfirmedUser(pageScrollMode: boolean, confirmedUid: string | null | undefined): boolean {
  return pageScrollMode && confirmedUid !== PUBLISHER_UID
}
export function createBodyRestarter(reload: (onFail: () => void) => void, promptRetry: (retry: () => void) => void): () => void {
  const attempt = () => {
    let prompted = false
    const onFail = () => {
      if (prompted) return
      prompted = true
      promptRetry(attempt)
    }
    try {
      reload(onFail)
    } catch {
      onFail()
    }
  }
  return attempt
}
export function parseScrollerPref(raw: string): ScrollerPrefRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  if (Object.keys(rec).length !== 4 || rec.v !== SCROLLER_PREF_VERSION) return null
  if (typeof rec.hideTopEdge !== 'boolean' || typeof rec.hideModalBackdrop !== 'boolean') return null
  const attempt = rec.attempt === null ? null : typeof rec.attempt === 'string' && rec.attempt.length > 0 ? rec.attempt : undefined
  if (attempt === undefined) return null
  return Object.freeze({ v: SCROLLER_PREF_VERSION, hideTopEdge: rec.hideTopEdge, hideModalBackdrop: rec.hideModalBackdrop, attempt })
}
function defaultCreateAttemptId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
type WritePendingResult = { raw: string | null; reason: 'changed' | 'storage' | null }

function writeScrollerPrefPending(
  getLocalStorage: () => StorageLike | null | undefined,
  opts: { hideTopEdge: boolean; hideModalBackdrop: boolean },
  createAttemptId: () => string = defaultCreateAttemptId,
  expectedRaw?: string,
): WritePendingResult {
  const attempt = createAttemptId()
  if (typeof attempt !== 'string' || !attempt) return { raw: null, reason: 'storage' }
  const raw = JSON.stringify({ v: SCROLLER_PREF_VERSION, hideTopEdge: opts.hideTopEdge === true, hideModalBackdrop: opts.hideModalBackdrop === true, attempt })
  try {
    const storage = getLocalStorage()
    if (!storage) return { raw: null, reason: 'storage' }
    if (expectedRaw !== undefined && storage.getItem(SCROLLER_PREF_KEY) !== expectedRaw) return { raw: null, reason: 'changed' }
    storage.setItem(SCROLLER_PREF_KEY, raw)
    return { raw, reason: null }
  } catch {
    return { raw: null, reason: 'storage' }
  }
}
export function removeScrollerPref(getLocalStorage: () => StorageLike | null | undefined): boolean {
  try {
    const storage = getLocalStorage()
    if (!storage) return false
    storage.removeItem(SCROLLER_PREF_KEY)
    return true
  } catch {
    return false
  }
}
export function hasScrollerPref(getLocalStorage: () => StorageLike | null | undefined): boolean {
  try {
    return (getLocalStorage()?.getItem(SCROLLER_PREF_KEY) ?? null) !== null
  } catch {
    return false
  }
}
export function markScrollerPrefReady(
  getLocalStorage: () => StorageLike | null | undefined,
  expectedPendingRaw: string | null | undefined,
): MarkReadyResult {
  if (typeof expectedPendingRaw !== 'string' || !expectedPendingRaw) return 'superseded'
  const parsed = parseScrollerPref(expectedPendingRaw)
  if (!parsed || parsed.attempt === null) return 'superseded'
  try {
    const storage = getLocalStorage()
    if (!storage) return 'failed'
    if (storage.getItem(SCROLLER_PREF_KEY) !== expectedPendingRaw) return 'superseded'
    storage.setItem(
      SCROLLER_PREF_KEY,
      JSON.stringify({ v: SCROLLER_PREF_VERSION, hideTopEdge: parsed.hideTopEdge, hideModalBackdrop: parsed.hideModalBackdrop, attempt: null }),
    )
    return 'ready'
  } catch {
    return 'failed'
  }
}

export function normalizeScrollerState(state: Partial<ScrollerTrialState> | null | undefined): ScrollerTrialState {
  if (state?.mode !== 'page') return BODY_SCROLLER_STATE
  return Object.freeze({
    mode: 'page',
    hideTopEdge: state.hideTopEdge === true,
    hideModalBackdrop: state.hideModalBackdrop === true,
  })
}

export function applyScrollerAttributes(
  root: { setAttribute: (k: string, v: string) => void; removeAttribute: (k: string) => void } | null | undefined,
  state: ScrollerTrialState,
): void {
  if (!root) return
  if (state.mode === 'page') {
    if (state.hideTopEdge) root.setAttribute(SCROLLER_HIDE_EDGE_ATTR, '1')
    else root.removeAttribute(SCROLLER_HIDE_EDGE_ATTR)
    if (state.hideModalBackdrop) root.setAttribute(SCROLLER_HIDE_BACKDROP_ATTR, '1')
    else root.removeAttribute(SCROLLER_HIDE_BACKDROP_ATTR)
    // Set data-scroller="page" LAST so an option-attribute failure never leaves Page CSS active.
    root.setAttribute(SCROLLER_MODE_ATTR, 'page')
  } else {
    root.removeAttribute(SCROLLER_MODE_ATTR)
    root.removeAttribute(SCROLLER_HIDE_EDGE_ATTR)
    root.removeAttribute(SCROLLER_HIDE_BACKDROP_ATTR)
  }
}

function readNavigationType(): string {
  try {
    const entries = typeof performance !== 'undefined' ? performance.getEntriesByType?.('navigation') : null
    const first = entries?.[0] as PerformanceNavigationTiming | undefined
    if (first && typeof first.type === 'string') return first.type
  } catch {}
  return ''
}

function isTopLevelWindow(): boolean {
  try {
    return typeof window !== 'undefined' && window.top === window.self
  } catch {
    return false
  }
}

function readBrowserViewport(): ScrollerViewport | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  let vv: VisualViewport | null | undefined = null
  try { vv = window.visualViewport } catch { vv = null }
  return { innerHeight: window.innerHeight, layoutWidth: document.documentElement?.clientWidth, visualViewport: vv }
}
export type ScrollerChooserOptions = {
  savedPref: ScrollerPrefRecord | null
  hasSavedKey: boolean
  getLocalStorage: () => StorageLike | null | undefined
  getViewport: () => ScrollerViewport | null
  createAttemptId: () => string
  timeoutMs?: number
}
export function showBrowserScrollerChooser(opts: ScrollerChooserOptions): Promise<ScrollerOutcome> {
  const bodyOut: ScrollerOutcome = { state: BODY_SCROLLER_STATE, pendingRaw: null, reason: opts.hasSavedKey ? 'chooser' : null }
  if (typeof document === 'undefined' || typeof window === 'undefined' || !document.body || document.visibilityState !== 'visible') {
    return Promise.resolve(bodyOut)
  }
  return new Promise(resolve => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let overlay: HTMLDivElement | null = null
    let bodyBtn: HTMLButtonElement | null = null
    let pageBtn: HTMLButtonElement | null = null
    let rememberBtn: HTMLButtonElement | null = null
    let resetBtn: HTMLButtonElement | null = null
    let edgeCheck: HTMLInputElement | null = null
    let backdropCheck: HTMLInputElement | null = null
    let notice: HTMLParagraphElement | null = null

    const showNotice = (msg: string, kind: 'viewport' | 'storage') => {
      if (!notice) return
      notice.setAttribute('data-scroller-notice', kind)
      notice.textContent = msg
      notice.style.display = 'block'
    }
    const onVisibility = () => { if (document.visibilityState !== 'visible') finish(bodyOut) }
    const onPageHide = () => finish(bodyOut)
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); finish(bodyOut) } }
    const onOverlayClick = (e: MouseEvent) => { if (e.target === overlay) finish(bodyOut) }
    const onBodyClick = () => finish(bodyOut)
    const onPageChoice = (remember: boolean) => (e: MouseEvent) => {
      if (e.isTrusted !== true) return
      const vp = opts.getViewport()
      const refusal = vp ? pageModeViewportRefusal(vp.innerHeight, vp.layoutWidth, vp.visualViewport) : null
      if (refusal) return showNotice(refusal, 'viewport')
      const switches = { hideTopEdge: edgeCheck?.checked === true, hideModalBackdrop: backdropCheck?.checked === true }
      const write = remember ? writeScrollerPrefPending(opts.getLocalStorage, switches, opts.createAttemptId) : null
      if (write && !write.raw) {
        return showNotice('Could not save Page preference here. An earlier choice may still be active.', 'storage')
      }
      finish({ state: { mode: 'page', ...switches }, pendingRaw: write ? write.raw : null, reason: null })
    }
    const onPageClick = onPageChoice(false)
    const onRememberClick = onPageChoice(true)
    const onResetClick = (e: MouseEvent) => {
      if (e.isTrusted !== true) return
      if (!removeScrollerPref(opts.getLocalStorage)) {
        return showNotice('Could not reset saved Page preference here. An earlier choice may still be active.', 'storage')
      }
      finish({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: null })
    }
    const finish = (outcome: ScrollerOutcome) => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      try {
        document.removeEventListener('visibilitychange', onVisibility)
        document.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('pagehide', onPageHide)
        overlay?.removeEventListener('click', onOverlayClick)
        bodyBtn?.removeEventListener('click', onBodyClick)
        pageBtn?.removeEventListener('click', onPageClick)
        rememberBtn?.removeEventListener('click', onRememberClick)
        resetBtn?.removeEventListener('click', onResetClick)
        overlay?.remove()
      } catch {}
      const clean = normalizeScrollerState(outcome.state)
      resolve({
        state: clean,
        pendingRaw: clean.mode === 'page' ? outcome.pendingRaw : null,
        reason: clean.mode === 'page' ? null : (outcome.reason ?? null),
      })
    }

    try {
      document.getElementById(SCROLLER_CHOOSER_ID)?.remove()
      overlay = document.createElement('div')
      overlay.id = SCROLLER_CHOOSER_ID
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.setAttribute('aria-labelledby', `${SCROLLER_CHOOSER_ID}-title`)
      const root = document.documentElement
      const shellEdges = !!root?.hasAttribute?.('data-mindpage-edges') && root?.dataset?.translucent === 'active'
      const overlayPadding = shellEdges
        ? 'padding:max(20px,env(safe-area-inset-top,0px)) max(20px,env(safe-area-inset-right,0px)) max(20px,env(safe-area-inset-bottom,0px)) max(20px,env(safe-area-inset-left,0px));'
        : 'padding:20px;'
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;' +
        `background:rgba(17,17,17,0.96);${overlayPadding}box-sizing:border-box;`

      const card = document.createElement('div')
      card.style.cssText =
        'max-width:380px;width:100%;max-height:100%;overflow:auto;background:#1c1c1e;color:#f2f2f7;border:1px solid rgba(255,255,255,0.14);' +
        'border-radius:12px;padding:20px;box-sizing:border-box;' +
        'font:15px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,0.6);'

      const title = document.createElement('div')
      title.id = `${SCROLLER_CHOOSER_ID}-title`
      title.textContent = 'Page scrolling'
      title.style.cssText = 'font-size:17px;font-weight:600;margin:0 0 6px 0;'

      const desc = document.createElement('p')
      desc.textContent =
        'Choose before the notebook starts. "Use ... once" applies to this load only. "Remember Page" saves your switches here (browser and Home Screen icons keep separate storage).' +
        (opts.savedPref?.attempt
          ? " A remembered Page start hasn't been confirmed yet. If new loads keep opening in Body, choose Remember Page again or Reset to Body."
          : '')
      desc.style.cssText = 'margin:0 0 14px 0;color:#b8b8c0;font-size:14px;'

      const makeOption = (attr: string, labelText: string, checked: boolean) => {
        const label = document.createElement('label')
        label.style.cssText =
          'display:flex;align-items:center;gap:10px;margin:0 0 10px 0;cursor:pointer;min-height:32px;user-select:none;'
        const input = document.createElement('input')
        input.type = 'checkbox'
        input.checked = checked
        input.setAttribute('data-scroller-opt', attr)
        input.style.cssText = 'width:18px;height:18px;margin:0;accent-color:#48f;'
        const span = document.createElement('span')
        span.textContent = labelText
        label.appendChild(input)
        label.appendChild(span)
        return { label, input }
      }

      const optEdge = makeOption('hide-top-edge', 'Hide iOS top edge', opts.savedPref?.hideTopEdge === true)
      const optBackdrop = makeOption('hide-modal-backdrop', 'Hide closed dialog backdrop', opts.savedPref?.hideModalBackdrop === true)
      edgeCheck = optEdge.input
      backdropCheck = optBackdrop.input

      notice = document.createElement('p')
      notice.setAttribute('data-scroller-notice', 'viewport')
      notice.style.cssText = 'margin:12px 0 0 0;color:#ffd166;font-size:14px;display:none;'

      const actions = document.createElement('div')
      actions.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap;'

      bodyBtn = document.createElement('button')
      bodyBtn.type = 'button'
      bodyBtn.textContent = 'Use Body once'
      bodyBtn.setAttribute('data-scroller-choice', 'body')
      bodyBtn.style.cssText =
        'min-height:44px;padding:10px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);' +
        'background:#2c2c2e;color:#f2f2f7;font:inherit;cursor:pointer;'

      pageBtn = document.createElement('button')
      pageBtn.type = 'button'
      pageBtn.textContent = 'Use Page once'
      pageBtn.setAttribute('data-scroller-choice', 'page')
      pageBtn.style.cssText = bodyBtn.style.cssText
      rememberBtn = document.createElement('button')
      rememberBtn.type = 'button'
      rememberBtn.textContent = 'Remember Page'
      rememberBtn.setAttribute('data-scroller-choice', 'remember')
      rememberBtn.style.cssText = 'min-height:44px;padding:10px 14px;border-radius:8px;border:none;background:#2d7ff9;color:#ffffff;font:inherit;font-weight:600;cursor:pointer;'
      actions.appendChild(bodyBtn)
      actions.appendChild(pageBtn)
      actions.appendChild(rememberBtn)
      if (opts.hasSavedKey) {
        resetBtn = document.createElement('button')
        resetBtn.type = 'button'
        resetBtn.textContent = 'Reset to Body'
        resetBtn.setAttribute('data-scroller-choice', 'reset')
        resetBtn.style.cssText = 'min-height:44px;padding:10px 14px;border-radius:8px;border:1px solid rgba(255,107,107,0.45);background:#3a1f22;color:#ffd6d6;font:inherit;cursor:pointer;'
        actions.appendChild(resetBtn)
      }
      card.appendChild(title)
      card.appendChild(desc)
      card.appendChild(optEdge.label)
      card.appendChild(optBackdrop.label)
      card.appendChild(notice)
      card.appendChild(actions)
      overlay.appendChild(card)

      document.addEventListener('visibilitychange', onVisibility)
      document.addEventListener('keydown', onKeyDown)
      window.addEventListener('pagehide', onPageHide)
      overlay.addEventListener('click', onOverlayClick)
      bodyBtn.addEventListener('click', onBodyClick)
      pageBtn.addEventListener('click', onPageClick)
      rememberBtn.addEventListener('click', onRememberClick)
      resetBtn?.addEventListener('click', onResetClick)
      document.body.appendChild(overlay)
      timer = setTimeout(() => finish(bodyOut), opts.timeoutMs ?? SCROLLER_CHOOSER_TIMEOUT_MS)
    } catch {
      finish(bodyOut)
    }
  })
}

export type ScrollerTrialDeps = {
  env?: ScrollerLoadEnv
  showChooser?: (opts: ScrollerChooserOptions) => Promise<ScrollerOutcome>
  applyAttributes?: (state: ScrollerTrialState) => void
}

type LoadDecision = {
  state: ScrollerTrialState
  pendingRaw: string | null
  reason: ScrollerBodyReason | null
  hadSavedPref?: boolean
}

let trialState: ScrollerTrialState = BODY_SCROLLER_STATE
let trialPendingRaw: string | null = null
let trialBodyReason: ScrollerBodyReason | null = null
let trialPromise: Promise<ScrollerTrialState> | null = null

async function runScrollerLoad(deps: ScrollerTrialDeps): Promise<LoadDecision> {
  const body = (reason: ScrollerBodyReason | null = null): LoadDecision => ({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason })
  const env: ScrollerLoadEnv = deps.env ?? {
    getSessionStorage: () => window.sessionStorage,
    getLocalStorage: () => window.localStorage,
    now: Date.now(),
    hostname: location.hostname,
    pathname: location.pathname,
    search: location.search,
    visibilityState: document.visibilityState,
    isTopLevel: isTopLevelWindow(),
    navigationType: readNavigationType(),
    getViewport: readBrowserViewport,
    createAttemptId: defaultCreateAttemptId,
  }
  let session: StorageLike | null | undefined
  let rawInvite: string | null
  try {
    session = env.getSessionStorage()
    if (!session) return body()
    rawInvite = session.getItem(SCROLLER_INVITE_KEY)
    if (rawInvite !== null) session.removeItem(SCROLLER_INVITE_KEY)
  } catch {
    return body()
  }
  const invite = rawInvite !== null ? parseScrollerInvite(rawInvite, { now: env.now, pathname: env.pathname }) : null
  let rawPref: string | null = null
  try { rawPref = env.getLocalStorage()?.getItem(SCROLLER_PREF_KEY) ?? null } catch { rawPref = null }
  const hasSavedKey = rawPref !== null
  const savedPref = hasSavedKey ? parseScrollerPref(rawPref!) : null
  const inviteEligible = invite !== null && env.visibilityState === 'visible' && env.navigationType === 'reload'
  const savedReady = savedPref !== null && savedPref.attempt === null
  if (!inviteEligible && !savedReady) return body(savedPref !== null ? 'pending' : hasSavedKey ? 'invalid' : null)
  if (!env.isTopLevel || hasScrollerUrlVeto(env.hostname, env.search) || hasScrollerBodyOverride(env.search)) {
    return body(hasSavedKey ? 'veto' : null)
  }
  for (const key of [SIGNIN_PENDING_KEY, RESTORED_RELOAD_KEY, PROBE_RELOAD_KEY]) {
    try {
      if (session.getItem(key) != null) return body(hasSavedKey ? 'stamp' : null)
    } catch {
      return body(hasSavedKey ? 'storage' : null)
    }
  }
  const accountCheck = checkCachedPublisherUser(env.getLocalStorage)
  if (accountCheck !== 'owner') return body(hasSavedKey ? accountCheck : null)
  const getViewport = env.getViewport ?? readBrowserViewport
  const createAttemptId = env.createAttemptId ?? defaultCreateAttemptId
  if (inviteEligible) {
    let outcome: ScrollerOutcome
    try {
      outcome = await (deps.showChooser ?? showBrowserScrollerChooser)({
        savedPref,
        hasSavedKey,
        getLocalStorage: env.getLocalStorage,
        getViewport,
        createAttemptId,
      })
    } catch {
      return body(hasSavedKey ? 'chooser' : null)
    }
    const clean = normalizeScrollerState(outcome.state)
    if (clean.mode === 'page') {
      return { state: clean, pendingRaw: outcome.pendingRaw, reason: null, hadSavedPref: hasSavedKey || outcome.pendingRaw !== null }
    }
    return body(outcome.reason !== undefined ? (hasSavedKey ? outcome.reason : null) : hasSavedKey ? 'chooser' : null)
  }
  const vp = getViewport()
  if (vp && pageModeViewportRefusal(vp.innerHeight, vp.layoutWidth, vp.visualViewport)) return body('short')
  const write = writeScrollerPrefPending(env.getLocalStorage, savedPref!, createAttemptId, rawPref!)
  if (!write.raw) return body(write.reason)
  return {
    state: normalizeScrollerState({ mode: 'page', hideTopEdge: savedPref!.hideTopEdge, hideModalBackdrop: savedPref!.hideModalBackdrop }),
    pendingRaw: write.raw,
    reason: null,
    hadSavedPref: true,
  }
}

export function resolveScrollerTrialOnce(deps: ScrollerTrialDeps = {}): Promise<ScrollerTrialState> {
  if (trialPromise) return trialPromise
  const apply = deps.applyAttributes ?? (state => applyScrollerAttributes(document.documentElement, state))
  const commit = (outcome: LoadDecision): ScrollerTrialState => {
    const clean = normalizeScrollerState(outcome.state)
    try {
      apply(clean)
      trialState = clean
      trialPendingRaw = clean.mode === 'page' ? outcome.pendingRaw : null
      trialBodyReason = clean.mode === 'page' ? null : outcome.reason
    } catch {
      trialState = BODY_SCROLLER_STATE
      trialPendingRaw = null
      trialBodyReason = clean.mode === 'page'
        ? (outcome.hadSavedPref || outcome.pendingRaw !== null ? 'apply' : null)
        : outcome.reason
      try { apply(BODY_SCROLLER_STATE) } catch {}
    }
    return trialState
  }
  trialPromise = runScrollerLoad(deps).then(commit, () => commit({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: null }))
  return trialPromise
}

export function getScrollerTrialState(): ScrollerTrialState { return trialState }
export function getScrollerPendingRaw(): string | null { return trialPendingRaw }
export function getScrollerBodyReason(): ScrollerBodyReason | null { return trialBodyReason }

// Bounds the measured top band (`100vh - 100lvh`): only values in [4, 60] px count; anything else is 0.
export function clampTopBand(diff: number): number {
  if (typeof diff !== 'number' || !Number.isFinite(diff)) return 0
  return diff >= TOP_BAND_MIN_PX && diff <= TOP_BAND_MAX_PX ? diff : 0
}

// Measures the raw `100vh - 100lvh` difference in CSS pixels via a transient hidden fixed probe.
export function measureTopBandDiff(
  doc: Document | null | undefined = typeof document !== 'undefined' ? document : null,
): number {
  const root = doc?.documentElement
  if (!root || typeof doc.createElement !== 'function') return 0
  const probe = doc.createElement('div')
  probe.style.cssText = 'position:fixed;top:0;left:0;width:0;visibility:hidden;pointer-events:none;'
  root.appendChild(probe)
  try {
    probe.style.height = '100vh'
    const vh = probe.getBoundingClientRect().height
    probe.style.height = '0px'
    probe.style.height = '100lvh'
    const lvh = probe.getBoundingClientRect().height
    if (!(vh > 0 && lvh > 0)) return 0
    return vh - lvh
  } finally {
    probe.remove()
  }
}

// Test-only reset for modeling a fresh document in unit tests.
export function _resetScrollerTrialForTests(): void {
  trialState = BODY_SCROLLER_STATE
  trialPendingRaw = null
  trialBodyReason = null
  trialPromise = null
}
