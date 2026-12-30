import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import defaults from '../config/defaults.json'
import { legacyCycleFromDeliveryDays, normalizeDeliveryDays, normalizeLeadDays } from '../shared/delivery'
import { checkedWorkspace, type Workspace } from '../shared/schedule'
import type { ProfilesState, Settings, StorageMode, StoreProfileEntry } from '../shared/types'
import { migrateProfile, read, store } from './auth'

function safeProfileId(id: string): string {
  const value = String(id ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw Error('门店档案 ID 无效')
  return value
}

function validStorageMode(mode: unknown): StorageMode {
  if (mode === undefined || mode === 'google_sheets') return 'google_sheets'
  if (mode === 'local_only') return 'local_only'
  throw Error('存储模式无效')
}

export class ProfileStore {
  private readonly profilesFile: string
  private readonly legacySettingsFile: string
  private data: ProfilesState

  constructor(private readonly userDir: string) {
    this.profilesFile = join(userDir, 'profiles.json')
    this.legacySettingsFile = join(userDir, 'settings.json')
    this.data = this.load()
  }

  private hasExistingMiniConsoleConfig(): boolean {
    const miniFile = join(this.userDir, 'mini_console_config.json')
    if (!existsSync(miniFile)) return false
    try {
      const raw = read<Record<string, unknown> | null>(miniFile, null)
      if (!raw || typeof raw !== 'object') return false
      return Boolean(
        (typeof raw.keysDir === 'string' && raw.keysDir.trim()) ||
          (typeof raw.xlsxPath === 'string' && raw.xlsxPath.trim()),
      )
    } catch {
      return false
    }
  }

  private load(): ProfilesState {
    const legacyMiniConfigured = this.hasExistingMiniConsoleConfig()
    const existing = read<unknown>(this.profilesFile, null)
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      const raw = existing as Partial<ProfilesState>
      if (Array.isArray(raw.profiles) && raw.profiles.length > 0) {
        const entries: StoreProfileEntry[] = []
        const seen = new Set<string>()
        for (const item of raw.profiles) {
          if (!item || typeof item !== 'object') continue
          let id: string
          try { id = safeProfileId(item.id) } catch { continue }
          if (seen.has(id)) continue
          seen.add(id)
          const settings = migrateProfile(item.settings ?? defaults)
          if (settings.showMiniConsole === undefined && legacyMiniConfigured) {
            settings.showMiniConsole = true
          }
          const name = (typeof item.name === 'string' && item.name.trim()) || settings.storeName || '默认门店'
          const storageMode = item.storageMode === 'local_only' ? 'local_only' : 'google_sheets'
          entries.push({
            id,
            name: name.slice(0, 64),
            storageMode,
            settings,
            createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
            updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
          })
        }
        if (entries.length > 0) {
          const activeId = entries.some((p) => p.id === raw.activeProfileId) ? raw.activeProfileId! : entries[0].id
          return { activeProfileId: activeId, profiles: entries }
        }
      }
    }
    // Seamless migration from single-store settings.json (v0.1 ~ v0.3.13 / M2)
    const legacy = migrateProfile(read(this.legacySettingsFile, defaults))
    if (legacy.showMiniConsole === undefined && legacyMiniConfigured) {
      legacy.showMiniConsole = true
    }
    const now = Date.now()
    const migrated: ProfilesState = {
      activeProfileId: 'default',
      profiles: [
        {
          id: 'default',
          name: (legacy.storeName || '默认门店').slice(0, 64),
          storageMode: 'google_sheets',
          settings: legacy,
          createdAt: now,
          updatedAt: now,
        },
      ],
    }
    mkdirSync(this.userDir, { recursive: true })
    store(this.profilesFile, migrated)
    return migrated
  }

  private persistState() {
    mkdirSync(this.userDir, { recursive: true })
    store(this.profilesFile, this.data)
    const active = this.active()
    store(this.legacySettingsFile, active.settings)
  }

  state(): ProfilesState {
    return structuredClone(this.data)
  }

  active(): StoreProfileEntry {
    return this.data.profiles.find((p) => p.id === this.data.activeProfileId) ?? this.data.profiles[0]
  }

  activeSettings(): Settings {
    return this.active().settings
  }

  saveActiveSettings(checked: Settings): Settings {
    const entry = this.active()
    entry.settings = checked
    if (checked.storeName && (!entry.name || entry.name === '默认门店')) {
      entry.name = checked.storeName.slice(0, 64)
    }
    entry.updatedAt = Date.now()
    this.persistState()
    return checked
  }

  initializeFirstStore(input: {
    storeName: string
    deliveryDays: number[]
    leadDays?: number
    localDataDir?: string
  }): { profiles: ProfilesState; settings: Settings } {
    const cleanName = typeof input.storeName === 'string' ? input.storeName.trim() : ''
    if (!cleanName || cleanName.length > 64) throw Error('门店名称须为 1–64 个字符')
    const days = normalizeDeliveryDays(input.deliveryDays)
    const leadDays = normalizeLeadDays(input.leadDays)
    const entry = this.active()
    const nextSettings = migrateProfile({
      ...entry.settings,
      storeName: cleanName,
      deliveryDays: days,
      deliveryCycle: legacyCycleFromDeliveryDays(days),
      leadDays,
      localDataDir: input.localDataDir?.trim() || '',
      showMiniConsole: false,
    })
    entry.name = cleanName
    entry.storageMode = 'local_only'
    entry.settings = nextSettings
    entry.updatedAt = Date.now()
    this.persistState()
    return { profiles: this.state(), settings: nextSettings }
  }

  create(
    name: string,
    storageMode: StorageMode = 'local_only',
    extra?: { deliveryDays?: number[]; leadDays?: number; localDataDir?: string },
  ): { profiles: ProfilesState; settings: Settings } {
    const cleanName = typeof name === 'string' ? name.trim() : ''
    if (!cleanName || cleanName.length > 64) throw Error('门店名称须为 1–64 个字符')
    const mode = validStorageMode(storageMode)
    const cur = this.activeSettings()
    const id = 'store_' + randomBytes(4).toString('hex')
    const now = Date.now()
    const days = extra?.deliveryDays ? normalizeDeliveryDays(extra.deliveryDays) : [1, 3, 5]
    const leadDays = normalizeLeadDays(extra?.leadDays)
    const seeded: Settings = migrateProfile({
      ...defaults,
      storeName: cleanName,
      deliveryDays: days,
      deliveryCycle: legacyCycleFromDeliveryDays(days),
      leadDays,
      localDataDir: extra?.localDataDir?.trim() || '',
      showMiniConsole: false,
      scriptDir: '',
      dataWorkDir: '',
      inventorySheetId: '',
      lossSheetId: '',
      recipeSheetId: '',
      overview: '',
      loss: '',
      orders: '',
      python: cur.python,
      chrome: cur.chrome,
      antigravity: cur.antigravity,
      gsheetsBinPath: cur.gsheetsBinPath,
    })
    this.data.profiles.push({
      id,
      name: cleanName,
      storageMode: mode,
      settings: seeded,
      createdAt: now,
      updatedAt: now,
    })
    this.data.activeProfileId = id
    this.persistState()
    return { profiles: this.state(), settings: seeded }
  }

  switch(profileId: string): { profiles: ProfilesState; settings: Settings } {
    const id = safeProfileId(profileId)
    const target = this.data.profiles.find((p) => p.id === id)
    if (!target) throw Error('未找到指定门店档案')
    this.data.activeProfileId = target.id
    this.persistState()
    return { profiles: this.state(), settings: target.settings }
  }

  delete(profileId: string): { profiles: ProfilesState; settings: Settings } {
    const id = safeProfileId(profileId)
    if (this.data.profiles.length <= 1) throw Error('至少保留一个门店档案')
    const next = this.data.profiles.filter((p) => p.id !== id)
    if (next.length === this.data.profiles.length) throw Error('未找到指定门店档案')
    this.data.profiles = next
    if (!next.some((p) => p.id === this.data.activeProfileId)) {
      this.data.activeProfileId = next[0].id
    }
    this.persistState()
    return { profiles: this.state(), settings: this.activeSettings() }
  }

  setStorageMode(profileId: string, storageMode: StorageMode): ProfilesState {
    const id = safeProfileId(profileId)
    const mode = validStorageMode(storageMode)
    const target = this.data.profiles.find((p) => p.id === id)
    if (!target) throw Error('未找到指定门店档案')
    target.storageMode = mode
    target.updatedAt = Date.now()
    this.persistState()
    return this.state()
  }

  replaceAll(next: ProfilesState): Settings {
    if (!next.profiles.length) throw Error('门店档案列表为空')
    const activeId = next.profiles.some((p) => p.id === next.activeProfileId)
      ? next.activeProfileId
      : next.profiles[0].id
    this.data = {
      activeProfileId: activeId,
      profiles: next.profiles.map((p) => ({
        ...p,
        id: safeProfileId(p.id),
        storageMode: validStorageMode(p.storageMode),
      })),
    }
    this.persistState()
    return this.activeSettings()
  }

  schedulePath(profileId = this.active().id): string {
    const id = safeProfileId(profileId)
    return id === 'default'
      ? join(this.userDir, 'active_workspace.json')
      : join(this.userDir, 'profiles', id, 'active_workspace.json')
  }

  auditDir(profileId = this.active().id): string {
    const id = safeProfileId(profileId)
    return id === 'default'
      ? join(this.userDir, 'leap_audit')
      : join(this.userDir, 'profiles', id, 'leap_audit')
  }

  readWorkspace(profileId = this.active().id): Workspace | undefined {
    const id = safeProfileId(profileId)
    const primary = this.schedulePath(id)
    const fallback = id === 'default' ? join(this.userDir, 'schedule.json') : ''
    const raw =
      read<Workspace | undefined>(primary, undefined) ??
      (fallback ? read<Workspace | undefined>(fallback, undefined) : undefined)
    return raw ? checkedWorkspace(raw) : undefined
  }

  writeWorkspace(profileId: string, ws: Workspace): void {
    const target = this.schedulePath(profileId)
    mkdirSync(dirname(target), { recursive: true })
    store(target, checkedWorkspace(ws))
  }

  exportWorkspaces(): Record<string, Workspace> {
    const out: Record<string, Workspace> = {}
    for (const p of this.data.profiles) {
      try {
        const ws = this.readWorkspace(p.id)
        if (ws) out[p.id] = ws
      } catch {
        /* skip unreadable profile workspace */
      }
    }
    return out
  }
}
