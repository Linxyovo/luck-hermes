import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  merge,
  exclude,
  total,
  preferences,
  resolveInventoryStartDate,
  validateInventoryOptions,
  snapshotAdvanced,
  snapshotsRefreshed,
  type Snapshot,
} from '../shared/inventory'
import { read, store, seal, unseal, validate } from '../electron/auth'
import rawSettings from '../config/defaults.json'

const settings = validate(rawSettings)

test('盘点队列去重、同名不同来源、移除与字节汇总', () => {
  const a = { id: 'a', bytes: 12, name: 'demo.jpg', cloud: true }
  const b = { ...a, id: 'b', cloud: false }
  const queue = merge([a], [a, b, b])
  assert.equal(total(queue), 24)
  assert.deepEqual(exclude(queue, 'a'), [b])
  assert.equal(total(queue), 24)
})

test('投递箱与通道本地持久化，拒绝相对路径或无效通道', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'hermes-prefs-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const file = join(temp, 'inventory.json')
  assert.deepEqual(read(file, preferences()), { inbox: '', channel: 'antigravity' })
  const prefs = preferences({ inbox: 'G:\\My Drive\\Demo', channel: 'codex' })
  store(file, prefs)
  assert.deepEqual(preferences(read(file, preferences())), prefs)
  assert.throws(() => preferences({ ...prefs, inbox: '..\\unsafe' }))
  assert.throws(() => preferences({ ...prefs, channel: 'other' as 'codex' }))
})

test('hermes_vault.enc 盘点偏好往返及旧包兼容', async () => {
  const password = randomUUID()
  const legacy = { settings, tokens: {} }
  const fresh = { ...legacy, inventory: preferences({ inbox: 'G:\\模拟', channel: 'codex' }) }
  for (const v of [fresh, legacy]) {
    const data = await seal(v, password)
    assert.deepEqual(await unseal(data, password), v)
    assert.ok(!data.includes('模拟'))
  }
})

test('v0.3.6 快照刷新判定：未变化时拦截人工误清理', () => {
  const base: Snapshot = {
    ok: true,
    verified: false,
    reason: '',
    snapshot_99_updated_at: '2026-12-24T10:00:00+08:00',
    snapshot_97_updated_at: '2026-12-24T10:00:00+08:00',
    snapshot_99_rows: 100,
    snapshot_97_rows: 2,
  }
  assert.equal(snapshotAdvanced('2026-12-24T10:00:00+08:00', '2026-12-24T10:00:00+08:00'), false)
  assert.equal(snapshotAdvanced('2026-12-24T10:00:00+08:00', '2026-12-24T10:05:00+08:00'), true)
  assert.equal(snapshotAdvanced('2026-12-24T10:00:00+08:00', null), false)
  assert.equal(snapshotsRefreshed(base, { ...base }), false)
  assert.equal(
    snapshotsRefreshed(base, { ...base, snapshot_99_updated_at: '2026-12-24T10:05:00+08:00' }),
    false,
  )
  assert.equal(
    snapshotsRefreshed(base, {
      ...base,
      snapshot_99_updated_at: '2026-12-24T10:05:00+08:00',
      snapshot_97_updated_at: '2026-12-24T10:05:00+08:00',
    }),
    true,
  )
  assert.equal(snapshotsRefreshed(undefined, { ...base, verified: true }), true)
  assert.equal(snapshotsRefreshed(base, undefined), false)
})

test('补录报损 IPC 日期边界校验：支持前日业务日期，严格拒绝非法日期', () => {
  // Explicit previous business date wins
  assert.equal(resolveInventoryStartDate({ date: '2026-12-26' }, '2026-12-27', '2026-12-27'), '2026-12-26')
  // Options validation accepts real calendar dates and rejects invalid ones
  assert.deepEqual(
    validateInventoryOptions({ mode: 'inventory', date: '2026-12-26', remove: true }),
    { mode: 'inventory', date: '2026-12-26', remove: true },
  )
  for (const bad of ['', '2026-02-30', '2026-13-01', 'bad', null, 123]) {
    assert.throws(() => resolveInventoryStartDate({ date: bad }, '2026-12-27', '2026-12-27'), /业务日期格式无效/)
    assert.throws(() => validateInventoryOptions({ mode: 'inventory', date: bad, remove: true }), /盘点参数无效/)
  }
  // Omitted date preserves current option date, else uses fallback
  assert.equal(resolveInventoryStartDate(undefined, '2026-12-26', '2026-12-27'), '2026-12-26')
  assert.equal(resolveInventoryStartDate({}, '', '2026-12-27'), '2026-12-27')
  assert.throws(() => resolveInventoryStartDate('invalid', '2026-12-26', '2026-12-27'), /盘点启动参数无效/)
})
