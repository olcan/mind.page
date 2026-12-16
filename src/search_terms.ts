// MindBox phrase terms: a term starting with `"` is a literal whose inner whitespace runs are
// encoded as `"` (excluded from literal bodies by the grammar), so space-separated term strings
// carry phrases whole and every tag, id, regex, or label check ignores them.
export function parseSearch(text: string): { terms: string[]; unquoted: string } {
  const terms: string[] = []
  const unquoted = text.replace(/"[^"]*"?|\S+/g, token => {
    if (token[0] !== '"') {
      terms.push(token)
      return token
    }
    const body = token.endsWith('"') && token.length > 1 ? token.slice(1, -1) : token.slice(1)
    const words = body.match(/\S+/g)
    if (words) terms.push('"' + words.join('"'))
    return token.replaceAll('#', '_')
  })
  return { terms, unquoted }
}

export const termText = (term: string): string => (term[0] === '"' ? term.slice(1).replaceAll('"', ' ') : term)
