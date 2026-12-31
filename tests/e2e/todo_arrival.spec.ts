import { expect, test, type Page } from '@playwright/test'
import { firestore, install, interceptMindItems, loadUser, secretFor, waitForApp, type TestUser } from './helpers.js'
import { PHRASE, cleanupUsers, enterPhrase, loaded, savedId, writeStore as writeStoreFor } from './tasks_helpers.js'

// Body-layout regression for the tab-local arrival hold in `#todoer`:
// one observing window after welcome with a stable baseline receives a bridge-composed delegated
// todo directly via Firestore, observes both mounted widgets redrawing with the item in the corpus
// and no projection yet, then receives `global_store_<id>`. Asserts neither list shows the id
// during the gap, ready `_badge_count()` stays at its numeric baseline, the local pin main order
// matches its before-arrival value, and once the projection arrives the row lands only in delegated
// with no pending command.
test.setTimeout(180_000)

const ARRIVAL_USER: TestUser = {
  uid: 'todo_arrival_e2e',
  displayName: 'Todo Arrival Test',
  email: 'todo_arrival@e2e.test',
}
const ARRIVAL_SECRET = secretFor(ARRIVAL_USER, PHRASE)

const BRIDGE_TODO_TEXT = [
  '#todo [delegated] ship arrival check',
  '<!--inert-->',
  'request',
  'Verify newly created delegated todos wait for their task record before entering a list.',
  '<!--/inert-->',
  '#_agent/vault',
  '',
].join('\n')

type WidgetKind = 'main' | 'delegated' | 'snoozed'

type RenderSample = {
  kind: WidgetKind
  ids: string[]
  hasTarget: boolean
  inCorpus: boolean
  hasProjection: boolean
  badge: number | null
}

type WatcherRecord = {
  errors: string[]
  pageErrors: string[]
  dialogs: string[]
}

const cleanup = () => cleanupUsers([ARRIVAL_USER])

test.beforeAll(cleanup)
test.afterAll(cleanup)

function attachCrashWatchers(page: Page, rec: WatcherRecord) {
  page.on('dialog', dialog => {
    if (dialog.type() != 'beforeunload') rec.dialogs.push(`${dialog.type()}: ${dialog.message()}`)
    void dialog.accept()
  })
  page.on('pageerror', err => rec.pageErrors.push(`pageerror: ${err.message}`))
}

function attachConsoleWatcher(page: Page, rec: WatcherRecord) {
  page.on('console', msg => {
    if (
      msg.type() == 'error' &&
      !/ERR_NAME_NOT_RESOLVED|#template\/example|missing (?:hidden tag: #)?(?:dependencies: )?agent\/vault/.test(msg.text())
    ) {
      rec.errors.push(msg.text())
    }
  })
}

const allSaved = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), {
      message: 'all items saved',
      timeout: 60_000,
    })
    .toBe(true)

const readBadgeCount = (page: Page) =>
  page.evaluate(() => {
    const todoer = window._item('#todoer', true) as { eval?: (code: string) => unknown } | null
    const value = todoer?.eval?.('_badge_count()')
    return typeof value == 'number' ? value : null
  })

const readLocalPinMainOrder = (page: Page) =>
  page.evaluate(() => {
    const widget = [...document.querySelectorAll('.todoer-widget')].find(
      w => !w.closest('#cache-div, .column.hidden, .super-container.hidden')
    )
    const pinItemId = widget?.closest('[data-item-id]')?.getAttribute('data-item-id')
    if (!pinItemId) return null
    const proxy = window._item('id:' + pinItemId, true) as { _global_store?: { _todoer?: Record<string, unknown> } } | null
    const order = proxy?._global_store?._todoer?.['#todo']
    return typeof order == 'string' ? order : null
  })

test('a newly received bridge-composed delegated todo stays out of both lists until its task record arrives, then lands in delegated', async ({
  page,
}) => {
  const rec: WatcherRecord = { errors: [], pageErrors: [], dialogs: [] }
  attachCrashWatchers(page, rec)

  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
  await loadUser(page, ARRIVAL_USER)
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await expect.poll(() => savedId(page, '#todoer'), { message: '#todoer installed and saved', timeout: 60_000 }).toBeTruthy()
  await allSaved(page)
  // Attach console error capture right before the post-install reload (skipping only transient
  // `/_install todoer` ordering warnings for `#util/core/*` before `#util/core` is created).
  attachConsoleWatcher(page, rec)
  await page.reload()
  await loaded(page)
  expect(await page.evaluate(() => window._scroller_mode), 'old Body layout').toBe('body')

  // Mount main + delegated widgets and establish a settled baseline todo, local pin main order, and ready badge count.
  await page.evaluate(() => (window._item('#todoer') as unknown as { eval: (code: string) => unknown }).eval('create_pinned_item()'))
  await expect.poll(() => page.locator('.todoer-widget').count(), { message: 'main and delegated widgets mounted', timeout: 30_000 }).toBe(2)
  await page.evaluate(() => window._create('#arr_base\n#todo baseline main task'))
  await allSaved(page)
  const baseId = await savedId(page, '#arr_base')
  expect(baseId, 'baseline todo saved id').toBeTruthy()
  await expect
    .poll(() => readLocalPinMainOrder(page), { message: 'local pin main order before arrival equals baseline id', timeout: 30_000 })
    .toBe(baseId)
  const localPinOrderBefore = await readLocalPinMainOrder(page)
  const baselineBadge = 1
  await expect
    .poll(() => readBadgeCount(page), { message: 'ready numeric badge baseline', timeout: 30_000 })
    .toBe(baselineBadge)
  await allSaved(page)

  // Preallocate the visible item id and chain `_todoer_after_render` before any remote write.
  const todoRef = firestore().collection('items').doc()
  const todoId = todoRef.id
  const storeRef = firestore().collection('items').doc()

  let hookInstalled = false
  try {
    await page.evaluate(targetId => {
      type WidgetEl = HTMLElement & { _delegated?: boolean; _snoozed?: boolean }
      type AfterFn = ((wg?: WidgetEl, members?: Iterable<string> | null) => void) | null | undefined
      const w = window as unknown as {
        _todoer_after_render?: AfterFn
        __arrivalPrevAfter?: AfterFn
        __arrivalRenders?: RenderSample[]
        __arrivalGapBadges?: number[]
        _item: (ref: string, silent?: boolean) => { _global_store?: { _agent?: { state?: unknown } }; eval?: (code: string) => unknown } | null
      }
      const prevAfter = w._todoer_after_render
      const renders: RenderSample[] = []
      w.__arrivalPrevAfter = prevAfter
      w.__arrivalRenders = renders
      w.__arrivalGapBadges = []
      w._todoer_after_render = (wg?: WidgetEl, members?: Iterable<string> | null) => {
        prevAfter?.(wg, members)
        if (!wg || members == null) return
        const kind: WidgetKind = wg._delegated ? 'delegated' : wg._snoozed ? 'snoozed' : 'main'
        const ids = [...members]
        const item = w._item(targetId, true)
        const state = item?._global_store?._agent?.state
        const hasProjection = !!state && typeof state == 'object'
        const badgeVal = w._item('#todoer', true)?.eval?.('_badge_count()')
        renders.push({
          kind,
          ids,
          hasTarget: ids.includes(targetId),
          inCorpus: !!item,
          hasProjection,
          badge: typeof badgeVal == 'number' ? badgeVal : null,
        })
      }
    }, todoId)
    hookInstalled = true

    // Write encrypted bridge-composed item directly (matching `personal.spec.ts` direct write shape).
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const createdAt = Date.now()
    const cipher = await encryptWithSecret(
      JSON.stringify({ user: ARRIVAL_USER.uid, time: createdAt, text: BRIDGE_TODO_TEXT, attr: null }),
      ARRIVAL_SECRET
    )
    await todoRef.set({ user: ARRIVAL_USER.uid, time: createdAt, hidden: false, text: null, attr: null, cipher })

    // Wait until BOTH mounted widgets have redrawn with the id in the corpus and no projection yet
    // AND at least one numeric ready badge reading has been observed (sampling directly if a
    // concurrent snapshot briefly dropped `_server_current` during the redraws; stops immediately on
    // any numeric reading so an initial 2 is never polled away).
    await expect
      .poll(
        () =>
          page.evaluate(targetId => {
            const w = window as unknown as {
              __arrivalRenders?: RenderSample[]
              __arrivalGapBadges?: number[]
              _item: (ref: string, silent?: boolean) => { _global_store?: { _agent?: { state?: unknown } }; eval?: (code: string) => unknown } | null
            }
            const renders = w.__arrivalRenders ?? []
            const gap = renders.filter(r => r.inCorpus && !r.hasProjection)
            const main = gap.some(r => r.kind == 'main')
            const delegated = gap.some(r => r.kind == 'delegated')
            const direct = (w.__arrivalGapBadges ??= [])
            const hasRenderBadge = gap.some(r => typeof r.badge == 'number')
            if (main && delegated && !hasRenderBadge && direct.length == 0) {
              const item = w._item(targetId, true)
              const state = item?._global_store?._agent?.state
              if (item && !(state && typeof state == 'object')) {
                const badgeVal = w._item('#todoer', true)?.eval?.('_badge_count()')
                if (typeof badgeVal == 'number') direct.push(badgeVal)
              }
            }
            return {
              main,
              delegated,
              hasBadge: hasRenderBadge || direct.length > 0,
            }
          }, todoId),
        {
          message: 'both mounted widgets redrew with a numeric ready badge reading during the recordless gap',
          timeout: 15_000,
          intervals: [50, 100, 100, 200],
        }
      )
      .toEqual({ main: true, delegated: true, hasBadge: true })

    // Now write `global_store_<todoId>` via `writeStore`.
    await writeStoreFor(
      storeRef.id,
      `global_store_${todoId}`,
      { _agent: { state: { held: 'agent', reason: 'delegated', epoch: 0, rev: 1, updated: Date.now() } } },
      ARRIVAL_USER,
      ARRIVAL_SECRET
    )

    // Wait for settled delegated membership with projection present and no pending command.
    await expect
      .poll(
        () =>
          page.evaluate(targetId => {
            const widgets = [...document.querySelectorAll('.todoer-widget')].filter(
              w => !w.closest('#cache-div, .column.hidden, .super-container.hidden')
            ) as Array<HTMLElement & { _delegated?: boolean; _snoozed?: boolean }>
            const main = widgets.find(w => !w._delegated && !w._snoozed)
            const delegated = widgets.find(w => !!w._delegated)
            const mainRow = main?.querySelector(`.list > .list-item-container[data-id="${targetId}"]`) ?? null
            const delRow = delegated?.querySelector(`.list > .list-item-container[data-id="${targetId}"]`) ?? null
            return {
              inMain: !!mainRow,
              inDelegated: !!delRow,
              pending: delRow?.getAttribute('data-pending') ?? null,
            }
          }, todoId),
        { message: 'todo settled into delegated list with no pending command', timeout: 15_000, intervals: [50, 100, 200] }
      )
      .toEqual({ inMain: false, inDelegated: true, pending: null })

    const { renders, directGapBadges } = await page.evaluate(() => {
      const w = window as unknown as { __arrivalRenders?: RenderSample[]; __arrivalGapBadges?: number[] }
      return {
        renders: (w.__arrivalRenders ?? []).slice(),
        directGapBadges: (w.__arrivalGapBadges ?? []).slice(),
      }
    })
    const gapRenders = renders.filter(r => r.inCorpus && !r.hasProjection)
    const gapMain = gapRenders.filter(r => r.kind == 'main')
    const gapDelegated = gapRenders.filter(r => r.kind == 'delegated')
    const settledDelegated = renders.filter(r => r.hasProjection && r.kind == 'delegated')

    expect(gapMain.length, 'main widget redrew during recordless gap').toBeGreaterThan(0)
    expect(gapDelegated.length, 'delegated widget redrew during recordless gap').toBeGreaterThan(0)
    expect(
      gapMain.filter(r => r.hasTarget),
      'main widget must never include arriving todo during the recordless gap'
    ).toEqual([])
    expect(
      gapDelegated.filter(r => r.hasTarget),
      'delegated widget must never include arriving todo during the recordless gap (no provisional row)'
    ).toEqual([])
    expect(
      renders.filter(r => r.kind == 'main' && r.hasTarget),
      'main widget must never contain arriving todo across any render'
    ).toEqual([])
    expect(
      settledDelegated.some(r => r.hasTarget),
      'delegated widget drew arriving todo once projection stood'
    ).toBe(true)
    const gapNumericBadges = [
      ...gapRenders.map(r => r.badge).filter((b): b is number => typeof b == 'number'),
      ...directGapBadges,
    ]
    expect(gapNumericBadges.length, 'at least one numeric ready badge reading during the recordless gap').toBeGreaterThan(0)
    expect(
      gapNumericBadges,
      'every numeric ready badge reading during the recordless gap equals numeric baseline'
    ).toEqual(gapNumericBadges.map(() => baselineBadge))
    expect(
      renders.filter(r => r.badge !== null && r.badge !== baselineBadge),
      'ready badge count never deviates from numeric baseline on any render'
    ).toEqual([])
    await expect
      .poll(() => readBadgeCount(page), { message: 'settled ready badge count equals numeric baseline', timeout: 15_000 })
      .toBe(baselineBadge)
    expect(
      await readLocalPinMainOrder(page),
      'local pin main order after settlement matches before-arrival value'
    ).toBe(localPinOrderBefore)
    expect(rec.errors, 'unexpected console errors').toEqual([])
    expect(rec.pageErrors, 'unexpected page errors').toEqual([])
    expect(rec.dialogs, 'unexpected dialogs').toEqual([])
  } finally {
    if (hookInstalled) {
      await page
        .evaluate(() => {
          const w = window as unknown as {
            _todoer_after_render?: unknown
            __arrivalPrevAfter?: unknown
            __arrivalRenders?: unknown
            __arrivalGapBadges?: unknown
          }
          w._todoer_after_render = w.__arrivalPrevAfter
          delete w.__arrivalPrevAfter
          delete w.__arrivalRenders
          delete w.__arrivalGapBadges
        })
        .catch(() => {})
    }
  }
})
