import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import type { OpsArchiveIssue, OpsArchivePageData } from '../shared/localDb'
import type { Settings } from '../shared/types'
import type { LocalStoreDb } from './localDb'

const ISSUE_DIR_RE = /^(\d{4})(\d{2})(\d{2})_运营事务$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i
const MAX_PAGE_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_PAGE_MAP_BYTES = 512 * 1024

function isInside(root: string, target: string): boolean {
  const diff = relative(root, target)
  return diff === '' || (!diff.startsWith('..' + sep) && diff !== '..' && !isAbsolute(diff))
}

function safeRealOpsRoot(opsBaseDir: string): string | null {
  const root = join(opsBaseDir, 'ops_weekly')
  if (!existsSync(root)) return null
  const st = lstatSync(root)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Error('运营归档目录存在符号链接或非常规目录，已拒绝读取')
  }
  return realpathSync.native(root)
}

function resolveSafeIssueDir(opsBaseDir: string, issueDate: string): { realRoot: string; issueDir: string; relDir: string } {
  if (!ISO_DATE_RE.test(issueDate)) throw Error('运营期数日期格式无效')
  const realRoot = safeRealOpsRoot(opsBaseDir)
  if (!realRoot) throw Error('尚未创建本地运营归档目录')
  const relDir = `${issueDate.replace(/-/g, '')}_运营事务`
  const candidate = join(realRoot, relDir)
  if (!existsSync(candidate)) throw Error('未找到该期运营归档目录')
  const st = lstatSync(candidate)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Error('期数目录为符号链接，已拒绝访问')
  }
  const realIssue = realpathSync.native(candidate)
  if (!isInside(realRoot, realIssue)) {
    throw Error('期数目录路径越界，已拒绝访问')
  }
  return { realRoot, issueDir: realIssue, relDir }
}

/**
 * Free local extraction: parse `page_map.md` into clean structured bullet highlights
 * without requiring any external AI API.
 */
export function extractLocalPageMapSummary(markdown: string): string {
  const lines = markdown
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const highlights: string[] = []
  for (const line of lines) {
    if (/^[-=|:\s]+$/.test(line)) continue
    if (line.startsWith('#')) {
      highlights.push(line.replace(/^#+\s*/, '【') + '】')
      continue
    }
    if (line.startsWith('|')) {
      const cols = line
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean)
      if (cols.length >= 2 && !/^(页码|课件|标题|page)$/i.test(cols[0])) {
        highlights.push(`• ${cols.slice(0, 3).join(' · ')}`)
      }
      continue
    }
    if (/^[-*•]/.test(line) || /上新|下市|配方|陈列|QA|效期|截止|考试/i.test(line)) {
      highlights.push(line.startsWith('•') ? line : `• ${line.replace(/^[-*]\s*/, '')}`)
    }
    if (highlights.length >= 24) break
  }
  return highlights.join('\n')
}

function listSafePageImages(issueDir: string): string[] {
  const rawDir = join(issueDir, 'raw_pages')
  if (!existsSync(rawDir)) return []
  const st = lstatSync(rawDir)
  if (st.isSymbolicLink() || !st.isDirectory()) return []
  const realRaw = realpathSync.native(rawDir)
  if (!isInside(issueDir, realRaw)) return []
  return readdirSync(realRaw)
    .filter((name) => {
      if (!IMAGE_EXT_RE.test(name)) return false
      const full = join(realRaw, name)
      try {
        const fst = lstatSync(full)
        return !fst.isSymbolicLink() && fst.isFile() && isInside(realRaw, realpathSync.native(full))
      } catch {
        return false
      }
    })
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

function buildSnippet(haystack: string, needle: string): string | undefined {
  const lower = haystack.toLowerCase()
  const idx = lower.indexOf(needle.toLowerCase())
  if (idx < 0) return undefined
  const start = Math.max(0, idx - 20)
  const end = Math.min(haystack.length, idx + needle.length + 36)
  return (start > 0 ? '…' : '') + haystack.slice(start, end).replace(/\s+/g, ' ') + (end < haystack.length ? '…' : '')
}

/**
 * Scan local `ops_weekly/` (strictly matching `YYYYMMDD_运营事务` and ignoring `*_旧档_*` backups),
 * sync index metadata into SQLite `ops_weekly_archive`, and apply optional cross-issue full-text search.
 */
export function scanAndSyncOpsArchive(
  opsBaseDir: string,
  storeDb: LocalStoreDb,
  query = '',
): OpsArchiveIssue[] {
  const realRoot = safeRealOpsRoot(opsBaseDir)
  const diskMeta = new Map<string, { pageImages: string[]; hasPageMap: boolean }>()

  if (realRoot) {
    for (const entry of readdirSync(realRoot)) {
      if (entry.includes('_旧档_')) continue
      const m = ISSUE_DIR_RE.exec(entry)
      if (!m) continue
      const issueDate = `${m[1]}-${m[2]}-${m[3]}`
      const full = join(realRoot, entry)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      const realIssue = realpathSync.native(full)
      if (!isInside(realRoot, realIssue)) continue

      const pdfFiles = readdirSync(realIssue)
        .filter((f) => {
          if (!/\.pdf$/i.test(f)) return false
          try {
            const fst = lstatSync(join(realIssue, f))
            return !fst.isSymbolicLink() && fst.isFile()
          } catch {
            return false
          }
        })
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

      const pageImages = listSafePageImages(realIssue)
      const mapPath = join(realIssue, 'page_map.md')
      let hasPageMap = false
      let rawMapText = ''
      if (existsSync(mapPath)) {
        try {
          const mst = lstatSync(mapPath)
          if (!mst.isSymbolicLink() && mst.isFile() && mst.size <= MAX_PAGE_MAP_BYTES) {
            const realMap = realpathSync.native(mapPath)
            if (isInside(realIssue, realMap)) {
              rawMapText = readFileSync(realMap, 'utf8')
              hasPageMap = true
            }
          }
        } catch { /* ignore unreadable page_map */ }
      }

      const defaultSummary = rawMapText ? extractLocalPageMapSummary(rawMapText) : ''
      const searchText = [issueDate, entry, ...pdfFiles, rawMapText].filter(Boolean).join('\n')
      storeDb.upsertOpsArchiveIndex({
        issueDate,
        relDir: entry,
        pdfFiles,
        defaultSummary,
        searchText,
      })
      diskMeta.set(issueDate, { pageImages, hasPageMap })
    }
  }

  const rows = storeDb.listOpsArchiveRows()
  const q = query.trim().toLowerCase()
  const issues: OpsArchiveIssue[] = []
  for (const r of rows) {
    const meta = diskMeta.get(r.issueDate) ?? { pageImages: [], hasPageMap: false }
    const combined = `${r.issueDate}\n${r.summaryText}\n${r.searchText}\n${r.pdfFiles.join(' ')}`
    if (q && !combined.toLowerCase().includes(q)) continue
    issues.push({
      issueDate: r.issueDate,
      relDir: r.relDir,
      pdfFiles: r.pdfFiles,
      pageImages: meta.pageImages,
      hasPageMap: meta.hasPageMap,
      summaryText: r.summaryText,
      searchText: r.searchText,
      updatedAt: r.updatedAt,
      ...(q ? { matchedSnippet: buildSnippet(r.summaryText || r.searchText, q) } : {}),
    })
  }
  return issues
}

export function readOpsArchivePage(
  opsBaseDir: string,
  issueDate: string,
  pageIndex: number,
): OpsArchivePageData {
  const { issueDir } = resolveSafeIssueDir(opsBaseDir, issueDate)
  const images = listSafePageImages(issueDir)
  if (images.length > 0) {
    const safeIdx = Math.max(0, Math.min(images.length - 1, Math.floor(Number(pageIndex) || 0)))
    const fileName = images[safeIdx]
    const rawDir = realpathSync.native(join(issueDir, 'raw_pages'))
    const filePath = join(rawDir, fileName)
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Error('原图文件存在非法符号链接，已拒绝读取')
    }
    const realFile = realpathSync.native(filePath)
    if (!isInside(rawDir, realFile)) {
      throw Error('原图文件路径越界，已拒绝读取')
    }
    if (st.size > MAX_PAGE_IMAGE_BYTES) {
      throw Error('单页原图超过 12MB 体积上限')
    }
    const ext = extname(fileName).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    const buf = readFileSync(realFile)
    return {
      issueDate,
      index: safeIdx,
      total: images.length,
      fileName,
      kind: 'image',
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      sizeBytes: buf.length,
    }
  }

  const pdfs = readdirSync(issueDir)
    .filter((f) => /\.pdf$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  if (pdfs.length > 0) {
    const pdfPath = join(issueDir, pdfs[0])
    const st = lstatSync(pdfPath)
    return {
      issueDate,
      index: 0,
      total: pdfs.length,
      fileName: pdfs[0],
      kind: 'pdf',
      sizeBytes: st.isFile() ? st.size : 0,
    }
  }

  return {
    issueDate,
    index: 0,
    total: 0,
    fileName: '',
    kind: 'empty',
    sizeBytes: 0,
  }
}

/**
 * Optional custom OpenAI-compatible API digest for an issue's `page_map.md` / text metadata.
 * Strictly Fail-Closed when unconfigured; never leaks credentials.
 */
export async function summarizeOpsWithAi(
  opsBaseDir: string,
  issueDate: string,
  settings: Pick<Settings, 'aiBaseUrl' | 'aiModel' | 'aiApiKey' | 'storeName' | 'storeRegionKeywords'>,
): Promise<{ summaryText: string; calendarDraft: string }> {
  const baseUrl = (settings.aiBaseUrl ?? '').trim().replace(/\/+$/, '')
  const model = (settings.aiModel ?? '').trim()
  const apiKey = (settings.aiApiKey ?? '').trim()
  if (!baseUrl || !model || !apiKey) {
    throw Error('尚未配置自定义 OpenAI 兼容 API（可在「系统设置 → 高级与云端扩展」填写，或使用免费本地提取/手工粘贴）')
  }
  const parsedUrl = new URL(baseUrl)
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw Error('AI Base URL 须为无凭据的 HTTPS 地址')
  }
  const { issueDir } = resolveSafeIssueDir(opsBaseDir, issueDate)
  const mapPath = join(issueDir, 'page_map.md')
  let sourceText = ''
  if (existsSync(mapPath)) {
    const st = lstatSync(mapPath)
    if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_PAGE_MAP_BYTES) {
      sourceText = readFileSync(realpathSync.native(mapPath), 'utf8').slice(0, 12000)
    }
  }
  if (!sourceText.trim()) {
    throw Error('当前期数缺少可读 page_map.md 文本，请先采集本期或手工粘贴摘要')
  }

  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25000)
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              '你是门店运营摘要助手。将输入的运营事务目录提炼为两部分，使用 ---CALENDAR--- 分隔：前半部分按【上新】【下市】【配方调整】【陈列与QA】输出要点列表；后半部分输出 Markdown 日历草稿表（| 日期 | 时间 | 标题 | 动作备注 | 原日期 |），排除线上考试与自然消耗。',
          },
          {
            role: 'user',
            content: `期数：${issueDate}\n适用地区：${settings.storeRegionKeywords || '全国'}\n\n${sourceText}`,
          },
        ],
      }),
    })
    if (!res.ok) {
      throw Error(`AI 接口返回异常状态 HTTP ${res.status}`)
    }
    const body = (await res.json()) as {
      choices?: { message?: { content?: string } }[]
    }
    const text = String(body.choices?.[0]?.message?.content ?? '').trim()
    if (!text) throw Error('AI 接口返回空内容')
    const [summaryPart, calendarPart = ''] = text.split(/---CALENDAR---/i)
    return {
      summaryText: summaryPart.trim(),
      calendarDraft: calendarPart.trim(),
    }
  } finally {
    clearTimeout(timer)
  }
}
