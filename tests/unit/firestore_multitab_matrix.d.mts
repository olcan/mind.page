export type ColumnResult = {
  status: 'ALIVE' | 'DEAD'
  b815: boolean
  fatal: string | null
}

export type HazardCheckResult = {
  name: string
  ok: boolean
  detail: string
}

export type MatrixRunResult = {
  columns: Record<string, ColumnResult>
  hazardChecks: HazardCheckResult[]
}

export const COLUMNS: readonly string[]
export function stripPinsToReleased(esmSource: string): string
export function resolveInstalledFirestoreChunk(appDir?: string): string
export function runMatrixForChunk(opts?: {
  chunkPath?: string
  oldChunkPath?: string | null
  nodeModulesDir?: string | null
  includeHazardChecks?: boolean
}): Promise<MatrixRunResult>
