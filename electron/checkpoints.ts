import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  buildRecentDates,
  createNodes,
  ledgerFrom,
  nodeTemplate,
  shiftDate,
  TASK_TYPES,
  validDate,
  type CheckpointRecord,
  type DayLedgerEntry,
  type TaskType,
} from '../shared/checkpoints'

function checkTask(taskType: string): asserts taskType is TaskType {
  if (!(TASK_TYPES as readonly string[]).includes(taskType)) throw Error('任务类型无效')
}

function checkDate(date: string) {
  if (!validDate(date)) throw Error('日期格式无效')
}

function safeProfileId(profileId: string) {
  const value = String(profileId ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw Error('门店档案 ID 无效')
  return value
}

export class CheckpointStore {
  private readonly baseDir: string
  dir: string

  constructor(userDir: string, private readonly onChange?: (record: CheckpointRecord) => void) {
    this.baseDir = userDir
    this.dir = join(userDir, 'checkpoints')
    mkdirSync(this.dir, { recursive: true })
  }

  setNamespace(profileId: string) {
    const id = safeProfileId(profileId)
    this.dir = id === 'default'
      ? join(this.baseDir, 'checkpoints')
      : join(this.baseDir, 'profiles', id, 'checkpoints')
    mkdirSync(this.dir, { recursive: true })
    this.recoverOnStartup()
  }

  private file(taskType: TaskType, date: string) {
    return join(this.dir, taskType + '__' + date + '.json')
  }

  cachePath(taskType: TaskType, date: string) {
    checkTask(taskType)
    checkDate(date)
    return join(this.dir, taskType + '__' + date + '.cache.json')
  }

  private write(record: CheckpointRecord) {
    record.updatedAt = Date.now()
    const target = this.file(record.taskType, record.date)
    const temp = target + '.' + randomBytes(6).toString('hex') + '.tmp'
    writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    renameSync(temp, target)
    try { this.onChange?.(record) } catch { /* listener failures never break persistence */ }
    return record
  }

  get(taskType: TaskType, date: string): CheckpointRecord | null {
    checkTask(taskType)
    checkDate(date)
    const file = this.file(taskType, date)
    if (!existsSync(file)) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (!parsed || parsed.taskType !== taskType || parsed.date !== date || !Array.isArray(parsed.nodes)) return null
      return parsed as CheckpointRecord
    } catch {
      return null
    }
  }

  /** Promote any record left in `running` by a crash/exit to `interrupted`. */
  recoverOnStartup(): CheckpointRecord[] {
    const recovered: CheckpointRecord[] = []
    let names: string[] = []
    try { names = readdirSync(this.dir) } catch { return recovered }
    for (const name of names) {
      const m = /^(daily_inventory|loss_stopsale)__(\d{4}-\d{2}-\d{2})\.json$/.exec(name)
      if (!m) continue
      const rec = this.get(m[1] as TaskType, m[2])
      if (!rec || rec.status !== 'running') continue
      const running = rec.nodes.find((n) => n.state === 'running') ?? rec.nodes.find((n) => n.state === 'pending')
      if (running) running.state = 'interrupted'
      rec.status = 'interrupted'
      rec.error = '上次执行意外中断，可从断点续跑'
      recovered.push(this.write(rec))
    }
    return recovered
  }

  listRecent(taskType: TaskType, days = 14, endDate?: string): DayLedgerEntry[] {
    checkTask(taskType)
    const end = endDate ?? (() => {
      const d = new Date()
      d.setDate(d.getDate() - 1)
      const p = (n: number) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    })()
    const dates = buildRecentDates(end, Math.max(1, Math.min(60, days)))
    const map = new Map<string, CheckpointRecord>()
    for (const date of dates) {
      const rec = this.get(taskType, date)
      if (rec) map.set(date, rec)
    }
    return ledgerFrom(map, dates)
  }

  startRun(taskType: TaskType, date: string, opts: { modules?: string[]; resume?: boolean; repairMaterial?: boolean } = {}) {
    const previous = this.get(taskType, date)
    const resume = !!opts.resume && !!previous && previous.status !== 'completed'
    if (!resume && !opts.repairMaterial && taskType === 'loss_stopsale')
      this.clearLossArchive(date)
    const rec: CheckpointRecord = resume
      ? { ...previous!, status: 'running', error: undefined }
      : {
          taskType, date, status: 'running', nodes: createNodes(taskType),
          modules: opts.modules ?? [], completedModules: previous?.completedModules ?? [],
          startedAt: Date.now(), updatedAt: Date.now(),
        }
    if (opts.modules?.length) rec.modules = opts.modules
    if (opts.repairMaterial && taskType === 'loss_stopsale') {
      rec.modules = ['repair_material']
      rec.nodes[0].state = 'completed'
    }
    if (resume) {
      // Interrupted node restarts; finished nodes remain green.
      for (const node of rec.nodes) if (node.state === 'interrupted' || node.state === 'running') node.state = 'pending'
    }
    if (!rec.nodes.some((n) => n.state === 'running')) {
      const first = rec.nodes.find((n) => n.state === 'pending')
      if (first) first.state = 'running'
    }
    return this.write(rec)
  }

  advance(taskType: TaskType, date: string, nodeId: string, detail?: string, progress?: string) {
    const rec = this.get(taskType, date)
    if (!rec || rec.status !== 'running') return rec
    const index = rec.nodes.findIndex((n) => n.id === nodeId)
    if (index < 0) return rec
    const current = rec.nodes.findIndex((n) => n.state === 'running')
    // Progress is monotonic: never move backwards on a late/duplicate event.
    if (current > index) return rec
    for (let i = 0; i < index; i++) rec.nodes[i].state = 'completed'
    rec.nodes[index].state = 'running'
    if (detail !== undefined) rec.nodes[index].detail = detail.slice(0, 200)
    if (progress !== undefined) rec.nodes[index].progress = progress
    return this.write(rec)
  }

  complete(taskType: TaskType, date: string, opts: { modules?: string[] } = {}) {
    const rec = this.get(taskType, date) ?? {
      taskType, date, status: 'running' as const, nodes: createNodes(taskType),
      modules: [], completedModules: [], updatedAt: Date.now(),
    }
    for (const node of rec.nodes) node.state = 'completed'
    rec.status = 'completed'
    rec.error = undefined
    rec.completedAt = Date.now()
    const done = new Set([...(rec.completedModules ?? []), ...(opts.modules ?? [])])
    rec.completedModules = [...done]
    // A corrected local archive remains the source for subsequent health checks.
    if (taskType==='daily_inventory') {
      try { unlinkSync(this.cachePath(taskType, date)) } catch { /* no cache */ }
    }
    return this.write(rec)
  }

  private clearLossArchive(date: string) {
    const verified = this.verifiedLossDir(date)
    if (
      verified &&
      resolve(verified, '..') === resolve(this.dir) &&
      /^verified-\d{8}-[a-z0-9_]+$/.test(basename(verified))
    ) {
      try { rmSync(verified, { recursive: true, force: true }) } catch { /* already gone */ }
    }
    try { unlinkSync(this.cachePath('loss_stopsale', date)) } catch { /* no cache */ }
  }

  verifiedLossDir(date: string) {
    try {
      const { archive } = JSON.parse(readFileSync(this.cachePath('loss_stopsale',date),'utf8'))
      if (typeof archive==='string' && /^verified-\d{8}-[a-z0-9_]+$/.test(archive)) return join(this.dir,archive)
    } catch { /* no local corrections */ }
    return undefined
  }

  interrupt(taskType: TaskType, date: string, error: string, nodeId?: string) {
    const rec = this.get(taskType, date)
    if (!rec || rec.status === 'completed') return rec
    const target = nodeId
      ? rec.nodes.find((n) => n.id === nodeId)
      : rec.nodes.find((n) => n.state === 'running') ?? rec.nodes.find((n) => n.state === 'pending')
    if (target) target.state = 'interrupted'
    rec.status = 'interrupted'
    rec.error = error.slice(0, 240)
    return this.write(rec)
  }

  /** Keep a record `pending` (for example a safe skip) without locking the day. */
  reset(taskType: TaskType, date: string) {
    const file = this.file(taskType, date)
    try { unlinkSync(file) } catch { /* nothing stored */ }
  }

  discard(taskType: TaskType, date: string) {
    checkTask(taskType)
    checkDate(date)
    this.reset(taskType, date)
    if (taskType === 'loss_stopsale') this.clearLossArchive(date)
    else try { unlinkSync(this.cachePath(taskType, date)) } catch { /* no cache */ }
  }

  nodeLabels(taskType: TaskType) {
    return nodeTemplate(taskType).map((n) => n.label)
  }

  datesBefore(date: string, days: number) {
    return buildRecentDates(shiftDate(date, 0), days)
  }
}
