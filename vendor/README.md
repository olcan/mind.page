# Vendored `@firebase/firestore@4.17.1` (carried multi-tab patch)

## What this is

- `firebase-firestore-4.17.1.tgz` is `@firebase/firestore@4.17.1`, built from Google's `firebase-js-sdk` tag `firebase@12.18.0` (commit `6cde0c0230b4c1da01d4a058333daa7663322fd1`) with one fix applied: `firebase-firestore-4.17.1.patch`.
- **Why it is carried:** in stock `@firebase/firestore@4.17.1`, a secondary tab sharing IndexedDB persistence can skip Watch updates when (1) `localStoreExecuteQuery` advances `collectionGroupReadTime` from a new query's results, or (2) `applyWriteToRemoteDocuments` stamps an acknowledged write ahead of the stored Watch snapshot and a secondary pull advances `collectionGroupReadTime` past a delayed Watch update. The patch seeds `collectionGroupReadTime` once per group from Watch-bounded query results (logging `'Seeded watch-bounded collection group read time'` at debug level), bounds `localStoreGetNewDocumentChanges` cursor progress by `lastRemoteSnapshotVersion` read in the same transaction, and preserves pending local overlays on re-scanned rows (with a `mutationQueue.checkEmpty` fast path).
- **Planned lifecycle:** carried for ~1 week of real use to confirm the fix before reporting upstream; `firebase` is pinned to `12.18.0` while this override is active.

## Apache 2.0 Modification Notice

The files in `firebase-firestore-4.17.1.tgz` are modified from Google LLC's original `@firebase/firestore@4.17.1` package (Apache License, Version 2.0). Modifications were made on 2026-12-17 to `packages/firestore/src/core/sync_engine_impl.ts` and `packages/firestore/src/local/local_store_impl.ts` (exact diff in `firebase-firestore-4.17.1.patch`) and compiled into the packaged `dist/` bundles and `local_store_impl.d.ts`.

## Checksums

- `firebase-firestore-4.17.1.tgz`
    - SHA-256: `7173b12afcec6720e66481a403070fa49cdb9d921c152ead11e3ad11bcbdd0fb`
    - npm integrity: `sha512-1RvZGkCv5qZrijsEwL+CdyVumKr3dzUr8wQMmQm9ZPrWwHFiNTR5Uw1bblnKi2LEATB9DS7OxhBkQJGvymFkTw==`
- `firebase-firestore-4.17.1.patch`
    - SHA-256: `1adae47be7aaa1600b148b68b965b63bf114d18b42ebca1b9eded2a20a2d3fbd`

## How it was built

1. Check out `firebase-js-sdk` at tag `firebase@12.18.0` (`6cde0c0230b4c1da01d4a058333daa7663322fd1`) with dependencies installed. (An unpatched build reproduces npm's published `@firebase/firestore@4.17.1` bit-for-bit across all 2,016 files.)
2. Apply `vendor/firebase-firestore-4.17.1.patch` with `git apply`.
3. Build the workspace packages listed in `packages/firestore/externs.json` (`logger`, `util`, `component`, `webchannel-wrapper`, `app`) with `yarn --cwd packages/<pkg> build` (using `NODE_OPTIONS=--no-experimental-strip-types` on Node 26).
4. Run `yarn --cwd packages/firestore build:release`, then `npm pack` inside `packages/firestore`.

## How to take it out

Revert the commit that added this directory, lockfile included (`git revert <commit>`), then:

1. `npm ci`. Not `npm install`: both builds are version `4.17.1`, and an install over an existing `node_modules` or lockfile can keep the other build without an error (the next section).
2. `npm run build`, then check that the built client is there and holds no patch: `ls build/client/_app/immutable/chunks/*.js` lists files, and `grep -l 'Seeded watch-bounded collection group read time' build/client/_app/immutable/chunks/*.js` prints nothing.
3. Deploy, and reload every window: a window that stays open keeps its code and its read times.
4. In the parent vault: move the app's pointer, and update the issue's status and the line in `docs/mind_page.md`.

Do not undo the change by hand: restoring `package.json` and running `npm install` kept `file:vendor/firebase-firestore-4.17.1.tgz` in `package-lock.json` (seen in review, npm 11.19.0).

## Installing over an existing `node_modules`

Both builds are version `4.17.1`, so an `npm install` over an existing `node_modules` can report "up to date" and keep the other build (seen on 2026-12-17 with a copied `node_modules`: the hidden lockfile was rewritten to the tarball and the stock files stayed). When this change arrives, and again when it is taken out, install with `npm ci`.

While the patch is carried, two checks fail on a stock build. `tests/unit/firestore_patch.spec.ts` reads the installed package, and the pin and the override in `package.json`. `vendor/check_build.mjs` runs in `npm run build` after `vite build`: it stops the build, and with it the browser tests and a deploy, unless a built client chunk holds the patch's marker.
