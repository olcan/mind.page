// THE UNSAVED ITEMS, BY NAME, where a reload would lose them (index.svelte: the app's own reload
// question, reloadOnRequest, and the dialog it shows after the browser's own "changes may not be
// saved" box was cancelled, onBeforeUnload; the owner, 2026-11-23: "Can the reload prompt be a
// modal that lists items?", and 2026-11-25: "let's just show the list right after cancellation of
// reload, not worth complicating it with handling all reload cases"). Kept pure so its table runs
// without a browser (tests/unit/unsaved_list.spec.ts).
//
// An item's name is its label where it has one of its own, else the first words of its text with
// the reference that finds it. Both are text
// of the account (the owner's own, or text that came in from elsewhere) and go into the app's
// dialog, which reads its content as Markdown and then makes links of addresses (Modal.svelte):
// here a name is shown as its characters and as nothing else. The list is ONE line of markup (a
// block of markup that Markdown leaves alone up to its first empty line), every name escaped and
// kept on one line, the colon of an address written as an entity so that no link is made of it.

// what would be lost of an item: text typed into its open editor (`editing`), a save that is not
// finished (`saving`), a text that differs from the saved one with neither (`unsaved`), a pending
// owner delete held until local persistence or settlement (`deleting`), a queued agent command held
// through preparation and local persistence (`commanding`), a pending mirror push held through
// `window._hold_reload` (`pushing`), or owed hidden app state whose save is unconfirmed (`hidden`)
export type UnsavedState = 'editing' | 'saving' | 'unsaved' | 'deleting' | 'commanding' | 'pushing' | 'hidden'
export type UnsavedEntry = { name: string; state: UnsavedState; body?: string }

export const UNSAVED_NAME_MAX = 60 // characters of an item's first line that stand for its name
export const UNSAVED_LIST_MAX = 12 // items listed by name; the rest are counted
export const HIDDEN_UNSAVED_NAME = 'Hidden app state'
export const HIDDEN_UNSAVED_ENTRY: Readonly<UnsavedEntry> = Object.freeze({
  name: HIDDEN_UNSAVED_NAME,
  state: 'hidden',
})

const STATE_WORDS: Record<UnsavedState, string> = {
  editing: 'being edited',
  saving: 'being saved',
  unsaved: 'not saved',
  deleting: 'being deleted',
  commanding: 'being sent',
  pushing: 'not pushed yet',
  hidden: 'save unconfirmed',
}
const ZWSP = String.fromCharCode(0x200b) // the editor adds these to long addresses (src/zwsp.ts)

// an item's name for the list. `label`: the item's label where it is the item's OWN (no other
// item has it): that names it. Any other item, one without a label or with a label it shares (a
// log's entries all carry the log's), is named by the first line of its text that has words, cut
// at UNSAVED_NAME_MAX code points (a pair of surrogates is never split), and `ref` after it where
// one is given: the reference by which the app selects such an item (`id:` and its id, the
// route's selectName), which tells two of them apart and finds the item when typed into the box
export function unsavedName(label: string | null | undefined, text: string | null | undefined, ref: string | null | undefined = ''): string {
  const words = (s: string | null | undefined) => String(s ?? '').split(ZWSP).join('').replace(/\s+/g, ' ').trim()
  const named = words(label)
  if (named) return named
  let line = ''
  for (const raw of String(text ?? '').split('\n')) if ((line = words(raw))) break
  const chars = Array.from(line)
  const shown = !line ? 'an empty item' : chars.length > UNSAVED_NAME_MAX ? chars.slice(0, UNSAVED_NAME_MAX).join('').trimEnd() + '…' : line
  const by = words(ref)
  return by ? `${shown} (${by})` : shown
}

// a text as its characters, on one line, with no address that a link can be made of
export function unsavedText(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[&<>"'`]/g, c => `&#${c.charCodeAt(0)};`)
    .replace(/:\/\//g, '&#58;//')
}

// the list, as one line of markup: at most `max` items by name, each with what would be lost of
// it, then the count of the rest. Any owed hidden app state appears once as its fixed group row,
// even when named rows reach the cap, and never exposes store names, keys, or contents.
export function unsavedListHtml(entries: UnsavedEntry[], max = UNSAVED_LIST_MAX): string {
  const hasHidden = entries.some(e => e.state == 'hidden')
  const rest = hasHidden ? entries.filter(e => e.state != 'hidden') : entries
  const shown = rest.slice(0, max)
  const render = (e: UnsavedEntry) =>
    `<li><span class="name">${unsavedText(e.name)}</span> <span class="state" style="opacity:0.6">(${STATE_WORDS[e.state] ?? STATE_WORDS.unsaved})</span></li>`
  const rows = shown.map(render).join('')
  const more =
    rest.length > shown.length
      ? `<li class="more" style="list-style:none;opacity:0.6">and ${rest.length - shown.length} more</li>`
      : ''
  const hiddenRow = hasHidden ? render(HIDDEN_UNSAVED_ENTRY) : ''
  return `<ul class="unsaved-items" style="text-align:left;margin:10px 0 0 0;padding-left:22px;max-height:40vh;overflow-y:auto">${hiddenRow}${rows}${more}</ul>`
}

// the app's own reload question, with the list under it
export function reloadQuestion(entries: UnsavedEntry[]): string {
  if (entries.some(e => e.state == 'hidden')) {
    const head = entries.every(e => e.state == 'hidden')
      ? 'Reload with hidden app state unconfirmed?'
      : entries.every(e => e.state == 'hidden' || e.state == 'commanding' || e.state == 'deleting' || e.state == 'pushing')
        ? 'Reload with work pending?'
        : 'Reload and discard unsaved changes?'
    return `${head}\n\n${unsavedListHtml(entries)}`
  }
  if (entries.some(e => e.state == 'commanding')) {
    const head = entries.every(e => e.state == 'commanding')
      ? `Reload with ${entries.length == 1 ? 'one command' : `${entries.length} commands`} pending?`
      : entries.every(e => e.state == 'commanding' || e.state == 'deleting' || e.state == 'pushing')
        ? 'Reload with work pending?'
        : 'Reload and discard unsaved changes?'
    return `${head}\n\n${unsavedListHtml(entries)}`
  }
  if (entries.some(e => e.state == 'deleting') && entries.every(e => e.state == 'deleting' || e.state == 'pushing')) {
    const head = entries.every(e => e.state == 'deleting')
      ? `Reload with ${entries.length == 1 ? 'one delete' : `${entries.length} deletes`} pending?`
      : `Reload with ${entries.length} items pending?`
    return `${head}\n\n${unsavedListHtml(entries)}`
  }
  const pushingOnly = entries.length > 0 && entries.every(e => e.state == 'pushing')
  const head = pushingOnly
    ? `Reload with ${entries.length == 1 ? 'one push' : `${entries.length} pushes`} pending?`
    : 'Reload and discard unsaved changes?'
  return `${head}\n\n${unsavedListHtml(entries)}`
}

// what the app shows on a page that was kept after the browser's own box: the items the box was
// about, as they were when it was asked for (one of them may have been saved since)
export function unsavedNotice(entries: UnsavedEntry[]): string {
  if (entries.some(e => e.state == 'hidden')) {
    const head = entries.every(e => e.state == 'hidden')
      ? 'When the page was about to go, hidden app state was not confirmed saved:'
      : 'When the page was about to go, there was pending work:'
    return `${head}\n\n${unsavedListHtml(entries)}`
  }
  if (entries.some(e => e.state == 'commanding')) {
    const head = entries.every(e => e.state == 'commanding')
      ? `When the page was about to go, ${entries.length == 1 ? 'one command was' : `${entries.length} commands were`} pending:`
      : 'When the page was about to go, there was pending work:'
    return `${head}\n\n${unsavedListHtml(entries)}`
  }
  if (entries.some(e => e.state == 'deleting')) {
    const head = entries.every(e => e.state == 'deleting')
      ? `When the page was about to go, ${entries.length == 1 ? 'one delete was' : `${entries.length} deletes were`} pending:`
      : `When the page was about to go, ${entries.length} items had pending work:`
    return `${head}\n\n${unsavedListHtml(entries)}`
  }
  const pushingOnly = entries.length > 0 && entries.every(e => e.state == 'pushing')
  const hasPushing = entries.some(e => e.state == 'pushing')
  const head = pushingOnly
    ? `When the page was about to go, ${entries.length == 1 ? 'one push was' : `${entries.length} pushes were`} pending:`
    : hasPushing
      ? `When the page was about to go, ${entries.length} items had unsaved changes or pending pushes:`
      : `When the page was about to go, ${entries.length == 1 ? 'one item' : `${entries.length} items`} had unsaved changes:`
  return `${head}\n\n${unsavedListHtml(entries)}`
}

// whether an item holds live sharing or editability changes that have not been acknowledged in
// `savedAttr` yet (before `_update_attr_async`'s timer, during unconfirmed 250 ms polling, or after
// mirroring while an editor stays open). `readonly` pages never persist; on a writable `fixed`
// shared page only the displayed `editable` flag is forced true, so staged `attr.editable` is
// compared unless an explicit `_update_attr_async.editable` setter task is pending.
export function hasChangedAttrs(
  item: {
    editable?: boolean
    shared?: unknown
    attr?: { editable?: boolean; shared?: unknown } | null
    savedAttr?: { editable?: boolean; shared?: unknown } | null
    tasks?: Record<string, unknown>
  },
  opts: { readonly: boolean; fixed: boolean; equal: (a: unknown, b: unknown) => boolean }
): boolean {
  if (opts.readonly) return false
  const editable = opts.fixed && !item.tasks?.['_update_attr_async.editable'] ? item.attr?.editable : item.editable
  return (
    (editable ?? true) !== (item.savedAttr?.editable ?? true) ||
    !opts.equal(item.shared ?? null, item.savedAttr?.shared ?? null)
  )
}

// whether local write intent still owes an item-document write (rather than only the trailing
// `history` `addDoc` after `onSaveDone` acknowledged the latest `saveSeq`)
export function hasPendingItemWrite(
  item: { saveTask?: unknown; saveSeq?: number; ackedSaveSeq?: number | null },
  localIntent: boolean
): boolean {
  return localIntent && !(item.saveTask && item.ackedSaveSeq != null && item.ackedSaveSeq === item.saveSeq)
}

// whether staged `attr` needs a save on editor cancel/close: differs from `savedAttr` OR from an
// already-snapshotted in-flight write in `unackedWrites` (e.g. unsharing while an earlier share
// write has not acknowledged yet, where `attr` matches the pre-share `savedAttr`)
export function hasUnsavedAttr(
  attr: unknown,
  savedAttr: unknown,
  unackedWrites: Array<{ attr?: unknown }> | null | undefined,
  equal: (a: unknown, b: unknown) => boolean
): boolean {
  return !equal(attr, savedAttr) || !!unackedWrites?.some(w => !equal(attr, w.attr))
}

const stripZwsp = (s: string | null | undefined) => String(s ?? '').split(ZWSP).join('')
const EXCLUDED_TOP_BOX_CMD = /^\/_(?:proxy_secret(?:\s|$)|(?:install|update)\b)/i

export type TopBoxCopyState = 'empty' | 'excluded' | 'copyable'

// classifies the top box for recovery copy: skips commands whose arguments can hold secrets
// (`/_proxy_secret`, `/_install`, `/_update`) while keeping ordinary drafts, searches and commands
export function topBoxCopyState(topBox: string | null | undefined): TopBoxCopyState {
  const raw = String(topBox ?? '').trim()
  const trimmed = stripZwsp(raw).trim()
  if (!trimmed) return 'empty'
  return EXCLUDED_TOP_BOX_CMD.test(trimmed) || EXCLUDED_TOP_BOX_CMD.test(raw) ? 'excluded' : 'copyable'
}

// formats what a reload would lose into one plain-text bundle for the recovery notice's
// "Copy unsaved" action: each entry carrying a raw `body` (editor ZWSPs stripped, body
// whitespace preserved, including entries past UNSAVED_LIST_MAX) under a line naming it,
// in list order, followed by an eligible top-box draft
export function unsavedCopyText(entries: readonly UnsavedEntry[], topBox: string | null | undefined = ''): string {
  const parts: string[] = []
  for (const entry of entries) {
    if (entry.body == null) continue
    const body = stripZwsp(entry.body)
    const heading = stripZwsp(entry.name).replace(/\s+/g, ' ').trim() || unsavedName('', body)
    parts.push(body ? `=== ${heading} ===\n${body}` : `=== ${heading} ===`)
  }
  if (topBoxCopyState(topBox) === 'copyable') {
    parts.push(`=== top box ===\n${stripZwsp(topBox)}`)
  }
  return parts.join('\n\n')
}
