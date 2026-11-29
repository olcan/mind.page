// The key a keydown/keyup handler should compare against.
//
// Handlers prefer `e.code`, the PHYSICAL key, so that shortcuts survive keyboard layouts and
// so that Android soft keyboards (which report `e.key` as `Unidentified`) still work. That
// preference is unsafe for one class of input: a VIRTUAL keyboard types arbitrary characters
// by temporarily remapping spare physical keycodes, starting at 9, which is Escape. Dictation
// through `wtype` therefore delivers the first character of every transcription with
// `code: 'Escape'`, the next ones as `Digit1`, `Digit2`, ..., and as a transcription uses more
// distinct characters it climbs into `Backspace`, `Tab` and `Enter`. A handler reading `code`
// first takes its Escape/Backspace/Tab/Enter branch for what is plain text: in MindBox that
// cancelled the keystroke and blurred the editor after two or three characters, losing the
// rest of the transcription (issues/Dictated Text Triggers Escape And Blurs The Editor).
//
// `e.key` tells what was sent: the CHARACTER the key produces, of any width (one code unit, `T`; a
// surrogate pair, an emoji of `length` 2; a base character with combining marks), where a real
// press of that keycode reports the key's own NAME. The test was never "one character long":
// counting code units let an emoji on the Escape keycode take the cancel branch again.
//
// A virtual keyboard sends NAMED keys the same way, and the first of them lands on Escape's keycode
// too: a paste by `wtype -M shift -k Insert` arrives with `code: 'Escape'` and `key: 'Insert'`, and
// was read as Escape, so the editor cancelled and its cancel called the paste off (the desktop's
// emoji picker; issues/Remapped Named Keys From wtype Trigger Escape In Editor). So on a guarded
// code the event's own key is believed whenever it says something else than the code does, a
// character or another key's name. Three named values say no more than "no key yet" and keep the
// code: `Dead` (a dead key composing), `Process` (an input method composing) and `Unidentified`.
//
// Only the codes a real press reports with a NAMED key value are guarded, so every shortcut that
// compares a physical code (`KeyS`, `Slash`, `Backquote`, `Space`, the layout keys) is untouched,
// and a real press of a guarded key is untouched too where its `e.key` is the code's own name.
// `NumpadEnter` with `Enter` keeps its own code as before. Any other real press whose two names
// differ is read by its key as well: a function-row key that reports a brightness or volume
// action on an `F` code, or a guarded key that the system itself has remapped to another named key.
const REMAPPED_AS_NAMED =
  /^(Escape|Enter|NumpadEnter|Tab|Backspace|Delete|Insert|Home|End|Page(Up|Down)|Arrow(Up|Down|Left|Right)|F\d+)$/
const NO_KEY_YET = /^(Dead|Process|Unidentified)$/

/**
 * The key to compare against in a keyboard handler.
 *
 * `e.code` (the physical key) as before, except when it names a key that a real press reports
 * with that same name as its `e.key` while this event's `e.key` says something else, a character
 * or another key's name: the keycode was remapped by a virtual keyboard (dictation, a paste by
 * Shift+Insert) and `e.key` is returned, so neither text nor another key is read as the key whose
 * place it came on. `Dead`, `Process` and `Unidentified` keep the code, and `NumpadEnter` with
 * `Enter` stays `NumpadEnter`. Falls back to `e.key` when `e.code` is empty (iOS pencil input,
 * Android soft keyboards), and to `''` for a missing event or key.
 */
export function eventKey(e: { code?: string; key?: string } | null | undefined): string {
  const code = e?.code || e?.key || ''
  const key = typeof e?.key === 'string' ? e.key : ''
  if (key && key !== code && REMAPPED_AS_NAMED.test(code) && !NO_KEY_YET.test(key) && !(code == 'NumpadEnter' && key == 'Enter')) return key
  return code
}
