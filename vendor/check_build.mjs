// While the patched @firebase/firestore is carried (README.md beside this file), `npm run build`
// runs this after `vite build`: it stops the build unless the built client holds the patch's
// marker. Both builds of the package are version 4.17.1, and npm can keep the stock one in an
// existing node_modules without an error; the browser tests and a deploy build through this check.
import { readdirSync, readFileSync } from 'fs'

const MARKER = 'Seeded watch-bounded collection group read time'
const dir = new URL('../build/client/_app/immutable/chunks/', import.meta.url)
const hits = readdirSync(dir).filter(name => name.endsWith('.js') && readFileSync(new URL(name, dir), 'utf8').includes(MARKER))
if (!hits.length) {
  console.error('vendor/check_build.mjs: the built client lacks the carried @firebase/firestore patch; run `npm ci` and build again')
  process.exit(1)
}
console.log(`vendor/check_build.mjs: the carried @firebase/firestore patch is in the built client (${hits.join(', ')})`)
