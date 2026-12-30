import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { localPath } from '../shared/profile'
import { python } from './runner'
import type { CheckpointStore } from './checkpoints'
import { isCompletedLocked, mapLeapProgress, yesterdayText } from '../shared/checkpoints'
import type {
  CalendarAuthReasonCode,
  CancelResult,
  GsheetsAuthEvent,
  GsheetsAuthStatus,
  GsheetsTestResult,
  LeapInventoryRequest,
  LeapInventorySummary,
  LeapModule,
  LeapProgressEvent,
  LeapSyncMode,
  LossStatus,
  LossStatusRequest,
  OpsArchiveResult,
  OpsInspectResult,
  Settings,
  StartResult,
  SubmitResult,
} from '../shared/types'

const BASE_ARGS = ['-B', '-I', '-X', 'utf8', '-u'] as const
const ALL_MODULES: readonly LeapModule[] = ['inventory', 'order', 'arrival', 'thaw']
const REFRESH_SCRIPTS = [
  'refresh_snapshots.py',
  'snapshot_refresh.py',
  'refresh_snapshot.py',
] as const
const AUTH_URL_PATH = '/o/oauth2/v2/auth'

export type EngineChild = {
  pid?: number
  spawnfile?: string
  stdin: (NodeJS.WritableStream & { flush?: () => void; destroyed?: boolean; writableEnded?: boolean }) | null
  stdout: (NodeJS.ReadableStream & { setEncoding?: (encoding: BufferEncoding) => unknown }) | null
  stderr: (NodeJS.ReadableStream & { setEncoding?: (encoding: BufferEncoding) => unknown }) | null
  kill: (signal?: NodeJS.Signals | number) => boolean
  once: (event: string, listener: (...args: any[]) => void) => unknown
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => EngineChild

export type BackendOptions = {
  root: string
  userDir: string
  checkpoints?: CheckpointStore
  getSettings: () => Settings
  getProfileId?: () => string
  getAuditDir?: () => string
  getStorageMode?: () => import('../shared/types').StorageMode
  getLocalDbPath?: () => string | undefined
  resolvePython?: (config: string) => Promise<string | undefined>
  onLeapProgress?: (event: LeapProgressEvent) => void
  onOpsProgress?: (event: import('../shared/types').OpsProgress) => void
  opsDirectory?: () => string
  onAuthEvent?: (event: GsheetsAuthEvent) => void
  openExternal?: (url: string) => unknown
  spawnImpl?: SpawnFn
  terminate?: (child: EngineChild) => void
  leapTimeoutMs?: number
  loginTimeoutMs?: number
  simpleTimeoutMs?: number
}

type NormalizedLeap = {
  mode: LeapSyncMode
  date?: string
  modules: LeapModule[]
  resume?: boolean
  force?: boolean
  discardCheckpoint?: boolean
  skipConflictKeys?: string[]
}

type NormalizedLoss = {
  date?: string
  lastExitCode?: number
  checkCloud: boolean
}

type LoginSession = {
  authUrl?: string
  release?: () => void
  child: EngineChild
  buffer: string
  doneSent: boolean
  cancelled: boolean
  timedOut: boolean
  closed: boolean
  timer?: NodeJS.Timeout
}

function engineEnv() {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function settingString(settings: Partial<Settings> | Record<string, unknown>, key: keyof Settings): string {
  const value = (settings as Record<string, unknown>)[key]
  return typeof value === 'string' ? value.trim() : ''
}

function validDateText(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(value + 'T00:00:00Z')
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export function normalizeLeapRequest(input: unknown): NormalizedLeap {
  if (!isObject(input)) throw Error('同步参数无效')
  const mode = input.mode === undefined ? 'dry-run' : input.mode
  if (mode !== 'dry-run' && mode !== 'apply') throw Error('同步模式无效')
  let date: string | undefined
  if (input.date !== undefined && input.date !== null && input.date !== '') {
    if (typeof input.date !== 'string' || !validDateText(input.date.trim())) throw Error('日期格式无效')
    date = input.date.trim()
  }
  const rawModules = input.modules
  let modules: LeapModule[] = []
  if (rawModules === undefined || rawModules === null || rawModules === '') {
    modules = [...ALL_MODULES]
  } else if (typeof rawModules === 'string') {
    const parts = rawModules.split(',').map((x) => x.trim()).filter(Boolean)
    if (!parts.length) throw Error('同步模块无效')
    for (const part of parts) {
      if (!ALL_MODULES.includes(part as LeapModule)) throw Error('同步模块无效')
      if (!modules.includes(part as LeapModule)) modules.push(part as LeapModule)
    }
  } else if (Array.isArray(rawModules)) {
    if (!rawModules.length) throw Error('同步模块无效')
    for (const item of rawModules) {
      if (typeof item !== 'string' || !ALL_MODULES.includes(item.trim() as LeapModule))
        throw Error('同步模块无效')
      const module = item.trim() as LeapModule
      if (!modules.includes(module)) modules.push(module)
    }
  } else {
    throw Error('同步模块无效')
  }
  const flag = (value: unknown, label: string) => {
    if (value === undefined) return undefined
    if (typeof value !== 'boolean') throw Error(label + '参数无效')
    return value
  }
  let skipConflictKeys: string[] | undefined
  if (input.skipConflictKeys !== undefined) {
    if (!Array.isArray(input.skipConflictKeys) || input.skipConflictKeys.length > 50)
      throw Error('冲突隔离键参数无效')
    skipConflictKeys = []
    for (const rawKey of input.skipConflictKeys) {
      if (typeof rawKey !== 'string') throw Error('冲突隔离键参数无效')
      const cleaned = rawKey.trim()
      if (!cleaned || cleaned.length > 160 || /[\x00-\x1f\x7f]/.test(cleaned))
        throw Error('冲突隔离键参数无效')
      if (!skipConflictKeys.includes(cleaned)) skipConflictKeys.push(cleaned)
    }
  }
  return {
    mode, date, modules,
    resume: flag(input.resume, '续跑'),
    force: flag(input.force, '强制重核'),
    discardCheckpoint: flag(input.discardCheckpoint, '丢弃断点'),
    ...(skipConflictKeys ? { skipConflictKeys } : {}),
  }
}

export function normalizeLossRequest(input: unknown): NormalizedLoss {
  if (input === undefined || input === null) return { checkCloud: false }
  if (!isObject(input)) throw Error('状态检测参数无效')
  let date: string | undefined
  if (input.date !== undefined && input.date !== null && input.date !== '') {
    if (typeof input.date !== 'string' || !validDateText(input.date.trim())) throw Error('日期格式无效')
    date = input.date.trim()
  }
  let lastExitCode: number | undefined
  if (input.lastExitCode !== undefined && input.lastExitCode !== null) {
    if (typeof input.lastExitCode !== 'number' || !Number.isInteger(input.lastExitCode))
      throw Error('退出码无效')
    lastExitCode = input.lastExitCode
  }
  let checkCloud = false
  if (input.checkCloud !== undefined) {
    if (typeof input.checkCloud !== 'boolean') throw Error('云端检查参数无效')
    checkCloud = input.checkCloud
  }
  return { date, lastExitCode, checkCloud }
}

export function resolveAuditRoot(dataWorkDir: unknown): string {
  const base = typeof dataWorkDir === 'string' ? dataWorkDir.trim() : ''
  if (!base) return ''
  if (/[\\/]compass_audit[\\/]?$/i.test(base)) return base
  const candidate = join(base, 'compass_audit')
  try {
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate
  } catch {
    /* fall through to direct audit-root detection */
  }
  try {
    if (existsSync(base) && statSync(base).isDirectory()) {
      const direct = ['A.json', 'B.json', 'C.json', '损耗指标.json'].some((name) =>
        existsSync(join(base, name)),
      )
      const dated = readdirSync(base, { withFileTypes: true }).some(
        (entry) => entry.isDirectory() && /^yinzhou_/i.test(entry.name),
      )
      if (direct || dated) return base
    }
  } catch {
    /* keep the conventional candidate path */
  }
  return candidate
}

export function findSnapshotRefreshScript(dataWorkDir: unknown): string | undefined {
  const base = typeof dataWorkDir === 'string' ? dataWorkDir.trim() : ''
  if (!localPath(base)) return undefined
  for (const name of REFRESH_SCRIPTS) {
    const file = join(base, name)
    try {
      const stat = lstatSync(file)
      if (stat.isFile() && stat.nlink === 1 && !lstatSync(base).isSymbolicLink())
        return file
    } catch { /* try the next exact name */ }
  }
  return undefined
}

export function buildLeapInventoryArgs(
  _pythonExe: string,
  root: string,
  settings: Partial<Settings> | Record<string, unknown>,
  request: unknown,
  userDir: string,
  options: {
    profileId?: string
    auditDir?: string
    autoBootstrap?: boolean
    storageMode?: import('../shared/types').StorageMode
    localDbPath?: string
  } = {},
): string[] {
  const normalized = normalizeLeapRequest(request)
  const args: string[] = [
    ...BASE_ARGS,
    join(root, 'leap_inventory_engine.py'),
    normalized.mode === 'apply' ? '--apply' : '--dry-run',
  ]
  if (normalized.date) args.push('--date', normalized.date)
  args.push('--modules', normalized.modules.join(','))
  const optional = (flag: string, key: keyof Settings) => {
    const value = settingString(settings, key)
    if (value) args.push(flag, value)
  }
  optional('--store-name', 'storeName')
  if (options.storageMode === 'local_only' && options.localDbPath) {
    args.push('--storage-mode', 'local_only', '--local-db', options.localDbPath)
  } else {
    optional('--inventory-sheet-id', 'inventorySheetId')
    optional('--recipe-sheet-id', 'recipeSheetId')
    optional('--loss-sheet-id', 'lossSheetId')
  }
  args.push('--audit-dir', options.auditDir || join(userDir || '.', 'leap_audit'))
  args.push('--profile-id', options.profileId || 'default')
  if (options.autoBootstrap !== false) args.push('--auto-bootstrap')
  for (const key of normalized.skipConflictKeys ?? []) {
    args.push('--skip-conflict-key', key)
  }
  optional('--gsheets-bin', 'gsheetsBinPath')
  if (normalized.mode === 'apply' && options.storageMode !== 'local_only') {
    const script = findSnapshotRefreshScript(settings.scriptDir)
    if (script) {
      // A single absolute script argument is passed without a shell.  The
      // Python engine recognises an existing .py path and prepends its own
      // interpreter, preserving spaces and non-ASCII path segments safely.
      args.push('--snapshot-refresh-cmd', script, '--script-root', settingString(settings, 'scriptDir'))
    }
  }
  return args
}

export function buildLossStatusArgs(
  root: string,
  settings: Partial<Settings> | Record<string, unknown>,
  request: unknown,
): string[] {
  const normalized = normalizeLossRequest(request)
  // Older settings predate dataWorkDir; fall back to scriptDir (for example
  // F:\Luckin -> F:\Luckin\compass_audit) instead of probing an empty root.
  const auditWorkDir =
    settingString(settings, 'dataWorkDir') || settingString(settings, 'scriptDir')
  const args: string[] = [
    ...BASE_ARGS,
    join(root, 'loss_status_reader.py'),
    '--audit-root',
    resolveAuditRoot(auditWorkDir),
  ]
  if (normalized.date) args.push('--date', normalized.date)
  if (normalized.lastExitCode !== undefined) args.push('--last-exit-code', String(normalized.lastExitCode))
  const lossSheetId = settingString(settings, 'lossSheetId')
  // Cloud probing is only meaningful when the portable store profile has a
  // loss ledger ID; otherwise stay local and let the panel explain the gap.
  if (normalized.checkCloud && lossSheetId) args.push('--check-cloud')
  const optional = (flag: string, key: keyof Settings) => {
    const value = settingString(settings, key)
    if (value) args.push(flag, value)
  }
  if (lossSheetId) args.push('--loss-sheet-id', lossSheetId)
  optional('--gsheets-bin', 'gsheetsBinPath')
  return args
}

export function buildGsheetsAuthArgs(
  root: string,
  settings: Partial<Settings> | Record<string, unknown>,
  action: 'status' | 'login' | 'test-sheets',
): string[] {
  const args: string[] = [...BASE_ARGS, join(root, 'gsheets_auth.py'), '--action', action]
  const gsheets = settingString(settings, 'gsheetsBinPath')
  if (gsheets) args.push('--gsheets-bin', gsheets)
  if (action === 'test-sheets') {
    args.push('--inventory-sheet-id', settingString(settings, 'inventorySheetId'))
    args.push('--loss-sheet-id', settingString(settings, 'lossSheetId'))
  }
  return args
}

export function isOfficialAuthUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      url.hostname === 'accounts.google.com' &&
      !url.username && !url.password && !url.port && !url.hash &&
      url.pathname === AUTH_URL_PATH &&
      url.searchParams.getAll('redirect_uri').length === 1 &&
      !!normalizeCallbackInput(url.searchParams.get('redirect_uri')) &&
      /^https?:\/\//i.test(url.searchParams.get('redirect_uri')!) &&
      url.search.length > 1
    )
  } catch {
    return false
  }
}

export function normalizeCallbackInput(input: unknown): string {
  if (typeof input !== 'string') throw Error('授权回调无效')
  const text = input.trim()
  if (!text || text.length > 8192 || /[\x00-\x1f\x7f]/.test(text)) throw Error('授权回调无效')
  if (/^https?:\/\//i.test(text)) {
    let parsed: URL
    try {
      parsed = new URL(text)
    } catch {
      throw Error('授权回调无效')
    }
    if (parsed.username || parsed.password || parsed.hash || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname))
      throw Error('仅接受本机回调地址')
    return text
  }
  if (!/^[\w./~+=-]+$/.test(text)) throw Error('授权回调无效')
  return text
}

export function defaultTerminateProcess(child: EngineChild): void {
  if (!child) return
  if (process.platform === 'win32') {
    // Real ChildProcess instances expose spawnfile. This avoids running a real
    // taskkill against fake processes in unit tests.
    if (child.pid && typeof child.spawnfile === 'string') {
      try {
        spawnSync(join(process.env.SystemRoot || 'C:\\Windows','System32','taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 4000,
        })
      } catch {
        /* fall back to ChildProcess.kill */
      }
    }
  } else if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      /* fall back to ChildProcess.kill */
    }
  }
  try {
    child.kill()
  } catch {
    /* process already exited */
  }
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const first = text.indexOf('{'), last = text.lastIndexOf('}')
  if (first < 0 || last < first) return null
  try {
    const parsed = JSON.parse(text.slice(first,last+1))
    return isObject(parsed) ? parsed : null
  } catch { return null }
}

export function summarizeStderr(stderr: string, maxLen = 600): string {
  const lines = stderr
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  let summary = lines.length ? lines[lines.length - 1] : ''
  if (summary.startsWith('{') && summary.endsWith('}')) {
    try {
      const parsed = JSON.parse(summary)
      if (isObject(parsed)) {
        for (const key of ['step', 'message', 'detail', 'reason', 'error']) {
          const val = parsed[key]
          if (typeof val === 'string' && val.trim()) {
            summary = val.trim()
            break
          }
        }
      }
    } catch {
      /* keep raw line for fallback redaction */
    }
  }
  summary = summary
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/(["'](?:[\w-]*token|code|password|client_secret|authorization|cookie|api_key|state)["']\s*:\s*)["'][^"'\r\n]*["']/gi,'$1[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(?:^|[?&\s"'])(?:code|state|client_id|scope|redirect_uri|api[_-]?key|[\w-]*token|client_secret|password|cookie|authorization)["']?\s*[:=]\s*["']?[^\s,;&\r\n]*/gi,' [redacted]')
    .replace(/(?:ya29\.|1\/\/|eyJ)[\w./+=-]+/g,'[redacted]')
    .replace(
      /((?:access|refresh|id|auth|api)?[_-]?token|client[_-]?secret|authorization|cookie|password|secret)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[redacted]',
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/[A-Za-z0-9_-]{26,}/g, '[redacted-id]')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^"'<>]*/g, '[redacted-path]')
    .replace(/\/(?:Users|home)\/[^\s"'<>]+/g, '[redacted-path]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!summary) summary = '无 stderr 输出'
  return summary.length > maxLen ? summary.slice(0, Math.max(1, maxLen - 3)) + '...' : summary
}

function sanitizeConflictKey(value: string): string {
  const cleaned = value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(?:ya29\.|1\/\/|eyJ)[\w./+=-]+/g, '[redacted]')
    .replace(
      /((?:access|refresh|id|auth|api)?[_-]?token|client[_-]?secret|authorization|cookie|password|secret)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[redacted]',
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^"'<>]*/g, '[redacted-path]')
    .replace(/\/(?:Users|home)\/[^\s"'<>]+/g, '[redacted-path]')
    .trim()
  return cleaned.length > 160 ? cleaned.slice(0, 160) : cleaned
}

export function resolveCalendarOauthPath(
  configuredPath: string | undefined,
): { path?: string; errorCode?: CalendarAuthReasonCode } {
  const raw = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  if (!raw) return {}
  if (!localPath(raw) || !/\.json$/i.test(win32.basename(raw))) {
    return { errorCode: 'token_invalid' }
  }
  try {
    if (!existsSync(raw)) return { errorCode: 'token_invalid' }
    const stat = lstatSync(raw)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) {
      return { errorCode: 'token_invalid' }
    }
    const real = realpathSync.native(raw)
    const realParent = realpathSync.native(win32.dirname(raw))
    if (win32.join(realParent, win32.basename(raw)).toLowerCase() !== real.toLowerCase()) {
      return { errorCode: 'token_invalid' }
    }
    return { path: real }
  } catch {
    return { errorCode: 'token_invalid' }
  }
}

export function inspectOpsWeeklyDir(baseDir: string, date: string): OpsInspectResult {
  if (typeof date !== 'string' || !validDateText(date)) throw Error('采集日期无效')
  const stamp = date.replaceAll('-', '')
  const empty: OpsInspectResult = {
    date,
    status: 'empty',
    pdfCount: 0,
    pdfNames: [],
    examPdfNames: [],
    totalBytes: 0,
    pages: 0,
    hasPageMap: false,
    hasRawPages: false,
    missingItems: [],
    otherFileCount: 0,
    files: [],
  }
  let realBase = baseDir
  try {
    if (existsSync(baseDir)) realBase = realpathSync.native(baseDir)
  } catch {
    return { ...empty, status: 'conflict', missingItems: ['目录无法读取或权限不足'] }
  }
  const parent = join(realBase, 'ops_weekly')
  const root = join(parent, stamp + '_运营事务')
  if (!existsSync(root)) return empty
  let rootStat
  try {
    const parentStat = lstatSync(parent)
    if (parentStat.isSymbolicLink() || realpathSync.native(parent).toLowerCase() !== parent.toLowerCase()) {
      return { ...empty, status: 'conflict', missingItems: ['运营归档目录不可重定向'] }
    }
    rootStat = lstatSync(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || realpathSync.native(root).toLowerCase() !== root.toLowerCase()) {
      return { ...empty, status: 'conflict', missingItems: ['目录符号链接或非常规目录'] }
    }
  } catch {
    return { ...empty, status: 'conflict', missingItems: ['目录无法读取或权限不足'] }
  }
  const entries = readdirSync(root, { withFileTypes: true })
  if (!entries.length) return empty
  const collectionRe = new RegExp('^' + stamp + '_运营事务高清合集(?:_part[1-9]\\d*)?\\.pdf$')
  const examRe = /答卷|考试|试卷/
  const pdfNames: string[] = []
  const examPdfNames: string[] = []
  let totalBytes = 0
  let hasPageMap = false
  let hasRawPages = false
  let pages = 0
  let otherFileCount = 0

  for (const entry of entries) {
    const name = entry.name
    const full = join(root, name)
    let st
    try {
      st = lstatSync(full)
    } catch {
      otherFileCount++
      continue
    }
    if (st.isSymbolicLink()) {
      otherFileCount++
      continue
    }
    if (name === 'page_map.md' && st.isFile()) {
      hasPageMap = true
      if (st.size <= 512 * 1024) {
        try {
          const text = readFileSync(full, 'utf8')
          pages = text.split(/\r?\n/).filter((line) => /^\|\s*\d+\s*\|/.test(line.trim())).length
        } catch {
          pages = 0
        }
      }
      continue
    }
    if (name === 'raw_pages' && st.isDirectory()) {
      hasRawPages = true
      continue
    }
    if (st.isFile() && collectionRe.test(name)) {
      pdfNames.push(name)
      totalBytes += st.size
      continue
    }
    if (st.isFile() && /\.pdf$/i.test(name) && examRe.test(name)) {
      examPdfNames.push(name)
      totalBytes += st.size
      continue
    }
    otherFileCount++
  }

  pdfNames.sort()
  examPdfNames.sort()
  const missingItems: string[] = []
  if (!pdfNames.length) missingItems.push('缺少本期合集 PDF')
  if (!hasPageMap) missingItems.push('缺少 page_map.md')
  if (!hasRawPages) missingItems.push('缺少 raw_pages 目录')

  const status = missingItems.length === 0 ? 'ready' : 'conflict'
  const files = [...pdfNames, ...examPdfNames]
  return {
    date,
    status,
    pdfCount: pdfNames.length,
    pdfNames,
    examPdfNames,
    totalBytes,
    pages,
    hasPageMap,
    hasRawPages,
    missingItems,
    otherFileCount,
    files,
  }
}

export function isOpsWeeklyDirComplete(baseDir: string, date: string): boolean {
  if (typeof date !== 'string' || !validDateText(date)) return false
  const stamp = date.replaceAll('-', '')
  const targetName = stamp + '_运营事务'
  if (!/^\d{8}_运营事务$/.test(targetName)) return false
  const parent = join(baseDir, 'ops_weekly')
  try {
    if (!existsSync(parent)) return false
    const match = readdirSync(parent, { withFileTypes: true }).find(
      (entry) => /^\d{8}_运营事务$/.test(entry.name) && entry.name === targetName,
    )
    if (!match || !match.isDirectory()) return false
    return inspectOpsWeeklyDir(baseDir, date).status === 'ready'
  } catch {
    return false
  }
}

function engineFailure(prefix: string, code: number | null, stderr: string): Error {
  return Error(`${prefix}（exitCode=${code === null ? 'null' : code}）：${summarizeStderr(stderr)}`)
}

function masked(value: unknown) {
  return typeof value === 'string' && /^.\*{3}[^@\s]?@[\w.-]+\.[a-z]+$/i.test(value) ? value : null
}

// Prevent raw engine metadata, filesystem locations and secrets crossing IPC.
export function publicResult(data: Record<string, unknown>): Record<string, unknown> {
  const clean = (value: unknown, depth: number, inMappingConflicts = false): unknown => {
    if (depth > 8) return null
    if (typeof value === 'string') return value ? summarizeStderr(value) : ''
    if (Array.isArray(value)) return value.map(item => clean(item, depth+1, inMappingConflicts))
    if (!isObject(value)) return value
    return Object.fromEntries(Object.entries(value).flatMap(([k,v]) => {
      if (k === 'masked_email') return [[k,masked(v)]]
      if (k === 'binary_path' || k === 'audit_report_path') return [[k,null]]
      if (inMappingConflicts && k === 'conflict_key' && typeof v === 'string') {
        return [[k, sanitizeConflictKey(v)]]
      }
      if (/token|secret|password|cookie|authorization|path|email|sheet_?id|first_row|title|store|^url$|^code$|^state$|^__proto__$/i.test(k)) return []
      return [[k, clean(v, depth+1, k === 'mapping_conflicts')]]
    }))
  }
  return clean(data, 0) as Record<string, unknown>
}

type Job = { child?: EngineChild; cancelled: boolean }

export class BackendHost {
  private readonly spawnImpl: SpawnFn
  private readonly terminate: (child: EngineChild) => void
  private readonly resolvePython: (config: string) => Promise<string | undefined>
  private leap?: Job
  private startingLogin?: Job
  private disposed = false
  private login?: LoginSession
  private weekly?: { child?: EngineChild; cancelled: boolean }
  private calendarWrite = false
  private children = new Map<EngineChild, (reason: string) => void>()
  private leapCtx?: { date: string }
  private suspendReason = ''

  constructor(private readonly options: BackendOptions) {
    this.spawnImpl = options.spawnImpl ?? (spawn as unknown as SpawnFn)
    this.terminate = options.terminate ?? defaultTerminateProcess
    this.resolvePython = options.resolvePython ?? python
  }

  get busy() {
    return !!(this.leap || this.login || this.weekly || this.calendarWrite || this.startingLogin || this.children.size)
  }

  private async pythonFor(settings: Settings): Promise<string> {
    const exe = await this.resolvePython(settings.python)
    if (this.disposed) throw Error('引擎已关闭')
    if (!exe) throw Error('Python 3 不可用，请在系统设置指定路径')
    return exe
  }

  private emitLeap(event: LeapProgressEvent) {
    try {
      this.options.onLeapProgress?.(event)
    } catch {
      /* renderer listener failures must not break the child reader */
    }
  }

  private emitAuth(event: GsheetsAuthEvent) {
    try {
      this.options.onAuthEvent?.(event)
    } catch {
      /* renderer listener failures must not break the child reader */
    }
  }

  private consumeProgressLine(line: string) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    try {
      const message = JSON.parse(trimmed)
      if (
        isObject(message) &&
        message.type === 'progress' &&
        typeof message.percent === 'number' &&
        Number.isFinite(message.percent) &&
        typeof message.step === 'string'
      ) {
        this.emitLeap({
          type: 'progress',
          percent: Math.max(0, Math.min(99, message.percent)),
          step: summarizeStderr(message.step),
          detail: typeof message.detail === 'string' && message.detail ? summarizeStderr(message.detail) : '',
        })
        if (this.leapCtx && this.options.checkpoints && message.percent > 0) {
          const detail = typeof message.detail === 'string' ? message.detail : ''
          const mapped = mapLeapProgress(message.percent, message.step, detail)
          this.options.checkpoints.advance('daily_inventory', this.leapCtx.date, mapped.nodeId,
            summarizeStderr(message.step), mapped.progress)
        }
      }
    } catch {
      /* ignore malformed diagnostic noise on stderr */
    }
  }

  private runJson(
    exe: string, args: string[], timeoutMs: number, acceptNonZeroJson = false,
    ops?: { input?: string; weekly?: Job; leap?: Job; env?: Record<string, string> },
  ): Promise<{ code: number | null; data: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      let child: EngineChild
      try {
        child = this.spawnImpl(exe, args, {
          windowsHide: true, stdio: ['pipe','pipe','pipe'], env: { ...engineEnv(), ...(ops?.env ?? {}) },
          detached: process.platform !== 'win32',
        })
      } catch {
        return reject(Error('无法启动引擎'))
      }
      let output = '', stderr = '', buffer = ''
      const job = ops?.weekly || ops?.leap
      if (job) job.child = child
      const progress = (line: string) => {
        if (ops?.leap) this.consumeProgressLine(line)
        if (!ops?.weekly) return
        const e = parseJsonObject(line)
        if (e?.type === 'progress' && typeof e.percent === 'number' && typeof e.step === 'string')
          this.options.onOpsProgress?.({ percent: e.percent, step: summarizeStderr(e.step) })
      }
      const stdout = (chunk: string | Buffer) => {
        output += chunk
        if (output.length > 16 * 1024 * 1024) abort('引擎响应过大')
      }
      const diagnostic = (chunk: string | Buffer) => {
        stderr = (stderr + chunk).slice(-8192)
        if (!job) return
        const lines = (buffer + chunk).split(/\r?\n/)
        buffer = (lines.pop() || '').slice(-8192)
        for (const line of lines) progress(line)
      }
      const timer = setTimeout(() => abort('引擎执行超时'), Math.max(1,timeoutMs))
      const cleanup = () => {
        if (!this.children.delete(child)) return false
        clearTimeout(timer)
        child.stdout?.removeListener('data', stdout)
        child.stderr?.removeListener('data', diagnostic)
        return true
      }
      const abort = (reason: string) => {
        if (!cleanup()) return
        this.terminate(child)
        reject(Error(reason))
      }
      this.children.set(child, abort)
      child.stdout?.setEncoding?.('utf8')
      child.stderr?.setEncoding?.('utf8')
      child.stdout?.on('data',stdout)
      child.stderr?.on('data',diagnostic)
      child.once('error', () => abort('无法启动引擎'))
      child.once('close', (code: number | null) => {
        if (!cleanup()) return
        if (buffer) progress(buffer)
        const data = parseJsonObject(output)
        if (!data) return reject(engineFailure('引擎响应无效',code,stderr))
        if (code === null || (code !== 0 && (!acceptNonZeroJson || data.ok === true)))
          return reject(engineFailure('引擎执行失败',code,stderr))
        resolve({code,data})
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(ops?.input ?? '')
    })
  }

  opsFolder(date: string) {
    if (typeof date !== 'string' || !validDateText(date)) throw Error('采集日期无效')
    return join(this.options.opsDirectory?.() || this.options.userDir, 'ops_weekly', date.replaceAll('-', '') + '_运营事务')
  }

  opsWeeklyInspect(date: unknown): OpsInspectResult {
    if (typeof date !== 'string' || !validDateText(date)) throw Error('采集日期无效')
    const baseDir = this.options.opsDirectory?.() || this.options.userDir
    return inspectOpsWeeklyDir(baseDir, date)
  }

  async opsWeeklyArchive(date: unknown): Promise<OpsArchiveResult> {
    if (typeof date !== 'string' || !validDateText(date)) throw Error('采集日期无效')
    if (this.weekly) throw Error('正在采集或归档，请勿重复操作')
    const job = this.weekly = { cancelled: false }
    const s = this.options.getSettings()
    try {
      const exe = await this.pythonFor(s)
      if (job.cancelled) throw Error('已取消归档')
      const args = [
        ...BASE_ARGS,
        join(this.options.root, 'ops_weekly_collector.py'),
        '--archive-only',
        '--work-dir', this.options.opsDirectory?.() || this.options.userDir,
        '--date', date.replaceAll('-', ''),
        '--drive-folder=' + s.opsDriveFolderPath,
      ]
      const { data } = await this.runJson(exe, args, 300000, false, { weekly: job })
      return {
        status: 'ok',
        archived: data.archived === true,
        archivedFiles: Array.isArray(data.archived_files)
          ? data.archived_files.filter((x): x is string => typeof x === 'string')
          : [],
        ...(typeof data.warning === 'string' && data.warning ? { warning: summarizeStderr(data.warning) } : {}),
      }
    } finally {
      this.weekly = undefined
    }
  }

  async opsWeeklyCollect(input: unknown) {
    if (!isObject(input) || typeof input.date !== 'string' || !validDateText(input.date) ||
        typeof input.upload !== 'boolean' || !Array.isArray(input.extra) || input.extra.length > 200 ||
        input.extra.some(id => typeof id !== 'string' || !/^[a-f0-9]{20}$/.test(id)) ||
        (input.replaceExisting !== undefined && typeof input.replaceExisting !== 'boolean')) throw Error('采集参数无效')
    if (this.weekly) throw Error('正在采集，请勿重复操作')
    const job = this.weekly = { cancelled: false }
    const s = this.options.getSettings()
    try {
      const exe = await this.pythonFor(s)
      if (job.cancelled) throw Error('已取消采集')
      const args = [...BASE_ARGS, join(this.options.root, 'ops_weekly_collector.py'),
        '--work-dir', this.options.opsDirectory?.() || this.options.userDir,
        '--date', input.date.replaceAll('-', ''), '--region-keywords=' + s.storeRegionKeywords,
        '--store-type', s.storeType, '--drive-folder=' + s.opsDriveFolderPath,
        '--selected-extra-docs', JSON.stringify(input.extra)]
      if (!s.hasFreshFruit) args.push('--no-has-fresh-fruit')
      if (!s.hasSyrupMachine) args.push('--no-has-syrup-machine')
      if (input.upload) args.push('--upload-drive')
      if (input.replaceExisting === true) args.push('--replace-existing')
      if (s.gsheetsBinPath) args.push('--gsheets-bin', s.gsheetsBinPath)
      return (await this.runJson(exe, args, 3600000, false, { weekly: job })).data
    } finally {
      this.weekly = undefined
    }
  }

  opsWeeklyCancel() {
    if (!this.weekly) return
    this.weekly.cancelled = true
    if (this.weekly.child) this.children.get(this.weekly.child)?.('已取消采集')
  }

  async opsCalendar(action: 'parse' | 'export-ics' | 'sync-google' | 'calendar-status', input?: unknown, target?: string) {
    const s = this.options.getSettings()
    const sync = action === 'sync-google'
    const writing = sync || action === 'export-ics'
    if (sync && (!target?.trim() || target !== s.opsCalendarName || /^primary$/i.test(target)))
      throw Error('目标子日历已变更，请重新确认')
    if (writing && (!Array.isArray(input) || input.length > 200 || !input.length ||
        input.some(row => !isObject(row) || row.selected !== true || row.blocked !== false))) throw Error('请先质检并勾选草稿')
    if (action === 'parse' && typeof input !== 'string') throw Error('请输入日历草稿')
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    if (text && Buffer.byteLength(text) > 900000) throw Error('草稿过长')
    if (writing && this.calendarWrite) throw Error('日历正在落盘')
    const needsAuth = action === 'calendar-status' || sync
    const oauth = needsAuth ? resolveCalendarOauthPath(s.opsCalendarOauthPath) : {}
    if (needsAuth && oauth.errorCode) {
      return { status: 'auth_required', reason_code: oauth.errorCode }
    }
    if (writing) this.calendarWrite = true
    try {
      const exe = await this.pythonFor(s)
      const args = [...BASE_ARGS, join(this.options.root, 'ops_calendar_engine.py'),
        '--action', action, '--calendar-name=' + s.opsCalendarName]
      if (action === 'export-ics') args.push('--output', join(this.options.opsDirectory?.() ||
        this.options.userDir, 'ops_weekly', '运营事务-' + Date.now() + '.ics'))
      return (await this.runJson(exe, args, sync ? 300000 : 45000, false, {
        input: text,
        env: oauth.path ? { HERMES_CALENDAR_OAUTH: oauth.path } : undefined,
      })).data
    } finally {
      if (writing) this.calendarWrite = false
    }
  }

  async leapInventoryRun(input: unknown): Promise<LeapInventorySummary> {
    const request = normalizeLeapRequest(input)
    if (this.leap) throw Error('正在执行库存同步，请勿重复提交')
    const cp = this.options.checkpoints
    const targetDate = request.date ?? yesterdayText()
    const tracked = !!cp && request.mode === 'apply'
    if (cp) {
      if (request.discardCheckpoint) cp.discard('daily_inventory', targetDate)
      else if (tracked && !request.force &&
        isCompletedLocked(cp.get('daily_inventory', targetDate), request.modules))
        throw Error('该日期已完成入库，如需重核请先解锁强制重核')
    }
    const job: Job = { cancelled: false }
    this.leap = job
    this.suspendReason = ''
    let started = false
    try {
      const s = this.options.getSettings()
      const exe = await this.pythonFor(s)
      if (job.cancelled) throw Error('库存同步已取消')
      const args = buildLeapInventoryArgs(exe, this.options.root, s, request, this.options.userDir, {
        profileId: this.options.getProfileId?.() || 'default',
        auditDir: this.options.getAuditDir?.(),
        storageMode: this.options.getStorageMode?.(),
        localDbPath: this.options.getLocalDbPath?.(),
      })
      if (cp) {
        args.push('--checkpoint-cache', cp.cachePath('daily_inventory', targetDate))
        if (request.force || request.discardCheckpoint) args.push('--discard-cache')
      }
      if (tracked) {
        cp!.startRun('daily_inventory', targetDate, { modules: request.modules, resume: !!request.resume })
        started = true
        this.leapCtx = { date: targetDate }
      }
      const {data, code} = await this.runJson(exe, args, this.options.leapTimeoutMs ?? 3600000, true, { leap: job })
      if (code !== 0 && !data.error) throw Error('库存同步引擎异常退出')
      if (data.error && typeof data.error !== 'string') throw Error('库存同步异常')
      const noDocs = data.no_documents === true
      if (!data.error && !noDocs && (data.mode !== request.mode || !isObject(data.counts) ||
        !Object.values(data.counts).length || Object.values(data.counts).some(v => !isObject(v) ||
          !Number.isSafeInteger(v.rows) || Number(v.rows)<0) ||
        !Array.isArray(data.pending_new_skus) || typeof data.date !== 'string' || !validDateText(data.date) ||
        (request.date && data.date !== request.date) || (request.mode === 'apply' &&
        (data.committed !== true || !isObject(data.snapshot_refresh) || data.snapshot_refresh.verified !== true))))
        throw Error('库存同步响应不完整，请核对流水及双快照')
      if (started) {
        if (data.error) cp!.interrupt('daily_inventory', targetDate, summarizeStderr(String(data.error)))
        else if (noDocs) cp!.reset('daily_inventory', targetDate)
        else cp!.complete('daily_inventory', targetDate, { modules: request.modules })
        started = false
      }
      return publicResult(data) as LeapInventorySummary
    } catch (e) {
      if (started) {
        const text = this.suspendReason || summarizeStderr(e instanceof Error ? e.message : '库存同步中断')
        cp!.interrupt('daily_inventory', targetDate, text)
      }
      throw e
    } finally {
      this.leap = undefined
      this.leapCtx = undefined
    }
  }

  /** Stop remote collection (for example aTrust dropped) without disposing the host. */
  suspendForDisconnect(reason: string) {
    this.suspendReason = reason
    this.opsWeeklyCancel()
    this.leapInventoryCancel()
    for (const abort of [...this.children.values()]) abort(reason)
  }

  leapInventoryCancel(): CancelResult {
    const job = this.leap
    if (!job || job.cancelled) return {cancelled:false}
    job.cancelled = true
    if (job.child) this.children.get(job.child)?.('库存同步已取消')
    return {cancelled:true}
  }

  async lossSyncLocal(
    localDbPath: string,
    dates: string[],
    auditDir?: string,
  ): Promise<import('../shared/localDb').LocalLossSyncResult> {
    if (!dates.length || dates.length > 31) throw Error('同步日期数量须在 1–31 天之间')
    for (const d of dates) {
      if (!validDateText(d)) throw Error('业务日期格式无效')
    }
    const s = this.options.getSettings()
    const exe = await this.pythonFor(s)
    const args: string[] = [
      ...BASE_ARGS,
      join(this.options.root, 'loss_stopsale_engine.py'),
      '--action',
      dates.length === 1 ? 'sync-day' : 'sync-range',
      '--local-db',
      localDbPath,
    ]
    if (dates.length === 1) args.push('--date', dates[0])
    else args.push('--dates', dates.join(','))
    const resolvedAudit = (auditDir || s.dataWorkDir || '').trim()
    if (resolvedAudit) args.push('--audit-dir', resolvedAudit)
    const { data, code } = await this.runJson(exe, args, 120000, false)
    if (code !== 0 || data.ok !== true || !isObject(data.data)) {
      throw Error(typeof data.error === 'string' && data.error ? data.error : '内置损耗与停售同步失败')
    }
    return data.data as unknown as import('../shared/localDb').LocalLossSyncResult
  }

  async lossStatusCheck(input?: unknown): Promise<LossStatus> {
    const request = normalizeLossRequest(input)
    const settings = this.options.getSettings()
    const exe = await this.pythonFor(settings)
    const args = buildLossStatusArgs(this.options.root, settings, request)
    const yesterday = yesterdayText()
    if (!request.date || request.date === yesterday) {
      const verified = this.options.checkpoints?.verifiedLossDir(yesterday)
      const auditIdx = args.indexOf('--audit-root')
      if (verified && auditIdx >= 0 && auditIdx + 1 < args.length) {
        args[auditIdx + 1] = verified
      }
    }
    const { code, data } = await this.runJson(
      exe,
      args,
      this.options.simpleTimeoutMs ?? 45000,
      false,
    )
    if (
      !['stop_sale', 'material_loss', 'cloud_ledger', 'snapshot_99'].every((key) =>
        isObject(data[key]),
      )
    )
      throw Error(
        `损耗状态检测响应无效（exitCode=${code === null ? 'null' : code}）：缺少四个状态块`,
      )
    const stop = data.stop_sale as Record<string,unknown>
    const material = data.material_loss as Record<string,unknown>
    const snapshot = data.snapshot_99 as Record<string,unknown>
    if (!isObject(stop.slices) || !Array.isArray(stop.missing_files) ||
        !Array.isArray(material.missing_files) ||
        (snapshot.date_range != null && !Array.isArray(snapshot.date_range)) ||
        (snapshot.updated_at != null && typeof snapshot.updated_at !== 'string'))
      throw Error('损耗状态检测响应无效，请重新体检')
    return publicResult(data) as unknown as LossStatus
  }

  async gsheetsAuthStatus(): Promise<GsheetsAuthStatus> {
    const settings = this.options.getSettings()
    const exe = await this.pythonFor(settings)
    const args = buildGsheetsAuthArgs(this.options.root, settings, 'status')
    const { data } = await this.runJson(exe, args, this.options.simpleTimeoutMs ?? 90000, false)
    if (typeof data.authenticated !== 'boolean' || typeof data.binary_found !== 'boolean')
      throw Error('授权状态响应无效')
    return publicResult(data) as unknown as GsheetsAuthStatus
  }

  async gsheetsAuthTestSheets(): Promise<GsheetsTestResult> {
    const settings = this.options.getSettings()
    const exe = await this.pythonFor(settings)
    const args = buildGsheetsAuthArgs(this.options.root, settings, 'test-sheets')
    const { data } = await this.runJson(exe, args, this.options.simpleTimeoutMs ?? 90000, true)
    if (typeof data.ok !== 'boolean') throw Error('云表连通性响应无效')
    return publicResult(data) as unknown as GsheetsTestResult
  }

  async gsheetsAuthLoginStart(): Promise<StartResult> {
    if (this.login || this.startingLogin) throw Error('授权正在进行，请稍候')
    const settings = this.options.getSettings()
    const job: Job = { cancelled: false }
    this.startingLogin = job
    let exe: string
    try { exe = await this.pythonFor(settings) } finally { this.startingLogin = undefined }
    if (job.cancelled) throw Error('授权已取消')
    const args = buildGsheetsAuthArgs(this.options.root, settings, 'login')
    let child: EngineChild
    try {
      child = this.spawnImpl(exe, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: engineEnv(),
        detached: process.platform !== 'win32',
      })
    } catch {
      throw Error('无法启动授权引擎')
    }
    const session: LoginSession = {
      child,
      buffer: '',
      doneSent: false,
      cancelled: false,
      timedOut: false,
      closed: false,
    }
    this.login = session
    const timeoutMs = this.options.loginTimeoutMs ?? 300_000
    if (timeoutMs > 0) {
      session.timer = setTimeout(() => {
        if (this.login === session) this.cancelLoginSession(session, '授权超时，登录进程已终止', true)
      }, timeoutMs)
      session.timer.unref?.()
    }
    try {
      child.stdin?.on?.('error', () => {})
    } catch {
      /* stdin may already be closed */
    }
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    const consume = (chunk: string | Buffer) => this.consumeLoginOutput(session, chunk)
    const drain = () => {}
    child.stdout?.on('data', consume)
    child.stderr?.on('data', drain)
    session.release = () => {
      session.authUrl = undefined
      child.stdout?.removeListener('data',consume)
      child.stderr?.removeListener('data',drain)
    }
    child.once('error', () => this.finishLogin(session, '无法启动授权进程'))
    child.once('close', () => this.finishLogin(session))
    return { started: true }
  }

  private consumeLoginOutput(session: LoginSession, chunk: string | Buffer) {
    if (session.closed || this.login !== session) return
    session.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const lines = session.buffer.split(/\r?\n/)
    session.buffer = lines.pop() ?? ''
    for (const line of lines) this.consumeLoginLine(session, line)
    if (session.buffer.length > 128 * 1024) session.buffer = session.buffer.slice(-128 * 1024)
  }

  private consumeLoginLine(session: LoginSession, line: string) {
    if (session.closed || this.login !== session) return
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let message: unknown
    try {
      message = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!isObject(message)) return
    if (message.type === 'auth_url' && !session.authUrl && !session.doneSent && isOfficialAuthUrl(message.url)) {
      session.authUrl = message.url
      try {
        const opened = this.options.openExternal?.(message.url)
        if (opened && typeof (opened as PromiseLike<unknown>).then === 'function')
          Promise.resolve(opened).catch(() => {})
      } catch {
        /* opening the browser failure must not block the callback UI event */
      }
      this.emitAuth({ type: 'auth_url' })
      return
    }
    if (message.type === 'done' && !session.doneSent) {
      session.doneSent = true
      this.emitAuth({
        type: 'done',
        authenticated: message.authenticated === true,
        masked_email: masked(message.masked_email),
        reason: typeof message.reason === 'string' && message.reason ? summarizeStderr(message.reason) : '',
      })
    }
  }

  private cancelLoginSession(session: LoginSession, reason: string, timedOut: boolean): boolean {
    if (session.closed) return false
    session.release?.()
    session.cancelled = true
    session.timedOut = timedOut
    if (this.login === session) this.login = undefined
    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = undefined
    }
    if (!session.doneSent) {
      session.doneSent = true
      this.emitAuth({
        type: 'done',
        authenticated: false,
        masked_email: null,
        reason,
      })
    }
    try {
      session.child.stdin?.end?.()
    } catch {
      /* ignore already-closed stdin */
    }
    this.terminate(session.child)
    return true
  }

  private finishLogin(session: LoginSession, startupError?: string) {
    if (session.closed) return
    if (this.login === session && session.buffer.trim()) {
      this.consumeLoginLine(session, session.buffer)
      session.buffer = ''
    }
    session.release?.()
    session.closed = true
    if (session.timer) {
      clearTimeout(session.timer)
      session.timer = undefined
    }
    if (this.login === session) this.login = undefined
    try {
      session.child.stdin?.end?.()
    } catch {
      /* ignore already-closed stdin */
    }
    if (!session.doneSent) {
      session.doneSent = true
      const reason =
        startupError ??
        (session.timedOut
          ? '授权超时，登录进程已终止'
          : session.cancelled
            ? '授权已取消'
            : '授权进程已结束')
      this.emitAuth({
        type: 'done',
        authenticated: false,
        masked_email: null,
        reason,
      })
    }
  }

  gsheetsAuthLoginSubmitCallback(input: string): SubmitResult {
    const text = normalizeCallbackInput(input)
    const session = this.login
    if (!session?.authUrl || session.closed || session.cancelled || session.doneSent) return { submitted: false }
    if (/^https?:\/\//i.test(text)) {
      const auth = new URL(session.authUrl)
      const target = new URL(auth.searchParams.get('redirect_uri')!)
      const supplied = new URL(text)
      if (target.origin !== supplied.origin || target.pathname !== supplied.pathname ||
          supplied.searchParams.get('state') !== auth.searchParams.get('state') ||
          supplied.searchParams.getAll('code').length !== 1 || !supplied.searchParams.get('code'))
        throw Error('回调与当前授权会话不匹配')
    }
    const stdin = session.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) return { submitted: false }
    try {
      stdin.write(text + '\n')
      if (typeof stdin.flush === 'function') stdin.flush()
      return { submitted: true }
    } catch {
      return { submitted: false }
    }
  }

  copyAuthLink(copy: (link: string) => void) {
    if (!this.login?.authUrl || this.login.doneSent) throw Error('授权会话已结束')
    copy(this.login.authUrl)
  }

  gsheetsAuthLoginCancel(): CancelResult {
    if (this.startingLogin) {
      this.startingLogin.cancelled = true
      return {cancelled:true}
    }
    const session = this.login
    if (!session) return { cancelled: false }
    return { cancelled: this.cancelLoginSession(session, '授权已取消', false) }
  }

  async sheetBootstrapInit(spreadsheetId?: string) {
    const s = this.options.getSettings()
    const targetId = (typeof spreadsheetId === 'string' ? spreadsheetId.trim() : '') || s.inventorySheetId
    if (!targetId) throw Error('请先填写库存流水表 ID 或链接')
    const exe = await this.pythonFor(s)
    const args: string[] = [
      ...BASE_ARGS,
      join(this.options.root, 'sheet_bootstrap.py'),
      '--spreadsheet-id', targetId,
    ]
    if (s.storeName) args.push('--store-name', s.storeName)
    if (s.gsheetsBinPath) args.push('--gsheets-bin', s.gsheetsBinPath)
    const { data } = await this.runJson(exe, args, this.options.simpleTimeoutMs ?? 60000, true)
    if (data.ok !== true) throw Error(typeof data.message === 'string' ? data.message : '初始化门店底表失败')
    return {
      ok: true,
      created_sheets: Array.isArray(data.created_sheets) ? data.created_sheets.map(String) : [],
      existing_sheets: Array.isArray(data.existing_sheets) ? data.existing_sheets.map(String) : [],
      message: typeof data.message === 'string' ? data.message : '初始化完成',
    }
  }

  dispose() {
    this.disposed = true
    this.gsheetsAuthLoginCancel()
    this.opsWeeklyCancel()
    this.leapInventoryCancel()
    for (const abort of this.children.values()) abort('引擎已关闭')
  }
}
