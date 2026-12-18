// pure helpers for tests/e2e/lifecycle.spec.ts's dead-client row, kept in their own module so
// standalone checks can exercise the exact filter and timeout rules outside Playwright

const EMULATOR_400_TEXT = 'Failed to load resource: the server responded with a status of 400 (Bad Request)'
const EMULATOR_LISTEN_PATH = '/google.firestore.v1.Firestore/Listen/channel'
const EMULATOR_WRITE_PATH = '/google.firestore.v1.Firestore/Write/channel'
const EMULATOR_CHANNEL_PATHS = new Set([EMULATOR_LISTEN_PATH, EMULATOR_WRITE_PATH])

export type ConsoleErrorLike = {
  text: string
  location: { url: string; lineNumber: number; columnNumber: number }
  argsCount: number
}

function emulator400Url(
  msg: ConsoleErrorLike,
  { emulatorHost, projectId }: { emulatorHost: string; projectId: string }
): URL | null {
  if (!emulatorHost || !projectId) return null
  if (msg.text !== EMULATOR_400_TEXT) return null
  if (msg.argsCount !== 0) return null
  if (msg.location.lineNumber !== 0 || msg.location.columnNumber !== 0) return null
  let url: URL
  try {
    url = new URL(msg.location.url)
  } catch {
    return null
  }
  const databases = url.searchParams.getAll('database')
  if (
    url.protocol !== 'http:' ||
    url.host !== emulatorHost ||
    databases.length !== 1 ||
    databases[0] !== `projects/${projectId}/databases/(default)`
  ) {
    return null
  }
  return url
}

// Chromium's exact network-resource 400 diagnostic on the BACKCHANNEL (the long-poll GET, `RID=rpc`)
// of the configured Firestore emulator's Listen or Write WebChannel for this lane's database.
// Browser resource diagnostics carry no JS console arguments and report line 0, column 0 at the
// failed request URL; any app/SDK console.error, any pageerror, any other status, any resource
// error on another host, path, or database, and a 400 on a FORWARD request of either channel (a
// numbered `RID`: an outgoing write the client tried to send) still fail
export function isEmulatorChannel400(
  msg: ConsoleErrorLike,
  opts: { emulatorHost: string; projectId: string }
): boolean {
  const url = emulator400Url(msg, opts)
  if (!url) return false
  const rids = url.searchParams.getAll('RID')
  return EMULATOR_CHANNEL_PATHS.has(url.pathname) && rids.length === 1 && rids[0] === 'rpc'
}

// Chromium's exact network-resource 400 diagnostic on a closing Write WebChannel request
// (`TYPE=terminate`, numeric `RID`, nonempty `SID`) for this lane's database on the configured
// Firestore emulator. Ordinary numbered forward writes (without `TYPE=terminate`), Listen
// terminates, other lanes' databases, app/SDK console errors, and all pageerrors still fail
export function isEmulatorWriteTerminate400(
  msg: ConsoleErrorLike,
  opts: { emulatorHost: string; projectId: string }
): boolean {
  const url = emulator400Url(msg, opts)
  if (!url || url.pathname !== EMULATOR_WRITE_PATH) return false
  const types = url.searchParams.getAll('TYPE')
  const rids = url.searchParams.getAll('RID')
  const sids = url.searchParams.getAll('SID')
  return (
    types.length === 1 &&
    types[0] === 'terminate' &&
    rids.length === 1 &&
    /^\d+$/.test(rids[0]!) &&
    sids.length === 1 &&
    sids[0]!.trim().length > 0
  )
}

// extend a finite configured timeout by the derived wait so all other work keeps its original
// budget; leave an unlimited timeout (0) unlimited
export function timeoutWithWait(configuredMs: number, waitMs: number): number {
  return configuredMs > 0 ? configuredMs + waitMs : configuredMs
}
