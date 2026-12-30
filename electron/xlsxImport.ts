import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve, win32 } from 'node:path'
import { localPath } from '../shared/profile'
import {
  cleanTempRecipeText,
  composeStandardRecipe,
  splitIceHotRecipe,
  type RecipeImportCommitResult,
  type RecipeImportFormat,
  type RecipeImportPreview,
  type RecipeImportStrategy,
  type RecipeLifecycleStatus,
  type RecipeUpsertInput,
} from '../shared/localDb'
import type { LocalStoreDb } from './localDb'
import { readZip } from './zipLite'

const MAX_XLSX_FILE_BYTES = 24 * 1024 * 1024
const MAX_XLSX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
const MAX_XLSX_ENTRY_BYTES = 24 * 1024 * 1024
const PLACEHOLDER_RE = /^(?:无|无专项料|暂无|不适用|n\/a|none|-|\/|—)+$/i

function isEmptyOrPlaceholder(val?: string | null): boolean {
  const s = typeof val === 'string' ? val.trim() : ''
  return !s || PLACEHOLDER_RE.test(s)
}

function unescapeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

function cleanCellText(raw: string): string {
  let s = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim()
  // Neutralize formula-injection leading apostrophe if round-tripping an exported xlsx
  if (/^'[=+\-@]/.test(s)) s = s.slice(1)
  return s
}

function colRefToIndex(ref: string): number {
  const m = /^([A-Z]+)\d+$/i.exec(ref.trim())
  if (!m) return -1
  const letters = m[1].toUpperCase()
  let idx = 0
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64)
  }
  return idx - 1
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let m: RegExpExecArray | null
  while ((m = siRe.exec(xml)) !== null) {
    const body = m[1]
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
    let piece = ''
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(body)) !== null) {
      piece += unescapeXml(tm[1])
    }
    out.push(piece)
  }
  return out
}

function parseWorkbookSheets(
  workbookXml: string,
  relsXml: string,
): { name: string; target: string }[] {
  const relMap = new Map<string, string>()
  const relRe = /<Relationship\b([^>]+?)\/?>/g
  let rm: RegExpExecArray | null
  while ((rm = relRe.exec(relsXml)) !== null) {
    const attrs = rm[1]
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1]
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1]
    if (id && target) {
      const clean = target.replace(/^\/+/, '')
      relMap.set(id, clean.startsWith('xl/') ? clean : `xl/${clean.replace(/^\.\//, '')}`)
    }
  }

  const sheets: { name: string; target: string }[] = []
  const shRe = /<sheet\b([^>]+?)\/?>/g
  let sm: RegExpExecArray | null
  while ((sm = shRe.exec(workbookXml)) !== null) {
    const attrs = sm[1]
    const name = /\bname="([^"]+)"/.exec(attrs)?.[1]
    const rid = /\br:id="([^"]+)"/.exec(attrs)?.[1]
    if (name && rid && relMap.has(rid)) {
      sheets.push({ name: unescapeXml(name), target: relMap.get(rid)! })
    }
  }
  return sheets
}

function parseSheetRows(sheetXml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = []
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
  let rm: RegExpExecArray | null
  while ((rm = rowRe.exec(sheetXml)) !== null) {
    const rowBody = rm[1]
    const cells: string[] = []
    let fallbackCol = 0
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cm: RegExpExecArray | null
    while ((cm = cellRe.exec(rowBody)) !== null) {
      const attrs = cm[1]
      const inner = cm[2] ?? ''
      const ref = /\br="([^"]+)"/.exec(attrs)?.[1] ?? ''
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? ''
      const colIdx = ref ? colRefToIndex(ref) : fallbackCol
      const idx = colIdx >= 0 ? colIdx : fallbackCol
      fallbackCol = idx + 1

      let val = ''
      if (type === 's') {
        const vText = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1]?.trim() ?? ''
        const si = Number(vText)
        if (Number.isInteger(si) && si >= 0 && si < sharedStrings.length) {
          val = sharedStrings[si]
        }
      } else if (type === 'inlineStr') {
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
        let tm: RegExpExecArray | null
        while ((tm = tRe.exec(inner)) !== null) {
          val += unescapeXml(tm[1])
        }
      } else if (type === 'str') {
        const vText = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? ''
        val = unescapeXml(vText)
      } else if (type === 'b') {
        const vText = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1]?.trim() ?? ''
        val = vText === '1' ? '是' : '否'
      } else {
        const vText = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? ''
        val = unescapeXml(vText)
      }
      while (cells.length <= idx) cells.push('')
      cells[idx] = cleanCellText(val)
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells)
    }
  }
  return rows
}

function findHeaderRow(rows: string[][], requiredTokens: string[]): { headerIdx: number; colMap: Map<string, number> } {
  const scanLimit = Math.min(rows.length, 10)
  for (let i = 0; i < scanLimit; i++) {
    const row = rows[i]
    const joined = row.join('|')
    if (requiredTokens.some((tok) => joined.includes(tok))) {
      const colMap = new Map<string, number>()
      row.forEach((cell, ci) => {
        const clean = cell.trim()
        if (clean && !colMap.has(clean)) colMap.set(clean, ci)
      })
      return { headerIdx: i, colMap }
    }
  }
  return { headerIdx: 0, colMap: new Map(rows[0]?.map((c, i) => [c.trim(), i]) ?? []) }
}

function findCol(colMap: Map<string, number>, patterns: RegExp[], exclude = new Set<number>()): number {
  for (const pat of patterns) {
    for (const [header, idx] of colMap.entries()) {
      if (exclude.has(idx)) continue
      if (pat.test(header)) return idx
    }
  }
  return -1
}

function normalizeMaterialKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
}

function splitMaterialTokens(raw: string): string[] {
  if (isEmptyOrPlaceholder(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，、/+；;\r\n]+/)) {
    const clean = part.trim()
    if (isEmptyOrPlaceholder(clean)) continue
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(clean)
    }
  }
  return out
}

export function extractPumpSlotsFromText(raw: string): string[] {
  if (isEmptyOrPlaceholder(raw)) return []
  const found: string[] = []
  const push = (s: string) => {
    const clean = s.trim()
    if (clean && !found.includes(clean)) found.push(clean)
  }
  const patterns = [
    /(?:\d+|[A-Za-z]\d*)号(?:糖浆|风味|果露)?泵头/g,
    /泵头(?:位)?\s*[:：#]?\s*[A-Za-z0-9]+号?/g,
    /糖浆机\s*[A-Za-z0-9]+号?/g,
  ]
  for (const pat of patterns) {
    let m: RegExpExecArray | null
    while ((m = pat.exec(raw)) !== null) {
      push(m[0])
    }
  }
  return found
}

function extractShelfFromNote(raw: string): string {
  if (isEmptyOrPlaceholder(raw)) return ''
  const stripped = raw
    .replace(/(?:\d+|[A-Za-z]\d*)号(?:糖浆|风味|果露)?泵头/g, '')
    .replace(/泵头(?:位)?\s*[:：#]?\s*[A-Za-z0-9]+号?/g, '')
    .replace(/糖浆机\s*[A-Za-z0-9]+号?/g, '')
  const parts: string[] = []
  for (const seg of stripped.split(/[，,；;｜|\r\n/]+/)) {
    const s = seg.trim()
    if (!s || isEmptyOrPlaceholder(s)) continue
    if (/(?:解冻|开封|预制|冷藏|常温|效期|保质|\d+\s*(?:小时|天|h|d|分钟|min))/i.test(s)) {
      if (!parts.includes(s)) parts.push(s)
    }
  }
  return parts.join(' / ')
}

function prefixShelfPart(label: string, raw?: string): string {
  if (isEmptyOrPlaceholder(raw)) return ''
  const clean = raw!.trim()
  if (clean.startsWith(label)) return clean
  return `${label}${clean}`
}

export function mapRecipeLifecycleStatus(
  raw: string,
): { status: RecipeLifecycleStatus; archived: boolean } {
  const s = raw.trim().toLowerCase()
  if (!s) return { status: 'normal', archived: false }
  if (/已归档|已下市|archived|retired/.test(s)) {
    return { status: 'hard_cut', archived: true }
  }
  if (/即将上新|本周上新|上新|新品|^new$/.test(s)) {
    return { status: 'new', archived: false }
  }
  if (/一刀切|硬下市|^cutoff$|^hard_cut$|^hard_delist$/.test(s)) {
    return { status: 'hard_cut', archived: false }
  }
  if (/自然消耗|清库|^drain$|^natural_deplete$|^natural_delist$/.test(s)) {
    return { status: 'natural_deplete', archived: false }
  }
  return { status: 'normal', archived: false }
}

/**
 * Strict read-only file guard for user-picked .xlsx imports.
 * Intentionally allows reading regular files from local folders (including legacy business folders)
 * because this path is strictly read-only, while blocking symlinks/junctions, relative/UNC paths,
 * non-.xlsx files, directories, and oversized files.
 * All write/DB/export/backup operations MUST continue using assertSafeLocalStoragePath().
 */
export function assertSafeReadOnlyImportPath(
  filePath: string,
  expectedExt = '.xlsx',
  label = '配方导入路径',
): string {
  const raw = typeof filePath === 'string' ? filePath.trim() : ''
  if (!raw || !localPath(raw)) {
    throw Error(`${label}须为本机绝对路径`)
  }
  const normalized = resolve(raw)
  const ext = expectedExt.startsWith('.') ? expectedExt.toLowerCase() : `.${expectedExt.toLowerCase()}`
  if (!win32.basename(normalized).toLowerCase().endsWith(ext)) {
    throw Error(`仅支持导入 ${ext} 格式的文件`)
  }
  if (!existsSync(normalized)) {
    throw Error('所选导入文件不存在')
  }
  // Walk target and every existing ancestor to block symlinks / NTFS junctions
  let cursor = normalized
  while (true) {
    if (existsSync(cursor)) {
      const st = lstatSync(cursor)
      if (st.isSymbolicLink()) {
        throw Error(`${label}不允许指向符号链接或目录联接`)
      }
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  const targetStat = lstatSync(normalized)
  if (!targetStat.isFile()) {
    throw Error(`${label}须为常规文件`)
  }
  if (targetStat.size <= 0 || targetStat.size > MAX_XLSX_FILE_BYTES) {
    throw Error('配方 Excel 文件大小超过 24MB 安全上限')
  }
  return realpathSync.native(normalized)
}

export type ParsedRecipeWorkbook = {
  format: RecipeImportFormat
  formatLabel: string
  records: RecipeUpsertInput[]
  archivedSkipped: number
  invalidSkipped: number
}

/**
 * Pure-Node zero-dependency OOXML `.xlsx` recipe parser supporting:
 *   - Format A: 5-Tab Recipe Workbook with 4-Table Join
 *       (01_物料状态引擎 + 02_全产品主库 + 03_当前在售速查表 + 04_饮品原料效期库)
 *   - Format B: Hermes self-exported `.xlsx` (`在售配方与效期`)
 */
export function parseRecipesXlsxBuffer(buf: Buffer): ParsedRecipeWorkbook {
  const entries = readZip(buf, {
    maxEntries: 200,
    maxTotalBytes: MAX_XLSX_UNCOMPRESSED_BYTES,
    maxEntryBytes: MAX_XLSX_ENTRY_BYTES,
  })
  const wbBuf = entries.get('xl/workbook.xml')
  const relsBuf = entries.get('xl/_rels/workbook.xml.rels')
  if (!wbBuf || !relsBuf) {
    throw Error('不是有效的 Excel (.xlsx) 工作簿（缺少 workbook 清单）')
  }
  const ssBuf = entries.get('xl/sharedStrings.xml')
  const sharedStrings = ssBuf ? parseSharedStrings(ssBuf.toString('utf8')) : []
  const sheets = parseWorkbookSheets(wbBuf.toString('utf8'), relsBuf.toString('utf8'))
  if (!sheets.length) {
    throw Error('Excel 工作簿内不含任何工作表')
  }

  const readSheetByMatch = (re: RegExp): string[][] | null => {
    const found = sheets.find((s) => re.test(s.name))
    if (!found) return null
    const raw = entries.get(found.target)
    if (!raw) return null
    return parseSheetRows(raw.toString('utf8'), sharedStrings)
  }

  const hermesRows = readSheetByMatch(/^在售配方与效期$/)
  const legacySaleRows = readSheetByMatch(/03_.*在售速查|在售速查表/)
  const legacyMasterRows = readSheetByMatch(/02_.*主库|全产品主库/)

  const dedup = new Map<string, RecipeUpsertInput>()
  let archivedSkipped = 0
  let invalidSkipped = 0

  // Format B: Hermes self-exported `.xlsx`
  if (hermesRows && !legacySaleRows && !legacyMasterRows) {
    const { headerIdx, colMap } = findHeaderRow(hermesRows, ['品名', '标准配方'])
    const cName = findCol(colMap, [/^品名/, /饮品/])
    const cCat = findCol(colMap, [/分类|品类|大类/])
    const cStat = findCol(colMap, [/状态|生命周期/])
    const cSpec = findCol(colMap, [/标准配方|配方/])
    const cIng = findCol(colMap, [/关键原料|原料|物料/])
    const cShelf = findCol(colMap, [/效期/])
    const cPump = findCol(colMap, [/泵头/])
    const cNote = findCol(colMap, [/备注/])
    if (cName < 0) throw Error('「在售配方与效期」缺少「品名」列')

    for (let i = headerIdx + 1; i < hermesRows.length; i++) {
      const r = hermesRows[i]
      const itemName = (r[cName] ?? '').trim().slice(0, 80)
      if (!itemName) {
        invalidSkipped++
        continue
      }
      const mapped = mapRecipeLifecycleStatus(cStat >= 0 ? r[cStat] ?? '' : '')
      if (mapped.archived) {
        archivedSkipped++
        continue
      }
      const rawSpec = (cSpec >= 0 ? r[cSpec] : '')?.trim() || ''
      const split = splitIceHotRecipe(rawSpec)
      dedup.set(itemName.toLowerCase(), {
        category: (cCat >= 0 ? r[cCat] : '')?.trim().slice(0, 32) || '咖啡',
        itemName,
        lifecycleStatus: mapped.status,
        standardRecipe: (rawSpec || composeStandardRecipe(split.ice, split.hot)).slice(0, 600),
        iceRecipe: split.ice.slice(0, 300),
        hotRecipe: split.hot.slice(0, 300),
        keyIngredients: (cIng >= 0 ? r[cIng] : '')?.trim().slice(0, 240) || '',
        shelfLifeText: (cShelf >= 0 ? r[cShelf] : '')?.trim().slice(0, 120) || '',
        pumpSlot: (cPump >= 0 ? r[cPump] : '')?.trim().slice(0, 64) || '',
        note: (cNote >= 0 ? r[cNote] : '')?.trim().slice(0, 240) || '',
      })
    }

    return {
      format: 'hermes_export',
      formatLabel: 'Hermes 自导配方表（在售配方与效期）',
      records: [...dedup.values()],
      archivedSkipped,
      invalidSkipped,
    }
  }

  // Format A: 5-Tab Recipe Workbook (4-Table Join)
  if (!legacySaleRows && !legacyMasterRows) {
    throw Error(
      '未识别到支持的配方工作表（需包含「03_当前在售速查表」「02_全产品主库」或「在售配方与效期」）',
    )
  }

  // Table 1: 01_物料状态引擎 (status + note with shelf/pump hints)
  type MaterialEngineEntry = {
    name: string
    status: string
    note: string
    pumpSlots: string[]
    shelfText: string
  }
  const materialEngineMap = new Map<string, MaterialEngineEntry>()
  const matRows = readSheetByMatch(/01_.*物料状态|物料状态引擎/)
  if (matRows && matRows.length > 1) {
    const { headerIdx, colMap } = findHeaderRow(matRows, ['物料', '原料', '状态'])
    const cMat = findCol(colMap, [/逻辑物料|物料名称|专项物料|物料|原料|品名/])
    const used = new Set<number>(cMat >= 0 ? [cMat] : [])
    const cStat = findCol(colMap, [/当前状态|生效状态|状态|生命周期/], used)
    if (cStat >= 0) used.add(cStat)
    const cNote = findCol(colMap, [/备注|效期|泵头|说明/], used)
    if (cMat >= 0) {
      for (let i = headerIdx + 1; i < matRows.length; i++) {
        const name = (matRows[i][cMat] ?? '').trim()
        if (isEmptyOrPlaceholder(name)) continue
        const status = cStat >= 0 ? (matRows[i][cStat] ?? '').trim() : ''
        const note = cNote >= 0 ? (matRows[i][cNote] ?? '').trim() : ''
        const entry: MaterialEngineEntry = {
          name,
          status,
          note,
          pumpSlots: extractPumpSlotsFromText(note),
          shelfText: extractShelfFromNote(note),
        }
        materialEngineMap.set(name.toLowerCase(), entry)
        const norm = normalizeMaterialKey(name)
        if (norm && !materialEngineMap.has(norm)) materialEngineMap.set(norm, entry)
      }
    }
  }

  // Table 4: 04_饮品原料效期库 (logic material -> thaw/open/prep shelf life & pump slots)
  type ShelfEntry = {
    logicMat: string
    rawName: string
    shelf: string
    pumps: string[]
  }
  const shelfByKey = new Map<string, ShelfEntry[]>()
  const addShelfIndex = (key: string, item: ShelfEntry) => {
    const exact = key.trim().toLowerCase()
    const norm = normalizeMaterialKey(key)
    for (const k of new Set([exact, norm].filter(Boolean))) {
      const list = shelfByKey.get(k) ?? []
      if (!list.includes(item)) {
        list.push(item)
        shelfByKey.set(k, list)
      }
    }
  }
  const shelfRows = readSheetByMatch(/04_.*效期|原料效期库/)
  if (shelfRows && shelfRows.length > 1) {
    const { headerIdx, colMap } = findHeaderRow(shelfRows, ['所属逻辑物料', '逻辑物料', '原料', '物料', '效期'])
    const cLogic = findCol(colMap, [/所属逻辑物料|逻辑物料/])
    const used = new Set<number>(cLogic >= 0 ? [cLogic] : [])
    const cMat = findCol(colMap, [/原料名称|物料名称|原料|物料|品名|名称/], used)
    if (cMat >= 0) used.add(cMat)
    const cThaw = findCol(colMap, [/解冻效期|解冻/], used)
    if (cThaw >= 0) used.add(cThaw)
    const cOpen = findCol(colMap, [/开封效期|开封/], used)
    if (cOpen >= 0) used.add(cOpen)
    const cPrep = findCol(colMap, [/预制效期|预制|泡制效期/], used)
    if (cPrep >= 0) used.add(cPrep)
    const cShelfGeneric = findCol(colMap, [/效期|保质/], used)
    if (cShelfGeneric >= 0) used.add(cShelfGeneric)
    const cPumpExact = findCol(colMap, [/^泵头(?:位|位置|机位)?$/], used)
    if (cPumpExact >= 0) used.add(cPumpExact)
    const cPumpNote = findCol(colMap, [/泵头|器具|备注|说明/], used)

    if (cLogic >= 0 || cMat >= 0) {
      for (let i = headerIdx + 1; i < shelfRows.length; i++) {
        const r = shelfRows[i]
        const logicMat = cLogic >= 0 ? (r[cLogic] ?? '').trim() : ''
        const rawName = cMat >= 0 ? (r[cMat] ?? '').trim() : ''
        if (isEmptyOrPlaceholder(logicMat) && isEmptyOrPlaceholder(rawName)) continue

        const shelfParts: string[] = []
        const thaw = cThaw >= 0 ? prefixShelfPart('解冻', r[cThaw]) : ''
        const open = cOpen >= 0 ? prefixShelfPart('开封', r[cOpen]) : ''
        const prep = cPrep >= 0 ? prefixShelfPart('预制', r[cPrep]) : ''
        if (thaw) shelfParts.push(thaw)
        if (open) shelfParts.push(open)
        if (prep) shelfParts.push(prep)
        if (!shelfParts.length && cShelfGeneric >= 0 && !isEmptyOrPlaceholder(r[cShelfGeneric])) {
          shelfParts.push((r[cShelfGeneric] ?? '').trim())
        }
        const shelf = shelfParts.join(' / ')

        const pumps: string[] = []
        if (cPumpExact >= 0 && !isEmptyOrPlaceholder(r[cPumpExact])) {
          const val = (r[cPumpExact] ?? '').trim()
          const extracted = extractPumpSlotsFromText(val)
          if (extracted.length) {
            for (const p of extracted) if (!pumps.includes(p)) pumps.push(p)
          } else {
            pumps.push(val)
          }
        }
        if (cPumpNote >= 0) {
          for (const p of extractPumpSlotsFromText(r[cPumpNote] ?? '')) {
            if (!pumps.includes(p)) pumps.push(p)
          }
        }
        if (!shelf && !pumps.length) continue

        const entry: ShelfEntry = { logicMat, rawName, shelf, pumps }
        for (const tok of splitMaterialTokens(logicMat)) addShelfIndex(tok, entry)
        if (!isEmptyOrPlaceholder(rawName)) addShelfIndex(rawName, entry)
      }
    }
  }

  // Exact material-token lookup across Tab 4 (04_饮品原料效期库) and Tab 1 (01_物料状态引擎)
  const lookupMaterials = (ingredientsRaw: string): { status: string; shelf: string; pump: string } => {
    const tokens = splitMaterialTokens(ingredientsRaw)
    if (!tokens.length) return { status: '', shelf: '', pump: '' }

    let inferredStatus = ''
    const shelfBlocks: { token: string; text: string }[] = []
    const pumpList: string[] = []

    for (const tok of tokens) {
      const exactKey = tok.toLowerCase()
      const normKey = normalizeMaterialKey(tok)
      const matInfo = materialEngineMap.get(exactKey) ?? materialEngineMap.get(normKey)
      if (!inferredStatus && matInfo?.status) {
        inferredStatus = matInfo.status
      }

      const shelfHits = shelfByKey.get(exactKey) ?? shelfByKey.get(normKey) ?? []
      const tokShelves: string[] = []
      for (const hit of shelfHits) {
        if (hit.shelf && !tokShelves.includes(hit.shelf)) tokShelves.push(hit.shelf)
        for (const p of hit.pumps) if (!pumpList.includes(p)) pumpList.push(p)
      }
      if (matInfo) {
        for (const p of matInfo.pumpSlots) if (!pumpList.includes(p)) pumpList.push(p)
        if (!tokShelves.length && matInfo.shelfText) tokShelves.push(matInfo.shelfText)
      }
      if (tokShelves.length) {
        shelfBlocks.push({ token: tok, text: tokShelves.join(' / ') })
      }
    }

    let shelf = ''
    if (shelfBlocks.length === 1) {
      shelf = shelfBlocks[0].text
    } else if (shelfBlocks.length > 1) {
      shelf = shelfBlocks.map((b) => `${b.token}:${b.text}`).join('；')
    }
    return {
      status: inferredStatus,
      shelf: shelf.slice(0, 120),
      pump: pumpList.join(' / ').slice(0, 64),
    }
  }

  // Table 2: 02_全产品主库 (master catalog: category, name, E=关联专项物料, G=最终生效状态, J/K/L simplified > C/D/I raw)
  type MasterRow = {
    category: string
    itemName: string
    ingredients: string
    rawStatus: string
    ice: string
    hot: string
    note: string
    archived: boolean
  }
  const masterByName = new Map<string, MasterRow>()
  const masterList: MasterRow[] = []
  const archivedNames = new Set<string>()

  if (legacyMasterRows && legacyMasterRows.length > 1) {
    const { headerIdx, colMap } = findHeaderRow(legacyMasterRows, ['饮品名称', '产品名称', '品名', '关联专项物料', '冰饮配方'])
    const cName = findCol(colMap, [/饮品名称|产品名称|饮品|品名/])
    const used = new Set<number>(cName >= 0 ? [cName] : [])
    const cCat = findCol(colMap, [/大类|分类|品类/], used)
    if (cCat >= 0) used.add(cCat)
    const cIng = findCol(colMap, [/关联专项物料|关联物料|专项物料|关键原料|核心原料/], used)
    if (cIng >= 0) used.add(cIng)
    const cStat = findCol(colMap, [/最终生效状态|生效状态|当前状态|状态|生命周期/], used)
    if (cStat >= 0) used.add(cStat)
    const cIceSimple = findCol(colMap, [/精简.*冰|冰.*精简/], used)
    if (cIceSimple >= 0) used.add(cIceSimple)
    const cHotSimple = findCol(colMap, [/精简.*热|热.*精简/], used)
    if (cHotSimple >= 0) used.add(cHotSimple)
    const cNoteSimple = findCol(colMap, [/精简.*备注|备注.*精简/], used)
    if (cNoteSimple >= 0) used.add(cNoteSimple)
    const cIceRaw = findCol(colMap, [/冰饮配方|冰配方|标准配方/], used)
    if (cIceRaw >= 0) used.add(cIceRaw)
    const cHotRaw = findCol(colMap, [/热\/温饮配方|热饮配方|热配方/], used)
    if (cHotRaw >= 0) used.add(cHotRaw)
    const cNoteRaw = findCol(colMap, [/^备注$|备注|说明/], used)

    if (cName >= 0) {
      for (let i = headerIdx + 1; i < legacyMasterRows.length; i++) {
        const r = legacyMasterRows[i]
        const itemName = (r[cName] ?? '').trim().slice(0, 80)
        if (!itemName) {
          if (!legacySaleRows) invalidSkipped++
          continue
        }
        const ingredientsRaw = cIng >= 0 ? (r[cIng] ?? '').trim() : ''
        const ingredients = isEmptyOrPlaceholder(ingredientsRaw) ? '' : ingredientsRaw.slice(0, 240)
        const rawStatus = cStat >= 0 ? (r[cStat] ?? '').trim() : ''
        const iceRaw = (cIceSimple >= 0 && (r[cIceSimple] ?? '').trim()) || (cIceRaw >= 0 ? (r[cIceRaw] ?? '').trim() : '')
        const hotRaw = (cHotSimple >= 0 && (r[cHotSimple] ?? '').trim()) || (cHotRaw >= 0 ? (r[cHotRaw] ?? '').trim() : '')
        const noteRaw = (cNoteSimple >= 0 && (r[cNoteSimple] ?? '').trim()) || (cNoteRaw >= 0 ? (r[cNoteRaw] ?? '').trim() : '')
        const mapped = mapRecipeLifecycleStatus(rawStatus)
        if (mapped.archived) archivedNames.add(itemName.toLowerCase())

        const rowObj: MasterRow = {
          category: (cCat >= 0 ? r[cCat] : '')?.trim().slice(0, 32) || '',
          itemName,
          ingredients,
          rawStatus,
          ice: cleanTempRecipeText(iceRaw),
          hot: cleanTempRecipeText(hotRaw),
          note: isEmptyOrPlaceholder(noteRaw) ? '' : noteRaw.slice(0, 240),
          archived: mapped.archived,
        }
        masterByName.set(itemName.toLowerCase(), rowObj)
        masterList.push(rowObj)
      }
    }
  }

  // Table 3: 03_当前在售速查表 (preferred active simplified view, joined with 02 + 01 + 04)
  if (legacySaleRows && legacySaleRows.length > 1) {
    const { headerIdx, colMap } = findHeaderRow(legacySaleRows, ['饮品名称', '产品名称', '饮品', '品名', '冰饮配方', '冰配方'])
    const cName = findCol(colMap, [/饮品名称|产品名称|饮品|品名/])
    const used = new Set<number>(cName >= 0 ? [cName] : [])
    const cCat = findCol(colMap, [/大类|分类|品类/], used)
    if (cCat >= 0) used.add(cCat)
    const cStat = findCol(colMap, [/最终生效状态|状态|生命周期/], used)
    if (cStat >= 0) used.add(cStat)
    const cIce = findCol(colMap, [/冰饮配方|冰配方|标准配方/], used)
    if (cIce >= 0) used.add(cIce)
    const cHot = findCol(colMap, [/热\/温饮配方|热饮配方|热配方/], used)
    if (cHot >= 0) used.add(cHot)
    const cIng = findCol(colMap, [/关联专项物料|关联物料|关键原料|核心原料|原料/], used)
    if (cIng >= 0) used.add(cIng)
    const cShelf = findCol(colMap, [/效期/], used)
    if (cShelf >= 0) used.add(cShelf)
    const cPump = findCol(colMap, [/泵头/], used)
    if (cPump >= 0) used.add(cPump)
    const cNote = findCol(colMap, [/备注|说明/], used)
    if (cName < 0) throw Error('「03_当前在售速查表」缺少「饮品名称 / 品名」列')

    for (let i = headerIdx + 1; i < legacySaleRows.length; i++) {
      const r = legacySaleRows[i]
      const itemName = (r[cName] ?? '').trim().slice(0, 80)
      if (!itemName) {
        invalidSkipped++
        continue
      }
      const key = itemName.toLowerCase()
      const master = masterByName.get(key)

      const saleIngRaw = cIng >= 0 ? (r[cIng] ?? '').trim() : ''
      const ingredients = (!isEmptyOrPlaceholder(saleIngRaw) ? saleIngRaw : master?.ingredients || '').slice(0, 240)
      const joined = lookupMaterials(ingredients)

      const saleStatus = cStat >= 0 ? (r[cStat] ?? '').trim() : ''
      const rawStatus = saleStatus || master?.rawStatus || joined.status
      const mapped = mapRecipeLifecycleStatus(rawStatus)
      if (mapped.archived) {
        archivedNames.add(key)
        continue
      }

      const saleIceCell = cIce >= 0 ? (r[cIce] ?? '').trim() : ''
      const saleHotCell = cHot >= 0 ? (r[cHot] ?? '').trim() : ''
      const ice = (saleIceCell ? cleanTempRecipeText(saleIceCell) : master?.ice || '').slice(0, 300)
      const hot = (saleHotCell ? cleanTempRecipeText(saleHotCell) : master?.hot || '').slice(0, 300)
      const standardRecipe = composeStandardRecipe(ice, hot).slice(0, 600)

      const explicitShelf = cShelf >= 0 && !isEmptyOrPlaceholder(r[cShelf]) ? (r[cShelf] ?? '').trim() : ''
      const explicitPump = cPump >= 0 && !isEmptyOrPlaceholder(r[cPump]) ? (r[cPump] ?? '').trim() : ''
      const shelfLifeText = (explicitShelf || joined.shelf).slice(0, 120)
      const pumpSlot = (explicitPump || joined.pump).slice(0, 64)

      const saleNoteRaw = cNote >= 0 ? (r[cNote] ?? '').trim() : ''
      const note = (!isEmptyOrPlaceholder(saleNoteRaw) ? saleNoteRaw : master?.note || '').slice(0, 240)
      const category = ((cCat >= 0 ? r[cCat] : '')?.trim() || master?.category || '咖啡').slice(0, 32)

      dedup.set(key, {
        category,
        itemName,
        lifecycleStatus: mapped.status,
        standardRecipe,
        iceRecipe: ice,
        hotRecipe: hot,
        keyIngredients: ingredients,
        shelfLifeText,
        pumpSlot,
        note,
      })
    }
  } else {
    // Fallback when workbook has 02_全产品主库 without 03_当前在售速查表
    if (!masterList.length) throw Error('「02_全产品主库」未找到有效饮品记录')
    for (const m of masterList) {
      if (m.archived) continue
      const joined = lookupMaterials(m.ingredients)
      const mapped = mapRecipeLifecycleStatus(m.rawStatus || joined.status)
      if (mapped.archived) {
        archivedNames.add(m.itemName.toLowerCase())
        continue
      }
      const ice = m.ice.slice(0, 300)
      const hot = m.hot.slice(0, 300)
      dedup.set(m.itemName.toLowerCase(), {
        category: m.category || '咖啡',
        itemName: m.itemName,
        lifecycleStatus: mapped.status,
        standardRecipe: composeStandardRecipe(ice, hot).slice(0, 600),
        iceRecipe: ice,
        hotRecipe: hot,
        keyIngredients: m.ingredients,
        shelfLifeText: joined.shelf,
        pumpSlot: joined.pump,
        note: m.note,
      })
    }
  }

  archivedSkipped = archivedNames.size
  return {
    format: 'legacy_5tab',
    formatLabel: legacySaleRows && legacyMasterRows ? '5-Tab 配方工作簿（四表联查）' : '旧 5-Tab 配方工作簿',
    records: [...dedup.values()],
    archivedSkipped,
    invalidSkipped,
  }
}

export function loadAndPreviewRecipesXlsx(
  filePath: string,
  storeDb: LocalStoreDb,
): { parsed: ParsedRecipeWorkbook; preview: Omit<Extract<RecipeImportPreview, { cancelled: false }>, 'token'> } {
  const realFile = assertSafeReadOnlyImportPath(filePath, '.xlsx', '配方导入路径')
  const buf = readFileSync(realFile)
  const parsed = parseRecipesXlsxBuffer(buf)

  const existing = storeDb.listRecipes()
  const existingNames = new Set(existing.map((r) => r.itemName.trim().toLowerCase()))
  let toInsert = 0
  let toUpdate = 0
  for (const rec of parsed.records) {
    if (existingNames.has(rec.itemName.trim().toLowerCase())) toUpdate++
    else toInsert++
  }

  return {
    parsed,
    preview: {
      cancelled: false,
      fileName: win32.basename(realFile),
      format: parsed.format,
      formatLabel: parsed.formatLabel,
      totalParsed: parsed.records.length,
      toInsert,
      toUpdate,
      archivedSkipped: parsed.archivedSkipped,
      invalidSkipped: parsed.invalidSkipped,
      sample: parsed.records.slice(0, 10),
    },
  }
}

/**
 * Commit parsed recipes idempotently inside a single SQLite transaction.
 */
export function commitRecipesImport(
  storeDb: LocalStoreDb,
  records: RecipeUpsertInput[],
  strategy: RecipeImportStrategy,
): RecipeImportCommitResult {
  if (strategy !== 'overwrite_existing' && strategy !== 'fill_new') {
    throw Error('导入合并策略无效')
  }
  const existing = storeDb.listRecipes()
  const existingByName = new Map(existing.map((r) => [r.itemName.trim().toLowerCase(), r]))
  const db = storeDb.open()
  const now = new Date().toISOString()

  let inserted = 0
  let updated = 0
  let skipped = 0

  const insertStmt = db.prepare(
    `INSERT INTO recipes_and_shelf_life(category, item_name, spec_json, lifecycle_status, shelf_life_text, pump_slot, note, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(category, item_name) DO UPDATE SET
       spec_json=excluded.spec_json,
       lifecycle_status=excluded.lifecycle_status,
       shelf_life_text=excluded.shelf_life_text,
       pump_slot=excluded.pump_slot,
       note=excluded.note,
       updated_at=excluded.updated_at`,
  )
  const updateByIdStmt = db.prepare(
    `UPDATE recipes_and_shelf_life
     SET category = ?, spec_json = ?, lifecycle_status = ?, shelf_life_text = ?, pump_slot = ?, note = ?, updated_at = ?
     WHERE id = ?`,
  )

  db.exec('BEGIN IMMEDIATE;')
  try {
    for (const rec of records) {
      const nameKey = rec.itemName.trim().toLowerCase()
      if (!nameKey) {
        skipped++
        continue
      }
      const prev = existingByName.get(nameKey)
      const split = splitIceHotRecipe(rec.standardRecipe, rec.iceRecipe, rec.hotRecipe)
      const iceRecipe = split.ice.slice(0, 300)
      const hotRecipe = split.hot.slice(0, 300)
      const standardRecipe = (rec.standardRecipe.trim() || composeStandardRecipe(iceRecipe, hotRecipe)).slice(0, 600)
      const specJson = JSON.stringify({
        standardRecipe,
        iceRecipe,
        hotRecipe,
        keyIngredients: rec.keyIngredients.slice(0, 240),
      })
      if (prev) {
        if (strategy === 'fill_new') {
          skipped++
          continue
        }
        updateByIdStmt.run(
          rec.category.slice(0, 32) || '咖啡',
          specJson,
          rec.lifecycleStatus,
          rec.shelfLifeText.slice(0, 120),
          rec.pumpSlot.slice(0, 64),
          (rec.note ?? '').slice(0, 240),
          now,
          prev.id,
        )
        updated++
      } else {
        insertStmt.run(
          rec.category.slice(0, 32) || '咖啡',
          rec.itemName.trim().slice(0, 80),
          specJson,
          rec.lifecycleStatus,
          rec.shelfLifeText.slice(0, 120),
          rec.pumpSlot.slice(0, 64),
          (rec.note ?? '').slice(0, 240),
          now,
        )
        inserted++
      }
    }
    db.exec('COMMIT;')
  } catch (err) {
    try { db.exec('ROLLBACK;') } catch { /* ignore */ }
    throw err
  }

  return { inserted, updated, skipped }
}
