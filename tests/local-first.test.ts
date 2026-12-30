import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computeCoverageDays,
  computeOrderDays,
  deliveryDaysFromLegacyCycle,
  formatDeliverySummary,
  legacyCycleFromDeliveryDays,
  normalizeDeliveryDays,
  normalizeLeadDays,
  resolveDeliveryDays,
} from '../shared/delivery'
import { Auth, validate } from '../electron/auth'
import { ProfileStore } from '../electron/profiles'
import { detectSystemBrowser, inferBrowserKindFromPath, resolveChromeProfileDir } from '../electron/runner'
import {
  buildEmbeddedPartition,
  buildEphemeralPartition,
  cleanupEphemeralSession,
  isAllowedEmbeddedUrl,
  isEphemeralPartition,
} from '../electron/embeddedBrowser'
import { computeReviewFromLocalDb } from '../electron/reviewEngine'
import { buildLeapInventoryArgs } from '../electron/backend'
import {
  checkedWorkspace,
  normalizeStoreScheduleRules,
  seed as scheduleSeed,
} from '../shared/schedule'
import {
  assertSafeLocalStoragePath,
  CURRENT_SCHEMA_VERSION,
  LocalDbRegistry,
  LocalStoreDb,
} from '../electron/localDb'
import { exportRecipesToXlsx, exportStoreDbToXlsx, sanitizeSpreadsheetText } from '../electron/xlsxExport'
import {
  assertSafeReadOnlyImportPath,
  commitRecipesImport,
  loadAndPreviewRecipesXlsx,
  mapRecipeLifecycleStatus,
  parseRecipesXlsxBuffer,
} from '../electron/xlsxImport'
import { buildMiniRecipeSyncItems } from '../shared/miniConsole'
import {
  CROWN_TICKS,
  CROWN_WIRES,
  computeHoverDamping,
  computeKeyPulse,
  computeRippleRadius,
  computeTaskProgressPct,
  computeUnlockProgress,
  crownDimensions,
  resolveTargetFps,
} from '../src/components/crownMath'
import {
  extractLocalPageMapSummary,
  readOpsArchivePage,
  scanAndSyncOpsArchive,
  summarizeOpsWithAi,
} from '../electron/opsArchive'
import {
  isMirrorDue,
  pruneOldMirrors,
  runDriveMirrorBackup,
  validateDriveMirrorDir,
} from '../electron/driveMirror'
import { exportBackupPackage, importBackupPackage } from '../electron/backupBundle'
import { createZip, readZip } from '../electron/zipLite'
import { LOCAL_DB_TABLES } from '../shared/localDb'
import { seed } from '../shared/schedule'
import defaults from '../config/defaults.json'

function makeTemp(t: { after: (fn: () => void) => void }, prefix = 'hermes-s1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('deliveryDays: normalization, summary, coverage days, order days, and legacy cycle migration', () => {
  assert.deepEqual(normalizeDeliveryDays([5, 1, 3, 1]), [1, 3, 5])
  assert.throws(() => normalizeDeliveryDays([]))
  assert.throws(() => normalizeDeliveryDays([0, 2]))
  assert.throws(() => normalizeDeliveryDays([1, 8]))
  assert.throws(() => normalizeDeliveryDays([1.5]))
  assert.throws(() => normalizeDeliveryDays('1,3,5'))

  assert.equal(normalizeLeadDays(undefined), 2)
  assert.equal(normalizeLeadDays(3), 3)
  assert.throws(() => normalizeLeadDays(0))
  assert.throws(() => normalizeLeadDays(8))

  assert.equal(formatDeliverySummary([1, 2, 3, 4, 5, 6]), '每周 6 配 · 周一至周六到货')
  assert.equal(formatDeliverySummary([1, 3, 5]), '每周 3 配 · 周一/三/五到货')
  assert.equal(formatDeliverySummary([1, 2, 3, 4, 5, 6, 7]), '每日配送 · 周一至周日到货')

  assert.deepEqual(computeCoverageDays([1, 2, 3, 4, 5, 6]), { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 2 })
  assert.deepEqual(computeCoverageDays([1, 3, 5]), { 1: 2, 3: 2, 5: 3 })
  assert.deepEqual(computeCoverageDays([4]), { 4: 7 })

  assert.deepEqual(computeOrderDays([1, 3, 5], 2), { 1: 6, 3: 1, 5: 3 })
  assert.deepEqual(computeOrderDays([1, 2, 3, 4, 5, 6], 1), { 1: 7, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5 })

  assert.deepEqual(deliveryDaysFromLegacyCycle('three_per_week'), [1, 3, 5])
  assert.deepEqual(deliveryDaysFromLegacyCycle('two_per_week'), [2, 5])
  assert.deepEqual(deliveryDaysFromLegacyCycle('daily'), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(resolveDeliveryDays({ deliveryCycle: 'two_per_week' }), [2, 5])
  assert.equal(legacyCycleFromDeliveryDays([1, 2, 3, 4, 5, 6, 7]), 'daily')
  assert.equal(legacyCycleFromDeliveryDays([2, 5]), 'two_per_week')
  assert.equal(legacyCycleFromDeliveryDays([1, 2, 3, 4, 5, 6]), 'three_per_week')
})

test('localDb: node:sqlite WAL init, idempotent schema v1, forbidden path guard, status & preview', (t) => {
  const dir = makeTemp(t)
  const dbDir = join(dir, 'store_alpha')
  const dbFile = join(dbDir, 'store.db')
  const storeDb = new LocalStoreDb(dbDir, dbFile)
  try {
    let db = storeDb.open()
    const journal = db.prepare('PRAGMA journal_mode').get() as Record<string, unknown>
    assert.equal(String(Object.values(journal)[0]).toLowerCase(), 'wal')
    const fk = db.prepare('PRAGMA foreign_keys').get() as Record<string, unknown>
    assert.equal(Number(Object.values(fk)[0]), 1)
    assert.equal(storeDb.schemaVersion(), CURRENT_SCHEMA_VERSION)

    // Re-opening is idempotent and keeps all 13 tables intact
    storeDb.close()
    db = storeDb.open()
    assert.equal(storeDb.schemaVersion(), CURRENT_SCHEMA_VERSION)

    const settings = validate({ ...defaults, storeName: '星河示范店', deliveryDays: [1, 2, 3, 4, 5, 6], leadDays: 2 })
    storeDb.syncProfileMeta('default', 'local_only', settings)

    db.prepare(
      'INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('GS-DEMO-01', '示范纯牛奶', '示范奶', '乳基', '箱', '2026-12-30T10:00:00Z')

    const stHidden = storeDb.status('local_only', false)
    assert.equal(stHidden.ready, true)
    assert.equal(stHidden.schemaVersion, CURRENT_SCHEMA_VERSION)
    assert.equal(stHidden.tableCounts.sku_dictionary, 1)
    assert.equal(stHidden.dataDirDisplay, undefined)
    for (const tbl of LOCAL_DB_TABLES) {
      assert.equal(typeof stHidden.tableCounts[tbl], 'number')
    }

    const preview = storeDb.previewTable('sku_dictionary', 10, 0)
    assert.equal(preview.total, 1)
    assert.equal(preview.rows[0].gs_code, 'GS-DEMO-01')

    // Reject unregistered table name (SQL injection defense)
    assert.throws(() => storeDb.previewTable('sqlite_master'), /不允许查询/)
    assert.throws(() => storeDb.previewTable('sku_dictionary; DROP TABLE store_meta;--'), /不允许查询/)

    // Reject forbidden F:\Luckin and relative paths Fail-Closed
    assert.throws(() => assertSafeLocalStoragePath('F:\\Luckin\\data'), /受保护的业务目录/)
    assert.throws(() => assertSafeLocalStoragePath('f:/luckin'), /受保护的业务目录/)
    assert.throws(() => assertSafeLocalStoragePath('relative\\dir'), /本机绝对路径/)
  } finally {
    storeDb.close()
  }
})

test('xlsxExport: pure-Node OOXML .xlsx generation with XML & Excel formula injection defense', (t) => {
  const dir = makeTemp(t)
  const storeDb = new LocalStoreDb(join(dir, 'db'), join(dir, 'db', 'store.db'))
  try {
    const db = storeDb.open()
    const now = '2026-12-30T12:00:00Z'

    db.prepare(
      'INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('GS-001', '=CMD|" /C calc"!A0 & <tag>', '+1+1', '包材', '个', now)
    db.prepare(
      'INSERT INTO inventory_snapshots(business_date, gs_code, counted_qty, unit_label, base_qty, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('2026-12-30', 'GS-001', 12.5, '盒', 12.5, 'local', now)
    db.prepare(
      'INSERT INTO recipes_and_shelf_life(category, item_name, lifecycle_status, shelf_life_text, pump_slot, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('奶咖', '@SUM(A1:A2)', 'normal', '冷藏 24h', '左2', '-danger', now)

    assert.equal(sanitizeSpreadsheetText('=1+1'), "'=1+1")
    assert.equal(sanitizeSpreadsheetText('+cmd'), "'+cmd")
    assert.equal(sanitizeSpreadsheetText('-cmd'), "'-cmd")
    assert.equal(sanitizeSpreadsheetText('@SUM'), "'@SUM")
    assert.equal(sanitizeSpreadsheetText('普通品名'), '普通品名')

    const outPath = join(dir, 'export.xlsx')
    const res = exportStoreDbToXlsx(storeDb, outPath)
    assert.equal(res.saved, true)
    assert.equal(res.sheets?.length, 5)
    assert.equal(res.totalRows, 3)

    const entries = readZip(readFileSync(outPath))
    assert.ok(entries.has('[Content_Types].xml'))
    assert.ok(entries.has('xl/workbook.xml'))
    assert.ok(entries.has('xl/worksheets/sheet1.xml'))
    assert.ok(entries.has('xl/worksheets/sheet5.xml'))

    const wbXml = entries.get('xl/workbook.xml')!.toString('utf8')
    for (const name of ['SKU字典', '每日实盘', '订货与到货', '损耗与停售', '在售配方与效期']) {
      assert.ok(wbXml.includes(`name="${name}"`), `missing sheet ${name}`)
    }

    const sheet1Xml = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8')
    assert.ok(sheet1Xml.includes('&apos;=CMD|&quot; /C calc&quot;!A0 &amp; &lt;tag&gt;'))
    assert.ok(sheet1Xml.includes('&apos;+1+1'))

    const sheet5Xml = entries.get('xl/worksheets/sheet5.xml')!.toString('utf8')
    assert.ok(sheet5Xml.includes('&apos;@SUM(A1:A2)'))
    assert.ok(sheet5Xml.includes('&apos;-danger'))
  } finally {
    storeDb.close()
  }
})

test('backupBundle: encrypted & plain .lhpkg round-trip, tamper/wrong-pass/Zip-slip rejection, and atomic rollback', async (t) => {
  const srcDir = makeTemp(t, 'hermes-pkg-src-')
  const dstDir = makeTemp(t, 'hermes-pkg-dst-')
  const outDir = makeTemp(t, 'hermes-pkg-out-')

  const srcProfiles = new ProfileStore(srcDir)
  srcProfiles.initializeFirstStore({
    storeName: '星河示范店',
    deliveryDays: [1, 2, 3, 4, 5, 6],
    leadDays: 2,
  })
  const srcDbs = new LocalDbRegistry(srcDir)
  const dstDbs = new LocalDbRegistry(dstDir)
  const rbDir = makeTemp(t, 'hermes-pkg-rb-')
  const rbDbs = new LocalDbRegistry(rbDir)
  try {
    const active = srcProfiles.active()
    const db = srcDbs.get(active.id, active.settings, active.storageMode)
    db.open()
      .prepare(
        'INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('GS-MIG-1', '迁移测试物料', '迁移料', '果浆', '盒', '2026-12-30T10:00:00Z')
    srcProfiles.writeWorkspace(active.id, { current: seed(undefined, '2026-12-28'), history: [] })

    // 1) Encrypted round-trip
    const encPath = join(outDir, 'backup-enc.lhpkg')
    const expEnc = await exportBackupPackage({
      destPath: encPath,
      userDir: srcDir,
      appVersion: '0.5.1',
      profileStore: srcProfiles,
      localDbs: srcDbs,
      options: { password: 'fixture-backup-password', plain: false },
    })
    assert.equal(expEnc.saved, true)
    assert.equal(expEnc.encrypted, true)

    const dstProfiles = new ProfileStore(dstDir)

    // Wrong password fails closed
    await assert.rejects(
      importBackupPackage({
        filePath: encPath,
        password: 'wrong-password-123',
        userDir: dstDir,
        profileStore: dstProfiles,
        localDbs: dstDbs,
      }),
      /迁移口令错误或迁移包已损坏/,
    )

    // Tampered encrypted package fails closed
    const tamperedEnc = join(outDir, 'tampered-enc.lhpkg')
    const encRaw = Buffer.from(readFileSync(encPath))
    encRaw[encRaw.length - 3] ^= 0xff
    writeFileSync(tamperedEnc, encRaw)
    await assert.rejects(
      importBackupPackage({
        filePath: tamperedEnc,
        password: 'fixture-backup-password',
        userDir: dstDir,
        profileStore: dstProfiles,
        localDbs: dstDbs,
      }),
      /迁移口令错误或迁移包已损坏/,
    )

    // Valid encrypted import restores profile, SQLite rows, and workspace
    const impEnc = await importBackupPackage({
      filePath: encPath,
      password: 'fixture-backup-password',
      userDir: dstDir,
      profileStore: dstProfiles,
      localDbs: dstDbs,
    })
    assert.equal(impEnc.imported, true)
    assert.equal(dstProfiles.active().name, '星河示范店')
    assert.deepEqual(dstProfiles.activeSettings().deliveryDays, [1, 2, 3, 4, 5, 6])
    const restoredDb = dstDbs.get(dstProfiles.active().id, dstProfiles.activeSettings(), dstProfiles.active().storageMode)
    const restoredPreview = restoredDb.previewTable('sku_dictionary', 10, 0)
    assert.equal(restoredPreview.total, 1)
    assert.equal(restoredPreview.rows[0].gs_code, 'GS-MIG-1')
    assert.equal(dstProfiles.readWorkspace(dstProfiles.active().id)?.current.week, '2026-12-28')

    // 2) Plain package export + tamper check
    const plainPath = join(outDir, 'backup-plain.lhpkg')
    const expPlain = await exportBackupPackage({
      destPath: plainPath,
      userDir: srcDir,
      appVersion: '0.5.1',
      profileStore: srcProfiles,
      localDbs: srcDbs,
      options: { plain: true },
    })
    assert.equal(expPlain.encrypted, false)

    const tamperedPlain = join(outDir, 'tampered-plain.lhpkg')
    const plainRaw = Buffer.from(readFileSync(plainPath))
    plainRaw[plainRaw.length - 5] ^= 0xff
    writeFileSync(tamperedPlain, plainRaw)
    await assert.rejects(
      importBackupPackage({
        filePath: tamperedPlain,
        userDir: dstDir,
        profileStore: dstProfiles,
        localDbs: dstDbs,
      }),
      /SHA-256 完整性校验失败/,
    )

    // 3) Zip-slip entry inside crafted plain bundle is rejected Fail-Closed
    const goodZip = createZip([{ name: 'manifest.json', data: Buffer.from('{}') }])
    const slipZip = Buffer.from(goodZip)
    const idx = slipZip.indexOf(Buffer.from('manifest.json'))
    const evilName = Buffer.from('../evil.json!')
    let pos = slipZip.indexOf(Buffer.from('manifest.json'))
    while (pos >= 0) {
      evilName.copy(slipZip, pos)
      pos = slipZip.indexOf(Buffer.from('manifest.json'), pos + 1)
    }
    const slipDigest = createHash('sha256').update(slipZip).digest()
    const slipPkg = join(outDir, 'zip-slip.lhpkg')
    writeFileSync(slipPkg, Buffer.concat([Buffer.from('LHB1', 'ascii'), Buffer.from([0x00]), slipDigest, slipZip]))
    assert.ok(idx > 0)
    await assert.rejects(
      importBackupPackage({
        filePath: slipPkg,
        userDir: dstDir,
        profileStore: dstProfiles,
        localDbs: dstDbs,
      }),
      /路径穿越/,
    )

    // 4) Atomic rollback when replacement fails mid-way
    const rbProfiles = new ProfileStore(rbDir)
    rbProfiles.initializeFirstStore({ storeName: '原始留存店', deliveryDays: [2, 5] })
    rbDbs
      .get(rbProfiles.active().id, rbProfiles.activeSettings(), rbProfiles.active().storageMode)
      .open()
      .prepare(
        'INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('GS-KEEP-1', '原店物料', '原料', '茶基', '袋', '2026-12-30T10:00:00Z')

    await assert.rejects(
      importBackupPackage({
        filePath: plainPath,
        userDir: rbDir,
        profileStore: rbProfiles,
        localDbs: rbDbs,
        beforeReplaceHook: () => {
          throw Error('模拟中途写入中断')
        },
      }),
      /模拟中途写入中断/,
    )
    assert.equal(rbProfiles.active().name, '原始留存店')
    const kept = rbDbs
      .get(rbProfiles.active().id, rbProfiles.activeSettings(), rbProfiles.active().storageMode)
      .previewTable('sku_dictionary', 10, 0)
    assert.equal(kept.total, 1)
    assert.equal(kept.rows[0].gs_code, 'GS-KEEP-1')
  } finally {
    srcDbs.closeAll()
    dstDbs.closeAll()
    rbDbs.closeAll()
  }
})

test('Auth scrypt passcode lifecycle & showMiniConsole default behavior for new vs legacy profiles', async (t) => {
  const dir = makeTemp(t, 'hermes-auth-s1-')
  const auth = new Auth(dir)
  assert.equal(auth.gate().first, true)
  assert.equal(auth.gate().needsOnboarding, true)

  const g1 = await auth.completeOnboarding('星河示范店', 'pass1234')
  assert.equal(g1.unlocked, true)
  assert.equal(g1.hasPasscode, true)
  const rawAuth = readFileSync(join(dir, 'auth.json'), 'utf8')
  assert.ok(!rawAuth.includes('pass1234'), 'auth.json must never store plaintext passcode')

  auth.lock()
  assert.equal(auth.gate().unlocked, false)
  await assert.rejects(auth.unlockWithPasscode('wrongpass'), /解锁口令错误/)
  const g2 = await auth.unlockWithPasscode('pass1234')
  assert.equal(g2.unlocked, true)

  // Updating passcode requires verifying current passcode
  await assert.rejects(auth.setPasscode('wrong', 'newpass88'), /当前口令不正确/)
  const cleared = await auth.setPasscode('pass1234', '')
  assert.equal(cleared.hasPasscode, false)
  auth.lock()
  const g3 = await auth.unlockWithPasscode('')
  assert.equal(g3.unlocked, true)

  // New store defaults to local_only + showMiniConsole = false
  const freshDir = makeTemp(t, 'hermes-mini-new-')
  const freshStore = new ProfileStore(freshDir)
  const created = freshStore.create('全新测试店')
  assert.equal(freshStore.active().storageMode, 'local_only')
  assert.equal(created.settings.showMiniConsole, false)

  // Legacy user with existing mini_console_config.json preserves showMiniConsole = true
  const legacyDir = makeTemp(t, 'hermes-mini-old-')
  writeFileSync(
    join(legacyDir, 'mini_console_config.json'),
    JSON.stringify({ keysDir: 'C:\\DemoKeys', xlsxPath: '', opsConfigPath: '' }),
    'utf8',
  )
  const legacyStore = new ProfileStore(legacyDir)
  assert.equal(legacyStore.activeSettings().showMiniConsole, true)
  assert.ok(existsSync(join(legacyDir, 'profiles.json')))
})

test('Stage 2: Edge/Chrome browser detection priority, embedded login security, and local SQLite gaps', (t) => {
  const env = {
    PROGRAMFILES: 'C:\\Program Files',
    'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
  }
  const chromePath = join(env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe')
  const edgePath = join(env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe')

  // Priority: custom -> Chrome -> Edge
  assert.deepEqual(
    detectSystemBrowser('D:\\Custom\\msedge.exe', (p) => p === 'D:\\Custom\\msedge.exe', env),
    { kind: 'edge', path: 'D:\\Custom\\msedge.exe' },
  )
  assert.deepEqual(
    detectSystemBrowser('', (p) => p === chromePath || p === edgePath, env),
    { kind: 'chrome', path: chromePath },
  )
  assert.deepEqual(
    detectSystemBrowser('', (p) => p === edgePath, env),
    { kind: 'edge', path: edgePath },
  )
  assert.equal(detectSystemBrowser('', () => false, env), null)
  assert.equal(inferBrowserKindFromPath('C:\\Program Files\\msedge.exe'), 'edge')
  assert.ok(resolveChromeProfileDir('D:\\Scripts', 'C:\\UserData', 'edge').endsWith('edge_profile'))

  // Embedded login window partition & strict domain whitelist
  assert.equal(buildEmbeddedPartition('store_01'), 'persist:hermes-web-store_01')
  assert.throws(() => buildEmbeddedPartition('../evil'), /门店档案 ID 非法/)
  assert.equal(isAllowedEmbeddedUrl('https://leap.lkcoffee.com/login'), true)
  assert.equal(isAllowedEmbeddedUrl('https://compass.lkcoffee.com/dashboard'), true)
  assert.equal(isAllowedEmbeddedUrl('http://leap.lkcoffee.com/'), false)
  assert.equal(isAllowedEmbeddedUrl('https://evil.example.com/'), false)
  assert.equal(isAllowedEmbeddedUrl('file:///C:/Windows/win.ini'), false)
  assert.equal(isAllowedEmbeddedUrl('javascript:alert(1)'), false)

  // Local-first LEAP CLI args omit cloud sheet IDs and snapshot refresher
  const localArgs = buildLeapInventoryArgs(
    'python.exe',
    'C:\\engine',
    { ...defaults, inventorySheetId: 'should_not_pass' },
    { mode: 'apply', date: '2026-12-27', modules: ['inventory'] },
    'C:\\userData',
    { storageMode: 'local_only', localDbPath: 'C:\\userData\\profiles\\default\\store.db' },
  )
  assert.ok(localArgs.includes('--storage-mode'))
  assert.equal(localArgs[localArgs.indexOf('--storage-mode') + 1], 'local_only')
  assert.equal(localArgs[localArgs.indexOf('--local-db') + 1], 'C:\\userData\\profiles\\default\\store.db')
  assert.ok(!localArgs.includes('--inventory-sheet-id'))

  // Local SQLite gap detection + skipped day tracking without fake zero rows
  const dir = makeTemp(t, 'hermes-s2-gaps-')
  const storeDb = new LocalStoreDb(join(dir, 'db'), join(dir, 'db', 'store.db'))
  try {
    storeDb.upsertInventoryBatch({
      businessDate: '2026-12-27',
      skus: [{ gs_code: 'GS-1', name: '示范奶', unit: '箱' }],
      inventory: [{ gs_code: 'GS-1', counted_qty: 5, unit_label: '箱', base_qty: 5 }],
    })
    storeDb.markDaySkipped('2026-12-28', 'daily_inventory', '当日无盘点单据，已安全跳过')

    const report = storeDb.detectInventoryGaps('2026-12-29', 4)
    assert.equal(report.days.length, 4)
    assert.equal(report.days.find((d) => d.date === '2026-12-27')?.state, 'synced')
    assert.equal(report.days.find((d) => d.date === '2026-12-28')?.state, 'skipped')
    assert.equal(report.days.find((d) => d.date === '2026-12-29')?.state, 'missing')
    assert.deepEqual(report.missingDates, ['2026-12-26', '2026-12-29'])
    assert.equal(report.stats.inventoryRows, 1)

    const lossSummary = storeDb.getLocalLossSummary('local_only', '2026-12-29', 4)
    assert.equal(lossSummary.latestSettledDate, null)
    assert.equal(lossSummary.missingDates.length, 4)
  } finally {
    storeDb.close()
  }
})

test('Stage 3: dashboard manual marks cross-day isolation, 4D local SQLite review engine, and schedule reference baselines', async (t) => {
  const dir = makeTemp(t, 'hermes-s3-')
  const storeDb = new LocalStoreDb(join(dir, 'db'), join(dir, 'db', 'store.db'))
  try {
    // 1) Dashboard manual marks: done / ignored / clear + natural day isolation + Fail-Closed validation
    storeDb.setDashboardManualMark('2026-12-30', 'daily_inventory', 'done')
    storeDb.setDashboardManualMark('2026-12-30', 'thursday_ops', 'ignored')
    assert.deepEqual(storeDb.getDashboardManualMarks('2026-12-30'), {
      daily_inventory: 'done',
      thursday_ops: 'ignored',
    })
    // Next natural day automatically resets to auto-detection (empty manual marks)
    assert.deepEqual(storeDb.getDashboardManualMarks('2026-12-31'), {})
    // Clearing restores auto-detection
    storeDb.setDashboardManualMark('2026-12-30', 'daily_inventory', null)
    assert.deepEqual(storeDb.getDashboardManualMarks('2026-12-30'), { thursday_ops: 'ignored' })
    assert.throws(() => storeDb.setDashboardManualMark('bad-date', 'daily_inventory', 'done'), /日期格式无效/)
    // Empty DB review engine returns null safely without fabricating data
    const sampleDelivery = { deliveryCycle: 'three_per_week' as const, deliveryDays: [1, 3, 5], leadDays: 2 }
    assert.equal(computeReviewFromLocalDb(storeDb, sampleDelivery), null)

    // 2) 4D Local SQLite Review Engine
    // Seed 11 weekdays (2026-12-14 .. 2026-12-28 Mon-Fri) for synthetic SKUs
    const weekdays = [
      '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18',
      '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25',
      '2026-12-28',
    ]
    const db = storeDb.open()
    const now = '2026-12-28T22:00:00Z'
    const insSku = db.prepare(
      'INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    insSku.run('GS-MILK', '示范纯牛奶', '示范纯牛奶', '奶基', '箱', 'active', now)
    insSku.run('GS-STOP', '示范停售果浆', '示范停售果浆', '风味糖浆', '瓶', 'active', now)
    insSku.run('GS-TRANSIT', '示范在途杯盖', '示范在途杯盖', '包材', '条', 'active', now)
    insSku.run('GS-BAKERY', '示范可颂', '示范可颂', '面包轻食', '个', 'active', now)

    const insInv = db.prepare(
      'INSERT INTO inventory_snapshots(business_date, gs_code, counted_qty, unit_label, base_qty, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    // GS-MILK: baseline usage = 2/day on first 5 diffs, recent usage = 4/day (+100% up!), stock ends at 5 -> urgent restock
    // GS-STOP: usage = 3/day before stop, then 0/day on 2026-12-25 & 2026-12-28 due to stop-sale -> must NOT be stagnant, baseline unaffected!
    // GS-TRANSIT: usage = 4/day, ends at 4 + in-transit 20 (expected 2026-12-30) -> effective 24 (6 days) clears urgent alert!
    // GS-BAKERY: category '面包轻食' -> excluded from anomaly list, counted into bakery_summary against fridgeCap
    let milkStock = 40
    let stopStock = 30
    let transitStock = 44
    let bakeryStock = 95
    for (let i = 0; i < weekdays.length; i++) {
      const d = weekdays[i]
      if (i > 0) {
        milkStock -= i <= 5 ? 2 : 4
        stopStock -= d === '2026-12-25' || d === '2026-12-28' ? 0 : 3
        transitStock -= 4
        bakeryStock = i === weekdays.length - 1 ? 96 : 60
      }
      insInv.run(d, 'GS-MILK', milkStock, '箱', milkStock, 'leap_local', now)
      insInv.run(d, 'GS-STOP', stopStock, '瓶', stopStock, 'leap_local', now)
      insInv.run(d, 'GS-TRANSIT', transitStock, '条', transitStock, 'leap_local', now)
      insInv.run(d, 'GS-BAKERY', bakeryStock, '个', bakeryStock, 'leap_local', now)
    }

    // Stop-sale events on 2026-12-25 & 2026-12-28 for GS-STOP
    db.prepare(
      'INSERT INTO stopsale_events(business_date, item_code, item_name, reason, duration_minutes, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('2026-12-25', 'GS-STOP', '示范停售果浆', '缺料停售', 480, now)
    db.prepare(
      'INSERT INTO stopsale_events(business_date, item_code, item_name, reason, duration_minutes, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('2026-12-28', 'GS-STOP', '示范停售果浆', '缺料停售', 480, now)

    // In-transit order for GS-TRANSIT arriving 2026-12-30 (not yet in arrival_logs)
    db.prepare(
      'INSERT INTO order_logs(order_date, order_no, order_type, expected_arrival_date, coverage_days, gs_code, raw_qty, final_qty, is_locked_zero, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('2026-12-28', 'ORD-FUTURE-1', 'auto', '2026-12-30', 2, 'GS-TRANSIT', 20, 20, 0, now)

    // Short-shipped arrival for GS-MILK on 2026-12-28 (ordered 5, received 0)
    db.prepare(
      'INSERT INTO arrival_logs(arrival_date, order_no, gs_code, expected_qty, received_qty, short_qty, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('2026-12-28', 'ORD-SHORT-1', 'GS-MILK', 5, 0, 5, now)

    // Thaw log ONLY for GS-BAKERY (GS-MILK has none -> must stay null, never 0!)
    db.prepare(
      'INSERT INTO thaw_logs(business_date, gs_code, thaw_qty, chilled_qty, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('2026-12-28', 'GS-BAKERY', 12, 84, now)

    // Customize review config: fridge cap 90, daily target 30, threshold 25%
    storeDb.setReviewConfig({
      bakeryFridgeCap: 90,
      bakeryDailyTarget: 30,
      anomalyThresholdPct: 25,
      excludeAnomalyCategories: ['面包轻食'],
      excludeWeekends: true,
    })

    const snap = computeReviewFromLocalDb(storeDb, sampleDelivery)
    assert.ok(snap)
    assert.equal(snap.meta.snapshot_date, '2026-12-28')

    // Stop-sale item flagged 'stopsale', NOT 'stagnant', and baseline/daily_rate remain 3 (stop-sale days excluded!)
    const stopItem = snap.trend_items.find((x) => x.pool_id === 'GS-STOP')
    assert.ok(stopItem)
    assert.equal(stopItem.is_stopsale, true)
    assert.ok(stopItem.flags.includes('stopsale'))
    assert.ok(!stopItem.flags.includes('stagnant'), 'stop-sale item must NEVER be flagged stagnant')
    assert.equal(stopItem.daily_rate, 3)
    assert.equal(stopItem.baseline_rate, 3)

    // GS-MILK jumped from 2 -> 4 (+100% up), short-shipped detected, thaw_qty is null (not fabricated 0)
    const milkItem = snap.trend_items.find((x) => x.pool_id === 'GS-MILK')
    assert.ok(milkItem)
    assert.equal(milkItem.trend_dir, 'up')
    assert.equal(milkItem.delta_pct, 100)
    assert.equal(milkItem.thaw_qty, null)
    assert.equal(milkItem.thaw_display, '')
    assert.ok(snap.action_center.short_shipped.some((s) => s.name === '示范纯牛奶' && s.arrived_qty === 0))

    // GS-TRANSIT has 4 stock + 20 in-transit = 24 / 4 = 6 days -> clears urgent restock
    assert.ok(!snap.action_center.urgent_restock.some((u) => u.name === '示范在途杯盖'))
    const transitItem = snap.trend_items.find((x) => x.pool_id === 'GS-TRANSIT')
    assert.equal(transitItem?.days_left, 6)

    // Bakery category excluded from anomaly, over_cap (96 / 90 > 100%), thaw populated
    const bakeryItem = snap.trend_items.find((x) => x.pool_id === 'GS-BAKERY')
    assert.equal(bakeryItem?.trend_eligible, false)
    assert.equal(bakeryItem?.thaw_qty, 12)
    assert.equal(bakeryItem?.chilled_qty, 84)
    assert.equal(snap.bakery_summary.status, 'over_cap')
    assert.equal(snap.bakery_summary.fridge_cap, 90)

    // Changing fridge cap to 120 flips status out of over_cap
    storeDb.setReviewConfig({ bakeryFridgeCap: 120 })
    const snap2 = computeReviewFromLocalDb(storeDb, sampleDelivery)
    assert.equal(snap2?.bakery_summary.status, 'ok')

    // 3) Store schedule rules normalization & workspace validation
    const rules = normalizeStoreScheduleRules({
      regionMonthlyMaxHours: 210,
      sweetSpotMinPct: 103,
      sweetSpotMaxPct: 110,
      openBufferMinutes: 60,
      closeBufferMinutes: 30,
      mondayManagerLaunch: false,
      fridayDoubleClose: false,
    })
    assert.equal(rules.regionMonthlyMaxHours, 210)
    assert.equal(rules.openBufferMinutes, 60)
    assert.equal(rules.mondayManagerLaunch, false)
    const ws = checkedWorkspace({ current: scheduleSeed(), history: [], store_rules: rules })
    assert.equal(ws.store_rules?.regionMonthlyMaxHours, 210)

    // 4) schedule_baselines physical isolation: self vs reference
    const sampleDays = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, hours: 36, cups: 400 }))
    const selfRec = storeDb.saveScheduleBaseline({
      scope: 'self',
      sourceLabel: '本店基准',
      weekStart: '2026-12-28',
      days: sampleDays,
    })
    const refRec = storeDb.saveScheduleBaseline({
      scope: 'reference',
      sourceLabel: '参考门店 A',
      weekStart: '2026-12-28',
      days: sampleDays,
      note: '合成对照数据',
    })
    assert.equal(storeDb.listScheduleBaselines('reference').length, 1)
    assert.equal(storeDb.listScheduleBaselines('reference')[0].sourceLabel, '参考门店 A')
    assert.equal(storeDb.listScheduleBaselines('self').length, 1)
    // Deleting selfRec via reference API MUST fail and leave self intact
    assert.equal(storeDb.deleteScheduleBaseline(selfRec.id, 'reference'), false)
    assert.equal(storeDb.listScheduleBaselines('self').length, 1)
    assert.equal(storeDb.deleteScheduleBaseline(refRec.id, 'reference'), true)
    assert.equal(storeDb.listScheduleBaselines('reference').length, 0)

    // 5) Ephemeral partition: NO persist: prefix + all 3 cleanup hooks invoked
    const part = buildEphemeralPartition()
    assert.ok(isEphemeralPartition(part))
    assert.ok(!part.startsWith('persist:'))
    assert.equal(isEphemeralPartition('persist:hermes-ephemeral-12345678'), false)
    const wiped: string[] = []
    await cleanupEphemeralSession({
      clearStorageData: async () => { wiped.push('storage') },
      clearCache: async () => { wiped.push('cache') },
      clearAuthCache: async () => { wiped.push('auth') },
    })
    assert.deepEqual(wiped.sort(), ['auth', 'cache', 'storage'])
  } finally {
    storeDb.close()
  }
})

test('Stage 4: Ops archive full-text search, Recipes CRUD/XLSX formula defense, and Drive mirror rotation', async (t) => {
  const dir = makeTemp(t, 'hermes-s4-')
  const opsBase = join(dir, 'work')
  const opsRoot = join(opsBase, 'ops_weekly')
  const issue1Dir = join(opsRoot, '20261218_运营事务')
  const issue2Dir = join(opsRoot, '20261225_运营事务')
  const backupDir = join(opsRoot, '20261225_运营事务_旧档_120000')
  mkdirSync(join(issue1Dir, 'raw_pages'), { recursive: true })
  mkdirSync(join(issue2Dir, 'raw_pages'), { recursive: true })
  mkdirSync(backupDir, { recursive: true })

  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  )
  writeFileSync(join(issue1Dir, 'raw_pages', 'page_01.png'), tinyPng)
  writeFileSync(join(issue1Dir, 'page_map.md'), '# 上新与下市\n| 页码 | 课件 |\n|---|---|\n| 1 | 冬季示范拿铁上新 |\n')
  writeFileSync(join(issue2Dir, 'raw_pages', 'page_01.png'), tinyPng)
  writeFileSync(join(issue2Dir, 'page_map.md'), '# 配方调整\n- 示范乌龙茶底效期调整为 12h\n')
  writeFileSync(join(backupDir, 'page_map.md'), '# 旧档不应被索引\n')

  const userDir = join(dir, 'user')
  const dbDir = join(userDir, 'profiles', 'default')
  const storeDb = new LocalStoreDb(dbDir, join(dbDir, 'store.db'))
  const mirrorDir = join(dir, 'drive_mirror')
  mkdirSync(mirrorDir, { recursive: true })
  const profiles = new ProfileStore(userDir)
  profiles.initializeFirstStore({ storeName: '星河示范店', deliveryDays: [1, 3, 5] })
  const registry = new LocalDbRegistry(userDir)

  try {
    // 1) Ops archive scan ignores *_旧档_* backup, extracts local summary, supports cross-issue search
    const allIssues = scanAndSyncOpsArchive(opsBase, storeDb, '')
    assert.equal(allIssues.length, 2)
    assert.equal(allIssues[0].issueDate, '2026-12-25')
    assert.equal(allIssues[1].issueDate, '2026-12-18')
    assert.ok(extractLocalPageMapSummary('# 标题\n- 上新示范').includes('【标题】'))

    const searchHits = scanAndSyncOpsArchive(opsBase, storeDb, '示范拿铁')
    assert.equal(searchHits.length, 1)
    assert.equal(searchHits[0].issueDate, '2026-12-18')
    assert.ok(searchHits[0].matchedSnippet?.includes('示范拿铁'))

    // Safe HD page read + invalid date rejection
    const page = readOpsArchivePage(opsBase, '2026-12-18', 0)
    assert.equal(page.kind, 'image')
    assert.equal(page.total, 1)
    assert.ok(page.dataUrl?.startsWith('data:image/png;base64,'))
    assert.throws(() => readOpsArchivePage(opsBase, '../20261218', 0), /日期格式无效/)

    // AI digest Fail-Closed when unconfigured
    await assert.rejects(
      summarizeOpsWithAi(opsBase, '2026-12-18', { storeName: '星河示范店', storeRegionKeywords: '' }),
      /尚未配置自定义 OpenAI 兼容 API/,
    )

    // 2) Recipes CRUD + formula-injection safe XLSX export
    const r1 = storeDb.upsertRecipe({
      category: '咖啡',
      itemName: '示范生椰拿铁',
      lifecycleStatus: 'new',
      standardRecipe: '=CMD()冰椰浆200+浓缩2',
      keyIngredients: '冷榨椰浆',
      shelfLifeText: '冷藏 48h',
      pumpSlot: 'A2',
      note: '测试配方',
    })
    assert.equal(r1.lifecycleStatus, 'new')
    const r1Updated = storeDb.upsertRecipe({
      id: r1.id,
      category: '咖啡',
      itemName: '示范生椰拿铁',
      lifecycleStatus: 'hard_cut',
      standardRecipe: '=CMD()冰椰浆200+浓缩2',
      keyIngredients: '冷榨椰浆',
      shelfLifeText: '冷藏 48h',
      pumpSlot: 'A2',
      note: '更新状态',
    })
    assert.equal(r1Updated.lifecycleStatus, 'hard_cut')
    assert.throws(
      () =>
        storeDb.upsertRecipe({
          category: '咖啡',
          itemName: '非法状态项',
          lifecycleStatus: 'invalid' as 'new',
          standardRecipe: '',
          keyIngredients: '',
          shelfLifeText: '',
          pumpSlot: '',
        }),
      /生命周期状态非法/,
    )

    const rcpXlsx = join(dir, 'recipes.xlsx')
    const expRes = exportRecipesToXlsx(storeDb, rcpXlsx)
    assert.equal(expRes.saved, true)
    assert.equal(expRes.totalRows, 1)
    const sheetXml = readZip(readFileSync(rcpXlsx)).get('xl/worksheets/sheet1.xml')!.toString('utf8')
    assert.ok(sheetXml.includes('&apos;=CMD()冰椰浆200+浓缩2'), 'Excel formula injection must be neutralized')
    assert.equal(storeDb.deleteRecipe(r1.id), true)
    assert.equal(storeDb.listRecipes().length, 0)

    // 3) Drive mirror: due check, mutual-containment guard, atomic write + SHA-256 + 5-file rotation
    assert.equal(isMirrorDue('manual', null), false)
    assert.equal(isMirrorDue('daily', null), true)
    const nowMs = Date.parse('2026-12-30T12:00:00Z')
    assert.equal(isMirrorDue('daily', '2026-12-30T06:00:00Z', nowMs), false)
    assert.equal(isMirrorDue('daily', '2026-12-29T10:00:00Z', nowMs), true)
    assert.equal(isMirrorDue('weekly', '2026-12-26T12:00:00Z', nowMs), false)
    assert.equal(isMirrorDue('weekly', '2026-12-22T12:00:00Z', nowMs), true)

    assert.throws(() => validateDriveMirrorDir(join(userDir, 'profiles'), [userDir]), /互相包含/)
    assert.throws(() => validateDriveMirrorDir(dir, [userDir]), /互相包含/)
    assert.throws(() => validateDriveMirrorDir('F:\\Luckin\\mirror', [userDir]), /受保护的业务目录/)

    const baseTimes = [
      '2026-12-25T10:00:00Z',
      '2026-12-26T10:00:00Z',
      '2026-12-27T10:00:00Z',
      '2026-12-28T10:00:00Z',
      '2026-12-29T10:00:00Z',
      '2026-12-30T10:00:00Z',
    ]
    let lastMirror
    for (const ts of baseTimes) {
      lastMirror = await runDriveMirrorBackup({
        targetDir: mirrorDir,
        forbiddenRoots: [userDir],
        userDir,
        appVersion: '0.5.1',
        profileStore: profiles,
        localDbs: registry,
        now: new Date(ts),
      })
      assert.equal(lastMirror.ok, true)
      assert.equal(lastMirror.sha256?.length, 64)
    }
    assert.equal(lastMirror?.prunedCount, 1)
    assert.equal(pruneOldMirrors(mirrorDir, 5), 0)
  } finally {
    storeDb.close()
    registry.closeAll()
  }
})

test('Stage 5: Zero-dep 5-Tab recipe .xlsx import, round-trip, Zip guards, and Crown motion math', (t) => {
  // 1) Crown.js math & exact geometry verification
  assert.equal(CROWN_WIRES.length, 82)
  assert.equal(CROWN_TICKS.length, 120)
  assert.deepEqual(crownDimensions('dashboard'), { body: 320, outer: 420 })
  assert.deepEqual(crownDimensions('lock'), { body: 260, outer: 341.25 })
  assert.equal(computeTaskProgressPct(2, 4, 0), 50)
  assert.equal(computeTaskProgressPct(2, 4, 2), 100)
  assert.equal(computeTaskProgressPct(0, 4, 4), 0) // empty arc when active denominator is 0
  // dt is capped at 64ms per frame; 18 frames * 16ms (~288ms) converges to ~95%
  assert.equal(computeHoverDamping(0, 1, 95), computeHoverDamping(0, 1, 64))
  let dampPos = 0
  for (let i = 0; i < 18; i++) dampPos = computeHoverDamping(dampPos, 1, 16)
  assert.ok(dampPos > 0.94 && dampPos < 0.96)
  assert.equal(computeRippleRadius(0), 18)
  assert.equal(computeRippleRadius(1), 200)
  assert.equal(Number(computeKeyPulse(80).toFixed(4)), 1)
  assert.equal(computeKeyPulse(160), 0)
  assert.equal(computeUnlockProgress(90).opacity, 1)
  assert.equal(computeUnlockProgress(420).opacity, 0)
  assert.equal(resolveTargetFps({ interactive: true, orbitWeight: 0 }), 60)
  assert.equal(resolveTargetFps({ interactive: false, orbitWeight: 0.5 }), 30)
  assert.equal(resolveTargetFps({ interactive: false, orbitWeight: 0 }), 24)

  // 2) Lifecycle status mapping
  assert.deepEqual(mapRecipeLifecycleStatus('即将上新'), { status: 'new', archived: false })
  assert.deepEqual(mapRecipeLifecycleStatus('正常在售'), { status: 'normal', archived: false })
  assert.deepEqual(mapRecipeLifecycleStatus('自然消耗下市'), { status: 'natural_deplete', archived: false })
  assert.deepEqual(mapRecipeLifecycleStatus('一刀切下市'), { status: 'hard_cut', archived: false })
  assert.equal(mapRecipeLifecycleStatus('已归档').archived, true)

  // 3) Synthetic Format A (Legacy 5-Tab .xlsx with sharedStrings + inlineStr + 01/03/04 linkage)
  const dir = makeTemp(t, 'hermes-s5-xlsx-')
  const wbXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    '<sheet name="01_物料状态引擎" sheetId="1" r:id="rId1"/>' +
    '<sheet name="03_当前在售速查表" sheetId="2" r:id="rId2"/>' +
    '<sheet name="04_饮品原料效期库" sheetId="3" r:id="rId3"/>' +
    '</sheets></workbook>'
  const relsXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>' +
    '</Relationships>'
  const ssXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<si><t>示范生椰拿铁</t></si>' +
    '<si><t>冷榨椰浆</t></si>' +
    '<si><t>即将上新</t></si>' +
    '<si><t>历史旧款拿铁</t></si>' +
    '<si><t>已归档</t></si>' +
    '</sst>'
  const sheet1Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>物料名称</t></is></c><c r="B1" t="inlineStr"><is><t>生命周期状态</t></is></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c></row>' +
    '</sheetData></worksheet>'
  const sheet2Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>大类</t></is></c><c r="B1" t="inlineStr"><is><t>饮品名称</t></is></c><c r="C1" t="inlineStr"><is><t>冰配方</t></is></c><c r="D1" t="inlineStr"><is><t>热配方</t></is></c><c r="E1" t="inlineStr"><is><t>关联物料</t></is></c><c r="F1" t="inlineStr"><is><t>状态</t></is></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>咖啡</t></is></c><c r="B2" t="s"><v>0</v></c><c r="C2" t="inlineStr"><is><t>椰浆200+浓缩2</t></is></c><c r="D2" t="inlineStr"><is><t>椰浆220+浓缩2</t></is></c><c r="E2" t="s"><v>1</v></c></row>' +
    '<row r="3"><c r="A3" t="inlineStr"><is><t>咖啡</t></is></c><c r="B3" t="s"><v>3</v></c><c r="C3" t="inlineStr"><is><t>旧配方</t></is></c><c r="F3" t="s"><v>4</v></c></row>' +
    '<row r="4"><c r="A4" t="inlineStr"><is><t>茶饮</t></is></c><c r="B4" t="inlineStr"><is><t>示范轻乳茶</t></is></c><c r="C4" t="inlineStr"><is><t>茶底200+轻乳100</t></is></c><c r="F4" t="inlineStr"><is><t>一刀切下市</t></is></c></row>' +
    '</sheetData></worksheet>'
  const sheet3Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>原料名称</t></is></c><c r="B1" t="inlineStr"><is><t>开封效期</t></is></c><c r="C1" t="inlineStr"><is><t>泵头位</t></is></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="inlineStr"><is><t>冷藏48h</t></is></c><c r="C2" t="inlineStr"><is><t>A2</t></is></c></row>' +
    '</sheetData></worksheet>'

  const legacyXlsxBuf = createZip([
    { name: 'xl/workbook.xml', data: Buffer.from(wbXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(ssXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf8') },
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(sheet2Xml, 'utf8') },
    { name: 'xl/worksheets/sheet3.xml', data: Buffer.from(sheet3Xml, 'utf8') },
  ])
  const legacyPath = join(dir, 'legacy-5tab.xlsx')
  writeFileSync(legacyPath, legacyXlsxBuf)

  const dbDir = join(dir, 'db')
  const storeDb = new LocalStoreDb(dbDir, join(dbDir, 'store.db'))
  try {
    const { parsed, preview } = loadAndPreviewRecipesXlsx(legacyPath, storeDb)
    assert.equal(preview.format, 'legacy_5tab')
    assert.equal(preview.totalParsed, 2)
    assert.equal(preview.toInsert, 2)
    assert.equal(preview.archivedSkipped, 1)

    const latte = parsed.records.find((r) => r.itemName === '示范生椰拿铁')
    assert.ok(latte)
    assert.equal(latte.lifecycleStatus, 'new') // inferred from 01_物料状态引擎!
    assert.equal(latte.standardRecipe, '冰：椰浆200+浓缩2 / 热：椰浆220+浓缩2')
    assert.ok(latte.shelfLifeText.includes('冷藏48h')) // enriched from 04_饮品原料效期库!
    assert.equal(latte.pumpSlot, 'A2')

    const tea = parsed.records.find((r) => r.itemName === '示范轻乳茶')
    assert.equal(tea?.lifecycleStatus, 'hard_cut')

    // Commit Strategy 1: initial insert
    const c1 = commitRecipesImport(storeDb, parsed.records, 'overwrite_existing')
    assert.deepEqual(c1, { inserted: 2, updated: 0, skipped: 0 })

    // Manually edit latte note, then re-import with fill_new -> manual edit preserved!
    const existingLatte = storeDb.listRecipes().find((r) => r.itemName === '示范生椰拿铁')!
    storeDb.upsertRecipe({ ...existingLatte, note: '门店手改备注' })
    const c2 = commitRecipesImport(storeDb, parsed.records, 'fill_new')
    assert.deepEqual(c2, { inserted: 0, updated: 0, skipped: 2 })
    assert.equal(storeDb.listRecipes().find((r) => r.itemName === '示范生椰拿铁')?.note, '门店手改备注')

    // Re-import with overwrite_existing -> updates existing rows idempotently
    const c3 = commitRecipesImport(storeDb, parsed.records, 'overwrite_existing')
    assert.deepEqual(c3, { inserted: 0, updated: 2, skipped: 0 })

    // Format B: Hermes self-exported `.xlsx` round-trip
    const exportedPath = join(dir, 'hermes-self.xlsx')
    exportRecipesToXlsx(storeDb, exportedPath)
    const rt = loadAndPreviewRecipesXlsx(exportedPath, storeDb)
    assert.equal(rt.preview.format, 'hermes_export')
    assert.equal(rt.preview.totalParsed, 2)
    assert.equal(rt.preview.toUpdate, 2)

    // Security guards: non-.xlsx extension & Zip-Slip rejection
    const badExt = join(dir, 'not-excel.txt')
    writeFileSync(badExt, 'hello')
    assert.throws(() => loadAndPreviewRecipesXlsx(badExt, storeDb), /\.xlsx/)
    assert.throws(() => parseRecipesXlsxBuffer(Buffer.from('not a zip')), /ZIP/)
  } finally {
    storeDb.close()
  }
})

test('Stage 5b: 4-table 5-Tab recipe join, read-only import vs write guard, and Mini sync payload fidelity', (t) => {
  const dir = makeTemp(t, 'hermes-s5b-4tab-')

  const wbXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    '<sheet name="01_物料状态引擎" sheetId="1" r:id="rId1"/>' +
    '<sheet name="02_全产品主库" sheetId="2" r:id="rId2"/>' +
    '<sheet name="03_当前在售速查表" sheetId="3" r:id="rId3"/>' +
    '<sheet name="04_饮品原料效期库" sheetId="4" r:id="rId4"/>' +
    '</sheets></workbook>'
  const relsXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>' +
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>' +
    '</Relationships>'

  const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
  // 01_物料状态引擎
  const sheet1Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    `<row r="1">${cell('A1', '逻辑物料')}${cell('B1', '当前状态')}${cell('C1', '备注（效期/泵头位）')}</row>` +
    `<row r="2">${cell('A2', '示范白桃浆')}${cell('B2', '即将上新')}${cell('C2', '8号泵头，常温开封7天')}</row>` +
    `<row r="3">${cell('A3', '示范柚子酱')}${cell('B3', '自然消耗下市')}${cell('C3', '7号泵头')}</row>` +
    `<row r="4">${cell('A4', '示范桂花露')}${cell('B4', '一刀切下市')}${cell('C4', '糖浆机3号')}</row>` +
    '</sheetData></worksheet>'

  // 02_全产品主库 (A=大类, B=饮品名称, C=冰原, D=热原, E=关联专项物料, G=最终生效状态, I=原备注, J=冰精简, K=热精简, L=备注精简)
  const sheet2Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    `<row r="1">${cell('A1', '大类')}${cell('B1', '饮品名称')}${cell('C1', '冰饮配方')}${cell('D1', '热/温饮配方')}${cell('E1', '关联专项物料')}${cell('G1', '最终生效状态')}${cell('I1', '备注')}${cell('J1', '冰饮配方（精简）')}${cell('K1', '热/温饮配方（精简）')}${cell('L1', '备注（精简）')}</row>` +
    `<row r="2">${cell('A2', '拿铁')}${cell('B2', '示范白桃拿铁')}${cell('C2', '冗长冰版描述')}${cell('D2', '冗长热版描述')}${cell('E2', '示范白桃浆')}${cell('G2', '即将上新')}${cell('I2', '冗长原备注')}${cell('J2', '白桃2泵｜奶200｜浓缩2')}${cell('K2', '白桃2泵｜热奶240｜浓缩2')}${cell('L2', '新品优先推')}</row>` +
    `<row r="3">${cell('A3', '冰茶')}${cell('B3', '示范柚子冷萃')}${cell('C3', '冗长柚子冰')}${cell('D3', '仅冰')}${cell('E3', '示范柚子酱')}${cell('G3', '自然消耗下市')}${cell('J3', '柚子25g｜冷萃180｜满冰')}${cell('K3', '仅冰')}${cell('L3', '清完下架')}</row>` +
    `<row r="4">${cell('A4', '拿铁')}${cell('B4', '示范桂花桃拿铁')}${cell('C4', '原版')}${cell('D4', '原版热')}${cell('E4', '示范白桃浆、示范桂花露')}${cell('G4', '一刀切下市')}${cell('J4', '白桃1泵｜桂花1泵｜奶200')}${cell('K4', '白桃1泵｜桂花1泵｜热奶240')}${cell('L4', '周五硬下市')}</row>` +
    `<row r="5">${cell('A5', '美式')}${cell('B5', '示范标准美式')}${cell('C5', '浓缩2｜冰水220')}${cell('D5', '浓缩2｜热水240')}${cell('E5', '')}${cell('G5', '正常在售')}${cell('J5', '浓缩2｜冰水220')}${cell('K5', '浓缩2｜热水240')}</row>` +
    `<row r="6">${cell('A6', '拿铁')}${cell('B6', '历史归档拿铁1')}${cell('C6', '旧配方1')}${cell('G6', '已归档')}</row>` +
    `<row r="7">${cell('A7', '冰茶')}${cell('B7', '历史归档茶2')}${cell('C7', '旧配方2')}${cell('G7', '已下市')}</row>` +
    '</sheetData></worksheet>'

  // 03_当前在售速查表 (6-column simplified active sheet — NO 关联专项物料/效期/泵头 columns!)
  const sheet3Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    `<row r="1">${cell('A1', '大类')}${cell('B1', '饮品名称')}${cell('C1', '状态')}${cell('D1', '冰饮配方')}${cell('E1', '热/温饮配方')}${cell('F1', '备注')}</row>` +
    `<row r="2">${cell('A2', '拿铁')}${cell('B2', '示范白桃拿铁')}${cell('C2', '即将上新')}${cell('D2', '白桃2泵｜奶200｜浓缩2')}${cell('E2', '白桃2泵｜热奶240｜浓缩2')}${cell('F2', '新品优先推')}</row>` +
    `<row r="3">${cell('A3', '冰茶')}${cell('B3', '示范柚子冷萃')}${cell('C3', '自然消耗下市')}${cell('D3', '柚子25g｜冷萃180｜满冰')}${cell('E3', '仅冰')}${cell('F3', '清完下架')}</row>` +
    `<row r="4">${cell('A4', '拿铁')}${cell('B4', '示范桂花桃拿铁')}${cell('C4', '一刀切下市')}${cell('D4', '白桃1泵｜桂花1泵｜奶200')}${cell('E4', '白桃1泵｜桂花1泵｜热奶240')}${cell('F4', '周五硬下市')}</row>` +
    `<row r="5">${cell('A5', '美式')}${cell('B5', '示范标准美式')}${cell('C5', '正常在售')}${cell('D5', '浓缩2｜冰水220')}${cell('E5', '浓缩2｜热水240')}${cell('F5', '')}</row>` +
    '</sheetData></worksheet>'

  // 04_饮品原料效期库
  const sheet4Xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    `<row r="1">${cell('A1', '所属逻辑物料')}${cell('B1', '原料名称')}${cell('C1', '解冻效期')}${cell('D1', '开封效期')}${cell('E1', '预制效期')}${cell('F1', '泵头/器具与备注')}</row>` +
    `<row r="2">${cell('A2', '示范白桃浆')}${cell('B2', '白桃果露')}${cell('C2', '-')}${cell('D2', '冷藏48h')}${cell('E2', '常温4h')}${cell('F2', '装8号泵头，冷藏存放')}</row>` +
    `<row r="3">${cell('A3', '示范柚子酱')}${cell('B3', '柚子风味酱')}${cell('C3', '24h')}${cell('D3', '72h')}${cell('E3', '')}${cell('F3', '配7号泵头与专用勺')}</row>` +
    '</sheetData></worksheet>'

  const fourTabBuf = createZip([
    { name: 'xl/workbook.xml', data: Buffer.from(wbXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf8') },
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(sheet2Xml, 'utf8') },
    { name: 'xl/worksheets/sheet3.xml', data: Buffer.from(sheet3Xml, 'utf8') },
    { name: 'xl/worksheets/sheet4.xml', data: Buffer.from(sheet4Xml, 'utf8') },
  ])
  const fourTabPath = join(dir, 'five-tab-recipes.xlsx')
  writeFileSync(fourTabPath, fourTabBuf)

  // Also build a 02-only workbook (no 03) to verify J/K/L simplified columns take precedence over C/D/I raw columns
  const wb02Only = wbXml.replace('<sheet name="03_当前在售速查表" sheetId="3" r:id="rId3"/>', '')
  const only02Buf = createZip([
    { name: 'xl/workbook.xml', data: Buffer.from(wb02Only, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf8') },
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(sheet2Xml, 'utf8') },
    { name: 'xl/worksheets/sheet4.xml', data: Buffer.from(sheet4Xml, 'utf8') },
  ])
  const only02Parsed = parseRecipesXlsxBuffer(only02Buf)
  assert.equal(only02Parsed.records.length, 4)
  assert.equal(only02Parsed.archivedSkipped, 2)
  assert.equal(only02Parsed.records.find((r) => r.itemName === '示范白桃拿铁')?.iceRecipe, '白桃2泵｜奶200｜浓缩2')
  assert.equal(only02Parsed.records.find((r) => r.itemName === '示范白桃拿铁')?.hotRecipe, '白桃2泵｜热奶240｜浓缩2')

  const dbDir = join(dir, 'db')
  const storeDb = new LocalStoreDb(dbDir, join(dbDir, 'store.db'))
  try {
    const { parsed, preview } = loadAndPreviewRecipesXlsx(fourTabPath, storeDb)
    assert.equal(preview.totalParsed, 4)
    assert.equal(preview.archivedSkipped, 2)

    const peach = parsed.records.find((r) => r.itemName === '示范白桃拿铁')!
    assert.equal(peach.keyIngredients, '示范白桃浆')
    assert.equal(peach.shelfLifeText, '开封冷藏48h / 预制常温4h')
    assert.equal(peach.pumpSlot, '8号泵头')
    assert.equal(peach.iceRecipe, '白桃2泵｜奶200｜浓缩2')
    assert.equal(peach.hotRecipe, '白桃2泵｜热奶240｜浓缩2')
    assert.equal(peach.lifecycleStatus, 'new')

    const yuzu = parsed.records.find((r) => r.itemName === '示范柚子冷萃')!
    assert.equal(yuzu.keyIngredients, '示范柚子酱')
    assert.equal(yuzu.shelfLifeText, '解冻24h / 开封72h')
    assert.equal(yuzu.pumpSlot, '7号泵头')
    assert.equal(yuzu.iceRecipe, '柚子25g｜冷萃180｜满冰')
    assert.equal(yuzu.hotRecipe, '') // 仅冰 normalized cleanly
    assert.equal(yuzu.lifecycleStatus, 'natural_deplete')

    const multi = parsed.records.find((r) => r.itemName === '示范桂花桃拿铁')!
    assert.equal(multi.keyIngredients, '示范白桃浆、示范桂花露')
    assert.equal(multi.pumpSlot, '8号泵头 / 糖浆机3号')
    assert.equal(multi.lifecycleStatus, 'hard_cut')

    // Staple item with NO special material must stay honestly empty (zero hallucination)
    const americano = parsed.records.find((r) => r.itemName === '示范标准美式')!
    assert.equal(americano.keyIngredients, '')
    assert.equal(americano.shelfLifeText, '')
    assert.equal(americano.pumpSlot, '')
    assert.equal(americano.iceRecipe, '浓缩2｜冰水220')
    assert.equal(americano.hotRecipe, '浓缩2｜热水240')

    // Commit to SQLite & verify lossless Mini sync payload conversion
    const commitRes = commitRecipesImport(storeDb, parsed.records, 'overwrite_existing')
    assert.deepEqual(commitRes, { inserted: 4, updated: 0, skipped: 0 })

    const miniItems = buildMiniRecipeSyncItems(storeDb.listRecipes())
    assert.equal(miniItems.length, 4)
    const mPeach = miniItems.find((m) => m.name === '示范白桃拿铁')!
    assert.equal(mPeach.status, 'new')
    assert.deepEqual(mPeach.ice, ['白桃2泵', '奶200', '浓缩2'])
    assert.deepEqual(mPeach.hot, ['白桃2泵', '热奶240', '浓缩2'])
    assert.equal(mPeach.note, '新品优先推')

    const mYuzu = miniItems.find((m) => m.name === '示范柚子冷萃')!
    assert.equal(mYuzu.status, 'natural_delist')
    assert.deepEqual(mYuzu.ice, ['柚子25g', '冷萃180', '满冰'])
    assert.equal(mYuzu.hot, null)

    const mMulti = miniItems.find((m) => m.name === '示范桂花桃拿铁')!
    assert.equal(mMulti.status, 'hard_delist')
    assert.deepEqual(mMulti.hot, ['白桃1泵', '桂花1泵', '热奶240'])

    const mAmer = miniItems.find((m) => m.name === '示范标准美式')!
    assert.equal(mAmer.status, 'normal')
    assert.deepEqual(mAmer.ice, ['浓缩2', '冰水220'])
    assert.deepEqual(mAmer.hot, ['浓缩2', '热水240'])

    // Read-only import guard vs write-protection guard
    assert.equal(assertSafeReadOnlyImportPath(fourTabPath), realpathSync.native(fourTabPath))
    assert.throws(() => assertSafeReadOnlyImportPath('relative/demo.xlsx'), /绝对路径/)
    assert.throws(() => assertSafeLocalStoragePath('F:\\Luckin\\store.db'), /受保护的业务目录/)
    const linkPath = join(dir, 'link-recipes.xlsx')
    let symlinkCreated = false
    try {
      symlinkSync(fourTabPath, linkPath)
      symlinkCreated = true
    } catch {
      /* Windows without developer mode may deny file symlinks; skip only symlink creation */
    }
    if (symlinkCreated) {
      assert.throws(() => assertSafeReadOnlyImportPath(linkPath), /符号链接/)
    }
  } finally {
    storeDb.close()
  }
})
