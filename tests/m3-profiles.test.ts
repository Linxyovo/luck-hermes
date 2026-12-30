import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import defaults from '../config/defaults.json'
import { ProfileStore } from '../electron/profiles'
import { CheckpointStore } from '../electron/checkpoints'
import { seal, unseal, validate } from '../electron/auth'
import { buildLeapInventoryArgs } from '../electron/backend'
import { seed } from '../shared/schedule'

function makeTemp(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-m3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('legacy single-store settings.json migrates losslessly into default Profile', (t) => {
  const dir = makeTemp(t)
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({ ...defaults, storeName: '旧版示范店', inventorySheetId: 'legacy_inv_sheet' }),
    'utf8',
  )
  const store = new ProfileStore(dir)
  const state = store.state()
  assert.equal(state.activeProfileId, 'default')
  assert.equal(state.profiles.length, 1)
  assert.equal(state.profiles[0].name, '旧版示范店')
  assert.equal(state.profiles[0].storageMode, 'google_sheets')
  assert.equal(state.profiles[0].settings.inventorySheetId, 'legacy_inv_sheet')

  // Brand-new store profile allows empty scriptDir
  const created = store.create('新开二店', 'local_only')
  assert.equal(created.profiles.profiles.length, 2)
  assert.equal(created.settings.scriptDir, '')
  assert.equal(created.settings.inventorySheetId, '')
  assert.equal(validate(created.settings).scriptDir, '')

  const active = store.active()
  assert.equal(active.storageMode, 'local_only')
  assert.notEqual(store.schedulePath(active.id), store.schedulePath('default'))

  // Switch back and delete second profile
  store.switch('default')
  assert.equal(store.active().id, 'default')
  assert.throws(() => {
    store.delete(active.id)
    store.delete('default')
  }, /至少保留一个/)
})

test('CheckpointStore isolates 14-day ledgers per profile namespace', (t) => {
  const dir = makeTemp(t)
  const cp = new CheckpointStore(dir)
  cp.setNamespace('default')
  cp.startRun('daily_inventory', '2026-12-24')
  cp.complete('daily_inventory', '2026-12-24')
  assert.equal(cp.get('daily_inventory', '2026-12-24')?.status, 'completed')

  cp.setNamespace('store_second')
  assert.equal(cp.get('daily_inventory', '2026-12-24'), null)
  const secondLedger = cp.listRecent('daily_inventory', 14, '2026-12-24')
  assert.equal(secondLedger.find((e) => e.date === '2026-12-24')?.status, 'pending')

  cp.setNamespace('default')
  assert.equal(cp.get('daily_inventory', '2026-12-24')?.status, 'completed')
})

test('hermes_vault.enc round-trips multiple store profiles and preserves legacy vault compat', async (t) => {
  const dir = makeTemp(t)
  const store = new ProfileStore(dir)
  const firstWs = { current: seed(undefined, '2026-12-21'), history: [] }
  store.writeWorkspace('default', firstWs)
  const second = store.create('测试分店', 'google_sheets')
  store.setStorageMode(second.profiles.activeProfileId, 'local_only')
  const secondWs = { current: seed(undefined, '2026-12-28'), history: [] }
  store.writeWorkspace(second.profiles.activeProfileId, secondWs)

  const pass = 'fixture-m3-vault-pass'
  const packed = await seal(
    {
      settings: store.activeSettings(),
      tokens: {},
      profiles: store.state(),
      workspaces: store.exportWorkspaces(),
    },
    pass,
  )
  const restored = await unseal(packed, pass)
  assert.equal(restored.profiles?.profiles.length, 2)
  assert.equal(restored.profiles?.activeProfileId, second.profiles.activeProfileId)
  assert.equal(restored.workspaces?.default.current.week, '2026-12-21')
  assert.equal(restored.workspaces?.[second.profiles.activeProfileId].current.week, '2026-12-28')

  // Legacy single-profile vault still unseals cleanly without profiles field
  const legacyPacked = await seal({ settings: validate(defaults), tokens: {} }, pass)
  const legacyOut = await unseal(legacyPacked, pass)
  assert.equal(legacyOut.profiles, undefined)
  assert.equal(legacyOut.workspaces, undefined)
})

test('buildLeapInventoryArgs passes --auto-bootstrap and --profile-id', () => {
  const args = buildLeapInventoryArgs(
    'python.exe',
    'C:\\engine',
    { ...defaults, scriptDir: '' },
    { mode: 'dry-run', date: '2026-12-23', modules: ['inventory'] },
    'C:\\userData',
    { profileId: 'store_abc', auditDir: 'C:\\userData\\profiles\\store_abc\\leap_audit' },
  )
  assert.ok(args.includes('--auto-bootstrap'))
  assert.equal(args[args.indexOf('--profile-id') + 1], 'store_abc')
  assert.equal(args[args.indexOf('--audit-dir') + 1], 'C:\\userData\\profiles\\store_abc\\leap_audit')
})
