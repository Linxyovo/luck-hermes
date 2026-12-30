import { splitIceHotRecipe, type RecipeLifecycleStatus, type RecipeRecord } from './localDb'

export type MiniCdkType = 'single' | 'admin_multi'
export type MiniCdkTtl = '24h' | '7d' | 'never'

export type MiniConfig = {
  keysDir: string
  xlsxPath: string
  opsConfigPath: string
}

export type MiniConfigStatus = {
  config: MiniConfig
  keysReady: boolean
  ossKeysPresent: boolean
  fcConfigPresent: boolean
  xlsxReady: boolean
  xlsxFileName: string
  opsSource: 'default' | 'imported'
  opsUpdatedAt: string | null
}

export type MiniDevice = {
  device_id: string
  store_name: string
  cdk_hash: string
  cdk_display: string
  cdk_type: MiniCdkType | string
  status: 'active' | 'revoked' | string
  device_model: string
  os_version: string
  app_version: string
  activated_at: string | null
  last_seen_date?: string | null
  last_seen_at: string | null
  revoked_at: string | null
  note?: string
}

export type MiniCdk = {
  cdk_hash: string
  cdk: string
  cdk_display: string
  type: MiniCdkType | string
  status: 'unused' | 'consumed' | 'revoked' | string
  note: string
  created_at: string
  expires_at: string | null
  consumed_by_device: string | null
  consumed_at: string | null
}

export type MiniLicensesPayload = {
  devices: MiniDevice[]
  codes: MiniCdk[]
}

export type MiniHealthResult = {
  ok: boolean
  http_status: number
  configured: boolean
  service: string
  latency_ms: number
  error: string
}

export type MiniDeleteResult = {
  deleted: string[]
  count: number
}

export type MiniRecipeItem = {
  id: string
  name: string
  cats: string[]
  raw_cat: string
  status: 'normal' | 'new' | 'natural_delist' | 'hard_delist' | string
  ice: string[] | null
  hot: string[] | null
  note: string
  is_overridden: boolean
  original: {
    ice: string[] | null
    hot: string[] | null
    note: string
  }
  updated_at: string | null
}

export type MiniRecipesPayload = {
  categories: string[]
  total: number
  overridden_count: number
  recipes: MiniRecipeItem[]
}

export type MiniRecipePatch = {
  ice?: string[] | null
  hot?: string[] | null
  note?: string
}

export type MiniEmergencyNotice = {
  id: string
  level: string
  startDate: string
  expireDate: string
  title: string
  detail: string
}

export type MiniOpsLevel = 'launch' | 'natural' | 'cutoff' | 'normal'

export type MiniOpsNotice = {
  id: string
  level: MiniOpsLevel
  tag: string
  startDate: string
  expireDate: string
  dateLabel?: string
  title: string
  detail: string
}

export type MiniBrewPreset = {
  name: string
  brewMinutes: number
  expiryMinutes: number
  status: 'active' | 'cutoff'
}

export type MiniExpiryPreset = {
  name: string
  minutes: number
  category: 'solid' | 'tea'
  status: 'active' | 'cutoff'
}

export type MiniClosingItem = {
  id: string
  text: string
}

export type MiniOpsConfig = {
  emergencyNotices: MiniEmergencyNotice[]
  opsNotices: MiniOpsNotice[]
  presets: {
    brew: MiniBrewPreset[]
    expiry: MiniExpiryPreset[]
  }
  closingChecklist: MiniClosingItem[]
}

export type MiniPushResult = {
  version: string
  updated_at: string
  recipe_count: number
  overridden_count: number
  size_bytes: number
  sync_sha256: string
  manifest_sha256: string
  preserved_nodes: string[]
}

export type MiniLocalSyncResult = {
  saved: boolean
  version?: string
  updated_at?: string
  recipe_count?: number
  overridden_count?: number
  size_bytes?: number
  sha256?: string
  output_name?: string
}

export type MiniVerifyResult = {
  ok: boolean
  version: string
  updated_at: string
  recipe_count: number
  emergency_count: number
  ops_count: number
  size_bytes: number
  sha256_prefix: string
  has_app_node: boolean
  has_voices_node: boolean
}

export type MiniVoicePack = {
  id: string
  name: string
  desc: string
  version: string
  zipObjectKey: string
  sha256: string
  sizeBytes: number
  fileCount: number
  updatedAt: string
}

export type MiniVoicePacksPayload = {
  version: string
  updated_at: string
  packs: MiniVoicePack[]
  ffmpeg_available: boolean
}

export type MiniUploadVoiceInput = {
  packId: string
  name: string
  sourcePath: string
  subtitle?: string
  normalize: boolean
}

export type MiniUploadVoiceResult = {
  pack: MiniVoicePack
  version: string
  updated_at: string
  packs: MiniVoicePack[]
  normalized: boolean
  ffmpeg_available: boolean
  preserved_nodes: string[]
}

export type MiniDeleteVoiceResult = {
  deleted_id: string
  version: string
  updated_at: string
  packs: MiniVoicePack[]
  ffmpeg_available: boolean
  preserved_nodes: string[]
}

export type MiniPickKind = 'keysDir' | 'xlsx' | 'opsImport' | 'voiceDir' | 'voiceZip'

export interface MiniBridge {
  getConfig(): Promise<MiniConfigStatus>
  saveConfig(config: MiniConfig): Promise<MiniConfigStatus>
  pickPath(kind: MiniPickKind): Promise<string | null>
  importOpsConfig(filePath: string): Promise<MiniOpsConfig>
  loadOpsConfig(): Promise<MiniOpsConfig>
  saveOpsConfig(config: MiniOpsConfig): Promise<MiniOpsConfig>
  healthCheck(): Promise<MiniHealthResult>
  listLicenses(): Promise<MiniLicensesPayload>
  generateCdk(input: { cdkType: MiniCdkType; ttl: MiniCdkTtl; note: string }): Promise<MiniCdk>
  revokeCode(cdkHash: string): Promise<MiniCdk>
  revokeDevice(deviceId: string): Promise<MiniDevice>
  restoreDevice(deviceId: string): Promise<MiniDevice>
  renameDevice(deviceId: string, storeName: string): Promise<MiniDevice>
  deleteDevices(deviceIds: string[]): Promise<MiniDeleteResult>
  loadRecipes(): Promise<MiniRecipesPayload>
  saveRecipeOverride(name: string, patch: MiniRecipePatch): Promise<MiniRecipesPayload>
  resetRecipeOverride(name: string): Promise<MiniRecipesPayload>
  pushStoreSync(opsConfig: MiniOpsConfig): Promise<MiniPushResult>
  saveLocalSync(opsConfig: MiniOpsConfig): Promise<MiniLocalSyncResult>
  verifyCloudReadonly(): Promise<MiniVerifyResult>
  listVoicePacks(): Promise<MiniVoicePacksPayload>
  uploadVoicePack(input: MiniUploadVoiceInput): Promise<MiniUploadVoiceResult>
  deleteVoicePack(packId: string): Promise<MiniDeleteVoiceResult>
}

export const MINI_OPS_LEVEL_META: Record<MiniOpsLevel, { label: string; tag: string }> = {
  launch: { label: '即将上新', tag: '上新' },
  natural: { label: '自然消耗', tag: '自然消耗' },
  cutoff: { label: '一刀切下市', tag: '一刀切' },
  normal: { label: '常规事务', tag: '常规' },
}

export function defaultMiniOpsConfig(): MiniOpsConfig {
  return {
    emergencyNotices: [],
    opsNotices: [],
    presets: { brew: [], expiry: [] },
    closingChecklist: [
      { id: 'cl_waste', text: '当日闭店废弃料已清理' },
      { id: 'cl_thaw', text: '今日解冻单已操作核对' },
      { id: 'cl_cutoff', text: '一刀切下市物料已确认清库' },
    ],
  }
}

export function normalizeMiniOpsConfig(raw: unknown): MiniOpsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('运营配置格式无效，须为 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  const rawEm = obj.emergencyNotices
  const emergencyNotices = Array.isArray(rawEm)
    ? rawEm.filter((x): x is MiniEmergencyNotice => !!x && typeof x === 'object')
    : rawEm && typeof rawEm === 'object'
      ? [rawEm as MiniEmergencyNotice]
      : []
  const opsNotices = Array.isArray(obj.opsNotices)
    ? obj.opsNotices.filter((x): x is MiniOpsNotice => !!x && typeof x === 'object')
    : []
  const rawPresets = obj.presets && typeof obj.presets === 'object' && !Array.isArray(obj.presets)
    ? (obj.presets as Record<string, unknown>)
    : {}
  const brew = Array.isArray(rawPresets.brew)
    ? rawPresets.brew.filter((x): x is MiniBrewPreset => !!x && typeof x === 'object')
    : []
  const expiry = Array.isArray(rawPresets.expiry)
    ? rawPresets.expiry.filter((x): x is MiniExpiryPreset => !!x && typeof x === 'object')
    : []
  const closingChecklist = Array.isArray(obj.closingChecklist)
    ? obj.closingChecklist.filter((x): x is MiniClosingItem => !!x && typeof x === 'object')
    : []

  return {
    emergencyNotices: structuredClone(emergencyNotices),
    opsNotices: structuredClone(opsNotices),
    presets: {
      brew: structuredClone(brew),
      expiry: structuredClone(expiry),
    },
    closingChecklist: structuredClone(closingChecklist),
  }
}

export const MINI_REQUIRED_VOICE_FILES = [
  'preview.mp3',
  'open_10m.mp3',
  'close_30m.mp3',
  'brew_jasmine_done.mp3',
  'brew_thai_done.mp3',
  'brew_custom_done.mp3',
  'exp_jasmine.mp3',
  'exp_thai.mp3',
  'exp_pearl.mp3',
  'exp_cassava.mp3',
  'exp_orange.mp3',
  'warn_generic.mp3',
  'exp_generic.mp3',
  'short_exp.mp3',
] as const

const MINI_VOICE_ID_RE = /^[a-z0-9_-]{2,24}$/

export function validateMiniVoicePackId(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: '英文 ID 须为 2–24 位小写字母、数字、下划线或短横线' }
  }
  const value = raw.trim()
  if (!MINI_VOICE_ID_RE.test(value)) {
    return { ok: false, error: '英文 ID 仅支持 2–24 位小写字母、数字、_ 或 -' }
  }
  return { ok: true, value }
}

export function validateMiniVoicePackName(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: '显示名称须为文本（1–24 字）' }
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: '显示名称不能包含换行或控制字符' }
  }
  const value = raw.trim()
  if (value.length < 1 || value.length > 24) {
    return { ok: false, error: '显示名称长度须在 1–24 字之间' }
  }
  return { ok: true, value }
}

export function formatMiniBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function validateMiniStoreName(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: '门店名称须为文本（1–40 字）' }
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: '门店名称不能包含换行或控制字符' }
  }
  const value = raw.trim()
  if (value.length < 1 || value.length > 40) {
    return { ok: false, error: '门店名称长度须在 1–40 字之间' }
  }
  return { ok: true, value }
}

/**
 * Pure client-side hard gate mirroring backend delete_devices fail-closed check:
 * refuses the entire batch if ANY selected device is not already revoked.
 */
export function checkMiniDeleteSelection(
  devices: readonly MiniDevice[],
  selectedIds: readonly string[],
): { allowed: boolean; unrevokedStores: string[]; validIds: string[] } {
  const byId = new Map(devices.map((d) => [d.device_id, d]))
  const validIds: string[] = []
  const unrevokedStores: string[] = []
  for (const rawId of selectedIds) {
    const id = rawId.trim()
    if (!id || validIds.includes(id)) continue
    const dev = byId.get(id)
    if (!dev) continue
    validIds.push(id)
    if (dev.status !== 'revoked') {
      unrevokedStores.push((dev.store_name || '').trim() || dev.device_id)
    }
  }
  return {
    allowed: validIds.length > 0 && unrevokedStores.length === 0,
    unrevokedStores,
    validIds,
  }
}

export function formatMiniUtcToBeijing(ts: string | null | undefined): string {
  if (!ts) return '—'
  const parsed = new Date(ts)
  if (Number.isNaN(parsed.getTime())) return String(ts)
  const bj = new Date(parsed.getTime() + 8 * 3600000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`
}

export function parseMiniLinesInput(text: string): string[] | null {
  const lines = text
    .split(/[\r\n]+|｜/)
    .map((s) => s.trim())
    .filter(Boolean)
  return lines.length ? lines : null
}

export function formatMiniLinesInput(lines: string[] | null | undefined): string {
  return Array.isArray(lines) && lines.length ? lines.join('\n') : ''
}

export type MiniRecipeStatus = 'normal' | 'new' | 'natural_delist' | 'hard_delist'

export type MiniSqliteRecipeEntry = {
  name: string
  raw_cat: string
  status: MiniRecipeStatus
  ice: string[] | null
  hot: string[] | null
  note: string
}

export function mapHermesStatusToMini(status: RecipeLifecycleStatus | string): MiniRecipeStatus {
  if (status === 'new') return 'new'
  if (status === 'natural_deplete' || status === 'natural_delist') return 'natural_delist'
  if (status === 'hard_cut' || status === 'hard_delist') return 'hard_delist'
  return 'normal'
}

function splitRecipeToMiniLines(text: string): string[] | null {
  const clean = text.trim()
  if (!clean) return null
  const lines = clean
    .split(/[\r\n]+|｜|；|;/)
    .map((s) => s.trim())
    .filter(Boolean)
  return lines.length ? lines : null
}

/**
 * Lossless converter from Hermes SQLite recipes to Mini store_sync.json recipe payload entries.
 * Preserves ice/hot recipes separately and maps all 4 status colors (new/normal/natural_delist/hard_delist).
 */
export function buildMiniRecipeSyncItems(recipes: readonly RecipeRecord[]): MiniSqliteRecipeEntry[] {
  const seen = new Set<string>()
  const out: MiniSqliteRecipeEntry[] = []
  for (const rec of recipes) {
    const name = (rec.itemName || '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const { ice, hot } = splitIceHotRecipe(rec.standardRecipe, rec.iceRecipe, rec.hotRecipe)
    out.push({
      name,
      raw_cat: (rec.category || '').trim() || '咖啡',
      status: mapHermesStatusToMini(rec.lifecycleStatus),
      ice: splitRecipeToMiniLines(ice),
      hot: splitRecipeToMiniLines(hot),
      note: (rec.note || '').trim(),
    })
  }
  return out
}
