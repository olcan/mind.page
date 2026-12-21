// Opt-in one-document retained-height Page scrolling trial (notes/design/page_scrolls.md §10,
// keep_place review round 10).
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
// - Only a real user click (`e.isTrusted === true`) on "Try Page once" enables Page mode and the
//   two optional fixed-box switches in memory for this document alone; cancel, Escape, backdrop
//   click, timeout, page hide, or any error continues on Body. Nothing is persisted across loads.
import { PROBE_RELOAD_KEY, RESTORED_RELOAD_KEY } from './page_lifecycle.js'

export const SCROLLER_INVITE_KEY = 'mindpage_scroller_trial_v1'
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

export type ConsumeEnv = {
  getStorage: () => StorageLike | null | undefined
  now: number
  pathname: string
  search: string
  visibilityState: string
  isTopLevel: boolean
  navigationType: string
}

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

export function consumeScrollerInvite(env: ConsumeEnv): ScrollerInvite | null {
  let storage: StorageLike | null | undefined
  try {
    storage = env.getStorage()
  } catch {
    return null
  }
  if (!storage) return null
  let raw: string | null
  try {
    raw = storage.getItem(SCROLLER_INVITE_KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  // Remove BEFORE acting, including when invalid: if removal fails, refuse to act so the key
  // cannot silently activate or re-prompt forever.
  try {
    storage.removeItem(SCROLLER_INVITE_KEY)
  } catch {
    return null
  }
  const invite = parseScrollerInvite(raw, { now: env.now, pathname: env.pathname })
  if (!invite) return null
  const params = searchParams(env.search)
  if (params.has('shared') || params.get('user') === 'anonymous') return null
  if (env.visibilityState !== 'visible' || !env.isTopLevel || env.navigationType !== 'reload') return null
  // Reject while sign-in or recovery stamps are pending without consuming those keys.
  for (const key of [SIGNIN_PENDING_KEY, RESTORED_RELOAD_KEY, PROBE_RELOAD_KEY]) {
    try {
      if (storage.getItem(key) != null) return null
    } catch {
      return null
    }
  }
  return invite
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

export function showBrowserScrollerChooser(timeoutMs = SCROLLER_CHOOSER_TIMEOUT_MS): Promise<ScrollerTrialState> {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !document.body) {
    return Promise.resolve(BODY_SCROLLER_STATE)
  }
  if (document.visibilityState !== 'visible') return Promise.resolve(BODY_SCROLLER_STATE)

  return new Promise(resolve => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let overlay: HTMLDivElement | null = null
    let bodyBtn: HTMLButtonElement | null = null
    let pageBtn: HTMLButtonElement | null = null
    let edgeCheck: HTMLInputElement | null = null
    let backdropCheck: HTMLInputElement | null = null
    let notice: HTMLParagraphElement | null = null

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') finish(BODY_SCROLLER_STATE)
    }
    const onPageHide = () => finish(BODY_SCROLLER_STATE)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        finish(BODY_SCROLLER_STATE)
      }
    }
    const onOverlayClick = (e: MouseEvent) => {
      if (e.target === overlay) finish(BODY_SCROLLER_STATE)
    }
    const onBodyClick = () => finish(BODY_SCROLLER_STATE)
    const onPageClick = (e: MouseEvent) => {
      // Only a real user click/tap may start Page mode (reject synthetic script clicks).
      if (e.isTrusted !== true) return
      let vv: VisualViewport | null | undefined = null
      try {
        vv = window.visualViewport
      } catch {
        vv = null
      }
      const refusal = pageModeViewportRefusal(window.innerHeight, document.documentElement?.clientWidth, vv)
      if (refusal) {
        if (notice) {
          notice.textContent = refusal
          notice.style.display = 'block'
        }
        return
      }
      finish({
        mode: 'page',
        hideTopEdge: edgeCheck?.checked === true,
        hideModalBackdrop: backdropCheck?.checked === true,
      })
    }

    const finish = (chosen: ScrollerTrialState) => {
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
        overlay?.remove()
      } catch {}
      resolve(normalizeScrollerState(chosen))
    }

    try {
      document.getElementById(SCROLLER_CHOOSER_ID)?.remove()
      overlay = document.createElement('div')
      overlay.id = SCROLLER_CHOOSER_ID
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.setAttribute('aria-labelledby', `${SCROLLER_CHOOSER_ID}-title`)
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;' +
        'background:rgba(17,17,17,0.96);padding:20px;box-sizing:border-box;'

      const card = document.createElement('div')
      card.style.cssText =
        'max-width:380px;width:100%;max-height:100%;overflow:auto;background:#1c1c1e;color:#f2f2f7;border:1px solid rgba(255,255,255,0.14);' +
        'border-radius:12px;padding:20px;box-sizing:border-box;' +
        'font:15px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,0.6);'

      const title = document.createElement('div')
      title.id = `${SCROLLER_CHOOSER_ID}-title`
      title.textContent = 'Page scrolling trial (this load only)'
      title.style.cssText = 'font-size:17px;font-weight:600;margin:0 0 6px 0;'

      const desc = document.createElement('p')
      desc.textContent = 'Choose once before the notebook starts. Any reload returns to Body.'
      desc.style.cssText = 'margin:0 0 14px 0;color:#b8b8c0;font-size:14px;'

      const makeOption = (attr: string, labelText: string) => {
        const label = document.createElement('label')
        label.style.cssText =
          'display:flex;align-items:center;gap:10px;margin:0 0 10px 0;cursor:pointer;min-height:32px;user-select:none;'
        const input = document.createElement('input')
        input.type = 'checkbox'
        input.checked = false
        input.setAttribute('data-scroller-opt', attr)
        input.style.cssText = 'width:18px;height:18px;margin:0;accent-color:#48f;'
        const span = document.createElement('span')
        span.textContent = labelText
        label.appendChild(input)
        label.appendChild(span)
        return { label, input }
      }

      const optEdge = makeOption('hide-top-edge', 'Hide iOS top edge')
      const optBackdrop = makeOption('hide-modal-backdrop', 'Hide closed dialog backdrop')
      edgeCheck = optEdge.input
      backdropCheck = optBackdrop.input

      notice = document.createElement('p')
      notice.setAttribute('data-scroller-notice', 'viewport')
      notice.style.cssText = 'margin:12px 0 0 0;color:#ffd166;font-size:14px;display:none;'

      const actions = document.createElement('div')
      actions.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap;'

      bodyBtn = document.createElement('button')
      bodyBtn.type = 'button'
      bodyBtn.textContent = 'Continue with Body'
      bodyBtn.setAttribute('data-scroller-choice', 'body')
      bodyBtn.style.cssText =
        'min-height:44px;padding:10px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);' +
        'background:#2c2c2e;color:#f2f2f7;font:inherit;cursor:pointer;'

      pageBtn = document.createElement('button')
      pageBtn.type = 'button'
      pageBtn.textContent = 'Try Page once'
      pageBtn.setAttribute('data-scroller-choice', 'page')
      pageBtn.style.cssText =
        'min-height:44px;padding:10px 14px;border-radius:8px;border:none;' +
        'background:#2d7ff9;color:#ffffff;font:inherit;font-weight:600;cursor:pointer;'

      actions.appendChild(bodyBtn)
      actions.appendChild(pageBtn)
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
      document.body.appendChild(overlay)
      timer = setTimeout(() => finish(BODY_SCROLLER_STATE), timeoutMs)
    } catch {
      finish(BODY_SCROLLER_STATE)
    }
  })
}

export type ScrollerTrialDeps = {
  consume?: () => ScrollerInvite | null
  showChooser?: () => Promise<ScrollerTrialState>
  applyAttributes?: (state: ScrollerTrialState) => void
}

let trialState: ScrollerTrialState = BODY_SCROLLER_STATE
let trialPromise: Promise<ScrollerTrialState> | null = null

function defaultConsume(): ScrollerInvite | null {
  return consumeScrollerInvite({
    getStorage: () => window.sessionStorage,
    now: Date.now(),
    pathname: location.pathname,
    search: location.search,
    visibilityState: document.visibilityState,
    isTopLevel: isTopLevelWindow(),
    navigationType: readNavigationType(),
  })
}

function commitScrollerState(
  next: ScrollerTrialState,
  apply: (state: ScrollerTrialState) => void,
): ScrollerTrialState {
  const clean = normalizeScrollerState(next)
  try {
    apply(clean)
    trialState = clean
  } catch {
    trialState = BODY_SCROLLER_STATE
    try {
      apply(BODY_SCROLLER_STATE)
    } catch {}
  }
  return trialState
}

export function resolveScrollerTrialOnce(deps: ScrollerTrialDeps = {}): Promise<ScrollerTrialState> {
  if (trialPromise) return trialPromise
  const consume = deps.consume ?? defaultConsume
  const showChooser = deps.showChooser ?? showBrowserScrollerChooser
  const apply = deps.applyAttributes ?? (state => applyScrollerAttributes(document.documentElement, state))

  let invite: ScrollerInvite | null = null
  try {
    invite = consume()
  } catch {
    invite = null
  }
  if (!invite) {
    trialPromise = Promise.resolve(commitScrollerState(BODY_SCROLLER_STATE, apply))
    return trialPromise
  }
  let chooserPromise: Promise<ScrollerTrialState>
  try {
    chooserPromise = showChooser()
  } catch {
    trialPromise = Promise.resolve(commitScrollerState(BODY_SCROLLER_STATE, apply))
    return trialPromise
  }
  trialPromise = Promise.resolve(chooserPromise).then(
    chosen => commitScrollerState(chosen, apply),
    () => commitScrollerState(BODY_SCROLLER_STATE, apply),
  )
  return trialPromise
}

export function getScrollerTrialState(): ScrollerTrialState {
  return trialState
}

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
  trialPromise = null
}
