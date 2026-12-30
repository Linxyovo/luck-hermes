import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { parseReviewSnapshot, type ReviewSnapshotResult } from '../shared/review'
import type { Settings } from '../shared/types'

export const MAX_REVIEW_SNAPSHOT_BYTES = 10 * 1024 * 1024
export const REVIEW_SNAPSHOT_FILE = 'hermes_review_snapshot.json'

function isInside(root: string, target: string): boolean {
  const diff = relative(root, target)
  return diff === '' || (!diff.startsWith('..' + sep) && diff !== '..' && !isAbsolute(diff))
}

function buildCandidates(
  settings: Pick<Settings, 'dataWorkDir' | 'scriptDir'>,
): { dir: string; source: 'dataWorkDir' | 'scriptDir' }[] {
  const out: { dir: string; source: 'dataWorkDir' | 'scriptDir' }[] = []
  const seen = new Set<string>()
  for (const [source, raw] of [
    ['dataWorkDir', settings.dataWorkDir],
    ['scriptDir', settings.scriptDir],
  ] as const) {
    const dir = typeof raw === 'string' ? raw.trim() : ''
    if (!dir) continue
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ dir, source })
  }
  return out
}

export function readReviewSnapshot(
  settings: Pick<Settings, 'dataWorkDir' | 'scriptDir'>,
): ReviewSnapshotResult {
  const candidates = buildCandidates(settings)
  if (!candidates.length) {
    return {
      ok: false,
      code: 'unconfigured',
      message: '尚未配置本地工作区目录，请前往系统设置填写本地数据工作目录或脚本目录。',
    }
  }

  for (const { dir, source } of candidates) {
    try {
      if (!existsSync(dir)) continue

      const rootStat = lstatSync(dir)
      if (rootStat.isSymbolicLink()) {
        return {
          ok: false,
          code: 'invalid',
          message: '工作区目录为符号链接，已拒绝读取。',
        }
      }
      if (!rootStat.isDirectory()) continue

      const realRoot = realpathSync.native(dir)
      const outDir = join(realRoot, 'output')
      if (!existsSync(outDir)) continue

      const outStat = lstatSync(outDir)
      if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
        return {
          ok: false,
          code: 'invalid',
          message: 'output 目录为符号链接或非常规目录，已拒绝读取。',
        }
      }
      const realOut = realpathSync.native(outDir)
      if (!isInside(realRoot, realOut)) {
        return {
          ok: false,
          code: 'invalid',
          message: 'output 目录越界指向工作区外部，已拒绝读取。',
        }
      }

      const filePath = join(realOut, REVIEW_SNAPSHOT_FILE)
      if (!existsSync(filePath)) continue

      const fileStat = lstatSync(filePath)
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        return {
          ok: false,
          code: 'invalid',
          message: '审单快照为符号链接或非常规文件，已拒绝读取。',
        }
      }
      const realFile = realpathSync.native(filePath)
      if (!isInside(realRoot, realFile)) {
        return {
          ok: false,
          code: 'invalid',
          message: '审单快照路径越界，已拒绝读取。',
        }
      }
      if (fileStat.size > MAX_REVIEW_SNAPSHOT_BYTES) {
        return {
          ok: false,
          code: 'invalid',
          message: '审单快照超过 10MB 体积上限，已拒绝读取。',
        }
      }

      const text = readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '')
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(text)
      } catch {
        return {
          ok: false,
          code: 'invalid',
          message: '审单快照 JSON 格式损坏，无法解析。',
        }
      }

      const validated = parseReviewSnapshot(parsedJson)
      if (!validated.ok) {
        return {
          ok: false,
          code: 'invalid',
          message: validated.reason,
        }
      }
      return { ok: true, source, snapshot: validated.snapshot }
    } catch {
      return {
        ok: false,
        code: 'io_error',
        message: '读取审单快照时发生文件系统异常，请检查目录权限。',
      }
    }
  }

  return {
    ok: false,
    code: 'missing',
    message:
      '已配置工作区，但尚未生成审单快照（output/hermes_review_snapshot.json）。内置 LEAP 同步仅更新云端 99/97，需运行外部趋势刷新脚本或导入快照文件。',
  }
}
