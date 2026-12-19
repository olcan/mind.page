// Preserve an explicitly expanded hideIndex across passive re-ranking on the same query:
// keep surviving previously opened items (skipping deletions, which already decremented
// hideIndex) and advance for bounded arrivals/promotions ahead of them without letting a
// deep demotion open the whole notebook.
export const MAX_EXPANDED_SHIFT = 10

export function preserveExpandedHideIndex(
  prevHideIndex: number, prevIds: string[], indexFromId: Map<string, number>, itemCount: number,
): number {
  const opened: number[] = []
  for (let i = 0; i < prevIds.length && opened.length < prevHideIndex; i++) {
    const nextIdx = indexFromId.get(prevIds[i])
    if (nextIdx !== undefined) opened.push(nextIdx)
  }
  opened.sort((a, b) => a - b)
  let kept = prevHideIndex
  for (let k = 0; k < opened.length; k++) {
    if (opened[k] - k <= MAX_EXPANDED_SHIFT) kept = Math.max(kept, opened[k] + 1)
  }
  return Math.min(kept, itemCount)
}
