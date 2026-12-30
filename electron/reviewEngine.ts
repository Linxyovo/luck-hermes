import type { LocalStoreDb } from './localDb'
import {
  computeCoverageDays,
  normalizeLeadDays,
  resolveDeliveryDays,
} from '../shared/delivery'
import {
  DEFAULT_REVIEW_CONFIG,
  normalizeReviewConfig,
  parseReviewSnapshot,
  type BakeryItem,
  type BakeryStatus,
  type LockZeroItem,
  type ReviewEngineConfig,
  type ReviewSnapshot,
  type ShortShippedItem,
  type TrendDir,
  type TrendItem,
  type TrendSeriesPoint,
  type UrgentRestockItem,
} from '../shared/review'
import type { Settings } from '../shared/types'

type SkuRow = {
  gs_code: string
  name: string
  short_name: string
  category: string
  unit: string
  status: string
}

type InvRow = {
  business_date: string
  gs_code: string
  counted_qty: number
  unit_label: string
  base_qty: number | null
}

type OrderRow = {
  order_date: string
  order_no: string
  expected_arrival_date: string
  coverage_days: number
  gs_code: string
  final_qty: number
  is_locked_zero: number
}

type ArrivalRow = {
  arrival_date: string
  order_no: string
  gs_code: string
  expected_qty: number
  received_qty: number
  short_qty: number
}

type ThawRow = {
  business_date: string
  gs_code: string
  thaw_qty: number
  chilled_qty: number
}

type StopSaleRow = {
  business_date: string
  item_code: string
  item_name: string
  reason: string
  duration_minutes: number
}

type LossAttrRow = {
  business_date: string
  gs_code: string
  item_name: string
  loss_qty: number
}

const BAKERY_CATEGORY_HINTS = ['面包轻食', '轻食', '烘焙', '甜点', '糕点']
const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六']

function round1(v: number): number {
  return Math.round((v + Number.EPSILON) * 10) / 10
}

function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100
}

function fmtCompact(v: number): string {
  if (!Number.isFinite(v)) return '0'
  if (Math.abs(v) >= 100) return String(Math.round(v))
  if (Math.abs(v) >= 10) return Number.isInteger(v) ? String(v) : v.toFixed(1)
  return v.toFixed(2).replace(/\.?0+$/, '') || '0'
}

function isWeekendDate(iso: string): boolean {
  const dt = new Date(iso + 'T12:00:00Z')
  const wd = dt.getUTCDay()
  return wd === 0 || wd === 6
}

function weekdayShortLabel(iso: string): string {
  const dt = new Date(iso + 'T12:00:00Z')
  return WEEKDAY_LABELS[dt.getUTCDay()] ?? iso.slice(5)
}

function normalizeMatchName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '')
}

function isBakeryCategory(category: string, excludeCategories: string[]): boolean {
  const norm = category.trim()
  if (!norm) return false
  return BAKERY_CATEGORY_HINTS.some((hint) => norm.includes(hint)) ||
    excludeCategories.some((c) => norm === c && BAKERY_CATEGORY_HINTS.some((h) => c.includes(h)))
}

/**
 * Compute a Schema v1.0 ReviewSnapshot directly from local SQLite (`store.db`),
 * uniting 4 operational dimensions:
 *   1. Stop-sale isolation & baseline correction (never marks stopped items stagnant; drops stop-sale days from baseline)
 *   2. In-transit vs received separation using store `deliveryDays` + `leadDays`
 *   3. Thaw / chilled reserve linkage (explicit null -> UI renders '—', never fabricates 0)
 *   4. Parameterized bakery cap/target, anomaly threshold, excluded categories, and weekend exclusion
 */
export function computeReviewFromLocalDb(
  storeDb: LocalStoreDb,
  settings: Pick<Settings, 'deliveryCycle' | 'deliveryDays' | 'leadDays'>,
  options: { config?: Partial<ReviewEngineConfig> } = {},
): ReviewSnapshot | null {
  const db = storeDb.open()
  const latestRow = db
    .prepare('SELECT MAX(business_date) AS latest FROM inventory_snapshots')
    .get() as { latest: string | null } | undefined
  const snapshotDate = latestRow?.latest ?? null
  if (!snapshotDate) return null

  const savedConfig = storeDb.getReviewConfig()
  const config = normalizeReviewConfig({ ...DEFAULT_REVIEW_CONFIG, ...savedConfig, ...(options.config ?? {}) })
  const excludeSet = new Set(config.excludeAnomalyCategories.map((c) => c.trim()))

  const deliveryDays = resolveDeliveryDays(settings)
  const leadDays = normalizeLeadDays(settings.leadDays)
  const covMap = computeCoverageDays(deliveryDays)
  const covValues = Object.values(covMap)
  const avgCoverage = covValues.length ? covValues.reduce((a, b) => a + b, 0) / covValues.length : 2
  const urgentThresholdDays = round1(leadDays + Math.max(1, avgCoverage))

  // Load distinct recent dates (up to 28 days ending at snapshotDate)
  const dateRows = db
    .prepare(
      `SELECT DISTINCT business_date FROM inventory_snapshots
       WHERE business_date <= ?
       ORDER BY business_date DESC LIMIT 28`,
    )
    .all(snapshotDate) as { business_date: string }[]
  const allDates = dateRows.map((r) => r.business_date).reverse()
  if (!allDates.length) return null
  const minDate = allDates[0]

  const skus = db
    .prepare('SELECT gs_code, name, short_name, category, unit, status FROM sku_dictionary')
    .all() as SkuRow[]
  const skuMap = new Map(skus.map((s) => [s.gs_code, s]))

  const invRows = db
    .prepare(
      `SELECT business_date, gs_code, counted_qty, unit_label, base_qty
       FROM inventory_snapshots
       WHERE business_date BETWEEN ? AND ?
       ORDER BY business_date ASC`,
    )
    .all(minDate, snapshotDate) as InvRow[]

  // Index inventory by gs_code -> date -> qty
  const invBySku = new Map<string, Map<string, InvRow>>()
  for (const r of invRows) {
    let m = invBySku.get(r.gs_code)
    if (!m) {
      m = new Map()
      invBySku.set(r.gs_code, m)
    }
    m.set(r.business_date, r)
    if (!skuMap.has(r.gs_code)) {
      skuMap.set(r.gs_code, {
        gs_code: r.gs_code,
        name: r.gs_code,
        short_name: r.gs_code,
        category: '未分类',
        unit: r.unit_label || '件',
        status: 'active',
      })
    }
  }

  // Arrivals: index by (gs_code, arrival_date) and received order_nos
  const arrivalRows = db
    .prepare(
      `SELECT arrival_date, order_no, gs_code, expected_qty, received_qty, short_qty
       FROM arrival_logs
       WHERE arrival_date BETWEEN ? AND ?
       ORDER BY arrival_date DESC`,
    )
    .all(minDate, snapshotDate) as ArrivalRow[]
  const arrivalQtyBySkuDate = new Map<string, Map<string, number>>()
  const receivedOrderSku = new Set<string>()
  const recentShortShipped: ShortShippedItem[] = []
  const recentShortWindow = allDates.slice(-5)
  const recentShortSet = new Set(recentShortWindow)

  for (const a of arrivalRows) {
    if (a.order_no) receivedOrderSku.add(`${a.order_no}::${a.gs_code}`)
    let m = arrivalQtyBySkuDate.get(a.gs_code)
    if (!m) {
      m = new Map()
      arrivalQtyBySkuDate.set(a.gs_code, m)
    }
    m.set(a.arrival_date, (m.get(a.arrival_date) ?? 0) + (Number(a.received_qty) || 0))

    const isShort = (Number(a.short_qty) || 0) > 0 || ((Number(a.expected_qty) || 0) > 0 && (Number(a.received_qty) || 0) === 0)
    if (isShort && recentShortSet.has(a.arrival_date)) {
      const sku = skuMap.get(a.gs_code)
      recentShortShipped.push({
        delivery_date: a.arrival_date,
        name: sku?.short_name || sku?.name || a.gs_code,
        ordered_qty: round2(Number(a.expected_qty) || 0),
        arrived_qty: round2(Number(a.received_qty) || 0),
      })
    }
  }

  // In-transit orders: expected_arrival_date > snapshotDate AND not yet received in arrival_logs
  const orderRows = db
    .prepare(
      `SELECT order_date, order_no, expected_arrival_date, coverage_days, gs_code, final_qty, is_locked_zero
       FROM order_logs
       WHERE order_date BETWEEN ? AND ?`,
    )
    .all(minDate, snapshotDate) as OrderRow[]
  const inTransitBySku = new Map<string, number>()
  for (const o of orderRows) {
    if ((Number(o.final_qty) || 0) <= 0) continue
    const alreadyArrived = o.order_no ? receivedOrderSku.has(`${o.order_no}::${o.gs_code}`) : false
    const pendingByDate = o.expected_arrival_date ? o.expected_arrival_date > snapshotDate : o.order_date === snapshotDate
    if (!alreadyArrived && pendingByDate) {
      inTransitBySku.set(o.gs_code, (inTransitBySku.get(o.gs_code) ?? 0) + (Number(o.final_qty) || 0))
    }
  }

  // Stop-sale events: index by code and normalized name -> Set<date>
  const stopRows = db
    .prepare(
      `SELECT business_date, item_code, item_name, reason, duration_minutes
       FROM stopsale_events
       WHERE business_date BETWEEN ? AND ?`,
    )
    .all(minDate, snapshotDate) as StopSaleRow[]
  const stopDatesByCode = new Map<string, Set<string>>()
  const stopDatesByName = new Map<string, Set<string>>()
  for (const st of stopRows) {
    if (st.item_code) {
      let s = stopDatesByCode.get(st.item_code)
      if (!s) {
        s = new Set()
        stopDatesByCode.set(st.item_code, s)
      }
      s.add(st.business_date)
    }
    const nk = normalizeMatchName(st.item_name)
    if (nk) {
      let s = stopDatesByName.get(nk)
      if (!s) {
        s = new Set()
        stopDatesByName.set(nk, s)
      }
      s.add(st.business_date)
    }
  }

  // Thaw logs: latest entry per SKU up to snapshotDate
  const thawRows = db
    .prepare(
      `SELECT business_date, gs_code, thaw_qty, chilled_qty
       FROM thaw_logs
       WHERE business_date BETWEEN ? AND ?
       ORDER BY business_date ASC`,
    )
    .all(minDate, snapshotDate) as ThawRow[]
  const latestThawBySku = new Map<string, ThawRow>()
  for (const t of thawRows) latestThawBySku.set(t.gs_code, t)

  // Loss attribution: waste by (gs_code or name, date)
  const lossRows = db
    .prepare(
      `SELECT business_date, gs_code, item_name, loss_qty
       FROM loss_attribution
       WHERE business_date BETWEEN ? AND ?`,
    )
    .all(minDate, snapshotDate) as LossAttrRow[]
  const wasteBySkuDate = new Map<string, Map<string, number>>()
  const wasteByNameDate = new Map<string, Map<string, number>>()
  for (const l of lossRows) {
    const qty = Math.max(0, Number(l.loss_qty) || 0)
    if (l.gs_code) {
      let m = wasteBySkuDate.get(l.gs_code)
      if (!m) {
        m = new Map()
        wasteBySkuDate.set(l.gs_code, m)
      }
      m.set(l.business_date, (m.get(l.business_date) ?? 0) + qty)
    }
    const nk = normalizeMatchName(l.item_name)
    if (nk) {
      let m = wasteByNameDate.get(nk)
      if (!m) {
        m = new Map()
        wasteByNameDate.set(nk, m)
      }
      m.set(l.business_date, (m.get(l.business_date) ?? 0) + qty)
    }
  }

  const recentStopCheckDates = new Set(allDates.slice(-3))
  const trendItems: TrendItem[] = []
  const urgentRestock: UrgentRestockItem[] = []
  const lockZero: LockZeroItem[] = []
  const bakeryItems: BakeryItem[] = []
  let bakeryChilled = 0
  let bakeryFrozen = 0
  let bakeryTotal = 0
  let bakeryTransit = 0

  for (const [gsCode, sku] of skuMap.entries()) {
    const dayMap = invBySku.get(gsCode)
    if (!dayMap || dayMap.size === 0) continue

    const displayName = sku.short_name || sku.name || gsCode
    const unit = sku.unit || dayMap.get(snapshotDate)?.unit_label || '件'
    const category = sku.category || '未分类'
    const nameKey = normalizeMatchName(sku.name)
    const shortKey = normalizeMatchName(displayName)

    const stopDates = new Set<string>()
    for (const d of stopDatesByCode.get(gsCode) ?? []) stopDates.add(d)
    for (const d of stopDatesByName.get(nameKey) ?? []) stopDates.add(d)
    for (const d of stopDatesByName.get(shortKey) ?? []) stopDates.add(d)

    const isStopSale = [...stopDates].some((d) => recentStopCheckDates.has(d))

    // Compute per-day consumption: prevStock + arrivalToday - currentStock (clamped >= 0)
    const skuDates = [...dayMap.keys()].sort()
    const latestDate = skuDates[skuDates.length - 1]
    const latestInv = dayMap.get(latestDate)!
    const latestStock = Math.max(0, Number(latestInv.counted_qty) || 0)
    const inTransitQty = round2(inTransitBySku.get(gsCode) ?? 0)

    const wasteOf = (d: string) =>
      (wasteBySkuDate.get(gsCode)?.get(d) ?? 0) ||
      (wasteByNameDate.get(nameKey)?.get(d) ?? 0) ||
      (wasteByNameDate.get(shortKey)?.get(d) ?? 0)

    type DayObs = { date: string; usage: number; waste: number; isStop: boolean }
    const observations: DayObs[] = []
    for (let i = 1; i < skuDates.length; i++) {
      const prevDate = skuDates[i - 1]
      const curDate = skuDates[i]
      const prevStock = Math.max(0, Number(dayMap.get(prevDate)!.counted_qty) || 0)
      const curStock = Math.max(0, Number(dayMap.get(curDate)!.counted_qty) || 0)
      const arrived = arrivalQtyBySkuDate.get(gsCode)?.get(curDate) ?? 0
      const usage = Math.max(0, round2(prevStock + arrived - curStock))
      observations.push({
        date: curDate,
        usage,
        waste: round2(wasteOf(curDate)),
        isStop: stopDates.has(curDate),
      })
    }

    // Filter effective observations: exclude weekends if configured, AND ALWAYS exclude stop-sale days from rate/baseline calculation
    const nonWeekendObs = config.excludeWeekends
      ? observations.filter((o) => !isWeekendDate(o.date))
      : observations
    const effectiveObs = nonWeekendObs.filter((o) => !o.isStop)

    const recentWindow = effectiveObs.slice(-5)
    const baselineWindow = effectiveObs.slice(0, Math.max(0, effectiveObs.length - 5))

    const dailyRate = recentWindow.length
      ? round2(recentWindow.reduce((sum, o) => sum + o.usage, 0) / recentWindow.length)
      : 0
    const baselineRate = baselineWindow.length
      ? round2(baselineWindow.reduce((sum, o) => sum + o.usage, 0) / baselineWindow.length)
      : null

    let deltaPct: number | null = null
    let trendDir: TrendDir = 'none'
    if (baselineRate !== null && baselineRate > 0) {
      deltaPct = round1(((dailyRate - baselineRate) / baselineRate) * 100)
      if (deltaPct >= config.anomalyThresholdPct) trendDir = 'up'
      else if (deltaPct <= -config.anomalyThresholdPct) trendDir = 'down'
      else trendDir = 'flat'
    } else if (dailyRate > 0) {
      trendDir = 'flat'
    }

    const effectiveStock = latestStock + inTransitQty
    const daysLeft = dailyRate > 0 ? round1(effectiveStock / dailyRate) : null
    const recentWaste = round2(
      observations.slice(-5).reduce((sum, o) => sum + o.waste, 0) +
        (observations.length === 0 ? wasteOf(latestDate) : 0),
    )

    const flags: string[] = []
    if (isStopSale) flags.push('stopsale')
    if (recentWaste > 0 && (dailyRate <= 0 || recentWaste >= dailyRate * 0.5)) {
      flags.push('high_waste')
    }
    // Critical business rule: NEVER mark stop-sale items as stagnant!
    if (!isStopSale && latestStock > 0 && (daysLeft === null || daysLeft >= 14)) {
      flags.push('stagnant')
    }
    if (sku.status === 'exit') flags.push('exit')

    const excludedFromAnomaly = excludeSet.has(category)
    const trendEligible = !excludedFromAnomaly && !isStopSale && baselineRate !== null && baselineRate > 0

    const thaw = latestThawBySku.get(gsCode)
    const thawQty = thaw ? round2(Number(thaw.thaw_qty) || 0) : null
    const chilledQty = thaw ? round2(Number(thaw.chilled_qty) || 0) : null
    const thawDisplay =
      thawQty !== null || chilledQty !== null
        ? `已解冻 ${fmtCompact(thawQty ?? 0)} / 冷藏 ${fmtCompact(chilledQty ?? 0)}${unit}`
        : ''

    const seriesObs = (effectiveObs.length ? effectiveObs : nonWeekendObs).slice(-5)
    const series: TrendSeriesPoint[] = seriesObs.map((o) => ({
      label: weekdayShortLabel(o.date),
      value: o.usage,
      waste: o.waste,
    }))

    const stockDisplay = `${fmtCompact(latestStock)}${unit}`
    const transitDisplay = inTransitQty > 0 ? `在途 +${fmtCompact(inTransitQty)}${unit}` : '—'

    trendItems.push({
      pool_id: gsCode,
      gs_codes: [gsCode],
      name: displayName,
      category,
      is_core_category: !excludedFromAnomaly,
      cadence: 'daily',
      unit,
      stock_display: stockDisplay,
      in_transit_display: transitDisplay,
      daily_rate: dailyRate,
      daily_rate_display: `${fmtCompact(dailyRate)} ${unit}/天`,
      baseline_rate: baselineRate,
      baseline_rate_display: baselineRate === null ? '—' : `${fmtCompact(baselineRate)} ${unit}/天`,
      delta_pct: deltaPct,
      trend_dir: trendDir,
      trend_eligible: trendEligible,
      days_left: daysLeft,
      recent_waste: recentWaste,
      flags,
      series,
      is_stopsale: isStopSale,
      stopsale_days: stopDates.size,
      thaw_qty: thawQty,
      chilled_qty: chilledQty,
      thaw_display: thawDisplay,
    })

    // Action Center: Urgent Restock (cleared automatically if inTransit pushes daysLeft >= threshold)
    if (!isStopSale && !excludedFromAnomaly && dailyRate > 0 && daysLeft !== null && daysLeft < urgentThresholdDays) {
      urgentRestock.push({
        name: displayName,
        category,
        stock_display: stockDisplay,
        in_transit_display: transitDisplay,
        daily_rate_display: `${fmtCompact(dailyRate)} ${unit}/天`,
        days_left: daysLeft,
        reason: `有效可撑 ${daysLeft} 天 < ${urgentThresholdDays} 天安全水位`,
      })
    }

    // Action Center: Lock Zero (high waste or severe stagnant, never stop-sale)
    if (!isStopSale && (flags.includes('high_waste') || (flags.includes('stagnant') && (daysLeft === null || daysLeft >= 21)))) {
      lockZero.push({
        name: displayName,
        tags: flags.filter((f) => f === 'high_waste' || f === 'stagnant').map((f) => (f === 'high_waste' ? '报损高' : '压仓')),
        stock_display: stockDisplay,
        days_left: daysLeft,
        reason: flags.includes('high_waste') ? '近周期报损偏高，建议控单' : '库存周转偏慢，建议锁零消化',
      })
    }

    // Bakery summary aggregation
    if (isBakeryCategory(category, config.excludeAnomalyCategories)) {
      const chilled = chilledQty ?? latestStock
      const frozen = thawQty ?? 0
      bakeryTotal += latestStock
      bakeryChilled += chilled
      bakeryFrozen += frozen
      bakeryTransit += inTransitQty
      bakeryItems.push({
        name: displayName,
        stock_display: stockDisplay,
        chilled_stock: round2(chilled),
        frozen_stock: round2(frozen),
        in_transit_display: transitDisplay,
        total_stock: round2(latestStock),
        status: latestStock > config.bakeryFridgeCap * 0.4 ? 'near_cap' : 'ok',
      })
    }
  }

  urgentRestock.sort((a, b) => (a.days_left ?? 999) - (b.days_left ?? 999))
  const loadPct = config.bakeryFridgeCap > 0 ? round1((bakeryTotal / config.bakeryFridgeCap) * 100) : 0
  const bakeryStatus: BakeryStatus =
    loadPct > 100
      ? 'over_cap'
      : loadPct >= 85
        ? 'near_cap'
        : bakeryTotal < config.bakeryDailyTarget
          ? 'low_stock'
          : 'ok'

  const candidate: ReviewSnapshot = {
    meta: {
      schema_version: '1.0',
      generated_at: new Date().toISOString(),
      snapshot_date: snapshotDate,
      exclude_weekends: config.excludeWeekends,
      bakery_daily_target: config.bakeryDailyTarget,
      bakery_fridge_cap: config.bakeryFridgeCap,
      counts: {
        urgent_restock: urgentRestock.length,
        lock_zero: lockZero.length,
        short_shipped: recentShortShipped.length,
        trend_total: trendItems.length,
        trend_up: trendItems.filter((i) => i.trend_eligible && i.trend_dir === 'up').length,
        trend_down: trendItems.filter((i) => i.trend_eligible && i.trend_dir === 'down').length,
        stagnant: trendItems.filter((i) => i.flags.includes('stagnant')).length,
        high_waste: trendItems.filter((i) => i.flags.includes('high_waste')).length,
        all_core_count: trendItems.filter((i) => i.is_core_category).length,
      },
    },
    action_center: {
      urgent_restock: urgentRestock,
      lock_zero: lockZero,
      short_shipped: recentShortShipped,
    },
    bakery_summary: {
      total_stock: round2(bakeryTotal),
      chilled_stock: round2(bakeryChilled),
      frozen_stock: round2(bakeryFrozen),
      in_transit_total: round2(bakeryTransit),
      daily_target: config.bakeryDailyTarget,
      fridge_cap: config.bakeryFridgeCap,
      load_pct: loadPct,
      status: bakeryStatus,
      items: bakeryItems,
    },
    trend_items: trendItems,
  }

  const verified = parseReviewSnapshot(candidate)
  if (!verified.ok) {
    throw Error(`本地审单计算结果未通过契约校验：${verified.reason}`)
  }
  return verified.snapshot
}
