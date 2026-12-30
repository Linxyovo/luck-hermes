import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, win32 } from 'node:path'
import type { LocalDbExportResult } from '../shared/localDb'
import { assertSafeLocalStoragePath, type LocalStoreDb } from './localDb'
import { createZip, type ZipEntryInput } from './zipLite'

export type XlsxSheetSpec = {
  name: string
  headers: string[]
  rows: unknown[][]
}

const FORMULA_LEAD_RE = /^[=+\-@\t\r]/

export function escapeXml(text: string): string {
  return text
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Guard against Excel formula injection (CSV/XLSX DDE/formula attacks) on text cells.
 */
export function sanitizeSpreadsheetText(raw: string): string {
  const clean = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  if (FORMULA_LEAD_RE.test(clean)) {
    return "'" + clean
  }
  return clean
}

function colLetters(colIndex: number): string {
  let n = colIndex + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function buildCellXml(ref: string, value: unknown, styleId = 0): string {
  const sAttr = styleId ? ` s="${styleId}"` : ''
  if (value === null || value === undefined || value === '') {
    return `<c r="${ref}"${sAttr}/>`
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}"${sAttr} t="n"><v>${value}</v></c>`
  }
  if (typeof value === 'bigint') {
    return `<c r="${ref}"${sAttr} t="n"><v>${value.toString()}</v></c>`
  }
  if (typeof value === 'boolean') {
    const text = value ? '是' : '否'
    return `<c r="${ref}"${sAttr} t="inlineStr"><is><t>${text}</t></is></c>`
  }
  const safeText = sanitizeSpreadsheetText(String(value))
  const preserve = /^\s|\s$/.test(safeText) ? ' xml:space="preserve"' : ''
  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t${preserve}>${escapeXml(safeText)}</t></is></c>`
}

function buildWorksheetXml(sheet: XlsxSheetSpec): string {
  const rowsXml: string[] = []
  // Row 1: bold header style (s="1")
  const headerCells = sheet.headers
    .map((h, ci) => buildCellXml(`${colLetters(ci)}1`, h, 1))
    .join('')
  rowsXml.push(`<row r="1">${headerCells}</row>`)

  for (let ri = 0; ri < sheet.rows.length; ri++) {
    const row = sheet.rows[ri]
    const rowNum = ri + 2
    const cells = sheet.headers
      .map((_, ci) => buildCellXml(`${colLetters(ci)}${rowNum}`, row[ci], 0))
      .join('')
    rowsXml.push(`<row r="${rowNum}">${cells}</row>`)
  }

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    '</worksheet>'
  )
}

function sanitizeSheetName(raw: string, index: number): string {
  const cleaned = raw.replace(/[\\/*?:[\]]/g, '_').trim().slice(0, 31)
  return cleaned || `Sheet${index + 1}`
}

/**
 * Generate a standard multi-sheet OOXML .xlsx workbook buffer with zero external dependencies.
 */
export function buildXlsxBuffer(sheetsInput: readonly XlsxSheetSpec[]): Buffer {
  if (!sheetsInput.length) {
    throw Error('至少需要导出 1 个工作表')
  }
  const sheets = sheetsInput.map((s, idx) => ({
    ...s,
    name: sanitizeSheetName(s.name, idx),
  }))

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheets
      .map(
        (_, idx) =>
          `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>'

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    sheets
      .map(
        (s, idx) =>
          `<sheet name="${escapeXml(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
      )
      .join('') +
    '</sheets>' +
    '</workbook>'

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (_, idx) =>
          `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>'

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="2">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '</cellXfs>' +
    '</styleSheet>'

  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
  ]
  for (let i = 0; i < sheets.length; i++) {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(buildWorksheetXml(sheets[i]), 'utf8'),
    })
  }
  return createZip(entries)
}

export function collectStoreDbSheets(storeDb: LocalStoreDb): XlsxSheetSpec[] {
  const db = storeDb.open()

  const skuRows = db
    .prepare(
      'SELECT gs_code, name, short_name, category, unit, status, conversion_json, thresholds_json, updated_at FROM sku_dictionary ORDER BY category, gs_code',
    )
    .all()
    .map((r) => [
      r.gs_code,
      r.name,
      r.short_name,
      r.category,
      r.unit,
      r.status,
      r.conversion_json,
      r.thresholds_json,
      r.updated_at,
    ])

  const invRows = db
    .prepare(
      'SELECT business_date, gs_code, counted_qty, unit_label, base_qty, source, updated_at FROM inventory_snapshots ORDER BY business_date DESC, gs_code',
    )
    .all()
    .map((r) => [
      r.business_date,
      r.gs_code,
      r.counted_qty,
      r.unit_label,
      r.base_qty,
      r.source,
      r.updated_at,
    ])

  const orderRows = db
    .prepare(
      'SELECT order_date, order_no, order_type, expected_arrival_date, coverage_days, gs_code, raw_qty, final_qty, is_locked_zero, updated_at FROM order_logs ORDER BY order_date DESC, gs_code',
    )
    .all()
    .map((r) => [
      '订货',
      r.order_date,
      r.order_no,
      r.gs_code,
      r.order_type,
      r.expected_arrival_date,
      r.coverage_days,
      r.raw_qty,
      r.final_qty,
      r.is_locked_zero ? '是' : '否',
      r.updated_at,
    ])

  const arrivalRows = db
    .prepare(
      'SELECT arrival_date, order_no, gs_code, expected_qty, received_qty, short_qty, updated_at FROM arrival_logs ORDER BY arrival_date DESC, gs_code',
    )
    .all()
    .map((r) => [
      '到货',
      r.arrival_date,
      r.order_no,
      r.gs_code,
      '收货验收',
      r.arrival_date,
      '',
      r.expected_qty,
      r.received_qty,
      r.short_qty,
      r.updated_at,
    ])

  const lossDailyRows = db
    .prepare(
      'SELECT business_date, daily_loss_rate, mtd_loss_rate, daily_stopsale_rate, mtd_stopsale_rate, daily_avg_cups, updated_at FROM loss_stopsale_daily ORDER BY business_date DESC',
    )
    .all()
    .map((r) => [
      '日报大盘',
      r.business_date,
      '',
      r.daily_loss_rate,
      r.mtd_loss_rate,
      r.daily_stopsale_rate,
      r.mtd_stopsale_rate,
      r.daily_avg_cups,
      r.updated_at,
    ])

  const stopRows = db
    .prepare(
      'SELECT business_date, item_code, item_name, reason, duration_minutes, updated_at FROM stopsale_events ORDER BY business_date DESC, item_name',
    )
    .all()
    .map((r) => [
      '停售事件',
      r.business_date,
      `${r.item_name}${r.item_code ? ` (${r.item_code})` : ''}`,
      '',
      '',
      r.duration_minutes,
      r.reason,
      '',
      r.updated_at,
    ])

  const recipeRows = db
    .prepare(
      'SELECT category, item_name, lifecycle_status, shelf_life_text, pump_slot, spec_json, note, updated_at FROM recipes_and_shelf_life ORDER BY category, item_name',
    )
    .all()
    .map((r) => [
      r.category,
      r.item_name,
      r.lifecycle_status,
      r.shelf_life_text,
      r.pump_slot,
      r.spec_json,
      r.note,
      r.updated_at,
    ])

  return [
    {
      name: 'SKU字典',
      headers: ['GS编码', '品名', '简称', '分类', '单位', '状态', '换算配置', '阈值配置', '更新时间'],
      rows: skuRows,
    },
    {
      name: '每日实盘',
      headers: ['业务日期', 'GS编码', '实盘数量', '口径单位', '基准量', '来源', '更新时间'],
      rows: invRows,
    },
    {
      name: '订货与到货',
      headers: ['单据类型', '业务日期', '单号', 'GS编码', '分类', '期望到货日', '覆盖天数', '原始/应到量', '最终/实收量', '锁零/短配', '更新时间'],
      rows: [...orderRows, ...arrivalRows],
    },
    {
      name: '损耗与停售',
      headers: ['记录类型', '业务日期', '项目/品名', '日损耗率', '月累计损耗率', '日停售率/时长(分)', '月停售率/原因', '日均杯量', '更新时间'],
      rows: [...lossDailyRows, ...stopRows],
    },
    {
      name: '在售配方与效期',
      headers: ['品类', '品名/原料', '生命周期状态', '开封效期', '泵头位', '规格配方JSON', '备注', '更新时间'],
      rows: recipeRows,
    },
  ]
}

export function exportStoreDbToXlsx(storeDb: LocalStoreDb, destPath: string): LocalDbExportResult {
  const cleanDest = assertSafeLocalStoragePath(destPath, 'Excel 导出路径')
  if (!/\.xlsx$/i.test(win32.basename(cleanDest))) {
    throw Error('导出文件须以 .xlsx 结尾')
  }
  const sheets = collectStoreDbSheets(storeDb)
  const buf = buildXlsxBuffer(sheets)
  mkdirSync(dirname(cleanDest), { recursive: true })
  const temp = `${cleanDest}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temp, buf, { flag: 'wx', mode: 0o600 })
  renameSync(temp, cleanDest)
  const sheetSummary = sheets.map((s) => ({ name: s.name, rows: s.rows.length }))
  return {
    saved: true,
    fileName: win32.basename(cleanDest),
    sheets: sheetSummary,
    totalRows: sheetSummary.reduce((acc, s) => acc + s.rows, 0),
    sizeBytes: buf.length,
  }
}

const RECIPE_STATUS_LABEL: Record<string, string> = {
  new: '上新',
  normal: '在售',
  natural_deplete: '自然消耗',
  hard_cut: '一刀切',
}

export function exportRecipesToXlsx(storeDb: LocalStoreDb, destPath: string): LocalDbExportResult {
  const cleanDest = assertSafeLocalStoragePath(destPath, '配方 Excel 导出路径')
  if (!/\.xlsx$/i.test(win32.basename(cleanDest))) {
    throw Error('导出文件须以 .xlsx 结尾')
  }
  const recipes = storeDb.listRecipes()
  const sheet: XlsxSheetSpec = {
    name: '在售配方与效期',
    headers: ['品名', '分类', '状态', '标准配方', '关键原料', '原料效期', '泵头位', '备注', '更新时间'],
    rows: recipes.map((r) => [
      r.itemName,
      r.category,
      RECIPE_STATUS_LABEL[r.lifecycleStatus] || r.lifecycleStatus,
      r.standardRecipe,
      r.keyIngredients,
      r.shelfLifeText,
      r.pumpSlot,
      r.note,
      r.updatedAt,
    ]),
  }
  const buf = buildXlsxBuffer([sheet])
  mkdirSync(dirname(cleanDest), { recursive: true })
  const temp = `${cleanDest}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temp, buf, { flag: 'wx', mode: 0o600 })
  renameSync(temp, cleanDest)
  return {
    saved: true,
    fileName: win32.basename(cleanDest),
    sheets: [{ name: sheet.name, rows: recipes.length }],
    totalRows: recipes.length,
    sizeBytes: buf.length,
  }
}
