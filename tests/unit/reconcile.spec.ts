import { expect, test } from '@playwright/test'
import {
  applyRestoringWitness,
  createFixedHoldDeferrals,
  reconcileDeferred,
  supersedingApplier,
  type FixedDeferralItem,
  type ReconcileDeps,
  type ReconcileItem,
} from '../../src/reconcile.js'
import { beginFixedWithdrawal, invalidateFixedWithdrawal } from '../../src/share_tags.js'

// schedules for deferred-change reconciliation (see src/reconcile.ts). these exist as unit tests
// because the schedule that matters CANNOT be staged from outside the browser: the app talks to
// firestore over Listen and Write channels only, and a server read rides Listen — so holding it
// client-side means the server has not read yet, and on release it reads AFTER the competing write
// and returns the new state, which the equality check settles harmlessly. the destructive case
// needs the server to read BEFORE the write lands and the RESPONSE to arrive after, which route
// interception cannot produce inside a WebChannel stream

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: any) => void
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}

type Applied = { type: string; id: string; savedItem: any }

function harness(overrides: Partial<ReconcileDeps> = {}) {
  const applied: Applied[] = []
  const deferrals = new Map<string, number>([['d1', 1]])
  const deps: ReconcileDeps = {
    readFromServer: async () => ({ exists: true, data: { text: 'server', time: 2, attr: null } }),
    decryptItem: async data => data,
    applyRemote: (type, id, savedItem) => void applied.push({ type, id, savedItem }),
    hasLocalIntent: () => false,
    deferredGeneration: id => deferrals.get(id),
    clearDeferral: id => void deferrals.delete(id),
    ...overrides,
  }
  // what the app believes the server holds; the read below returns something different
  const item: ReconcileItem = { savedId: 'd1', savedText: 'local', savedTime: 1, savedAttr: null, saveSeq: 0 }
  return { deps, item, applied, deferrals }
}

test('a differing server copy is applied and the marker cleared', async () => {
  const { deps, item, applied, deferrals } = harness()
  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(applied).toEqual([
    { type: 'modified', id: 'd1', savedItem: { text: 'server', time: 2, attr: null, id: 'd1' } },
  ])
  expect(deferrals.has('d1')).toBe(false) // terminal
})

test('A SAVE THAT STARTS AND FINISHES DURING THE READ is not overwritten', async () => {
  // THE destructive case. hasLocalIntent answers "is a save in flight NOW", so a save that both
  // started and finished inside the read window left no trace in it — and the response, read
  // before that save landed, was applied over the user's completed edit and then persisted by the
  // next save. the intent VERSION is what makes it visible
  const read = deferred<{ exists: boolean; data?: any }>()
  const { deps, item, applied, deferrals } = harness({ readFromServer: () => read.promise })
  const settled = reconcileDeferred(deps, item, 1)
  // ... the save runs entirely inside the read window: it bumps the version and leaves no other
  // trace, since it has already completed by the time the response arrives
  item.saveSeq = 1
  item.savedText = 'edited during the read'
  read.resolve({ exists: true, data: { text: 'server', time: 2, attr: null } })
  expect(await settled).toBe(true)
  expect(applied, 'the completed edit is not rolled back').toEqual([])
  expect(deferrals.get('d1'), 'the marker stays: a later reconcile settles it').toBe(1)
})

test('intent already present at entry defers to it', async () => {
  const { deps, item, applied } = harness({ hasLocalIntent: () => true })
  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(applied).toEqual([])
})

test('intent arriving during the read defers to it', async () => {
  const read = deferred<{ exists: boolean; data?: any }>()
  let intent = false
  const { deps, item, applied } = harness({ readFromServer: () => read.promise, hasLocalIntent: () => intent })
  const settled = reconcileDeferred(deps, item, 1)
  intent = true // a save queued while the read was in flight, and still unsettled
  read.resolve({ exists: true, data: { text: 'server', time: 2, attr: null } })
  expect(await settled).toBe(true)
  expect(applied).toEqual([])
})

test('a newer deferral during the read owns the document, and its marker survives', async () => {
  const read = deferred<{ exists: boolean; data?: any }>()
  const { deps, item, applied, deferrals } = harness({ readFromServer: () => read.promise })
  const settled = reconcileDeferred(deps, item, 1)
  deferrals.set('d1', 2) // a newer remote change arrived and was deferred
  read.resolve({ exists: true, data: { text: 'server', time: 2, attr: null } })
  expect(await settled).toBe(true)
  expect(applied).toEqual([])
  expect(deferrals.get('d1'), "the newer deferral's marker is not cleared by this older read").toBe(2)
})

test('a document gone from the server is removed', async () => {
  const { deps, item, applied, deferrals } = harness({ readFromServer: async () => ({ exists: false }) })
  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(applied).toEqual([{ type: 'removed', id: 'd1', savedItem: { hidden: false, text: '' } }])
  expect(deferrals.has('d1')).toBe(false)
})

test('a server copy equal to what we already hold applies nothing', async () => {
  const { deps, item, applied, deferrals } = harness({
    readFromServer: async () => ({ exists: true, data: { text: 'local', time: 1, attr: null } }),
  })
  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(applied, 'applying would be a no-op').toEqual([])
  expect(deferrals.has('d1')).toBe(false) // still terminal: nothing was lost
})

test('attributes are compared structurally, not by identity', async () => {
  const { deps, item, applied } = harness({
    readFromServer: async () => ({ exists: true, data: { text: 'local', time: 1, attr: { a: [1, { b: 2 }] } } }),
  })
  item.savedAttr = { a: [1, { b: 2 }] } // equal contents, different object
  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(applied).toEqual([])
})

test('a document that became hidden is no longer ours to settle', async () => {
  const { deps, item, applied, deferrals } = harness({
    readFromServer: async () => ({ exists: true, data: { hidden: true, text: 'wrapper' } }),
  })
  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(applied).toEqual([])
  expect(deferrals.has('d1')).toBe(false)
})

test('a failed read is RETRYABLE and keeps its marker', async () => {
  const { deps, item, applied, deferrals } = harness({
    readFromServer: async () => {
      throw new Error('unavailable')
    },
  })
  expect(await reconcileDeferred(deps, item, 1), 'not terminal').toBe(false)
  expect(applied).toEqual([])
  expect(deferrals.get('d1'), 'nothing else will redeliver this change').toBe(1)
})

test('a failed decrypt is retryable too', async () => {
  const { deps, item, deferrals } = harness({
    decryptItem: async () => {
      throw new Error('bad cipher')
    },
  })
  expect(await reconcileDeferred(deps, item, 1)).toBe(false)
  expect(deferrals.get('d1')).toBe(1)
})

test('a document with no saved id is not ours to settle', async () => {
  const { deps, applied } = harness()
  expect(await reconcileDeferred(deps, { savedId: null }, 1)).toBe(true)
  expect(applied).toEqual([])
})

test('a THROWING application stays retryable, with its marker intact', async () => {
  // round-32 finding 2: settle() ran BEFORE applyRemote, so an application that threw returned
  // "retryable" with nothing left to retry from — the marker was already gone and nothing else
  // redelivers a deferred change
  for (const snapshot of [
    { exists: true, data: { text: 'server', time: 2, attr: null } }, // modified
    { exists: false }, // removed
  ]) {
    const { deps, item, deferrals } = harness({
      readFromServer: async () => snapshot,
      applyRemote: () => {
        throw new Error('reducer failed')
      },
    })
    expect(await reconcileDeferred(deps, item, 1), 'not terminal').toBe(false)
    expect(deferrals.get('d1'), 'the marker survives so the scheduler can retry').toBe(1)
  }
})

// the LIVE-delivery side of the same marker contract (see supersedingApplier)

test('a live delivery supersedes the deferral only AFTER it applies', async () => {
  const deferrals = new Map([['d1', 1]])
  const order: string[] = []
  const applier = supersedingApplier(() => order.push('applied'), {
    delete: id => void (order.push('cleared'), deferrals.delete(id)),
  })
  applier('modified', { id: 'd1' }, {})
  expect(order).toEqual(['applied', 'cleared'])
  expect(deferrals.has('d1')).toBe(false)
})

test('a THROWING live delivery leaves the marker for reconciliation', async () => {
  // clearing first dropped the change entirely: nothing redelivers a deferred remote change
  const deferrals = new Map([['d1', 1]])
  const applier = supersedingApplier(() => {
    throw new Error('reducer failed')
  }, deferrals)
  expect(() => applier('modified', { id: 'd1' }, {})).toThrow('reducer failed')
  expect(deferrals.get('d1'), 'still deferred, so it is still reconcilable').toBe(1)
})

test('a later step throwing does not rerun an already-successful attribute hook on retry', async () => {
  // THE REAL RETRY BOUNDARY (round 36, replacing two earlier shapes that each proved the wrong
  // thing). production's application: install the server attribute in live and saved fields,
  // decide the hook from LIVE attr, run the hook inside a non-throwing boundary, then run later
  // steps (itemTextChanged / onEditorChange) that CAN throw. the witness restore covers the
  // equality branch; deciding the hook from live attr is what keeps a SUCCEEDED hook from running
  // twice — user hooks need not be idempotent
  const live: any = { attr: { color: 'old' } }
  const server = { text: 'server', time: 2, attr: { color: 'new' } }
  let hookRuns = 0
  let laterRuns = 0
  const { deps, item, deferrals } = harness({
    readFromServer: async () => ({ exists: true, data: { ...server, attr: { ...server.attr } } }),
    applyRemote: (_type, _id, savedItem) =>
      applyRestoringWitness(() => {
        // the hook decision reads LIVE attr, as production does: on the retry it is already the
        // server value, which correctly means the hook phase was entered on the first attempt
        const attr_modified = JSON.stringify(live.attr) != JSON.stringify(savedItem.attr)
        item.savedText = savedItem.text
        item.savedTime = savedItem.time
        live.attr = savedItem.attr
        item.savedAttr = savedItem.attr
        if (attr_modified) hookRuns++ // non-throwing in production (itemAttrChanged catches)
        laterRuns++
        if (laterRuns == 1) throw new Error('itemTextChanged failed') // a LATER step throws once
      }, item),
  })
  item.savedAttr = { color: 'old' }
  expect(await reconcileDeferred(deps, item, 1), 'not terminal').toBe(false)
  expect(deferrals.get('d1'), 'the marker survives').toBe(1)
  expect(hookRuns, 'the hook ran once').toBe(1)
  // the WHOLE three-field witness was restored (round 37): savedAttr alone already forces the
  // retry, so asserting only it would stay green if text or time stopped being restored
  expect([item.savedText, item.savedTime, item.savedAttr], 'all three fields restored').toEqual([
    'local',
    1,
    { color: 'old' },
  ])

  expect(await reconcileDeferred(deps, item, 1)).toBe(true)
  expect(laterRuns, 'the failed later step reran').toBe(2)
  expect(hookRuns, 'the SUCCEEDED hook did not run twice').toBe(1)
  expect(deferrals.has('d1'), 'terminal only after a full application').toBe(false)
})
test('applyRestoringWitness leaves the witness alone when application succeeds', async () => {
  const item: ReconcileItem = { savedId: 'd1', savedText: 'local', savedTime: 1, savedAttr: null }
  applyRestoringWitness(() => {
    item.savedText = 'server'
    item.savedTime = 2
  }, item)
  expect([item.savedText, item.savedTime]).toEqual(['server', 2])
})

test('fixed-page matchesQuery removes an otherwise equal document that left the shared key, and holdRemoval waits for editing to end', async () => {
  let editing = true
  const { deps, item, deferrals, applied } = harness({
    readFromServer: async () => ({ exists: true, data: { text: 'local', time: 1, attr: { shared: null } } }),
    matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
    holdRemoval: () => editing,
  })
  item.savedAttr = { shared: null }
  // While editing is active: deferral stays held and item is NOT removed (active draft preserved)
  expect(await reconcileDeferred(deps, item, 1), 'held while editing').toBe(true)
  expect(applied, 'not removed while editing').toEqual([])
  expect(deferrals.get('d1'), 'deferral marker preserved while editing').toBe(1)

  // Once editing ends: document still exists and equals saved*, but fails matchesQuery -> removed
  editing = false
  expect(await reconcileDeferred(deps, item, 1), 'settled after editing ends').toBe(true)
  expect(applied, 'removed because document left shared key').toEqual([{ type: 'removed', id: 'd1', savedItem: { hidden: false, text: '' } }])
  expect(deferrals.has('d1'), 'deferral cleared after removal').toBe(false)
})

test('fixed-page holdRemoval distinguishes own acknowledged no-key payload from stale copy or concurrent private edit', async () => {
  // 1. Writer's own acknowledged no-key payload matches server -> releases provisional hold and keeps editor unblocked
  {
    const holds = new Map<string, number>([['d1', 1]])
    let holdSeq = 1
    let editing = true
    const { deps, item, deferrals, applied } = harness({
      readFromServer: async () => ({ exists: true, data: { text: 'local', time: 1, attr: null } }),
      matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
      currentHold: id => holds.get(id),
      holdRemoval: (cur, savedItem, seenHold, matchesSaved) => {
        if (!editing) return false
        const id = cur.savedId!
        if (savedItem && matchesSaved && !cur.savedAttr?.shared?.keys?.includes('k_fixed')) {
          if (holds.get(id) === seenHold) holds.delete(id)
        } else if (!holds.has(id)) holds.set(id, ++holdSeq)
        return true
      },
    })
    item.savedAttr = null
    expect(await reconcileDeferred(deps, item, 1)).toBe(true)
    expect(holds.has('d1'), 'own acknowledged no-key payload releases provisional hold').toBe(false)
    expect(applied, 'writer editor stays open').toEqual([])
    expect(deferrals.get('d1'), 'deferral stays armed until editing ends').toBe(1)

    editing = false
    expect(await reconcileDeferred(deps, item, 1)).toBe(true)
    expect(applied, 'row leaves cleanly once editing ends').toEqual([
      { type: 'removed', id: 'd1', savedItem: { hidden: false, text: '' } },
    ])
    expect(deferrals.has('d1')).toBe(false)
  }

  // 2. Stale copy (savedAttr still grants k_fixed) or different private edit on server -> arms hold while editing
  for (const scenario of [
    { name: 'stale copy with savedAttr granting k_fixed', savedAttr: { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }, serverText: 'private from A' },
    { name: 'concurrent private edit after own withdrawal', savedAttr: null, serverText: 'private from A after withdrawal' },
  ]) {
    const holds = new Map<string, number>()
    let holdSeq = 0
    const { deps, item, deferrals } = harness({
      readFromServer: async () => ({ exists: true, data: { text: scenario.serverText, time: 2, attr: null } }),
      matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
      currentHold: id => holds.get(id),
      holdRemoval: (cur, savedItem, seenHold, matchesSaved) => {
        const id = cur.savedId!
        if (savedItem && matchesSaved && !cur.savedAttr?.shared?.keys?.includes('k_fixed')) {
          if (holds.get(id) === seenHold) holds.delete(id)
        } else if (!holds.has(id)) holds.set(id, ++holdSeq)
        return true
      },
    })
    item.savedAttr = scenario.savedAttr
    expect(await reconcileDeferred(deps, item, 1)).toBe(true)
    expect(holds.get('d1'), `hold armed for ${scenario.name}`).toBe(1)
    expect(deferrals.get('d1')).toBe(1)
  }
})

test('fixed-page equal re-entry releases matching removal hold, while failed read, newer hold, and stale generation preserve it', async () => {
  // 1. Confirmed equal re-entry releases matching hold without calling applyRemote
  let released: Array<[string, number | undefined]> = []
  {
    const holds = new Map<string, number>([['d1', 1]])
    const { deps, item, deferrals, applied } = harness({
      readFromServer: async () => ({
        exists: true,
        data: { text: 'local', time: 1, attr: { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } } },
      }),
      matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
      currentHold: id => holds.get(id),
      releaseHold: (id, seenHold) => {
        released.push([id, seenHold])
        if (holds.get(id) === seenHold) holds.delete(id)
      },
    })
    item.savedAttr = { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }
    expect(await reconcileDeferred(deps, item, 1)).toBe(true)
    expect(released, 'equal re-entry releases matching hold').toEqual([['d1', 1]])
    expect(holds.has('d1'), 'matching removal hold cleared on equal re-entry').toBe(false)
    expect(applied, 'equality shortcut does not re-apply modified').toEqual([])
    expect(deferrals.has('d1'), 'deferral settled on confirmed equal re-entry').toBe(false)
  }

  // 2. Failed readFromServer authorizes no write (hold and deferral stay intact, retryable false)
  released = []
  {
    const holds = new Map<string, number>([['d1', 1]])
    const origErr = console.error
    console.error = () => {}
    try {
      const { deps, item, deferrals } = harness({
        readFromServer: async () => {
          throw new Error('offline')
        },
        matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
        currentHold: id => holds.get(id),
        releaseHold: (id, seenHold) => {
          released.push([id, seenHold])
          holds.delete(id)
        },
      })
      item.savedAttr = { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }
      expect(await reconcileDeferred(deps, item, 1), 'failed read stays retryable').toBe(false)
      expect(released, 'failed read does not release hold').toEqual([])
      expect(holds.get('d1'), 'hold stays armed across failed read').toBe(1)
      expect(deferrals.get('d1')).toBe(1)
    } finally {
      console.error = origErr
    }
  }

  // 3. Stale recovery read: a newer removal hold arrives during readFromServer -> older read must NOT release newer hold or clear deferral
  released = []
  {
    const holds = new Map<string, number>([['d1', 1]])
    let resolveRead!: (v: any) => void
    const readP = new Promise<any>(r => (resolveRead = r))
    const { deps, item, deferrals, applied } = harness({
      readFromServer: () => readP,
      matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
      currentHold: id => holds.get(id),
      releaseHold: (id, seenHold) => {
        released.push([id, seenHold])
        holds.delete(id)
      },
    })
    item.savedAttr = { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }
    const recP = reconcileDeferred(deps, item, 1)
    // A second removal arrives at receipt while the older read is still in flight (even before deferral generation bumps!)
    holds.set('d1', 2)
    resolveRead({
      exists: true,
      data: { text: 'local', time: 1, attr: { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } } },
    })
    expect(await recP).toBe(true)
    expect(released, 'newer removal hold during readFromServer makes older recovery read stale').toEqual([])
    expect(holds.get('d1'), 'newer hold token 2 survives stale read').toBe(2)
    expect(applied).toEqual([])
    expect(deferrals.get('d1'), 'deferral marker stays intact when newer hold arrived').toBe(1)
  }

  // 4. Stale deferral generation during readFromServer -> older read must NOT release hold or clear newer deferral
  released = []
  {
    const holds = new Map<string, number>([['d1', 1]])
    let resolveRead!: (v: any) => void
    const readP = new Promise<any>(r => (resolveRead = r))
    const { deps, item, deferrals, applied } = harness({
      readFromServer: () => readP,
      matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
      currentHold: id => holds.get(id),
      releaseHold: (id, seenHold) => {
        released.push([id, seenHold])
        holds.delete(id)
      },
    })
    item.savedAttr = { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }
    const recP = reconcileDeferred(deps, item, 1)
    deferrals.set('d1', 2)
    resolveRead({
      exists: true,
      data: { text: 'temp reshare', time: 2, attr: { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } } },
    })
    expect(await recP).toBe(true)
    expect(released, 'stale deferral generation does not release hold').toEqual([])
    expect(holds.get('d1'), 'hold survives stale generation').toBe(1)
    expect(applied).toEqual([])
    expect(deferrals.get('d1'), 'newer deferral generation stays intact').toBe(2)
  }
})

function makeFixedProdDeps(
  state: ReturnType<typeof createFixedHoldDeferrals>,
  serverDoc: () => { exists: boolean; data?: any },
  hasIntent: () => boolean
) {
  let readCount = 0
  const applied: Array<{ type: string; id: string; seenHold?: number }> = []
  const deps: ReconcileDeps = {
    readFromServer: async () => {
      readCount++
      return serverDoc()
    },
    decryptItem: async d => d,
    applyRemote: (type, id, _savedItem, seenHold) => {
      applied.push({ type, id, seenHold })
      state.releaseHold(id, seenHold)
    },
    hasLocalIntent: hasIntent,
    deferredGeneration: id => state.deferrals.get(id),
    clearDeferral: id => {
      state.deferrals.delete(id)
    },
    matchesQuery: savedItem => !!savedItem.attr?.shared?.keys?.includes('k_fixed'),
    currentHold: id => state.holds.get(id),
    holdRemoval: (cur, savedItem, seenHold, matchesSaved) =>
      state.holdRemoval('k_fixed', cur as FixedDeferralItem, savedItem, seenHold, matchesSaved).held,
    releaseHold: (id, seenHold) => {
      state.releaseHold(id, seenHold)
    },
  }
  return { deps, applied, getReadCount: () => readCount }
}

test('fixed-page deferral ordering (open editor): newer hold armed after or before old deferral survives equal private read and delayed add', async () => {
  const SHARED_ATTR = { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }

  // 1a. Newer hold armed just AFTER old deferral is recorded (before timer runs)
  {
    const state = createFixedHoldDeferrals()
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps, applied, getReadCount } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nB_private', time: 100, attr: { shared: null } } }),
      () => false
    )
    beginFixedWithdrawal(item, { savedHasKey: true, outgoingHasKey: false, token: 1 })
    expect(state.recordRemovalReceipt('d1', item)).toBe(false)
    const snap1 = state.snapshotSeq()
    const addSnap = state.snapshotSeq()

    const r1 = state.deferVisibleRemoval(item, false, snap1)
    expect(r1).toEqual({ handled: true, shouldReconcile: true })
    const oldGen = state.deferrals.get('d1')!

    // Second removal arms hold 1 BEFORE timer runs -> retires oldGen
    expect(state.recordRemovalReceipt('d1', item)).toBe(true)
    const snap2 = state.snapshotSeq()
    expect(state.holds.get('d1')).toBe(1)

    // Old timer fires reconcileDeferred against identical private server copy, then delayed add applies
    expect(await reconcileDeferred(deps, item, oldGen)).toBe(true)
    item.savedAttr = SHARED_ATTR
    invalidateFixedWithdrawal(item)
    expect(state.releaseHold('d1', addSnap)).toBe(false)

    expect(
      state.holds.get('d1'),
      'Order 1 (armed after deferral): newer hold survives old deferral read and delayed add'
    ).toBe(1)
    expect(getReadCount(), 'retired old deferral performs no server read').toBe(0)
    expect(applied).toEqual([])
    expect(state.deferrals.has('d1'), 'retired deferral stays absent until newer removal turn').toBe(false)

    // Second removal (snap2 = 1) still gets its own deferral turn
    expect(state.deferVisibleRemoval(item, false, snap2)).toEqual({ handled: true, shouldReconcile: true })
    expect(state.deferrals.has('d1')).toBe(true)
  }

  // 1b. Newer hold armed just BEFORE old deferral is recorded
  {
    const state = createFixedHoldDeferrals()
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps, getReadCount } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nB_private', time: 100, attr: { shared: null } } }),
      () => false
    )
    beginFixedWithdrawal(item, { savedHasKey: true, outgoingHasKey: false, token: 1 })
    expect(state.recordRemovalReceipt('d1', item)).toBe(false)
    const snap1 = state.snapshotSeq()
    const addSnap = state.snapshotSeq()

    // Second removal arms hold 1 BEFORE first removal reaches deferVisibleRemoval
    expect(state.recordRemovalReceipt('d1', item)).toBe(true)
    const snap2 = state.snapshotSeq()
    expect(state.holds.get('d1')).toBe(1)

    // First removal (snap1 = 0) reaches deferVisibleRemoval; if mistakenly deferred, timer runs reconcileDeferred
    const r1 = state.deferVisibleRemoval(item, false, snap1)
    if (r1.shouldReconcile && state.deferrals.has('d1')) {
      await reconcileDeferred(deps, item, state.deferrals.get('d1')!)
    }
    item.savedAttr = SHARED_ATTR
    expect(state.releaseHold('d1', addSnap)).toBe(false)

    expect(
      state.holds.get('d1'),
      'Order 1 (armed before deferral): newer hold survives old removal deferral and delayed add'
    ).toBe(1)
    expect(r1, 'older removal skips deferral without splicing open editor').toEqual({
      handled: true,
      shouldReconcile: false,
    })
    expect(getReadCount()).toBe(0)
    expect(state.deferrals.has('d1')).toBe(false)

    // Second removal (snap2 = 1) still gets its own turn
    expect(state.deferVisibleRemoval(item, false, snap2)).toEqual({ handled: true, shouldReconcile: true })
  }
})

test('fixed-page deferral ordering (closed editor): newer hold survives untouched close before delayed add', async () => {
  const SHARED_ATTR = { shared: { keys: ['k_fixed'], indices: { k_fixed: 0 } } }

  for (const armOrder of ['after_deferral', 'before_deferral'] as const) {
    const state = createFixedHoldDeferrals()
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps, applied, getReadCount } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nA_second_private', time: 200, attr: null } }),
      () => false
    )
    beginFixedWithdrawal(item, { savedHasKey: true, outgoingHasKey: false, token: 1 })
    expect(state.recordRemovalReceipt('d1', item)).toBe(false)
    const snap1 = state.snapshotSeq()
    const addSnap = state.snapshotSeq()

    if (armOrder === 'after_deferral') {
      state.deferVisibleRemoval(item, false, snap1)
      expect(state.recordRemovalReceipt('d1', item)).toBe(true)
    } else {
      expect(state.recordRemovalReceipt('d1', item)).toBe(true)
      state.deferVisibleRemoval(item, false, snap1)
    }
    const snap2 = state.snapshotSeq()
    expect(state.holds.get('d1')).toBe(1)

    // B closes untouched before delayed add applies -> close runs reconcile ONLY if a deferral exists
    item.editing = false
    const genAtClose = state.deferrals.get('d1')
    if (genAtClose !== undefined) await reconcileDeferred(deps, item, genAtClose)
    // Delayed older add (addSnap = 0) reinstalls row
    item.savedAttr = SHARED_ATTR
    expect(state.releaseHold('d1', addSnap)).toBe(false)

    expect(
      state.holds.get('d1'),
      `Order 2 (${armOrder}): newer hold survives untouched close and older add`
    ).toBe(1)
    expect(getReadCount(), `Order 2 (${armOrder}): untouched close runs no stale deferral read`).toBe(0)
    expect(applied, `Order 2 (${armOrder}): old deferral does not remove row or clear hold`).toEqual([])

    // Second removal (snap2 = 1) with editor closed falls through to live removal and clears hold 1
    expect(state.deferVisibleRemoval(item, false, snap2)).toEqual({ handled: false, shouldReconcile: false })
    expect(state.releaseHold('d1', snap2)).toBe(true)
    expect(state.holds.has('d1')).toBe(false)
  }
})

test('fixed-page deferral ordering (blind deferral & positive controls): stale blind snapshot skipped while newer snapshot, matching writer, invalidated writer, and reconcile-created hold still settle', async () => {
  // 1. Site 2 (blind deferral behind local intent): older snapshot skipped while newer hold exists
  {
    const state = createFixedHoldDeferrals()
    let intent = true
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps, getReadCount } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nB_private', time: 100, attr: { shared: null } } }),
      () => intent
    )
    const oldSnap = state.snapshotSeq() // 0
    expect(state.recordRemovalReceipt('d1', item)).toBe(true)
    const newerSnap = state.snapshotSeq() // 1

    const deferredOld = state.deferBlindChange('d1', oldSnap)
    // Local intent settles -> if a stale deferral was recorded, reconcile runs and clears hold 1
    intent = false
    if (state.deferrals.has('d1')) await reconcileDeferred(deps, item, state.deferrals.get('d1')!)
    expect(state.releaseHold('d1', oldSnap)).toBe(false)

    expect(
      state.holds.get('d1'),
      'Site 2 (blind deferral): newer hold survives stale blind deferral and delayed add'
    ).toBe(1)
    expect(deferredOld, 'Site 2: older snapshot blind deferral returns false').toBe(false)
    expect(getReadCount()).toBe(0)

    // A newer snapshot (re-entry under local intent, snapshotSeq >= currentHold) still defers normally
    expect(state.deferBlindChange('d1', newerSnap), 'Site 2: newer snapshot still creates deferral').toBe(true)
    expect(state.deferrals.has('d1')).toBe(true)
  }

  // 2. Genuine matching writer withdrawal (token consumed -> no hold, reconciles equal copy, leaves cleanly on close)
  {
    const state = createFixedHoldDeferrals()
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps, applied } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nB_private', time: 100, attr: { shared: null } } }),
      () => false
    )
    beginFixedWithdrawal(item, { savedHasKey: true, outgoingHasKey: false, token: 1 })
    expect(state.recordRemovalReceipt('d1', item)).toBe(false)
    expect(state.deferVisibleRemoval(item, false, state.snapshotSeq())).toEqual({
      handled: true,
      shouldReconcile: true,
    })
    expect(await reconcileDeferred(deps, item, state.deferrals.get('d1')!)).toBe(true)
    expect(state.holds.has('d1'), 'genuine writer matching withdrawal stays unblocked').toBe(false)
    expect(applied).toEqual([])

    item.editing = false
    expect(await reconcileDeferred(deps, item, state.deferrals.get('d1')!)).toBe(true)
    expect(applied.length, 'genuine writer row leaves cleanly on close').toBe(1)
    expect(state.deferrals.has('d1')).toBe(false)
  }

  // 3. Writer whose token was invalidated still recovers when its own removal (snapshotSeq === hold) reconciles equal copy
  {
    const state = createFixedHoldDeferrals()
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nB_private', time: 100, attr: { shared: null } } }),
      () => false
    )
    beginFixedWithdrawal(item, { savedHasKey: true, outgoingHasKey: false, token: 1 })
    invalidateFixedWithdrawal(item)
    expect(state.recordRemovalReceipt('d1', item)).toBe(true)
    const ownSnap = state.snapshotSeq()
    expect(state.holds.get('d1')).toBe(1)
    expect(state.deferVisibleRemoval(item, false, ownSnap)).toEqual({ handled: true, shouldReconcile: true })
    expect(await reconcileDeferred(deps, item, state.deferrals.get('d1')!)).toBe(true)
    expect(state.holds.has('d1'), 'invalidated-token writer recovers on its own matching withdrawal read').toBe(false)
  }

  // 4. Hold created by reconciliation itself (not by receipt) keeps its deferral and settles cleanly on close
  {
    const state = createFixedHoldDeferrals()
    const item: FixedDeferralItem = {
      savedId: 'd1',
      savedText: '#x\nB_private',
      savedTime: 100,
      savedAttr: { shared: null },
      saveSeq: 1,
      editing: true,
    }
    const { deps, applied } = makeFixedProdDeps(
      state,
      () => ({ exists: true, data: { text: '#x\nA_different_private', time: 200, attr: null } }),
      () => false
    )
    expect(state.deferVisibleRemoval(item, false, state.snapshotSeq())).toEqual({
      handled: true,
      shouldReconcile: true,
    })
    const gen = state.deferrals.get('d1')!
    expect(await reconcileDeferred(deps, item, gen)).toBe(true)
    expect(state.holds.get('d1'), 'reconcile holdRemoval arms hold on mismatch while editing').toBe(1)
    expect(state.deferrals.get('d1'), 'reconcile-created hold preserves deferral for close').toBe(gen)

    item.editing = false
    expect(await reconcileDeferred(deps, item, gen)).toBe(true)
    expect(applied.length, 'reconcile-created hold removes row on close').toBe(1)
    expect(state.holds.has('d1'), 'reconcile-created hold clears on close').toBe(false)
    expect(state.deferrals.has('d1')).toBe(false)
  }
})
