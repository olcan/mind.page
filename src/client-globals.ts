// window globals expected by index.svelte and by items (the app's original client.ts minus
// sapper.start, which kit replaces); loaded only in the browser, before the page component
// instantiates, via the dynamic import in src/routes/[[scope=pwa]]/+page.js

// import/expose lodash as window._
import _ from 'lodash' // ~72K
window['_'] = _

// import/expose firebase on window
import { firebaseConfig } from '../firebase-config.js' // ~0
import { isSharedOrigin } from './host.js'
import { readNativeAuthHandler, resolveSignInConfig } from './signin_trial'
import { initializeApp, onLog } from 'firebase/app' // ~10K
import {
  EMULATOR_CACHE_SIZE_KEY,
  emulatorFirestoreSettings,
  emulatorPersistentCacheOptions,
  isEmulatorLocation,
  laneProject,
} from './e2e_lanes.js'
// the e2e stack (tests/e2e): served on one of its lane ports on a local host, the app connects to
// the local emulators (below) and binds to the lane's own project id (src/e2e_lanes.js), so
// concurrent lanes keep their Firestore state apart (auth is one shared namespace of immutable
// identity fixtures); never in production (no lane port there)
const USING_EMULATORS = isEmulatorLocation(location.hostname, location.port)
const HAS_NATIVE_SIGNIN = readNativeAuthHandler(window, new URL(location.href).searchParams.has('shared')) !== null
const signInConfig = resolveSignInConfig(new URL(location.href), firebaseConfig.authDomain, USING_EMULATORS)
const firebase = initializeApp({
  ...firebaseConfig,
  authDomain: signInConfig.authDomain,
  ...(USING_EMULATORS ? { projectId: laneProject(location.port, firebaseConfig.projectId) } : {}),
})
firebase['signInConfig'] = signInConfig // resolved once before initializeApp; reused on Sign In tap
firebase['onLog'] = onLog // for use in index.svelte
window['firebase'] = firebase

// cache firestore data in IndexedDB (default is memory only): first snapshot comes from cache on
// reload (then reconciled w/ server as remote changes, see onSnapshot in index.svelte), offline
// writes survive reloads, and listeners resume from last state instead of re-reading every doc;
// multi-tab manager is required since several tabs (e.g. /0/../9/ scopes) can be open at once;
// must be called before getFirestore(firebase) (which then returns this instance); if IndexedDB
// is unavailable (e.g. private mode) the sdk logs a warning and falls back to memory cache
import { initializeFirestore, memoryLocalCache, persistentLocalCache, persistentMultipleTabManager } from 'firebase/firestore'
// BOTH isolated shared-page hosts use a MEMORY cache: every owner's page runs on that one origin,
// so anything persisted there is readable by the next owner's code. firestore caches every
// document a client reads, so a shared page's query would populate IndexedDB like any other, and
// IndexedDB is the one store the startup scrub in +page.js does not clear. shared pages are
// read-only anyway, so the offline benefit is small.
// SHARED_LOCAL_HOST belongs here for the same reason it is absent from LOCAL_REQUEST_HOSTS: it is
// the local counterpart, and every rule naming one has to name the other
// The Firestore emulator can lose the initial Listen acknowledgement when WebChannel switches
// transports during a large replay. Keep streaming on emulator connections (emulatorFirestoreSettings)
// Emulator-only persistentLocalCache cacheSizeBytes override (for LRU GC browser regressions):
// gated strictly on USING_EMULATORS (never read or applied in production, matching
// signInWithCustomToken and emulatorFirestoreSettings).
const emulatorCacheOptions = emulatorPersistentCacheOptions(USING_EMULATORS, () =>
  localStorage.getItem(EMULATOR_CACHE_SIZE_KEY)
)
// Private, version-specific observation of the pinned @firebase/firestore@4.17.1 default queue
// (`db._queue.jc`, dist/common-DgYLOK_k.esm.js:27518-27523, 27581): keep the initialized default
// instance at setup so `index.svelte` can arm its one-shot failure-name reader without calling
// `getFirestore` inside `firebase.onLog`.
firebase['defaultFirestore'] = initializeFirestore(firebase, {
  localCache: isSharedOrigin(location.hostname)
    ? memoryLocalCache()
    : persistentLocalCache({ tabManager: persistentMultipleTabManager(), ...emulatorCacheOptions }),
  ...emulatorFirestoreSettings(USING_EMULATORS),
})

// connect to local firebase emulators (see firebase.json) when served on one of the ports dedicated
// to the e2e test stack (see tests/e2e and USING_EMULATORS above): each lane port is its own origin
// with its own storage, cache and sign-in state; must precede any auth/firestore use.
// SHARED_LOCAL_HOST is the isolated origin foreign shared pages move to locally: a separate origin
// for storage and sign-in, but the same e2e backend, so it connects too
import { connectAuthEmulator } from 'firebase/auth'
import { connectFirestoreEmulator } from 'firebase/firestore'
if (USING_EMULATORS) {
  connectAuthEmulator(getAuth(firebase), 'http://127.0.0.1:9099', { disableWarnings: true })
  connectFirestoreEmulator(getFirestore(firebase), '127.0.0.1', 8080)
  console.warn(`using local firebase emulators (served on port ${location.port}, project ${firebase.options.projectId})`)
}

// import/expose firebase/auth on window
import {
  getAuth,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  signInWithCredential,
  signInWithCustomToken,
  getRedirectResult,
  setPersistence,
  browserLocalPersistence,
} from 'firebase/auth'
Object.assign((firebase['auth'] = {}), {
  getAuth,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  // signInWithCredential is exposed ONLY inside the native shell capability boundary
  // (exact root URL + callable window.webkit.messageHandlers.mindPageAuthV1.postMessage)
  ...(HAS_NATIVE_SIGNIN ? { signInWithCredential } : {}),
  // signInWithCustomToken bypasses the authorized-domains check that gates the OAuth flows, so
  // it is exposed ONLY on the emulator origin the e2e stack runs on: it has no production use,
  // and shipping it left a sign-in path that domain authorization does not cover
  ...(USING_EMULATORS ? { signInWithCustomToken } : {}),
  getRedirectResult,
  setPersistence,
  browserLocalPersistence,
}) // ~115K

// import/expose firebase/firestore on window
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  getDocsFromServer,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  runTransaction,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  serverTimestamp,
  onSnapshot,
  onSnapshotsInSync,
  waitForPendingWrites,
  terminate,
  clearIndexedDbPersistence,
  setLogLevel, // the SDK's own log level: setLogLevel('debug') shows its lease and stream decisions (a tethered Web Inspector on a phone)
} from 'firebase/firestore' // ~262K
Object.assign((firebase['firestore'] = {}), {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  getDocsFromServer,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  runTransaction, // available to item code; the app itself uses ordinary queued writes
  query,
  where,
  orderBy,
  limit,
  startAfter,
  serverTimestamp,
  onSnapshot,
  onSnapshotsInSync,
  waitForPendingWrites,
  terminate,
  clearIndexedDbPersistence,
  setLogLevel,
})

// import/expose firebase/storage on window
import {
  getStorage,
  ref,
  getMetadata,
  getDownloadURL,
  deleteObject,
  uploadBytes,
  getBytes,
  getBlob,
} from 'firebase/storage'
Object.assign((firebase['storage'] = {}), {
  getStorage,
  ref,
  getMetadata,
  getDownloadURL,
  deleteObject,
  uploadBytes,
  getBytes,
  getBlob,
}) // ~35K

// import/expose Octokit as window.Octokit
import { Octokit } from '@octokit/rest' // ~50K
window['Octokit'] = Octokit

// import/expose {mM}arked as window.Marked
// also import/expose extensions marked-highlight and marked-extended-tables
import { marked, Marked } from 'marked' // ~36K
import { markedHighlight } from 'marked-highlight'
// vendored: the package is unmaintained with peer marked <16 (see src/vendor)
import markedExtendedTables from './vendor/marked-extended-tables.js' // ~3K
import { wikiLinkExtension } from './wiki_links.js'
window['Marked'] = Marked // for local instance, see https://marked.js.org/using_advanced#instance
window['markedHighlight'] = markedHighlight
window['markedExtendedTables'] = markedExtendedTables
marked.use(markedExtendedTables())
// wiki links (src/wiki_links.ts): item code that parses markdown through the global instance
// gets the links under the account's setting, which the getter reads at parse time (inert
// without one)
marked.use({
  extensions: [
    wikiLinkExtension(() => window['_wiki_links'] ?? null, {
      getPolicy: () => window['_wiki_link_policy'] ?? null,
    }),
  ],
})
window['marked'] = marked // global instance w/ extended tables and wiki links enabled

// import/expose jupyter services under window.jupyter
import { KernelManager, SessionManager, ServerConnection } from '@jupyterlab/services' // ~250K
window['jupyter'] = { KernelManager, SessionManager, ServerConnection }

// expose UAParser: vendored v1.0.41 (MIT) since v2 relicensed to AGPL; the umd module assigns
// window.UAParser itself when imported for side effects
import './vendor/ua-parser.js' // ~16K

// comment this out to see "unhydrated app" (https://stackoverflow.com/a/58645471)
window['_client_start_time'] = Math.round(performance.now())
