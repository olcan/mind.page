# Vendored `@firebase/firestore@4.17.1` (carried multi-tab patch)

## What this is

- `firebase-firestore-4.17.1.tgz` is `@firebase/firestore@4.17.1`, built from Google's `firebase-js-sdk` tag `firebase@12.18.0` (commit `6cde0c0230b4c1da01d4a058333daa7663322fd1`) with `firebase-firestore-4.17.1.patch` applied.
- **Why it is carried:** in stock `@firebase/firestore@4.17.1`, a secondary tab sharing IndexedDB persistence can keep stale data with `fromCache: false` via three paths: (1) `localStoreExecuteQuery` advances `collectionGroupReadTime` from a new query's results, (2) `applyWriteToRemoteDocuments` stamps an acknowledged write ahead of the stored Watch snapshot so a secondary pull advances `collectionGroupReadTime` past a delayed Watch update, or (3) `syncEngineEmitNewSnapsAndNotifyLocalStore`'s no-snapshot fallback publishes `current` for a target from the raw `RemoteEvent` `current` bit even while the primary's view is still local (pending reset or resolving limbo). The patch seeds `collectionGroupReadTime` once per group from Watch-bounded query results (logging `'Seeded watch-bounded collection group read time'` at debug level), bounds `localStoreGetNewDocumentChanges` cursor progress by `lastRemoteSnapshotVersion` read in the same transaction, preserves pending local overlays on re-scanned rows (with a `mutationQueue.checkEmpty` fast path), exposes `View.isSynced` (`syncState === SyncState.Synced`), and requires `queryView.view.isSynced` in the primary's no-snapshot `current` fallback (continuing to publish `not-current` otherwise). Shared-window early release of the todoer's post-wake hold (`createServerCheck`) rests on this carry.
- **Planned lifecycle:** carried for ~1 week of real use to confirm the fix before reporting upstream; `firebase` is pinned to `12.18.0` while this override is active.

## Apache 2.0 Modification Notice

The files in `firebase-firestore-4.17.1.tgz` are modified from Google LLC's original `@firebase/firestore@4.17.1` package (Apache License, Version 2.0). Modifications were made on 2026-12-17 and 2026-12-18 to `packages/firestore/src/core/sync_engine_impl.ts`, `packages/firestore/src/core/view.ts`, and `packages/firestore/src/local/local_store_impl.ts` (exact diff in `firebase-firestore-4.17.1.patch`) and compiled into the packaged `dist/` bundles, `local_store_impl.d.ts`, and `view.d.ts`.

## Checksums

- `firebase-firestore-4.17.1.tgz`
    - SHA-256: `7bc7af12f8d2bcb292b90acac44c4b845f0c08ef0de8370c36d04d7748ac474d`
    - npm integrity: `sha512-5EimH99qNV7XFmWILV1PRD9rJEAJdaq2EVQzTqlXgJVIKkenGGcJZuiUKsT6/9Wi/yP5JVDVhVyS3ezVQMASfg==`
- `firebase-firestore-4.17.1.patch`
    - SHA-256: `41f94c1357f6666bc5f8f1ca61e08074b1a85298cf4d81444aca304ed0b19afc`
- Installed browser ESM chunk `dist/common-DD3ARbrY.esm.js`
    - SHA-256: `9d0c1ac87e1ee75b601890aefd7b132f50478b82dac11879bda21a5257bc2b88`

## How it was built

1. Check out `firebase-js-sdk` at tag `firebase@12.18.0` (`6cde0c0230b4c1da01d4a058333daa7663322fd1`) with dependencies installed. (An unpatched build reproduces npm's published `@firebase/firestore@4.17.1` bit-for-bit across all 2,016 files.)
2. Apply `vendor/firebase-firestore-4.17.1.patch` with `git apply`.
3. Build the workspace packages listed in `packages/firestore/externs.json` (`logger`, `util`, `component`, `webchannel-wrapper`, `app`) with `yarn --cwd packages/<pkg> build` (using `NODE_OPTIONS=--no-experimental-strip-types` on Node 26).
4. Run `yarn --cwd packages/firestore build:release`, then `npm pack` inside `packages/firestore`.

## How to take it out

Shared-window early release in `src/page_lifecycle.ts` (`createServerCheck`) rests on this carry, so a revert spans the commits of both days (2026-12-17 and 2026-12-18): revert shared-window early release, take the `mindpage-tab:r2:` prefix out of `src/routes/index.svelte` (so a reverted window holds an unprefixed `mindpage-tab:` lock and windows still on this build wait the two minutes beside it), and revert this directory and lockfile (and reload every window), then:

1. `npm ci`. Not `npm install`: both builds are version `4.17.1`, and an install over an existing `node_modules` or lockfile can keep the other build without an error (the next section).
2. `npm run build`, then check that the built client is there and holds no patch: `ls build/client/_app/immutable/chunks/*.js` lists files, and `grep -l 'Seeded watch-bounded collection group read time' build/client/_app/immutable/chunks/*.js` prints nothing.
3. Deploy, and reload every window: a window that stays open keeps its code and its read times.
4. In the parent vault: move the app's pointer, and update the issue's status and the line in `docs/mind_page.md`.

Do not undo the change by hand: restoring `package.json` and running `npm install` kept `file:vendor/firebase-firestore-4.17.1.tgz` in `package-lock.json` (seen in review, npm 11.19.0).

## Installing over an existing `node_modules`

Both builds are version `4.17.1`, so an `npm install` over an existing `node_modules` can report "up to date" and keep the other build (seen on 2026-12-17 with a copied `node_modules`: the hidden lockfile was rewritten to the tarball and the stock files stayed). When this change arrives, and again when it is taken out, install with `npm ci`.

While the patch is carried, two checks fail on both a stock build and the earlier 2026-12-17 carry (without `View.isSynced`). `tests/unit/firestore_patch.spec.ts` checks the installed browser ESM chunk's marker and SHA-256, the vendored tarball's SHA-256, the lockfile's integrity, and the pin and override in `package.json`. `vendor/check_build.mjs` runs in `npm run build` after `vite build`: it stops the build, and with it the browser tests and a deploy, unless the installed browser ESM chunk matches the expected SHA-256 and a built client chunk holds the patch's marker.
