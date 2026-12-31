// MindBox phrase terms: a term starting with `"` is a literal whose inner whitespace runs are
// encoded as `"` (excluded from literal bodies by the grammar), so space-separated term strings
// carry phrases whole and every tag, id, regex, or label check ignores them.
export function parseSearch(text: string): { terms: string[]; unquoted: string } {
  const terms: string[] = []
  const quote = /["\u201c\u201d\u201e\u00ab\u00bb]/
  const tokens = /["\u201c\u201d\u201e\u00ab\u00bb][^"\u201c\u201d\u201e\u00ab\u00bb]*["\u201c\u201d\u201e\u00ab\u00bb]?|\S+/g
  const unquoted = text.replace(tokens, token => {
    if (!quote.test(token[0])) {
      terms.push(token)
      return token
    }
    const body = token.length > 1 && quote.test(token[token.length - 1]) ? token.slice(1, -1) : token.slice(1)
    const words = body.match(/\S+/g)
    if (words) terms.push('"' + words.join('"'))
    return token.replaceAll('#', '_')
  })
  return { terms, unquoted }
}

export const termText = (term: string): string => (term[0] === '"' ? term.slice(1).replaceAll('"', ' ') : term)
