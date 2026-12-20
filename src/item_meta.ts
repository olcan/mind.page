// per-item status line above an item (opposite the time label), set through window._set_item_meta;
// `wake` marks the line of a delegated todo that waits on its clock (tinted as its row's age mark)
export type ItemMeta = { text: string; title: string; wake?: true }

export function parseItemMeta(input: unknown): Record<string, ItemMeta> | undefined {
  if (input == null) return Object.create(null)
  if (typeof input !== 'object' || Array.isArray(input)) return undefined
  const proto = Object.getPrototypeOf(input)
  if (proto !== null && proto !== Object.prototype) return undefined
  const out: Record<string, ItemMeta> = Object.create(null)
  for (const id of Object.keys(input)) {
    const raw = (input as Record<string, unknown>)[id] as Record<string, unknown> | null
    if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    if (typeof raw.text !== 'string' || !raw.text.trim()) continue
    out[id] = {
      text: raw.text.slice(0, 200),
      title: typeof raw.title === 'string' ? raw.title.slice(0, 2000) : '',
      ...(raw.wake === true ? { wake: true as const } : {}),
    }
  }
  return out
}

export function itemMetaEqual(a: Record<string, ItemMeta>, b: Record<string, ItemMeta>): boolean {
  const ak = Object.keys(a)
  if (ak.length !== Object.keys(b).length) return false
  return ak.every(k => b[k] && a[k].text === b[k].text && a[k].title === b[k].title && a[k].wake === b[k].wake)
}
