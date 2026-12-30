export type TaskType = 'daily_inventory' | 'loss_stopsale'
export type DayStatus = 'pending' | 'running' | 'interrupted' | 'completed'
export type NodeState = 'pending' | 'running' | 'completed' | 'interrupted'

export type CheckpointNode = {
  id: string
  label: string
  state: NodeState
  detail?: string
  progress?: string
}

export type CheckpointRecord = {
  taskType: TaskType
  date: string
  status: DayStatus
  nodes: CheckpointNode[]
  modules: string[]
  completedModules: string[]
  startedAt?: number
  updatedAt: number
  completedAt?: number
  error?: string
}

export type DayLedgerEntry = {
  date: string
  status: DayStatus
  interruptedNode?: string
  error?: string
}

export const DAILY_INVENTORY_NODES = [
  { id: 'collect_leap', label: '01 采集 LEAP' },
  { id: 'reconcile_dict', label: '02 字典对账' },
  { id: 'write_sheets', label: '03 幂等写表' },
  { id: 'verify_readback', label: '04 回读核验' },
  { id: 'refresh_snapshots', label: '05 联刷 99/97' },
] as const

export const LOSS_STOPSALE_NODES = [
  { id: 'collect_compass', label: '01 采集指南针' },
  { id: 'summarize_ledger', label: '02 汇总算档' },
  { id: 'write_ledger', label: '03 写入台账' },
  { id: 'refresh_snapshot', label: '04 刷新快照' },
] as const

export const CACHE_TTL_MS = 24 * 3600 * 1000
export const TASK_TYPES: readonly TaskType[] = ['daily_inventory', 'loss_stopsale']

export function nodeTemplate(taskType: TaskType): readonly { id: string; label: string }[] {
  return taskType === 'daily_inventory' ? DAILY_INVENTORY_NODES : LOSS_STOPSALE_NODES
}

export function createNodes(taskType: TaskType): CheckpointNode[] {
  return nodeTemplate(taskType).map((n) => ({ id: n.id, label: n.label, state: 'pending' as NodeState }))
}

export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(value + 'T00:00:00Z')
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export function shiftDate(date: string, delta: number): string {
  const parsed = new Date(date + 'T00:00:00Z')
  parsed.setUTCDate(parsed.getUTCDate() + delta)
  return parsed.toISOString().slice(0, 10)
}

/** Chronological list ending at `endDate` (inclusive). */
export function buildRecentDates(endDate: string, count = 14): string[] {
  if (!validDate(endDate)) throw Error('日期格式无效')
  return Array.from({ length: count }, (_, i) => shiftDate(endDate, i - (count - 1)))
}

export function localDay(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate())
}

export function yesterdayText(now = new Date()): string {
  const d = new Date(now)
  d.setDate(d.getDate() - 1)
  return localDay(d)
}

export function isCacheFresh(record: Pick<CheckpointRecord, 'updatedAt'>, now = Date.now()): boolean {
  return now - record.updatedAt <= CACHE_TTL_MS
}

export function isCompletedLocked(record: CheckpointRecord | null | undefined, requested?: string[]): boolean {
  if (!record || record.status !== 'completed') return false
  if (!requested || !requested.length) return true
  return requested.every((m) => record.completedModules.includes(m))
}

export function firstBrokenNode(record: CheckpointRecord | null | undefined): CheckpointNode | undefined {
  if (!record) return undefined
  return record.nodes.find((n) => n.state === 'interrupted') ??
    record.nodes.find((n) => n.state !== 'completed')
}

export type PrimaryAction =
  | { kind: 'run'; label: string }
  | { kind: 'resume'; label: string; nodeLabel: string }
  | { kind: 'locked'; label: string }

export function mmdd(date: string): string {
  return date.slice(5, 7) + '/' + date.slice(8, 10)
}

export function primaryActionState(
  record: CheckpointRecord | null | undefined,
  defaultLabel: string,
  requested?: string[],
): PrimaryAction {
  if (record && isCompletedLocked(record, requested)) {
    return { kind: 'locked', label: '✓ ' + mmdd(record.date) + ' 已完成' }
  }
  if (record && record.status === 'interrupted') {
    const node = firstBrokenNode(record)
    const nodeLabel = node ? node.label.replace(/^\d+\s*/, '') : '断点'
    return { kind: 'resume', label: '▶ 从「' + nodeLabel + '」继续', nodeLabel }
  }
  return { kind: 'run', label: defaultLabel }
}

/** Map one LEAP engine progress event onto the 5-node inventory chain. */
export function mapLeapProgress(percent: number, step: string, detail = ''): { nodeId: string; progress?: string } {
  const group = /(\d+)\s*\/\s*(\d+)\s*组/.exec(detail)
  const progress = group ? group[1] + '/' + group[2] + ' 组' : undefined
  if (/刷新|99\s*\/\s*97|联刷/.test(step) && percent >= 97) return { nodeId: 'refresh_snapshots', progress }
  if (/回读/.test(step)) return { nodeId: 'verify_readback', progress }
  if (/幂等写入|写入库存流水/.test(step) || percent >= 96) return { nodeId: 'write_sheets', progress }
  if (/对照云端|字典|对账/.test(step) || percent >= 92) return { nodeId: 'reconcile_dict', progress }
  return { nodeId: 'collect_leap', progress }
}

/** Map one stdout line of the loss/stop-sale script onto the 4-node chain. */
export function mapLossLine(text: string): string | null {
  if (/执行云端台账|写入.*台账|台账.*(同步|写入)/.test(text)) return 'write_ledger'
  if (/快照/.test(text) && /(刷新|99)/.test(text)) return 'refresh_snapshot'
  if (/\[2\/2\]|物料|汇总|算档|出账/.test(text)) return 'summarize_ledger'
  if (/\[1\/2\]|停售/.test(text)) return 'collect_compass'
  return null
}

export function ledgerFrom(records: Map<string, CheckpointRecord>, dates: string[]): DayLedgerEntry[] {
  return dates.map((date) => {
    const rec = records.get(date)
    if (!rec) return { date, status: 'pending' as DayStatus }
    const node = rec.status === 'interrupted' ? firstBrokenNode(rec) : undefined
    return {
      date,
      status: rec.status,
      ...(node ? { interruptedNode: node.label } : {}),
      ...(rec.error ? { error: rec.error } : {}),
    }
  })
}

export type OverviewTaskKey = 'daily_inventory' | 'loss_stopsale' | 'weekly_schedule' | 'thursday_ops'
export type OverviewAutoStatus = 'completed' | 'interrupted' | 'pending' | 'running'
export type OverviewTaskStatus = OverviewAutoStatus | 'ignored'
export type OverviewManualMark = 'done' | 'ignored' | null
export type OverviewTask = {
  key: OverviewTaskKey
  title: string
  status: OverviewTaskStatus
  autoStatus?: OverviewAutoStatus
  manualMark?: OverviewManualMark
  detail: string
  actionLabel?: string
  date?: string
  nodeLabel?: string
}

export function summarizeOverview(tasks: OverviewTask[]) {
  const interrupted = tasks.filter((t) => t.status === 'interrupted')
  const pending = tasks.filter((t) => t.status === 'pending' || t.status === 'running')
  const completed = tasks.filter((t) => t.status === 'completed')
  const ignored = tasks.filter((t) => t.status === 'ignored')
  return {
    interrupted,
    pending,
    completed,
    ignored,
    todo: [...interrupted, ...pending],
    total: tasks.length,
  }
}
