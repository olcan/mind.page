import { expect, test } from '@playwright/test'
import { readFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'

const MARKER = 'Seeded watch-bounded collection group read time'

// Pins the carried multi-tab read-time fix (vendor/firebase-firestore-4.17.1.patch) in the
// installed @firebase/firestore browser ESM bundle so a reinstall or firebase upgrade cannot
// silently drop it.
test('installed @firebase/firestore browser bundle carries the watch-bounded read-time patch marker', () => {
  const distDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../node_modules/@firebase/firestore/dist')
  const indexEsm = readFileSync(resolve(distDir, 'index.esm.js'), 'utf8')
  const chunks = [...new Set([...indexEsm.matchAll(/\bfrom\s+['"](\.\/common-[^'"]+\.esm\.js)['"]/g)].map(m => m[1]))]
  expect(chunks, 'dist/index.esm.js imports one browser common ESM chunk').toHaveLength(1)
  const chunk = readFileSync(resolve(distDir, chunks[0]), 'utf8')
  const hits = chunk.split(MARKER).length - 1
  expect(hits, `${chunks[0]} contains the patch marker exactly once`).toBe(1)
})

// the wiring that install depends on: an upgrade of firebase must drop the override or redo the patch
test('package.json pins firebase and takes @firebase/firestore from the vendored build everywhere', () => {
  const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8'))
  expect(pkg.dependencies.firebase).toBe('12.18.0')
  expect(pkg.dependencies['@firebase/firestore']).toBe('file:vendor/firebase-firestore-4.17.1.tgz')
  expect(pkg.overrides['@firebase/firestore']).toBe('$@firebase/firestore')
})
