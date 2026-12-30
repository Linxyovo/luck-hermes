export type BakeryStatus = 'low_stock' | 'ok' | 'near_cap' | 'over_cap'
export type TrendCadence = 'daily' | 'weekly'
export type TrendDir = 'up' | 'down' | 'flat' | 'none'

export type ReviewCounts = {
  urgent_restock: number
  lock_zero: number
  short_shipped: number
  trend_total: number
  trend_up: number
  trend_down: number
  stagnant: number
  high_waste: number
  all_core_count: number
}

export type ReviewMeta = {
  schema_version: '1.0'
  generated_at: string
  snapshot_date: string
  exclude_weekends: boolean
  bakery_daily_target: number
  bakery_fridge_cap: number
  counts: ReviewCounts
}

export type UrgentRestockItem = {
  name: string
  category: string
  stock_display: string
  in_transit_display: string
  daily_rate_display: string
  days_left: number | null
  reason: string
}

export type LockZeroItem = {
  name: string
  tags: string[]
  stock_display: string
  days_left: number | null
  reason: string
}

export type ShortShippedItem = {
  delivery_date: string
  name: string
  ordered_qty: number | string
  arrived_qty: number | string
}

export type ActionCenter = {
  urgent_restock: UrgentRestockItem[]
  lock_zero: LockZeroItem[]
  short_shipped: ShortShippedItem[]
}

export type BakeryItem = {
  name: string
  stock_display?: string
  chilled_stock?: number
  frozen_stock?: number
  in_transit_display?: string
  total_stock?: number
  status?: string
}

export type BakerySummary = {
  total_stock: number
  chilled_stock: number
  frozen_stock: number
  in_transit_total: number
  daily_target: number
  fridge_cap: number
  load_pct: number
  status: BakeryStatus
  items: BakeryItem[]
}

export type TrendSeriesPoint = {
  label: string
  value: number
  waste: number
}

export type ReviewEngineConfig = {
  bakeryFridgeCap: number
  bakeryDailyTarget: number
  anomalyThresholdPct: number
  excludeAnomalyCategories: string[]
  excludeWeekends: boolean
}

export const DEFAULT_REVIEW_CONFIG: ReviewEngineConfig = {
  bakeryFridgeCap: 90,
  bakeryDailyTarget: 30,
  anomalyThresholdPct: 25,
  excludeAnomalyCategories: ['面包轻食', '轻食', '烘焙', '甜点'],
  excludeWeekends: true,
}

export function normalizeReviewConfig(raw: unknown): ReviewEngineConfig {
  const src = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const num = (k: string, def: number, min: number, max: number) => {
    const v = Number(src[k])
    if (!Number.isFinite(v)) return def
    return Math.max(min, Math.min(max, Math.round(v * 10) / 10))
  }
  const cats = Array.isArray(src.excludeAnomalyCategories)
    ? [
        ...new Set(
          src.excludeAnomalyCategories
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter((x) => x.length > 0 && x.length <= 32),
        ),
      ]
    : [...DEFAULT_REVIEW_CONFIG.excludeAnomalyCategories]
  return {
    bakeryFridgeCap: num('bakeryFridgeCap', DEFAULT_REVIEW_CONFIG.bakeryFridgeCap, 10, 1000),
    bakeryDailyTarget: num('bakeryDailyTarget', DEFAULT_REVIEW_CONFIG.bakeryDailyTarget, 1, 500),
    anomalyThresholdPct: num('anomalyThresholdPct', DEFAULT_REVIEW_CONFIG.anomalyThresholdPct, 5, 200),
    excludeAnomalyCategories: cats,
    excludeWeekends: typeof src.excludeWeekends === 'boolean' ? src.excludeWeekends : DEFAULT_REVIEW_CONFIG.excludeWeekends,
  }
}

export type TrendItem = {
  pool_id: string
  gs_codes: string[]
  name: string
  category: string
  is_core_category: boolean
  cadence: TrendCadence
  unit: string
  stock_display: string
  in_transit_display: string
  daily_rate: number
  daily_rate_display: string
  baseline_rate: number | null
  baseline_rate_display: string
  delta_pct: number | null
  trend_dir: TrendDir
  trend_eligible: boolean
  days_left: number | null
  recent_waste: number
  flags: string[]
  series: TrendSeriesPoint[]
  is_stopsale?: boolean
  stopsale_days?: number
  thaw_qty?: number | null
  chilled_qty?: number | null
  thaw_display?: string
}

export type ReviewSnapshot = {
  meta: ReviewMeta
  action_center: ActionCenter
  bakery_summary: BakerySummary
  trend_items: TrendItem[]
}

export type ReviewReadErrorCode = 'unconfigured' | 'missing' | 'invalid' | 'io_error'

export type ReviewSnapshotResult =
  | { ok: true; source: 'local_sqlite' | 'dataWorkDir' | 'scriptDir'; snapshot: ReviewSnapshot }
  | { ok: false; code: ReviewReadErrorCode; message: string }

export type ReviewFilterTab = 'anomaly' | 'up' | 'down' | 'stagnant' | 'waste' | 'all'
export type ReviewCadenceMode = 'daily' | 'weekly'

const BAKERY_STATUSES = new Set<BakeryStatus>(['low_stock', 'ok', 'near_cap', 'over_cap'])
const TREND_CADENCES = new Set<TrendCadence>(['daily', 'weekly'])
const TREND_DIRS = new Set<TrendDir>(['up', 'down', 'flat', 'none'])

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function isStr(v: unknown): v is string {
  return typeof v === 'string'
}

function isNumOrNull(v: unknown): v is number | null {
  return v === null || isFiniteNum(v)
}

function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isStr)
}

function isQty(v: unknown): v is number | string {
  return isFiniteNum(v) || isStr(v)
}

function actualKind(obj: Record<string, unknown>, key: string): string {
  if (!(key in obj)) return 'missing'
  const v = obj[key]
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number' && !Number.isFinite(v)) return 'non-finite number'
  return typeof v
}

function fieldErr(path: string, expected: string, obj: Record<string, unknown>, key: string): string {
  if (!(key in obj)) return `${path} 字段缺失（期望 ${expected}）`
  return `${path} 字段非法（期望 ${expected}，实际为 ${actualKind(obj, key)}）`
}

function checkEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: Set<T>,
  expected: string,
): string | null {
  if (!(key in obj) || !isStr(obj[key])) return fieldErr(path, expected, obj, key)
  if (!allowed.has(obj[key] as T)) return `${path} 枚举值非法（期望 ${expected}）`
  return null
}

function validateCounts(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  const keys: (keyof ReviewCounts)[] = [
    'urgent_restock',
    'lock_zero',
    'short_shipped',
    'trend_total',
    'trend_up',
    'trend_down',
    'stagnant',
    'high_waste',
    'all_core_count',
  ]
  for (const k of keys) {
    if (!(k in raw) || !isFiniteNum(raw[k])) {
      return fieldErr(`${basePath}.${k}`, 'number', raw, k)
    }
  }
  return null
}

function validateUrgentItem(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  const checks: [string, (v: unknown) => boolean, string][] = [
    ['name', isStr, 'string'],
    ['category', isStr, 'string'],
    ['stock_display', isStr, 'string'],
    ['in_transit_display', isStr, 'string'],
    ['daily_rate_display', isStr, 'string'],
    ['days_left', isNumOrNull, 'number|null'],
    ['reason', isStr, 'string'],
  ]
  for (const [k, ok, exp] of checks) {
    if (!(k in raw) || !ok(raw[k])) return fieldErr(`${basePath}.${k}`, exp, raw, k)
  }
  return null
}

function validateLockZeroItem(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  const checks: [string, (v: unknown) => boolean, string][] = [
    ['name', isStr, 'string'],
    ['tags', isStrArray, 'string[]'],
    ['stock_display', isStr, 'string'],
    ['days_left', isNumOrNull, 'number|null'],
    ['reason', isStr, 'string'],
  ]
  for (const [k, ok, exp] of checks) {
    if (!(k in raw) || !ok(raw[k])) return fieldErr(`${basePath}.${k}`, exp, raw, k)
  }
  return null
}

function validateShortShippedItem(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  const checks: [string, (v: unknown) => boolean, string][] = [
    ['delivery_date', isStr, 'string'],
    ['name', isStr, 'string'],
    ['ordered_qty', isQty, 'number|string'],
    ['arrived_qty', isQty, 'number|string'],
  ]
  for (const [k, ok, exp] of checks) {
    if (!(k in raw) || !ok(raw[k])) return fieldErr(`${basePath}.${k}`, exp, raw, k)
  }
  return null
}

function validateBakeryItem(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  if (!('name' in raw) || !isStr(raw.name)) return fieldErr(`${basePath}.name`, 'string', raw, 'name')
  const optionalChecks: [string, (v: unknown) => boolean, string][] = [
    ['stock_display', isStr, 'string'],
    ['chilled_stock', isFiniteNum, 'number'],
    ['frozen_stock', isFiniteNum, 'number'],
    ['in_transit_display', isStr, 'string'],
    ['total_stock', isFiniteNum, 'number'],
    ['status', isStr, 'string'],
  ]
  for (const [k, ok, exp] of optionalChecks) {
    if (k in raw && raw[k] !== undefined && !ok(raw[k])) {
      return fieldErr(`${basePath}.${k}`, exp, raw, k)
    }
  }
  return null
}

function validateSeriesPoint(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  const checks: [string, (v: unknown) => boolean, string][] = [
    ['label', isStr, 'string'],
    ['value', isFiniteNum, 'number'],
    ['waste', isFiniteNum, 'number'],
  ]
  for (const [k, ok, exp] of checks) {
    if (!(k in raw) || !ok(raw[k])) return fieldErr(`${basePath}.${k}`, exp, raw, k)
  }
  return null
}

function validateTrendItem(raw: unknown, basePath: string): string | null {
  if (!isRecord(raw)) return `${basePath} 字段非法（期望 object，实际为 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`
  const checks: [string, (v: unknown) => boolean, string][] = [
    ['pool_id', isStr, 'string'],
    ['gs_codes', isStrArray, 'string[]'],
    ['name', isStr, 'string'],
    ['category', isStr, 'string'],
    ['is_core_category', (v) => typeof v === 'boolean', 'boolean'],
    ['unit', isStr, 'string'],
    ['stock_display', isStr, 'string'],
    ['in_transit_display', isStr, 'string'],
    ['daily_rate', isFiniteNum, 'number'],
    ['daily_rate_display', isStr, 'string'],
    ['baseline_rate', isNumOrNull, 'number|null'],
    ['baseline_rate_display', isStr, 'string'],
    ['delta_pct', isNumOrNull, 'number|null'],
    ['trend_eligible', (v) => typeof v === 'boolean', 'boolean'],
    ['days_left', isNumOrNull, 'number|null'],
    ['recent_waste', isFiniteNum, 'number'],
    ['flags', isStrArray, 'string[]'],
  ]
  for (const [k, ok, exp] of checks) {
    if (!(k in raw) || !ok(raw[k])) return fieldErr(`${basePath}.${k}`, exp, raw, k)
  }
  const cadenceErr = checkEnum(raw, 'cadence', `${basePath}.cadence`, TREND_CADENCES, 'daily|weekly')
  if (cadenceErr) return cadenceErr
  const dirErr = checkEnum(raw, 'trend_dir', `${basePath}.trend_dir`, TREND_DIRS, 'up|down|flat|none')
  if (dirErr) return dirErr
  if (!('series' in raw) || !Array.isArray(raw.series)) {
    return fieldErr(`${basePath}.series`, 'array', raw, 'series')
  }
  for (let j = 0; j < raw.series.length; j++) {
    const ptErr = validateSeriesPoint(raw.series[j], `${basePath}.series[${j}]`)
    if (ptErr) return ptErr
  }
  const optionalChecks: [string, (v: unknown) => boolean, string][] = [
    ['is_stopsale', (v) => typeof v === 'boolean', 'boolean'],
    ['stopsale_days', isFiniteNum, 'number'],
    ['thaw_qty', isNumOrNull, 'number|null'],
    ['chilled_qty', isNumOrNull, 'number|null'],
    ['thaw_display', isStr, 'string'],
  ]
  for (const [k, ok, exp] of optionalChecks) {
    if (k in raw && raw[k] !== undefined && !ok(raw[k])) {
      return fieldErr(`${basePath}.${k}`, exp, raw, k)
    }
  }
  return null
}

export function parseReviewSnapshot(
  raw: unknown,
): { ok: true; snapshot: ReviewSnapshot } | { ok: false; reason: string } {
  if (!isRecord(raw)) {
    return { ok: false, reason: '快照根节点不是有效 JSON 对象。' }
  }
  for (const key of ['meta', 'action_center', 'bakery_summary', 'trend_items'] as const) {
    if (!(key in raw)) {
      return { ok: false, reason: `快照缺少必需顶层字段：${key}` }
    }
  }
  const { meta, action_center, bakery_summary, trend_items } = raw
  if (!isRecord(meta)) {
    return { ok: false, reason: fieldErr('meta', 'object', raw, 'meta') }
  }
  if (!('schema_version' in meta) || !isStr(meta.schema_version)) {
    return { ok: false, reason: fieldErr('meta.schema_version', '"1.0"', meta, 'schema_version') }
  }
  if (meta.schema_version !== '1.0') {
    return { ok: false, reason: 'meta.schema_version 版本不匹配（期望 "1.0"）' }
  }
  const metaChecks: [string, (v: unknown) => boolean, string][] = [
    ['generated_at', isStr, 'string'],
    ['snapshot_date', isStr, 'string'],
    ['exclude_weekends', (v) => typeof v === 'boolean', 'boolean'],
    ['bakery_daily_target', isFiniteNum, 'number'],
    ['bakery_fridge_cap', isFiniteNum, 'number'],
  ]
  for (const [k, ok, exp] of metaChecks) {
    if (!(k in meta) || !ok(meta[k])) return { ok: false, reason: fieldErr(`meta.${k}`, exp, meta, k) }
  }
  const countsErr = validateCounts(meta.counts, 'meta.counts')
  if (countsErr) return { ok: false, reason: countsErr }

  if (!isRecord(action_center)) {
    return { ok: false, reason: fieldErr('action_center', 'object', raw, 'action_center') }
  }
  if (!Array.isArray(action_center.urgent_restock)) {
    return { ok: false, reason: fieldErr('action_center.urgent_restock', 'array', action_center, 'urgent_restock') }
  }
  for (let i = 0; i < action_center.urgent_restock.length; i++) {
    const err = validateUrgentItem(action_center.urgent_restock[i], `action_center.urgent_restock[${i}]`)
    if (err) return { ok: false, reason: err }
  }
  if (!Array.isArray(action_center.lock_zero)) {
    return { ok: false, reason: fieldErr('action_center.lock_zero', 'array', action_center, 'lock_zero') }
  }
  for (let i = 0; i < action_center.lock_zero.length; i++) {
    const err = validateLockZeroItem(action_center.lock_zero[i], `action_center.lock_zero[${i}]`)
    if (err) return { ok: false, reason: err }
  }
  if (!Array.isArray(action_center.short_shipped)) {
    return { ok: false, reason: fieldErr('action_center.short_shipped', 'array', action_center, 'short_shipped') }
  }
  for (let i = 0; i < action_center.short_shipped.length; i++) {
    const err = validateShortShippedItem(action_center.short_shipped[i], `action_center.short_shipped[${i}]`)
    if (err) return { ok: false, reason: err }
  }

  if (!isRecord(bakery_summary)) {
    return { ok: false, reason: fieldErr('bakery_summary', 'object', raw, 'bakery_summary') }
  }
  const bakeryChecks: [string, (v: unknown) => boolean, string][] = [
    ['total_stock', isFiniteNum, 'number'],
    ['chilled_stock', isFiniteNum, 'number'],
    ['frozen_stock', isFiniteNum, 'number'],
    ['in_transit_total', isFiniteNum, 'number'],
    ['daily_target', isFiniteNum, 'number'],
    ['fridge_cap', isFiniteNum, 'number'],
    ['load_pct', isFiniteNum, 'number'],
  ]
  for (const [k, ok, exp] of bakeryChecks) {
    if (!(k in bakery_summary) || !ok(bakery_summary[k])) {
      return { ok: false, reason: fieldErr(`bakery_summary.${k}`, exp, bakery_summary, k) }
    }
  }
  const bakeryStatusErr = checkEnum(
    bakery_summary,
    'status',
    'bakery_summary.status',
    BAKERY_STATUSES,
    'low_stock|ok|near_cap|over_cap',
  )
  if (bakeryStatusErr) return { ok: false, reason: bakeryStatusErr }
  if (!Array.isArray(bakery_summary.items)) {
    return { ok: false, reason: fieldErr('bakery_summary.items', 'array', bakery_summary, 'items') }
  }
  for (let i = 0; i < bakery_summary.items.length; i++) {
    const err = validateBakeryItem(bakery_summary.items[i], `bakery_summary.items[${i}]`)
    if (err) return { ok: false, reason: err }
  }

  if (!Array.isArray(trend_items)) {
    return { ok: false, reason: fieldErr('trend_items', 'array', raw, 'trend_items') }
  }
  for (let i = 0; i < trend_items.length; i++) {
    const err = validateTrendItem(trend_items[i], `trend_items[${i}]`)
    if (err) return { ok: false, reason: err }
  }

  return {
    ok: true,
    snapshot: {
      meta: meta as unknown as ReviewMeta,
      action_center: action_center as unknown as ActionCenter,
      bakery_summary: bakery_summary as unknown as BakerySummary,
      trend_items: trend_items as unknown as TrendItem[],
    },
  }
}

export function clampPercent(pct: number): number {
  if (!Number.isFinite(pct)) return 0
  return Math.max(0, Math.min(100, pct))
}

export function formatDelta(
  deltaPct: number | null,
  dir: TrendDir,
): { text: string; arrow: 'up' | 'down' | null; tone: 'up' | 'down' | 'flat' | 'none' } {
  if (dir === 'flat') return { text: '持平', arrow: null, tone: 'flat' }
  if (dir === 'none' || deltaPct === null || !Number.isFinite(deltaPct)) {
    return { text: '—', arrow: null, tone: 'none' }
  }
  if (dir === 'up') {
    if (deltaPct > 999) return { text: '>999%', arrow: 'up', tone: 'up' }
    return { text: `+${Math.round(deltaPct)}%`, arrow: 'up', tone: 'up' }
  }
  return { text: `-${Math.round(Math.abs(deltaPct))}%`, arrow: 'down', tone: 'down' }
}

export function formatSnapshotMmDd(dateText: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateText.trim())
  return m ? `${m[2]}-${m[3]}` : '—'
}

export function filterTrendItems(
  items: TrendItem[],
  opts: {
    tab: ReviewFilterTab
    cadence: ReviewCadenceMode
    query: string
    category?: string
  },
): TrendItem[] {
  const q = opts.query.trim().toLowerCase()
  const cat = opts.category?.trim() || ''

  const cadenceFiltered = items.filter((item) =>
    opts.cadence === 'daily' ? item.cadence === 'daily' : true,
  )

  const queryFiltered = q
    ? cadenceFiltered.filter(
        (item) =>
          item.name.toLowerCase().includes(q) ||
          item.gs_codes.some((code) => code.toLowerCase().includes(q)),
      )
    : cadenceFiltered

  switch (opts.tab) {
    case 'anomaly': {
      return queryFiltered
        .filter(
          (item) =>
            item.trend_eligible && (item.trend_dir === 'up' || item.trend_dir === 'down'),
        )
        .sort((a, b) => {
          if (a.trend_dir !== b.trend_dir) return a.trend_dir === 'up' ? -1 : 1
          return Math.abs(b.delta_pct ?? 0) - Math.abs(a.delta_pct ?? 0)
        })
    }
    case 'up':
      return queryFiltered
        .filter((item) => item.trend_eligible && item.trend_dir === 'up')
        .sort((a, b) => (b.delta_pct ?? -Infinity) - (a.delta_pct ?? -Infinity))
    case 'down':
      return queryFiltered
        .filter((item) => item.trend_eligible && item.trend_dir === 'down')
        .sort((a, b) => (a.delta_pct ?? Infinity) - (b.delta_pct ?? Infinity))
    case 'stagnant':
      return queryFiltered
        .filter((item) => item.flags.includes('stagnant'))
        .sort((a, b) => {
          const av = a.days_left === null ? -Infinity : a.days_left
          const bv = b.days_left === null ? -Infinity : b.days_left
          return bv - av
        })
    case 'waste':
      return queryFiltered
        .filter((item) => item.flags.includes('high_waste'))
        .sort((a, b) => b.recent_waste - a.recent_waste)
    case 'all': {
      const catFiltered = cat ? queryFiltered.filter((i) => i.category === cat) : queryFiltered
      return [...catFiltered].sort((a, b) => {
        if (a.is_core_category !== b.is_core_category) return a.is_core_category ? -1 : 1
        const c = a.category.localeCompare(b.category, 'zh-CN')
        if (c !== 0) return c
        return a.name.localeCompare(b.name, 'zh-CN')
      })
    }
  }
}

export type SparklineGeometry = {
  points: { x: number; y: number }[]
  path: string
  lastX: number
  lastY: number
  baselineY: number | null
  yMin: number
  yMax: number
}

export function computeSparkline(
  series: TrendSeriesPoint[],
  baselineRate: number | null,
  width: number,
  height: number,
  padY = 6,
): SparklineGeometry {
  const values = series.map((p) => (Number.isFinite(p.value) ? p.value : 0))
  const hasBaseline = baselineRate !== null && Number.isFinite(baselineRate)
  if (values.length === 0) {
    const midY = height / 2
    return {
      points: [],
      path: '',
      lastX: width,
      lastY: midY,
      baselineY: hasBaseline ? midY : null,
      yMin: 0,
      yMax: 1,
    }
  }

  let dataMin = hasBaseline ? Math.min(...values, baselineRate) : Math.min(...values)
  let dataMax = hasBaseline ? Math.max(...values, baselineRate) : Math.max(...values)
  const rawSpan = dataMax - dataMin
  const maxAbs = hasBaseline
    ? Math.max(Math.abs(baselineRate), ...values.map((v) => Math.abs(v)), 0)
    : Math.max(...values.map((v) => Math.abs(v)), 0)
  // Lock minimum Y-span so flat or nearly flat series never exaggerate noise.
  const minSpan = hasBaseline
    ? Math.max(Math.abs(baselineRate) * 0.4, maxAbs * 0.25, 0.5)
    : Math.max(maxAbs * 0.25, 0.5)
  if (rawSpan < minSpan) {
    const center = (dataMin + dataMax) / 2
    dataMin = center - minSpan / 2
    dataMax = center + minSpan / 2
  } else {
    const margin = rawSpan * 0.08
    dataMin -= margin
    dataMax += margin
  }

  const usableH = Math.max(4, height - padY * 2)
  const span = Math.max(1e-6, dataMax - dataMin)
  const mapY = (v: number) => padY + (1 - (v - dataMin) / span) * usableH

  const points = values.map((v, i) => {
    const x = values.length === 1 ? width / 2 : (i / (values.length - 1)) * width
    return { x: Number(x.toFixed(2)), y: Number(mapY(v).toFixed(2)) }
  })
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ')
  const last = points[points.length - 1]
  return {
    points,
    path,
    lastX: last.x,
    lastY: last.y,
    baselineY: hasBaseline ? Number(mapY(baselineRate).toFixed(2)) : null,
    yMin: dataMin,
    yMax: dataMax,
  }
}

export type ComboChartGeometry = {
  ticks: { value: number; label: string; y: number }[]
  bars: {
    x: number
    y: number
    width: number
    height: number
    cx: number
    value: number
    valueLabel: string
    label: string
    waste: number
    wasteLabel: string
    isLast: boolean
  }[]
  linePath: string
  yMax: number
}

function niceCeilMax(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 3
  const stepCount = 3
  const roughStep = raw / stepCount
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)))
  const norm = roughStep / mag
  let niceNorm = 10
  if (norm <= 1) niceNorm = 1
  else if (norm <= 2) niceNorm = 2
  else if (norm <= 2.5) niceNorm = 2.5
  else if (norm <= 5) niceNorm = 5
  return Number((niceNorm * mag * stepCount).toPrecision(6))
}

function formatTickVal(val: number, maxVal: number): string {
  if (maxVal >= 30) return String(Math.round(val))
  if (maxVal >= 3) return Number.isInteger(val) ? String(val) : val.toFixed(1)
  return val.toFixed(2).replace(/\.?0+$/, '') || '0'
}

export function formatMetricCompact(val: number): string {
  if (!Number.isFinite(val)) return '0'
  if (Math.abs(val) >= 100) return String(Math.round(val))
  if (Math.abs(val) >= 10) return Number.isInteger(val) ? String(val) : val.toFixed(1)
  return val.toFixed(2).replace(/\.?0+$/, '') || '0'
}

export function computeComboChart(
  series: TrendSeriesPoint[],
  box: { left: number; right: number; top: number; bottom: number },
): ComboChartGeometry {
  const plotW = Math.max(40, box.right - box.left)
  const plotH = Math.max(40, box.bottom - box.top)
  const rawMax = series.reduce((m, p) => Math.max(m, Number.isFinite(p.value) ? p.value : 0), 0)
  const yMax = niceCeilMax(rawMax * 1.12)
  const mapY = (v: number) => box.bottom - Math.max(0, Math.min(1, v / yMax)) * plotH

  const ticks = [0, 1, 2, 3].map((i) => {
    const val = (yMax / 3) * i
    return {
      value: val,
      label: formatTickVal(val, yMax),
      y: Number(mapY(val).toFixed(2)),
    }
  })

  const n = series.length
  const slotW = n > 0 ? plotW / n : plotW
  const barW = Math.max(12, Math.min(26, slotW * 0.44))

  const bars = series.map((pt, i) => {
    const val = Number.isFinite(pt.value) && pt.value > 0 ? pt.value : 0
    const waste = Number.isFinite(pt.waste) && pt.waste > 0 ? pt.waste : 0
    const cx = box.left + slotW * (i + 0.5)
    const y = mapY(val)
    return {
      x: Number((cx - barW / 2).toFixed(2)),
      y: Number(y.toFixed(2)),
      width: Number(barW.toFixed(2)),
      height: Number(Math.max(0, box.bottom - y).toFixed(2)),
      cx: Number(cx.toFixed(2)),
      value: val,
      valueLabel: formatMetricCompact(val),
      label: pt.label,
      waste,
      wasteLabel: waste > 0 ? `损${formatMetricCompact(waste)}` : '',
      isLast: i === n - 1,
    }
  })

  const linePath = bars
    .map((b, i) => `${i === 0 ? 'M' : 'L'}${b.cx} ${b.y}`)
    .join(' ')

  return { ticks, bars, linePath, yMax }
}
