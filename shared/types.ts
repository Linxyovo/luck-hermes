import type defaults from '../config/defaults.json'
import type {
  Workspace,
  Input,
  Edit,
  Plan,
  Leap,
  ReferenceWeek,
  CompassLabor,
  PullProgress,
} from './schedule'

export type DeliveryCycle = 'three_per_week' | 'two_per_week' | 'daily'
export type StorageMode = 'google_sheets' | 'local_only'
export type BrowserMode = 'auto' | 'embedded'
export type BrowserKind = 'chrome' | 'edge' | 'custom' | 'embedded' | 'none'
export type BrowserProbeInfo = {
  online: boolean
  kind: BrowserKind
  label: string
  browserVersion?: string
  detectedKind?: BrowserKind
  embeddedOpen?: boolean
  browserMode?: BrowserMode
}
export type StoreProfile = {
  storeName: string
  deliveryCycle: DeliveryCycle
  deliveryDays?: number[]
  leadDays?: number
  localDataDir?: string
  showMiniConsole?: boolean
  browserMode?: BrowserMode
  inventorySheetId: string
  lossSheetId: string
  recipeSheetId: string
  dataWorkDir: string
  gsheetsBinPath: string
  storeRegionKeywords: string
  storeType: 'self_operated' | 'franchise'
  hasFreshFruit: boolean
  hasSyrupMachine: boolean
  opsCalendarName: string
  opsCalendarOauthPath?: string
  opsDriveFolderPath: string
  aiBaseUrl?: string
  aiModel?: string
  aiApiKey?: string
}
type DefaultSettings = typeof defaults
export type Settings = Omit<DefaultSettings, keyof StoreProfile> & StoreProfile
export type StoreProfileEntry = {
  id: string
  name: string
  storageMode: StorageMode
  settings: Settings
  createdAt: number
  updatedAt: number
}
export type ProfilesState = {
  activeProfileId: string
  profiles: StoreProfileEntry[]
}
export type SheetBootstrapResult = {
  ok: boolean
  created_sheets: string[]
  existing_sheets: string[]
  message: string
}
export type OpsRequest = { date: string; extra: string[]; upload: boolean; replaceExisting?: boolean }
export type OpsProgress = { percent: number; step: string }
export type OpsResult = {
  files: string[]; pages: number; bytes: number; folder: string
  pending_extra_docs: { id: string; title: string }[]
  archived: boolean; warning?: string
}
export type OpsInspectResult = {
  date: string
  status: 'empty' | 'ready' | 'conflict'
  pdfCount: number
  pdfNames: string[]
  examPdfNames: string[]
  totalBytes: number
  pages: number
  hasPageMap: boolean
  hasRawPages: boolean
  missingItems: string[]
  otherFileCount: number
  files: string[]
}
export type OpsArchiveResult = {
  status: 'ok'
  archived: boolean
  archivedFiles: string[]
  warning?: string
}
export type OpsRow = {
  date: string; time: string; title: string; note: string; selected: boolean
  blocked: boolean; reason: string; warning: string; changed: boolean; old_date?: string
  duration: number; timezone: string
}
export type CalendarAuthReasonCode = 'env_missing' | 'dep_missing' | 'token_invalid' | 'scope_missing'
export type CalendarState = {
  status: 'ready' | 'auth_required' | 'calendar_not_found' | 'unavailable' | 'conflict' | 'ok'
  reason_code?: CalendarAuthReasonCode
  created?: number; updated?: number; skipped?: number
  details?: { title: string; reason: string; action: string }[]
}
export type Dashboard = 'overview' | 'loss' | 'orders'
export type LeapSyncMode = 'dry-run' | 'apply'
export type LeapModule = 'inventory' | 'order' | 'arrival' | 'thaw'
export type LeapMappingConflictCandidate = {
  gs: string
  row_num: number | null
  short_name: string
  raw_name: string
  source: 'dictionary' | 'auto_bootstrap' | string
}
export type LeapMappingConflict = {
  conflict_key: string
  kind: string
  label: string
  module: LeapModule | string
  document: string
  material_code: string
  material_name: string
  clean_key: string
  match_rule: string
  action: string
  candidates: LeapMappingConflictCandidate[]
}
export type LeapInventoryRequest = {
  mode?: LeapSyncMode
  date?: string
  modules?: LeapModule[] | string
  resume?: boolean
  force?: boolean
  discardCheckpoint?: boolean
  skipConflictKeys?: string[]
}
export type SnapshotMeta = {
  status: 'ok' | 'unavailable'
  updated_at: string | null
  date?: string | null
  chunks: number
  length?: number
  reason: string
  [key: string]: unknown
}
export type LeapInventorySummary = {
  mode: LeapSyncMode
  date: string
  counts: Record<string, unknown>
  filtered_misc: number
  filtered_zero: number
  pending_new_skus: unknown[]
  mapping_conflicts?: LeapMappingConflict[]
  wash_stock?: {
    name: string
    unwashed: string
    ready: string
    total: string
    members: { gs: string; text: string }[]
    ledger_gs: string
  }[]
  conflicts_skipped?: boolean
  snapshot_99: SnapshotMeta
  snapshot_97: SnapshotMeta
  audit_report_path: string | null
  committed?: boolean
  snapshot_refresh?: Record<string, unknown>
  auto_bootstrap?: Record<string, unknown>
  estimated_references?: unknown[]
  error?: string
  [key: string]: unknown
}
export type LeapProgressEvent = {
  type: 'progress'
  percent: number
  step: string
  detail: string
}
export type LossStatusRequest = {
  date?: string
  lastExitCode?: number
  checkCloud?: boolean
}
export type LossStatus = {
  stop_sale: {
    status: 'ok' | 'pending' | 'missing'
    label: string
    slices: { A: boolean; B: boolean; C: boolean }
    item_rows: number
    goods_rows: number
    missing_files: string[]
  }
  material_loss: {
    status: 'ok' | 'unbilled_skip' | 'missing' | 'error'
    label: string
    settled_date: string | null
    daily_rows: number
    mtd_rows: number
    daily_rate?: number | null
    mtd_rate?: number | null
    missing_files: string[]
  }
  cloud_ledger: {
    status: 'ok' | 'unavailable'
    reason?: string
    source?: 'snapshot'
    settled_date: string | null
    daily_loss_rate: number | null
    mtd_loss_rate: number | null
    daily_stopsale_rate: number | null
    mtd_stopsale_rate: number | null
  }
  snapshot_99: {
    status: 'ok' | 'unavailable'
    updated_at: string | null
    date_range: string[] | null
    chunks: number
    reason: string
  }
  daily_avg_cups?: {
    value: number | null
    source: 'snapshot' | 'local_audit' | 'none'
  }
}
export type GsheetsAuthStatus = {
  binary_found: boolean
  binary_path: string | null
  authenticated: boolean
  masked_email: string | null
  reason: string
}
export type GsheetsAuthEvent =
  | { type: 'auth_url' }
  | {
      type: 'done'
      authenticated: boolean
      masked_email: string | null
      reason: string
    }
export type GsheetsTestResult = {
  ok: boolean
  inventory_ok: boolean
  loss_ok: boolean
  details: Record<string, unknown>
}
export type CancelResult = { cancelled: boolean }
export type StartResult = { started: boolean }
export type SubmitResult = { submitted: boolean }
export type Check = { name: string; ok: boolean; detail: string }
export type Line = { at: number; kind: 'info' | 'out' | 'err' | 'ok'; text: string }
export type Run = {
  status: 'idle' | 'running' | 'success' | 'failed' | 'skipped'
  at?: number
  checks: Check[]
  code?: number | null
  step: string
}
export type Gate = {
  first: boolean
  unlocked: boolean
  user: string
  storeName?: string
  hasPasscode?: boolean
  needsOnboarding?: boolean
  defaultLocalDir?: string
  lockReason?: string
}
export type ATrustStatus = {
  online: boolean
  processOk: boolean
  channelOk: boolean
  consecutiveFailures: number
  checkedAt: number
  mode: 'real' | 'mock'
  detail: string
}
export type ATrustEvent = { status: ATrustStatus; locked?: boolean; reason?: string }
export type CheckpointRun = { resume?: boolean; force?: boolean; discardCheckpoint?: boolean; repairMaterial?: boolean }
export type OverviewSummary = {
  atrust: ATrustStatus
  chrome: boolean
  gsheets: { checked: boolean; authenticated: boolean; maskedEmail: string | null }
  businessDate: string
  today?: string
  lastSyncAt?: string | null
  storageMode?: StorageMode
  browserLabel?: string
  tasks: import('./checkpoints').OverviewTask[]
}
export type Snapshot = { settings: Settings; run: Run; lines: Line[] }
export interface Bridge {
  atrustStatus(): Promise<ATrustStatus>
  atrustCheck(): Promise<ATrustStatus>
  listenATrust(fn: (event: ATrustEvent) => void): () => void
  checkpointLedger(taskType: import('./checkpoints').TaskType, days?: number): Promise<import('./checkpoints').DayLedgerEntry[]>
  checkpointGet(taskType: import('./checkpoints').TaskType, date: string): Promise<import('./checkpoints').CheckpointRecord | null>
  checkpointDiscard(taskType: import('./checkpoints').TaskType, date: string): Promise<void>
  listenCheckpoint(fn: (record: import('./checkpoints').CheckpointRecord) => void): () => void
  overviewSummary(): Promise<OverviewSummary>
  dashboardSetManualMark(
    day: string,
    moduleKey: import('./checkpoints').OverviewTaskKey,
    status: import('./localDb').DashboardManualMarkStatus,
  ): Promise<void>
  opsWeeklyCollect(input: OpsRequest): Promise<OpsResult>
  opsWeeklyInspect(date: string): Promise<OpsInspectResult>
  opsWeeklyArchive(date: string): Promise<OpsArchiveResult>
  opsWeeklyCancel(): Promise<void>
  opsWeeklyOpenDir(date: string): Promise<void>
  opsArchiveList(query?: string): Promise<import('./localDb').OpsArchiveIssue[]>
  opsArchiveReadPage(issueDate: string, pageIndex: number): Promise<import('./localDb').OpsArchivePageData>
  opsArchiveSaveSummary(issueDate: string, summaryText: string): Promise<import('./localDb').OpsArchiveIssue>
  opsArchiveAiDigest(issueDate: string): Promise<{ summaryText: string; calendarDraft: string }>
  recipesList(): Promise<import('./localDb').RecipeRecord[]>
  recipesUpsert(input: import('./localDb').RecipeUpsertInput): Promise<import('./localDb').RecipeRecord>
  recipesDelete(id: number): Promise<{ deleted: boolean }>
  recipesExportXlsx(): Promise<import('./localDb').LocalDbExportResult>
  recipesPreviewImportXlsx(): Promise<import('./localDb').RecipeImportPreview>
  recipesCommitImportXlsx(
    token: string,
    strategy: import('./localDb').RecipeImportStrategy,
  ): Promise<import('./localDb').RecipeImportCommitResult>
  recipesPushToMini(): Promise<{ synced: number; message: string }>
  driveMirrorGetConfig(): Promise<import('./localDb').DriveMirrorConfig>
  driveMirrorSaveConfig(
    patch: Partial<Pick<import('./localDb').DriveMirrorConfig, 'targetDir' | 'frequency' | 'encrypted'>>,
  ): Promise<import('./localDb').DriveMirrorConfig>
  driveMirrorPickDir(): Promise<string | null>
  driveMirrorRunNow(password?: string): Promise<import('./localDb').DriveMirrorRunResult>
  listenOps(fn: (event: OpsProgress) => void): () => void
  opsCalendarParse(input: string): Promise<{rows: OpsRow[]}>
  opsCalendarExportIcs(rows: OpsRow[]): Promise<{path: string}>
  opsCalendarSyncGoogle(rows: OpsRow[], calendar: string): Promise<CalendarState>
  opsCalendarStatus(): Promise<CalendarState>
  reviewRead(): Promise<import('./review').ReviewSnapshotResult>
  reviewGetConfig(): Promise<import('./review').ReviewEngineConfig>
  reviewSaveConfig(
    patch: Partial<import('./review').ReviewEngineConfig>,
  ): Promise<import('./review').ReviewEngineConfig>
  scheduleListReferenceBaselines(): Promise<import('./localDb').ScheduleBaselineRecord[]>
  scheduleSaveReferenceBaseline(
    input: import('./localDb').ReferenceBaselineInput,
  ): Promise<import('./localDb').ScheduleBaselineRecord>
  scheduleCaptureReferenceBaseline(
    action?: 'open' | 'status' | 'close',
    target?: 'leap' | 'compass',
  ): Promise<import('./localDb').EphemeralCaptureStatus>
  scheduleDeleteReferenceBaseline(id: number): Promise<{ deleted: boolean }>
  gate(): Promise<Gate>
  login(user: string, password: string, remember: boolean): Promise<Gate>
  onboardingComplete(
    input: import('./localDb').OnboardingInput,
  ): Promise<{ gate: Gate; profiles: ProfilesState; settings: Settings }>
  unlockPasscode(passcode: string): Promise<Gate>
  setPasscode(input: import('./localDb').PasscodeUpdateInput): Promise<{ hasPasscode: boolean }>
  pickLocalDataDir(): Promise<string | null>
  localDbStatus(): Promise<import('./localDb').LocalDbStatus>
  localDbPreviewTable(
    table: import('./localDb').LocalDbTableName,
    limit?: number,
    offset?: number,
  ): Promise<import('./localDb').LocalDbPreviewResult>
  localDbExportXlsx(): Promise<import('./localDb').LocalDbExportResult>
  backupExportPackage(
    options: import('./localDb').BackupExportOptions,
  ): Promise<import('./localDb').BackupExportResult>
  backupImportPackage(options?: {
    password?: string
    fromOnboarding?: boolean
  }): Promise<import('./localDb').BackupImportResult>
  browserProbeInfo(): Promise<BrowserProbeInfo>
  browserOpenEmbedded(target?: 'leap' | 'compass'): Promise<{ open: boolean; partition: string; currentHost: string; target: 'leap' | 'compass' | null }>
  browserEmbeddedStatus(): Promise<{ open: boolean; partition: string; currentHost: string; target: 'leap' | 'compass' | null }>
  browserCloseEmbedded(): Promise<{ open: boolean }>
  inventoryDetectGaps(days?: number): Promise<import('./localDb').InventoryGapReport>
  inventorySyncRange(request: import('./localDb').InventoryRangeRequest): Promise<import('./localDb').InventoryRangeResult>
  lossLocalStatus(days?: number): Promise<import('./localDb').LocalLossSummary>
  lossSyncLocal(request?: import('./localDb').LocalLossSyncRequest): Promise<import('./localDb').LocalLossSyncResult>
  lock(): Promise<Gate>
  snapshot(): Promise<Snapshot>
  save(s: Settings): Promise<Settings>
  profilesList(): Promise<ProfilesState>
  profilesCreate(input: { name: string; storageMode?: StorageMode }): Promise<{ profiles: ProfilesState; settings: Settings }>
  profilesSwitch(profileId: string): Promise<{ profiles: ProfilesState; settings: Settings }>
  profilesDelete(profileId: string): Promise<{ profiles: ProfilesState; settings: Settings }>
  profilesSetStorageMode(profileId: string, storageMode: StorageMode): Promise<ProfilesState>
  sheetBootstrapInit(spreadsheetId?: string): Promise<SheetBootstrapResult>
  vault(action: 'import' | 'export', password: string): Promise<Settings | null>
  probe(): Promise<boolean>
  pages(): Promise<number | null>
  workspace(): Promise<Workspace | null>
  persist(value: Workspace): Promise<void>
  leap(week?: ReferenceWeek, targetWeek?: string, actual?: boolean): Promise<Leap>
  compassLabor(month?: string): Promise<CompassLabor>
  listenPull(fn: (event: PullProgress) => void): () => void
  solve(input: Input, edit?: Edit): Promise<{ plans: Plan[] }>
  copyRoster(text: string): Promise<void>
  clipboardWriteText(text: string): Promise<void>
  snapshotPng(bytes: Uint8Array): Promise<string | null>
  chrome(): Promise<void>
  open(link: Dashboard): Promise<void>
  start(options?: CheckpointRun & { date?: string }): Promise<void>
  diagnose(): Promise<string>
  listen(fn: (event: Line | Run) => void): () => void
  leapInventoryRun(request: LeapInventoryRequest): Promise<LeapInventorySummary>
  leapInventoryCancel(): Promise<CancelResult>
  listenLeapProgress(fn: (event: LeapProgressEvent) => void): () => void
  lossStatusCheck(request?: LossStatusRequest): Promise<LossStatus>
  gsheetsAuthStatus(): Promise<GsheetsAuthStatus>
  gsheetsAuthCopyLink(): Promise<void>
  gsheetsAuthLoginStart(): Promise<StartResult>
  gsheetsAuthLoginSubmitCallback(input: string): Promise<SubmitResult>
  gsheetsAuthLoginCancel(): Promise<CancelResult>
  gsheetsAuthTestSheets(): Promise<GsheetsTestResult>
  listenGsheetsAuth(fn: (event: GsheetsAuthEvent) => void): () => void
  mini: import('./miniConsole').MiniBridge
}
