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

// Scroll position of an unzoomed scroll container (`document.body`) at which an element's top
// edge meets the container's top edge, derived from viewport rectangles rather than `offsetTop`.
//
// Inside a CSS-zoomed container (`.items` with `style.zoom` from `/_zoom`), `offsetTop` reports
// local unzoomed pixels relative to `.column` (which shares the zoom), whereas `document.body`'s
// `scrollTop` and `getBoundingClientRect()` are in outer viewport CSS pixels. Using rectangles
// makes scroll targets and comparisons independent of how an engine scales `offsetTop` inside a
// zoomed element.
export function elementScrollTop(elemTop: number, scrollerTop: number, scrollTop: number): number {
  if (!Number.isFinite(elemTop) || !Number.isFinite(scrollerTop) || !Number.isFinite(scrollTop)) return 0
  return scrollTop + elemTop - scrollerTop
}
