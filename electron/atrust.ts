import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import type { ATrustStatus } from '../shared/types'

export const ATRUST_PROCESSES = ['atrusttray.exe', 'atrustagent.exe']
const DEFAULT_CHANNEL_HOSTS: string[] = ['scheduleweb.lkcoffee.com']

export function probeATrustProcess(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false)
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      resolve(ok)
    }
    try {
      const child = spawn('tasklist.exe', ['/FO', 'CSV', '/NH'], {
        windowsHide: true,
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      child.stdout.on('data', (d) => { out += d })
      child.once('error', () => finish(false))
      child.once('close', () => {
        const text = out.toLowerCase()
        finish(ATRUST_PROCESSES.some((name) => text.includes('"' + name + '"')))
      })
    } catch {
      finish(false)
    }
  })
}

export function channelHosts(): string[] {
  const raw = process.env.HERMES_ATRUST_CHANNEL_HOST || ''
  const hosts = raw.split(',').map((h) => h.trim()).filter((h) => /^[A-Za-z0-9.-]{1,253}$/.test(h))
  return hosts.length ? hosts : DEFAULT_CHANNEL_HOSTS
}

/** TCP-level reachability only: no HTTP request, no login, no cookies. */
export function probeATrustChannel(hosts = channelHosts(), timeoutMs = 2500): Promise<boolean> {
  if (!hosts.length) return Promise.resolve(true)
  const attempt = (host: string) =>
    new Promise<boolean>((resolve) => {
      let settled = false
      const socket = connect({ host, port: 443 })
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(timeoutMs, () => finish(false))
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    })
  return Promise.all(hosts.map(attempt)).then((results) => results.some(Boolean))
}

export type MockMode = 'online' | 'offline' | 'process-only'

export function mockMode(): MockMode | undefined {
  const value = process.env.HERMES_ATRUST_MOCK
  return value === 'online' || value === 'offline' || value === 'process-only' ? value : undefined
}

export type ATrustOptions = {
  intervalMs?: number
  failureThreshold?: number
  probeProcess?: () => Promise<boolean>
  probeChannel?: () => Promise<boolean>
  mock?: () => MockMode | undefined
  isUnlocked?: () => boolean
  onStatus?: (status: ATrustStatus) => void
  onDisconnect?: (status: ATrustStatus) => void
}

export class ATrustMonitor {
  private timer?: NodeJS.Timeout
  private failures = 0
  private everOnline = false
  private disconnectNotified = false
  private checking?: Promise<ATrustStatus>
  private last: ATrustStatus = {
    online: false, processOk: false, channelOk: false, consecutiveFailures: 0,
    checkedAt: 0, mode: 'real', detail: '尚未检测',
  }

  constructor(private readonly options: ATrustOptions = {}) {}

  get threshold() {
    return this.options.failureThreshold ?? 2
  }

  latest(): ATrustStatus {
    return { ...this.last }
  }

  resetDisconnectNotice() {
    this.disconnectNotified = false
  }

  start() {
    this.stop()
    const interval = this.options.intervalMs ?? 25000
    this.timer = setInterval(() => void this.checkNow(), interval)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  checkNow(): Promise<ATrustStatus> {
    if (this.checking) return this.checking
    this.checking = this.run().finally(() => { this.checking = undefined })
    return this.checking
  }

  private async run(): Promise<ATrustStatus> {
    const mock = (this.options.mock ?? mockMode)()
    let processOk: boolean
    let channelOk: boolean
    let detail: string
    if (mock) {
      processOk = mock !== 'offline'
      channelOk = mock === 'online'
      detail = { online: '模拟 aTrust 隧道在线', offline: '模拟 aTrust 隧道已断开', 'process-only': '模拟进程在线但隧道不可达' }[mock]
    } else {
      processOk = await (this.options.probeProcess ?? probeATrustProcess)().catch(() => false)
      channelOk = processOk ? await (this.options.probeChannel ?? probeATrustChannel)().catch(() => false) : false
      detail = !processOk ? '未检测到 aTrust 进程' : channelOk ? 'aTrust 隧道在线' : 'aTrust 进程在线但内网隧道不可达'
    }
    const healthy = processOk && channelOk
    if (healthy) {
      this.failures = 0
      this.everOnline = true
      this.disconnectNotified = false
    } else {
      this.failures += 1
    }
    // Debounce: a single dropped probe never flips the lamp once online.
    const online = healthy || (this.everOnline && this.failures < this.threshold)
    this.last = {
      online, processOk, channelOk, consecutiveFailures: this.failures,
      checkedAt: Date.now(), mode: mock ? 'mock' : 'real', detail,
    }
    try { this.options.onStatus?.(this.latest()) } catch { /* listener errors are isolated */ }
    if (!healthy && this.failures >= this.threshold && !this.disconnectNotified && this.options.isUnlocked?.()) {
      this.disconnectNotified = true
      try { this.options.onDisconnect?.(this.latest()) } catch { /* lock path must not throw */ }
    }
    return this.latest()
  }
}
