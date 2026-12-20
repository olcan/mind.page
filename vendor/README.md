# Vendored `@firebase/firestore@4.17.1` (carried multi-tab patches)

## What this is

- `firebase-firestore-4.17.1.tgz` is `@firebase/firestore@4.17.1`, built from Google's `firebase-js-sdk` tag `firebase@12.18.0` (commit `6cde0c0230b4c1da01d4a058333daa7663322fd1`) with two independent patches applied:
    1. **`firebase-firestore-4.17.1.patch` (Change 1, 2026-12-17 and 2026-12-18):** watch-bounded `collectionGroupReadTime` and `View.isSynced` in the primary's no-snapshot `current` fallback.
    2. **`firebase-firestore-4.17.1-gc-peer-pins.patch` (Change 2, 2026-12-20):** spare target IDs advertised in WebStorage by other active (non-zombied, within `MAX_CLIENT_AGE_MS`) tabs during LRU garbage collection (`IndexedDbLruDelegateImpl.removeTargets` + `IndexedDbPersistence.getPeerAdvertisedTargetIds`), without advancing any sequence number.
- **Why Change 1 is carried:** in stock `@firebase/firestore@4.17.1`, a secondary tab sharing IndexedDB persistence can keep stale data with `fromCache: false` via three paths: (1) `localStoreExecuteQuery` advances `collectionGroupReadTime` from a new query's results, (2) `applyWriteToRemoteDocuments` stamps an acknowledged write ahead of the stored Watch snapshot so a secondary pull advances `collectionGroupReadTime` past a delayed Watch update, or (3) `syncEngineEmitNewSnapsAndNotifyLocalStore`'s no-snapshot fallback publishes `current` for a target from the raw `RemoteEvent` `current` bit even while the primary's view is still local (pending reset or resolving limbo). Change 1 seeds `collectionGroupReadTime` once per group from Watch-bounded query results (logging `'Seeded watch-bounded collection group read time'` at debug level), bounds `localStoreGetNewDocumentChanges` cursor progress by `lastRemoteSnapshotVersion` read in the same transaction, preserves pending local overlays on re-scanned rows (with a `mutationQueue.checkEmpty` fast path), exposes `View.isSynced` (`syncState === SyncState.Synced`), and requires `queryView.view.isSynced` in the primary's no-snapshot `current` fallback (continuing to publish `not-current` otherwise). Shared-window early release of the todoer's post-wake hold (`createServerCheck`) rests on Change 1.
- **Why Change 2 is carried:** in stock `@firebase/firestore@4.17.1`, `localStoreAllocateTarget` reuses a cached `TargetData` without updating its persisted `sequenceNumber` (`// TODO(mcg): freshen last accessed date?`). When a secondary tab re-listens to an unpinned cached target whose old sequence number sits in the oldest 10% of sequence entries while the cache is at or above `cacheSizeBytes`, and the primary tab runs its LRU garbage collector before processing the secondary's `localStorage` announcement (`firestore_clients_*`), the primary deletes the target row while the secondary still advertises that target ID. When the primary then adopts the peer's target ID, `localStoreGetCachedTarget` returns `null` and `syncEngineApplyActiveTargetsChange` (or `synchronizeQueryViewsAndRaiseSnapshots` on promotion) passes `null` unchecked into `localStoreAllocateTarget` -> `canonifyTargetOrPipeline` -> `targetIsPipelineTarget`, throwing a fatal `TypeError` (`Cannot read properties of null (reading 'isCorePipeline')` in Chromium / `null is not an object (evaluating 'a.isCorePipeline')` in WebKit) that permanently kills `AsyncQueue` (`b815` on every later guarded call).
- **What Change 2 does (`packages/firestore/src/local/indexeddb_lru_delegate_impl.ts` + `packages/firestore/src/local/indexeddb_persistence.ts`):**
    - Passes a `getPeerActiveTargetIds(txn)` callback from `IndexedDbPersistence` into `IndexedDbLruDelegateImpl`.
    - Inside `IndexedDbLruDelegateImpl.removeTargets(txn, upperBound, activeTargetIds)`, when multi-tab synchronization and `webStorage` are available, loads active (non-zombied, within `MAX_CLIENT_AGE_MS`) peer rows from `clientMetadataStore(txn)` inside the existing `'Collect garbage'` transaction, reads each peer's `firestore_clients_*` WebStorage entry inside `try/catch` (validating non-empty string, `JSON.parse`, object with `Array.isArray(activeTargetIds)`, and `typeof targetId === 'number' && isSafeInteger(targetId)` so missing keys, malformed JSON, `"null"`, invalid elements, or throwing `getItem` can never escape GC), and unions those target IDs into the immutable `ActiveTargets` `SortedMap` (value `true`) passed to `targetCache.removeTargets`.
    - Target allocation (`localStoreAllocateTarget`) and `WebStorageSharedClientState` remain stock (apart from Change 1): **no sequence numbers are advanced anywhere**.
- **Why sequence-advancing designs were abandoned:** `LruGarbageCollectorImpl.nthSequenceNumber` counts pinned targets toward the bottom-10% cutoff (`k = min(1000, floor(0.10 * N))`) and spares them only at deletion. Any edit that raises a reused target's persisted `sequenceNumber` vacates its low rank and shifts the cutoff upward onto the next coldest record, which can be another window's unadopted target — regressing against the released client across multi-window orders (`pair`, `sleepy`, `third`, `thirdSame`) even when skipping already-active targets or skipping primary allocations. Sparing peer-advertised target IDs at collection time writes identical sequence numbers to stock, keeps the exact same cutoff, protects un-reloaded older secondaries (`coldOldB`) and lagging secondaries (`coldLagB`) immediately once the primary upgrades, and is never worse than the released client in any single GC pass.
- **Cost of Change 2:** zero work at target allocation, zero extra IndexedDB writes, zero heartbeat changes, and zero work in single-tab mode (`!allowTabSynchronization || !webStorage`). Only when LRU collection actually runs (at most once every 5 minutes when cache size is at or above `cacheSizeBytes`), it performs one `clientMetadataStore(txn).loadAll()` inside the already-open `'Collect garbage'` transaction (the store is already included in the transaction's store list) plus O(active tabs) synchronous `localStorage.getItem` lookups (typically 1–10 tabs, `< 1 ms`, never yielding or causing `TransactionInactiveError`).
- **What Change 2 leaves open (partial mitigation only):**
    - **Allocation-to-advertisement microtask gap:** between a secondary tab's `'Allocate target'` IDB transaction committing and its next-microtask `localStorage.setItem` in `addLocalQueryTarget` (`sync_engine_impl.ts:352-360`). Because `'Allocate target'` and `'Collect garbage'` serialize in IndexedDB and collection performs 6 IDB operations before reading `localStorage`, an ordinary action cannot reliably hit this unless the secondary stalls mid-microtask or cross-process WebStorage visibility lags behind all 6 IDB scans.
    - **Long suspension (>30 minutes) waking before overdue `ClientMetadataRefresh`:** a tab asleep past `MAX_CLIENT_AGE_MS` (`30 min`) whose `clientMetadata` row expired or was purged is omitted by `filterActiveClients`; if it wakes and opens a listen before its overdue 4 s `ClientMetadataRefresh` refreshes `clientMetadata`, `handleClientStateEvent` adopts its `firestore_clients_*` event without checking `clientMetadata` while GC still omits it.
    - **Un-reloaded pre-Change-2 primary during rollout:** behaves identically to the released client until the primary reloads (never worse).
    - **Stale peer list on promotion (`synchronizeQueryViewsAndRaiseSnapshots`):** if an old primary (or a >30 min purge) already deleted a target row while a surviving secondary still remembers a peer's advertised ID without a local view, promoting that secondary hits the same unchecked `null`.
- **Planned lifecycle:** carried while confirming the fixes and reporting upstream; `firebase` is pinned to `12.18.0` while this override is active.

## Apache 2.0 Modification Notice

The files in `firebase-firestore-4.17.1.tgz` are modified from Google LLC's original `@firebase/firestore@4.17.1` package (Apache License, Version 2.0). Modifications were made on 2026-12-17, 2026-12-18, and 2026-12-20 to `packages/firestore/src/core/sync_engine_impl.ts`, `packages/firestore/src/core/view.ts`, `packages/firestore/src/local/local_store_impl.ts`, `packages/firestore/src/local/indexeddb_lru_delegate_impl.ts`, and `packages/firestore/src/local/indexeddb_persistence.ts` (exact diffs in `firebase-firestore-4.17.1.patch` and `firebase-firestore-4.17.1-gc-peer-pins.patch`) and compiled into the packaged `dist/` bundles, `local_store_impl.d.ts`, and `view.d.ts`.

## Checksums

- `firebase-firestore-4.17.1.tgz`
    - SHA-256: `ba2c953380dc57aa2ecb8e9a83c678603aa3f427d1c5ea0b50c2d1ecb88f971e`
    - npm integrity: `sha512-0rYzWyo6KaGvVSqot166cbEhVspHtrKQSoZsLgB+uxLV+ZJfZQXrOq4Tri3CeJSEblR6Rwlrdi+50vbled21OA==`
- `firebase-firestore-4.17.1.patch` (Change 1)
    - SHA-256: `41f94c1357f6666bc5f8f1ca61e08074b1a85298cf4d81444aca304ed0b19afc`
- `firebase-firestore-4.17.1-gc-peer-pins.patch` (Change 2)
    - SHA-256: `01e150ef63384fa551137be97b40c454b8dc2a94201a20cc6d006caf903d15b7`
- Installed browser ESM chunk `dist/common-DgYLOK_k.esm.js`
    - SHA-256: `32e7f4c3ecca77e76362c9f58a33f656185b8fea3927bc96cbd3552bbfe445f6`

## How it was built

1. Check out `firebase-js-sdk` at tag `firebase@12.18.0` (`6cde0c0230b4c1da01d4a058333daa7663322fd1`) with dependencies installed. (An unpatched build reproduces npm's published `@firebase/firestore@4.17.1` bit-for-bit across all 2,016 files.)
2. Apply both independent patches with `git apply` (their hunks are disjoint and apply cleanly in either order):
    - `git apply vendor/firebase-firestore-4.17.1.patch`
    - `git apply vendor/firebase-firestore-4.17.1-gc-peer-pins.patch`
3. Build the workspace packages listed in `packages/firestore/externs.json` (`logger`, `util`, `component`, `webchannel-wrapper`, `app`) with `yarn --cwd packages/<pkg> build` (using `NODE_OPTIONS=--no-experimental-strip-types` on Node 26).
4. Run `yarn --cwd packages/firestore build:release`, then `npm pack` inside `packages/firestore`.

## How to take it out

Change 1 and Change 2 have disjoint patch hunks and independent app dependencies, so either can be taken out without the other, or both together.

### Taking out Change 2 alone (keeping Change 1)

No production app feature depends on Change 2 (only the `gc_first` survival expectations in `tests/e2e/target_reuse_gc.spec.ts` expect it):

1. Rebuild `vendor/firebase-firestore-4.17.1.tgz` from `firebase@12.18.0` with only `vendor/firebase-firestore-4.17.1.patch` applied (or restore `vendor/firebase-firestore-4.17.1.tgz` and the `@firebase/firestore` integrity line in `package-lock.json` from commit `ce33e15`).
2. Delete `vendor/firebase-firestore-4.17.1-gc-peer-pins.patch` and the Change-2 unit matrix (`tests/unit/firestore_multitab_gc.spec.ts`, `tests/unit/firestore_multitab_matrix.mjs`, `tests/unit/firestore_multitab_matrix.d.mts`, `tests/unit/firestore_idb_shim.mjs`), remove Change 2's checks from `vendor/check_build.mjs` and `tests/unit/firestore_patch.spec.ts` (restoring Change 1's checksums), and remove or flip the `gc_first` survival rows in `tests/e2e/target_reuse_gc.spec.ts`.
3. Run `npm ci` (never `npm install`), `npm run build`, deploy, and reload every window.

### Taking out Change 1 alone (keeping Change 2)

Shared-window early release in `src/page_lifecycle.ts` (`createServerCheck`) rests on Change 1:

1. Revert shared-window early release and remove the `mindpage-tab:r2:` peer prefix (`SERVER_CHECK_TAB_LOCK_PREFIX`) in `src/page_lifecycle.ts` and `src/routes/index.svelte` (so reverted windows hold an unprefixed `mindpage-tab:` lock and windows still on Change 1 wait the two minutes beside them), along with the related lifecycle tests (`tests/unit/page_lifecycle.spec.ts`, `tests/e2e/lifecycle.spec.ts`) and the Change 1 debug-marker row in `tests/e2e/editor2.spec.ts`.
2. Rebuild `vendor/firebase-firestore-4.17.1.tgz` from `firebase@12.18.0` with only `vendor/firebase-firestore-4.17.1-gc-peer-pins.patch` applied, update `package-lock.json` integrity, delete `vendor/firebase-firestore-4.17.1.patch`, and update `vendor/check_build.mjs` and `tests/unit/firestore_patch.spec.ts` to drop Change 1's marker and pin the Change-2-only checksums.
3. Run `npm ci`, `npm run build`, deploy, and reload every window.

### Taking out both (returning to stock `@firebase/firestore`)

Revert Change 1's app dependencies (shared-window early release and `SERVER_CHECK_TAB_LOCK_PREFIX` / `mindpage-tab:r2:` in `src/page_lifecycle.ts` and `src/routes/index.svelte`, plus related lifecycle tests and the `tests/e2e/editor2.spec.ts` marker row), remove or flip `gc_first` in `tests/e2e/target_reuse_gc.spec.ts`, remove `node vendor/check_build.mjs` from `package.json`'s `build` script, delete `tests/unit/firestore_patch.spec.ts` and the Change-2 unit matrix (`tests/unit/firestore_multitab_gc.spec.ts`, `tests/unit/firestore_multitab_matrix.mjs`, `tests/unit/firestore_multitab_matrix.d.mts`, `tests/unit/firestore_idb_shim.mjs`), and revert this directory, `package.json` override/pin, and `package-lock.json`, then:

1. `npm ci`. Not `npm install`: both builds are version `4.17.1`, and an install over an existing `node_modules` or lockfile can keep the other build without an error (the next section).
2. `npm run build`, then check that the built client is there and holds neither patch: `ls build/client/_app/immutable/chunks/*.js` lists files, `grep -l 'Seeded watch-bounded collection group read time' build/client/_app/immutable/chunks/*.js` prints nothing, and `grep -l 'Failed to read advertised targets for client' build/client/_app/immutable/chunks/*.js` prints nothing.
3. Deploy, and reload every window: a window that stays open keeps its code and its read times.
4. In the parent vault: move the app's pointer, and update the issues' status and the line in `docs/mind_page.md`.

Do not undo the change by hand: restoring `package.json` and running `npm install` kept `file:vendor/firebase-firestore-4.17.1.tgz` in `package-lock.json` (seen in review, npm 11.19.0).

## Installing over an existing `node_modules`

Both builds are version `4.17.1`, so an `npm install` over an existing `node_modules` can report "up to date" and keep the other build (seen on 2026-12-17 with a copied `node_modules`: the hidden lockfile was rewritten to the tarball and the stock files stayed). When this change arrives, and again when it is taken out, install with `npm ci`.

While both patches are carried, three checks fail on stock, on the 2026-12-17 / 2026-12-18 carries, and on the retired sequence-advancing Change 2 builds. `tests/unit/firestore_patch.spec.ts` checks the installed browser ESM chunk's Change 1 marker, Change 2's GC peer-advertised-target sparing, absence of retired sequence-advancing edits, and SHA-256, both patch files' SHA-256, the vendored tarball's SHA-256, the lockfile's integrity, and the pin and override in `package.json`. `tests/unit/firestore_multitab_gc.spec.ts` drives the installed browser ESM chunk's real multi-tab components in Node across all 15 multi-window GC/adoption orderings plus 3 WebStorage hazard checks (throwing `getItem`, mixed invalid/valid `activeTargetIds`, and the unguarded `fromWebStorageEntry` crash witness). `vendor/check_build.mjs` runs in `npm run build` after `vite build`: it stops the build, and with it the browser tests and a deploy, unless the installed browser ESM chunk matches the expected SHA-256, carries Change 2's GC peer-advertised-target sparing, and contains none of the retired sequence-advancing edits, AND a single built client chunk holds Change 1's marker + Change 2's `IndexedDbLruDelegateImpl.removeTargets` union + guarded `IndexedDbPersistence.getPeerAdvertisedTargetIds` reader with none of the retired sequence edits.
