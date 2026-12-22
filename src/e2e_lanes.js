// the e2e stack's LANES (tests/e2e/README.md): one Playwright project per lane, each served by its
// own `server.mjs` on its own port and bound to its own Firebase project id on the SHARED local
// emulators (firebase.json: `singleProjectMode: false`; the emulators apply the security rules
// to every project id), so every lane's Firestore state is its own and all lanes run at once.
// Auth is one shared namespace (the emulator routes api-key sign-ins to its default project),
// holding immutable identity fixtures only (tests/e2e/helpers.ts: adminAuth).
// must be importable from plain node esm without bundling (seed.mjs, playwright.config.ts) and
// from the browser bundle (client-globals.ts), like host.js
import { SHARED_LOCAL_HOST } from './host.js'

export const E2E_BASE_PORT = 3100
// the first lane keeps the base port and the base project id: every single-stack reference
// (serve.sh, the harness config, the server rows' own port) stays valid
export const E2E_LANES = [
  'chromium',
  'admin',
  'editor',
  'bridge',
  'renderer',
  'propagation',
  'personal',
  'editor2',
  'contract',
  'tasks',
  'lifecycle',
  'editor3',
  'editor4',
]
export function lanePort(lane) {
  const index = E2E_LANES.indexOf(lane)
  if (index < 0) throw new Error(`unknown e2e lane ${lane}`)
  return E2E_BASE_PORT + index
}
// whether a served port belongs to the e2e stack (a string or a number; '' for a default port)
export function isLanePort(port) {
  const n = Number(port)
  return Number.isInteger(n) && n >= E2E_BASE_PORT && n < E2E_BASE_PORT + E2E_LANES.length
}
// whether a served location belongs to the local e2e emulator stack (shared by client-globals.ts
// and index.svelte's fetch wrapper without importing the browser bootstrap into SSR)
export function isEmulatorLocation(hostname, port) {
  return ['localhost', '127.0.0.1', SHARED_LOCAL_HOST].includes(hostname) && isLanePort(port)
}
// the project id a lane port maps to: the base project for the first lane, `<base>-e2eN` after
// it; any non-lane port (production, the dev server) maps to the base project
export function laneProject(port, base) {
  if (!isLanePort(port)) return base
  const index = Number(port) - E2E_BASE_PORT
  return index > 0 ? `${base}-e2e${index}` : base
}

// the Firestore settings of an EMULATOR connection alone (client-globals.ts): the Firestore emulator
// can lose the initial Listen acknowledgement when WebChannel switches transports during a large
// replay (its auto-detection of long polling), and that watch then never confirms; so emulator
// connections keep streaming. every other connection keeps the SDK's default
export function emulatorFirestoreSettings(usingEmulators) {
  return usingEmulators ? { experimentalAutoDetectLongPolling: false } : {}
}

// localStorage key read ONLY when USING_EMULATORS is true (client-globals.ts) to opt in ('1') to
// Firestore's 1 MiB minimum persistentLocalCache threshold in LRU GC browser tests. `readOptIn` is
// lazy and never invoked when `usingEmulators` is false, so production never touches the key and
// always keeps the 40 MiB default.
export const EMULATOR_CACHE_SIZE_KEY = 'mindpage_e2e_cache_size_bytes'
export const MIN_EMULATOR_CACHE_SIZE_BYTES = 1024 * 1024
export function emulatorPersistentCacheOptions(usingEmulators, readOptIn) {
  if (!usingEmulators) return {}
  let raw
  try {
    raw = readOptIn()
  } catch {
    return {}
  }
  return raw === '1' ? { cacheSizeBytes: MIN_EMULATOR_CACHE_SIZE_BYTES } : {}
}

// the gate's browsers resolve loopback only (vault design mind_task_agents 9.7, the offline app
// gate): Chromium's host-resolver rule as a launch argument (not request interception, which
// disables the browser's http cache), the ip literals excluded explicitly (the rule applies to
// them too, and the emulators are 127.0.0.1) and the localhost subdomains the app navigates to
// (`shared.localhost`, the shared view). every lane's project applies it (playwright.config.ts),
// and so does the frozen-render capture the gate runs (prerender.mjs under E2E_OFFLINE); the
// explicitly live provider row overrides it at file scope (tests/e2e/admin_live.spec.ts)
export const OFFLINE_BROWSER_ARGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1',
]
