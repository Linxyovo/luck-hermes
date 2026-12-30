import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ATrustMonitor } from '../electron/atrust'
import { CheckpointStore } from '../electron/checkpoints'
import {
  buildRecentDates,
  isCacheFresh,
  isCompletedLocked,
  mapLeapProgress,
  mapLossLine,
  primaryActionState,
  summarizeOverview,
} from '../shared/checkpoints'

test('aTrust mock modes and dual-layer debounce auto-lock', async () => {
  const prev = process.env.HERMES_ATRUST_MOCK
  try {
    process.env.HERMES_ATRUST_MOCK = 'online'
    const online = await new ATrustMonitor().checkNow()
    assert.equal(online.online, true)
    assert.equal(online.mode, 'mock')

    process.env.HERMES_ATRUST_MOCK = 'process-only'
    const partial = await new ATrustMonitor().checkNow()
    assert.equal(partial.processOk, true)
    assert.equal(partial.channelOk, false)
    assert.equal(partial.online, false)

    process.env.HERMES_ATRUST_MOCK = 'offline'
    const off = await new ATrustMonitor().checkNow()
    assert.equal(off.online, false)
  } finally {
    if (prev === undefined) delete process.env.HERMES_ATRUST_MOCK
    else process.env.HERMES_ATRUST_MOCK = prev
  }

  let procOk = true
  let chanOk = true
  let disconnects = 0
  const mon = new ATrustMonitor({
    failureThreshold: 2,
    mock: () => undefined,
    probeProcess: async () => procOk,
    probeChannel: async () => chanOk,
    isUnlocked: () => true,
    onDisconnect: () => { disconnects++ },
  })
  assert.equal((await mon.checkNow()).online, true)

  // Single transient failure must NOT flip offline or lock.
  chanOk = false
  const firstFail = await mon.checkNow()
  assert.equal(firstFail.online, true)
  assert.equal(firstFail.consecutiveFailures, 1)
  assert.equal(disconnects, 0)

  // Recovery resets debounce counter.
  chanOk = true
  const recovered = await mon.checkNow()
  assert.equal(recovered.online, true)
  assert.equal(recovered.consecutiveFailures, 0)

  // Two consecutive failures lock exactly once.
  procOk = false
  await mon.checkNow()
  assert.equal(disconnects, 0)
  const secondFail = await mon.checkNow()
  assert.equal(secondFail.online, false)
  assert.equal(disconnects, 1)
  await mon.checkNow()
  assert.equal(disconnects, 1)
})

test('CheckpointStore crash recovery, resume, completed lock, and 14-day ledger', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-cp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const events: string[] = []
  const store = new CheckpointStore(dir, (rec) => events.push(rec.status))

  const key = '2030-01-15'
  const file = store.cachePath('loss_stopsale',key)
  writeFileSync(file, JSON.stringify({archive:'../invalid'}))
  assert.equal(store.verifiedLossDir(key), undefined)
  store.startRun('loss_stopsale',key)
  const verifiedDir = join(store.dir, 'verified-20300116-demo')
  mkdirSync(verifiedDir, { recursive: true })
  writeFileSync(file, JSON.stringify({archive:'verified-20300116-demo'}))
  store.complete('loss_stopsale',key)
  assert.equal(store.verifiedLossDir(key), verifiedDir)
  store.discard('loss_stopsale',key)
  assert.equal(existsSync(verifiedDir), false)
  // Fresh non-resume startRun must also recycle stale verified-* directories.
  const staleDir = join(store.dir, 'verified-20300116-stale')
  mkdirSync(staleDir, { recursive: true })
  writeFileSync(file, JSON.stringify({archive:'verified-20300116-stale'}))
  store.startRun('loss_stopsale', key)
  assert.equal(existsSync(staleDir), false)
  assert.equal(store.verifiedLossDir(key), undefined)
  store.discard('loss_stopsale',key)
  events.length=0

  store.startRun('daily_inventory', '2026-12-23', { modules: ['inventory', 'order'] })
  store.advance('daily_inventory', '2026-12-23', 'collect_leap', '采集完成', '2/2 组')
  store.advance('daily_inventory', '2026-12-23', 'reconcile_dict', '对账中')
  // Late earlier event must not move progress backwards.
  store.advance('daily_inventory', '2026-12-23', 'collect_leap', 'late')
  const mid = store.get('daily_inventory', '2026-12-23')!
  assert.equal(mid.nodes[0].state, 'completed')
  assert.equal(mid.nodes[1].state, 'running')

  // Simulate app restart / crash recovery.
  const reopened = new CheckpointStore(dir)
  const recovered = reopened.recoverOnStartup()
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].status, 'interrupted')
  assert.equal(recovered[0].nodes[1].state, 'interrupted')
  assert.equal(primaryActionState(recovered[0], '正式入库').kind, 'resume')
  assert.match(primaryActionState(recovered[0], '正式入库').label, /字典对账/)

  // Resume preserves completed nodes and finishes cleanly.
  reopened.startRun('daily_inventory', '2026-12-23', { resume: true })
  const resumed = reopened.get('daily_inventory', '2026-12-23')!
  assert.equal(resumed.nodes[0].state, 'completed')
  assert.equal(resumed.nodes[1].state, 'running')

  writeFileSync(reopened.cachePath('daily_inventory', '2026-12-23'), '{}')
  reopened.complete('daily_inventory', '2026-12-23', { modules: ['inventory', 'order'] })
  const done = reopened.get('daily_inventory', '2026-12-23')!
  assert.equal(done.status, 'completed')
  assert.equal(existsSync(reopened.cachePath('daily_inventory', '2026-12-23')), false)
  assert.equal(isCompletedLocked(done, ['inventory']), true)
  assert.equal(isCompletedLocked(done, ['inventory', 'arrival']), false)
  assert.equal(primaryActionState(done, '正式入库', ['inventory']).label, '✓ 12/23 已完成')

  // 14-day ledger reflects completed and pending days.
  const ledger = reopened.listRecent('daily_inventory', 14, '2026-12-24')
  assert.equal(ledger.length, 14)
  assert.equal(ledger.find((d) => d.date === '2026-12-23')?.status, 'completed')
  assert.equal(ledger.find((d) => d.date === '2026-12-24')?.status, 'pending')

  // Discard clears both record and cache file.
  writeFileSync(reopened.cachePath('daily_inventory', '2026-12-23'), '{}')
  reopened.discard('daily_inventory', '2026-12-23')
  assert.equal(reopened.get('daily_inventory', '2026-12-23'), null)
  assert.equal(existsSync(reopened.cachePath('daily_inventory', '2026-12-23')), false)
  assert.ok(events.length > 0)
})

test('Checkpoint helpers: date window, freshness, line mapping, and overview aggregation', () => {
  assert.equal(buildRecentDates('2026-12-24', 14).length, 14)
  assert.equal(isCacheFresh({ updatedAt: Date.now() }), true)
  assert.equal(isCacheFresh({ updatedAt: Date.now() - 25 * 3600 * 1000 }), false)
  assert.equal(mapLeapProgress(65, '核对盘点', '3/4 组').progress, '3/4 组')
  assert.equal(mapLeapProgress(96, '幂等写入库存流水', '').nodeId, 'write_sheets')
  assert.equal(mapLeapProgress(97, '回读校验并触发 99 / 97 刷新', '').nodeId, 'refresh_snapshots')
  assert.equal(mapLossLine('[1/2] 停售采集'), 'collect_compass')
  assert.equal(mapLossLine('[2/2] 物料汇总'), 'summarize_ledger')
  assert.equal(mapLossLine('=== 执行云端台账幂等同步与 99_看板快照刷新 ==='), 'write_ledger')
  assert.equal(mapLossLine('正在刷新 99 快照'), 'refresh_snapshot')

  const grouped = summarizeOverview([
    { key: 'loss_stopsale', title: '损耗', status: 'pending', detail: '' },
    { key: 'daily_inventory', title: '盘点', status: 'interrupted', detail: '中断' },
    { key: 'thursday_ops', title: '周四', status: 'completed', detail: '' },
  ])
  assert.equal(grouped.interrupted.length, 1)
  assert.equal(grouped.todo[0].key, 'daily_inventory')
  assert.equal(grouped.completed.length, 1)
})
