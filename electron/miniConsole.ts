import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { app, dialog, type BrowserWindow } from 'electron'
import { localPath } from '../shared/profile'
import {
  buildMiniRecipeSyncItems,
  defaultMiniOpsConfig,
  normalizeMiniOpsConfig,
  validateMiniStoreName,
  validateMiniVoicePackId,
  validateMiniVoicePackName,
  type MiniCdk,
  type MiniCdkTtl,
  type MiniCdkType,
  type MiniConfig,
  type MiniConfigStatus,
  type MiniDeleteResult,
  type MiniDeleteVoiceResult,
  type MiniDevice,
  type MiniHealthResult,
  type MiniLicensesPayload,
  type MiniLocalSyncResult,
  type MiniOpsConfig,
  type MiniPickKind,
  type MiniPushResult,
  type MiniRecipePatch,
  type MiniRecipesPayload,
  type MiniUploadVoiceResult,
  type MiniVerifyResult,
  type MiniVoicePacksPayload,
} from '../shared/miniConsole'
import type { RecipeRecord } from '../shared/localDb'
import type { Settings } from '../shared/types'
import { read, store } from './auth'
import { defaultTerminateProcess, parseJsonObject, summarizeStderr, type EngineChild, type SpawnFn } from './backend'
import { python } from './runner'

const BASE_ARGS = ['-B', '-I', '-X', 'utf8'] as const
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const SHA256_RE = /^[a-f0-9]{64}$/

export type MiniHostOptions = {
  root: string
  userDir: string
  win: BrowserWindow
  getSettings: () => Settings
  outputDir: (dir: string) => string
  requireLogin: () => void
  spawnImpl?: SpawnFn
  resolvePython?: (config: string) => Promise<string | undefined>
}

function emptyConfig(): MiniConfig {
  return { keysDir: '', xlsxPath: '', opsConfigPath: '' }
}

export function validateMiniConfig(input: unknown): MiniConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('单屏机配置格式错误')
  }
  const src = input as Record<string, unknown>
  const cleanStr = (key: string): string => {
    const v = src[key]
    if (v === undefined || v === null) return ''
    if (typeof v !== 'string' || v.length > 4096 || /[\x00-\x1f]/.test(v)) {
      throw Error('单屏机路径格式无效')
    }
    return v.trim()
  }
  const keysDir = cleanStr('keysDir')
  const xlsxPath = cleanStr('xlsxPath')
  const opsConfigPath = cleanStr('opsConfigPath')

  if (keysDir && !localPath(keysDir)) throw Error('密钥目录须为本机绝对路径')
  if (xlsxPath && (!localPath(xlsxPath) || !/\.xlsx$/i.test(win32.basename(xlsxPath)))) {
    throw Error('在售配方表须为本机 .xlsx 文件绝对路径')
  }
  if (opsConfigPath && (!localPath(opsConfigPath) || !/\.json$/i.test(win32.basename(opsConfigPath)))) {
    throw Error('运营配置须为本机 .json 文件绝对路径')
  }
  return { keysDir, xlsxPath, opsConfigPath }
}

function safeExistingDir(dirPath: string): boolean {
  if (!dirPath) return false
  try {
    if (!existsSync(dirPath)) return false
    const st = lstatSync(dirPath)
    return !st.isSymbolicLink() && st.isDirectory()
  } catch {
    return false
  }
}

function safeExistingFile(filePath: string): boolean {
  if (!filePath) return false
  try {
    if (!existsSync(filePath)) return false
    const st = lstatSync(filePath)
    return !st.isSymbolicLink() && st.isFile()
  } catch {
    return false
  }
}

export class MiniConsoleHost {
  private readonly configFile: string
  private readonly opsFile: string
  private readonly overridesFile: string
  private readonly sqliteRecipesFile: string
  private readonly spawnImpl: SpawnFn
  private readonly resolvePython: (config: string) => Promise<string | undefined>
  private config: MiniConfig
  private children = new Map<EngineChild, (reason: string) => void>()
  private disposed = false

  constructor(private readonly options: MiniHostOptions) {
    this.configFile = join(options.userDir, 'mini_console_config.json')
    this.opsFile = join(options.userDir, 'mini_store_ops_config.json')
    this.overridesFile = join(options.userDir, 'mini_recipe_overrides.json')
    this.sqliteRecipesFile = join(options.userDir, 'mini_sqlite_recipes.json')
    this.spawnImpl = options.spawnImpl ?? (spawn as unknown as SpawnFn)
    this.resolvePython = options.resolvePython ?? python
    this.config = this.loadConfigFromDisk()
  }

  get busy(): boolean {
    return this.children.size > 0
  }

  private loadConfigFromDisk(): MiniConfig {
    try {
      const raw = read<unknown>(this.configFile, null)
      if (!raw) return emptyConfig()
      return validateMiniConfig(raw)
    } catch {
      return emptyConfig()
    }
  }

  getConfigStatus(): MiniConfigStatus {
    const c = this.config
    const dirOk = safeExistingDir(c.keysDir)
    const ossKeysPresent = dirOk && safeExistingFile(join(c.keysDir, 'oss-keys.txt'))
    const fcConfigPresent = dirOk && safeExistingFile(join(c.keysDir, 'fc-config.txt'))
    const hasLocalBridge = safeExistingFile(this.sqliteRecipesFile)
    const xlsxReady = safeExistingFile(c.xlsxPath) || hasLocalBridge
    let opsUpdatedAt: string | null = null
    if (existsSync(this.opsFile)) {
      try {
        opsUpdatedAt = new Date(lstatSync(this.opsFile).mtimeMs).toISOString()
      } catch {
        opsUpdatedAt = null
      }
    }
    return {
      config: { ...c },
      keysReady: ossKeysPresent,
      ossKeysPresent,
      fcConfigPresent,
      xlsxReady,
      xlsxFileName: c.xlsxPath ? win32.basename(c.xlsxPath) : hasLocalBridge ? '本地 SQLite 配方库' : '',
      opsSource: c.opsConfigPath ? 'imported' : 'default',
      opsUpdatedAt,
    }
  }

  saveConfig(input: unknown): MiniConfigStatus {
    const checked = validateMiniConfig(input)
    this.config = checked
    store(this.configFile, checked)
    return this.getConfigStatus()
  }

  async pickPath(kind: MiniPickKind): Promise<string | null> {
    if (!['keysDir', 'xlsx', 'opsImport', 'voiceDir', 'voiceZip'].includes(kind)) {
      throw Error('无效的选择类型')
    }
    const opts =
      kind === 'keysDir'
        ? { title: '选择单屏机密钥目录', properties: ['openDirectory' as const] }
        : kind === 'xlsx'
          ? {
              title: '选择在售配方表 (.xlsx)',
              properties: ['openFile' as const],
              filters: [{ name: 'Excel 配方表', extensions: ['xlsx'] }],
            }
          : kind === 'voiceDir'
            ? { title: '选择包含 14 条 MP3 的语音包文件夹', properties: ['openDirectory' as const] }
            : kind === 'voiceZip'
              ? {
                  title: '选择语音包 .zip 压缩包',
                  properties: ['openFile' as const],
                  filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
                }
              : {
                  title: '导入 store_ops_config.json',
                  properties: ['openFile' as const],
                  filters: [{ name: 'JSON 配置', extensions: ['json'] }],
                }
    const { canceled, filePaths } = await dialog.showOpenDialog(this.options.win, opts)
    this.options.requireLogin()
    if (canceled || !filePaths.length) return null
    return filePaths[0]
  }

  loadOpsConfig(): MiniOpsConfig {
    if (!existsSync(this.opsFile)) {
      return defaultMiniOpsConfig()
    }
    const raw = read<unknown>(this.opsFile, null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw Error('本机运营配置 JSON 已损坏，请重新导入 store_ops_config.json')
    }
    return normalizeMiniOpsConfig(raw)
  }

  saveOpsConfig(input: unknown): MiniOpsConfig {
    const normalized = normalizeMiniOpsConfig(input)
    store(this.opsFile, normalized)
    return normalized
  }

  importOpsConfig(filePath: unknown): MiniOpsConfig {
    if (typeof filePath !== 'string' || !localPath(filePath.trim()) || !/\.json$/i.test(win32.basename(filePath.trim()))) {
      throw Error('请选择有效的 .json 运营配置文件')
    }
    const clean = filePath.trim()
    if (!safeExistingFile(clean)) throw Error('导入的配置文件不存在或为符号链接')
    const st = lstatSync(clean)
    if (st.size > 2 * 1024 * 1024) throw Error('运营配置文件超过 2MB 上限')
    const real = realpathSync.native(clean)
    const raw = JSON.parse(readFileSync(real, 'utf8').replace(/^\uFEFF/, ''))
    const normalized = normalizeMiniOpsConfig(raw)
    store(this.opsFile, normalized)
    this.config = { ...this.config, opsConfigPath: clean }
    store(this.configFile, this.config)
    return normalized
  }

  private async runEngine<T>(action: string, payload: Record<string, unknown>, timeoutMs = 45000): Promise<T> {
    if (this.disposed) throw Error('单屏机引擎已关闭')
    const exe = await this.resolvePython(this.options.getSettings().python)
    if (this.disposed) throw Error('单屏机引擎已关闭')
    if (!exe) throw Error('Python 3 不可用，请在系统设置指定路径')

    const script = join(this.options.root, 'mini_console_engine.py')
    const args = [...BASE_ARGS, script, '--action', action]
    const body = JSON.stringify({
      keys_dir: this.config.keysDir,
      xlsx_path: this.config.xlsxPath,
      overrides_path: this.overridesFile,
      sqlite_recipes_path: this.sqliteRecipesFile,
      ...payload,
    })

    return new Promise<T>((resolve, reject) => {
      let child: EngineChild
      try {
        child = this.spawnImpl(exe, args, {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          env: {
            ...process.env,
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            PYTHONDONTWRITEBYTECODE: '1',
          },
        })
      } catch (e) {
        return reject(Error(`无法启动单屏机引擎：${summarizeStderr(e instanceof Error ? e.message : String(e))}`))
      }

      let out = ''
      let err = ''
      let settled = false
      const cleanup = () => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        this.children.delete(child)
        return true
      }
      const abort = (reason: string) => {
        if (!cleanup()) return
        defaultTerminateProcess(child)
        reject(Error(reason))
      }
      const timer = setTimeout(() => abort('单屏机引擎执行超时'), Math.max(1, timeoutMs))
      this.children.set(child, abort)

      child.stdout?.setEncoding?.('utf8')
      child.stderr?.setEncoding?.('utf8')
      child.stdout?.on('data', (chunk: string | Buffer) => {
        out += chunk
        if (out.length > 16 * 1024 * 1024) abort('单屏机引擎响应过大')
      })
      child.stderr?.on('data', (chunk: string | Buffer) => {
        err = (err + chunk).slice(-8192)
      })
      child.stdin?.on('error', () => {})
      child.once('error', () => abort('无法启动单屏机引擎'))
      child.once('close', (code: number | null) => {
        if (!cleanup()) return
        const parsed = parseJsonObject(out)
        if (parsed && parsed.ok === true && 'data' in parsed) {
          resolve(parsed.data as T)
          return
        }
        if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
          reject(Error(summarizeStderr(parsed.error, 600)))
          return
        }
        reject(Error(`单屏机引擎执行失败（exitCode=${code === null ? 'null' : code}）：${summarizeStderr(err)}`))
      })
      child.stdin?.end(body)
    })
  }

  healthCheck(): Promise<MiniHealthResult> {
    return this.runEngine<MiniHealthResult>('health_check', {}, 20000)
  }

  listLicenses(): Promise<MiniLicensesPayload> {
    return this.runEngine<MiniLicensesPayload>('list_licenses', {}, 45000)
  }

  generateCdk(input: unknown): Promise<MiniCdk> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('发码参数无效')
    const obj = input as Record<string, unknown>
    const cdkType = obj.cdkType as MiniCdkType
    const ttl = obj.ttl as MiniCdkTtl
    const note = typeof obj.note === 'string' ? obj.note.trim().slice(0, 80) : ''
    if (cdkType !== 'single' && cdkType !== 'admin_multi') throw Error('授权码类型无效')
    if (!['24h', '7d', 'never'].includes(ttl)) throw Error('有效期参数无效')
    return this.runEngine<MiniCdk>('generate_cdk', { cdk_type: cdkType, ttl, note }, 30000)
  }

  revokeCode(cdkHash: unknown): Promise<MiniCdk> {
    if (typeof cdkHash !== 'string' || !SHA256_RE.test(cdkHash.trim().toLowerCase())) {
      throw Error('CDK 哈希无效')
    }
    return this.runEngine<MiniCdk>('revoke_code', { cdk_hash: cdkHash.trim().toLowerCase() }, 30000)
  }

  revokeDevice(deviceId: unknown): Promise<MiniDevice> {
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId.trim())) {
      throw Error('设备 ID 无效')
    }
    return this.runEngine<MiniDevice>('revoke_device', { device_id: deviceId.trim() }, 30000)
  }

  restoreDevice(deviceId: unknown): Promise<MiniDevice> {
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId.trim())) {
      throw Error('设备 ID 无效')
    }
    return this.runEngine<MiniDevice>('restore_device', { device_id: deviceId.trim() }, 30000)
  }

  renameDevice(deviceId: unknown, storeName: unknown): Promise<MiniDevice> {
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId.trim())) {
      throw Error('设备 ID 无效')
    }
    const checked = validateMiniStoreName(storeName)
    if (!checked.ok) throw Error(checked.error)
    return this.runEngine<MiniDevice>(
      'rename_device',
      { device_id: deviceId.trim(), new_store_name: checked.value },
      30000,
    )
  }

  deleteDevices(deviceIds: unknown): Promise<MiniDeleteResult> {
    if (!Array.isArray(deviceIds) || !deviceIds.length || deviceIds.length > 100) {
      throw Error('请先勾选要删除的已下线设备')
    }
    const clean = deviceIds.map((x) => {
      if (typeof x !== 'string' || !DEVICE_ID_RE.test(x.trim())) throw Error('设备 ID 格式非法')
      return x.trim()
    })
    return this.runEngine<MiniDeleteResult>('delete_devices', { device_ids: clean }, 45000)
  }

  loadRecipes(): Promise<MiniRecipesPayload> {
    return this.runEngine<MiniRecipesPayload>('load_recipes', {}, 30000)
  }

  saveRecipeOverride(name: unknown, patch: unknown): Promise<MiniRecipesPayload> {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      throw Error('饮品名称无效')
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Error('配方修改参数无效')
    }
    return this.runEngine<MiniRecipesPayload>(
      'save_recipe_override',
      { name: name.trim(), patch: patch as MiniRecipePatch },
      30000,
    )
  }

  resetRecipeOverride(name: unknown): Promise<MiniRecipesPayload> {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      throw Error('饮品名称无效')
    }
    return this.runEngine<MiniRecipesPayload>('reset_recipe_override', { name: name.trim() }, 30000)
  }

  /**
   * Atomically publish Hermes SQLite recipes into the Mini Console recipe bridge
   * so Mini Console and store_sync.json receive lossless ice/hot recipes, notes,
   * and all 4 lifecycle status badges (new / normal / natural_delist / hard_delist).
   */
  syncFromLocalRecipes(recipes: readonly RecipeRecord[]): { synced: number } {
    const items = buildMiniRecipeSyncItems(recipes)
    if (!items.length) {
      throw Error('本地配方库暂无可同步的在售配方，请先导入或新增配方')
    }
    store(this.sqliteRecipesFile, {
      schema_version: '1.0',
      updated_at: new Date().toISOString(),
      recipes: items,
    })
    // Clear stale per-drink manual overrides for synced drinks so fresh imports take effect immediately
    if (safeExistingFile(this.overridesFile)) {
      try {
        const raw = read<Record<string, unknown> | null>(this.overridesFile, null)
        if (raw && typeof raw === 'object' && raw.overrides && typeof raw.overrides === 'object') {
          const prev = { ...(raw.overrides as Record<string, unknown>) }
          let changed = false
          for (const item of items) {
            if (item.name in prev) {
              delete prev[item.name]
              changed = true
            }
          }
          if (changed) {
            store(this.overridesFile, {
              ...raw,
              updated_at: new Date().toISOString(),
              overrides: prev,
            })
          }
        }
      } catch {
        /* preserve existing overrides file if unreadable */
      }
    }
    return { synced: items.length }
  }

  async pushStoreSync(opsInput: unknown): Promise<MiniPushResult> {
    const normalized = this.saveOpsConfig(opsInput)
    return this.runEngine<MiniPushResult>('push_store_sync', { ops_config: normalized }, 60000)
  }

  async saveLocalSync(opsInput: unknown): Promise<MiniLocalSyncResult> {
    const normalized = this.saveOpsConfig(opsInput)
    const { canceled, filePath } = await dialog.showSaveDialog(this.options.win, {
      title: '保存本地 store_sync.json',
      defaultPath: join(app.getPath('desktop'), 'store_sync.json'),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }],
    })
    this.options.requireLogin()
    if (canceled || !filePath) return { saved: false }
    if (!filePath.toLowerCase().endsWith('.json')) throw Error('请指定 .json 文件名')
    this.options.outputDir(dirname(filePath))
    const res = await this.runEngine<Omit<MiniLocalSyncResult, 'saved'>>(
      'save_local_sync',
      { ops_config: normalized, output_path: filePath },
      30000,
    )
    return { saved: true, ...res }
  }

  verifyCloudReadonly(): Promise<MiniVerifyResult> {
    return this.runEngine<MiniVerifyResult>('verify_cloud_readonly', {}, 30000)
  }

  listVoicePacks(): Promise<MiniVoicePacksPayload> {
    return this.runEngine<MiniVoicePacksPayload>('list_voice_packs', {}, 30000)
  }

  uploadVoicePack(input: unknown): Promise<MiniUploadVoiceResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw Error('上传语音包参数无效')
    }
    const obj = input as Record<string, unknown>
    const idCheck = validateMiniVoicePackId(obj.packId)
    if (!idCheck.ok) throw Error(idCheck.error)
    const nameCheck = validateMiniVoicePackName(obj.name)
    if (!nameCheck.ok) throw Error(nameCheck.error)
    const sourcePath = typeof obj.sourcePath === 'string' ? obj.sourcePath.trim() : ''
    if (!sourcePath || !localPath(sourcePath)) {
      throw Error('请选择有效的本机语音包文件夹或 .zip 压缩包')
    }
    const isDir = safeExistingDir(sourcePath)
    const isZip = safeExistingFile(sourcePath) && /\.zip$/i.test(win32.basename(sourcePath))
    if (!isDir && !isZip) {
      throw Error('所选语音包来源不存在、非 .zip 或为符号链接')
    }
    const subtitle = typeof obj.subtitle === 'string' ? obj.subtitle.trim().slice(0, 60) : ''
    const normalize = Boolean(obj.normalize)
    return this.runEngine<MiniUploadVoiceResult>(
      'upload_voice_pack',
      {
        pack_id: idCheck.value,
        name: nameCheck.value,
        source_path: sourcePath,
        subtitle,
        normalize,
      },
      180000,
    )
  }

  deleteVoicePack(packId: unknown): Promise<MiniDeleteVoiceResult> {
    const idCheck = validateMiniVoicePackId(packId)
    if (!idCheck.ok) throw Error(idCheck.error)
    return this.runEngine<MiniDeleteVoiceResult>('delete_voice_pack', { pack_id: idCheck.value }, 45000)
  }

  suspend(reason = '连接中断，已中止单屏机任务'): void {
    for (const abort of [...this.children.values()]) abort(reason)
  }

  dispose(reason = '单屏机引擎已关闭'): void {
    this.disposed = true
    this.suspend(reason)
  }
}
