// numeric pwa scope prefixes with an optional display-mode letter, e.g. /2f/ (see src/server/app.mjs)
export function match(param) {
  return /^\d[fsmbt]?$|^[fsmbt]$/.test(param)
}
