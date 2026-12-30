import { randomBytes, scrypt, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { join, win32 } from 'node:path'
import type { Settings, Gate, ProfilesState, StorageMode, StoreProfileEntry } from '../shared/types'
import defaults from '../config/defaults.json'
import { checkedWorkspace, type Workspace } from '../shared/schedule'

import { localPath, sheetInput } from '../shared/profile'
import { preferences, type Preferences } from '../shared/inventory'
import { normalizeDeliveryDays, normalizeLeadDays, legacyCycleFromDeliveryDays } from '../shared/delivery'
import { assertSafeLocalStoragePath } from './localDb'

type Credentials = {
  user: string
  salt: string
  hash: string
  until: number
  mode?: 'legacy' | 'passcode' | 'none'
}
export type Vault = {
  settings: Settings
  tokens: Record<string, string>
  workspace?: Workspace
  inventory?: Preferences
  profiles?: ProfilesState
  workspaces?: Record<string, Workspace>
}

const PROFILE_TEXT_KEYS = new Set(['storeName', 'inventorySheetId', 'lossSheetId', 'recipeSheetId'])
const PROFILE_DEFAULT_KEYS = new Set([
  'storeName',
  'deliveryCycle',
  'inventorySheetId',
  'lossSheetId',
  'recipeSheetId',
  'dataWorkDir',
  'gsheetsBinPath',
  'storeRegionKeywords',
  'storeType',
  'hasFreshFruit',
  'hasSyrupMachine',
  'opsCalendarName',
  'opsDriveFolderPath',
])
const DELIVERY_CYCLES = new Set(['three_per_week', 'two_per_week', 'daily'])

export function store(file: string, data: unknown) {
  const temp = file + '.' + randomBytes(8).toString('hex')
  writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
}

export function read<T>(file: string, fallback: T): T {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : fallback
}

export function validate(data: unknown): Settings {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('配置格式错误')
  const source = data as Record<string, unknown>
  const result: Record<string, unknown> = { ...defaults }
  for (const key of Object.keys(result)) {
    const value = source[key]
    if (value === undefined && PROFILE_DEFAULT_KEYS.has(key)) {
      // v0.2.x / v0.3.0 settings and vaults predate the portable store profile.
      result[key] = (defaults as Record<string, unknown>)[key]
      continue
    }
    if (key === 'hasFreshFruit' || key === 'hasSyrupMachine') {
      if (typeof value !== 'boolean') throw Error('运营设备配置错误')
      result[key] = value
      continue
    }
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f]/.test(value))
      throw Error('配置格式错误')
    const v = value.trim()
    if (key === 'storeType' && !['self_operated', 'franchise'].includes(v)) throw Error('门店类型错误')
    if (key === 'opsCalendarName' && (!v || /^primary$/i.test(v))) throw Error('请指定运营子日历')
    if (key === 'opsDriveFolderPath' && (/[\\:]/.test(v) || v.split('/').some(p => !p.trim() || /^\.{1,2}$/.test(p.trim()))))
      throw Error('请填写 Drive 内的相对文件夹路径')
    if (PROFILE_TEXT_KEYS.has(key)) {
      const field = key === 'storeName' ? { value: v, error: v.startsWith('-') ? '门店名称无效' : '' } : sheetInput(v)
      if (field.error) throw Error(field.error)
      result[key] = field.value
      continue
    }
    if (key === 'deliveryCycle') {
      if (!DELIVERY_CYCLES.has(v)) throw Error('配送周期配置错误')
      result[key] = v
      continue
    }
    if (['overview', 'loss', 'orders'].includes(key)) {
      if (v) {
        const url = new URL(v)
        if (url.protocol !== 'https:' || url.username || url.password)
          throw Error('看板需要无凭据的 HTTPS 地址')
      }
    } else if (key === 'scriptDir' || key === 'dataWorkDir') {
      if (v && !localPath(v)) throw Error('请填写本机绝对路径')
    } else if (v) {
      const names: Record<string, RegExp> = {
        gsheetsBinPath: /^gsheets\.exe$/i, chrome: /^(?:chrome|msedge)\.exe$/i,
        python: /^(?:py|python(?:3(?:\.\d+)?)?)\.exe$/i,
        antigravity: /^antigravity(?: IDE)?\.exe$/i,
      }
      if (names[key] && (!localPath(v) || !names[key].test(win32.basename(v))))
        throw Error('请填写对应程序的本机绝对路径（浏览器支持 chrome.exe / msedge.exe）')
    }
    result[key] = v
  }
  const rawCalOauth = source.opsCalendarOauthPath
  if (rawCalOauth !== undefined && rawCalOauth !== null) {
    if (typeof rawCalOauth !== 'string' || rawCalOauth.length > 4096 || /[\x00-\x1f]/.test(rawCalOauth))
      throw Error('日历凭据路径格式错误')
    const calPath = rawCalOauth.trim()
    if (calPath) {
      if (!localPath(calPath) || !/\.json$/i.test(win32.basename(calPath)))
        throw Error('日历 OAuth 凭据须为本机 .json 文件绝对路径')
      result.opsCalendarOauthPath = calPath
    }
  }
  if (source.deliveryDays !== undefined) {
    const cleanDays = normalizeDeliveryDays(source.deliveryDays)
    result.deliveryDays = cleanDays
    result.deliveryCycle = legacyCycleFromDeliveryDays(cleanDays)
  }
  if (source.leadDays !== undefined) {
    result.leadDays = normalizeLeadDays(source.leadDays)
  }
  if (source.localDataDir !== undefined && source.localDataDir !== null) {
    if (typeof source.localDataDir !== 'string' || source.localDataDir.length > 4096 || /[\x00-\x1f]/.test(source.localDataDir))
      throw Error('本地数据目录格式错误')
    const dirPath = source.localDataDir.trim()
    result.localDataDir = dirPath ? assertSafeLocalStoragePath(dirPath, '本地数据目录') : ''
  }
  if (source.showMiniConsole !== undefined) {
    if (typeof source.showMiniConsole !== 'boolean') throw Error('单屏机开关配置错误')
    result.showMiniConsole = source.showMiniConsole
  }
  if (source.browserMode !== undefined) {
    if (source.browserMode !== 'auto' && source.browserMode !== 'embedded') {
      throw Error('浏览器接入方式配置错误')
    }
    result.browserMode = source.browserMode
  }
  if (source.aiBaseUrl !== undefined && source.aiBaseUrl !== null) {
    if (typeof source.aiBaseUrl !== 'string' || source.aiBaseUrl.length > 512 || /[\x00-\x1f]/.test(source.aiBaseUrl)) {
      throw Error('AI Base URL 格式错误')
    }
    const aiUrl = source.aiBaseUrl.trim()
    if (aiUrl) {
      const parsed = new URL(aiUrl)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw Error('AI Base URL 须为无凭据的 HTTPS 地址')
      }
      result.aiBaseUrl = aiUrl.replace(/\/+$/, '')
    } else {
      result.aiBaseUrl = ''
    }
  }
  if (source.aiModel !== undefined && source.aiModel !== null) {
    if (typeof source.aiModel !== 'string' || source.aiModel.length > 128 || /[\x00-\x1f]/.test(source.aiModel)) {
      throw Error('AI 模型名称格式错误')
    }
    result.aiModel = source.aiModel.trim()
  }
  if (source.aiApiKey !== undefined && source.aiApiKey !== null) {
    if (typeof source.aiApiKey !== 'string' || source.aiApiKey.length > 512 || /[\x00-\x1f]/.test(source.aiApiKey)) {
      throw Error('AI API Key 格式错误')
    }
    result.aiApiKey = source.aiApiKey.trim()
  }
  return result as unknown as Settings
}

// Keep old accounts and workspace data usable even when a retired CLI,
// dashboard URL or invalid local path is present in an older profile.
export function migrateProfile(data: unknown): Settings {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('配置格式错误')
  const raw = { ...data } as Record<string, unknown>
  for (const key of ['gsheetsBinPath', 'python', 'antigravity', 'chrome', 'dataWorkDir', 'localDataDir',
    'inventorySheetId', 'lossSheetId', 'recipeSheetId', 'opsCalendarOauthPath']) {
    if (typeof raw[key] !== 'string') continue
    try { validate({ ...defaults, [key]: raw[key] }) }
    catch {
      if (key === 'opsCalendarOauthPath') delete raw[key]
      else raw[key] = ''
    }
  }
  return validate(raw)
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (typeof password !== 'string' || !password || password.length > 1024) throw Error('口令长度无效')
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 128 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  )
}

export class Auth {
  private file: string
  private credentials: Credentials | null
  private unlocked = false
  private busy = false
  private lockReason = ''

  constructor(dir: string) {
    this.file = join(dir, 'auth.json')
    this.credentials = read<Credentials | null>(this.file, null)
    const c = this.credentials
    this.unlocked = !!c && Number.isSafeInteger(c.until) && c.until > Date.now()
  }

  hasPasscode(): boolean {
    const c = this.credentials
    if (!c) return false
    return c.mode !== 'none' && Boolean(c.hash && c.salt)
  }

  gate(): Gate {
    return {
      first: !this.credentials,
      unlocked: this.unlocked,
      user: this.credentials?.user ?? '',
      hasPasscode: this.hasPasscode(),
      needsOnboarding: !this.credentials,
      ...(!this.unlocked && this.lockReason ? { lockReason: this.lockReason } : {}),
    }
  }

  async completeOnboarding(storeName: string, passcode = '') {
    if (this.busy) throw Error('请勿重复提交')
    this.busy = true
    try {
      const cleanName = String(storeName ?? '').trim().slice(0, 64)
      if (!cleanName) throw Error('请输入门店展示名称')
      const rawPass = typeof passcode === 'string' ? passcode : ''
      if (rawPass && (rawPass.length < 4 || rawPass.length > 1024)) {
        throw Error('本机解锁口令须为 4–1024 位（留空则免密进入）')
      }
      let c: Credentials
      if (rawPass) {
        const salt = randomBytes(16)
        const hash = await derive(rawPass, salt)
        c = {
          user: cleanName,
          salt: salt.toString('hex'),
          hash: hash.toString('hex'),
          until: 0,
          mode: 'passcode',
        }
      } else {
        c = {
          user: cleanName,
          salt: '',
          hash: '',
          until: 0,
          mode: 'none',
        }
      }
      store(this.file, c)
      this.credentials = c
      this.unlocked = true
      this.lockReason = ''
      return this.gate()
    } finally {
      this.busy = false
    }
  }

  async unlockWithPasscode(passcode = '') {
    if (this.busy || this.unlocked) throw Error('请勿重复解锁')
    if (!this.credentials) throw Error('请先完成首次建店初始化')
    this.busy = true
    try {
      const old = this.credentials
      if (old.mode === 'none' || !old.hash || !old.salt) {
        this.unlocked = true
        this.lockReason = ''
        return this.gate()
      }
      const raw = typeof passcode === 'string' ? passcode : ''
      if (!raw || raw.length > 1024) throw Error('请输入本机解锁口令')
      const hash = await derive(raw, Buffer.from(old.salt, 'hex'))
      if (!timingSafeEqual(hash, Buffer.from(old.hash, 'hex'))) {
        throw Error('解锁口令错误，请重试')
      }
      this.unlocked = true
      this.lockReason = ''
      return this.gate()
    } finally {
      this.busy = false
    }
  }

  async setPasscode(currentPasscode: string | undefined, nextPasscode: string): Promise<{ hasPasscode: boolean }> {
    if (this.busy) throw Error('正在处理口令变更，请稍候')
    this.busy = true
    try {
      const old = this.credentials
      if (old && old.mode !== 'none' && old.hash && old.salt) {
        const cur = typeof currentPasscode === 'string' ? currentPasscode : ''
        if (!cur) throw Error('请先输入当前口令以验证身份')
        const check = await derive(cur, Buffer.from(old.salt, 'hex'))
        if (!timingSafeEqual(check, Buffer.from(old.hash, 'hex'))) {
          throw Error('当前口令不正确')
        }
      }
      const next = typeof nextPasscode === 'string' ? nextPasscode : ''
      if (next && (next.length < 4 || next.length > 1024)) {
        throw Error('新口令须为 4–1024 位（留空则清除口令）')
      }
      const user = old?.user || 'Hermes'
      let c: Credentials
      if (next) {
        const salt = randomBytes(16)
        const hash = await derive(next, salt)
        c = {
          user,
          salt: salt.toString('hex'),
          hash: hash.toString('hex'),
          until: 0,
          mode: 'passcode',
        }
      } else {
        c = { user, salt: '', hash: '', until: 0, mode: 'none' }
      }
      store(this.file, c)
      this.credentials = c
      return { hasPasscode: this.hasPasscode() }
    } finally {
      this.busy = false
    }
  }

  async login(name: string, password: string, remember: boolean) {
    if (this.busy || this.unlocked) throw Error('请勿重复登录')
    this.busy = true
    try {
      const user = name.trim()
      if (!user || user.length > 64 || (password.length < 8 && !this.credentials))
        throw Error('请输入用户名和至少 8 位密码')
      const old = this.credentials
      const salt = old ? Buffer.from(old.salt, 'hex') : randomBytes(16)
      const hash = await derive(password, salt)
      if (old && (!timingSafeEqual(hash, Buffer.from(old.hash, 'hex')) || old.user !== user))
        throw Error('用户名或密码错误')
      const c = {
        user,
        salt: salt.toString('hex'),
        hash: hash.toString('hex'),
        until: remember === true ? Date.now() + 7 * 86400000 : 0,
      }
      store(this.file, c)
      this.credentials = c
      this.unlocked = true
      this.lockReason = ''
      return this.gate()
    } finally {
      this.busy = false
    }
  }

  lock(reason = '') {
    this.unlocked = false
    this.lockReason = reason
    if (this.credentials) {
      this.credentials.until = 0
      store(this.file, this.credentials)
    }
    return this.gate()
  }
}

// LHV1 | 16-byte salt | 12-byte IV | 16-byte tag | ciphertext
export async function seal(vault: Vault, password: string) {
  if (password.length < 8) throw Error('迁移口令至少 8 位')
  const salt = randomBytes(16),
    iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', await derive(password, salt), iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(vault)), cipher.final()])
  return Buffer.concat([Buffer.from('LHV1'), salt, iv, cipher.getAuthTag(), ciphertext])
}

export async function unseal(data: Buffer, password: string): Promise<Vault> {
  try {
    if (data.length < 49 || data.toString('ascii', 0, 4) !== 'LHV1') throw Error()
    const key = await derive(password, data.subarray(4, 20))
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(20, 32))
    cipher.setAuthTag(data.subarray(32, 48))
    const raw = JSON.parse(
      Buffer.concat([cipher.update(data.subarray(48)), cipher.final()]).toString('utf8'),
    )
    let profiles: ProfilesState | undefined
    if (raw.profiles !== undefined) {
      if (
        !raw.profiles ||
        typeof raw.profiles !== 'object' ||
        !Array.isArray(raw.profiles.profiles) ||
        !raw.profiles.profiles.length ||
        typeof raw.profiles.activeProfileId !== 'string'
      )
        throw Error()
      const entries: StoreProfileEntry[] = []
      const seen = new Set<string>()
      for (const item of raw.profiles.profiles) {
        if (!item || typeof item !== 'object') throw Error()
        const id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item.id) ? item.id : ''
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        const mode: StorageMode = item.storageMode === undefined ? 'google_sheets' : item.storageMode
        if (!id || seen.has(id) || !name || name.length > 64) throw Error()
        if (mode !== 'google_sheets' && mode !== 'local_only') throw Error()
        seen.add(id)
        entries.push({
          id,
          name,
          storageMode: mode,
          settings: migrateProfile(item.settings),
          createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
          updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
        })
      }
      if (!seen.has(raw.profiles.activeProfileId)) throw Error()
      profiles = { activeProfileId: raw.profiles.activeProfileId, profiles: entries }
    }
    let workspaces: Record<string, Workspace> | undefined
    if (raw.workspaces !== undefined) {
      if (!raw.workspaces || typeof raw.workspaces !== 'object' || Array.isArray(raw.workspaces)) throw Error()
      workspaces = {}
      for (const [key, val] of Object.entries(raw.workspaces)) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw Error()
        if (val !== undefined && val !== null) workspaces[key] = checkedWorkspace(val as Workspace)
      }
    }
    return {
      settings: migrateProfile(raw.settings),
      tokens: raw.tokens ?? {},
      ...(raw.inventory === undefined ? {} : { inventory: preferences(raw.inventory) }),
      ...(raw.workspace === undefined ? {} : { workspace: checkedWorkspace(raw.workspace) }),
      ...(profiles === undefined ? {} : { profiles }),
      ...(workspaces === undefined ? {} : { workspaces }),
    }
  } catch {
    throw Error('迁移口令错误或配置包已损坏')
  }
}
