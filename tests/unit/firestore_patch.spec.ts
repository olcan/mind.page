import { expect, test } from '@playwright/test'
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'

const MARKER = 'Seeded watch-bounded collection group read time'
const EXPECTED_COMMON_ESM_SHA256 = '9d0c1ac87e1ee75b601890aefd7b132f50478b82dac11879bda21a5257bc2b88'
const EXPECTED_TARBALL_SHA256 = '7bc7af12f8d2bcb292b90acac44c4b845f0c08ef0de8370c36d04d7748ac474d'
const EXPECTED_TARBALL_INTEGRITY =
  'sha512-5EimH99qNV7XFmWILV1PRD9rJEAJdaq2EVQzTqlXgJVIKkenGGcJZuiUKsT6/9Wi/yP5JVDVhVyS3ezVQMASfg=='

// Pins the carried multi-tab fix (vendor/firebase-firestore-4.17.1.patch: watch-bounded read time
// plus View.isSynced in the primary no-snapshot fallback) in the installed @firebase/firestore
// browser ESM bundle so a reinstall, older carry, or firebase upgrade cannot silently drop it.
test('installed @firebase/firestore browser bundle matches the carried patch build and marker', () => {
  const distDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../node_modules/@firebase/firestore/dist')
  const indexEsm = readFileSync(resolve(distDir, 'index.esm.js'), 'utf8')
  const chunks = [...new Set([...indexEsm.matchAll(/\bfrom\s+['"](\.\/common-[^'"]+\.esm\.js)['"]/g)].map(m => m[1]))]
  expect(chunks, 'dist/index.esm.js imports one browser common ESM chunk').toHaveLength(1)
  const chunkBuf = readFileSync(resolve(distDir, chunks[0]))
  const hits = chunkBuf.toString('utf8').split(MARKER).length - 1
  expect(hits, `${chunks[0]} contains the patch marker exactly once`).toBe(1)
  const sha256 = createHash('sha256').update(chunkBuf).digest('hex')
  expect(sha256, `${chunks[0]} matches the carried build (with View.isSynced)`).toBe(EXPECTED_COMMON_ESM_SHA256)
})

// the wiring that install depends on: an upgrade of firebase must drop the override or redo the patch
test('package.json, package-lock.json, and vendored tarball match the carried build', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  expect(pkg.dependencies.firebase).toBe('12.18.0')
  expect(pkg.dependencies['@firebase/firestore']).toBe('file:vendor/firebase-firestore-4.17.1.tgz')
  expect(pkg.overrides['@firebase/firestore']).toBe('$@firebase/firestore')

  const tgzBuf = readFileSync(resolve(root, 'vendor/firebase-firestore-4.17.1.tgz'))
  expect(createHash('sha256').update(tgzBuf).digest('hex')).toBe(EXPECTED_TARBALL_SHA256)
  const integrity = `sha512-${createHash('sha512').update(tgzBuf).digest('base64')}`
  expect(integrity).toBe(EXPECTED_TARBALL_INTEGRITY)

  const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))
  expect(lock.packages['node_modules/@firebase/firestore']?.resolved).toBe('file:vendor/firebase-firestore-4.17.1.tgz')
  expect(lock.packages['node_modules/@firebase/firestore']?.integrity).toBe(EXPECTED_TARBALL_INTEGRITY)
})
