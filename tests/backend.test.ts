import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  BackendHost,
  inspectOpsWeeklyDir,
  isOpsWeeklyDirComplete,
  publicResult,
  resolveCalendarOauthPath,
  summarizeStderr,
  defaultTerminateProcess,
  buildGsheetsAuthArgs,
  buildLeapInventoryArgs,
  buildLossStatusArgs,
  findSnapshotRefreshScript,
  isOfficialAuthUrl,
  normalizeCallbackInput,
  normalizeLeapRequest,
  normalizeLossRequest,
  resolveAuditRoot,
  type BackendOptions,
  type EngineChild,
  type SpawnFn,
} from '../electron/backend'
import { disposeSchedule, engine as scheduleEngine, scheduleBusy } from '../electron/schedule'
import { validateMiniConfig } from '../electron/miniConsole'
import {
  checkMiniDeleteSelection,
  formatMiniBytes,
  formatMiniLinesInput,
  MINI_REQUIRED_VOICE_FILES,
  normalizeMiniOpsConfig,
  parseMiniLinesInput,
  validateMiniStoreName,
  validateMiniVoicePackId,
  validateMiniVoicePackName,
} from '../shared/miniConsole'
import { validate } from '../electron/auth'
import { CheckpointStore } from '../electron/checkpoints'
import { yesterdayText } from '../shared/checkpoints'
import rawDefaults from '../config/defaults.json'
import type {
  GsheetsAuthEvent,
  GsheetsAuthStatus,
  GsheetsTestResult,
  LeapInventorySummary,
  LeapProgressEvent,
  LossStatus,
  Settings,
} from '../shared/types'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, timeout = 1000) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw Error('fixture wait timeout')
    await pause(5)
  }
}

function temp(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-backend-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

class FakeChild extends EventEmitter {
  pid = 4242
  killed = false
  stdin: PassThrough & { flush?: () => void; written: string[]; flushCalls: number }
  stdout = new PassThrough()
  stderr = new PassThrough()

  constructor() {
    super()
    this.stdin = new PassThrough() as PassThrough & {
      flush?: () => void
      written: string[]
      flushCalls: number
    }
    this.stdin.written = []
    this.stdin.flushCalls = 0
    const original = this.stdin.write.bind(this.stdin) as (...args: any[]) => boolean
    this.stdin.write = ((chunk: any, ...rest: any[]) => {
      this.stdin.written.push(String(chunk))
      return original(chunk, ...rest)
    }) as typeof this.stdin.write
    this.stdin.flush = () => {
      this.stdin.flushCalls++
    }
  }

  kill() {
    this.killed = true
    return true
  }
}

type SpawnCall = {
  command: string
  args: string[]
  options: Record<string, unknown>
  child: FakeChild
}

type Harness = {
  root: string
  userDir: string
  dataWorkDir: string
  settings: Settings
  calls: SpawnCall[]
  progress: LeapProgressEvent[]
  authEvents: GsheetsAuthEvent[]
  opened: string[]
  host: BackendHost
  child(): FakeChild
}

function harness(
  t: { after: (fn: () => void) => void },
  overrides: Record<string, unknown> = {},
  extra: Partial<BackendOptions> = {},
  includeRefresh = true,
): Harness {
  const base = temp(t)
  const root = join(base, 'engine')
  const userDir = join(base, 'user')
  const dataWorkDir = join(base, 'data')
  mkdirSync(dataWorkDir, { recursive: true })
  if (includeRefresh) writeFileSync(join(dataWorkDir, 'refresh_snapshots.py'), '# fixture\n', 'utf8')
  const settings = validate({
    ...rawDefaults,
    storeName: '测试门店',
    inventorySheetId: 'fixture_inventory_sheet',
    lossSheetId: 'fixture_loss_sheet',
    recipeSheetId: 'fixture_recipe_sheet',
    dataWorkDir, scriptDir:dataWorkDir,
    gsheetsBinPath: 'C:\\Tools\\gsheets.exe',
    ...overrides,
  })
  const calls: SpawnCall[] = []
  const progress: LeapProgressEvent[] = []
  const authEvents: GsheetsAuthEvent[] = []
  const opened: string[] = []
  const spawnImpl = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    const child = new FakeChild()
    calls.push({ command, args: [...args], options, child })
    return child as unknown as EngineChild
  }) as SpawnFn
  const host = new BackendHost({
    root,
    userDir,
    getSettings: () => settings,
    resolvePython: async () => 'fixture-python',
    onLeapProgress: (event) => progress.push(event),
    onAuthEvent: (event) => authEvents.push(event),
    openExternal: (url) => opened.push(url),
    spawnImpl,
    terminate: (child) => {
      child.kill()
    },
    simpleTimeoutMs: 5000,
    ...extra,
  })
  return {
    root,
    userDir,
    dataWorkDir,
    settings,
    calls,
    progress,
    authEvents,
    opened,
    host,
    child: () => calls[calls.length - 1].child,
  }
}

function summaryFixture(mode: 'dry-run' | 'apply' = 'apply'): LeapInventorySummary {
  const snapshot = {
    status: 'ok' as const,
    updated_at: '2026-12-23T18:00:00',
    date: '2026-12-23',
    chunks: 2,
    length: 100,
    reason: '',
  }
  return {
    mode,
    date: '2026-12-23',
    counts: { inventory: { documents: 1, rows: 3 } },
    filtered_misc: 2,
    filtered_zero: 1,
    pending_new_skus: [{ gs: 'GS-FIXTURE', name: '测试新品', modules: ['order'] }],
    snapshot_99: snapshot,
    snapshot_97: snapshot,
    audit_report_path: 'C:\\HermesData\\leap_audit\\report.json',
    committed: mode === 'apply',
    snapshot_refresh: { verified: mode === 'apply' },
  }
}

const lossFixture: LossStatus = {
  stop_sale: {
    status: 'ok',
    label: '停售数据已齐备',
    slices: { A: true, B: true, C: true },
    item_rows: 14,
    goods_rows: 3,
    missing_files: [],
  },
  material_loss: {
    status: 'ok',
    label: '损耗明细已齐备',
    settled_date: '2026-12-23',
    daily_rows: 371,
    mtd_rows: 371,
    missing_files: [],
  },
  cloud_ledger: {
    status: 'unavailable',
    settled_date: '2026-12-23',
    daily_loss_rate: null,
    mtd_loss_rate: null,
    daily_stopsale_rate: null,
    mtd_stopsale_rate: null,
  },
  snapshot_99: {
    status: 'unavailable',
    updated_at: null,
    date_range: null,
    chunks: 0,
    reason: '未开启云端检查',
  },
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function expectLength(items: readonly unknown[], expected: number) {
  assert.equal(items.length, expected)
}

test('LEAP 参数安全组装：门店档案、刷新脚本路径、进度转发与摘要解析', async (t) => {
  const h = harness(t)
  const fixture = summaryFixture('apply')
  const pending = h.host.leapInventoryRun({
    mode: 'apply',
    date: '2026-12-23',
    modules: ['inventory', 'order'],
  })
  await waitFor(() => h.calls.length === 1)
  const call = h.calls[0]
  assert.equal(call.command, 'fixture-python')
  assert.equal(call.options.shell, undefined)
  assert.equal(call.args[0], '-B')
  assert.equal(argValue(call.args, '--date'), '2026-12-23')
  assert.equal(argValue(call.args, '--modules'), 'inventory,order')
  assert.ok(call.args.includes('--apply'))
  assert.equal(call.args[call.args.indexOf('--apply')], '--apply')
  assert.equal(argValue(call.args, '--store-name'), '测试门店')
  assert.equal(argValue(call.args, '--inventory-sheet-id'), 'fixture_inventory_sheet')
  assert.equal(argValue(call.args, '--loss-sheet-id'), 'fixture_loss_sheet')
  assert.equal(argValue(call.args, '--recipe-sheet-id'), 'fixture_recipe_sheet')
  assert.equal(argValue(call.args, '--audit-dir'), join(h.userDir, 'leap_audit'))
  assert.equal(argValue(call.args, '--gsheets-bin'), 'C:\\Tools\\gsheets.exe')
  const refresh = argValue(call.args, '--snapshot-refresh-cmd')
  assert.equal(refresh, join(h.dataWorkDir, 'refresh_snapshots.py'))
  assert.equal(call.options.shell, undefined)

  const child = call.child
  child.stderr.write('ignored-noise\n{"type":"progress","percent":12,"step":"读取","detail":"ok"}')
  child.stderr.write('\n{"type":"progress","percent":45,"step":"对账","detail":"detail-2"}\n')
  await tick()
  assert.deepEqual(h.progress, [
    { type: 'progress', percent: 12, step: '读取', detail: 'ok' },
    { type: 'progress', percent: 45, step: '对账', detail: 'detail-2' },
  ])
  child.stdout.write(JSON.stringify(fixture))
  child.emit('close', 0)
  assert.deepEqual(await pending, {...fixture, audit_report_path:null})
  assert.equal(h.host.busy, false)

  const dry = h.host.leapInventoryRun({
    mode: 'dry-run',
    date: '2026-12-23',
    modules: 'inventory,arrival',
  })
  await waitFor(() => h.calls.length === 2)
  const dryCall = h.calls[1]
  assert.ok(dryCall.args.includes('--dry-run'))
  assert.ok(!dryCall.args.includes('--apply'))
  assert.ok(!dryCall.args.includes('--snapshot-refresh-cmd'))
  dryCall.child.stdout.write(JSON.stringify(summaryFixture('dry-run')))
  dryCall.child.emit('close', 0)
  assert.equal((await dry).mode, 'dry-run')
})

test('LEAP 参数校验、重复提交与取消清理', async (t) => {
  const h = harness(t)
  for (const bad of [
    null,
    { mode: 'delete' },
    { mode: 'dry-run', date: '2026-02-30' },
    { mode: 'dry-run', modules: ['inventory', 'bad'] },
    { mode: 'dry-run', modules: [] },
  ]) {
    await assert.rejects(h.host.leapInventoryRun(bad), /无效/)
  }
  assert.equal(h.calls.length, 0)
  assert.deepEqual(normalizeLeapRequest({}).modules, ['inventory', 'order', 'arrival', 'thaw'])

  const running = h.host.leapInventoryRun({ mode: 'apply', date: '2026-12-23' })
  await waitFor(() => h.calls.length === 1)
  const child = h.child()
  await assert.rejects(
    h.host.leapInventoryRun({ mode: 'dry-run', date: '2026-12-23' }),
    /请勿重复/,
  )
  const rejection = assert.rejects(running, /取消/)
  assert.deepEqual(h.host.leapInventoryCancel(), { cancelled: true })
  assert.equal(child.killed, true)
  assert.equal(child.stdin.writableEnded, true)
  assert.deepEqual(h.host.leapInventoryCancel(), { cancelled: false })
  child.emit('close', null)
  await rejection
  assert.equal(h.host.busy, false)
})

test('损耗 4 格状态体检参数与云端开关，不触发任何采集脚本', async (t) => {
  const h = harness(t)
  const auditRoot = join(h.dataWorkDir, 'compass_audit')
  mkdirSync(auditRoot, { recursive: true })
  const pending = h.host.lossStatusCheck({
    date: '2026-12-23',
    lastExitCode: 10,
    checkCloud: true,
  })
  await waitFor(() => h.calls.length === 1)
  const call = h.calls[0]
  assert.equal(call.command, 'fixture-python')
  assert.equal(call.args[5], join(h.root, 'loss_status_reader.py'))
  assert.equal(argValue(call.args, '--audit-root'), auditRoot)
  assert.equal(argValue(call.args, '--date'), '2026-12-23')
  assert.equal(argValue(call.args, '--last-exit-code'), '10')
  assert.ok(call.args.includes('--check-cloud'))
  assert.equal(argValue(call.args, '--loss-sheet-id'), 'fixture_loss_sheet')
  assert.equal(argValue(call.args, '--gsheets-bin'), 'C:\\Tools\\gsheets.exe')
  assert.ok(!call.args.some((arg) => /run_daily|compass_labor|collect_daily/.test(arg)))
  call.child.stdout.write(JSON.stringify(lossFixture))
  call.child.emit('close', 0)
  assert.deepEqual(await pending, lossFixture)

  const localOnly = h.host.lossStatusCheck({})
  await waitFor(() => h.calls.length === 2)
  const localCall = h.calls[1]
  assert.ok(!localCall.args.includes('--check-cloud'))
  assert.ok(!localCall.args.includes('--last-exit-code'))
  assert.ok(!localCall.args.includes('--date'))
  localCall.child.stdout.write(JSON.stringify(lossFixture))
  localCall.child.emit('close', 0)
  assert.equal((await localOnly).material_loss.status, 'ok')
  assert.equal(resolveAuditRoot(h.dataWorkDir), auditRoot)
  assert.equal(findSnapshotRefreshScript(h.dataWorkDir), join(h.dataWorkDir, 'refresh_snapshots.py'))
  const withoutLedger = harness(t, { lossSheetId: '' })
  const fallback = withoutLedger.host.lossStatusCheck({ checkCloud: true })
  await waitFor(() => withoutLedger.calls.length === 1)
  assert.ok(!withoutLedger.calls[0].args.includes('--check-cloud'))
  assert.ok(!withoutLedger.calls[0].args.includes('--loss-sheet-id'))
  withoutLedger.calls[0].child.stdout.write(JSON.stringify(lossFixture))
  withoutLedger.calls[0].child.emit('close', 0)
  assert.equal((await fallback).cloud_ledger.status, 'unavailable')
  assert.throws(() => normalizeLossRequest({ date: 'bad-date' }))
  assert.throws(() => normalizeLossRequest({ lastExitCode: 1.5 }))
  assert.throws(() => normalizeLossRequest({ checkCloud: 'yes' }))
})

test('Google 授权状态与只读连通性检测参数组装', async (t) => {
  const h = harness(t, {}, {}, false)
  const status: GsheetsAuthStatus = {
    binary_found: true,
    binary_path: 'C:\\Tools\\gsheets.exe',
    authenticated: true,
    masked_email: 'v***4@example.com',
    reason: '已授权',
  }
  const pending = h.host.gsheetsAuthStatus()
  await waitFor(() => h.calls.length === 1)
  const call = h.calls[0]
  assert.equal(call.args[5], join(h.root, 'gsheets_auth.py'))
  assert.equal(argValue(call.args, '--action'), 'status')
  assert.equal(argValue(call.args, '--gsheets-bin'), 'C:\\Tools\\gsheets.exe')
  call.child.stdout.write(JSON.stringify(status))
  call.child.emit('close', 0)
  assert.deepEqual(await pending, {...status, binary_path:null})

  const result: GsheetsTestResult = {
    ok: false,
    inventory_ok: true,
    loss_ok: false,
    details: { loss: { ok: false, reason: '未授权' } },
  }
  const check = h.host.gsheetsAuthTestSheets()
  await waitFor(() => h.calls.length === 2)
  const testCall = h.calls[1]
  assert.equal(argValue(testCall.args, '--action'), 'test-sheets')
  assert.equal(argValue(testCall.args, '--inventory-sheet-id'), 'fixture_inventory_sheet')
  assert.equal(argValue(testCall.args, '--loss-sheet-id'), 'fixture_loss_sheet')
  testCall.child.stdout.write(JSON.stringify(result))
  testCall.child.emit('close', 1)
  assert.deepEqual(await check, result)
  assert.deepEqual(
    buildGsheetsAuthArgs('C:\\engine', h.settings, 'status').slice(0, 3),
    ['-B', '-I', '-X'],
  )
})

test('内置 Google 授权：URL 外开与推送、stdin 回调、done 去重与取消/超时清理', async (t) => {
  const oauth =
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client.apps.googleusercontent.com' +
    '&redirect_uri=http%3A%2F%2F127.0.0.1%3A8765%2Fcallback&response_type=code&scope=openid&state=fixture'
  const callback = 'http://127.0.0.1:8765/callback?code=fixture-code&state=fixture'
  const h = harness(t, {}, {}, false)
  assert.equal(isOfficialAuthUrl(oauth), true)
  assert.equal(isOfficialAuthUrl(oauth.replace('accounts.google.com', 'evil.example.com')), false)
  assert.equal(normalizeCallbackInput(callback), callback)
  assert.equal(normalizeCallbackInput('fixture-raw-code'), 'fixture-raw-code')
  assert.throws(() => normalizeCallbackInput('https://evil.example/callback'))
  assert.throws(() => normalizeCallbackInput('two words'))

  const start = await h.host.gsheetsAuthLoginStart()
  assert.deepEqual(start, { started: true })
  await waitFor(() => h.calls.length === 1)
  const call = h.calls[0]
  assert.equal(argValue(call.args, '--action'), 'login')
  assert.equal(argValue(call.args, '--gsheets-bin'), 'C:\\Tools\\gsheets.exe')
  const child = call.child
  const line = JSON.stringify({ type: 'auth_url', url: oauth }) + '\n'
  child.stdout.write(line.slice(0, 30))
  await tick()
  assert.deepEqual(h.opened, [])
  assert.deepEqual(h.authEvents, [])
  child.stdout.write(line.slice(30))
  await tick()
  assert.deepEqual(h.opened, [oauth])
  assert.deepEqual(h.authEvents, [{ type: 'auth_url' }])

  h.host.copyAuthLink(link => assert.equal(link,oauth))
  assert.deepEqual(h.host.gsheetsAuthLoginSubmitCallback(callback), { submitted: true })
  assert.equal(child.stdin.written.at(-1), callback + '\n')
  assert.equal(child.stdin.flushCalls, 1)
  assert.deepEqual(h.host.gsheetsAuthLoginSubmitCallback('fixture-raw-code'), { submitted: true })
  assert.equal(child.stdin.written.at(-1), 'fixture-raw-code\n')
  assert.equal(child.stdin.flushCalls, 2)
  assert.throws(() => h.host.gsheetsAuthLoginSubmitCallback('https://evil.example/callback'))
  assert.throws(() => h.host.gsheetsAuthLoginSubmitCallback('line1\nline2'))

  const doneLine =
    JSON.stringify({
      type: 'done',
      authenticated: true,
      masked_email: 'v***4@example.com',
      reason: '授权完成',
    }) + '\n'
  child.stdout.write(doneLine)
  await tick()
  expectLength(h.authEvents, 2)
  assert.deepEqual(h.authEvents[1], {
    type: 'done',
    authenticated: true,
    masked_email: 'v***4@example.com',
    reason: '授权完成',
  })
  child.emit('close', 0)
  await tick()
  expectLength(h.authEvents, 2)
  assert.equal(h.host.busy, false)
  assert.deepEqual(h.host.gsheetsAuthLoginSubmitCallback('late-code'), { submitted: false })

  const secondStart = await h.host.gsheetsAuthLoginStart()
  assert.deepEqual(secondStart, { started: true })
  await waitFor(() => h.calls.length === 2)
  const second = h.calls[1].child
  second.stdout.write(JSON.stringify({ type: 'auth_url', url: 'https://evil.example/auth' }) + '\n')
  await tick()
  assert.equal(h.opened.length, 1)
  expectLength(h.authEvents, 2)
  assert.deepEqual(h.host.gsheetsAuthLoginCancel(), { cancelled: true })
  assert.equal(second.killed, true)
  assert.equal(second.stdin.writableEnded, true)
  expectLength(h.authEvents, 3)
  const allAuthEvents = h.authEvents as GsheetsAuthEvent[]
  const cancelEvent = allAuthEvents.find(
    (event) => event.type === 'done' && event.authenticated === false,
  )
  assert.ok(cancelEvent && cancelEvent.type === 'done')
  assert.equal(cancelEvent.authenticated, false)
  assert.deepEqual(h.host.gsheetsAuthLoginCancel(), { cancelled: false })
  second.emit('close', null)
  await tick()
  expectLength(h.authEvents, 3)

  const timeoutHarness = harness(t, {}, { loginTimeoutMs: 30 }, false)
  const timedStart = await timeoutHarness.host.gsheetsAuthLoginStart()
  assert.deepEqual(timedStart, { started: true })
  await waitFor(() => timeoutHarness.calls.length === 1)
  await pause(80)
  assert.equal(timeoutHarness.child().killed, true)
  expectLength(timeoutHarness.authEvents, 1)
  assert.equal(timeoutHarness.authEvents[0].type, 'done')
  assert.match(
    timeoutHarness.authEvents[0].type === 'done' ? timeoutHarness.authEvents[0].reason : '',
    /超时/,
  )
  timeoutHarness.child().emit('close', null)
  await tick()
  expectLength(timeoutHarness.authEvents, 1)
})

test('刷新脚本缺失时不传 --snapshot-refresh-cmd，纯参数函数与默认值正确', async (t) => {
  const h = harness(t, {}, {}, false)
  const args = buildLeapInventoryArgs(
    'fixture-python',
    h.root,
    h.settings,
    { mode: 'apply', date: '2026-12-23', modules: ['inventory'] },
    h.userDir,
  )
  assert.ok(!args.includes('--snapshot-refresh-cmd'))
  assert.ok(args.includes('--apply'))
  assert.equal(argValue(args, '--modules'), 'inventory')
  const lossArgs = buildLossStatusArgs(h.root, h.settings, { checkCloud: false })
  assert.equal(argValue(lossArgs, '--audit-root'), join(h.dataWorkDir, 'compass_audit'))
  assert.ok(!lossArgs.includes('--check-cloud'))
  assert.equal(findSnapshotRefreshScript(h.dataWorkDir), undefined)
  const empty = validate({ ...rawDefaults })
  assert.equal(empty.storeName, '')
  assert.equal(empty.deliveryCycle, 'three_per_week')
})

test('损耗体检未设置 dataWorkDir 时回退 scriptDir，并保持旧版 compass_audit 兼容', (t) => {
  const h = harness(t, {}, {}, false)
  const legacy = join(h.dataWorkDir, 'legacy_store')
  mkdirSync(join(legacy, 'compass_audit'), { recursive: true })
  const args = buildLossStatusArgs(
    'C:\\engine',
    { ...h.settings, dataWorkDir: '', scriptDir: legacy, lossSheetId: '' },
    { checkCloud: true },
  )
  assert.equal(argValue(args, '--audit-root'), join(legacy, 'compass_audit'))
  assert.ok(!args.includes('--check-cloud'))
  assert.ok(!args.includes('--loss-sheet-id'))
  const emptyArgs = buildLossStatusArgs(
    'C:\\engine',
    { ...h.settings, dataWorkDir: '', scriptDir: '' },
    {},
  )
  assert.equal(argValue(emptyArgs, '--audit-root'), '')
})

test('引擎非零退出透传脱敏 exitCode 与 stderr 末行摘要', async (t) => {
  const h = harness(t)
  const pending = h.host.lossStatusCheck({})
  await waitFor(() => h.calls.length === 1)
  const child = h.calls[0].child
  const env = h.calls[0].options.env as Record<string, string>
  assert.equal(env.PYTHONUTF8, '1')
  assert.equal(env.PYTHONIOENCODING, 'utf-8')
  child.stderr.write('Traceback (most recent call last):\n  File "loss_status_reader.py", line 372\n')
  child.stderr.write(
    'TypeError: folder is NoneType for fixture.user@example.invalid ' +
      'token=fixture-secret-0123456789abcdef0123456789abcdef ' +
      'https://example.invalid/callback?code=fixture-secret-code ' +
      'C:\\Users\\fixtureuser\\secret\\loss.py\n',
  )
  child.emit('close', 1)
  const error = await pending.then(
    () => null,
    (e: Error) => e,
  )
  assert.ok(error)
  assert.match(error.message, /^引擎响应无效（exitCode=1）：/)
  assert.match(error.message, /TypeError: folder is NoneType/)
  assert.match(error.message, /\[redacted-email\]/)
  assert.match(error.message, /\[redacted-url\]/)
  assert.match(error.message, /\[redacted-path\]/)
  assert.doesNotMatch(error.message, /fixture\.user@example\.invalid/)
  assert.doesNotMatch(error.message, /fixture-secret/)
  assert.doesNotMatch(error.message, /example\.invalid/)
  assert.doesNotMatch(error.message, /fixtureuser/)
})

test('stdout 非 JSON、非零退出与缺块响应均返回可定位错误', async (t) => {
  const badStdout = harness(t)
  const first = badStdout.host.lossStatusCheck({})
  await waitFor(() => badStdout.calls.length === 1)
  badStdout.calls[0].child.stdout.write('not-json-banner\n')
  badStdout.calls[0].child.stderr.write('first warning\nlast diagnostic line\n')
  badStdout.calls[0].child.emit('close', 0)
  await assert.rejects(first, /引擎响应无效（exitCode=0）：last diagnostic line/)

  const nonZero = harness(t)
  const second = nonZero.host.lossStatusCheck({})
  await waitFor(() => nonZero.calls.length === 1)
  nonZero.calls[0].child.stdout.write(JSON.stringify(lossFixture))
  nonZero.calls[0].child.stderr.write('fatal detail: engine aborted\n')
  nonZero.calls[0].child.emit('close', 2)
  await assert.rejects(second, /引擎执行失败（exitCode=2）：fatal detail: engine aborted/)

  const malformed = harness(t)
  const third = malformed.host.lossStatusCheck({})
  await waitFor(() => malformed.calls.length === 1)
  malformed.calls[0].child.stdout.write(JSON.stringify({ stop_sale: {} }))
  malformed.calls[0].child.emit('close', 0)
  await assert.rejects(third, /损耗状态检测响应无效（exitCode=0）：缺少四个状态块/)
})

test('周四采集串行、分片进度与取消，stderr 错误脱敏', async t => {
  const events: string[] = []
  const h = harness(t, {hasFreshFruit:false}, {onOpsProgress: p => events.push(p.step)})
  const input = {date:'2026-12-24',upload:false,extra:[]}
  const job = h.host.opsWeeklyCollect(input)
  await waitFor(() => h.calls.length===1)
  const {args,options,child} = h.calls[0]
  assert.equal((options.env as NodeJS.ProcessEnv).PYTHONUTF8, '1')
  assert.ok(args.includes(join(h.root,'ops_weekly_collector.py')))
  assert.ok(args.includes('--no-has-fresh-fruit') && !args.includes('--upload-drive'))
  await assert.rejects(h.host.opsWeeklyCollect(input),/重复/)
  child.stderr.write('{"type":"progress","percent":')
  child.stderr.write('40,"step":"已完成两页"}\n')
  assert.deepEqual(events,['已完成两页'])
  child.stderr.write('课件离线 token=fixture_value\n')
  child.emit('close',2)
  await assert.rejects(job, e => /课件离线/.test(String(e)) && !String(e).includes('fixture_value'))
  assert.throws(()=>h.host.opsFolder('../other'))
  const next = h.host.opsWeeklyCollect(input)
  await waitFor(()=>h.calls.length===2)
  h.host.opsWeeklyCancel()
  assert.ok(h.child().killed)
  h.child().emit('close',null)
  await assert.rejects(next,/取消/)
})

test('日历 IPC 使用 stdin，拒绝拦截项及主日历，不吞 Python 错误', async t => {
  const h = harness(t)
  await assert.rejects(h.host.opsCalendar('sync-google',[{selected:true,blocked:false}],'primary'))
  await assert.rejects(h.host.opsCalendar('export-ics',[{selected:true,blocked:true}]))
  const p = h.host.opsCalendar('parse','模拟审核')
  await waitFor(()=>h.calls.length===1)
  assert.ok(!h.calls[0].args.includes('模拟审核'))
  assert.equal(h.child().stdin.read()?.toString(),'模拟审核')
  h.child().stderr.write('第 1 行：日期格式错误\n')
  h.child().emit('close',1)
  await assert.rejects(p,/日期格式错误/)
  const state = h.host.opsCalendar('calendar-status')
  await waitFor(()=>h.calls.length===2)
  h.child().stdout.write('{"status":"auth_required"}')
  h.child().emit('close',0)
  assert.equal((await state).status,'auth_required')
})

test('Python 探测期间锁定单任务，取消或退出后不得延迟拉起进程', async t => {
  let release!: (s:string) => void
  const h = harness(t, {}, {resolvePython:()=>new Promise(ok=>{release=ok})})
  const first = h.host.leapInventoryRun({})
  await assert.rejects(h.host.leapInventoryRun({}),/重复/)
  h.host.leapInventoryCancel()
  release('mock')
  await assert.rejects(first,/取消/)
  const login = h.host.gsheetsAuthLoginStart()
  await assert.rejects(h.host.gsheetsAuthLoginStart(),/正在/)
  h.host.dispose()
  release('mock')
  await assert.rejects(login,/关闭/)
  assert.equal(h.calls.length,0)
})

test('超时、关闭和迟到事件只清理一次，探活进程也收回', async t=>{
  const h = harness(t, {}, {leapTimeoutMs:30})
  await assert.rejects(h.host.leapInventoryRun({}), /超时/)
  assert.equal(h.child().killed,true)
  assert.equal(h.child().stderr.listenerCount('data'),0)
  const all=Promise.allSettled([h.host.lossStatusCheck(),h.host.gsheetsAuthStatus(),
    h.host.opsWeeklyCollect({date:'2026-12-24',upload:false,extra:[]})])
  await waitFor(()=>h.calls.length===4)
  h.host.dispose()
  h.host.dispose()
  assert.ok((await all).every(x=>x.status==='rejected'))
  assert.ok(h.calls.every(x=>x.child.killed && x.child.stdout.listenerCount('data')===0))
  assert.equal(h.host.busy,false)
})

test('异常退出不可伪装成功，BOM、横幅、异常摘要及进度均安全处理',async t=>{
  const h=harness(t)
  const failed=h.host.leapInventoryRun({})
  await waitFor(()=>h.calls.length===1)
  h.child().stdout.write(JSON.stringify(summaryFixture('dry-run')))
  h.child().emit('close',2)
  await assert.rejects(failed,/异常退出/)
  const second=h.host.leapInventoryRun({})
  await waitFor(()=>h.calls.length===2)
  const detail='https://example.invalid/?code=hidden C:\\Private Folder\\file'
  h.child().stderr.write(JSON.stringify({type:'progress',percent:100,step:'step',detail})+'\n')
  h.child().stdout.write('\uFEFFbanner\n'+JSON.stringify({...summaryFixture('dry-run'),error:detail,access_token:'hidden'},null,2)+'\nnoise')
  h.child().emit('close',1)
  const result=await second
  assert.ok(result.error)
  assert.equal(h.progress[0].percent,99)
  assert.doesNotMatch(JSON.stringify([result,h.progress]),/Private|hidden|HermesData/)
  assert.doesNotMatch(summarizeStderr('{"access_token":"private data"} '+ 'X'.repeat(40)),/private|XXXX/)
})

test('仅可信脚本目录可提供精确命名刷新器，忽略数据目录和模糊命名', t=>{
  const h=harness(t)
  const root=temp(t)
  writeFileSync(join(root,'custom_refresh_99.py'),'# mock')
  assert.equal(findSnapshotRefreshScript(root),undefined)
  const args=buildLeapInventoryArgs('mock',h.root,{...h.settings,scriptDir:root},{mode:'apply'},h.userDir)
  assert.ok(!args.includes('--snapshot-refresh-cmd'))
  assert.equal(findSnapshotRefreshScript(join(root,'sub')+'\\..'),undefined)
})

test('授权外开限定官方页及回环回调，URL 参数不进入事件',async t=>{
  const h=harness(t)
  const link='https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A8888&state=demo'
  assert.ok(!isOfficialAuthUrl(link.replace('localhost','example.invalid')))
  assert.ok(!isOfficialAuthUrl(link.replace('accounts','info@accounts')))
  await h.host.gsheetsAuthLoginStart()
  h.child().stdout.write(JSON.stringify({type:'auth_url',url:link})+'\n')
  assert.throws(()=>h.host.gsheetsAuthLoginSubmitCallback('http://localhost:8888/?state=wrong&code=demo'))
  assert.doesNotMatch(JSON.stringify(h.authEvents),/redirect_uri|state=/)
  h.host.gsheetsAuthLoginCancel()
  assert.throws(()=>h.host.copyAuthLink(()=>{}))
})

test('Windows 本地模拟进程树退出后子进程和管道均关闭', {timeout:15000,skip:process.platform!=='win32'}, async t=>{
  const dir=temp(t)
  const demo=spawn(process.execPath,['-e',[
    "const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},9000)'],{windowsHide:true})",
    "console.log(child.pid)",
  ].join(';')],{cwd:dir,windowsHide:true})
  const closed=once(demo,'close')
  const [data]=await once(demo.stdout,'data')
  const pid=Number(String(data).trim())
  assert.ok(Number.isSafeInteger(pid) && pid>0)
  process.kill(pid,0)
  defaultTerminateProcess(demo)
  await closed
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
})

test('不完整的四格结果、无核验的入库结果均不得渲染绿色', async t=>{
  const h=harness(t)
  const check=h.host.lossStatusCheck()
  await waitFor(()=>h.calls.length===1)
  h.child().stdout.write(JSON.stringify({...lossFixture,stop_sale:{status:'ok'}}))
  h.child().emit('close',0)
  await assert.rejects(check,/无效/)
  const apply=h.host.leapInventoryRun({mode:'apply'})
  await waitFor(()=>h.calls.length===2)
  h.child().stdout.write(JSON.stringify({...summaryFixture(),snapshot_refresh:{triggered:true}}))
  h.child().emit('close',0)
  await assert.rejects(apply,/双快照/)
})

test('stderr 为 JSONL 时提取可读文案并保留脱敏，周四采集报错不透传原始 JSON', async t => {
  const msg = '未找到符合日期和门店条件的文档，请核对课程列表、登录与地区'
  assert.equal(
    summarizeStderr(JSON.stringify({ type: 'progress', percent: 0, step: msg })),
    msg,
  )
  assert.equal(
    summarizeStderr(JSON.stringify({ message: '访问 https://example.invalid/a?token=secret 失败' })),
    '访问 [redacted-url] 失败',
  )
  assert.equal(
    summarizeStderr(JSON.stringify({ detail: '路径 C:\\Users\\demo\\file.py 不可读' })),
    '路径 [redacted-path]',
  )
  assert.equal(
    summarizeStderr(JSON.stringify({ status_code: 500, ok: false })),
    '{"status_code":500,"ok":false}',
  )
  const h = harness(t)
  const job = h.host.opsWeeklyCollect({ date: '2026-12-24', upload: false, extra: [] })
  await waitFor(() => h.calls.length === 1)
  h.child().stderr.write(JSON.stringify({ type: 'progress', percent: 0, step: msg }) + '\n')
  h.child().emit('close', 2)
  await assert.rejects(job, (e: Error) => {
    assert.ok(e.message.includes(msg))
    assert.ok(!e.message.includes('"type"'))
    return true
  })
})

test('多主映射冲突参数校验、CLI 透传与 error 态下结构化冲突明细保留', async (t) => {
  const h = harness(t)
  const badKey = 'bad\nkey'
  assert.throws(() => normalizeLeapRequest({ skipConflictKeys: [badKey] }), /冲突隔离键/)
  assert.throws(() => normalizeLeapRequest({ skipConflictKeys: [''] }), /冲突隔离键/)
  assert.throws(
    () => normalizeLeapRequest({ skipConflictKeys: Array.from({ length: 51 }, (_, i) => 'k' + i) }),
    /冲突隔离键/,
  )

  const conflict = {
    conflict_key: 'inventory|PD-1|PFM-X1|鲜橙',
    kind: 'ambiguous_sku_mapping',
    label: '多主映射冲突',
    module: 'inventory',
    document: 'PD-1',
    material_code: 'PFM-X1',
    material_name: '【鲜橙-清洗】预处理',
    clean_key: '鲜橙',
    match_rule: 'fruit_orange',
    action: 'isolated_skip',
    candidates: [
      { gs: 'GS-ORANGE', row_num: 3, short_name: '鲜橙', raw_name: '测试鲜橙', source: 'dictionary' },
      { gs: 'GS-NEW-ORANGE', row_num: null, short_name: '鲜橙', raw_name: '测试新橙', source: 'auto_bootstrap' },
    ],
  }

  const args = buildLeapInventoryArgs(
    'fixture-python',
    h.root,
    h.settings,
    { mode: 'apply', date: '2026-12-25', skipConflictKeys: [conflict.conflict_key] },
    h.userDir,
  )
  assert.equal(argValue(args, '--skip-conflict-key'), conflict.conflict_key)

  const run = h.host.leapInventoryRun({ mode: 'apply', date: '2026-12-25' })
  await waitFor(() => h.calls.length === 1)
  h.child().stdout.write(
    JSON.stringify({
      ...summaryFixture('apply'),
      date: '2026-12-25',
      committed: false,
      error: '存在 1 项多主映射冲突，已中止正式入库',
      mapping_conflicts: [conflict],
    }),
  )
  h.child().emit('close', 1)
  const res = await run
  assert.match(res.error ?? '', /多主映射冲突/)
  assert.deepEqual(res.mapping_conflicts, [conflict])
})

test('lossStatusCheck 在未传日期和显式昨日时均使用 verifiedLossDir，历史日期不替换', async (t) => {
  const cpDir = mkdtempSync(join(tmpdir(), 'hermes-loss-cp-'))
  t.after(() => rmSync(cpDir, { recursive: true, force: true }))
  const cp = new CheckpointStore(cpDir)
  const yesterday = yesterdayText()
  const verifiedName = 'verified-' + yesterday.replaceAll('-', '') + '-demo'
  const verifiedPath = join(cp.dir, verifiedName)
  mkdirSync(verifiedPath, { recursive: true })
  writeFileSync(cp.cachePath('loss_stopsale', yesterday), JSON.stringify({ archive: verifiedName }))

  const h = harness(t, {}, { checkpoints: cp })
  const statusPayload = JSON.stringify({
    stop_sale: { status: 'ok', label: 'ok', slices: {}, missing_files: [] },
    material_loss: { status: 'ok', label: 'ok', missing_files: [] },
    cloud_ledger: { status: 'unavailable' },
    snapshot_99: { status: 'unavailable', date_range: null, updated_at: null },
  })

  for (const [req, expectVerified] of [
    [undefined, true],
    [{ date: yesterday }, true],
    [{ date: '2026-01-01' }, false],
  ] as const) {
    const idx = h.calls.length
    const pending = h.host.lossStatusCheck(req)
    await waitFor(() => h.calls.length === idx + 1)
    h.calls[idx].child.stdout.write(statusPayload)
    h.calls[idx].child.emit('close', 0)
    await pending
    const usedRoot = argValue(h.calls[idx].args, '--audit-root')
    if (expectVerified) assert.equal(usedRoot, verifiedPath)
    else assert.notEqual(usedRoot, verifiedPath)
  }
})

test('opsWeeklyInspect 与概览完成判定：多卷+答卷识别、冲突缺失项与忽略旧档备份', (t) => {
  const dir = temp(t)
  const date = '2026-12-24'
  const stamp = '20261224'
  assert.equal(inspectOpsWeeklyDir(dir, date).status, 'empty')
  assert.equal(isOpsWeeklyDirComplete(dir, date), false)

  // Backup *_旧档_* dir must NOT make overview mark week complete
  const backup = join(dir, 'ops_weekly', `${stamp}_运营事务_旧档_120000123456`)
  mkdirSync(join(backup, 'raw_pages'), { recursive: true })
  writeFileSync(join(backup, `${stamp}_运营事务高清合集.pdf`), '%PDF-old')
  writeFileSync(join(backup, 'page_map.md'), '| 1 | old | 1 |\n')
  assert.equal(isOpsWeeklyDirComplete(dir, date), false)

  // Conflict dir missing page_map.md and raw_pages
  const root = join(dir, 'ops_weekly', `${stamp}_运营事务`)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'stray.txt'), 'x')
  const conflict = inspectOpsWeeklyDir(dir, date)
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.otherFileCount, 1)
  assert.ok(conflict.missingItems.some((m) => m.includes('page_map.md')))
  assert.ok(conflict.missingItems.some((m) => m.includes('raw_pages')))
  assert.equal(isOpsWeeklyDirComplete(dir, date), false)

  // Ready multi-volume + exam PDF (filenames only, no absolute path leak)
  mkdirSync(join(root, 'raw_pages'), { recursive: true })
  writeFileSync(join(root, `${stamp}_运营事务高清合集_part1.pdf`), '%PDF-1')
  writeFileSync(join(root, `${stamp}_运营事务高清合集_part2.pdf`), '%PDF-2')
  writeFileSync(join(root, `${stamp}_考试答卷.pdf`), '%PDF-exam')
  writeFileSync(join(root, 'page_map.md'), '# map\n| 1 | a | 1 |\n| 2 | b | 2 |\n')
  const ready = inspectOpsWeeklyDir(dir, date)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.pdfCount, 2)
  assert.deepEqual(ready.examPdfNames, [`${stamp}_考试答卷.pdf`])
  assert.equal(ready.pages, 2)
  assert.equal(ready.files.some((f) => f.includes('\\') || f.includes('/')), false)
  assert.equal(isOpsWeeklyDirComplete(dir, date), true)
})

test('opsWeeklyArchive 传 --archive-only，opsWeeklyCollect 仅显式传 --replace-existing', async (t) => {
  const h = harness(t)
  const arch = h.host.opsWeeklyArchive('2026-12-24')
  await waitFor(() => h.calls.length === 1)
  assert.ok(h.calls[0].args.includes('--archive-only'))
  h.calls[0].child.stdout.write(JSON.stringify({ status: 'ok', archived: true, archived_files: ['a.pdf', 'page_map.md'] }))
  h.calls[0].child.emit('close', 0)
  assert.deepEqual(await arch, { status: 'ok', archived: true, archivedFiles: ['a.pdf', 'page_map.md'] })

  const normal = h.host.opsWeeklyCollect({ date: '2026-12-24', upload: false, extra: [] })
  await waitFor(() => h.calls.length === 2)
  assert.equal(h.calls[1].args.includes('--replace-existing'), false)
  h.calls[1].child.stdout.write(JSON.stringify({ status: 'ok', files: [], pages: 0, bytes: 0, folder: '', pending_extra_docs: [], archived: false }))
  h.calls[1].child.emit('close', 0)
  await normal

  const replace = h.host.opsWeeklyCollect({ date: '2026-12-24', upload: false, extra: [], replaceExisting: true })
  await waitFor(() => h.calls.length === 3)
  assert.equal(h.calls[2].args.includes('--replace-existing'), true)
  h.calls[2].child.stdout.write(JSON.stringify({ status: 'ok', files: [], pages: 0, bytes: 0, folder: '', pending_extra_docs: [], archived: false }))
  h.calls[2].child.emit('close', 0)
  await replace
})

test('publicResult 保留长 conflict_key 与 600 字诊断，仍脱敏敏感字段', () => {
  const longKey = 'inventory|PD_VERY_LONG_DOCUMENT_ID_1234567890|MATERIAL_CODE_ABCDEFGHIJ|fresh_orange'
  const longError = '99/97 双快照验真未通过 [' + '时间未推进，'.repeat(55) + ']'
  const out = publicResult({
    error: longError,
    token: 'must-be-dropped',
    mapping_conflicts: [
      { conflict_key: longKey, email: 'demo@example.com' },
      { conflict_key: 'demo@example.com|C:\\Users\\x\\a.json|ok_key' },
    ],
  }) as { error: string; token?: string; mapping_conflicts: { conflict_key: string; email?: string }[] }
  assert.equal(out.token, undefined)
  assert.equal(out.mapping_conflicts[0].conflict_key, longKey)
  assert.equal(out.mapping_conflicts[0].email, undefined)
  assert.ok(!out.mapping_conflicts[1].conflict_key.includes('demo@example.com'))
  assert.ok(!out.mapping_conflicts[1].conflict_key.includes('C:\\Users'))
  assert.ok(out.error.length > 220)
  assert.ok(summarizeStderr('甲'.repeat(700)).length <= 600)
})

test('resolveCalendarOauthPath 拦截相对路径、非 .json 与不存在文件', (t) => {
  const dir = realpathSync.native(temp(t))
  assert.deepEqual(resolveCalendarOauthPath(''), {})
  assert.deepEqual(resolveCalendarOauthPath('relative/cal.json'), { errorCode: 'token_invalid' })
  assert.deepEqual(resolveCalendarOauthPath(join(dir, 'cal.txt')), { errorCode: 'token_invalid' })
  assert.deepEqual(resolveCalendarOauthPath(join(dir, 'missing.json')), { errorCode: 'token_invalid' })
  const validJson = join(dir, 'cal.json')
  writeFileSync(validJson, '{"type":"authorized_user"}', 'utf8')
  assert.deepEqual(resolveCalendarOauthPath(validJson), { path: validJson })
})

test('schedule.ts 保留 exitCode 与脱敏 stderr，并纳入 busy/dispose 生命周期', async () => {
  const spawned: FakeChild[] = []
  const spawnImpl = () => {
    const child = new FakeChild()
    spawned.push(child)
    return child as unknown as EngineChild
  }
  const failPromise = scheduleEngine(
    'C:\\engine',
    '',
    'solve',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    { spawnImpl, terminate: (c) => c.kill(), resolvePython: async () => 'fixture-py' },
  )
  await waitFor(() => spawned.length === 1)
  assert.equal(scheduleBusy(), true)
  spawned[0].stderr.write('ValueError: bad constraint token=secret123\n')
  spawned[0].emit('close', 2)
  await assert.rejects(failPromise, (err: Error) => {
    assert.match(err.message, /exitCode=2/)
    assert.match(err.message, /ValueError/)
    assert.ok(!err.message.includes('secret123'))
    return true
  })
  assert.equal(scheduleBusy(), false)

  const hangPromise = scheduleEngine(
    'C:\\engine',
    '',
    'leap',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    { spawnImpl, terminate: (c) => c.kill(), resolvePython: async () => 'fixture-py' },
  )
  await waitFor(() => spawned.length === 2)
  assert.equal(scheduleBusy(), true)
  disposeSchedule('门店切换')
  await assert.rejects(hangPromise, /门店切换/)
  assert.equal(spawned[1].killed, true)
  assert.equal(scheduleBusy(), false)
})

test('单屏机控制台共享校验：路径边界、勾选删除未下线硬拦截与配方行解析', () => {
  assert.deepEqual(validateMiniConfig({ keysDir: '', xlsxPath: '', opsConfigPath: '' }), {
    keysDir: '',
    xlsxPath: '',
    opsConfigPath: '',
  })
  assert.equal(
    validateMiniConfig({
      keysDir: 'C:\\Keys',
      xlsxPath: 'C:\\Data\\recipes.xlsx',
      opsConfigPath: 'C:\\Data\\ops.json',
    }).xlsxPath,
    'C:\\Data\\recipes.xlsx',
  )
  assert.throws(() => validateMiniConfig({ keysDir: 'relative\\keys', xlsxPath: '', opsConfigPath: '' }))
  assert.throws(() => validateMiniConfig({ keysDir: '', xlsxPath: 'C:\\Data\\recipes.csv', opsConfigPath: '' }))
  assert.throws(() => validateMiniConfig({ keysDir: '', xlsxPath: '', opsConfigPath: 'C:\\Data\\ops.txt' }))

  const devices = [
    {
      device_id: 'dev_active_01',
      store_name: '测试店A',
      cdk_hash: 'a'.repeat(64),
      cdk_display: 'K7P-***',
      cdk_type: 'single',
      status: 'active',
      device_model: 'Tab',
      os_version: 'Android 13',
      app_version: '2.1.0',
      activated_at: null,
      last_seen_at: null,
      revoked_at: null,
    },
    {
      device_id: 'dev_revoked_01',
      store_name: '测试店B',
      cdk_hash: 'b'.repeat(64),
      cdk_display: 'M2X-***',
      cdk_type: 'single',
      status: 'revoked',
      device_model: 'Tab',
      os_version: 'Android 13',
      app_version: '2.1.0',
      activated_at: null,
      last_seen_at: null,
      revoked_at: '2026-12-28T00:00:00Z',
    },
  ]
  const blocked = checkMiniDeleteSelection(devices, ['dev_revoked_01', 'dev_active_01'])
  assert.equal(blocked.allowed, false)
  assert.deepEqual(blocked.unrevokedStores, ['测试店A'])

  const allowed = checkMiniDeleteSelection(devices, ['dev_revoked_01'])
  assert.equal(allowed.allowed, true)
  assert.deepEqual(allowed.validIds, ['dev_revoked_01'])

  assert.deepEqual(parseMiniLinesInput('浓缩1份\n奶200｜满冰'), ['浓缩1份', '奶200', '满冰'])
  assert.equal(parseMiniLinesInput('   '), null)
  assert.equal(formatMiniLinesInput(['a', 'b']), 'a\nb')
  assert.deepEqual(normalizeMiniOpsConfig({}).presets, { brew: [], expiry: [] })
  assert.deepEqual(validateMiniStoreName('  测试店新名  '), { ok: true, value: '测试店新名' })
  assert.equal(validateMiniStoreName('   ').ok, false)
  assert.equal(validateMiniStoreName('店'.repeat(41)).ok, false)
  assert.equal(validateMiniStoreName('门店\n换行').ok, false)
  assert.equal(MINI_REQUIRED_VOICE_FILES.length, 14)
  assert.deepEqual(validateMiniVoicePackId('male_v2-1'), { ok: true, value: 'male_v2-1' })
  assert.equal(validateMiniVoicePackId('BadID').ok, false)
  assert.equal(validateMiniVoicePackId('a').ok, false)
  assert.deepEqual(validateMiniVoicePackName('  沉稳男声  '), { ok: true, value: '沉稳男声' })
  assert.equal(validateMiniVoicePackName('').ok, false)
  assert.equal(formatMiniBytes(1536), '1.5 KB')
})
