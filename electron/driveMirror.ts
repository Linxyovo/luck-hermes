import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  DriveMirrorConfig,
  DriveMirrorFrequency,
  DriveMirrorRunResult,
} from '../shared/localDb'
import { exportBackupPackage } from './backupBundle'
import { assertSafeLocalStoragePath, type LocalDbRegistry } from './localDb'
import type { ProfileStore } from './profiles'

export const MIRROR_KEEP_COUNT = 5
export const MIRROR_FILE_RE = /^luck-hermes-mirror-\d{8}-\d{6}\.lhpkg$/

function isInside(root: string, target: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normTarget = process.platform === 'win32' ? target.toLowerCase() : target
  const diff = relative(normRoot, normTarget)
  return diff === '' || (!diff.startsWith('..' + sep) && diff !== '..' && !isAbsolute(diff))
}

function formatStamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  )
}

/**
 * Pure schedule check for automatic Drive mirror frequency.
 */
export function isMirrorDue(
  frequency: DriveMirrorFrequency,
  lastBackupAt: string | null,
  nowMs = Date.now(),
): boolean {
  if (frequency === 'manual') return false
  if (!lastBackupAt) return true
  const prevMs = Date.parse(lastBackupAt)
  if (!Number.isFinite(prevMs)) return true
  const intervalMs = frequency === 'daily' ? 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000
  return nowMs - prevMs >= intervalMs
}

/**
 * Validate Google Drive mirror target directory:
 * - Local absolute path, not inside F:\Luckin
 * - Must exist, be a real directory (no symlink / NTFS junction), and be writable
 * - Must NOT contain or be contained inside any local data directory / userData root
 */
export function validateDriveMirrorDir(targetDir: string, forbiddenRoots: string[]): string {
  const safe = assertSafeLocalStoragePath(targetDir, 'Drive 镜像目标目录')
  if (!existsSync(safe)) {
    throw Error('Drive 镜像目标目录不存在，请先确认本地 Google Drive 同步目录已挂载')
  }
  const st = lstatSync(safe)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Error('Drive 镜像目标目录不允许为符号链接或非目录')
  }
  const realTarget = realpathSync.native(safe)
  try {
    accessSync(realTarget, constants.W_OK)
  } catch {
    throw Error('Drive 镜像目标目录不可写，请检查目录权限')
  }

  for (const rawRoot of forbiddenRoots) {
    const trimmed = typeof rawRoot === 'string' ? rawRoot.trim() : ''
    if (!trimmed) continue
    const normRoot = existsSync(trimmed) ? realpathSync.native(trimmed) : resolve(trimmed)
    if (isInside(normRoot, realTarget) || isInside(realTarget, normRoot)) {
      throw Error('镜像目标目录不可与本地数据目录互相包含，请选择独立的 Drive 同步目录')
    }
  }
  return realTarget
}

/**
 * Keep only the newest `keepCount` mirror bundles in `targetDir`,
 * safely deleting older regular non-symlink mirror `.lhpkg` files.
 */
export function pruneOldMirrors(targetDir: string, keepCount = MIRROR_KEEP_COUNT): number {
  const keep = Math.max(1, Math.floor(keepCount))
  const entries = readdirSync(targetDir)
    .filter((name) => MIRROR_FILE_RE.test(name))
    .map((name) => {
      const full = join(targetDir, name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink() || !st.isFile()) return null
        return { name, full, mtimeMs: st.mtimeMs }
      } catch {
        return null
      }
    })
    .filter((x): x is { name: string; full: string; mtimeMs: number } => x !== null)
    .sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs)

  let pruned = 0
  for (const old of entries.slice(keep)) {
    try {
      rmSync(old.full, { force: true })
      pruned++
    } catch {
      /* best-effort prune */
    }
  }
  return pruned
}

/**
 * Execute an atomic Drive mirror backup using `exportBackupPackage` (VACUUM INTO),
 * verify size & SHA-256, atomically rename into the Drive folder, prune to latest 5,
 * and persist sanitized status metadata (never storing plaintext passwords).
 */
export async function runDriveMirrorBackup(params: {
  targetDir: string
  forbiddenRoots: string[]
  userDir: string
  appVersion: string
  profileStore: ProfileStore
  localDbs: LocalDbRegistry
  password?: string
  now?: Date
  keepCount?: number
}): Promise<DriveMirrorRunResult> {
  const now = params.now ?? new Date()
  const backedUpAt = now.toISOString()
  const active = params.profileStore.active()
  const activeDb = params.localDbs.get(active.id, active.settings, active.storageMode)

  try {
    const validTarget = validateDriveMirrorDir(params.targetDir, params.forbiddenRoots)
    const finalName = `luck-hermes-mirror-${formatStamp(now)}.lhpkg`
    const finalPath = join(validTarget, finalName)
    const tmpName = `.hermes-mirror-${randomBytes(6).toString('hex')}.lhpkg`
    const tmpPath = join(validTarget, tmpName)

    const pw = typeof params.password === 'string' ? params.password : ''
    try {
      await exportBackupPackage({
        destPath: tmpPath,
        userDir: params.userDir,
        appVersion: params.appVersion,
        profileStore: params.profileStore,
        localDbs: params.localDbs,
        options: pw ? { password: pw, plain: false, includeArchives: false } : { plain: true, includeArchives: false },
      })

      const st = statSync(tmpPath)
      if (!st.isFile() || st.size < 37) {
        throw Error('镜像备份文件校验失败：文件体积异常')
      }
      const digest = createHash('sha256').update(readFileSync(tmpPath)).digest('hex')
      renameSync(tmpPath, finalPath)
      const prunedCount = pruneOldMirrors(validTarget, params.keepCount ?? MIRROR_KEEP_COUNT)

      activeDb.setDriveMirrorConfig({
        targetDir: validTarget,
        encrypted: Boolean(pw),
        lastBackupAt: backedUpAt,
        lastBackupFile: finalName,
        lastStatus: 'ok',
        lastError: '',
      })

      return {
        ok: true,
        fileName: finalName,
        sizeBytes: st.size,
        sha256: digest,
        prunedCount,
        backedUpAt,
      }
    } catch (innerErr) {
      try {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true })
      } catch { /* ignore */ }
      throw innerErr
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '镜像备份失败'
    try {
      activeDb.setDriveMirrorConfig({
        lastStatus: 'error',
        lastError: msg,
      })
    } catch { /* ignore */ }
    return {
      ok: false,
      backedUpAt,
      error: msg,
    }
  }
}

export function normalizeMirrorConfigPatch(
  patch: Partial<Pick<DriveMirrorConfig, 'targetDir' | 'frequency' | 'encrypted'>>,
  forbiddenRoots: string[],
): Partial<Pick<DriveMirrorConfig, 'targetDir' | 'frequency' | 'encrypted'>> {
  const out: Partial<Pick<DriveMirrorConfig, 'targetDir' | 'frequency' | 'encrypted'>> = {}
  if (patch.targetDir !== undefined) {
    const trimmed = String(patch.targetDir ?? '').trim()
    out.targetDir = trimmed ? validateDriveMirrorDir(trimmed, forbiddenRoots) : ''
  }
  if (patch.frequency !== undefined) {
    if (patch.frequency !== 'manual' && patch.frequency !== 'daily' && patch.frequency !== 'weekly') {
      throw Error('镜像备份频率参数无效')
    }
    out.frequency = patch.frequency
  }
  if (patch.encrypted !== undefined) {
    out.encrypted = Boolean(patch.encrypted)
  }
  return out
}
