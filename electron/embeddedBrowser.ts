import { randomUUID } from 'node:crypto'
import { BrowserWindow, session } from 'electron'

const SAFE_PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const EPHEMERAL_PARTITION_RE = /^hermes-ephemeral-[A-Za-z0-9-]{8,64}$/

const PORTAL_URLS: Record<'leap' | 'compass', string> = {
  leap: 'https://leap.lkcoffee.com/',
  compass: 'https://compass.lkcoffee.com/',
}

const ALLOWED_HOST_SUFFIXES = [
  'lkcoffee.com',
  'luckincoffee.com',
] as const

export type EmbeddedBrowserTarget = 'leap' | 'compass'

export type EmbeddedBrowserStatus = {
  open: boolean
  profileId: string
  partition: string
  currentHost: string
  target: EmbeddedBrowserTarget | null
}

/**
 * Pure URL whitelist validator for the isolated embedded login window.
 * Fail-Closed: only permits HTTPS origins on official business portal domains.
 */
export function isAllowedEmbeddedUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    if (!host) return false
    return ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix))
  } catch {
    return false
  }
}

export function buildEmbeddedPartition(profileId: string): string {
  const clean = String(profileId ?? '').trim()
  if (!SAFE_PROFILE_ID_RE.test(clean)) {
    throw Error('门店档案 ID 非法，无法建立隔离浏览分区')
  }
  return `persist:hermes-web-${clean}`
}

/**
 * Ephemeral in-memory session partition for capturing reference baselines from another store.
 * Strictly NEVER carries a `persist:` prefix so cookies/tokens never persist to disk or pollute the active store.
 */
export function buildEphemeralPartition(token?: string): string {
  const raw = (token ?? randomUUID()).replace(/[^A-Za-z0-9-]/g, '')
  const suffix = raw.length >= 8 ? raw.slice(0, 36) : randomUUID()
  const partition = `hermes-ephemeral-${suffix}`
  if (!isEphemeralPartition(partition)) {
    throw Error('临时内存分区名非法')
  }
  return partition
}

export function isEphemeralPartition(partition: string): boolean {
  return (
    typeof partition === 'string' &&
    !partition.startsWith('persist:') &&
    EPHEMERAL_PARTITION_RE.test(partition)
  )
}

export type EphemeralSessionLike = {
  clearStorageData: () => Promise<void>
  clearCache: () => Promise<void>
  clearAuthCache: () => Promise<void>
}

export type EphemeralWindowStatus = {
  open: boolean
  partition: string
  ephemeral: true
  currentHost: string
}

/**
 * Forcefully wipes storage, HTTP cache, and auth cache for an ephemeral session.
 */
export async function cleanupEphemeralSession(ses: EphemeralSessionLike): Promise<void> {
  await Promise.allSettled([
    ses.clearStorageData(),
    ses.clearCache(),
    ses.clearAuthCache(),
  ])
}

/**
 * Hardened embedded login window:
 * - Dedicated persistent partition per store profile (`persist:hermes-web-<profileId>`)
 * - NO preload script, contextIsolation=true, nodeIntegration=false, sandbox=true, webviewTag=false
 * - Strict domain whitelist on navigation and popup requests
 */
export class EmbeddedBrowserManager {
  private win: BrowserWindow | null = null
  private activeProfileId = ''
  private activeTarget: EmbeddedBrowserTarget | null = null
  private ephemeralWin: BrowserWindow | null = null
  private ephemeralPartition = ''
  private ephemeralSession: EphemeralSessionLike | null = null

  open(profileId: string, target: EmbeddedBrowserTarget = 'leap', iconPath?: string): EmbeddedBrowserStatus {
    if (target !== 'leap' && target !== 'compass') {
      throw Error('无效的内置登录目标')
    }
    const partition = buildEmbeddedPartition(profileId)
    const targetUrl = PORTAL_URLS[target]
    if (!isAllowedEmbeddedUrl(targetUrl)) {
      throw Error('目标登录地址不在白名单内')
    }

    if (this.win && !this.win.isDestroyed()) {
      if (this.activeProfileId === profileId) {
        if (this.win.isMinimized()) this.win.restore()
        this.win.show()
        this.win.focus()
        if (this.activeTarget !== target) {
          this.activeTarget = target
          void this.win.loadURL(targetUrl)
        }
        return this.status(profileId)
      }
      this.close()
    }

    const ses = session.fromPartition(partition)
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))

    const child = new BrowserWindow({
      width: 1220,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      title: `Luck Hermes · 内置业务登录 (${target === 'compass' ? '指南针' : 'LEAP'})`,
      backgroundColor: '#FFFFFF',
      icon: iconPath,
      autoHideMenuBar: true,
      webPreferences: {
        partition,
        preload: undefined,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    child.setMenuBarVisibility(false)
    child.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedEmbeddedUrl(url)) {
        void child.loadURL(url)
      }
      return { action: 'deny' }
    })
    child.webContents.on('will-navigate', (event, url) => {
      if (!isAllowedEmbeddedUrl(url)) {
        event.preventDefault()
      }
    })
    child.on('closed', () => {
      if (this.win === child) {
        this.win = null
        this.activeTarget = null
      }
    })

    this.win = child
    this.activeProfileId = profileId
    this.activeTarget = target
    void child.loadURL(targetUrl)
    return this.status(profileId)
  }

  status(profileId: string): EmbeddedBrowserStatus {
    const partition = buildEmbeddedPartition(profileId)
    const isOpen = Boolean(this.win && !this.win.isDestroyed() && this.activeProfileId === profileId)
    let currentHost = ''
    if (isOpen && this.win) {
      try {
        currentHost = new URL(this.win.webContents.getURL()).hostname
      } catch {
        currentHost = ''
      }
    }
    return {
      open: isOpen,
      profileId,
      partition,
      currentHost,
      target: isOpen ? this.activeTarget : null,
    }
  }

  openEphemeralReferenceWindow(
    target: EmbeddedBrowserTarget = 'leap',
    iconPath?: string,
  ): EphemeralWindowStatus {
    if (target !== 'leap' && target !== 'compass') {
      throw Error('无效的参考采集目标')
    }
    const targetUrl = PORTAL_URLS[target]
    if (!isAllowedEmbeddedUrl(targetUrl)) {
      throw Error('参考采集地址不在白名单内')
    }
    if (this.ephemeralWin && !this.ephemeralWin.isDestroyed()) {
      if (this.ephemeralWin.isMinimized()) this.ephemeralWin.restore()
      this.ephemeralWin.show()
      this.ephemeralWin.focus()
      return this.ephemeralStatus()
    }

    const partition = buildEphemeralPartition()
    const ses = session.fromPartition(partition)
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))

    const child = new BrowserWindow({
      width: 1180,
      height: 780,
      minWidth: 920,
      minHeight: 620,
      title: 'Luck Hermes · 用完即焚参考基线采集窗（不留存登录态）',
      backgroundColor: '#FFFFFF',
      icon: iconPath,
      autoHideMenuBar: true,
      webPreferences: {
        partition,
        preload: undefined,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    child.setMenuBarVisibility(false)
    child.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedEmbeddedUrl(url)) {
        void child.loadURL(url)
      }
      return { action: 'deny' }
    })
    child.webContents.on('will-navigate', (event, url) => {
      if (!isAllowedEmbeddedUrl(url)) {
        event.preventDefault()
      }
    })
    child.on('closed', () => {
      if (this.ephemeralWin === child) {
        const toClean = this.ephemeralSession
        this.ephemeralWin = null
        this.ephemeralPartition = ''
        this.ephemeralSession = null
        if (toClean) void cleanupEphemeralSession(toClean)
      }
    })

    this.ephemeralWin = child
    this.ephemeralPartition = partition
    this.ephemeralSession = ses
    void child.loadURL(targetUrl)
    return this.ephemeralStatus()
  }

  ephemeralStatus(): EphemeralWindowStatus {
    const isOpen = Boolean(this.ephemeralWin && !this.ephemeralWin.isDestroyed())
    let currentHost = ''
    if (isOpen && this.ephemeralWin) {
      try {
        currentHost = new URL(this.ephemeralWin.webContents.getURL()).hostname
      } catch {
        currentHost = ''
      }
    }
    return {
      open: isOpen,
      partition: isOpen ? this.ephemeralPartition : '',
      ephemeral: true,
      currentHost,
    }
  }

  async closeEphemeralReferenceWindow(): Promise<EphemeralWindowStatus> {
    const toClean = this.ephemeralSession
    const child = this.ephemeralWin
    this.ephemeralWin = null
    this.ephemeralPartition = ''
    this.ephemeralSession = null
    if (child && !child.isDestroyed()) {
      child.destroy()
    }
    if (toClean) {
      await cleanupEphemeralSession(toClean)
    }
    return { open: false, partition: '', ephemeral: true, currentHost: '' }
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy()
    }
    this.win = null
    this.activeProfileId = ''
    this.activeTarget = null
    void this.closeEphemeralReferenceWindow()
  }
}
