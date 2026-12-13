// narrow selected page text to a single-line plain quote safe to save straight into a live item
// without an editor (window._selection_quote in index.svelte): letters and digits of any script,
// ASCII spaces, and ordinary inline punctuation only, with full stops kept only before a space, at
// the end, or between two decimal digits. The dots in `www.example.org` and `photo.png` drop
// out. Those in `127.0.0.1` and `backup1.7z` stay as literal text. Every
// disallowed code point becomes one space (never escaped, never joined across a dropped mark),
// runs of spaces collapse, both ends trim, and the result is capped at 2,000 UTF-16 code units
// without splitting a surrogate pair.

const MAX_QUOTE_LENGTH = 2000
const KEEP_CHAR = /^[\p{L}\p{N} ,;:?!'()\-+%=]$/u
const DIGIT_CHAR = /^\p{Nd}$/u
const SPACE_RUN = /[\s\u0085\u2028\u2029]+/gu

export function plainQuote(raw: string): string {
  if (typeof raw != 'string' || !raw) return ''
  const chars = Array.from(raw.normalize('NFC').replace(SPACE_RUN, ' '))
  let out = ''
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (KEEP_CHAR.test(ch)) {
      out += ch
    } else if (
      ch === '.' &&
      (i + 1 === chars.length ||
        chars[i + 1] === ' ' ||
        (i > 0 && DIGIT_CHAR.test(chars[i - 1]) && DIGIT_CHAR.test(chars[i + 1])))
    ) {
      out += '.'
    } else {
      out += ' '
    }
  }
  out = out.replace(/ +/g, ' ').trim()
  if (out.length > MAX_QUOTE_LENGTH) {
    let end = MAX_QUOTE_LENGTH
    const last = out.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end--
    out = out.slice(0, end).trim()
  }
  return out
}
