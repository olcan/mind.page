// The decision of a sign-in that may reload a stalled page ONCE: the body of signInRecovering in
// helpers.ts, kept apart from Playwright so that tests/unit can drive it with a clock of its own
// (tests/unit/signin_recovery.spec.ts)

// what one look at the page shows; null where the page gave no answer in time (a navigation under way)
export type SignInLook = {
  ready: boolean // the app is initialized and writable: the sign-in is complete
  eligible: boolean // a document that the one reload may replace (see signInLookOf)
} | null

// the look itself, run IN THE PAGE on its window (helpers.ts evaluates this function's source
// there, so it reads nothing but its two arguments). A document is eligible for the reload where
// it is a REPLACEMENT of the one that submitted the sign-in (that one carries a mark of
// submitSignIn's; the app can clear its own pending mark on either document), Firebase names the
// expected user on it, its initialization has NOT begun (an initialized page, read-only or not,
// is another failure), and the app shows no dialog (its Firestore error, a permission dialog)
export function signInLookOf(w: any, uid: string): { ready: boolean; eligible: boolean } {
  const started = w._init_time > 0
  const auth = w.firebase && w.firebase.auth && w.firebase.auth.getAuth ? w.firebase.auth.getAuth(w.firebase) : null
  const user = auth && auth.currentUser ? auth.currentUser.uid : null
  const dialog = typeof w._modal_visible == 'function' ? !!w._modal_visible() : true
  return {
    ready: started && w._readonly === false,
    eligible: !w.__e2e_signin_submitted && !started && user === uid && !dialog,
  }
}

export type SignInWait = {
  who: string
  look: (timeoutMs: number) => Promise<SignInLook> // answers null where the page does not answer within the time
  reload: (timeoutMs: number) => Promise<void> // settles once the navigation has committed, or the time is over
  now: () => number
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  budgetMs: number // the whole wait: the app's own navigation, a stall, the one reload, and every look
  stallMs?: number // how long an eligible document may stay as it is before the reload (30 s)
  armed?: Promise<unknown> // where given, the stall's clock starts only once this has resolved
}

const WAITS = [100, 250, 500, 1000] // backed off, as Playwright's own polling is

// waits for the signed-in app: resolves to whether the page was reloaded (at most once), rejects
// once the budget is over, whatever a late look or a slow reload then shows. The reload needs
// `stallMs` without a break on an eligible document
export async function awaitSignedIn(o: SignInWait): Promise<boolean> {
  const stallMs = o.stallMs ?? 30_000
  const end = o.now() + o.budgetMs
  let reloaded = false
  let armed = !o.armed
  void o.armed?.then(
    () => void (armed = true),
    () => {}
  )
  let stalledSince: number | null = null
  for (let i = 0; ; i++) {
    const look = await o.look(end - o.now())
    const now = o.now()
    if (now >= end)
      throw new Error(`signIn: ${o.who} was not initialized within ${o.budgetMs} ms${reloaded ? ' (one reload after a stall included)' : ''}`)
    if (look?.ready) return reloaded
    if (!reloaded && armed && look?.eligible) {
      stalledSince ??= now
      if (now - stalledSince >= stallMs) {
        o.log(`signIn: ${o.who}'s signed-in page has not begun to initialize and shows no dialog after ${stallMs} ms: reloading it once`)
        await o.reload(end - now) // (a navigation that fails or does not commit in time rejects the sign-in with its own error)
        reloaded = true
        i = -1 // look again at once, then back off anew
        continue
      }
    } else stalledSince = null
    await o.sleep(Math.min(WAITS[Math.min(i, WAITS.length - 1)], end - now))
  }
}
