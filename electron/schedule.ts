import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { defaultTerminateProcess, parseJsonObject, summarizeStderr, type EngineChild } from './backend'
import { python } from './runner'
import type { Input, Edit, Plan, Leap, ReferenceWeek, CompassLabor, PullProgress } from '../shared/schedule'

export type ScheduleEngineOptions = {
  spawnImpl?: (cmd: string, args: readonly string[], options: Record<string, unknown>) => EngineChild
  terminate?: (child: EngineChild) => void
  timeoutMs?: number
  resolvePython?: (config: string) => Promise<string | undefined>
}

const activeChildren = new Map<EngineChild, (reason: string) => void>()

export function scheduleBusy(): boolean {
  return activeChildren.size > 0
}

export function disposeSchedule(reason = '引擎已关闭'): void {
  for (const abort of [...activeChildren.values()]) abort(reason)
}

function taskErrorPrefix(task: 'leap' | 'compass' | 'solve' | 'validate'): string {
  return task === 'leap'
    ? 'LEAP 读取失败'
    : task === 'compass'
      ? '指南针人效读取失败'
      : '排班引擎执行失败'
}

export async function engine(
  root: string,
  config: string,
  task: 'leap' | 'compass' | 'solve' | 'validate',
  data?: Input & Partial<Edit>,
  week?: ReferenceWeek,
  targetWeek?: string,
  month?: string,
  onProgress?: (event: PullProgress) => void,
  actual = false,
  options: ScheduleEngineOptions = {},
) {
  const raw = JSON.stringify(data ?? {})
  if (raw.length > 200000) throw Error('排班输入过大')
  const exe = await (options.resolvePython ?? python)(config)
  if (!exe) throw Error('Python 3 不可用，请在系统设置指定路径')
  const script = join(
    root,
    task === 'leap'
      ? 'leap_reader.py'
      : task === 'compass'
        ? 'compass_labor_reader.py'
        : 'schedule_solver.py',
  )
  const args = [
    '-B',
    '-I',
    '-X',
    'utf8',
    script,
    ...(task === 'validate' ? ['--validate'] : []),
    ...(task === 'leap' && week ? ['--reference-week', week] : []),
    ...(task === 'leap' && targetWeek ? ['--week-start', targetWeek] : []),
    ...(task === 'leap' && actual ? ['--actual'] : []),
    ...(task === 'compass' && month ? ['--month', month] : []),
  ]
  const timeout = options.timeoutMs ?? (task === 'compass' || task === 'leap' ? 90000 : 15000)
  const source: 'leap' | 'compass' | null =
    task === 'leap' ? 'leap' : task === 'compass' ? 'compass' : null
  const spawnImpl = options.spawnImpl ?? (spawn as unknown as NonNullable<ScheduleEngineOptions['spawnImpl']>)
  const terminate = options.terminate ?? defaultTerminateProcess
  const prefix = taskErrorPrefix(task)

  return new Promise<Leap | CompassLabor | { plans: Plan[] }>((resolve, reject) => {
    let child: EngineChild
    try {
      child = spawnImpl(exe, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      })
    } catch {
      return reject(Error(`${prefix}：无法启动引擎`))
    }
    let result = ''
    let errBuf = ''
    let stderrTail = ''
    let settled = false
    const timer = setTimeout(() => abort(`${prefix}（执行超时）`), Math.max(1, timeout))
    const cleanup = () => {
      if (settled) return false
      settled = true
      clearTimeout(timer)
      activeChildren.delete(child)
      return true
    }
    const abort = (reason: string) => {
      if (!cleanup()) return
      terminate(child)
      reject(Error(reason))
    }
    activeChildren.set(child, abort)
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on('data', (part: string | Buffer) => {
      result += part
    })
    child.stderr?.on('data', (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrTail = (stderrTail + text).slice(-8192)
      if (!source || !onProgress) return
      errBuf += text
      const lines = errBuf.split(/\r?\n/)
      errBuf = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        try {
          const msg = JSON.parse(trimmed)
          if (msg.type === 'progress' && typeof msg.percent === 'number' && typeof msg.step === 'string') {
            onProgress({ source, percent: msg.percent, step: msg.step })
          }
        } catch {
          // ignore non-JSON diagnostic noise on stderr
        }
      }
    })
    child.stdin?.on('error', () => {})
    child.once('error', (err: unknown) => {
      const detail = err instanceof Error ? summarizeStderr(err.message) : '无法启动引擎'
      abort(`${prefix}：${detail}`)
    })
    child.once('close', (code: number | null) => {
      if (!cleanup()) return
      const output = parseJsonObject(result)
      if (output && typeof output.error === 'string' && output.error.trim()) {
        reject(Error(summarizeStderr(output.error, 600)))
        return
      }
      if (code !== 0) {
        reject(Error(`${prefix}（exitCode=${code === null ? 'null' : code}）：${summarizeStderr(stderrTail)}`))
        return
      }
      if (!output) {
        reject(Error(`${prefix}（响应无效，exitCode=${code}）：${summarizeStderr(stderrTail)}`))
        return
      }
      resolve(output as unknown as Leap | CompassLabor | { plans: Plan[] })
    })
    child.stdin?.end(raw)
  })
}
