// Bounded warn/error sample (latest 20) and exact-session publish guard.
export const MAX_CONSOLE_CIPHER_CHARS = 24_000
export type ConsoleRecordLine = { time: number; level: string; item: string | null; text: string }
export type ConsoleKey = { uid: string; v1: boolean; gen: number; slot: unknown }

const cut = (s: string, n: number) => s.slice(0, n).replace(/[\p{Cc}\p{Cs}]/gu, ' ')
export const sanitizeText = (raw: string) =>
  cut(raw.slice(0, 2000).replace(/(\/\/)[^\s/?#]+@/g, '$1').replace(/(\/[^\s?#]*)[?#]\S+/g, '$1'), 200)
const sameKey = (a: ConsoleKey | null, b: ConsoleKey | null) =>
  !!a && !!b && a.uid === b.uid && a.v1 === b.v1 && a.gen === b.gen && a.slot === b.slot

export function createConsoleRecord() {
  const lines: ConsoleRecordLine[] = []
  let owner: string | null = null
  const safe = (read: () => ConsoleKey | null) => { try { return read() } catch { return null } }
  const confirm = (uid?: string | null) => { if (uid && owner && owner !== uid) { lines.length = 0; owner = null } }
  return {
    lines,
    push(time: number, level: string, item: string | null, text: string, uid?: string | null) {
      confirm(uid)
      if (!owner && uid) owner = uid
      if (lines.length >= 20) lines.shift()
      lines.push({ time, level, item: item ? cut(item, 40) : null, text: sanitizeText(text) })
    },
    async prepare(read: () => ConsoleKey | null, encrypt: (s: string) => Promise<string>) {
      const k0 = safe(read)
      if (!k0) return null
      confirm(k0.uid)
      try {
        const cipher = await encrypt(JSON.stringify(lines))
        if (cipher.length > MAX_CONSOLE_CIPHER_CHARS) return null
        return () => (sameKey(k0, safe(read)) ? cipher : null)
      } catch { return null }
    },
  }
}
