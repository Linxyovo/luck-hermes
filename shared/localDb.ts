import type { StorageMode } from './types'

export const LOCAL_DB_TABLES = [
  'store_meta',
  'sku_dictionary',
  'inventory_snapshots',
  'order_logs',
  'arrival_logs',
  'thaw_logs',
  'loss_stopsale_daily',
  'loss_attribution',
  'stopsale_events',
  'schedule_baselines',
  'ops_weekly_archive',
  'recipes_and_shelf_life',
  'dashboard_manual_marks',
] as const

export type LocalDbTableName = (typeof LOCAL_DB_TABLES)[number]

export type LocalDbStatus = {
  ready: boolean
  schemaVersion: number
  storageMode: StorageMode
  tableCounts: Record<string, number>
  totalRows: number
  sizeBytes: number
  dbFileName: string
  dataDirDisplay?: string
  error?: string
}

export type LocalDbPreviewResult = {
  table: LocalDbTableName
  columns: string[]
  rows: Record<string, unknown>[]
  total: number
  limit: number
  offset: number
}

export type LocalDbExportResult = {
  saved: boolean
  fileName?: string
  sheets?: { name: string; rows: number }[]
  totalRows?: number
  sizeBytes?: number
}

export type BackupExportOptions = {
  password?: string
  plain?: boolean
  includeArchives?: boolean
}

export type BackupExportResult = {
  saved: boolean
  fileName?: string
  encrypted?: boolean
  profileCount?: number
  fileCount?: number
  sizeBytes?: number
}

export type BackupImportResult = {
  imported: boolean
  fileName?: string
  encrypted?: boolean
  profileCount?: number
  activeProfileId?: string
}

export type OnboardingInput = {
  storeName: string
  deliveryDays: number[]
  leadDays?: number
  localDataDir?: string
  passcode?: string
  isAdditionalStore?: boolean
}

export type PasscodeUpdateInput = {
  currentPasscode?: string
  nextPasscode: string
}

export type SyncDayState = 'synced' | 'skipped' | 'missing' | 'failed'

export type InventoryGapDay = {
  date: string
  state: SyncDayState
  inventoryRows: number
  orderRows: number
  arrivalRows: number
  thawRows: number
  note?: string
}

export type InventoryGapReport = {
  referenceDate: string
  days: InventoryGapDay[]
  missingDates: string[]
  stats: {
    syncedDays: number
    skippedDays: number
    missingDays: number
    inventoryRows: number
    lossRows: number
    anomalyCount: number
  }
}

export type InventoryRangeRequest = {
  dates?: string[]
  startDate?: string
  endDate?: string
  modules?: import('./types').LeapModule[]
}

export type InventoryRangeDayOutcome = {
  date: string
  status: 'succeeded' | 'skipped' | 'failed'
  rows: number
  reason?: string
}

export type InventoryRangeResult = {
  total: number
  succeeded: number
  skipped: number
  failed: number
  results: InventoryRangeDayOutcome[]
}

export type LossGapDay = {
  date: string
  state: SyncDayState
  dailyLossRate: number | null
  dailyStopsaleRate: number | null
  stopsaleEvents: number
  note?: string
}

export type LocalLossSummary = {
  storageMode: import('./types').StorageMode
  latestSettledDate: string | null
  dailyLossRate: number | null
  mtdLossRate: number | null
  dailyStopsaleRate: number | null
  mtdStopsaleRate: number | null
  dailyAvgCups: number | null
  stopsaleEventCount: number
  attributionCount: number
  days: LossGapDay[]
  missingDates: string[]
}

export type LocalLossSyncRequest = {
  date?: string
  dates?: string[]
  startDate?: string
  endDate?: string
  auditDir?: string
}

export type LocalLossSyncDayOutcome = {
  date: string
  status: 'succeeded' | 'skipped' | 'failed'
  dailyLossRate?: number | null
  stopsaleEvents?: number
  reason?: string
}

export type LocalLossSyncResult = {
  total: number
  succeeded: number
  skipped: number
  failed: number
  results: LocalLossSyncDayOutcome[]
}

export type DashboardManualMarkStatus = 'done' | 'ignored' | null

export type ReferenceBaselineDay = {
  weekday: number
  hours: number
  cups: number
  closed?: boolean
}

export type ScheduleBaselineRecord = {
  id: number
  scope: 'self' | 'reference'
  sourceLabel: string
  weekStart: string
  days: ReferenceBaselineDay[]
  note: string
  updatedAt: string
}

export type ReferenceBaselineInput = {
  sourceLabel: string
  weekStart: string
  days: ReferenceBaselineDay[]
  note?: string
}

export type EphemeralCaptureStatus = {
  open: boolean
  partition: string
  ephemeral: true
  currentHost: string
}

export type OpsArchiveIssue = {
  issueDate: string
  relDir: string
  pdfFiles: string[]
  pageImages: string[]
  hasPageMap: boolean
  summaryText: string
  searchText: string
  updatedAt: string
  matchedSnippet?: string
}

export type OpsArchivePageData = {
  issueDate: string
  index: number
  total: number
  fileName: string
  kind: 'image' | 'pdf' | 'empty'
  dataUrl?: string
  sizeBytes: number
}

export type RecipeLifecycleStatus = 'new' | 'normal' | 'natural_deplete' | 'hard_cut'

export type RecipeRecord = {
  id: number
  category: string
  itemName: string
  lifecycleStatus: RecipeLifecycleStatus
  standardRecipe: string
  iceRecipe?: string
  hotRecipe?: string
  keyIngredients: string
  shelfLifeText: string
  pumpSlot: string
  note: string
  updatedAt: string
}

export type RecipeUpsertInput = {
  id?: number
  category: string
  itemName: string
  lifecycleStatus: RecipeLifecycleStatus
  standardRecipe: string
  iceRecipe?: string
  hotRecipe?: string
  keyIngredients: string
  shelfLifeText: string
  pumpSlot: string
  note?: string
}

const NO_TEMP_RE = /^(?:无|无热饮|无冰饮|仅冰|仅热|暂无|不适用|n\/a|-|\/|—)+$/i

export function isNoTempRecipeText(value?: string | null): boolean {
  const s = typeof value === 'string' ? value.trim() : ''
  return !s || NO_TEMP_RE.test(s)
}

export function cleanTempRecipeText(value?: string | null): string {
  const s = typeof value === 'string' ? value.trim() : ''
  return isNoTempRecipeText(s) ? '' : s
}

export function composeStandardRecipe(iceRaw?: string | null, hotRaw?: string | null): string {
  const ice = cleanTempRecipeText(iceRaw)
  const hot = cleanTempRecipeText(hotRaw)
  if (ice && hot) return `冰：${ice} / 热：${hot}`
  if (ice) return ice
  if (hot) return `热：${hot}`
  return ''
}

export function splitIceHotRecipe(
  standardRecipe?: string | null,
  iceRecipe?: string | null,
  hotRecipe?: string | null,
): { ice: string; hot: string } {
  const hasExplicit = iceRecipe !== undefined || hotRecipe !== undefined
  if (hasExplicit) {
    const ice = cleanTempRecipeText(iceRecipe)
    const hot = cleanTempRecipeText(hotRecipe)
    if (ice || hot) return { ice, hot }
  }
  const raw = typeof standardRecipe === 'string' ? standardRecipe.trim() : ''
  if (!raw || isNoTempRecipeText(raw)) return { ice: '', hot: '' }

  // Match explicit dual or labeled Ice / Hot markers separated by newline, slash, or fullwidth bar
  const dualMatch = /^冰[：:]\s*([\s\S]*?)\s*(?:[\r\n]+|(?:\s+[/|｜]\s*)|\s*｜\s*)热[：:]\s*([\s\S]*)$/.exec(raw)
  if (dualMatch) {
    return {
      ice: cleanTempRecipeText(dualMatch[1]),
      hot: cleanTempRecipeText(dualMatch[2]),
    }
  }
  const iceOnly = /^冰[：:]\s*([\s\S]+)$/.exec(raw)
  if (iceOnly) {
    return { ice: cleanTempRecipeText(iceOnly[1]), hot: '' }
  }
  const hotOnly = /^热[：:]\s*([\s\S]+)$/.exec(raw)
  if (hotOnly) {
    return { ice: '', hot: cleanTempRecipeText(hotOnly[1]) }
  }
  return { ice: raw, hot: '' }
}

export type DriveMirrorFrequency = 'manual' | 'daily' | 'weekly'

export type DriveMirrorConfig = {
  targetDir: string
  frequency: DriveMirrorFrequency
  encrypted: boolean
  lastBackupAt: string | null
  lastBackupFile: string | null
  lastStatus: 'idle' | 'ok' | 'error'
  lastError?: string
}

export type DriveMirrorRunResult = {
  ok: boolean
  fileName?: string
  sizeBytes?: number
  sha256?: string
  prunedCount?: number
  backedUpAt: string
  error?: string
}

export type RecipeImportFormat = 'legacy_5tab' | 'hermes_export'
export type RecipeImportStrategy = 'overwrite_existing' | 'fill_new'

export type RecipeImportPreview =
  | { cancelled: true }
  | {
      cancelled: false
      token: string
      fileName: string
      format: RecipeImportFormat
      formatLabel: string
      totalParsed: number
      toInsert: number
      toUpdate: number
      archivedSkipped: number
      invalidSkipped: number
      sample: RecipeUpsertInput[]
    }

export type RecipeImportCommitResult = {
  inserted: number
  updated: number
  skipped: number
}
