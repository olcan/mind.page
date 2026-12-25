# e2e tests

Browser tests that run the production build against local Firebase emulators, never prod.

## Setup (once)

- JDK 11+ for the Firestore emulator, e.g. `brew install openjdk` (keg-only; `run.sh` adds it to `PATH`).
- `npm install` (installs `@playwright/test` and `@firebase/rules-unit-testing`), then
  `npx playwright install chromium`.

## Running

```sh
npm run build        # production build served by the tests (vite build)
npm run test:e2e     # = tests/e2e/run.sh: build + emulators + seed + node server.mjs + playwright
npm run test:e2e:update   # re-create snapshots after an intentional rendering change
npx playwright show-report   # inspect failures (html report, traces retained on failure)
npm run test:e2e:serve       # serve the seeded stack interactively, see below
```

To see items rendered: `npm run test:e2e:serve` brings up the emulators, seeds them, and serves the
production build until Ctrl-C; open <http://localhost:3100/> in a browser to browse the seeded
anonymous account. That server is for LOOKING, not for running the suite against: the tests do not
reuse it (`reuseExistingServer: false`, after a stale bundle once passed a whole round), and a
second shell is outside the emulator environment anyway. To iterate, use `run.sh` with the build
skipped: `SKIP_BUILD=1 tests/e2e/run.sh tests/e2e/personal.spec.ts`. It is useful ONLY for edits
that cannot reach the bundle — test files, helpers, playwright config — and is never the gate: it
serves whatever `build/` already holds, so any `src/` change is invisible to it. Three consecutive
"the fix does not work" conclusions once came from a stale bundle.

`run.sh` runs everything under `firebase emulators:exec --only auth,firestore`, so the emulators
start fresh and shut down after the run. The production build (`build/`, served by `server.mjs`)
and the dev server (`npm run dev`) are independent and can run concurrently.

## How it works

- `seed.mjs` writes `fixtures/anonymous_items.json` (the anonymous account, copied from the vault's
  `external/mindbox.io/items.json` as fetched by `fetch_mind_page.py`) into the Firestore emulator.
- LANES (`src/e2e_lanes.js`): every browser project is a lane with its own server port
  (3100, 3101, ... in `E2E_LANES` order) and its own Firebase project id on the shared emulators
  (`olcanswiki` for the first lane, `olcanswiki-e2eN` after it; the emulators apply the security
  rules to every project id, `firebase.json` has `singleProjectMode: false`). `seed.mjs` seeds the
  anonymous account into every lane's project, so no lane ever sees another's mutations and all
  lanes run at once. `helpers.ts` binds the Firestore admin app and the REST urls to the running
  test's lane (`lanePort()`, `laneProjectId()`, from the project's `baseURL`); tokens and identities
  come from the shared Auth namespace (`adminAuth()`, see below).
- The app connects to the emulators whenever it is served on localhost on one of the lane ports
  (`client-globals.ts`, `isLanePort`) and binds to that lane's project id: each port is a separate
  origin from the dev server, so storage, the Firestore cache and sign-in state never mix, and no
  flag is needed. The server (`$lib/server/content.js`) derives its project id from `PORT` the same
  way; anywhere else (production, the dev server) the base project applies.
- `playwright.config.ts` serves one `node server.mjs` per lane on its port with `NO_HTTPS=1` (no
  443 listener, so the tests can run while `npm run dev` is up, given a production build),
  `CONTENT_CACHE_MS=100` (the production 60s crawler-content ttl would otherwise make one test poll
  through a cache whose age depends on what ran before it) and with `FIREBASE_CONFIG` removed from
  the environment (set by `emulators:exec`, it would make the server skip listening).

## Tests

Tests run as fourteen projects (see `playwright.config.ts`): `unit` (no browser) and thirteen browser
LANES — `chromium` (the shared-fixture baseline lane, including `server` and
`render`: not read-only, its server tests mutate anonymous and prerender state its render tests
inspect, which is why it stays serial inside), `admin` (with `tasks2.spec.ts`), `editor`, `bridge`,
`renderer` (with `scroller_trial.spec.ts` and `toolbar_look.spec.ts`), `propagation`, `personal`
(with `layout.spec.ts`), `editor2`, `contract` (with `tasks3.spec.ts`), `tasks` (`tasks.spec.ts`),
`lifecycle`, `editor3` (with `talker.spec.ts`) and `editor4` — each capped to one worker,
all running at once (one worker per project). Lanes no longer depend on each other: each has its
own project id and its own copy of the seed, so there is no chain and nothing for `--no-deps` to
skip; naming one spec runs only its rows (every lane's server still starts and every lane's
project is still seeded, a few seconds of the run). Auth is ONE shared namespace across the
lanes: the client sdk signs in through the api-key endpoint, which the auth emulator routes to its
default project whatever project id the app was created with, so identities (uids, display
names) are immutable fixtures created in the base project; everything a lane mutates lives in its
own Firestore project (`helpers.ts`: `adminAuth()` vs `admin()`/`firestore()`).

- `server.spec.ts` - `server.mjs` over http (no browser): the ssr shell and the session fields it
  embeds (`client_ip` honors the proxy-forwarded address), the numbered pwa scopes and their
  manifests, host-dependent icons and titles, `/server_id`, `/user/<uid>`, the webhook endpoints
  (stored documents checked through firebase-admin), the cors proxy against a local backend, and the
  localhost-only dev routes. The server-side item preload is disabled in `server.ts` and items were
  never rendered server-side, so the ssr contract is the shell plus these fields; two `fixme` cases
  pin the crawlability target (public and shared pages readable without javascript).
- `rules.spec.ts` - `firestore.rules` via `@firebase/rules-unit-testing` (no browser): anonymous and
  shared reads, owner-only writes, admin writes to anonymous items, blocked users. These run against
  their own emulator project (`rules-test`) so their documents stay invisible to the app.
- `render.spec.ts` - loads the anonymous account as a read-only visitor (120 of 121 items; the
  welcome template is dropped from read-only views) and renders every item through the app's
  `_render_item`, comparing normalized html against `__snapshots__/render.spec.ts/<id>.html`.
  Normalization drops volatile attributes (MathJax ids and counters, element cache timestamps, c3
  clip-path ids, empty styles) and puts one tag per line for readable diffs; `DYNAMIC_ITEMS` lists
  items that are only checked to render (e.g. the live clock widget). Capture waits for each item's
  html to settle, since charts draw after the render promise resolves.

- `admin.spec.ts` - signs in with a custom token as the admin uid (`helpers.ts`; the user record
  needs a display name or the app's sign-in handler throws before entering admin mode) and loads
  `?user=anonymous`, which puts the app in the admin-acting-as-anonymous mode it uses on mindbox.io:
  write access to the anonymous account, no encryption. It then installs the `mind.items` items that
  define `_test_*` functions, runs `/test` and asserts every test passed, and checks that an item
  created by the admin syncs to a read-only visitor in a second browser context, and likewise its
  deletion.
- `editor.spec.ts` - the editor driven like a user, as admin on the anonymous account: typing in the
  mindbox and creating with shift+enter, search (debounced, ranked after the pinned items, the tag
  in the url hash), escape and shift+backspace, clicking a tag and going back, editing an item in
  place (click, shift+enter to save, escape with a discard prompt), an edit surviving a layout that
  moves the item to another column (its text, selection and focus), and `/_undelete`. The mindbox
  textarea is hidden behind a backdrop until focused, so tests click the backdrop. The suite runs on
  four lanes: `editor2.spec.ts` holds its self-contained long rows (2026-09-07), and its later rows
  went on 2026-11-21, in their order, to `editor3.spec.ts` (Down with two modifiers, the reload rows,
  the stop rows) and `editor4.spec.ts` (the width row to the end: what a reload and a re-ranking add
  to the history among them), so that no editor lane sets the gate's length. Each of those two starts
  with a row that creates the items of the navigation row that its rows name (`#e2e_source`,
  `#e2e_target`, `#e2e_target/sub`: `createNavigationItems`), and the helpers that two lanes use are in
  `editor_helpers.ts`. A unit row (`tests/unit/e2e_lanes.spec.ts`) checks the FILE ASSIGNMENT as
  Playwright makes it: every spec file goes to exactly one lane, every lane gets one, and the unit
  project reads `tests/unit` alone. A spec file that holds no test still passes it: the rows
  themselves are compared with `npx playwright test --list`.
- `tasks.spec.ts`, `tasks2.spec.ts`, `tasks3.spec.ts` - the serial todoer suite split across three
  files (20 / 11 / 18 rows) sharing `tasks_helpers.ts`, assigned to `tasks`, `admin`, and `contract`
  respectively so the browser gate rebalances across the existing 13 lanes. Run all three together
  with `tests/e2e/run.sh 'tests/e2e/tasks(2|3)?\.spec\.ts$'` (running `tests/e2e/tasks.spec.ts` or
  `--project tasks` alone selects only file one's 20 rows). Each file preserves `serial`, `300_000`
  timeout, `hasTouch: true`, and its own partitioned `beforeAll`/`afterAll` account cleanup.
- `personal.spec.ts` - a regular account (`alice_e2e`): the first sign-in copies the welcome item
  and prompts for a new secret phrase, items are then stored as `cipher` with `text` and `attr`
  nulled, reloading decrypts silently, a new device is prompted for the phrase and a wrong one can
  only sign out, shared items are stored in the clear and visible by key to anonymous visitors (with
  the sharer named in the header), unsharing re-encrypts, and signing out clears the secret, the
  session and the local cache. `secretFor` in `helpers.ts` reproduces the stored secret (sha-256 of
  uid + phrase) so later tests can skip the prompts.

Notes on driving the app from tests:

- Commands run via `_create(text, { command: true, return_alerts: true })`, which returns the
  command's promise (an alert message on failure). Root `/_install` and `/test` end with modals
  ("Installed #x [OK]", then "recommends reloading ... [Reload] [Skip]" for new init/welcome items;
  "Completed N tests ...") and resolve once those are dismissed, so tests click through them.
- Items exist client-side before their Firestore saves complete. Users are protected by the
  "Discard unsaved changes?" prompt, which headless navigation bypasses, so tests wait for every
  item's `savedId` before loading the account again.
- `/_install` prompts for a GitHub token unless one is stored, and installs are served from the local
  `../mind.items` checkout by `interceptMindItems` (set `MIND_ITEMS_DIR` to override), so tests can
  cover uncommitted item changes and never hit rate limits.
- `_Item.delete()` confirms via `window.confirm`, which headless browsers auto-dismiss; pass `false`.
- `signIn` in `helpers.ts` marks the sign-in as pending (`mindpage_signin_pending`, the
  `__session=signin_pending` cookie) like the app's own `signIn()`, so that the reload after the
  auth change does not start as an anonymous visitor, whose welcome prompt would stay open and
  queue every later modal behind it.

- `markdown.spec.ts` - the markdown rendering conformance corpus: `fixtures/markdown/*.md` (one
  item per file, first `#label` in the file is the item label; source of truth in this repo) is
  seeded as items shared by `markdown_e2e` and rendered on `/?shared=markdown_e2e/markdown` as a
  signed-out visitor, each compared to `__snapshots__/markdown.spec.ts/<slug>.html`. To view and
  edit the corpus, run `npm run test:e2e:serve` and open that url: saving a fixture file re-seeds
  it and the app applies it live. Add a case by adding a file.
- `lifecycle.spec.ts` - page lifecycle (`src/page_lifecycle.ts`, `onPageShow` / `onVisibilityChange`
  in `index.svelte`), on its own `lifecycle` lane: page-cache restore rows (persisted `pageshow`
  reload, prompts over unsaved edits and open editors, and the iPhone-UA real `pagehide` dead-client
  witness); the 30-minute resume probe (`RESUME_PROBE_AFTER_MS`), deferred offline resume, pending-write
  `sync_time` guard, and live server signal (`_server_current`); and the 20 s / 3 s wake nudge
  (released: wake read and console line on every eligible device, NO stream restart —
  `WAKE_NUDGE_RESTART = false`; with `window._wake_nudge_restart = true`, live restarts run in the
  iPhone's Home Screen app alone (`standalone === true`); in an iPhone browser (`standalone !==
  true`), `restartOn` stays `false` even with the switch set so the page only measures what the
  restart's checks would have decided (the `dry` record and late timed read, with zero dispatches;
  live browser restarts need the owner's explicit acceptance of the late-arrival overwrite risk and
  passing the ~20-stall decision checkpoint in `issues/Wake Sync Backfills.md`); with a second
  window or pane of the app in the same lock scope it holds, and on all platforms recovery skips
  starting the wake nudge while preserving a due 30-minute probe: silent-cut recovery with ordered
  header console logs (Home Screen app), healthy-channel no-restart, 30-minute slow-channel probe
  sharing the read, post-commit Write ACK held so a newer server edit is not overwritten, fast
  `unavailable` restart when offline/in backoff, hidden save under way holding restart, non-iPhone
  held with zero dispatches (explicit `MacIntel`, wire token `not the phone's app`, console line
  `not an iPhone`), iPhone browser measurement regression (closed peer tab's unacknowledged edit `X`
  stays un-replayed over `Y` with one send and zero dispatches, clean solo leg records `dry:
  restart` with zero dispatches even with the switch on, ordered wake log sequence, and
  `installServerReadSpy` confirms zero new instance reads across a post-`pagehide` recovery return),
  released defaults holding both timer and `unavailable` restarts with dry-decision logging, another
  open window holding restart until closed, standalone probe takeover ignoring a late `unavailable`
  rejection, the switch-off measurement row (held, dry would-have-restarted, and late answer when
  the cut ends), and a raw-SDK write with held acknowledgement keeping the page counter zero so the
  dry decision holds for pending writes; see `docs/mind_page.md` for the rule and risks).

Each item's golden is reviewed like any diff: if a change is intended, run `test:e2e:update` and
commit the updated snapshot files.
