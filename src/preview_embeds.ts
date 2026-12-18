// local-repo preview embed resolution and single-entry repo-watch guard (extracted from
// index.svelte so concurrent /_install + fetchPreview interleavings are table-tested in
// tests/unit/preview_embeds.spec.ts)

export type EmbedEntry = {
  path: string
  sha: string | null
  body?: string
}

const EMBED_BLOCK_RE = /((?:^|\n) *)```(\S+):(\S+?)\n(.*?)\n```/gs

export function resolveEmbedPath(path: string, attrPath: string): string {
  if (path.startsWith('/') || !attrPath.includes('/', 1)) return path
  return attrPath.substr(0, attrPath.lastIndexOf('/')) + '/' + path
}

// Guards local-repo watching across the async initial preview sweep: marks `repo` as watched
// BEFORE awaiting `runInitial` so concurrent callers (e.g. recursive /_install dependency
// installs) do not launch parallel preview sweeps or duplicate `_watchLocalRepo` poll loops.
// Rolls back on an unexpected throw so the repo is not stranded unwatched.
export async function watchRepoOnce(
  watching: Set<string>,
  repo: string,
  runInitial: () => Promise<void>,
  startPolling: () => void
): Promise<boolean> {
  if (watching.has(repo)) return false
  watching.add(repo)
  try {
    await runInitial()
  } catch (e) {
    watching.delete(repo)
    throw e
  }
  startPolling()
  return true
}

// Fetches and substitutes embed blocks for a local preview without mutating `attr.embeds` across
// awaits: builds the next embeds list locally and returns it for the caller to commit synchronously
// once all awaits succeed. Concurrent calls over the same `attr` (or a failed embed fetch midway)
// therefore never leave `attr.embeds` null or partial.
export async function resolvePreviewEmbeds(
  text: string,
  attr: { path: string; embeds?: EmbedEntry[] | null },
  fetchEmbed: (path: string) => Promise<string>
): Promise<{ text: string; embeds: EmbedEntry[] | null }> {
  const embedPaths: string[] = []
  for (const [, , , sfx] of text.matchAll(EMBED_BLOCK_RE)) {
    if (sfx.includes('.')) embedPaths.push(resolveEmbedPath(sfx, attr.path))
  }

  const prevEmbeds = attr.embeds
  const nextEmbeds: EmbedEntry[] = []
  const embedText: Record<string, string> = {}
  const seen = new Set<string>()
  for (const path of embedPaths) {
    if (seen.has(path)) continue
    seen.add(path)
    try {
      embedText[path] = await fetchEmbed(path)
      const sha = prevEmbeds?.find(e => e.path == path)?.sha ?? null
      nextEmbeds.push({ path, sha })
    } catch (e) {
      throw new Error(`failed to embed '${path}': ${e}`)
    }
  }

  const replaced = text.replace(EMBED_BLOCK_RE, (m, mpfx, pfx, sfx, body) => {
    if (!sfx.includes('.')) return m
    const path = resolveEmbedPath(sfx, attr.path)
    // store original body in nextEmbeds (only last body retained for repeated paths)
    const entry = nextEmbeds.find(e => e.path == path)
    if (entry) entry.body = body
    return mpfx + '```' + pfx + ':' + sfx + '\n' + embedText[path] + '\n```'
  })

  return { text: replaced, embeds: nextEmbeds.length ? nextEmbeds : null }
}
