import { expect, test } from '@playwright/test'
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'

const MARKER = 'Seeded watch-bounded collection group read time'
const PEER_PINS_LOG_MARKER = 'Failed to read advertised targets for client'
const EXPECTED_COMMON_ESM_SHA256 = '32e7f4c3ecca77e76362c9f58a33f656185b8fea3927bc96cbd3552bbfe445f6'
const EXPECTED_TARBALL_SHA256 = 'ba2c953380dc57aa2ecb8e9a83c678603aa3f427d1c5ea0b50c2d1ecb88f971e'
const EXPECTED_TARBALL_INTEGRITY =
  'sha512-0rYzWyo6KaGvVSqot166cbEhVspHtrKQSoZsLgB+uxLV+ZJfZQXrOq4Tri3CeJSEblR6Rwlrdi+50vbled21OA=='
const EXPECTED_PATCH_1_SHA256 = '41f94c1357f6666bc5f8f1ca61e08074b1a85298cf4d81444aca304ed0b19afc'
const EXPECTED_PATCH_2_SHA256 = '01e150ef63384fa551137be97b40c454b8dc2a94201a20cc6d006caf903d15b7'

// Pins both carried multi-tab fixes (vendor/firebase-firestore-4.17.1.patch: watch-bounded read
// time + View.isSynced; vendor/firebase-firestore-4.17.1-gc-peer-pins.patch: spare peer-advertised
// target IDs from WebStorage during LRU GC without advancing any sequence number) in the installed
// @firebase/firestore browser ESM bundle so a reinstall, older carry, retired sequence-advancing
// carry, or firebase upgrade cannot silently swap or drop either change.
test('installed @firebase/firestore browser bundle matches the carried patch build and markers', () => {
  const distDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../node_modules/@firebase/firestore/dist')
  const indexEsm = readFileSync(resolve(distDir, 'index.esm.js'), 'utf8')
  const chunks = [...new Set([...indexEsm.matchAll(/\bfrom\s+['"](\.\/common-[^'"]+\.esm\.js)['"]/g)].map(m => m[1]))]
  expect(chunks, 'dist/index.esm.js imports one browser common ESM chunk').toHaveLength(1)
  const chunkBuf = readFileSync(resolve(distDir, chunks[0]))
  const chunkText = chunkBuf.toString('utf8')
  const hits = chunkText.split(MARKER).length - 1
  expect(hits, `${chunks[0]} contains the Change 1 patch marker exactly once`).toBe(1)

  const hasDelegateUnion = [...chunkText.matchAll(/removeTargets\([\w$,\s]+\)\s*\{/g)].some(m => {
    const body = chunkText.slice(m.index, m.index + 420)
    return (
      body.includes('this.db.getTargetCache()') &&
      body.includes('.insert(') &&
      /\.removeTargets\(/.test(body.slice(body.indexOf('.insert(')))
    )
  })
  expect(hasDelegateUnion, 'Change 2 IndexedDbLruDelegateImpl.removeTargets unions peer target IDs into activeTargetIds').toBe(true)

  const logIdx = chunkText.indexOf(PEER_PINS_LOG_MARKER)
  expect(logIdx, 'Change 2 IndexedDbPersistence has guarded peer-advertised target reader').toBeGreaterThan(-1)
  const readerWindow = chunkText.slice(Math.max(0, logIdx - 1100), logIdx + 120)
  expect(readerWindow, 'peer reader loads clientMetadataStore inside the GC txn').toContain('clientMetadataStore(')
  expect(readerWindow, 'peer reader builds WebStorage client keys').toContain('createWebStorageClientStateKey(')
  expect(readerWindow, 'peer reader reads WebStorage safely').toContain('JSON.parse(')
  expect(readerWindow, 'peer reader validates activeTargetIds array').toContain('Array.isArray(')
  expect(readerWindow, 'peer reader validates safe-integer target IDs').toContain('isSafeInteger(')
  expect(readerWindow, 'peer reader catches malformed or throwing WebStorage access').toContain('catch')

  // Retired sequence-advancing edits must be absent (stock allocation & stock WebStorageSharedClientState).
  const allocIdx = chunkText.indexOf('"Allocate target"')
  expect(allocIdx, `${chunks[0]} contains Allocate target transaction`).toBeGreaterThan(-1)
  const allocIdIdx = chunkText.indexOf('allocateTargetId', allocIdx)
  expect(allocIdIdx, `${chunks[0]} contains allocateTargetId after Allocate target`).toBeGreaterThan(allocIdx)
  const cachedBranch = chunkText.slice(allocIdx, allocIdIdx)
  expect(cachedBranch, 'Allocate target cached branch does not advance sequence numbers').not.toContain('.withSequenceNumber(')
  expect(cachedBranch, 'Allocate target cached branch does not call updateTargetData').not.toContain('.updateTargetData(')

  const hasRetiredStartSeed = [...chunkText.matchAll(/async start\(\)\s*\{/g)].some(m => {
    const body = chunkText.slice(m.index, m.index + 1200)
    const syncIdx = body.indexOf('await this.syncEngine.')
    return syncIdx >= 0 && body.slice(0, syncIdx).includes('fromWebStorageSequenceNumber(')
  })
  expect(hasRetiredStartSeed, 'WebStorageSharedClientState.start() has no retired sequence seed').toBe(false)

  const hasRetiredMonoWrite = [...chunkText.matchAll(/writeSequenceNumber\([\w$]+\)\s*\{/g)].some(m => {
    const tail = chunkText.slice(m.index, m.index + 400)
    const endIdx = tail.indexOf('getAllActiveQueryTargets')
    const body = endIdx > 0 ? tail.slice(0, endIdx) : tail
    return body.includes('fromWebStorageSequenceNumber(')
  })
  expect(hasRetiredMonoWrite, 'WebStorageSharedClientState.writeSequenceNumber has no retired monotonic edit').toBe(false)

  const sha256 = createHash('sha256').update(chunkBuf).digest('hex')
  expect(sha256, `${chunks[0]} matches the carried build (with View.isSynced + GC peer-advertised-target sparing)`).toBe(
    EXPECTED_COMMON_ESM_SHA256
  )
})

// the wiring that install depends on: an upgrade of firebase must drop the override or redo the patches
test('package.json, package-lock.json, patches, and vendored tarball match the carried build', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  expect(pkg.dependencies.firebase).toBe('12.18.0')
  expect(pkg.dependencies['@firebase/firestore']).toBe('file:vendor/firebase-firestore-4.17.1.tgz')
  expect(pkg.overrides['@firebase/firestore']).toBe('$@firebase/firestore')

  const patch1Buf = readFileSync(resolve(root, 'vendor/firebase-firestore-4.17.1.patch'))
  expect(createHash('sha256').update(patch1Buf).digest('hex')).toBe(EXPECTED_PATCH_1_SHA256)
  const patch2Buf = readFileSync(resolve(root, 'vendor/firebase-firestore-4.17.1-gc-peer-pins.patch'))
  expect(createHash('sha256').update(patch2Buf).digest('hex')).toBe(EXPECTED_PATCH_2_SHA256)

  const tgzBuf = readFileSync(resolve(root, 'vendor/firebase-firestore-4.17.1.tgz'))
  expect(createHash('sha256').update(tgzBuf).digest('hex')).toBe(EXPECTED_TARBALL_SHA256)
  const integrity = `sha512-${createHash('sha512').update(tgzBuf).digest('base64')}`
  expect(integrity).toBe(EXPECTED_TARBALL_INTEGRITY)

  const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))
  expect(lock.packages['node_modules/@firebase/firestore']?.resolved).toBe('file:vendor/firebase-firestore-4.17.1.tgz')
  expect(lock.packages['node_modules/@firebase/firestore']?.integrity).toBe(EXPECTED_TARBALL_INTEGRITY)
})
