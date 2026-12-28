// Alert tap cue presentation state, visible-time notice clock (3,000 visible ms),
// and held-press hit-area bounds retention. Kept separate from `sync_sign.ts` so sync
// and alert-tap rows never share timers, suppression, or dismissal state. Carries fixed
// words and a local generation only.

import type { PushTapCueReason, PushTapCueState } from './native_push.js'

export const TAP_CUE_NOTICE_MS = 3_000

export const TAP_CUE_TEXT = Object.freeze({
  waiting: 'Opening alert item…  Touching or typing cancels',
  waitingReplaced: 'Previous jump cancelled · Opening alert item…  Touch or type to cancel',
  cancelled: 'Alert jump cancelled',
  interrupted: 'Alert jump interrupted',
})

export const TAP_CUE_REASON_TEXT: Readonly<Record<PushTapCueReason, string>> = Object.freeze({
  input: 'Input or navigation',
  mindbox: 'MindBox update pending',
  mindbox_mismatch: 'MindBox text didn’t match',
  mindbox_launch: 'MindBox text at startup',
  mindbox_text: 'To keep MindBox text',
  editor: 'Editor was open',
  dialog: 'Dialog was open',
  timeout: 'Timed out',
  unavailable: 'Item unavailable',
  check: 'Couldn’t verify sync',
  alerts_off: 'Alerts off',
  sync_stopped: 'Sync stopped',
})

export type TapCueKind = 'waiting' | 'cancelled' | 'interrupted'

export type TapCueView = {
  readonly kind: TapCueKind
  readonly text: string
  readonly generation: number
}

export type TapCueBounds = {
  readonly top: number
  readonly height: number
}

export type TapCueContext = {
  readonly eligible: boolean
  readonly visible: boolean
  readonly covered: boolean
}

export type TapCueDeps<Timer = ReturnType<typeof setTimeout>> = {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (id: Timer | undefined) => void
  context?: TapCueContext
  onChange?: (view: TapCueView | null) => void
  onHoldChange?: (bounds: TapCueBounds | null) => void
}

type ActiveCue = {
  readonly view: TapCueView
  readonly timed: boolean
  remainingMs: number
  displayedAt: number | null
}

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key)

const normalizeBounds = (bounds: TapCueBounds): TapCueBounds => {
  const top = typeof bounds?.top === 'number' && Number.isFinite(bounds.top) ? Math.max(0, bounds.top) : 0
  const height = typeof bounds?.height === 'number' && Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : 28
  return Object.freeze({ top, height })
}

const unionBounds = (prev: TapCueBounds | null, next: TapCueBounds): TapCueBounds => {
  if (!prev) return next
  const top = Math.min(prev.top, next.top)
  const bottom = Math.max(prev.top + prev.height, next.top + next.height)
  return Object.freeze({ top, height: bottom - top })
}

const sameBounds = (a: TapCueBounds | null, b: TapCueBounds | null): boolean =>
  a === b || (a !== null && b !== null && a.top === b.top && a.height === b.height)

export function formatTapCueText(event: Exclude<PushTapCueState, { readonly state: 'clear' }>): string {
  if (event.state === 'waiting') {
    return event.replaced ? TAP_CUE_TEXT.waitingReplaced : TAP_CUE_TEXT.waiting
  }
  if (event.state === 'interrupted') {
    return TAP_CUE_TEXT.interrupted
  }
  const reason = event.reason
  if (typeof reason === 'string' && hasOwn(TAP_CUE_REASON_TEXT, reason)) {
    return `${TAP_CUE_TEXT.cancelled} · ${TAP_CUE_REASON_TEXT[reason as PushTapCueReason]}`
  }
  return TAP_CUE_TEXT.cancelled
}

export function createTapCue<Timer = ReturnType<typeof setTimeout>>(deps: TapCueDeps<Timer> = {}) {
  const now = deps.now ?? Date.now
  const setT =
    deps.setTimer ??
    (((fn: () => void, ms: number) => setTimeout(fn, ms)) as unknown as (fn: () => void, ms: number) => Timer)
  const clearT =
    deps.clearTimer ?? ((id: Timer | undefined) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))

  let eligible = deps.context?.eligible ?? false
  let visible = deps.context?.visible ?? true
  let covered = deps.context?.covered ?? false
  let destroyed = false
  let lastGeneration = 0
  let active: ActiveCue | null = null
  let timer: Timer | undefined
  let published: TapCueView | null = null
  const activeTouches = new Set<number>()
  const activePointers = new Set<number>()
  let heldBounds: TapCueBounds | null = null
  let publishedHold: TapCueBounds | null = null

  const safeNow = (): number => {
    try {
      return now()
    } catch {
      return Number.NaN
    }
  }

  const clearTimerSlot = (): void => {
    if (timer !== undefined) {
      clearT(timer)
      timer = undefined
    }
  }

  const hasHeldPress = (): boolean => activeTouches.size > 0 || activePointers.size > 0
  // Click grace is derived from a released shield pending same-turn cleanup (no contacts held, no words, hold bounds still mounted).
  const isClickGracePending = (): boolean => !hasHeldPress() && published === null && heldBounds !== null
  const hasPress = (): boolean => hasHeldPress() || isClickGracePending()
  const isRendered = (): boolean => published !== null || publishedHold !== null

  const publish = (next: TapCueView | null): void => {
    if (next === published) return
    published = next
    if (!deps.onChange) return
    try {
      deps.onChange(next)
    } catch {}
  }

  const publishHold = (next: TapCueBounds | null): void => {
    if (sameBounds(next, publishedHold)) return
    publishedHold = next
    if (!deps.onHoldChange) return
    try {
      deps.onHoldChange(next)
    } catch {}
  }

  const clearPress = (): void => {
    activeTouches.clear()
    activePointers.clear()
    heldBounds = null
    publishHold(null)
  }

  const beginContact = (bounds: TapCueBounds): void => {
    if (isClickGracePending()) {
      clearTimerSlot()
      heldBounds = null
    }
    heldBounds = unionBounds(heldBounds, normalizeBounds(bounds))
    publishHold(heldBounds)
  }

  const armShieldCleanup = (): void => {
    clearTimerSlot()
    timer = setT(() => {
      timer = undefined
      if (destroyed || published !== null || hasHeldPress()) return
      heldBounds = null
      publishHold(null)
    }, 0)
  }

  const finishRelease = (allowClickGrace: boolean): void => {
    if (hasHeldPress()) return
    if (published !== null) {
      heldBounds = null
      publishHold(null)
      return
    }
    if (heldBounds === null) return
    if (allowClickGrace) {
      armShieldCleanup()
    } else {
      clearTimerSlot()
      heldBounds = null
      publishHold(null)
    }
  }

  const dropActive = (): void => {
    clearTimerSlot()
    active = null
    publish(null)
    clearPress()
  }

  const clearWordsKeepingHeld = (): void => {
    clearTimerSlot()
    active = null
    publish(null)
    if (hasHeldPress()) {
      publishHold(heldBounds)
    } else {
      clearPress()
    }
  }

  const pauseNotice = (): void => {
    clearTimerSlot()
    if (!active || !active.timed || active.displayedAt === null) return
    const t = safeNow()
    if (!Number.isFinite(t)) {
      active = null
      return
    }
    active.remainingMs = Math.max(0, active.remainingMs - Math.max(0, t - active.displayedAt))
    active.displayedAt = null
  }

  const armNoticeTimer = (generation: number, ms: number): void => {
    clearTimerSlot()
    timer = setT(() => {
      timer = undefined
      if (destroyed || !active || !active.timed || active.view.generation !== generation || active.displayedAt === null) {
        return
      }
      const t = safeNow()
      if (!Number.isFinite(t)) {
        dropActive()
        return
      }
      active.remainingMs = Math.max(0, active.remainingMs - Math.max(0, t - active.displayedAt))
      if (active.remainingMs <= 0) {
        clearWordsKeepingHeld()
      } else {
        active.displayedAt = t
        armNoticeTimer(generation, active.remainingMs)
      }
    }, ms)
  }

  const sync = (): void => {
    if (destroyed || !eligible) {
      dropActive()
      return
    }
    if (!active) {
      if (!visible || covered) {
        clearTimerSlot()
        publish(null)
        clearPress()
        return
      }
      if (!isClickGracePending()) clearTimerSlot()
      publish(null)
      return
    }
    if (!visible || covered) {
      pauseNotice()
      if (active && active.timed && active.remainingMs <= 0) active = null
      publish(null)
      clearPress()
      return
    }
    if (!hasHeldPress() && heldBounds !== null) {
      clearTimerSlot()
      heldBounds = null
      publishHold(null)
    }
    if (active.timed) {
      if (active.remainingMs <= 0) {
        clearWordsKeepingHeld()
        return
      }
      if (active.displayedAt === null) {
        const t = safeNow()
        if (!Number.isFinite(t)) {
          dropActive()
          return
        }
        active.displayedAt = t
        armNoticeTimer(active.view.generation, active.remainingMs)
      }
    } else {
      clearTimerSlot()
    }
    publish(active.view)
  }

  return {
    current: () => published,
    holdBounds: () => publishedHold,
    shieldBounds: () => (published === null ? publishedHold : null),
    hasPress,
    onEvent: (event: PushTapCueState): void => {
      if (destroyed) return
      if (typeof event?.generation !== 'number' || !Number.isInteger(event.generation) || event.generation <= lastGeneration) {
        return
      }
      lastGeneration = event.generation
      if (!eligible) {
        dropActive()
        return
      }
      if (event.state === 'clear') {
        if (!visible || covered) dropActive()
        else clearWordsKeepingHeld()
        return
      }
      clearTimerSlot()
      const view: TapCueView = Object.freeze({
        kind: event.state,
        text: formatTapCueText(event),
        generation: event.generation,
      })
      active = {
        view,
        timed: event.state !== 'waiting',
        remainingMs: event.state === 'waiting' ? 0 : TAP_CUE_NOTICE_MS,
        displayedAt: null,
      }
      sync()
    },
    setContext: (next: TapCueContext): void => {
      if (destroyed) return
      eligible = !!next.eligible
      visible = !!next.visible
      covered = !!next.covered
      sync()
    },
    onTouchStart: (ids: readonly number[], bounds: TapCueBounds): void => {
      if (destroyed || !isRendered() || ids.length === 0) return
      beginContact(bounds)
      for (const id of ids) activeTouches.add(id)
    },
    onTouchEnd: (ids: readonly number[]): void => {
      if (destroyed || activeTouches.size === 0) return
      for (const id of ids) activeTouches.delete(id)
      finishRelease(true)
    },
    onTouchCancel: (ids: readonly number[]): void => {
      if (destroyed || activeTouches.size === 0) return
      for (const id of ids) activeTouches.delete(id)
      finishRelease(false)
    },
    onPointerDown: (id: number, bounds: TapCueBounds): void => {
      if (destroyed || !isRendered()) return
      beginContact(bounds)
      activePointers.add(id)
    },
    onPointerUp: (id: number): void => {
      if (destroyed || !activePointers.has(id)) return
      activePointers.delete(id)
      finishRelease(true)
    },
    onPointerCancel: (id: number): void => {
      if (destroyed || !activePointers.has(id)) return
      activePointers.delete(id)
      finishRelease(false)
    },
    onClick: (): void => {
      if (destroyed || !isClickGracePending()) return
      clearTimerSlot()
      heldBounds = null
      publishHold(null)
    },
    onWindowBlur: (): void => {
      if (destroyed || !hasPress()) return
      if (published === null) clearTimerSlot()
      clearPress()
    },
    clear: (): void => {
      if (destroyed) return
      dropActive()
    },
    destroy: (): void => {
      if (destroyed) return
      destroyed = true
      dropActive()
    },
  }
}
