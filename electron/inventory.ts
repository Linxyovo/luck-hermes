import { BrowserWindow, clipboard, dialog, nativeImage } from 'electron'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import { read, store } from './auth'
import { parseJsonObject, defaultTerminateProcess, summarizeStderr } from './backend'
import { python } from './runner'
import type { Settings } from '../shared/types'
import { localDay } from '../shared/checkpoints'
import {
  preferences,
  merge,
  exclude,
  resolveInventoryStartDate,
  validateInventoryOptions,
  type Board,
  type Command,
  type Preferences,
  type Photo,
  type Snapshot,
  type Status,
  type Folder,
  type Log,
  type Mode,
} from '../shared/inventory'

type Source = Photo & { path: string; mtime: number }
type Manifest = { run: string; prompt: string; files: unknown[] }
type Context = {
  user: string
  workspace: string
  antigravity: string
  inbox: string
  channel: string
  remove: boolean
  inventorySheetId: string
  gsheetsBinPath: string
}
type Job = {
  exe: string
  ctx: Context
  manifest?: Manifest
  timer?: NodeJS.Timeout
  deadline: number
  checking: boolean
  confirming: boolean
}
const TIMEOUT = 30 * 60 * 1000
const initial = (): Status => ({ phase: 'idle', percent: 0, step: '等待启动', logs: [] })
const extensions = ['png', 'jpg', 'jpeg', 'webp', 'heic']
const protectedText = '已保护原图未删除'
const failure = (e: unknown) => (e instanceof Error ? e.message : '执行异常')

export class InventoryHost {
  private children = new Map<ReturnType<typeof spawn>, Job | undefined>()
  private disposed = false
  dispose() {
    this.disposed = true
    clearInterval(this.job?.timer)
    for (const child of this.children.keys()) defaultTerminateProcess(child)
    this.children.clear()
    this.job = undefined
  }
  private state = initial()
  /** Stop verification (for example aTrust dropped) while keeping every source image. */
  suspend(text: string) {
    if (this.job) this.stop(this.job, text)
  }
  private folder: Folder = { path: '', exists: false }
  private sources: Source[] = []
  private options = { mode: 'inventory' as Mode, date: '', remove: true }
  private job?: Job
  private editing = false
  private prefsPath: string
  prefs: Preferences
  constructor(
    private root: string,
    private user: string,
    private win: BrowserWindow,
    private settings: () => Settings,
    private requireLogin: () => void,
  ) {
    this.prefsPath = join(user, 'inventory.json')
    this.prefs = preferences(read(this.prefsPath, preferences()))
  }
  get busy() {
    return !!this.job
  }
  private board = (): Board => ({
    prefs: this.prefs,
    folder: this.folder,
    queue: this.sources.map(({ path, mtime, ...file }) => file),
    state: this.state,
    ...this.options,
  })
  private publish() {
    try {
      this.requireLogin()
    } catch {
      return
    }
    if (!this.win.isDestroyed()) this.win.webContents.send('inventory-state', this.board())
  }
  private note(text: string, level: Log['level'] = 'info', patch: Partial<Status> = {}) {
    const logs = this.state.logs
    if (logs.at(-1)?.text !== text) logs.push({ time: Date.now(), text, level })
    this.state = { ...this.state, ...patch, logs: logs.slice(-120) }
    this.publish()
  }
  configure(input: Preferences) {
    if (this.busy) throw Error('盘点运行期间不能切换投递箱')
    const prefs = preferences(input)
    store(this.prefsPath, prefs)
    if (this.prefs.inbox !== prefs.inbox) {
      this.folder = { path: '', exists: false }
      this.sources = this.sources.filter(item => !item.cloud)
    }
    this.prefs = prefs
    this.publish()
  }
  private context(): Context {
    const { scriptDir, antigravity, inventorySheetId, gsheetsBinPath } = this.settings()
    return {
      user: this.user,
      workspace: scriptDir,
      antigravity,
      inventorySheetId, gsheetsBinPath,
      ...this.prefs,
      remove: this.options.remove,
    }
  }
  private async runtime() {
    const exe = await python(this.settings().python)
    if (!exe) throw Error('Python 3 不可用，请检查系统设置')
    return exe
  }
  private async call<T>(
    exe: string,
    action: string,
    input: object,
    job?: Job,
    base?: Snapshot,
  ): Promise<T> {
    const verify = action === 'baseline' || action === 'verify'
    const script = join(this.root, verify ? 'inventory_verifier.py' : 'inventory_pipeline.py')
    const args = ['-B', '-I', '-X', 'utf8', script, '--action', action]
    if (this.disposed) throw Error('盘点已关闭')
    if (verify) {
      const ctx = job!.ctx
      args.push('--workspace', ctx.workspace)
      if (ctx.inventorySheetId) args.push('--inventory-sheet-id', ctx.inventorySheetId)
      if (ctx.gsheetsBinPath) args.push('--gsheets-bin', ctx.gsheetsBinPath)
    }
    if (base) args.push('--baseline-json', JSON.stringify(base))
    return new Promise<T>((ok, fail) => {
      const child = spawn(exe, args, {
        windowsHide: true,
        stdio: 'pipe',
        detached: process.platform !== 'win32',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8:'1' },
      })
      this.children.set(child, job)
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        defaultTerminateProcess(child)
      }, ['finish','stage'].includes(action) ? TIMEOUT : 30000)
      const release = () => { this.children.delete(child); clearTimeout(timer) }
      let out = ''
      let errTail = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        if (out.length <= 32 * 1024 * 1024) {
          out += chunk
          if (out.length > 32 * 1024 * 1024) defaultTerminateProcess(child)
        }
      })
      createInterface({ input: child.stderr }).on('line', (line) => {
        const trimmed = line.trim()
        if (trimmed) errTail = (errTail + '\n' + trimmed).slice(-8192)
        if (!job || job !== this.job || action === 'verify') return
        try {
          const ev = JSON.parse(trimmed)
          if (ev.type === 'progress' && typeof ev.step === 'string' && Number.isInteger(ev.percent))
            this.note(summarizeStderr(ev.step), 'info', { percent: ev.percent, step: summarizeStderr(ev.step) })
        } catch {
          /* Do not surface raw progress stderr noise. */
        }
      })
      child.stdin.on('error', () => {})
      child.once('error', () => { release(); fail(Error('无法启动盘点引擎')) })
      child.once('close', (code) => {
        release()
        const value = parseJsonObject(out)
        if (value && typeof value.error === 'string' && value.error.trim()) {
          fail(Error(summarizeStderr(value.error, 600)))
          return
        }
        if (timedOut) {
          fail(Error('盘点引擎执行超时'))
          return
        }
        if (code !== 0) {
          const detail = summarizeStderr(errTail)
          fail(Error(`盘点引擎执行失败（exitCode=${code === null ? 'null' : code}）：${detail}`))
          return
        }
        if (!value) {
          const detail = summarizeStderr(errTail)
          fail(Error(`盘点引擎响应无效（exitCode=${code === null ? 'null' : code}）：${detail}`))
          return
        }
        ok(value as T)
      })
      child.stdin.end(JSON.stringify(input))
    })
  }
  private async source(path: string, cloud: boolean): Promise<Source> {
    if (
      typeof path !== 'string' ||
      !/^[a-z]:[\\/]/i.test(path) ||
      !extensions.includes(extname(path).slice(1).toLowerCase())
    )
      throw Error('仅支持 PNG、JPG、JPEG、WebP 和 HEIC 图片')
    const canonical = await realpath(path).catch(() => {
      throw Error('原图不可用，请重新选择')
    })
    for (const root of [this.user, this.settings().scriptDir, 'F:\\Luckin']) {
      const diff = relative(await realpath(root).catch(() => resolve(root)), canonical)
      if (!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep))
        throw Error('禁止选择业务目录及应用数据目录中的图片')
    }
    const [stat, actual] = await Promise.all([
      lstat(path, { bigint: true }),
      lstat(canonical, { bigint: true }),
    ])
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.nlink > 1n ||
      stat.ino !== actual.ino ||
      stat.dev !== actual.dev
    )
      throw Error('图片为空、链接或不可读取')
    return {
      path: canonical,
      name: basename(canonical),
      bytes: Number(stat.size),
      mtime: Number(stat.mtimeMs),
      cloud,
      id: createHash('sha256').update(canonical.toLowerCase()).digest('hex'),
    }
  }
  thumb = async (id: string) => {
    const item = this.sources.find((x) => x.id === id)
    if (!item) return ''
    try {
      const file = await this.source(item.path, item.cloud)
      if (file.mtime !== item.mtime) return ''
      const img = await nativeImage.createThumbnailFromPath(item.path, { width: 360, height: 200 })
      this.requireLogin()
      return 'data:image/jpeg;base64,' + img.toJPEG(80).toString('base64')
    } catch {
      return ''
    }
  }
  private async add(paths: string[], cloud: boolean) {
    const items: Source[] = []
    for (const file of paths) items.push(await this.source(file, cloud))
    this.requireLogin()
    const n = this.sources.length
    this.sources = merge(this.sources, items)
    this.note(
      (cloud ? '投递箱' : '本机') +
        ' · 新增 ' +
        (this.sources.length - n) +
        ' 张，重复 ' +
        (n + items.length - this.sources.length) +
        ' 张',
    )
  }
  private stop(job: Job, text: string) {
    if (job !== this.job || this.state.phase === 'cleaning') return
    clearInterval(job.timer)
    for (const [child, owner] of this.children) if (owner === job) defaultTerminateProcess(child)
    this.job = undefined
    this.note(text + ' · ' + protectedText, 'warn', {
      phase: 'stopped',
      ended: Date.now(),
      step: protectedText,
      canCopy: false,
      reviewing: false,
    })
  }
  private live(job: Job) {
    if (job !== this.job) return false
    if (Date.now() >= job.deadline) {
      this.stop(job, '任务超时')
      return false
    }
    return true
  }
  private async start(job: Job, check: boolean) {
    try {
      job.exe = await this.runtime()
      if (!this.live(job)) return
      const base = await this.call<Snapshot>(job.exe, 'baseline', {}, job)
      if (!this.live(job)) return
      if (check) {
        this.job = undefined
        this.note(base.reason, base.ok ? 'ok' : 'warn', {
          phase: 'idle',
          step: base.ok ? '体检通过' : '体检异常',
          latest: base,
          percent: 0,
          ended: Date.now(),
        })
        return
      }
      this.note(base.reason, base.ok ? 'ok' : 'warn', { base })
      for (const item of this.sources) {
        const current = await this.source(item.path, item.cloud)
        if (current.bytes !== item.bytes || current.mtime !== item.mtime)
          throw Error('图片已变化，请重新选择')
      }
      if (!this.live(job)) return
      this.requireLogin()
      job.manifest = await this.call<Manifest>(
        job.exe,
        'stage',
        { ...job.ctx, ...this.options, paths: this.sources.map((x) => x.path) },
        job,
      )
      if (!this.live(job)) return
      this.requireLogin()
      const { prompt, run } = job.manifest
      clipboard.writeText(prompt)
      this.note('已生成 dispatch_prompt.md · ' + this.sources.length + ' 张', 'ok', { run })
      const ready = await this.call<{ step: string }>(job.exe, 'dispatch', job.ctx, job)
      if (!this.live(job)) return
      this.requireLogin()
      clipboard.writeText(prompt)
      if (
        clipboard.readText() !== prompt &&
        clipboard.readText().replace(/\r\n/g, '\n') !== prompt.replace(/\r\n/g, '\n')
      )
        throw Error('剪贴板写入失败')
      this.note(ready.step, 'ok', {
        canCopy: true,
        phase: 'waiting',
        percent: 75,
        step: '等待云端 99 / 97 快照刷新',
      })
      this.note(
        base.ok ? '每 6 秒自动复核 · 30 分钟超时' : '基线不可用，自动清理已锁定，请人工确认',
        'info',
      )
      job.timer = setInterval(() => void this.review(job), 6000)
    } catch (e) {
      this.stop(job, failure(e))
    }
  }
  private async review(job: Job) {
    if (!this.live(job) || job.checking || job.confirming || this.state.phase !== 'waiting') return
    job.checking = true
    this.state.reviewing = true
    this.publish()
    try {
      const latest = await this.call<Snapshot>(job.exe, 'verify', {}, job, this.state.base)
      if (!this.live(job) || job.confirming) return
      this.note(latest.reason, latest.ok ? 'info' : 'warn', { latest, step: '等待云端 99 / 97 快照刷新' })
      if (latest.ok && latest.verified && this.state.base?.ok) {
        const proof = await this.call<{ matches: boolean }>(job.exe, 'receipt', {
          ...job.ctx,
          manifest: job.manifest,
        }, job)
        if (!this.live(job) || job.confirming || this.state.phase !== 'waiting') return
        if (!proof.matches) {
          this.note('双快照已刷新，尚未匹配本批回执 · 原图受保护', 'warn', {
            step: '等待执行通道写入本批回执',
          })
          return
        }
        await this.complete(job, 'verified')
      }
    } catch (e) {
      this.stop(job, failure(e))
    } finally {
      job.checking = false
      if (job === this.job) {
        this.state.reviewing = false
        this.publish()
      }
    }
  }
  private async confirm(job: Job) {
    if (job.confirming || !this.live(job) || this.state.phase !== 'waiting') return
    job.confirming = true
    try {
      const result = await dialog.showMessageBox(this.win, {
        type: 'warning',
        buttons: ['取消', '已核对入库，确认清理'],
        defaultId: 0,
        cancelId: 0,
        message: '已回读业务表与两份快照，确认本次任务完成？',
        detail:
          '人工确认将绕过自动核验。' +
          (job.ctx.remove
            ? '永久删除本批 ' + this.sources.length + ' 张本机及投递箱原图和暂存副本，无法撤销。'
            : '仅清除本次暂存，保留所有原图。'),
      })
      this.requireLogin()
      if (result.response === 1 && this.live(job)) await this.complete(job, 'confirmed')
    } finally {
      job.confirming = false
    }
  }
  private async complete(job: Job, outcome: 'verified' | 'confirmed') {
    if (!this.live(job) || this.state.phase !== 'waiting') return
    clearInterval(job.timer)
    this.note(outcome === 'verified' ? '双快照与本批任务回执验真通过' : '已人工确认入库', 'ok', {
      phase: 'cleaning',
      step: '清理本次暂存',
      reviewing: false,
    })
    try {
      const result = await this.call<{
        count: number
        bytes: number
        skipped: number
        pending?: boolean
      }>(job.exe, 'finish', { ...job.ctx, manifest: job.manifest, outcome }, job)
      if (result.pending) {
        this.note('双快照已刷新，尚未匹配本批回执 · 原图受保护', 'warn', {
          phase: 'waiting',
          step: '等待执行通道写入本批回执',
          reviewing: false,
        })
        job.timer = setInterval(() => void this.review(job), 6000)
        return
      }
      if (!result.skipped) {
        this.sources = []
        if (job.ctx.remove) this.folder = { ...this.folder, pending: 0 }
      }
      const report =
        '已清理 ' + result.count + ' 张，释放 ' + (result.bytes / 1048576).toFixed(1) + ' MB 空间'
      const step = result.skipped
        ? '暂存已清理 · ' + result.skipped + ' 张原图未删除'
        : job.ctx.remove
          ? '入库已确认 · 原图清理完成'
          : '暂存已清理 · 原图已保留'
      this.note(report, result.skipped ? 'warn' : 'ok', {
        phase: 'success',
        percent: 100,
        ended: Date.now(),
        step,
        canCopy: false,
      })
    } catch (e) {
      this.note(failure(e) + ' · 请核对本批文件', 'warn', {
        phase: 'stopped',
        step: '清理未确认，请核对原图',
        ended: Date.now(),
        canCopy: false,
      })
    } finally {
      if (this.state.phase !== 'waiting') this.job = undefined
    }
  }

  send = async (command: Command, data?: unknown): Promise<Board> => {
    if (this.disposed) throw Error('盘点已关闭')
    if (command === 'get') return this.board()
    if (this.job) {
      const job = this.job
      if (command === 'abort') this.stop(job, '已中止核验，请同步停止外部执行通道')
      else if (command === 'verify') void this.review(job)
      else if (command === 'confirm') await this.confirm(job)
      else if (command === 'copy' && this.state.canCopy && job.manifest)
        clipboard.writeText(job.manifest.prompt)
      else if (command !== 'locate') throw Error('任务执行中')
      return this.board()
    }
    if (this.editing) throw Error('请等待当前操作完成')
    this.editing = true
    try {
      if (command === 'start' || command === 'check') {
        const check = command === 'check'
        if (!check && !this.sources.length) throw Error('请先选择图片')
        if (!check) {
          this.options.date = resolveInventoryStartDate(data, this.options.date, localDay())
        }
        this.job = {
          ctx: this.context(),
          exe: '',
          checking: false,
          confirming: false,
          deadline: Date.now() + TIMEOUT,
        }
        this.state = { ...initial(), began: Date.now(), phase: check ? 'checking' : 'starting' }
        this.note('锁定云端 99 / 97 基线', 'info', { step: '锁定云端 99 / 97 基线', percent: 15 })
        void this.start(this.job, check)
      } else if (command === 'configure') {
        this.configure(preferences(data as Preferences))
      } else if (command === 'options') {
        this.options = validateInventoryOptions(data)
      } else if (command === 'browse') {
        const r = await dialog.showOpenDialog(this.win, { properties: ['openDirectory'] })
        this.requireLogin()
        if (!r.canceled) this.configure({ ...this.prefs, inbox: r.filePaths[0] })
      } else if (command === 'scan' || command === 'create' || command === 'locate') {
        const exe = await this.runtime()
        this.requireLogin()
        const { files, ...folder } = await this.call<Folder & { files: string[] }>(
          exe,
          command,
          this.context(),
        )
        this.folder = {
          ...folder,
          pending:
            command === 'scan' || command === 'locate' ? (Array.isArray(files) ? files.length : 0) : 0,
        }
        if (command === 'scan' && folder.exists) await this.add(files, true)
        if (command === 'create') this.note('投递箱已就绪', 'ok')
      } else if (command === 'pick') {
        const r = await dialog.showOpenDialog(this.win, {
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: '图片', extensions }],
        })
        if (!r.canceled) await this.add(r.filePaths, false)
      } else if (command === 'drop' && Array.isArray(data)) await this.add(data, false)
      else if (command === 'exclude' && typeof data === 'string')
        this.sources = exclude(this.sources, data)
      else if (command === 'clear') this.sources = []
      else throw Error('当前状态不支持此操作')
      this.requireLogin()
      return this.board()
    } finally {
      this.editing = false
    }
  }
}
