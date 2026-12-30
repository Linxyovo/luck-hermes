import { localPath } from './profile'
import { validDate } from './checkpoints'
export type Channel = 'antigravity' | 'codex'
export type Mode = 'inventory' | 'arrival' | 'order'
export type StartOptions = { date?: string }
export function validateInventoryOptions(input: unknown): { mode: Mode; date: string; remove: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('盘点参数无效')
  const o = input as Record<string, unknown>
  if (
    !['inventory', 'arrival', 'order'].includes(String(o.mode)) ||
    !validDate(o.date) ||
    typeof o.remove !== 'boolean'
  )
    throw Error('盘点参数无效')
  return { mode: o.mode as Mode, date: o.date, remove: o.remove }
}
export function resolveInventoryStartDate(
  input: unknown,
  currentDate: string,
  fallbackDate: string,
): string {
  if (input !== undefined && input !== null) {
    if (typeof input !== 'object' || Array.isArray(input)) throw Error('盘点启动参数无效')
    const o = input as Record<string, unknown>
    if ('date' in o && o.date !== undefined) {
      if (!validDate(o.date)) throw Error('业务日期格式无效')
      return o.date
    }
  }
  if (currentDate) {
    if (!validDate(currentDate)) throw Error('业务日期格式无效')
    return currentDate
  }
  if (!validDate(fallbackDate)) throw Error('业务日期格式无效')
  return fallbackDate
}
export type Preferences = { inbox: string; channel: Channel }
export function preferences(input: Preferences = { channel: 'antigravity', inbox: '' }): Preferences {
  if (
    !input ||
    !['antigravity', 'codex'].includes(input.channel) ||
    typeof input.inbox !== 'string' ||
    input.inbox.length > 4096
  )
    throw Error('无效的盘点配置')
  const inbox = input.inbox.trim()
  if (inbox && (!localPath(inbox) || inbox.length <= 3)) throw Error('请填写投递箱绝对路径')
  return { inbox, channel: input.channel }
}
export type Photo = { id: string; name: string; bytes: number; cloud: boolean }
export function merge<T extends Photo>(queue: T[], added: T[]) {
  const byId = new Map(queue.map((f) => [f.id, f]))
  for (const f of added) if (!byId.has(f.id)) byId.set(f.id, f)
  return [...byId.values()]
}
export function exclude<T extends Photo>(queue: T[], id: string) {
  return queue.filter((x) => x.id !== id)
}
export function total(queue: Photo[]) {
  return queue.reduce((n, x) => n + x.bytes, 0)
}
export type Snapshot = {
  ok: boolean
  verified: boolean
  reason: string
  snapshot_99_updated_at: string | null
  snapshot_97_updated_at: string | null
  snapshot_99_rows: number
  snapshot_97_rows: number
}
export function snapshotAdvanced(base?: string | null, latest?: string | null): boolean {
  const after = (latest ?? '').trim()
  if (!after) return false
  const before = (base ?? '').trim()
  return !before || after !== before
}
export function snapshotsRefreshed(base?: Snapshot, latest?: Snapshot): boolean {
  if (!latest || !latest.ok) return false
  if (latest.verified) return true
  if (!base || !base.ok) return false
  return (
    snapshotAdvanced(base.snapshot_99_updated_at, latest.snapshot_99_updated_at) &&
    snapshotAdvanced(base.snapshot_97_updated_at, latest.snapshot_97_updated_at)
  )
}
export type Folder = { path: string; exists: boolean; pending?: number }
export type Log = { time: number; text: string; level: 'info' | 'ok' | 'warn' }
export type Status = {
  phase: 'idle' | 'starting' | 'waiting' | 'cleaning' | 'success' | 'stopped' | 'checking'
  percent: number
  step: string
  began?: number
  ended?: number
  base?: Snapshot
  latest?: Snapshot
  logs: Log[]
  canCopy?: boolean
  reviewing?: boolean
  run?: string
}
export type Board = {
  prefs: Preferences
  folder: Folder
  queue: Photo[]
  state: Status
  mode: Mode
  date: string
  remove: boolean
}
export type Command =
  | 'get'
  | 'locate'
  | 'scan'
  | 'create'
  | 'pick'
  | 'drop'
  | 'clear'
  | 'exclude'
  | 'start'
  | 'abort'
  | 'copy'
  | 'check'
  | 'verify'
  | 'confirm'
  | 'configure'
  | 'options'
  | 'browse'
export type InventoryBridge = {
  send: (command: Exclude<Command, 'drop'>, data?: unknown) => Promise<Board>
  drop: (files: File[]) => Promise<Board>
  thumb: (id: string) => Promise<string>
  listen: (fn: (value: Board) => void) => () => void
}
