import { env } from '$env/dynamic/private'
import { pageContent } from '$lib/server/content.js'
import { canonicalizeHost } from './host.js'
import { vendorShell } from './server/vendor_shell.js'

// injects the server-rendered content for crawlers, link unfurlers and no-javascript visitors
// directly into the page html (see the placeholder in app.html): unlike load data it is not
// serialized into the hydration payload or re-rendered by the client, which would roughly double
// the page and cost hydration work; the app removes the node on boot (see +page.js)
const TRANSLUCENT_PATH = /^\/\d?t\/$/
const STATUS_BAR_META = '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />'

export async function handle({ event, resolve }) {
  const isPwaRoute = Boolean(event.route.id?.includes('scope=pwa'))
  let content = null
  if (isPwaRoute) {
    const hostname = canonicalizeHost(
      event.request.headers.get('x-forwarded-host') ?? event.request.headers.get('host') ?? event.url.host
    )
    content = await pageContent({ url: event.url, cookie: event.cookies.get('__session'), hostname })
  }
  const translucent = isPwaRoute && TRANSLUCENT_PATH.test(event.url.pathname)
  event.locals.meta = content?.meta ?? null
  const response = await resolve(event, {
    // the placeholder comment stays in place (content is inserted after it): removing comments in
    // transformPageChunk draws a dev warning since svelte hydration relies on comment markers.
    // the replacement MUST be a function: as a string, '$&', "$'" and '$`' in the item-authored
    // content are substitution patterns — "$'" splices in everything after the placeholder, so an
    // item containing it duplicated the app container INSIDE the injected block, which the app
    // removes on boot (see +page.js), leaving the real container empty and the app rendering into
    // a detached tree (every item then measures zero height and rendering never completes)
    // a vendoring server (VENDOR_DIR: a lane server of the e2e gate) serves the shell with its cdn
    // origins pointed at its own /vendor/ route (src/server/vendor_shell.js); every other server,
    // the cloud function included, serves the shell as written; a `t` start address (/t/, /0t/..
    // /9t/) marks <html> with data-translucent and adds viewport-fit=cover and the iOS
    // black-translucent status bar tag in the head
    transformPageChunk: ({ html }) => {
      let page = html
      if (translucent) {
        page = page
          .replace(/<html(?=[\s>])/, '<html data-translucent')
          .replace(/(<meta name="viewport" content="[^"]*)(" \/>)/, '$1,viewport-fit=cover$2')
          .replace(/(<meta name="apple-mobile-web-app-capable" content="yes" \/>)/, `$1\n    ${STATUS_BAR_META}`)
      }
      if (content) page = page.replace('<!--ssr-content-->', () => '<!--ssr-content-->' + content.html)
      return env.VENDOR_DIR ? vendorShell(page) : page
    },
  })
  // name the charset on the page response header so the document's encoding does not depend on the
  // parser reaching <meta charset>: a stylesheet of this app was once decoded as windows-1252 on
  // the owner's page (2026-11-22), and a preload made from the Link header before the tag is read
  // is the suspected path, not an established one (this header's independent effect is unknown)
  const type = response.headers.get('content-type')
  if (type && /^text\/html(?:\s*;|$)/i.test(type.trim()) && !/;\s*charset\s*=/i.test(type)) {
    response.headers.set('content-type', `${type.trim().replace(/;\s*$/, '')}; charset=utf-8`)
  }
  return response
}
