// While the patched @firebase/firestore is carried (README.md beside this file), `npm run build`
// runs this after `vite build`: it stops the build unless the installed browser ESM chunk matches
// the carried build's SHA-256 (catching both stock and the earlier 2026-12-17 carry) AND a built
// client chunk holds the patch's marker. All builds of the package are version 4.17.1, so npm can
// keep the wrong one in an existing node_modules without an error; the browser tests and a deploy
// build through this check.
import { createHash } from 'crypto'
import { readdirSync, readFileSync } from 'fs'

const MARKER = 'Seeded watch-bounded collection group read time'
const EXPECTED_COMMON_ESM_SHA256 = '9d0c1ac87e1ee75b601890aefd7b132f50478b82dac11879bda21a5257bc2b88'

const distDir = new URL('../node_modules/@firebase/firestore/dist/', import.meta.url)
const indexEsm = readFileSync(new URL('index.esm.js', distDir), 'utf8')
const chunks = [...new Set([...indexEsm.matchAll(/\bfrom\s+['"](\.\/common-[^'"]+\.esm\.js)['"]/g)].map(m => m[1]))]
if (chunks.length !== 1) {
  console.error(`vendor/check_build.mjs: expected one browser common ESM chunk in @firebase/firestore, found ${chunks.length}`)
  process.exit(1)
}
const installedSha256 = createHash('sha256').update(readFileSync(new URL(chunks[0], distDir))).digest('hex')
if (installedSha256 !== EXPECTED_COMMON_ESM_SHA256) {
  console.error(
    `vendor/check_build.mjs: installed @firebase/firestore (${chunks[0]}, sha256 ${installedSha256}) does not match carried build (${EXPECTED_COMMON_ESM_SHA256}); run \`npm ci\` and build again`
  )
  process.exit(1)
}

const dir = new URL('../build/client/_app/immutable/chunks/', import.meta.url)
const hits = readdirSync(dir).filter(name => name.endsWith('.js') && readFileSync(new URL(name, dir), 'utf8').includes(MARKER))
if (!hits.length) {
  console.error('vendor/check_build.mjs: the built client lacks the carried @firebase/firestore patch; run `npm ci` and build again')
  process.exit(1)
}
console.log(`vendor/check_build.mjs: the carried @firebase/firestore patch is in the built client (${hits.join(', ')})`)
