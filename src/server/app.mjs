// express middleware stack shared by the dev server (vite plugin, see vite.config.ts), the
// production server (server.mjs) and the ssr cloud function; extracted from the sapper-era
// src/server.ts, which mounted sapper.middleware at the end (kit's handler is now mounted by the
// caller instead, and the page's session fields moved to src/routes/[[scope=pwa]]/+page.server.js)
import sirv from 'sirv'
import express from 'express'
import { createProxyMiddleware, fixRequestBody } from 'http-proxy-middleware'
import { isProxySecretPath, loadProxySecret } from './proxy_secret.mjs'
import { isLoopbackAddress } from '../host.js'
import compression from 'compression'
import cookieParser from 'cookie-parser'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import mime from 'mime'
import {
  canonicalizeHost,
  getHostDir,
  isProxyRequestAllowed,
  PROXY_OPT_IN_HEADER,
  secretMatches,
} from '../host.js'

const { NODE_ENV } = process.env
const dev = NODE_ENV === 'development' // NOTE: production for 'firebase serve'
const server_id = crypto.randomBytes(8).toString('hex')

const chokidar = dev ? (await import('chokidar')).default : null
const events = {} // recorded fs events for /watch/... requests

// initialize firebase admin client
// NOTE: Firebase ADMIN API is NOT to be confused with Firebase API
// see https://firebase.google.com/docs/reference/admin vs https://firebase.google.com/docs/reference
import { firebaseConfig } from '../../firebase-config.js'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { laneProject } from '../e2e_lanes.js'
// the DEFAULT admin app, shared by every server-side reader (the middleware below, the crawler
// content in $lib/server/content.js): under the e2e stack it binds to the lane's own project id
// (src/e2e_lanes.js: the lane is the PORT this server listens on); anywhere else PORT is not a
// lane port and the base project applies
initializeApp({
  ...firebaseConfig,
  projectId: laneProject(process.env.PORT, firebaseConfig.projectId),
})

// we allow numeric path prefixes /\d/ to allow multiple same-domain web apps on same device
// see https://stackoverflow.com/questions/51280821/multiple-pwas-in-the-same-domain
// optionally, digit can be followed by a letter (f, s, m, b, t) to indicate display mode
// fullscreen (f) hides status bar (though also inhibits app switching gestures)
// minimal-ui (m) always shows a thick chrome toolbar that is unnecessary w/ pull-to-reload gesture
// standalone (s) should hide chrome toolbar but may show if app navigates outside scope
// browser (b) runs in a regular browser tab or window
// translucent (t) is standalone with iOS black-translucent status bar and viewport-fit=cover (see hooks.server.js)
// see https://developer.mozilla.org/en-US/docs/Web/Manifest/display

const paths = []
for (let i = 0; i < 10; i++) {
  paths.push(`/${i}f/`) // fullscreen
  paths.push(`/${i}s/`) // standalone (default)
  paths.push(`/${i}m/`) // minimal-ui
  paths.push(`/${i}b/`) // browser
  paths.push(`/${i}t/`) // standalone with translucent iOS status bar
  paths.push(`/${i}/`) // default (standalone)
}
// display-only prefixes
paths.push('/f/')
paths.push('/s/')
paths.push('/m/')
paths.push('/b/')
paths.push('/t/')
// default global-scope standalone-display prefix
paths.push('/')

// the request's ORIGINAL host. behind firebase hosting the `host` header is the function's own
// host, so the forwarded header is what identifies the site the visitor asked for — every
// host-dependent decision must use this one derivation (a guard that read `host` directly simply
// never matched in production)
const requestHost = req =>
  canonicalizeHost(req.headers['x-forwarded-host'] || req.headers['host'] || req.headers[':authority'] || 'localhost')

// the ONE predicate for "this request is for the proxy", shared by the http gate and the upgrade
// guard. two spellings of the same idea is how a request can be refused by one and served by the
// other. deliberately BROADER than the middleware's own pathFilter: anything under /proxy/ is
// gated, whether or not the middleware would have proxied it
const isProxyPath = url => /^\/proxy\//.test(url ?? '')

// the secret presented by a request: the header, read once and STRIPPED from the request so
// nothing forwarded (the http request, its followed redirects, a WebSocket upgrade) carries the
// credential; a raw local tool (a Node upgrade included) sends the header, and no browser
// WebSocket caller of the proxy exists (design review 2), so there is no query form
const presentedSecret = req => {
  const header = req.headers[PROXY_OPT_IN_HEADER]
  delete req.headers[PROXY_OPT_IN_HEADER]
  return typeof header == 'string' ? header : undefined
}

// the localhost-only routes that serve HOST FILES (/file/, /file_abs/, /watch/) require the same
// secret (design 9.9; 7b-1 review B1: hiding the credential alone leaves other worker-hidden
// files readable through an unsandboxed server): a request without it is refused before any
// path is resolved, and the credential's own paths are refused under every alias besides
const isFileRouteAllowed = req => secretMatches(presentedSecret(req), proxySecret)

// the SCOPED mode of a fixture server (LOCAL_ROUTES_SCOPE, set for the e2e lane servers; 7b-2a
// review 1 R1): a server whose credential is the run's own and lives where a worker can read it
// serves its checkouts only, so its file routes serve only paths under the scope's roots (this
// checkout and the sibling mind.items checkout the gate's install and preview seam reads,
// path.delimiter-separated, symlinks resolved: never the checkouts' parent, whose other
// entries include the account mirror) and its proxy forwards only to loopback backends; the
// owner's servers run unscoped
const routesScopes = process.env.LOCAL_ROUTES_SCOPE
  ? process.env.LOCAL_ROUTES_SCOPE.split(path.delimiter)
      .filter(Boolean)
      .map(root => fs.realpathSync(root))
  : null
const withinScope = target => {
  if (!routesScopes) return true
  let resolved
  try {
    resolved = fs.realpathSync(target)
  } catch {
    resolved = path.resolve(target)
  }
  return routesScopes.some(root => resolved == root || resolved.startsWith(root + path.sep))
}
// the checkout a file or watch route names by its first segment (`/file/mind.items/<f>`, the
// app's preview of an installed item; `/file/mind.page/<f>`): the cwd's sibling by default (the
// owner's layout, external/mind.page beside external/mind.items). Under the scoped mode a scope
// root of that name wins, so a lane server in a checkout whose sibling is absent (a worktree
// with mind.page alone) serves the mind.items the gate names (MIND_ITEMS_DIR) instead of
// answering the preview with `not served`, which raised a modal that blocked a tasks row
// (2026-09-21)
const siblingPath = rel => {
  const [, name, rest = ''] = rel.match(/^\/([^/]+)(\/.*)?$/) ?? []
  const root = name && routesScopes?.find(root => path.basename(root) == name)
  return root ? root + rest : process.env['PWD'].replace('/mind.page', rel)
}
// the proxy's backend, one shared parser for the gate and the router (7b-2a review 2 B1): the
// first path segment after /proxy/ (a collapsed scheme slash repaired), a real URL parse, no
// user information (refused rather than parsed twice); null refuses the request
const proxyBackend = url => {
  const spelled = (url ?? '')
    .match(/^\/proxy\/((?:http|ws)s?:\/\/?[^/?#]+)/)?.[1]
    ?.replace(/((?:http|ws)s?:\/)([^/])/, '$1/$2') // in case double-forward-slash was dropped
  if (!spelled) return null
  let parsed
  try {
    parsed = new URL(spelled)
  } catch {
    return null
  }
  if (parsed.username || parsed.password) return null
  return parsed
}
const isProxyBackendAllowed = url => {
  const backend = proxyBackend(url)
  if (!backend) return false
  if (!routesScopes) return true
  const hostname = backend.hostname.replace(/^\[|\]$/g, '')
  return hostname == 'localhost' || isLoopbackAddress(hostname)
}

// the local-proxy gate in ONE place, so the http path and the upgrade path cannot drift. it reads
// the whole request (see isProxyRequestAllowed): the peer address, the request host, the origin,
// fetch metadata, and the per-host secret every caller must present (vault design
// mind_task_agents 9.7 and 9.9; the secret is consumed here and never forwarded)
let proxySecret // loaded by enableLocalProxy: the gate refuses everything until then
const isProxyAllowed = (req, socket) =>
  isProxyRequestAllowed({
    address: (socket ?? req.socket)?.remoteAddress,
    host: req.headers['host'],
    origin: req.headers['origin'],
    secFetchSite: req.headers['sec-fetch-site'],
    presented: presentedSecret(req),
    secret: proxySecret,
    secure: Boolean((socket ?? req.socket)?.encrypted),
  })

// the local proxy is not part of the app until a LOCAL server asks for it (see enableLocalProxy).
// the cloud function imports this module for its middleware stack and never calls that, so the
// arbitrary-target capability is not merely denied there — it is never constructed or mounted, and
// no frontend or socket topology change can restore it
let proxy
const proxyRouter = express.Router() // empty (a pass-through) until enableLocalProxy runs

// the unscoped servers' static assets; not constructed for a scoped one (sirv scans static/ at
// construction in production, and the scoped reader below serves those requests itself)
const staticAssets = routesScopes
  ? null
  : sirv('static', {
      dev,
      // maxAge: 365 * 24 * 3600, // cache for up to 1y (disabled in dev mode)
      dotfiles: true, // allow requests for .DS_Store to avoid 404 preventing "app" treatment on Android
    })

// an asset of the computed icon routes: in the scoped mode its target is checked like any other
const sendAsset = (res, target) => (withinScope(target) ? res.sendFile(target) : res.status(403).type('text/plain').send('not served'))

const scoped = express.Router()
scoped.use(
  proxyRouter,

  compression({ threshold: 0 }),
  // the scoped mode's static assets (review 2 B2, reviews 3-4): the file actually served is
  // selected HERE (the request's own path, or a directory's index.html), resolved, checked
  // against the scope and served; sirv, whose own selection follows symlinks and picks index and
  // extension candidates the request did not name, serves the unscoped servers only
  (req, res, next) => {
    if (staticAssets) return staticAssets(req, res, next)
    let target
    try {
      target = path.join(process.cwd(), 'static', decodeURIComponent(req.path))
    } catch {
      return res.status(400).type('text/plain').send('bad path')
    }
    const selected = [target, path.join(target, 'index.html')].find(candidate => {
      try {
        return fs.statSync(candidate).isFile()
      } catch {
        return false
      }
    })
    if (!selected) return next()
    if (!withinScope(selected)) return res.status(403).type('text/plain').send('not served')
    res.sendFile(selected, { dotfiles: 'allow' })
  },

  // serve dynamic manifest, favicon.ico, apple-touch-icon (in case browser does not load main page or link tags)
  // NOTE: /favicon.ico requests are NOT being sent to 'ssr' function by firebase hosting meaning it can ONLY be served statically OR redirected, so we redirect to /icon.png for now (see config in firebase.json).
  (req, res, next) => {
    // console.debug('handling path', req.path)
    // http/2 requests (e.g. the vite 8 dev server) carry :authority instead of a host header
    const hostport = req.headers['x-forwarded-host'] || req.headers['host'] || req.headers[':authority'] || 'localhost'
    const hostname_orig = hostport.replace(/:\d+$/, '')
    // note globalThis.hostname is used in index.svelte on server side
    const hostname = (globalThis.hostname = requestHost(req))
    const hostdir = getHostDir(hostname)
    // serve /manifest.json from any path (to allow scoping in manifest)
    if (req.path.endsWith('/manifest.json')) {
      const scope = req.originalUrl.replace(/manifest\.json[?]?.*$/, '')
      res.json({
        scope: scope,
        // NOTE: start_url is not allowed to be outside scope, and if there is redirect it can force address bar for app
        start_url: scope,
        name: hostname_orig + scope.slice(0, -1),
        short_name: hostname_orig + scope.slice(0, -1),
        display: scope.includes('f')
          ? 'fullscreen'
          : scope.includes('s') || scope.includes('t')
            ? 'standalone'
            : scope.includes('m')
              ? 'minimal-ui'
              : scope.includes('b')
                ? 'browser'
                : 'standalone',
        background_color: '#111',
        theme_color: '#111',
        icons: [
          {
            src: hostdir + '/apple-touch-icon.png',
            sizes: '180x180',
            type: 'image/png',
          },
          {
            src: hostdir + '/android-chrome-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: hostdir + '/android-chrome-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      })
    } else if (req.path == '/apple-touch-icon.png') {
      sendAsset(res, process.env['PWD'] + '/static/' + hostdir + req.path)
    } else if (req.path == '/favicon.ico') {
      sendAsset(res, process.env['PWD'] + '/static/' + hostdir + req.path)
    } else if (req.path == '/icon.png') {
      sendAsset(res, process.env['PWD'] + '/static/' + hostdir + '/favicon.ico')
    } else if (req.path == '/.well-known/appspecific/com.chrome.devtools.json') {
      res.status(204).end() // chrome devtools probes this on every load; a 404 is noise in dev logs
    } else if (req.path == '/server_id') {
      res.status(200).contentType('text/plain').send(server_id)
    } else if (hostname == 'localhost' && req.path.startsWith('/file/')) {
      if (!isFileRouteAllowed(req)) return res.status(403).type('text/plain').send('not served')
      const target = siblingPath(req.path.slice(5))
      if (isProxySecretPath(target) || !withinScope(target))
        return res.status(403).type('text/plain').send('not served')
      res.sendFile(target)
    } else if (hostname == 'localhost' && req.path.startsWith('/file_abs/')) {
      if (!isFileRouteAllowed(req)) return res.status(403).type('text/plain').send('not served')
      const abspath = req.path.slice(9)
      // the proxy's credential is never served, under any alias of its path (design 9.9)
      if (isProxySecretPath(abspath) || !withinScope(abspath))
        return res.status(403).type('text/plain').send('not served')
      // res.sendFile(abspath)
      fs.readFile(abspath, 'utf8', (err, data) => {
        if (err) {
          console.error(err)
          res.status(400).send('could not find ' + abspath + ';' + err)
        } else {
          res.type(mime.getType(abspath))
          res.send(data)
        }
      })
    } else if (hostname == 'localhost' && req.path.startsWith('/watch/') && chokidar) {
      if (!isFileRouteAllowed(req)) return res.status(403).type('text/plain').send('not served')
      const [, client_id, req_path] = req.path.match(/^\/watch\/(\d+?)(\/.+)$/) ?? []
      if (!client_id || !req_path) {
        console.warn('invalid watch path ' + req.path)
        res.status(400).send('invalid watch path ' + req.path)
        return
      }
      const watch_path = siblingPath(req_path)
      const key = client_id + ':' + watch_path
      if (!events[key]) {
        events[key] = []
        chokidar.watch(watch_path, { ignoreInitial: true, ignored: /(^|[\/\\])\../ }).on('all', (event, path) => {
          if (path.length > watch_path.length) path = path.replace(watch_path, '')
          events[key].push({ event, path })
        })
        console.log(`server watching ${req_path} for client ${client_id}`)
      }
      res.json(events[key])
      events[key] = []
    } else if (hostname == 'localhost' && req.path == '/preview') {
      const html = `<!doctype html><html lang=en><head><meta charset=utf-8><title>preview</title><script>document.open('text/html');document.write(localStorage.getItem('mindpage_preview_html') ?? 'missing html');document.close()</script></head></html>`
      res.status(200).contentType('text/html').send(html)
    } else if (req.path.startsWith('/user/')) {
      const uid = req.path.match(/^\/user\/(\w+?)$/)?.pop()
      if (!uid) return res.status(400).send('invalid user path ' + req.path)
      getFirestore()
        .collection('users')
        .doc(uid)
        .get()
        .then(doc => {
          const data = doc.data() ?? {} // missing user doc
          const name = data.mindpageDisplayName || data.displayName || '' // empty if no display name
          res.status(200).contentType('text/plain').send(name)
        })
        .catch(e => {
          // NOTE: on dev server, admin credentials require `gcloud auth application-default login`
          console.error(`could not retrieve user path ${req.path}:`, e)
          return res.status(400).send('could not retrieve user path ' + req.path)
        })
    } else {
      next()
    }
  },

  // parse cookies
  cookieParser(),
  (req, res, next) => {
    res.cookie = req.cookies['__session'] || ''
    // enable cross-origin isolated state, see https://web.dev/coop-coep/
    // enables advanced features (e.g. SharedArrayBuffer), self.crossOriginIsolated === true
    // res.set('Cross-Origin-Embedder-Policy', 'require-corp')
    // res.set('Cross-Origin-Opener-Policy', 'same-origin')
    next()
  },

  // parse json in request body (if any)
  express.json(),

  // handle POST for webhooks
  (req, res, next) => {
    if (req.path == '/webhooks') {
      console.log(`received /webhooks for user '${req.query.user}'`, req.body)
      if (req.query.crc_token && req.query.crc_key) {
        // handle twitter webhook challenge
        // see https://developer.twitter.com/en/docs/twitter-api/enterprise/account-activity-api/guides/securing-webhooks
        res.json({
          response_token:
            'sha256=' + crypto.createHmac('sha256', req.query.crc_key).update(req.query.crc_token).digest('base64'),
        })
        return
      }
      if (!req.query.user) {
        res.status(400).send('webhook missing user parameter')
        return
      }
      getFirestore()
        .collection('webhooks')
        .add({
          time: Date.now(), // to allow time range queries and cutoff (e.g. time>now)
          user: req.query.user,
          source: req.query.source ?? null,
          body: req.body,
        })
      res.status(200).end()
    } else {
      next()
    }
  },

  // handle POST for github_webhooks
  (req, res, next) => {
    if (req.path == '/github_webhooks') {
      console.log('received /github_webhooks', req.body)
      getFirestore().collection('github_webhooks').add({
        time: Date.now(), // to allow time range queries and cutoff (e.g. time>now)
        body: req.body,
      })
      res.status(200).end()
    } else {
      next()
    }
  },
)

// the stack is mounted at the root and again at the pwa scope prefixes, which strip the prefix so
// that e.g. /2f/apple-touch-icon.png resolves within the scope (express 5 no longer accepts '/'
// inside a path array, hence the separate root mount)
const app = express()
app.use(scoped)
app.use(
  paths.filter(path => path != '/'),
  scoped,
)

app.set('trust proxy', true) // trust first proxy for ip, see https://stackoverflow.com/a/14631683

// for use as handler in functions.ts
// WebSocket upgrades never pass through the express stack, and a guard that only destroys the
// client socket does not prevent the proxy's own listener from running — node invokes every
// listener, so the outbound request still happened (blind SSRF, with cookies forwarded). the
// proxy therefore registers NO listener of its own (ws:false above) and this is the only path to
// it: reject unless the request is for the proxy AND the real remote address is loopback, and
// only then hand it to the proxy explicitly. install on every LOCAL server that serves this app;
// the cloud function has no server here and must not expose an arbitrary-target proxy at all
// mounts the LOCAL-ONLY proxy. called by the standalone server and the vite dev/preview servers;
// NEVER by the cloud function, which is why the function's stack does not merely refuse the
// arbitrary-target proxy but never builds it (round-19 finding 6: denial by socket address is a
// property of the current frontend topology, not of the code)
export function enableLocalProxy() {
  if (proxy) return // idempotent: server.mjs starts both an http and an https server
  // the per-host secret first (design 9.9): created under this HOME when missing; a server that
  // cannot read one does not come up with an open proxy
  proxySecret = loadProxySecret({ create: true })
  // the generic proxy is LOCAL-ONLY. it returns an arbitrary backend's body and content type
  // under our own origin, which makes it, on any deployed host:
  //   - an attacker-controlled same-origin document: a backend returning HTML with script became
  //     a mind.page page, with access to localStorage (the encryption secret included)
  //   - unrestricted server-side request forgery: it reached the cloud metadata service and
  //     returned the function's own service-account OAuth token to any internet client
  //   - a cookie forwarder: browser cookies for our origin were sent to the chosen backend
  // stripping response headers cannot repair any of that; the endpoint itself is the capability.
  // the gate is the REMOTE ADDRESS, never a header: x-forwarded-host and friends are supplied by
  // the client, and an earlier host-based guard was both spoofable and (behind firebase hosting)
  // simply wrong. deployed requests arrive from the hosting frontend, so only genuine loopback
  // callers — local dev and the e2e stack — keep the CORS bypass

  // set up generic http proxy, see https://github.com/chimurai/http-proxy-middleware
  // backend protocol://host:port is extracted from first path segment, as in /proxy/<backend>/<path>
  // redirects are followed instead of exposed to server for robust CORS bypass
  // note // in https?:// can be rewritted to / by browser or intemediaries
  // websockets can also be proxied
  proxy = createProxyMiddleware({
    changeOrigin: true,
    pathFilter: path => /^\/proxy\/(?:http|ws)s?:\/\/?.+$/.test(path),
    pathRewrite: (path, _req) => {
      path = path.replace(/^\/proxy\/(?:http|ws)s?:\/\/?[^/?#]+/, '')
      if (!path.startsWith('/')) path = '/' + path
      // console.debug('proxy path', path)
      return path
    },
    router: req => {
      // the same parse as the gate's (review 2 B1): the destination is what was authorized
      const backend = proxyBackend(req.url)
      return `${backend.protocol}//${backend.host}`
    },
    on: {
      proxyReq: (proxyReq, req) => {
        // note this fixes missing body issue in some cases (e.g. to tiny0.duckdns.org) but not in all cases (e.g. claude) and in fact can conceal the missing body error (e.g. for claude, which returns simply 400 with html that says only "cloudflare"); we have confirmed the body is "fixed" in both cases and there is no need to call proxyReq.end (as some do) so the problem must be about something else (vs "concealed" missing body), likely a security/cors issue with intentionally obscured responses
        // see https://github.com/chimurai/http-proxy-middleware?tab=readme-ov-file#intercept-and-manipulate-requests
        // also https://github.com/chimurai/http-proxy-middleware/issues/40
        // also https://github.com/chimurai/http-proxy-middleware/blob/45fce2ccb80b8617773b92a8dc563767fb7e2a61/src/handlers/fix-request-body.ts#L9
        fixRequestBody(proxyReq, req) // see http-proxy-middleware > dist > handlers > fix-request-body.js
        // console.debug(proxyReq.headers)
      },
      proxyRes: proxyRes => {
        // belt and braces alongside the express-layer strip above
        delete proxyRes.headers['service-worker-allowed']
      },
      // error: (error, req, res, target) => console.error(error),
    },
    // follow redirects (instead of exposing to browser w/ potential CORS issues); NOT in the
    // scoped mode (review 2 B1): a followed redirect would leave the loopback backends the
    // scope allows, so a scoped server returns the redirect to its caller instead
    followRedirects: !routesScopes,
    // NO automatic websocket listener: with ws:true the middleware registers its own 'upgrade'
    // listener on the server, and a guard that merely destroys the client socket does NOT stop it
    // — node keeps calling later listeners, so the proxy still resolved the target, opened the
    // outbound connection and forwarded cookies. blind SSRF with the response hidden is still
    // SSRF. upgrades go through guardProxyUpgrades, which calls proxy.upgrade() only when allowed
    ws: false,
    // logger: console,
  })
  proxyRouter.use((req, res, next) => {
    if (!isProxyPath(req.url)) return next()
    if (isProxyAllowed(req) && isProxyBackendAllowed(req.url)) return next()
    res.status(403).type('text/plain').send('proxy is not available')
  }, proxy)
}

export function guardProxyUpgrades(server) {
  server.on('upgrade', (req, socket, head) => {
    if (!isProxyPath(req.url)) return
    // the ORIGIN matters as much as the address here: a WebSocket has no CORS response gate, so
    // a hostile page's handshake to 127.0.0.1 completed and the outbound request happened even
    // though the page could never read the reply
    if (!isProxyAllowed(req, socket) || !isProxyBackendAllowed(req.url)) return socket.destroy()
    if (!proxy) return socket.destroy() // no proxy on this server: refuse, never leave it hanging
    proxy.upgrade(req, socket, head) // no optional call: a missing upgrade must fail loudly
  })
  return server
}

export { app as middleware, server_id }
