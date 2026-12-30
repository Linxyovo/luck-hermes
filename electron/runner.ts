import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import type { BrowserKind, BrowserProbeInfo, Check, CheckpointRun, Line, Run, Settings } from '../shared/types'
import { firstBrokenNode, isCompletedLocked, yesterdayText } from '../shared/checkpoints'
import type { CheckpointStore } from './checkpoints'
import { read, store } from './auth'
import { redact, writeReport, type RedactContext } from './diagnostics'

export function inferBrowserKindFromPath(exePath: string): BrowserKind {
  const base = win32.basename((exePath || '').trim()).toLowerCase()
  if (base === 'msedge.exe') return 'edge'
  if (base === 'chrome.exe') return 'chrome'
  return base ? 'custom' : 'none'
}

export function detectSystemBrowser(
  customPath?: string,
  hasFile: (p: string) => boolean = existsSync,
  env: Record<string, string | undefined> = process.env,
): { kind: BrowserKind; path: string } | null {
  const custom = (customPath || '').trim()
  if (custom) {
    if (hasFile(custom)) {
      return { kind: inferBrowserKindFromPath(custom), path: custom }
    }
    return null
  }
  const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean) as string[]
  for (const r of roots) {
    const chromePath = join(r, 'Google/Chrome/Application/chrome.exe')
    if (hasFile(chromePath)) return { kind: 'chrome', path: chromePath }
  }
  for (const r of roots) {
    const edgePath = join(r, 'Microsoft/Edge/Application/msedge.exe')
    if (hasFile(edgePath)) return { kind: 'edge', path: edgePath }
  }
  return null
}

export async function probeBrowser(): Promise<BrowserProbeInfo> {
  try {
    const r = await fetch('http://127.0.0.1:9222/json/version', {
      signal: AbortSignal.timeout(1800),
      redirect: 'error',
    })
    if (!r.ok) return { online: false, kind: 'none', label: '调试浏览器离线' }
    const data = (await r.json()) as { Browser?: string }
    const browserStr = String(data?.Browser || '')
    if (/Edg(?:e)?\//i.test(browserStr)) {
      return { online: true, kind: 'edge', label: 'Edge 9222 在线', browserVersion: browserStr }
    }
    if (/Chrome\//i.test(browserStr)) {
      return { online: true, kind: 'chrome', label: 'Chrome 9222 在线', browserVersion: browserStr }
    }
    return { online: false, kind: 'none', label: '调试浏览器离线' }
  } catch {
    return { online: false, kind: 'none', label: '调试浏览器离线' }
  }
}

export async function probe() {
  return (await probeBrowser()).online
}

export async function pageCount() {
  try {
    const r = await fetch('http://127.0.0.1:9222/json/list', {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    })
    const list = await r.json()
    return r.ok && Array.isArray(list) ? list.filter((t) => t?.type === 'page').length : null
  } catch {
    return null
  }
}

export function resolveChromeProfileDir(scriptDir: string, userDir: string, kind: BrowserKind = 'chrome'): string {
  if (kind === 'edge') {
    return join(userDir, 'edge_profile')
  }
  const base = (scriptDir || '').trim()
  if (base) {
    try {
      if (existsSync(base) && statSync(base).isDirectory()) {
        return join(base, 'luck_chrome_profile')
      }
    } catch {
      /* fall back to userData chrome_profile */
    }
  }
  return join(userDir, 'chrome_profile')
}

export async function launchChrome(s: Settings, userDir?: string) {
  if (await probe()) return
  const detected = detectSystemBrowser(s.chrome)
  if (!detected) {
    throw Error(
      s.chrome
        ? '指定的浏览器路径不存在，请检查系统设置'
        : '未检测到 Chrome 或 Microsoft Edge，请在系统设置指定路径或改用内置登录窗口',
    )
  }
  const profileDir = resolveChromeProfileDir(s.scriptDir, userDir || '.', detected.kind)
  try {
    mkdirSync(profileDir, { recursive: true })
  } catch {
    throw Error('无法创建专用浏览器配置目录，请检查本机目录权限')
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      detected.path,
      ['--remote-debugging-port=9222', '--user-data-dir=' + profileDir],
      { detached: true, stdio: 'ignore', windowsHide: false },
    )
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 500))
    if (await probe()) return
  }
  const name = detected.kind === 'edge' ? 'Edge' : 'Chrome'
  throw Error(`${name} 9222 未就绪，请检查专用配置是否已被其他窗口占用`)
}

export async function python(config: string) {
  for (const exe of config ? [config] : ['python.exe', 'py.exe']) {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(exe, ['-I', '-c', 'import sys;print(sys.version_info.major)'], {
        windowsHide: true,
        timeout: 6000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      let version = ''
      child.stdout.on('data', (data) => {
        version += data
      })
      child.once('error', () => resolve(false))
      child.once('close', (code) => resolve(code === 0 && version.trim() === '3'))
    })
    if (ok) return exe
  }
}

export class Runner {
  run: Run
  lines: Line[] = []
  private error = ''
  private file: string
  private child?: ReturnType<typeof spawn>
  private abortReason = ''
  private runDate = ''
  private tracked = false

  constructor(
    dir: string,
    private emit: (event: Run | Line) => void,
    private online = probe,
    private checkpoints?: CheckpointStore,
    private engineRoot = join(__dirname, '../../engine'),
  ) {
    this.file = join(dir, 'last-run.json')
    this.run = read(this.file, { status: 'idle', step: '', checks: [] })
  }

  private log(kind: Line['kind'], text: string) {
    const line = { at: Date.now(), kind, text: redact(text.replace(/(?:code|state|client_id|redirect_uri)\s*=[^&\s]+/gi, '[隐藏]')) }
    this.lines.push(line)
    if (this.lines.length > 3000) this.lines.shift()
    this.emit(line)
  }

  private update(patch: Partial<Run>) {
    this.run = { ...this.run, ...patch }
    this.emit(this.run)
  }

  private settle(code: number | null) {
    if (!this.checkpoints || !this.tracked) return
    this.tracked = false
    const cp = this.checkpoints
    if (code === 0 && !this.abortReason) cp.complete('loss_stopsale', this.runDate)
    else if (code === 10 && !this.abortReason) cp.reset('loss_stopsale', this.runDate)
    else {
      const last = this.error.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
      cp.interrupt('loss_stopsale', this.runDate, this.abortReason || redact(last).slice(0, 200) || ('同步中止 · exit ' + code))
    }
  }

  private finish(code: number | null) {
    this.child = undefined
    this.settle(code)
    const status = code === 0 && !this.abortReason ? 'success' : code === 10 ? 'skipped' : 'failed'
    this.update({ status, code })
    const label =
      status === 'success'
        ? '同步完成'
        : status === 'skipped'
          ? '安全跳过 · 月初或昨日尚未出账'
          : this.abortReason || '同步中止'
    this.log(
      status === 'failed' ? 'err' : status === 'success' ? 'ok' : 'info',
      label + (code === null ? '' : '  ·  exit ' + code),
    )
    this.abortReason = ''
    try {
      store(this.file, this.run)
    } catch {
      this.log('err', '无法保存运行状态')
    }
  }

  /** Stop the running script (for example aTrust dropped) while keeping finished nodes. */
  abortForDisconnect(reason: string) {
    if (this.run.status !== 'running' || !this.child) return false
    this.abortReason = reason
    const child = this.child
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4000 })
      }
      child.kill()
    } catch { /* already exited */ }
    return true
  }

  async start(s: Settings, opts: CheckpointRun & { date?: string } = {}) {
    if (this.run.status === 'running') throw Error('正在执行，请勿重复提交')
    const target = yesterdayText()
    if (opts.date && opts.date !== target) throw Error('停售同步仅处理昨日数据')
    const cp = this.checkpoints
    const interrupted = cp?.get('loss_stopsale', target)
    if (opts.repairMaterial && (opts.repairMaterial !== true || opts.resume || opts.force ||
        opts.discardCheckpoint || interrupted?.status !== 'completed'))
      throw Error('请先核对已完成的昨日断点，再更正物料')
    const resumeAt = opts.resume && !opts.discardCheckpoint && interrupted?.status === 'interrupted'
      ? firstBrokenNode(interrupted)?.id : undefined
    if (opts.resume && !resumeAt) throw Error('断点已变化，请刷新后重试')
    const localOnly = resumeAt === 'write_ledger' || resumeAt === 'refresh_snapshot'
    if (cp) {
      if (opts.discardCheckpoint) cp.discard('loss_stopsale', target)
      else if (isCompletedLocked(cp.get('loss_stopsale', target)) && !opts.force && !opts.repairMaterial)
        throw Error('该日期已完成同步，如需重跑请先解锁')
    }
    this.lines = []
    this.error = ''
    this.abortReason = ''
    this.runDate = target
    this.tracked = false
    this.run = { status: 'running', at: Date.now(), checks: [], step: '前置体检' }
    this.emit(this.run)
    this.log('info', localOnly ? '续跑 · 复核已有归档，不重复全量采集' : '正在检查业务脚本、Python 与 Chrome 调试会话…')
    try {
      const file = join(s.scriptDir, 'run_daily_loss_stopsale.py')
      const [exe, connected] = await Promise.all([python(s.python), localOnly || this.online()])
      const checks: Check[] = [
        {
          name: '业务脚本',
          ok: !!statSync(file, { throwIfNoEntry: false })?.isFile(),
          detail: '找不到 run_daily_loss_stopsale.py，请检查业务目录',
        },
        { name: 'Python 3', ok: !!exe, detail: 'Python 3 不可用，请检查解释器路径' },
        { name: localOnly ? '归档续跑 · 跳过浏览器预检' : 'Chrome 9222', ok: connected, detail: 'Chrome 9222 离线，请启动瑞幸专用 Chrome' },
      ]
      this.update({ checks })
      for (const c of checks) this.log(c.ok ? 'ok' : 'err', c.ok ? c.name + '  ·  通过' : c.detail)
      if (!exe || checks.some((c) => !c.ok)) return this.finish(null)
      if (cp) {
        cp.startRun('loss_stopsale', target, { resume: !!opts.resume, repairMaterial: opts.repairMaterial })
        this.tracked = true
      }
      this.update({ step: '启动脚本' })
      const repair = opts.repairMaterial || (resumeAt === 'summarize_ledger' && interrupted?.modules?.includes('repair_material'))
      const args = cp ? ['-I','-B','-X','utf8','-u',join(this.engineRoot,'loss_resume.py'),target,
        repair ? 'repair_material' : resumeAt || 'collect_compass', cp.cachePath('loss_stopsale',target)] : ['-u', file]
      this.log('info', cp ? '按阶段执行 · ' + target : 'python -u run_daily_loss_stopsale.py')
      const child = spawn(exe, args, {
        windowsHide: true,
        cwd: s.scriptDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8:'1', PYTHONDONTWRITEBYTECODE: '1' },
      })
      this.child = child
      let traceback = false
      createInterface({ input: child.stdout }).on('line', (text) => {
        const event = /^\[Hermes:(collect_compass|summarize_ledger|write_ledger|refresh_snapshot)\] (.+)$/.exec(text)
        const step = event ? event[2] : text.includes('[1/2]')
          ? '停售采集'
          : text.includes('[2/2]')
            ? '物料与昨日出账核验'
            : text.includes('执行云端台账')
              ? '云端同步与快照刷新'
              : ''
        if (step) this.update({ step })
        const node = this.tracked ? event?.[1] || (/^\[2\/3\]/.test(text) ? 'summarize_ledger' : null) : null
        if (node) this.checkpoints?.advance('loss_stopsale', this.runDate, node, text.slice(0, 120))
        if (text.includes('Traceback (most recent call last)')) traceback = true
        const err = traceback || /错误|失败|安全退出|Error:/.test(text)
        if (/^\w+(Error|Exception):/.test(text)) traceback = false
        if (err) this.error += text + '\n'
        this.log(err ? 'err' : 'out', text)
      })
      createInterface({ input: child.stderr }).on('line', (text) => {
        this.error += text + '\n'
        this.log('err', text)
      })
      child.once('error', (e) => {
        this.error += e.message
        this.log('err', e.message)
      })
      child.once('close', (code) => this.finish(code))
    } catch (e) {
      this.error = String(e)
      this.log('err', this.error)
      this.finish(null)
    }
  }

  diagnose(dir: string, ctx?: RedactContext) {
    if (this.run.status !== 'failed') throw Error('没有待诊断的失败任务')
    return writeReport(dir, this.run, this.error, ctx)
  }
}
