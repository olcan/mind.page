// While the patched @firebase/firestore is carried (README.md beside this file), `npm run build`
// runs this after `vite build`: it stops the build unless the installed browser ESM chunk matches
// the carried build's SHA-256 (catching stock, the 2026-12-17 / 2026-12-18 carries, and the
// retired sequence-advancing Change 2 builds) AND a single built client chunk holds Change 1's
// marker AND Change 2's GC peer-advertised-target sparing (`IndexedDbLruDelegateImpl.removeTargets`
// union + `IndexedDbPersistence.getPeerAdvertisedTargetIds` guarded WebStorage reader) while
// containing NONE of the retired sequence-advancing edits (`Allocate target` sequence advance,
// startup WebStorage sequence seed, monotonic `writeSequenceNumber`).
// All builds of the package are version 4.17.1, so npm can keep the wrong one in an existing
// node_modules without an error; the browser tests and a deploy build through this check.
import { createHash } from 'crypto'
import { readdirSync, readFileSync } from 'fs'

const MARKER = 'Seeded watch-bounded collection group read time'
const PEER_PINS_LOG_MARKER = 'Failed to read advertised targets for client'
const EXPECTED_COMMON_ESM_SHA256 = '32e7f4c3ecca77e76362c9f58a33f656185b8fea3927bc96cbd3552bbfe445f6'

function hasGcPeerPins(source) {
  let hasDelegateUnion = false
  for (const match of source.matchAll(/removeTargets\([\w$,\s]+\)\s*\{/g)) {
    const body = source.slice(match.index, match.index + 420)
    if (
      body.includes('this.db.getTargetCache()') &&
      body.includes('.insert(') &&
      /\.removeTargets\(/.test(body.slice(body.indexOf('.insert(')))
    ) {
      hasDelegateUnion = true
      break
    }
  }
  if (!hasDelegateUnion) return false

  const logIdx = source.indexOf(PEER_PINS_LOG_MARKER)
  if (logIdx < 0) return false
  const readerWindow = source.slice(Math.max(0, logIdx - 1100), logIdx + 120)
  return (
    readerWindow.includes('clientMetadataStore(') &&
    readerWindow.includes('createWebStorageClientStateKey(') &&
    readerWindow.includes('.getItem(') &&
    readerWindow.includes('JSON.parse(') &&
    readerWindow.includes('activeTargetIds') &&
    readerWindow.includes('Array.isArray(') &&
    readerWindow.includes('isSafeInteger(') &&
    readerWindow.includes('try') &&
    readerWindow.includes('catch')
  )
}

function findRetiredSeqAdvanceEdits(source) {
  const found = []
  const allocIdx = source.indexOf('Allocate target')
  if (allocIdx >= 0) {
    const allocIdIdx = source.indexOf('allocateTargetId', allocIdx)
    if (allocIdIdx > allocIdx && allocIdIdx - allocIdx <= 1400) {
      const cachedBranch = source.slice(allocIdx, allocIdIdx)
      if (cachedBranch.includes('.withSequenceNumber(') || cachedBranch.includes('.updateTargetData(')) {
        found.push('Allocate target sequence advance')
      }
    }
  }
  for (const match of source.matchAll(/async start\(\)\s*\{/g)) {
    const body = source.slice(match.index, match.index + 1200)
    const syncIdx = body.indexOf('await this.syncEngine.')
    if (syncIdx >= 0 && body.slice(0, syncIdx).includes('fromWebStorageSequenceNumber(')) {
      found.push('WebStorageSharedClientState.start() sequence seed')
      break
    }
  }
  for (const match of source.matchAll(/writeSequenceNumber\([\w$]+\)\s*\{/g)) {
    const tail = source.slice(match.index, match.index + 400)
    const endIdx = tail.indexOf('getAllActiveQueryTargets')
    const body = endIdx > 0 ? tail.slice(0, endIdx) : tail
    if (body.includes('fromWebStorageSequenceNumber(')) {
      found.push('monotonic writeSequenceNumber')
      break
    }
  }
  return found
}

const distDir = new URL('../node_modules/@firebase/firestore/dist/', import.meta.url)
const indexEsm = readFileSync(new URL('index.esm.js', distDir), 'utf8')
const chunks = [...new Set([...indexEsm.matchAll(/\bfrom\s+['"](\.\/common-[^'"]+\.esm\.js)['"]/g)].map(m => m[1]))]
if (chunks.length !== 1) {
  console.error(`vendor/check_build.mjs: expected one browser common ESM chunk in @firebase/firestore, found ${chunks.length}`)
  process.exit(1)
}
const installedBuf = readFileSync(new URL(chunks[0], distDir))
const installedSha256 = createHash('sha256').update(installedBuf).digest('hex')
if (installedSha256 !== EXPECTED_COMMON_ESM_SHA256) {
  console.error(
    `vendor/check_build.mjs: installed @firebase/firestore (${chunks[0]}, sha256 ${installedSha256}) does not match carried build (${EXPECTED_COMMON_ESM_SHA256}); run \`npm ci\` and build again`
  )
  process.exit(1)
}
const installedText = installedBuf.toString('utf8')
if (!hasGcPeerPins(installedText)) {
  console.error(
    'vendor/check_build.mjs: installed @firebase/firestore lacks the GC peer-advertised-target sparing patch (Change 2); run `npm ci` and build again'
  )
  process.exit(1)
}
const installedRetired = findRetiredSeqAdvanceEdits(installedText)
if (installedRetired.length) {
  console.error(
    `vendor/check_build.mjs: installed @firebase/firestore still carries retired sequence-advancing edits (${installedRetired.join(', ')}); run \`npm ci\` and build again`
  )
  process.exit(1)
}

const dir = new URL('../build/client/_app/immutable/chunks/', import.meta.url)
const jsFiles = readdirSync(dir).filter(name => name.endsWith('.js'))
const markerHits = []
const peerPinsHits = []
const retiredHits = []
const completeHits = []
for (const name of jsFiles) {
  const content = readFileSync(new URL(name, dir), 'utf8')
  const hasMarker = content.includes(MARKER)
  const hasPins = hasGcPeerPins(content)
  const retired = findRetiredSeqAdvanceEdits(content)
  if (hasMarker) markerHits.push(name)
  if (hasPins) peerPinsHits.push(name)
  if (retired.length) retiredHits.push(`${name}: ${retired.join(', ')}`)
  if (hasMarker && hasPins && !retired.length) completeHits.push(name)
}
if (retiredHits.length) {
  console.error(
    `vendor/check_build.mjs: the built client still carries retired sequence-advancing edits (${retiredHits.join('; ')}); run \`npm ci\` and build again`
  )
  process.exit(1)
}
if (!markerHits.length) {
  console.error('vendor/check_build.mjs: the built client lacks the carried @firebase/firestore patch (Change 1 marker); run `npm ci` and build again')
  process.exit(1)
}
if (!peerPinsHits.length) {
  console.error(
    'vendor/check_build.mjs: the built client lacks the carried @firebase/firestore GC peer-advertised-target sparing patch (Change 2); run `npm ci` and build again'
  )
  process.exit(1)
}
if (!completeHits.length) {
  console.error(
    `vendor/check_build.mjs: no single built client chunk carries all @firebase/firestore patches (marker=${markerHits.join(',')}, peerPins=${peerPinsHits.join(',')})`
  )
  process.exit(1)
}
console.log(
  `vendor/check_build.mjs: the carried @firebase/firestore patches (watch-bounded read time + GC peer-advertised-target sparing) are in the built client (${completeHits.join(', ')})`
)
