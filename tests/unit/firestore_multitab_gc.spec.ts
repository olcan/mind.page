import { expect, test } from '@playwright/test'
import { COLUMNS, resolveInstalledFirestoreChunk, runMatrixForChunk } from './firestore_multitab_matrix.mjs'

// Fast headless Node matrix driving the installed @firebase/firestore browser ESM chunk's real
// multi-tab persistence, shared client state, SyncEngine, LRU garbage collector, and AsyncQueue
// across all 15 multi-window GC/adoption orderings and all 3 WebStorage hazard checks (throwing
// getItem, mixed invalid/valid activeTargetIds, and the unguarded fromWebStorageEntry crash witness).
test('installed @firebase/firestore browser ESM survives all 15 multi-tab LRU GC / adoption orderings and WebStorage hazards', async () => {
  const chunkPath = resolveInstalledFirestoreChunk()
  const { columns, hazardChecks } = await runMatrixForChunk({ chunkPath, includeHazardChecks: true })
  for (const col of COLUMNS) {
    expect(
      columns[col],
      `${col} keeps primary AsyncQueue ALIVE (b815=${columns[col]?.b815}, fatal=${columns[col]?.fatal})`
    ).toEqual({
      status: 'ALIVE',
      b815: false,
      fatal: null,
    })
  }
  expect(hazardChecks, 'all 3 WebStorage hazard checks executed').toHaveLength(3)
  for (const h of hazardChecks) {
    expect(h.ok, `${h.name}: ${h.detail}`).toBe(true)
  }
})
