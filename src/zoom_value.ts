// Validated zoom value for `/_zoom` and `localStorage.mindpage_zoom`, shared by the style and the
// layout: an unsigned decimal number or percentage (`1`, `0.85`, `.85`, `85%`, `85.5%`) — no sign,
// no exponent, no trailing dot, no CSS function — whose numeric factor lies in [0.25, 4] (25%-400%).
export type ZoomValue = { text: string; factor: number }

export const MIN_ZOOM_FACTOR = 0.25
export const MAX_ZOOM_FACTOR = 4

const ZOOM_VALUE_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(%?)$/

export function parseZoomValue(raw: string | null | undefined): ZoomValue | null {
  if (typeof raw != 'string') return null
  const text = raw.trim()
  const match = ZOOM_VALUE_RE.exec(text)
  if (!match) return null
  const num = Number(match[1] ? text.slice(0, -1) : text)
  const factor = match[1] ? num / 100 : num
  if (!Number.isFinite(factor) || factor < MIN_ZOOM_FACTOR || factor > MAX_ZOOM_FACTOR) return null
  return { text, factor }
}
