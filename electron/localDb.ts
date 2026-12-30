import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, win32 } from 'node:path'
import { localPath } from '../shared/profile'
import {
  LOCAL_DB_TABLES,
  composeStandardRecipe,
  splitIceHotRecipe,
  type DashboardManualMarkStatus,
  type DriveMirrorConfig,
  type DriveMirrorFrequency,
  type InventoryGapDay,
  type InventoryGapReport,
  type LocalDbPreviewResult,
  type LocalDbStatus,
  type LocalDbTableName,
  type LocalLossSummary,
  type LossGapDay,
  type RecipeLifecycleStatus,
  type RecipeRecord,
  type RecipeUpsertInput,
  type ReferenceBaselineDay,
  type ScheduleBaselineRecord,
} from '../shared/localDb'
import type { OverviewTaskKey } from '../shared/checkpoints'
import {
  DEFAULT_REVIEW_CONFIG,
  normalizeReviewConfig,
  type ReviewEngineConfig,
} from '../shared/review'
import { resolveDeliveryDays, normalizeLeadDays } from '../shared/delivery'
import type { Settings, StorageMode } from '../shared/types'

export const CURRENT_SCHEMA_VERSION = 1

const SAFE_PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const FORBIDDEN_LUCKIN_RE = /^f:[\\/]luckin(?:[\\/]|$)/i
const TABLE_SET = new Set<string>(LOCAL_DB_TABLES)
const DASHBOARD_KEYS = new Set<OverviewTaskKey>([
  'daily_inventory',
  'loss_stopsale',
  'weekly_schedule',
  'thursday_ops',
])
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function buildTrailingDates(referenceDate: string, count: number): string[] {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(referenceDate)
    ? new Date(referenceDate + 'T12:00:00Z')
    : new Date(Date.now() - 86400000)
  const out: string[] = []
  for (let i = count - 1; i >= 0; i--) {
    const dt = new Date(base.getTime() - i * 86400000)
    out.push(dt.toISOString().slice(0, 10))
  }
  return out
}

function groupCountByDate(
  db: DatabaseSync,
  sql: string,
  minDate: string,
  maxDate: string,
): Map<string, number> {
  const rows = db.prepare(sql).all(minDate, maxDate) as { d: string; c: number }[]
  return new Map(rows.map((r) => [String(r.d), Number(r.c ?? 0)]))
}

/**
 * Guard against writing into the forbidden legacy F:\Luckin business directory,
 * relative paths, UNC paths, or symlink / NTFS junction targets.
 */
export function assertSafeLocalStoragePath(targetPath: string, label = '本地存储路径'): string {
  const raw = typeof targetPath === 'string' ? targetPath.trim() : ''
  if (!raw || !localPath(raw)) {
    throw Error(`${label}须为本机绝对路径`)
  }
  const normalized = resolve(raw)
  if (FORBIDDEN_LUCKIN_RE.test(normalized)) {
    throw Error(`${label}不可位于受保护的业务目录内`)
  }
  // Walk up to the nearest existing ancestor and verify neither it nor resolved realpath is a symlink or F:\Luckin
  let cursor = normalized
  while (true) {
    if (existsSync(cursor)) {
      const st = lstatSync(cursor)
      if (st.isSymbolicLink()) {
        throw Error(`${label}不允许指向符号链接或目录联接`)
      }
      const real = realpathSync.native(cursor)
      if (FORBIDDEN_LUCKIN_RE.test(real)) {
        throw Error(`${label}不可指向受保护的业务目录`)
      }
      break
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return normalized
}

export function resolveProfileDbPath(
  userDir: string,
  profileId: string,
  localDataDir?: string,
): { dir: string; file: string } {
  const cleanId = String(profileId ?? '').trim()
  if (!SAFE_PROFILE_ID_RE.test(cleanId)) {
    throw Error('门店档案 ID 无效')
  }
  const custom = typeof localDataDir === 'string' ? localDataDir.trim() : ''
  const dir = custom
    ? assertSafeLocalStoragePath(custom, '本地数据目录')
    : assertSafeLocalStoragePath(join(userDir, 'profiles', cleanId), '默认本地数据目录')
  const file = join(dir, 'store.db')
  if (existsSync(file)) {
    const st = lstatSync(file)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Error('store.db 存在非法符号链接或非文件条目')
    }
  }
  return { dir, file }
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sku_dictionary (
  gs_code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  short_name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  conversion_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  thresholds_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL,
  gs_code TEXT NOT NULL,
  counted_qty REAL NOT NULL DEFAULT 0,
  unit_label TEXT NOT NULL DEFAULT '',
  base_qty REAL,
  source TEXT NOT NULL DEFAULT 'local',
  updated_at TEXT NOT NULL,
  UNIQUE(business_date, gs_code)
);
CREATE INDEX IF NOT EXISTS idx_inv_snap_date ON inventory_snapshots(business_date);

CREATE TABLE IF NOT EXISTS order_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_date TEXT NOT NULL,
  order_no TEXT NOT NULL DEFAULT '',
  order_type TEXT NOT NULL DEFAULT 'auto',
  expected_arrival_date TEXT NOT NULL DEFAULT '',
  coverage_days INTEGER NOT NULL DEFAULT 1,
  gs_code TEXT NOT NULL,
  raw_qty REAL NOT NULL DEFAULT 0,
  final_qty REAL NOT NULL DEFAULT 0,
  is_locked_zero INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(order_date, order_no, gs_code)
);
CREATE INDEX IF NOT EXISTS idx_order_logs_date ON order_logs(order_date);

CREATE TABLE IF NOT EXISTS arrival_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  arrival_date TEXT NOT NULL,
  order_no TEXT NOT NULL DEFAULT '',
  gs_code TEXT NOT NULL,
  expected_qty REAL NOT NULL DEFAULT 0,
  received_qty REAL NOT NULL DEFAULT 0,
  short_qty REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(arrival_date, order_no, gs_code)
);
CREATE INDEX IF NOT EXISTS idx_arrival_logs_date ON arrival_logs(arrival_date);

CREATE TABLE IF NOT EXISTS thaw_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL,
  gs_code TEXT NOT NULL,
  thaw_qty REAL NOT NULL DEFAULT 0,
  chilled_qty REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(business_date, gs_code)
);
CREATE INDEX IF NOT EXISTS idx_thaw_logs_date ON thaw_logs(business_date);

CREATE TABLE IF NOT EXISTS loss_stopsale_daily (
  business_date TEXT PRIMARY KEY,
  daily_loss_rate REAL,
  mtd_loss_rate REAL,
  daily_stopsale_rate REAL,
  mtd_stopsale_rate REAL,
  daily_avg_cups REAL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS loss_attribution (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL,
  gs_code TEXT NOT NULL DEFAULT '',
  item_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  loss_qty REAL NOT NULL DEFAULT 0,
  loss_rate REAL,
  reason TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(business_date, gs_code, item_name)
);
CREATE INDEX IF NOT EXISTS idx_loss_attr_date ON loss_attribution(business_date);

CREATE TABLE IF NOT EXISTS stopsale_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL,
  item_code TEXT NOT NULL DEFAULT '',
  item_name TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  duration_minutes REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(business_date, item_code, item_name)
);
CREATE INDEX IF NOT EXISTS idx_stopsale_date ON stopsale_events(business_date);

CREATE TABLE IF NOT EXISTS schedule_baselines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK(scope IN ('self', 'reference')),
  source_label TEXT NOT NULL DEFAULT '',
  week_start TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE(scope, source_label, week_start)
);

CREATE TABLE IF NOT EXISTS ops_weekly_archive (
  issue_date TEXT PRIMARY KEY,
  rel_dir TEXT NOT NULL,
  pdf_list_json TEXT NOT NULL DEFAULT '[]',
  summary_text TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes_and_shelf_life (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL DEFAULT '',
  item_name TEXT NOT NULL,
  spec_json TEXT NOT NULL DEFAULT '{}',
  lifecycle_status TEXT NOT NULL DEFAULT 'normal',
  shelf_life_text TEXT NOT NULL DEFAULT '',
  pump_slot TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(category, item_name)
);

CREATE TABLE IF NOT EXISTS dashboard_manual_marks (
  business_date TEXT NOT NULL,
  module_key TEXT NOT NULL,
  mark_state TEXT NOT NULL CHECK(mark_state IN ('completed', 'ignored')),
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY(business_date, module_key)
);
`

export class LocalStoreDb {
  readonly dbPath: string
  readonly dbDir: string
  private db: DatabaseSync | null = null

  constructor(dbDir: string, dbPath: string) {
    this.dbDir = dbDir
    this.dbPath = dbPath
  }

  open(): DatabaseSync {
    if (this.db) return this.db
    assertSafeLocalStoragePath(this.dbDir, '本地数据目录')
    mkdirSync(this.dbDir, { recursive: true })
    if (existsSync(this.dbPath)) {
      const st = lstatSync(this.dbPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw Error('store.db 存在非法符号链接或非文件条目')
      }
    }
    const db = new DatabaseSync(this.dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec('PRAGMA busy_timeout = 5000;')
    this.migrate(db)
    this.db = db
    return db
  }

  private migrate(db: DatabaseSync): void {
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);')
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | undefined
    const current = Number(row?.v ?? 0)
    if (current < CURRENT_SCHEMA_VERSION) {
      db.exec('BEGIN IMMEDIATE;')
      try {
        db.exec(SCHEMA_V1_SQL)
        db.prepare('INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(
          CURRENT_SCHEMA_VERSION,
          new Date().toISOString(),
        )
        db.exec('COMMIT;')
      } catch (err) {
        try { db.exec('ROLLBACK;') } catch { /* ignore */ }
        throw err
      }
    }
  }

  syncProfileMeta(profileId: string, storageMode: StorageMode, settings: Settings): void {
    const db = this.open()
    const now = new Date().toISOString()
    const deliveryDays = resolveDeliveryDays(settings)
    const leadDays = normalizeLeadDays(settings.leadDays)
    const pairs: [string, string][] = [
      ['profile_id', profileId],
      ['store_name', settings.storeName || ''],
      ['storage_mode', storageMode],
      ['delivery_days', JSON.stringify(deliveryDays)],
      ['lead_days', String(leadDays)],
    ]
    const stmt = db.prepare('INSERT OR REPLACE INTO store_meta(key, value, updated_at) VALUES (?, ?, ?)')
    db.exec('BEGIN;')
    try {
      for (const [k, v] of pairs) stmt.run(k, v, now)
      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  schemaVersion(): number {
    const db = this.open()
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | undefined
    return Number(row?.v ?? 0)
  }

  status(storageMode: StorageMode, exposeDir = false): LocalDbStatus {
    const db = this.open()
    const tableCounts: Record<string, number> = {}
    let totalRows = 0
    for (const tbl of LOCAL_DB_TABLES) {
      const row = db.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get() as { c: number } | undefined
      const count = Number(row?.c ?? 0)
      tableCounts[tbl] = count
      if (tbl !== 'store_meta') totalRows += count
    }
    let sizeBytes = 0
    try {
      sizeBytes = statSync(this.dbPath).size
    } catch {
      sizeBytes = 0
    }
    return {
      ready: true,
      schemaVersion: this.schemaVersion(),
      storageMode,
      tableCounts,
      totalRows,
      sizeBytes,
      dbFileName: win32.basename(this.dbPath),
      ...(exposeDir ? { dataDirDisplay: this.dbDir } : {}),
    }
  }

  previewTable(table: string, limit = 50, offset = 0): LocalDbPreviewResult {
    if (!TABLE_SET.has(table)) {
      throw Error('不允许查询未注册的数据表')
    }
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0))
    const db = this.open()
    const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number } | undefined
    const stmt = db.prepare(`SELECT * FROM "${table}" LIMIT ? OFFSET ?`)
    const rows = stmt.all(safeLimit, safeOffset) as Record<string, unknown>[]
    const columns = stmt.columns().map((c) => c.name)
    return {
      table: table as LocalDbTableName,
      columns,
      rows,
      total: Number(totalRow?.c ?? 0),
      limit: safeLimit,
      offset: safeOffset,
    }
  }

  /**
   * Mark a business day as cleanly skipped (e.g. closed/no documents or unbilled)
   * without writing fake zero rows into operational tables.
   */
  markDaySkipped(businessDate: string, moduleKey: 'daily_inventory' | 'loss_stopsale', note: string): void {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) throw Error('业务日期格式无效')
    const db = this.open()
    db.prepare(
      'INSERT OR REPLACE INTO dashboard_manual_marks(business_date, module_key, mark_state, note, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(businessDate, moduleKey, 'ignored', String(note || '无单据跳过').slice(0, 120), new Date().toISOString())
  }

  /**
   * Idempotently write a validated daily inventory/order/arrival/thaw batch in a single transaction
   * with read-back verification.
   */
  upsertInventoryBatch(batch: {
    businessDate: string
    skus?: { gs_code: string; name: string; short_name?: string; category?: string; unit?: string; status?: string }[]
    inventory?: { gs_code: string; counted_qty: number; unit_label?: string; base_qty?: number | null; source?: string }[]
    orders?: { order_no?: string; order_type?: string; expected_arrival_date?: string; coverage_days?: number; gs_code: string; raw_qty?: number; final_qty?: number; is_locked_zero?: boolean }[]
    arrivals?: { order_no?: string; gs_code: string; expected_qty?: number; received_qty?: number; short_qty?: number }[]
    thaws?: { gs_code: string; thaw_qty?: number; chilled_qty?: number }[]
  }): { inventory: number; orders: number; arrivals: number; thaws: number; skus: number } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(batch.businessDate)) throw Error('业务日期格式无效')
    const db = this.open()
    const now = new Date().toISOString()
    const ds = batch.businessDate

    const skuStmt = db.prepare(
      `INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(gs_code) DO UPDATE SET
         name=excluded.name,
         short_name=CASE WHEN excluded.short_name != '' THEN excluded.short_name ELSE sku_dictionary.short_name END,
         category=CASE WHEN excluded.category != '' THEN excluded.category ELSE sku_dictionary.category END,
         unit=CASE WHEN excluded.unit != '' THEN excluded.unit ELSE sku_dictionary.unit END,
         status=excluded.status,
         updated_at=excluded.updated_at`,
    )
    const invStmt = db.prepare(
      `INSERT INTO inventory_snapshots(business_date, gs_code, counted_qty, unit_label, base_qty, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(business_date, gs_code) DO UPDATE SET
         counted_qty=excluded.counted_qty, unit_label=excluded.unit_label,
         base_qty=excluded.base_qty, source=excluded.source, updated_at=excluded.updated_at`,
    )
    const ordStmt = db.prepare(
      `INSERT INTO order_logs(order_date, order_no, order_type, expected_arrival_date, coverage_days, gs_code, raw_qty, final_qty, is_locked_zero, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(order_date, order_no, gs_code) DO UPDATE SET
         order_type=excluded.order_type, expected_arrival_date=excluded.expected_arrival_date,
         coverage_days=excluded.coverage_days, raw_qty=excluded.raw_qty,
         final_qty=excluded.final_qty, is_locked_zero=excluded.is_locked_zero, updated_at=excluded.updated_at`,
    )
    const arrStmt = db.prepare(
      `INSERT INTO arrival_logs(arrival_date, order_no, gs_code, expected_qty, received_qty, short_qty, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(arrival_date, order_no, gs_code) DO UPDATE SET
         expected_qty=excluded.expected_qty, received_qty=excluded.received_qty,
         short_qty=excluded.short_qty, updated_at=excluded.updated_at`,
    )
    const thawStmt = db.prepare(
      `INSERT INTO thaw_logs(business_date, gs_code, thaw_qty, chilled_qty, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(business_date, gs_code) DO UPDATE SET
         thaw_qty=excluded.thaw_qty, chilled_qty=excluded.chilled_qty, updated_at=excluded.updated_at`,
    )

    db.exec('BEGIN IMMEDIATE;')
    try {
      for (const s of batch.skus ?? []) {
        if (!s.gs_code) continue
        skuStmt.run(s.gs_code, s.name || s.gs_code, s.short_name || '', s.category || '', s.unit || '', s.status || 'active', now)
      }
      for (const r of batch.inventory ?? []) {
        if (!r.gs_code) continue
        invStmt.run(ds, r.gs_code, Number(r.counted_qty) || 0, r.unit_label || '', r.base_qty ?? null, r.source || 'leap_local', now)
      }
      for (const o of batch.orders ?? []) {
        if (!o.gs_code) continue
        ordStmt.run(
          ds, o.order_no || '', o.order_type || 'auto', o.expected_arrival_date || '',
          Math.max(1, Math.floor(Number(o.coverage_days) || 1)),
          o.gs_code, Number(o.raw_qty) || 0, Number(o.final_qty) || 0, o.is_locked_zero ? 1 : 0, now,
        )
      }
      for (const a of batch.arrivals ?? []) {
        if (!a.gs_code) continue
        arrStmt.run(ds, a.order_no || '', a.gs_code, Number(a.expected_qty) || 0, Number(a.received_qty) || 0, Number(a.short_qty) || 0, now)
      }
      for (const t of batch.thaws ?? []) {
        if (!t.gs_code) continue
        thawStmt.run(ds, t.gs_code, Number(t.thaw_qty) || 0, Number(t.chilled_qty) || 0, now)
      }
      db.prepare('DELETE FROM dashboard_manual_marks WHERE business_date = ? AND module_key = ?').run(ds, 'daily_inventory')
      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }

    const countOf = (sql: string) => Number((db.prepare(sql).get(ds) as { c: number } | undefined)?.c ?? 0)
    return {
      skus: (batch.skus ?? []).length,
      inventory: countOf('SELECT COUNT(*) AS c FROM inventory_snapshots WHERE business_date = ?'),
      orders: countOf('SELECT COUNT(*) AS c FROM order_logs WHERE order_date = ?'),
      arrivals: countOf('SELECT COUNT(*) AS c FROM arrival_logs WHERE arrival_date = ?'),
      thaws: countOf('SELECT COUNT(*) AS c FROM thaw_logs WHERE business_date = ?'),
    }
  }

  detectInventoryGaps(referenceDate: string, daysCount = 14, extraSyncedDates?: ReadonlySet<string>): InventoryGapReport {
    const safeDays = Math.max(1, Math.min(31, Math.floor(daysCount || 14)))
    const db = this.open()
    const dates = buildTrailingDates(referenceDate, safeDays)
    const minDate = dates[0]
    const maxDate = dates[dates.length - 1]

    const invMap = groupCountByDate(db, 'SELECT business_date AS d, COUNT(*) AS c FROM inventory_snapshots WHERE business_date BETWEEN ? AND ? GROUP BY business_date', minDate, maxDate)
    const ordMap = groupCountByDate(db, 'SELECT order_date AS d, COUNT(*) AS c FROM order_logs WHERE order_date BETWEEN ? AND ? GROUP BY order_date', minDate, maxDate)
    const arrMap = groupCountByDate(db, 'SELECT arrival_date AS d, COUNT(*) AS c FROM arrival_logs WHERE arrival_date BETWEEN ? AND ? GROUP BY arrival_date', minDate, maxDate)
    const thawMap = groupCountByDate(db, 'SELECT business_date AS d, COUNT(*) AS c FROM thaw_logs WHERE business_date BETWEEN ? AND ? GROUP BY business_date', minDate, maxDate)

    const markRows = db
      .prepare("SELECT business_date, mark_state, note FROM dashboard_manual_marks WHERE module_key = 'daily_inventory' AND business_date BETWEEN ? AND ?")
      .all(minDate, maxDate) as { business_date: string; mark_state: string; note: string }[]
    const markMap = new Map(markRows.map((r) => [r.business_date, r]))

    const days: InventoryGapDay[] = []
    const missingDates: string[] = []
    let syncedDays = 0
    let skippedDays = 0

    for (const d of dates) {
      const inventoryRows = invMap.get(d) ?? 0
      const orderRows = ordMap.get(d) ?? 0
      const arrivalRows = arrMap.get(d) ?? 0
      const thawRows = thawMap.get(d) ?? 0
      const mark = markMap.get(d)
      const hasData = inventoryRows + orderRows + arrivalRows + thawRows > 0 || Boolean(extraSyncedDates?.has(d))
      if (hasData) {
        syncedDays++
        days.push({ date: d, state: 'synced', inventoryRows, orderRows, arrivalRows, thawRows })
      } else if (mark?.mark_state === 'ignored') {
        skippedDays++
        days.push({ date: d, state: 'skipped', inventoryRows: 0, orderRows: 0, arrivalRows: 0, thawRows: 0, note: mark.note || '无单据跳过' })
      } else {
        missingDates.push(d)
        days.push({ date: d, state: 'missing', inventoryRows: 0, orderRows: 0, arrivalRows: 0, thawRows: 0 })
      }
    }

    const totalInv = Number((db.prepare('SELECT COUNT(*) AS c FROM inventory_snapshots').get() as { c: number } | undefined)?.c ?? 0)
    const totalLoss = Number((db.prepare('SELECT COUNT(*) AS c FROM loss_stopsale_daily').get() as { c: number } | undefined)?.c ?? 0)
    const totalStopsale = Number((db.prepare('SELECT COUNT(*) AS c FROM stopsale_events').get() as { c: number } | undefined)?.c ?? 0)
    const totalShort = Number((db.prepare('SELECT COUNT(*) AS c FROM arrival_logs WHERE short_qty > 0').get() as { c: number } | undefined)?.c ?? 0)

    return {
      referenceDate,
      days,
      missingDates,
      stats: {
        syncedDays,
        skippedDays,
        missingDays: missingDates.length,
        inventoryRows: totalInv,
        lossRows: totalLoss,
        anomalyCount: totalStopsale + totalShort,
      },
    }
  }

  getLocalLossSummary(storageMode: StorageMode, referenceDate: string, daysCount = 14): LocalLossSummary {
    const safeDays = Math.max(1, Math.min(31, Math.floor(daysCount || 14)))
    const db = this.open()
    const dates = buildTrailingDates(referenceDate, safeDays)
    const minDate = dates[0]
    const maxDate = dates[dates.length - 1]

    const dailyRows = db
      .prepare('SELECT business_date, daily_loss_rate, mtd_loss_rate, daily_stopsale_rate, mtd_stopsale_rate, daily_avg_cups FROM loss_stopsale_daily WHERE business_date BETWEEN ? AND ?')
      .all(minDate, maxDate) as {
        business_date: string
        daily_loss_rate: number | null
        mtd_loss_rate: number | null
        daily_stopsale_rate: number | null
        mtd_stopsale_rate: number | null
        daily_avg_cups: number | null
      }[]
    const dailyMap = new Map(dailyRows.map((r) => [r.business_date, r]))
    const stopCountMap = groupCountByDate(db, 'SELECT business_date AS d, COUNT(*) AS c FROM stopsale_events WHERE business_date BETWEEN ? AND ? GROUP BY business_date', minDate, maxDate)
    const markRows = db
      .prepare("SELECT business_date, mark_state, note FROM dashboard_manual_marks WHERE module_key = 'loss_stopsale' AND business_date BETWEEN ? AND ?")
      .all(minDate, maxDate) as { business_date: string; mark_state: string; note: string }[]
    const markMap = new Map(markRows.map((r) => [r.business_date, r]))

    const days: LossGapDay[] = []
    const missingDates: string[] = []
    for (const d of dates) {
      const row = dailyMap.get(d)
      const mark = markMap.get(d)
      if (row) {
        days.push({
          date: d,
          state: 'synced',
          dailyLossRate: row.daily_loss_rate,
          dailyStopsaleRate: row.daily_stopsale_rate,
          stopsaleEvents: stopCountMap.get(d) ?? 0,
        })
      } else if (mark?.mark_state === 'ignored') {
        days.push({
          date: d,
          state: 'skipped',
          dailyLossRate: null,
          dailyStopsaleRate: null,
          stopsaleEvents: 0,
          note: mark.note || '未出账跳过',
        })
      } else {
        missingDates.push(d)
        days.push({
          date: d,
          state: 'missing',
          dailyLossRate: null,
          dailyStopsaleRate: null,
          stopsaleEvents: 0,
        })
      }
    }

    const latest = db
      .prepare('SELECT business_date, daily_loss_rate, mtd_loss_rate, daily_stopsale_rate, mtd_stopsale_rate, daily_avg_cups FROM loss_stopsale_daily ORDER BY business_date DESC LIMIT 1')
      .get() as {
        business_date: string
        daily_loss_rate: number | null
        mtd_loss_rate: number | null
        daily_stopsale_rate: number | null
        mtd_stopsale_rate: number | null
        daily_avg_cups: number | null
      } | undefined

    const latestDate = latest?.business_date ?? null
    const stopsaleEventCount = latestDate
      ? Number((db.prepare('SELECT COUNT(*) AS c FROM stopsale_events WHERE business_date = ?').get(latestDate) as { c: number } | undefined)?.c ?? 0)
      : 0
    const attributionCount = latestDate
      ? Number((db.prepare('SELECT COUNT(*) AS c FROM loss_attribution WHERE business_date = ?').get(latestDate) as { c: number } | undefined)?.c ?? 0)
      : 0

    return {
      storageMode,
      latestSettledDate: latestDate,
      dailyLossRate: latest?.daily_loss_rate ?? null,
      mtdLossRate: latest?.mtd_loss_rate ?? null,
      dailyStopsaleRate: latest?.daily_stopsale_rate ?? null,
      mtdStopsaleRate: latest?.mtd_stopsale_rate ?? null,
      dailyAvgCups: latest?.daily_avg_cups ?? null,
      stopsaleEventCount,
      attributionCount,
      days,
      missingDates,
    }
  }

  /**
   * Persist or clear a natural-day dashboard card override ('done' | 'ignored' | null)
   * using a namespaced module_key (`dashboard:<key>`) so operational skipped-day records
   * and transaction tables are never altered.
   */
  setDashboardManualMark(
    day: string,
    moduleKey: OverviewTaskKey,
    status: DashboardManualMarkStatus,
  ): void {
    if (!ISO_DATE_RE.test(day)) throw Error('总控台日期格式无效')
    if (!DASHBOARD_KEYS.has(moduleKey)) throw Error('未知的总控台模块标识')
    const db = this.open()
    const key = `dashboard:${moduleKey}`
    if (status === null) {
      db.prepare('DELETE FROM dashboard_manual_marks WHERE business_date = ? AND module_key = ?').run(day, key)
      return
    }
    if (status !== 'done' && status !== 'ignored') {
      throw Error('总控台标记状态无效')
    }
    const markState = status === 'done' ? 'completed' : 'ignored'
    db.prepare(
      'INSERT OR REPLACE INTO dashboard_manual_marks(business_date, module_key, mark_state, note, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(day, key, markState, status === 'done' ? '手动标记已完成' : '今日已忽略', new Date().toISOString())
  }

  getDashboardManualMarks(day: string): Partial<Record<OverviewTaskKey, 'done' | 'ignored'>> {
    if (!ISO_DATE_RE.test(day)) return {}
    const db = this.open()
    const rows = db
      .prepare(
        "SELECT module_key, mark_state FROM dashboard_manual_marks WHERE business_date = ? AND module_key LIKE 'dashboard:%'",
      )
      .all(day) as { module_key: string; mark_state: string }[]
    const out: Partial<Record<OverviewTaskKey, 'done' | 'ignored'>> = {}
    for (const r of rows) {
      const k = r.module_key.replace(/^dashboard:/, '') as OverviewTaskKey
      if (!DASHBOARD_KEYS.has(k)) continue
      out[k] = r.mark_state === 'completed' ? 'done' : 'ignored'
    }
    return out
  }

  getDashboardSummaryStats(bizDate: string): {
    inventorySynced: boolean
    inventorySkipped: boolean
    inventoryMissingDays: number
    inventoryRowCount: number
    lossSynced: boolean
    lossSkipped: boolean
    lossAttributionCount: number
    stopsaleEventCount: number
    lastSyncAt: string | null
  } {
    const db = this.open()
    const gap = this.detectInventoryGaps(bizDate, 14)
    const invBiz = gap.days.find((d) => d.date === bizDate)
    const loss = this.getLocalLossSummary('local_only', bizDate, 14)
    const lossBiz = loss.days.find((d) => d.date === bizDate)
    const lossAttrCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM loss_attribution WHERE business_date = ?').get(bizDate) as { c: number } | undefined)?.c ?? 0,
    )
    const stopsaleCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM stopsale_events WHERE business_date = ?').get(bizDate) as { c: number } | undefined)?.c ?? 0,
    )
    const syncRow = db
      .prepare(
        `SELECT MAX(ts) AS latest FROM (
          SELECT MAX(updated_at) AS ts FROM inventory_snapshots
          UNION ALL SELECT MAX(updated_at) AS ts FROM order_logs
          UNION ALL SELECT MAX(updated_at) AS ts FROM arrival_logs
          UNION ALL SELECT MAX(updated_at) AS ts FROM thaw_logs
          UNION ALL SELECT MAX(updated_at) AS ts FROM loss_stopsale_daily
        )`,
      )
      .get() as { latest: string | null } | undefined
    return {
      inventorySynced: invBiz?.state === 'synced',
      inventorySkipped: invBiz?.state === 'skipped',
      inventoryMissingDays: gap.missingDates.length,
      inventoryRowCount: invBiz?.inventoryRows ?? 0,
      lossSynced: lossBiz?.state === 'synced',
      lossSkipped: lossBiz?.state === 'skipped',
      lossAttributionCount: lossAttrCount,
      stopsaleEventCount: stopsaleCount,
      lastSyncAt: syncRow?.latest ?? null,
    }
  }

  hasInventoryData(): boolean {
    const db = this.open()
    const row = db.prepare('SELECT COUNT(*) AS c FROM inventory_snapshots').get() as { c: number } | undefined
    return Number(row?.c ?? 0) > 0
  }

  getReviewConfig(): ReviewEngineConfig {
    const db = this.open()
    const row = db.prepare("SELECT value FROM store_meta WHERE key = 'review_config'").get() as { value: string } | undefined
    if (!row?.value) return { ...DEFAULT_REVIEW_CONFIG }
    try {
      return normalizeReviewConfig(JSON.parse(row.value))
    } catch {
      return { ...DEFAULT_REVIEW_CONFIG }
    }
  }

  setReviewConfig(patch: Partial<ReviewEngineConfig>): ReviewEngineConfig {
    const merged = normalizeReviewConfig({ ...this.getReviewConfig(), ...patch })
    const db = this.open()
    db.prepare('INSERT OR REPLACE INTO store_meta(key, value, updated_at) VALUES (?, ?, ?)').run(
      'review_config',
      JSON.stringify(merged),
      new Date().toISOString(),
    )
    return merged
  }

  saveScheduleBaseline(input: {
    scope: 'self' | 'reference'
    sourceLabel: string
    weekStart: string
    days: ReferenceBaselineDay[]
    note?: string
  }): ScheduleBaselineRecord {
    if (input.scope !== 'self' && input.scope !== 'reference') {
      throw Error('排班基线作用域无效')
    }
    const label = String(input.sourceLabel ?? '').trim()
    if (!label || label.length > 40) {
      throw Error('基线来源标签须为 1–40 个字符')
    }
    if (!ISO_DATE_RE.test(input.weekStart)) {
      throw Error('基线周起始日期格式无效')
    }
    if (!Array.isArray(input.days) || input.days.length !== 7) {
      throw Error('参考基线须包含完整的 7 天数据')
    }
    const cleanDays: ReferenceBaselineDay[] = input.days.map((d, i) => {
      const hours = Number(d.hours)
      const cups = Number(d.cups)
      if (!Number.isFinite(hours) || hours < 0 || hours > 1000) {
        throw Error(`第 ${i + 1} 天推荐工时数值非法`)
      }
      if (!Number.isFinite(cups) || cups < 0 || cups > 100000) {
        throw Error(`第 ${i + 1} 天预计杯量数值非法`)
      }
      return {
        weekday: i + 1,
        hours: Math.round(hours * 100) / 100,
        cups: Math.round(cups),
        ...(d.closed ? { closed: true } : {}),
      }
    })
    const note = String(input.note ?? '').trim().slice(0, 160)
    const now = new Date().toISOString()
    const payload = JSON.stringify({ days: cleanDays, note })
    const db = this.open()
    db.prepare(
      `INSERT INTO schedule_baselines(scope, source_label, week_start, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, source_label, week_start) DO UPDATE SET
         payload_json=excluded.payload_json,
         updated_at=excluded.updated_at`,
    ).run(input.scope, label, input.weekStart, payload, now)
    const row = db
      .prepare(
        'SELECT id, scope, source_label, week_start, payload_json, updated_at FROM schedule_baselines WHERE scope = ? AND source_label = ? AND week_start = ?',
      )
      .get(input.scope, label, input.weekStart) as {
        id: number
        scope: 'self' | 'reference'
        source_label: string
        week_start: string
        payload_json: string
        updated_at: string
      }
    return {
      id: Number(row.id),
      scope: row.scope,
      sourceLabel: row.source_label,
      weekStart: row.week_start,
      days: cleanDays,
      note,
      updatedAt: row.updated_at,
    }
  }

  listScheduleBaselines(scope: 'self' | 'reference'): ScheduleBaselineRecord[] {
    if (scope !== 'self' && scope !== 'reference') {
      throw Error('排班基线作用域无效')
    }
    const db = this.open()
    const rows = db
      .prepare(
        'SELECT id, scope, source_label, week_start, payload_json, updated_at FROM schedule_baselines WHERE scope = ? ORDER BY updated_at DESC, week_start DESC',
      )
      .all(scope) as {
        id: number
        scope: 'self' | 'reference'
        source_label: string
        week_start: string
        payload_json: string
        updated_at: string
      }[]
    return rows.map((r) => {
      let days: ReferenceBaselineDay[] = []
      let note = ''
      try {
        const parsed = JSON.parse(r.payload_json) as { days?: ReferenceBaselineDay[]; note?: string }
        if (Array.isArray(parsed.days)) days = parsed.days
        if (typeof parsed.note === 'string') note = parsed.note
      } catch {
        /* ignore malformed historical payload */
      }
      return {
        id: Number(r.id),
        scope: r.scope,
        sourceLabel: r.source_label,
        weekStart: r.week_start,
        days,
        note,
        updatedAt: r.updated_at,
      }
    })
  }

  deleteScheduleBaseline(id: number, scope: 'reference'): boolean {
    if (scope !== 'reference') throw Error('仅允许删除他店参考基线')
    if (!Number.isInteger(id) || id <= 0) throw Error('参考基线 ID 无效')
    const db = this.open()
    const res = db
      .prepare("DELETE FROM schedule_baselines WHERE id = ? AND scope = 'reference'")
      .run(id)
    return Number(res.changes ?? 0) > 0
  }

  listRecipes(): RecipeRecord[] {
    const db = this.open()
    const rows = db
      .prepare(
        `SELECT id, category, item_name, spec_json, lifecycle_status, shelf_life_text, pump_slot, note, updated_at
         FROM recipes_and_shelf_life
         ORDER BY
           CASE lifecycle_status
             WHEN 'new' THEN 0
             WHEN 'hard_cut' THEN 1
             WHEN 'natural_deplete' THEN 2
             ELSE 3
           END,
           category ASC, item_name ASC`,
      )
      .all() as {
        id: number
        category: string
        item_name: string
        spec_json: string
        lifecycle_status: string
        shelf_life_text: string
        pump_slot: string
        note: string
        updated_at: string
      }[]
    return rows.map((r) => {
      let standardRecipe = ''
      let iceRecipe: string | undefined
      let hotRecipe: string | undefined
      let keyIngredients = ''
      try {
        const spec = JSON.parse(r.spec_json) as {
          standardRecipe?: string
          iceRecipe?: string
          hotRecipe?: string
          keyIngredients?: string
        }
        if (typeof spec.standardRecipe === 'string') standardRecipe = spec.standardRecipe
        if (typeof spec.iceRecipe === 'string') iceRecipe = spec.iceRecipe
        if (typeof spec.hotRecipe === 'string') hotRecipe = spec.hotRecipe
        if (typeof spec.keyIngredients === 'string') keyIngredients = spec.keyIngredients
      } catch {
        /* ignore malformed legacy spec_json */
      }
      const split = splitIceHotRecipe(standardRecipe, iceRecipe, hotRecipe)
      const resolvedStandard = standardRecipe || composeStandardRecipe(split.ice, split.hot)
      const status = (['new', 'normal', 'natural_deplete', 'hard_cut'].includes(r.lifecycle_status)
        ? r.lifecycle_status
        : 'normal') as RecipeLifecycleStatus
      return {
        id: Number(r.id),
        category: r.category,
        itemName: r.item_name,
        lifecycleStatus: status,
        standardRecipe: resolvedStandard,
        iceRecipe: split.ice,
        hotRecipe: split.hot,
        keyIngredients,
        shelfLifeText: r.shelf_life_text,
        pumpSlot: r.pump_slot,
        note: r.note,
        updatedAt: r.updated_at,
      }
    })
  }

  upsertRecipe(input: RecipeUpsertInput): RecipeRecord {
    const itemName = String(input.itemName ?? '').trim()
    if (!itemName || itemName.length > 80) throw Error('品名须为 1–80 个字符')
    const category = String(input.category ?? '').trim().slice(0, 32) || '咖啡'
    const allowed: RecipeLifecycleStatus[] = ['new', 'normal', 'natural_deplete', 'hard_cut']
    if (!allowed.includes(input.lifecycleStatus)) {
      throw Error('生命周期状态非法')
    }
    const split = splitIceHotRecipe(input.standardRecipe, input.iceRecipe, input.hotRecipe)
    const iceRecipe = split.ice.slice(0, 300)
    const hotRecipe = split.hot.slice(0, 300)
    const explicitStd = String(input.standardRecipe ?? '').trim()
    const standardRecipe = (
      input.iceRecipe !== undefined || input.hotRecipe !== undefined
        ? composeStandardRecipe(iceRecipe, hotRecipe) || explicitStd
        : explicitStd || composeStandardRecipe(iceRecipe, hotRecipe)
    ).slice(0, 600)
    const keyIngredients = String(input.keyIngredients ?? '').trim().slice(0, 240)
    const shelfLifeText = String(input.shelfLifeText ?? '').trim().slice(0, 120)
    const pumpSlot = String(input.pumpSlot ?? '').trim().slice(0, 64)
    const note = String(input.note ?? '').trim().slice(0, 240)
    const specJson = JSON.stringify({ standardRecipe, iceRecipe, hotRecipe, keyIngredients })
    const now = new Date().toISOString()
    const db = this.open()

    if (typeof input.id === 'number' && Number.isInteger(input.id) && input.id > 0) {
      db.prepare(
        `UPDATE recipes_and_shelf_life
         SET category = ?, item_name = ?, spec_json = ?, lifecycle_status = ?, shelf_life_text = ?, pump_slot = ?, note = ?, updated_at = ?
         WHERE id = ?`,
      ).run(category, itemName, specJson, input.lifecycleStatus, shelfLifeText, pumpSlot, note, now, input.id)
      const found = this.listRecipes().find((r) => r.id === input.id)
      if (!found) throw Error('未找到待更新的配方记录')
      return found
    }

    db.prepare(
      `INSERT INTO recipes_and_shelf_life(category, item_name, spec_json, lifecycle_status, shelf_life_text, pump_slot, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(category, item_name) DO UPDATE SET
         spec_json=excluded.spec_json,
         lifecycle_status=excluded.lifecycle_status,
         shelf_life_text=excluded.shelf_life_text,
         pump_slot=excluded.pump_slot,
         note=excluded.note,
         updated_at=excluded.updated_at`,
    ).run(category, itemName, specJson, input.lifecycleStatus, shelfLifeText, pumpSlot, note, now)
    const found = this.listRecipes().find((r) => r.category === category && r.itemName === itemName)
    if (!found) throw Error('配方写入后回读失败')
    return found
  }

  deleteRecipe(id: number): boolean {
    if (!Number.isInteger(id) || id <= 0) throw Error('配方 ID 无效')
    const db = this.open()
    const res = db.prepare('DELETE FROM recipes_and_shelf_life WHERE id = ?').run(id)
    return Number(res.changes ?? 0) > 0
  }

  getRecipeDashboardCounts(): { total: number; recentChanges: number } {
    const db = this.open()
    const total = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM recipes_and_shelf_life').get() as { c: number } | undefined)?.c ?? 0,
    )
    const recentChanges = Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM recipes_and_shelf_life WHERE lifecycle_status IN ('new', 'hard_cut', 'natural_deplete')",
          )
          .get() as { c: number } | undefined
      )?.c ?? 0,
    )
    return { total, recentChanges }
  }

  upsertOpsArchiveIndex(entry: {
    issueDate: string
    relDir: string
    pdfFiles: string[]
    defaultSummary: string
    searchText: string
  }): void {
    if (!ISO_DATE_RE.test(entry.issueDate)) throw Error('运营期数日期格式无效')
    const db = this.open()
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO ops_weekly_archive(issue_date, rel_dir, pdf_list_json, summary_text, search_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(issue_date) DO UPDATE SET
         rel_dir=excluded.rel_dir,
         pdf_list_json=excluded.pdf_list_json,
         summary_text=CASE WHEN ops_weekly_archive.summary_text = '' THEN excluded.summary_text ELSE ops_weekly_archive.summary_text END,
         search_text=excluded.search_text,
         updated_at=excluded.updated_at`,
    ).run(
      entry.issueDate,
      entry.relDir,
      JSON.stringify(entry.pdfFiles),
      entry.defaultSummary.slice(0, 8000),
      entry.searchText.slice(0, 32000),
      now,
    )
  }

  saveOpsArchiveSummary(issueDate: string, summaryText: string): {
    issueDate: string
    relDir: string
    pdfFiles: string[]
    summaryText: string
    searchText: string
    updatedAt: string
  } {
    if (!ISO_DATE_RE.test(issueDate)) throw Error('运营期数日期格式无效')
    const clean = String(summaryText ?? '').trim().slice(0, 16000)
    const now = new Date().toISOString()
    const db = this.open()
    const existing = db
      .prepare('SELECT rel_dir, pdf_list_json, search_text FROM ops_weekly_archive WHERE issue_date = ?')
      .get(issueDate) as { rel_dir: string; pdf_list_json: string; search_text: string } | undefined
    const relDir = existing?.rel_dir || `${issueDate.replace(/-/g, '')}_运营事务`
    const pdfListJson = existing?.pdf_list_json || '[]'
    const searchText = existing?.search_text || ''
    db.prepare(
      `INSERT INTO ops_weekly_archive(issue_date, rel_dir, pdf_list_json, summary_text, search_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(issue_date) DO UPDATE SET
         summary_text=excluded.summary_text,
         updated_at=excluded.updated_at`,
    ).run(issueDate, relDir, pdfListJson, clean, searchText, now)
    let pdfFiles: string[] = []
    try {
      const parsed = JSON.parse(pdfListJson)
      if (Array.isArray(parsed)) pdfFiles = parsed.filter((x): x is string => typeof x === 'string')
    } catch { /* ignore */ }
    return { issueDate, relDir, pdfFiles, summaryText: clean, searchText, updatedAt: now }
  }

  listOpsArchiveRows(): {
    issueDate: string
    relDir: string
    pdfFiles: string[]
    summaryText: string
    searchText: string
    updatedAt: string
  }[] {
    const db = this.open()
    const rows = db
      .prepare(
        'SELECT issue_date, rel_dir, pdf_list_json, summary_text, search_text, updated_at FROM ops_weekly_archive ORDER BY issue_date DESC',
      )
      .all() as {
        issue_date: string
        rel_dir: string
        pdf_list_json: string
        summary_text: string
        search_text: string
        updated_at: string
      }[]
    return rows.map((r) => {
      let pdfFiles: string[] = []
      try {
        const parsed = JSON.parse(r.pdf_list_json)
        if (Array.isArray(parsed)) pdfFiles = parsed.filter((x): x is string => typeof x === 'string')
      } catch { /* ignore */ }
      return {
        issueDate: r.issue_date,
        relDir: r.rel_dir,
        pdfFiles,
        summaryText: r.summary_text,
        searchText: r.search_text,
        updatedAt: r.updated_at,
      }
    })
  }

  getDriveMirrorConfig(): DriveMirrorConfig {
    const db = this.open()
    const row = db
      .prepare("SELECT value FROM store_meta WHERE key = 'drive_mirror_config'")
      .get() as { value: string } | undefined
    const def: DriveMirrorConfig = {
      targetDir: '',
      frequency: 'manual',
      encrypted: false,
      lastBackupAt: null,
      lastBackupFile: null,
      lastStatus: 'idle',
    }
    if (!row?.value) return def
    try {
      const parsed = JSON.parse(row.value) as Partial<DriveMirrorConfig>
      const freq: DriveMirrorFrequency =
        parsed.frequency === 'daily' || parsed.frequency === 'weekly' ? parsed.frequency : 'manual'
      return {
        targetDir: typeof parsed.targetDir === 'string' ? parsed.targetDir : '',
        frequency: freq,
        encrypted: parsed.encrypted === true,
        lastBackupAt: typeof parsed.lastBackupAt === 'string' ? parsed.lastBackupAt : null,
        lastBackupFile: typeof parsed.lastBackupFile === 'string' ? parsed.lastBackupFile : null,
        lastStatus:
          parsed.lastStatus === 'ok' || parsed.lastStatus === 'error' ? parsed.lastStatus : 'idle',
        ...(typeof parsed.lastError === 'string' && parsed.lastError ? { lastError: parsed.lastError } : {}),
      }
    } catch {
      return def
    }
  }

  setDriveMirrorConfig(patch: Partial<DriveMirrorConfig>): DriveMirrorConfig {
    const current = this.getDriveMirrorConfig()
    const freq: DriveMirrorFrequency =
      patch.frequency === 'manual' || patch.frequency === 'daily' || patch.frequency === 'weekly'
        ? patch.frequency
        : current.frequency
    const merged: DriveMirrorConfig = {
      targetDir: typeof patch.targetDir === 'string' ? patch.targetDir.trim() : current.targetDir,
      frequency: freq,
      encrypted: typeof patch.encrypted === 'boolean' ? patch.encrypted : current.encrypted,
      lastBackupAt: patch.lastBackupAt !== undefined ? patch.lastBackupAt : current.lastBackupAt,
      lastBackupFile: patch.lastBackupFile !== undefined ? patch.lastBackupFile : current.lastBackupFile,
      lastStatus: patch.lastStatus ?? current.lastStatus,
      ...(patch.lastError !== undefined
        ? patch.lastError
          ? { lastError: patch.lastError.slice(0, 240) }
          : {}
        : current.lastError
          ? { lastError: current.lastError }
          : {}),
    }
    const db = this.open()
    db.prepare('INSERT OR REPLACE INTO store_meta(key, value, updated_at) VALUES (?, ?, ?)').run(
      'drive_mirror_config',
      JSON.stringify(merged),
      new Date().toISOString(),
    )
    return merged
  }

  /**
   * Produce a clean, WAL-free single-file SQLite snapshot using VACUUM INTO.
   * Safe for hot backups without copying dirty WAL/SHM pages.
   */
  snapshotTo(destFile: string): string {
    const cleanDest = assertSafeLocalStoragePath(destFile, '快照输出路径')
    if (existsSync(cleanDest)) {
      throw Error('快照目标文件已存在')
    }
    mkdirSync(dirname(cleanDest), { recursive: true })
    const db = this.open()
    db.prepare('VACUUM INTO ?').run(cleanDest)
    return cleanDest
  }

  close(): void {
    if (!this.db) return
    try {
      this.db.close()
    } finally {
      this.db = null
    }
  }
}

export class LocalDbRegistry {
  private openDbs = new Map<string, LocalStoreDb>()

  constructor(private readonly userDir: string) {}

  get(profileId: string, settings: Settings, storageMode: StorageMode): LocalStoreDb {
    const { dir, file } = resolveProfileDbPath(this.userDir, profileId, settings.localDataDir)
    const existing = this.openDbs.get(file)
    if (existing) {
      existing.syncProfileMeta(profileId, storageMode, settings)
      return existing
    }
    const db = new LocalStoreDb(dir, file)
    db.open()
    db.syncProfileMeta(profileId, storageMode, settings)
    this.openDbs.set(file, db)
    return db
  }

  status(profileId: string, settings: Settings, storageMode: StorageMode, exposeDir = false): LocalDbStatus {
    try {
      const db = this.get(profileId, settings, storageMode)
      return db.status(storageMode, exposeDir)
    } catch (err) {
      return {
        ready: false,
        schemaVersion: 0,
        storageMode,
        tableCounts: {},
        totalRows: 0,
        sizeBytes: 0,
        dbFileName: 'store.db',
        error: err instanceof Error ? err.message : '本地数据库初始化失败',
      }
    }
  }

  closeAll(): void {
    for (const db of this.openDbs.values()) {
      try { db.close() } catch { /* ignore */ }
    }
    this.openDbs.clear()
  }
}
