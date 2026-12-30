import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { read, seal, store, unseal, validate } from '../electron/auth'
import rawDefaults from '../config/defaults.json'
import type { Settings } from '../shared/types'

const PROFILE_KEYS = [
  'storeName',
  'deliveryCycle',
  'inventorySheetId',
  'lossSheetId',
  'recipeSheetId',
  'dataWorkDir',
  'gsheetsBinPath',
] as const

function temp(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-profile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('门店档案默认值为通用空值，旧 settings.json 缺字段平滑补齐并可持久化', (t) => {
  const fresh = validate(rawDefaults)
  assert.equal(fresh.storeName, '')
  assert.equal(fresh.deliveryCycle, 'three_per_week')
  assert.equal(fresh.inventorySheetId, '')
  assert.equal(fresh.lossSheetId, '')
  assert.equal(fresh.recipeSheetId, '')
  assert.equal(fresh.dataWorkDir, '')
  assert.equal(fresh.gsheetsBinPath, '')

  const dir = temp(t)
  const file = join(dir, 'settings.json')
  const legacy = { ...rawDefaults } as Record<string, unknown>
  for (const key of PROFILE_KEYS) delete legacy[key]
  legacy.overview = rawDefaults.overview
  writeFileSync(file, JSON.stringify(legacy), 'utf8')

  const migrated = validate(read(file, rawDefaults))
  assert.equal(migrated.overview, rawDefaults.overview)
  assert.equal(migrated.storeName, '')
  assert.equal(migrated.deliveryCycle, 'three_per_week')
  assert.equal(migrated.inventorySheetId, '')
  assert.equal(migrated.lossSheetId, '')
  assert.equal(migrated.recipeSheetId, '')
  assert.equal(migrated.dataWorkDir, '')
  assert.equal(migrated.gsheetsBinPath, '')

  const updated = validate({
    ...migrated,
    storeName: '  测试门店  ',
    deliveryCycle: 'two_per_week',
    inventorySheetId: 'fixture_inventory_sheet',
    lossSheetId: 'fixture_loss_sheet',
    recipeSheetId: 'fixture_recipe_sheet',
    dataWorkDir: 'C:\\HermesData',
    gsheetsBinPath: 'C:\\Tools\\gsheets.exe',
  })
  assert.equal(updated.storeName, '测试门店')
  assert.equal(updated.deliveryCycle, 'two_per_week')
  assert.equal(updated.inventorySheetId, 'fixture_inventory_sheet')
  store(file, updated)
  const reloaded = validate(read(file, rawDefaults))
  assert.deepEqual(reloaded, updated)

  for (const cycle of ['three_per_week', 'two_per_week', 'daily'] as const)
    assert.equal(validate({ ...updated, deliveryCycle: cycle }).deliveryCycle, cycle)
  assert.throws(() => validate({ ...updated, deliveryCycle: 'weekly' }))
  assert.throws(() => validate({ ...updated, dataWorkDir: 'relative\\folder' }))
  assert.throws(() => validate({ ...updated, gsheetsBinPath: 'relative\\gsheets.exe' }))
  assert.throws(() => validate({ ...updated, storeName: 42 }))
  assert.throws(() => validate({ ...updated, inventorySheetId: 'bad\u0000id' }))
  assert.throws(() => validate(null))
})

test('hermes_vault.enc 加密往返携带门店档案，并兼容缺字段的 v0.2/v0.3 旧包', async () => {
  const password = 'fixture-passphrase-only-for-tests'
  const current = validate({
    ...rawDefaults,
    storeName: '测试门店',
    deliveryCycle: 'daily',
    inventorySheetId: 'fixture_inventory_sheet',
    lossSheetId: 'fixture_loss_sheet',
    recipeSheetId: 'fixture_recipe_sheet',
    dataWorkDir: 'C:\\HermesData',
    gsheetsBinPath: 'C:\\Tools\\gsheets.exe',
  })
  const sealed = await seal({ settings: current, tokens: {} }, password)
  assert.ok(!sealed.includes('测试门店'))
  assert.ok(!sealed.includes('fixture_inventory_sheet'))
  assert.ok(!sealed.includes('C:\\HermesData'))
  const opened = await unseal(sealed, password)
  assert.deepEqual(opened.settings, current)
  assert.deepEqual(opened.tokens, {})
  assert.equal(opened.workspace, undefined)
  assert.equal(opened.inventory, undefined)

  const legacySettings = { ...current } as Record<string, unknown>
  for (const key of PROFILE_KEYS) delete legacySettings[key]
  const legacySealed = await seal(
    { settings: legacySettings as unknown as Settings, tokens: {} },
    password,
  )
  const legacyOpened = await unseal(legacySealed, password)
  assert.equal(legacyOpened.settings.scriptDir, current.scriptDir)
  assert.equal(legacyOpened.settings.overview, current.overview)
  assert.equal(legacyOpened.settings.storeName, '')
  assert.equal(legacyOpened.settings.deliveryCycle, 'three_per_week')
  assert.equal(legacyOpened.settings.inventorySheetId, '')
  assert.equal(legacyOpened.settings.lossSheetId, '')
  assert.equal(legacyOpened.settings.recipeSheetId, '')
  assert.equal(legacyOpened.settings.dataWorkDir, '')
  assert.equal(legacyOpened.settings.gsheetsBinPath, '')

  const legacyPartial = {
    ...legacySettings,
    storeName: '旧包测试门店',
    deliveryCycle: 'two_per_week',
    unknownLegacyField: 'ignored',
  }
  const partialOpened = await unseal(
    await seal({ settings: legacyPartial as unknown as Settings, tokens: { keep: 'fixture' } }, password),
    password,
  )
  assert.equal(partialOpened.settings.storeName, '旧包测试门店')
  assert.equal(partialOpened.settings.deliveryCycle, 'two_per_week')
  assert.equal(partialOpened.settings.inventorySheetId, '')
  assert.deepEqual(partialOpened.tokens, { keep: 'fixture' })
  await assert.rejects(unseal(sealed, password + '-wrong'))
  await assert.rejects(unseal(Buffer.from('not-a-vault'), password))
})

test('周四运营档案持久化、加密迁移与 v0.3.2 缺字段兼容', async t => {
  const file = join(temp(t), 'settings.json')
  const pass = 'fixture-passphrase'
  const profile = validate({ ...rawDefaults, storeType: 'franchise', hasFreshFruit: false,
    hasSyrupMachine: false, storeRegionKeywords: '测试区甲,测试区乙',
    opsCalendarName: '模拟运营日历', opsDriveFolderPath: '模拟归档/教学' })
  store(file, profile)
  assert.deepEqual(validate(read(file, {})), profile)
  const pkg = await seal({settings: profile, tokens: {}}, pass)
  assert.ok(!pkg.includes(profile.opsCalendarName))
  assert.deepEqual((await unseal(pkg, pass)).settings, profile)
  const old: Record<string, unknown> = {...rawDefaults}
  for (const key of ['storeType','hasFreshFruit','hasSyrupMachine','storeRegionKeywords','opsCalendarName','opsDriveFolderPath'])
    delete old[key]
  const legacy = await seal({settings: old as Settings, tokens:{}},pass)
  assert.deepEqual((await unseal(legacy,pass)).settings, rawDefaults)
  for (const patch of [{storeType:'x'}, {hasFreshFruit:1}, {opsCalendarName:' '},
      {opsCalendarName:'PRIMARY'}, {opsDriveFolderPath:'../outside'}])
    assert.throws(() => validate({...profile,...patch}))
})

test('三表链接自动提取，拦截看板、仿冒域、目录跳转和命令解释器',()=>{
  const url = 'https://docs.google.com/spreadsheets/d/demo_123-abc/edit?gid=1#gid=1'
  const value = validate({...rawDefaults, inventorySheetId:url, recipeSheetId:url, lossSheetId:url})
  for (const id of [value.inventorySheetId,value.recipeSheetId,value.lossSheetId]) assert.equal(id,'demo_123-abc')
  assert.throws(()=>validate({...value,lossSheetId:'https://script.google.com/macros/s/demo/exec'}),/看板网页/)
  for (const record of [
    {recipeSheetId:url.replace('.com','.com.invalid')},{inventorySheetId:'--apply'},
    {gsheetsBinPath:'C:\\Tools\\gsheets.cmd'}, {python:'C:\\Tools\\cmd.exe'},
    {dataWorkDir:'D:\\work\\..\\dir'}, {scriptDir:'C:\\temp:stream'},
  ]) assert.throws(()=>validate({...value,...record}))
})

test('BOM 本机配置和旧包内废弃 CLI 迁移不带入可执行命令', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hermes-old-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'settings.json')
  writeFileSync(file,'\uFEFF'+JSON.stringify(rawDefaults))
  assert.deepEqual(read(file,{}),rawDefaults)
  const settings=validate(rawDefaults)
  const pass=crypto.randomUUID()
  const data=await seal({settings:{...settings,gsheetsBinPath:'D:\\Tools\\gsheets.cmd',lossSheetId:'demo'},tokens:{}},pass)
  const decoded=await unseal(data,pass)
  assert.equal(decoded.settings.gsheetsBinPath,'')
  assert.equal(decoded.settings.lossSheetId,'demo')
})

test('允许清空 3 条看板 URL 保存，并校验可选 opsCalendarOauthPath 仅接受本机 .json', () => {
  const cleared = validate({ ...rawDefaults, overview: '', loss: '', orders: '' })
  assert.equal(cleared.overview, '')
  assert.equal(cleared.loss, '')
  assert.equal(cleared.orders, '')
  assert.throws(() => validate({ ...rawDefaults, overview: 'http://example.com' }))
  assert.throws(() => validate({ ...rawDefaults, loss: 'not-a-url' }))

  assert.equal('opsCalendarOauthPath' in validate({ ...rawDefaults, opsCalendarOauthPath: '' }), false)
  const withCal = validate({ ...rawDefaults, opsCalendarOauthPath: 'C:\\Tools\\cal_oauth.json' })
  assert.equal(withCal.opsCalendarOauthPath, 'C:\\Tools\\cal_oauth.json')
  assert.throws(() => validate({ ...rawDefaults, opsCalendarOauthPath: 'relative\\cal.json' }))
  assert.throws(() => validate({ ...rawDefaults, opsCalendarOauthPath: 'C:\\Tools\\cal.txt' }))
})
