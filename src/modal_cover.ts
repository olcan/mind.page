// Pure geometry helper for Modal.svelte in Page scrolling mode (`html[data-scroller="page"]`).
// Kept DOM-free so unit tests pin natural-height clamping and bounded drift adjustment directly.

export const MODAL_COVER_DRIFT_MAX_PX = 64

export type PageCoverMetrics = {
  pageTop?: number | null
  scrollY: number
  innerHeight: number
  naturalScrollHeight: number
  rectTop?: number | null
}

export type PageCoverPlacement = {
  top: number
  height: number
}

// Computes `{ top, height }` in document pixels for a `position: absolute` dialog cover that
// spans the visible glass without ever extending `documentElement.scrollHeight` past the
// document's natural height. When a post-placement `rectTop` is provided and deviates from 0
// by 1..64 px (the foldable's silent frame drift), shifts `top` to cancel it within the same
// natural-height clamp.
export function computePageCoverPlacement(metrics: PageCoverMetrics): PageCoverPlacement {
  const natural = Number.isFinite(metrics.naturalScrollHeight) ? Math.max(0, Math.round(metrics.naturalScrollHeight)) : 0
  const inner = Number.isFinite(metrics.innerHeight) ? Math.max(0, Math.round(metrics.innerHeight)) : 0
  const height = natural > 0 ? Math.min(inner, natural) : inner
  const maxTop = Math.max(0, natural - height)
  const rawTop =
    typeof metrics.pageTop === 'number' && Number.isFinite(metrics.pageTop)
      ? metrics.pageTop
      : Number.isFinite(metrics.scrollY)
        ? metrics.scrollY
        : 0
  let top = Math.max(0, Math.min(Math.round(rawTop), maxTop))
  if (
    typeof metrics.rectTop === 'number' &&
    Number.isFinite(metrics.rectTop) &&
    Math.abs(metrics.rectTop) >= 1 &&
    Math.abs(metrics.rectTop) <= MODAL_COVER_DRIFT_MAX_PX
  ) {
    top = Math.max(0, Math.min(Math.round(top - metrics.rectTop), maxTop))
  }
  return { top, height }
}
