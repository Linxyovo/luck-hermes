import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import type { BackupExportOptions, BackupExportResult, BackupImportResult } from '../shared/localDb'
import { checkedWorkspace, type Workspace } from '../shared/schedule'
import type { ProfilesState, StorageMode, StoreProfileEntry } from '../shared/types'
import { migrateProfile } from './auth'
import { assertSafeLocalStoragePath, LocalDbRegistry, resolveProfileDbPath } from './localDb'
import type { ProfileStore } from './profiles'
import { createZip, readZip, type ZipEntryInput } from './zipLite'

const BUNDLE_MAGIC = Buffer.from('LHB1', 'ascii')
const FORMAT_VERSION = 1
const MAX_BUNDLE_BYTES = 512 * 1024 * 1024
const MAX_ARCHIVE_FILE_BYTES = 32 * 1024 * 1024
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

type BundleManifestFile = {
  path: string
  sha256: string
  size: number
}

type BundleManifest = {
  formatVersion: number
  appVersion: string
  createdAt: string
  encrypted: boolean
  includeArchives: boolean
  activeProfileId: string
  profileIds: string[]
  files: BundleManifestFile[]
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  if (typeof password !== 'string' || password.length < 8 || password.length > 1024) {
    throw Error('迁移口令长度须为 8–1024 位')
  }
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 128 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  )
}

function collectSafeArchiveEntries(rootDir: string, zipPrefix: string, out: ZipEntryInput[], rel = ''): void {
  const dir = rel ? join(rootDir, rel) : rootDir
  if (!existsSync(dir)) return
  const st = lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) return
  for (const name of readdirSync(dir)) {
    if (!name || name === '.' || name === '..' || name.startsWith('.')) continue
    const full = join(dir, name)
    const entrySt = lstatSync(full)
    if (entrySt.isSymbolicLink()) continue
    const nextRel = rel ? `${rel}/${name}` : name
    if (entrySt.isDirectory()) {
      collectSafeArchiveEntries(rootDir, zipPrefix, out, nextRel)
    } else if (entrySt.isFile() && entrySt.size <= MAX_ARCHIVE_FILE_BYTES) {
      out.push({ name: `${zipPrefix}/${nextRel}`, data: readFileSync(full) })
    }
  }
}

export async function exportBackupPackage(params: {
  destPath: string
  userDir: string
  appVersion: string
  profileStore: ProfileStore
  localDbs: LocalDbRegistry
  options?: BackupExportOptions
}): Promise<BackupExportResult> {
  const cleanDest = assertSafeLocalStoragePath(params.destPath, '迁移包导出路径')
  if (!/\.lhpkg$/i.test(win32.basename(cleanDest))) {
    throw Error('迁移包文件名须以 .lhpkg 结尾')
  }
  const opts = params.options ?? {}
  const plain = opts.plain === true
  const password = typeof opts.password === 'string' ? opts.password : ''
  if (!plain && password.length < 8) {
    throw Error('请设置至少 8 位迁移口令，或显式勾选免密导出')
  }
  const includeArchives = opts.includeArchives === true

  const state = params.profileStore.state()
  const sandbox = mkdtempSync(join(tmpdir(), 'hermes-pkg-exp-'))
  try {
    const entries: ZipEntryInput[] = []

    // 1. Profiles metadata (never includes auth.json or plaintext passwords)
    entries.push({
      name: 'profiles.json',
      data: Buffer.from(JSON.stringify(state, null, 2), 'utf8'),
    })

    // 2. Clean VACUUM INTO SQLite snapshot + active_workspace.json per profile
    for (const prof of state.profiles) {
      const db = params.localDbs.get(prof.id, prof.settings, prof.storageMode)
      const snapFile = join(sandbox, `${prof.id}.store.db`)
      db.snapshotTo(snapFile)
      entries.push({
        name: `databases/${prof.id}/store.db`,
        data: readFileSync(snapFile),
      })

      const ws = params.profileStore.readWorkspace(prof.id)
      if (ws) {
        entries.push({
          name: `workspaces/${prof.id}/active_workspace.json`,
          data: Buffer.from(JSON.stringify(ws), 'utf8'),
        })
      }

      if (includeArchives) {
        const auditDir = params.profileStore.auditDir(prof.id)
        collectSafeArchiveEntries(auditDir, `archives/${prof.id}/leap_audit`, entries)
      }
    }

    const manifest: BundleManifest = {
      formatVersion: FORMAT_VERSION,
      appVersion: params.appVersion,
      createdAt: new Date().toISOString(),
      encrypted: !plain,
      includeArchives,
      activeProfileId: state.activeProfileId,
      profileIds: state.profiles.map((p) => p.id),
      files: entries.map((e) => ({
        path: e.name,
        sha256: sha256(e.data),
        size: e.data.length,
      })),
    }

    const allEntries: ZipEntryInput[] = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      ...entries,
    ]
    const zipBuf = createZip(allEntries)

    let envelope: Buffer
    if (plain) {
      const digest = createHash('sha256').update(zipBuf).digest()
      envelope = Buffer.concat([BUNDLE_MAGIC, Buffer.from([0x00]), digest, zipBuf])
    } else {
      const salt = randomBytes(16)
      const iv = randomBytes(12)
      const key = await deriveKey(password, salt)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([cipher.update(zipBuf), cipher.final()])
      envelope = Buffer.concat([BUNDLE_MAGIC, Buffer.from([0x01]), salt, iv, cipher.getAuthTag(), ciphertext])
    }

    mkdirSync(dirname(cleanDest), { recursive: true })
    const tmpOut = `${cleanDest}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmpOut, envelope, { flag: 'wx', mode: 0o600 })
    renameSync(tmpOut, cleanDest)

    return {
      saved: true,
      fileName: win32.basename(cleanDest),
      encrypted: !plain,
      profileCount: state.profiles.length,
      fileCount: manifest.files.length,
      sizeBytes: envelope.length,
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

function validateImportedProfiles(raw: unknown): ProfilesState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Error('数据包内 profiles.json 格式非法')
  }
  const obj = raw as Partial<ProfilesState>
  if (!Array.isArray(obj.profiles) || !obj.profiles.length || typeof obj.activeProfileId !== 'string') {
    throw Error('数据包内门店档案列表缺失')
  }
  const entries: StoreProfileEntry[] = []
  const seen = new Set<string>()
  for (const item of obj.profiles) {
    if (!item || typeof item !== 'object') throw Error('数据包内门店档案条目非法')
    const id = typeof item.id === 'string' && SAFE_ID_RE.test(item.id) ? item.id : ''
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const mode: StorageMode = item.storageMode === 'local_only' ? 'local_only' : 'google_sheets'
    if (!id || seen.has(id) || !name || name.length > 64) {
      throw Error('数据包内门店档案标识或名称非法')
    }
    seen.add(id)
    // Clear potentially incompatible absolute localDataDir from another machine so DB safely lands in userData
    const migrated = migrateProfile(item.settings)
    if (migrated.localDataDir) {
      try {
        assertSafeLocalStoragePath(migrated.localDataDir, '本地数据目录')
      } catch {
        migrated.localDataDir = ''
      }
    }
    entries.push({
      id,
      name,
      storageMode: mode,
      settings: migrated,
      createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
    })
  }
  if (!seen.has(obj.activeProfileId)) {
    throw Error('数据包 activeProfileId 未命中档案列表')
  }
  return { activeProfileId: obj.activeProfileId, profiles: entries }
}

function verifySqliteIntegrity(dbFile: string): void {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined
    const val = row ? String(Object.values(row)[0] ?? '') : ''
    if (val.toLowerCase() !== 'ok') {
      throw Error('数据包内 SQLite 完整性校验未通过')
    }
  } finally {
    db.close()
  }
}

export async function importBackupPackage(params: {
  filePath: string
  password?: string
  userDir: string
  profileStore: ProfileStore
  localDbs: LocalDbRegistry
  beforeReplaceHook?: () => void
}): Promise<BackupImportResult> {
  const cleanSrc = assertSafeLocalStoragePath(params.filePath, '迁移包路径')
  if (!existsSync(cleanSrc)) throw Error('迁移包文件不存在')
  const st = lstatSync(cleanSrc)
  if (st.isSymbolicLink() || !st.isFile()) throw Error('迁移包不允许为符号链接或目录')
  if (st.size < 37 || st.size > MAX_BUNDLE_BYTES) throw Error('迁移包文件大小非法')

  const raw = readFileSync(cleanSrc)
  if (!raw.subarray(0, 4).equals(BUNDLE_MAGIC)) {
    throw Error('不支持的迁移包格式（需要 .lhpkg 文件）')
  }
  const modeByte = raw[4]
  let zipBuf: Buffer
  let encrypted = false
  if (modeByte === 0x00) {
    if (raw.length < 37) throw Error('免密迁移包已截断损坏')
    const expectedDigest = raw.subarray(5, 37)
    zipBuf = raw.subarray(37)
    const actualDigest = createHash('sha256').update(zipBuf).digest()
    if (!actualDigest.equals(expectedDigest)) {
      throw Error('迁移包 SHA-256 完整性校验失败，文件可能已损坏或被篡改')
    }
  } else if (modeByte === 0x01) {
    encrypted = true
    if (raw.length < 49) throw Error('加密迁移包已截断损坏')
    const password = typeof params.password === 'string' ? params.password : ''
    if (!password) throw Error('该迁移包已加密，请输入迁移口令')
    try {
      const salt = raw.subarray(5, 21)
      const iv = raw.subarray(21, 33)
      const tag = raw.subarray(33, 49)
      const key = await deriveKey(password, salt)
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      zipBuf = Buffer.concat([decipher.update(raw.subarray(49)), decipher.final()])
    } catch {
      throw Error('迁移口令错误或迁移包已损坏')
    }
  } else {
    throw Error('未知的迁移包封装模式')
  }

  // Phase 1: Sandbox unpack + strict manifest & SHA-256 & SQLite integrity validation
  const entries = readZip(zipBuf)
  const manifestBuf = entries.get('manifest.json')
  if (!manifestBuf) throw Error('迁移包缺少 manifest.json')
  let manifest: BundleManifest
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8')) as BundleManifest
  } catch {
    throw Error('迁移包 manifest.json 解析失败')
  }
  if (!manifest || manifest.formatVersion !== FORMAT_VERSION || !Array.isArray(manifest.files)) {
    throw Error('不支持的迁移包版本号或清单结构')
  }

  for (const item of manifest.files) {
    if (!item || typeof item.path !== 'string' || typeof item.sha256 !== 'string') {
      throw Error('迁移包清单条目非法')
    }
    const content = entries.get(item.path)
    if (!content) {
      throw Error(`迁移包缺少声明文件：${item.path}`)
    }
    if (content.length !== item.size || sha256(content) !== item.sha256) {
      throw Error(`迁移包文件校验和不匹配：${item.path}`)
    }
  }

  const profilesBuf = entries.get('profiles.json')
  if (!profilesBuf) throw Error('迁移包缺少 profiles.json')
  const validatedProfiles = validateImportedProfiles(JSON.parse(profilesBuf.toString('utf8')))

  const workspaces = new Map<string, Workspace>()
  for (const prof of validatedProfiles.profiles) {
    const wsBuf = entries.get(`workspaces/${prof.id}/active_workspace.json`)
    if (wsBuf) {
      workspaces.set(prof.id, checkedWorkspace(JSON.parse(wsBuf.toString('utf8')) as Workspace))
    }
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'hermes-pkg-imp-'))
  const stagedDbs = new Map<string, string>()
  try {
    for (const prof of validatedProfiles.profiles) {
      const dbBuf = entries.get(`databases/${prof.id}/store.db`)
      if (!dbBuf) continue
      const staged = join(sandbox, `${prof.id}.store.db`)
      writeFileSync(staged, dbBuf, { mode: 0o600 })
      verifySqliteIntegrity(staged)
      stagedDbs.set(prof.id, staged)
    }

    // Phase 2: Snapshot live state for atomic rollback before replacing anything
    params.localDbs.closeAll()
    const rollbackDir = join(sandbox, 'rollback')
    mkdirSync(rollbackDir, { recursive: true })
    const prevProfiles = params.profileStore.state()
    const prevWorkspaces = params.profileStore.exportWorkspaces()
    const prevDbBackups: { livePath: string; backupPath: string }[] = []

    const backupLiveDb = (livePath: string, tag: string) => {
      for (const suffix of ['', '-wal', '-shm']) {
        const src = livePath + suffix
        if (existsSync(src)) {
          const dst = join(rollbackDir, `${tag}${suffix}`)
          copyFileSync(src, dst)
          prevDbBackups.push({ livePath: src, backupPath: dst })
        }
      }
    }

    for (const prof of prevProfiles.profiles) {
      try {
        const { file } = resolveProfileDbPath(params.userDir, prof.id, prof.settings.localDataDir)
        backupLiveDb(file, `prev_${prof.id}`)
      } catch {
        /* ignore invalid legacy path during rollback capture */
      }
    }
    for (const prof of validatedProfiles.profiles) {
      const { file } = resolveProfileDbPath(params.userDir, prof.id, prof.settings.localDataDir)
      if (!prevDbBackups.some((b) => b.livePath === file)) {
        backupLiveDb(file, `target_${prof.id}`)
      }
    }

    // Phase 3: Apply restored files with full rollback on any error
    try {
      params.beforeReplaceHook?.()

      for (const prof of validatedProfiles.profiles) {
        const staged = stagedDbs.get(prof.id)
        if (!staged) continue
        const { dir, file } = resolveProfileDbPath(params.userDir, prof.id, prof.settings.localDataDir)
        mkdirSync(dir, { recursive: true })
        for (const suffix of ['-wal', '-shm']) {
          if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
        }
        const tmpDb = `${file}.${randomBytes(6).toString('hex')}.tmp`
        copyFileSync(staged, tmpDb)
        renameSync(tmpDb, file)
      }

      for (const [key, content] of entries.entries()) {
        if (!key.startsWith('archives/')) continue
        const parts = key.split('/')
        const pid = parts[1]
        if (!pid || !SAFE_ID_RE.test(pid) || parts[2] !== 'leap_audit' || parts.length < 4) continue
        const relRest = parts.slice(3).join('/')
        const targetAudit = join(params.profileStore.auditDir(pid), relRest)
        assertSafeLocalStoragePath(targetAudit, '归档恢复路径')
        mkdirSync(dirname(targetAudit), { recursive: true })
        writeFileSync(targetAudit, content, { mode: 0o600 })
      }

      params.profileStore.replaceAll(validatedProfiles)
      for (const [pid, ws] of workspaces.entries()) {
        params.profileStore.writeWorkspace(pid, ws)
      }

      // Warm open the active profile DB to confirm post-import readiness
      const active = params.profileStore.active()
      params.localDbs.get(active.id, active.settings, active.storageMode)
    } catch (applyErr) {
      // Full rollback of databases, profiles, and workspaces
      params.localDbs.closeAll()
      for (const { livePath, backupPath } of prevDbBackups) {
        try {
          mkdirSync(dirname(livePath), { recursive: true })
          copyFileSync(backupPath, livePath)
        } catch { /* best-effort rollback */ }
      }
      try {
        params.profileStore.replaceAll(prevProfiles)
        for (const [pid, ws] of Object.entries(prevWorkspaces)) {
          params.profileStore.writeWorkspace(pid, ws)
        }
      } catch { /* best-effort rollback */ }
      throw applyErr
    }

    return {
      imported: true,
      fileName: win32.basename(cleanSrc),
      encrypted,
      profileCount: validatedProfiles.profiles.length,
      activeProfileId: validatedProfiles.activeProfileId,
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}
