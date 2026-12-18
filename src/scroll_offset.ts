// iOS scrollTo offset (index.svelte's scrollTo): innerHeight * pinchScale - bodyHeight.
//
// Historically scrollTo multiplied innerHeight by visualViewport.scale so pinch-zoomed iOS Safari
// (where innerHeight tracked the visual viewport while body.offsetHeight kept the layout viewport)
// cancelled to 0, while an old iPhone virtual keyboard (innerHeight shrunk at scale 1) still
// shifted by the keyboard delta. On iPhone Safari / Home Screen windows with page zoom <100%
// (e.g. 85%), visualViewport.scale reports the page zoom (0.85) while innerHeight,
// visualViewport.height and body.offsetHeight are all equal (e.g. 1022), shifting every scroll
// upward (~-153 px) and stalling headerScrolled (which gates the loading overlay within 2 px).
//
// Derive pinch scale from widths instead (layoutWidth / visualViewport.width), which page zoom
// scales together and a keyboard leaves unchanged. Guard zero/missing/non-finite widths with
// ratio 1, and snap sub-pixel integer-vs-float width rounding (< 1 px, e.g. integer
// documentElement.clientWidth vs floating-point visualViewport.width at 85% zoom) to ratio 1 so
// rounding cannot eat into headerScrolled's 2 px tolerance.
export function scrollOffset(
  innerHeight: number,
  bodyHeight: number,
  layoutWidth?: number | null,
  visualViewport?: { width?: number | null; scale?: number | null } | null,
): number {
  const visualWidth = visualViewport?.width
  const validWidths =
    typeof layoutWidth == 'number' &&
    Number.isFinite(layoutWidth) &&
    layoutWidth > 0 &&
    typeof visualWidth == 'number' &&
    Number.isFinite(visualWidth) &&
    visualWidth > 0
  const scale = validWidths && Math.abs(layoutWidth - visualWidth) >= 1 ? layoutWidth / visualWidth : 1
  return innerHeight * scale - bodyHeight
}

// Strict positive CSS `<number>` or `<percentage>` for `/_zoom`, matching what CSS `zoom` applies.
// Refuses 0 / 0% (browser computes zoom 1 and dividing by 0 breaks arithmetic), negatives, trailing
// tokens (`2 3`, `1.5px`), and non-numeric words (`abc`, `Infinity`, `NaN`).
const ZOOM_RE = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(%?)$/

export function parseZoomFactor(raw: string | null | undefined): number | null {
  if (typeof raw != 'string') return null
  const trimmed = raw.trim()
  const m = ZOOM_RE.exec(trimmed)
  if (!m) return null
  const n = Number(m[1] ? trimmed.slice(0, -1) : trimmed)
  const factor = m[1] ? n / 100 : n
  return Number.isFinite(factor) && factor > 0 && Number.isFinite(1 / factor) ? factor : null
}

// Effective CSS zoom scale applied to `.items`: agrees with `getComputedStyle(items).zoom` for
// stored valid values (`0.85`, `85%`, `1.25`) and falls back to `1` for empty or invalid values.
export function zoomFactor(raw: string | null | undefined): number {
  return parseZoomFactor(raw) ?? 1
}

// Bottom padding style for `.items` (`padding-bottom`) so the header stays reachable at every zoom
// even on a 0-item or 1-item multi-column (`border-box`) page:
// - Without a zoom (`zoom == 1`): untouched (`''` on iOS -> CSS `85vh`; `${0.85 * viewHeight}px` off iOS).
// - Under a zoom where `0.85 * zoom < 1` (all `zoom < 1`, e.g. `0.85`, plus `1 < zoom < 1/0.85`):
//   scale to one full viewport height on screen (`calc(100vh / zoom)` on iOS, `${viewHeight / zoom}px`
//   off iOS) so `maxScroll >= headerTop` regardless of item count, `box-sizing`, or `min-height: 100%`.
// - Under a zoom where `0.85 * zoom >= 1` (e.g. `1.25`): keep the default `85vh` / `0.85 * viewHeight`
//   (already `>= 100%` of viewport height on screen and equal to `.column-padding`).
export function zoomedBottomPadding(zoom: number, ios: boolean, viewHeight?: number): string {
  const needsBoost = Number.isFinite(zoom) && zoom > 0 && zoom != 1 && 0.85 * zoom < 1
  if (ios) return needsBoost ? `calc(100vh / ${zoom})` : ''
  const h = typeof viewHeight == 'number' && Number.isFinite(viewHeight) && viewHeight > 0 ? viewHeight : 0
  return (needsBoost ? h / zoom : 0.85 * h) + 'px'
}
