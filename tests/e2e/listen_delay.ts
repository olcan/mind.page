// A DIAGNOSTIC, not part of the gate: holds back the reloaded page's first streaming Listen
// response, the condition under which the Firestore emulator lost the initial acknowledgement of a
// large replay while the SDK's long-polling auto-detection was on (the vault's issue on the admin
// lane's reload row has the account). The admin lane's large-account row uses it only when
// MIND_LISTEN_DELAY is set. With emulatorFirestoreSettings (src/e2e_lanes.js) taken out, and a
// handshake faster than a quarter of the hold, that row then fails at its confirmation; with a
// slow handshake the detection does not fire and the diagnostic shows nothing
import http from 'http'
import type { Page } from '@playwright/test'

export type ListenDelay = {
  delayed: boolean // the route took the first `GET ...AID=0&CI=0`
  delivered: boolean // the whole burst (through the global NO_CHANGE after CURRENT) was fulfilled
  fellBack: boolean // the page asked again with `AID=0&CI=1`: the switch to long polling
  welcomeTimeouts: string[] // the app's lines of a welcome on an unconfirmed corpus (not a failure by themselves)
  stop: () => Promise<void>
}

type ListenBurst = { status: number; headers: Record<string, string>; body: Buffer; complete: boolean }

// the emulator's first burst of a Listen stream, asked for from node with the page's own request:
// read until the target's CURRENT and the global NO_CHANGE after it have arrived as complete
// length-prefixed frames (`complete`), or until the response ends
function firstListenBurst(url: string, reqHeaders: Record<string, string>): Promise<ListenBurst> {
  return new Promise<ListenBurst>((resolveUpstream, rejectUpstream) => {
    let settled = false
    let textSoFar = ''
    let sawCurrent = false
    const timer = setTimeout(() => {
      reqOut.destroy()
      fail(new Error('timed out waiting for the emulator\'s first Listen burst'))
    }, 15_000)
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectUpstream(err)
    }
    const finish = (res: http.IncomingMessage, body: Buffer, complete: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(res.headers)) {
        if (!v || k.toLowerCase() === 'transfer-encoding' || k.toLowerCase() === 'content-length') continue
        headers[k] = Array.isArray(v) ? v.join(', ') : v
      }
      reqOut.destroy()
      resolveUpstream({ status: res.statusCode ?? 200, headers, body, complete })
    }
    const reqOut = http.get(url, { headers: reqHeaders }, res => {
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        textSoFar += chunk
        let pos = 0
        let sawGlobalSync = false
        while (pos < textSoFar.length) {
          const nl = textSoFar.indexOf('\n', pos)
          if (nl === -1) break
          const len = Number(textSoFar.slice(pos, nl))
          if (!Number.isFinite(len) || len < 0 || nl + 1 + len > textSoFar.length) break
          const frame = textSoFar.slice(nl + 1, nl + 1 + len)
          pos = nl + 1 + len
          if (frame.includes('"CURRENT"')) sawCurrent = true
          if (sawCurrent && /"targetChange":\{"resumeToken":"[^"]+","readTime":/.test(frame)) sawGlobalSync = true
        }
        if (sawGlobalSync) finish(res, Buffer.from(textSoFar.slice(0, pos), 'utf8'), true)
      })
      res.on('end', () => finish(res, Buffer.from(textSoFar, 'utf8'), false))
      res.on('error', fail)
    })
    reqOut.on('error', fail)
  })
}

// routes the page's FIRST `GET .../Firestore/Listen/channel?...AID=0&CI=0` through this process:
// the request is made from node (so the emulator sends its whole replay), read until the target's
// CURRENT and the global NO_CHANGE after it have arrived as complete length-prefixed frames, held
// for `holdMs`, then fulfilled with that burst
export async function delayFirstListen(page: Page, holdMs = 400): Promise<ListenDelay> {
  const pattern = /Firestore\/Listen\/channel/
  const state: ListenDelay = { delayed: false, delivered: false, fellBack: false, welcomeTimeouts: [], stop: () => page.unroute(pattern).catch(() => {}) }
  page.on('console', m => {
    if (/corpus settled: timeout|welcome hooks on an unconfirmed corpus/.test(m.text())) state.welcomeTimeouts.push(m.text())
  })
  await page.route(pattern, async route => {
    const req = route.request()
    const url = req.url()
    if (req.method() === 'GET' && url.includes('AID=0') && url.includes('CI=1')) state.fellBack = true
    if (state.delayed || req.method() !== 'GET' || !url.includes('AID=0') || !url.includes('CI=0')) return route.continue()
    state.delayed = true
    const reqHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers())) if (k.toLowerCase() !== 'accept-encoding') reqHeaders[k] = v
    const upstream = await firstListenBurst(url, reqHeaders)
    await new Promise(r => setTimeout(r, holdMs))
    try {
      await route.fulfill({ status: upstream.status, headers: upstream.headers, body: upstream.body })
      state.delivered = upstream.complete
    } catch {
      // (the page gave the request up meanwhile: `delivered` stays false)
    }
  })
  return state
}

export type ListenLoss = {
  lost: boolean // the route answered with a burst from which the acknowledgement of the listen was taken out
  consumed: Promise<void> // resolves when the page asks on, in the same session, with that burst's last array id: it took the burst whole
  wasConsumed: () => boolean
  stop: () => Promise<void>
}

// the burst's frames (`<length>\n[[id,[payload]],...]`) without the arrays that acknowledge a
// listen (a target change of type ADD), and the last array id left; null where the burst has no
// such array
function withoutListenAck(body: string): { body: string; lastId: number } | null {
  let out = ''
  let pos = 0
  let dropped = 0
  let lastId = -1
  while (pos < body.length) {
    const nl = body.indexOf('\n', pos)
    const len = Number(body.slice(pos, nl))
    const arrays = JSON.parse(body.slice(nl + 1, nl + 1 + len)) as [number, [{ targetChange?: { targetChangeType?: string } } | string]][]
    pos = nl + 1 + len
    const kept = arrays.filter(([, [payload]]) => typeof payload == 'string' || payload.targetChange?.targetChangeType !== 'ADD')
    dropped += arrays.length - kept.length
    if (!kept.length) continue
    lastId = kept[kept.length - 1][0]
    const frame = JSON.stringify(kept)
    out += `${frame.length}\n${frame}`
  }
  return dropped ? { body: out, lastId } : null
}

// PART OF THE GATE (one row of the admin lane): answers the page's first streaming Listen request
// made after `armed()` turns true with the emulator's own first burst MINUS the acknowledgement of
// the listen. That is what the signed-in page got in two red gates of the sign-in stall (their
// streams began after the acknowledgement): the SDK then disregards the target's documents and
// raises no snapshot. The response here is finite, so the page asks on at once, in the same
// session, with the burst's last array id: the witness that it took the burst (`consumed`)
export async function loseFirstListenAck(page: Page, armed: () => boolean): Promise<ListenLoss> {
  const pattern = /Firestore\/Listen\/channel/
  let taken = false
  let session: string | null = null
  let lastId = -1
  let consumed = false
  let resolveConsumed = () => {}
  const state: ListenLoss = {
    lost: false,
    consumed: new Promise<void>(resolve => (resolveConsumed = resolve)),
    wasConsumed: () => consumed,
    stop: () => page.unroute(pattern).catch(() => {}),
  }
  await page.route(pattern, async route => {
    const req = route.request()
    const url = req.url()
    const params = new URL(url).searchParams
    if (state.lost && req.method() === 'GET' && params.get('SID') === session && params.get('AID') === String(lastId)) {
      consumed = true
      resolveConsumed()
    }
    if (taken || req.method() !== 'GET' || params.get('AID') !== '0' || params.get('CI') !== '0') return route.continue()
    // a first burst asked for before `armed()` is HELD, never answered: the page before the
    // sign-in's own reload must not receive the query's documents. The persistent cache would keep
    // them, the reloaded page would ask with a resume token and start from the cache, and nothing
    // would stall (a red gate of 2026-12-07, on a busy machine). The reload ends that page and its
    // request; the reloaded page's own request comes after the line that arms (`armed`)
    if (!armed()) return
    taken = true
    const reqHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers())) if (k.toLowerCase() !== 'accept-encoding') reqHeaders[k] = v
    const upstream = await firstListenBurst(url, reqHeaders)
    const without = upstream.complete ? withoutListenAck(upstream.body.toString('utf8')) : null
    if (without) {
      session = params.get('SID')
      lastId = without.lastId
      state.lost = true // (set before the answer: the page's next request can come before fulfill returns)
    }
    try {
      await route.fulfill({ status: upstream.status, headers: upstream.headers, body: without?.body ?? upstream.body })
    } catch {
      state.lost = false // (the page gave the request up meanwhile)
    }
  })
  return state
}
