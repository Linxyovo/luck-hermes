// Structural layout health gate (replaces brittle fixed pixel-height assertions).
// Runs entirely offline against dist/index.html with synthetic, PII-free mocks.
const { chromium } = require('playwright-core')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const assert = require('node:assert/strict')

const VIEWPORTS = [
  [1024, 768],
  [1180, 800],
  [1280, 860],
  [1440, 960],
  [1600, 1000],
]

async function launchBrowser() {
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({
        ...(channel ? { channel } : {}),
        args: ['--allow-file-access-from-files', '--disable-background-networking'],
      })
    } catch {
      /* try next available browser */
    }
  }
  throw Error('No Chromium browser available for layout health check')
}

async function checkInvariants(page, label, viewport) {
  const result = await page.evaluate(() => {
    const errors = []
    if (document.querySelectorAll('select').length > 0) {
      errors.push('native <select> element leaked')
    }
    if (document.documentElement.scrollWidth > window.innerWidth + 2) {
      errors.push(`root horizontal overflow: ${document.documentElement.scrollWidth} > ${window.innerWidth}`)
    }
    const main = document.querySelector('main')
    if (main && main.scrollWidth > main.clientWidth + 2) {
      errors.push(`main horizontal overflow: ${main.scrollWidth} > ${main.clientWidth}`)
    }
    const visibleButtons = (container) =>
      [...container.querySelectorAll(':scope > button')].filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
      })
    for (const group of document.querySelectorAll(
      '.ovEnvBar, .ovLights, .leapActions, .leapCapsules, .cpLedger, .cpMoreActions, .ivGapActions, .opTools, .opButtons, .authActions, .reviewFilters, .reviewDrawerTabs, .reviewCategoryPills, .miniTabs, .miniSeg, .miniCatPills, .miniPushActions, header',
    )) {
      const btns = visibleButtons(group)
      for (let i = 0; i < btns.length; i++) {
        const a = btns[i].getBoundingClientRect()
        for (let j = i + 1; j < btns.length; j++) {
          const b = btns[j].getBoundingClientRect()
          const ow = Math.min(a.right, b.right) - Math.max(a.left, b.left)
          const oh = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
          if (ow > 1 && oh > 1) {
            errors.push(`overlapping buttons in ${group.className}: "${btns[i].textContent?.trim()}" / "${btns[j].textContent?.trim()}"`)
          }
        }
      }
    }
    const bg = getComputedStyle(document.body).backgroundColor
    if (bg === 'rgb(0, 0, 0)' || bg === 'rgb(3, 3, 4)' || bg === 'rgb(9, 11, 16)') {
      errors.push(`unexpected dark body background: ${bg}`)
    }
    return errors
  })
  assert.deepEqual(result, [], `${label} @ ${viewport[0]}x${viewport[1]}: ${JSON.stringify(result)}`)
}

async function checkPrimaryReachable(page, selector, label) {
  const ok = await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return { found: false }
    el.scrollIntoView({ block: 'center', inline: 'nearest' })
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return { found: true, hit: false, reason: 'zero size' }
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    const top = document.elementFromPoint(cx, cy)
    return { found: true, hit: !!top && (top === el || el.contains(top)) }
  }, selector)
  assert.equal(ok.found, true, `${label}: primary control ${selector} missing`)
  assert.equal(ok.hit, true, `${label}: primary control ${selector} occluded`)
}

async function main() {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(10000)
    const runtimeErrors = []
    page.on('pageerror', (e) => runtimeErrors.push('pageerror: ' + e.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') runtimeErrors.push('console.error: ' + msg.text())
    })
    await page.route(/^https?:/, (r) => r.abort())

    await page.addInitScript(() => {
      const today = '2026-12-25'
      const dates = Array.from({ length: 14 }, (_, i) => {
        const d = new Date('2026-12-24T00:00:00Z')
        d.setUTCDate(d.getUTCDate() - (13 - i))
        return d.toISOString().slice(0, 10)
      })
      const makeLedger = (broken) =>
        dates.map((date, i) => ({
          date,
          status: i === 13 && broken ? 'interrupted' : i >= 10 ? 'completed' : 'pending',
          ...(i === 13 && broken ? { interruptedNode: '02 字典对账', error: '模拟中断' } : {}),
        }))
      const cpInv = {
        taskType: 'daily_inventory',
        date: '2026-12-24',
        status: 'interrupted',
        modules: ['inventory', 'order', 'arrival', 'thaw'],
        completedModules: [],
        updatedAt: Date.now(),
        error: '模拟中断于字典对账',
        nodes: [
          { id: 'collect_leap', label: '01 采集 LEAP', state: 'completed', progress: '4/4 组' },
          { id: 'reconcile_dict', label: '02 字典对账', state: 'interrupted', detail: '模拟中断' },
          { id: 'write_sheets', label: '03 幂等写表', state: 'pending' },
          { id: 'verify_readback', label: '04 回读核验', state: 'pending' },
          { id: 'refresh_snapshots', label: '05 联刷 99/97', state: 'pending' },
        ],
      }
      const cpLoss = {
        taskType: 'loss_stopsale',
        date: '2026-12-24',
        status: 'completed',
        modules: [],
        completedModules: [],
        updatedAt: Date.now(),
        nodes: [
          { id: 'collect_compass', label: '01 采集指南针', state: 'completed' },
          { id: 'summarize_ledger', label: '02 汇总算档', state: 'completed' },
          { id: 'write_ledger', label: '03 写入台账', state: 'completed' },
          { id: 'refresh_snapshot', label: '04 刷新快照', state: 'completed' },
        ],
      }
      let unlocked = false
      let firstLaunch = true
      let hasPasscode = true
      let showMini = true
      const atrust = {
        online: true, processOk: true, channelOk: true, consecutiveFailures: 0,
        checkedAt: Date.now(), mode: 'mock', detail: '模拟 aTrust 隧道在线',
      }
      window.inventory = {
        listen: () => () => {},
        thumb: async () => '',
        send: async () => ({
          prefs: { inbox: '', channel: 'antigravity' },
          folder: { exists: false, path: '', pending: 0 },
          queue: [],
          mode: 'inventory',
          date: '2026-12-24',
          remove: true,
          state: { phase: 'idle', percent: 0, step: '等待启动', logs: [] },
        }),
      }
      const makeSettings = () => ({
        scriptDir: 'D:\\Demo', dataWorkDir: 'D:\\Demo', storeName: '星河示范店',
        inventorySheetId: 'demo_0', lossSheetId: 'demo_1', recipeSheetId: 'demo_2',
        deliveryCycle: 'three_per_week', deliveryDays: [1, 3, 5], leadDays: 2,
        localDataDir: '', showMiniConsole: showMini,
        storeRegionKeywords: '', storeType: 'self_operated',
        hasFreshFruit: true, hasSyrupMachine: true, opsCalendarName: '示范日历',
        opsDriveFolderPath: 'Demo/Ops', python: '', chrome: '', antigravity: '',
        gsheetsBinPath: '', overview: '', loss: '', orders: '',
      })
      window.hermes = {
        gate: async () => ({
          first: firstLaunch,
          needsOnboarding: firstLaunch,
          unlocked,
          user: 'Demo',
          storeName: '星河示范店',
          hasPasscode,
          defaultLocalDir: 'C:\\Demo\\profiles\\default',
        }),
        login: async () => { unlocked = true; firstLaunch = false; return { first: false, unlocked: true, user: 'Demo', storeName: '星河示范店', hasPasscode } },
        onboardingComplete: async (input) => {
          firstLaunch = false
          unlocked = false
          hasPasscode = Boolean(input?.passcode)
          return {
            gate: { first: false, needsOnboarding: false, unlocked: false, user: 'Demo', storeName: input?.storeName || '星河示范店', hasPasscode },
            profiles: { activeProfileId: 'default', profiles: [] },
            settings: makeSettings(),
          }
        },
        unlockPasscode: async (pw) => {
          if (hasPasscode && pw !== 'mock-password-123') throw Error('解锁口令错误，请重试')
          unlocked = true
          return { first: false, needsOnboarding: false, unlocked: true, user: 'Demo', storeName: '星河示范店', hasPasscode }
        },
        setPasscode: async ({ nextPasscode }) => { hasPasscode = Boolean(nextPasscode); return { hasPasscode } },
        pickLocalDataDir: async () => 'C:\\Demo\\StoreData',
        localDbStatus: async () => ({
          ready: true, schemaVersion: 1, storageMode: 'local_only',
          tableCounts: { sku_dictionary: 12 }, totalRows: 12, sizeBytes: 40960,
          dbFileName: 'store.db', dataDirDisplay: 'C:\\Demo\\profiles\\default',
        }),
        localDbPreviewTable: async (table) => ({ table, columns: [], rows: [], total: 0, limit: 50, offset: 0 }),
        localDbExportXlsx: async () => ({ saved: true, fileName: 'demo.xlsx', sheets: [], totalRows: 12, sizeBytes: 4096 }),
        backupExportPackage: async () => ({ saved: true, fileName: 'demo.lhpkg', encrypted: true, profileCount: 1, fileCount: 3, sizeBytes: 8192 }),
        backupImportPackage: async () => ({ imported: false }),
        browserProbeInfo: async () => ({ online: true, kind: 'edge', label: 'Edge 9222 在线', detectedKind: 'edge', embeddedOpen: false, browserMode: 'auto' }),
        browserOpenEmbedded: async () => ({ open: true, partition: 'persist:hermes-web-default', currentHost: 'leap.lkcoffee.com', target: 'leap' }),
        browserEmbeddedStatus: async () => ({ open: false, partition: 'persist:hermes-web-default', currentHost: '', target: null }),
        browserCloseEmbedded: async () => ({ open: false }),
        inventoryDetectGaps: async () => {
          const days = Array.from({ length: 14 }, (_, i) => {
            const dt = new Date(Date.now() - (14 - i) * 86400000).toISOString().slice(0, 10)
            return {
              date: dt,
              state: i < 10 ? 'synced' : i === 10 ? 'skipped' : 'missing',
              inventoryRows: i < 10 ? 42 : 0,
              orderRows: i < 10 ? 15 : 0,
              arrivalRows: 0,
              thawRows: 0,
            }
          })
          return {
            referenceDate: days[13].date,
            days,
            missingDates: days.filter((d) => d.state === 'missing').map((d) => d.date),
            stats: { syncedDays: 10, skippedDays: 1, missingDays: 3, inventoryRows: 420, lossRows: 10, anomalyCount: 2 },
          }
        },
        inventorySyncRange: async ({ dates = [] }) => ({
          total: dates.length,
          succeeded: Math.max(0, dates.length - 1),
          skipped: dates.length ? 1 : 0,
          failed: 0,
          results: dates.map((d, i) => ({ date: d, status: i === 0 ? 'skipped' : 'succeeded', rows: i === 0 ? 0 : 42 })),
        }),
        lossLocalStatus: async () => {
          const days = Array.from({ length: 14 }, (_, i) => {
            const dt = new Date(Date.now() - (14 - i) * 86400000).toISOString().slice(0, 10)
            return { date: dt, state: i < 12 ? 'synced' : 'missing', dailyLossRate: i < 12 ? 1.12 : null, dailyStopsaleRate: i < 12 ? 0.35 : null, stopsaleEvents: i < 12 ? 1 : 0 }
          })
          return {
            storageMode: 'google_sheets',
            latestSettledDate: days[11].date,
            dailyLossRate: 1.12,
            mtdLossRate: 1.18,
            dailyStopsaleRate: 0.35,
            mtdStopsaleRate: 0.41,
            dailyAvgCups: 410,
            stopsaleEventCount: 1,
            attributionCount: 4,
            days,
            missingDates: days.filter((d) => d.state === 'missing').map((d) => d.date),
          }
        },
        lossSyncLocal: async () => ({ total: 1, succeeded: 1, skipped: 0, failed: 0, results: [{ date: '2026-12-24', status: 'succeeded' }] }),
        lock: async () => { unlocked = false; return { first: false, needsOnboarding: false, unlocked: false, user: 'Demo', storeName: '星河示范店', hasPasscode } },
        atrustStatus: async () => atrust,
        atrustCheck: async () => atrust,
        listenATrust: () => () => {},
        checkpointLedger: async (t) => makeLedger(t === 'daily_inventory'),
        checkpointGet: async (t, d) => (d === '2026-12-24' ? (t === 'daily_inventory' ? cpInv : cpLoss) : null),
        checkpointDiscard: async () => {},
        listenCheckpoint: () => () => {},
        dashboardSetManualMark: async (day, key, status) => {
          if (!window.__manualMarks) window.__manualMarks = {}
          if (status === null) delete window.__manualMarks[key]
          else window.__manualMarks[key] = status
        },
        overviewSummary: async () => {
          const marks = window.__manualMarks || {}
          const baseTasks = [
            { key: 'daily_inventory', title: '每日盘点', status: 'interrupted', autoStatus: 'interrupted', date: '2026-12-24', nodeLabel: '02 字典对账', detail: '模拟中断于字典对账', actionLabel: '继续同步' },
            { key: 'loss_stopsale', title: '损耗与停售', status: 'completed', autoStatus: 'completed', date: '2026-12-24', detail: '已核对 · 4 项报损 · 1 项停售', actionLabel: '查看账本' },
            { key: 'weekly_schedule', title: '排班计算', status: 'pending', autoStatus: 'pending', date: '2026-12-21', detail: '本周待排班', actionLabel: '去排班' },
            { key: 'thursday_ops', title: '周四运营', status: 'completed', autoStatus: 'completed', date: today, detail: '12/24 当期合集已归档', actionLabel: '查看归档' },
          ].map((t) => {
            const m = marks[t.key] || null
            return m === 'done'
              ? { ...t, manualMark: 'done', status: 'completed' }
              : m === 'ignored'
                ? { ...t, manualMark: 'ignored', status: 'ignored' }
                : { ...t, manualMark: null }
          })
          return {
            atrust, chrome: true,
            gsheets: { checked: true, authenticated: true, maskedEmail: 'd***o@example.com' },
            businessDate: '2026-12-24',
            today,
            lastSyncAt: '2026-12-25T08:30:00Z',
            storageMode: 'local_only',
            browserLabel: 'Edge 9222 在线',
            tasks: baseTasks,
          }
        },
        reviewGetConfig: async () => ({
          bakeryFridgeCap: 90,
          bakeryDailyTarget: 30,
          anomalyThresholdPct: 25,
          excludeAnomalyCategories: ['面包轻食', '轻食'],
          excludeWeekends: true,
        }),
        reviewSaveConfig: async (patch) => ({
          bakeryFridgeCap: patch.bakeryFridgeCap || 90,
          bakeryDailyTarget: patch.bakeryDailyTarget || 30,
          anomalyThresholdPct: patch.anomalyThresholdPct || 25,
          excludeAnomalyCategories: patch.excludeAnomalyCategories || ['面包轻食'],
          excludeWeekends: patch.excludeWeekends !== false,
        }),
        scheduleListReferenceBaselines: async () => [
          {
            id: 1,
            scope: 'reference',
            sourceLabel: '参考门店 A',
            weekStart: '2026-12-21',
            note: '合成对照样本',
            updatedAt: '2026-12-25T08:00:00Z',
            days: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, hours: 36, cups: 410 })),
          },
        ],
        scheduleSaveReferenceBaseline: async (input) => ({
          id: 2,
          scope: 'reference',
          sourceLabel: input.sourceLabel,
          weekStart: input.weekStart,
          days: input.days,
          note: input.note || '',
          updatedAt: new Date().toISOString(),
        }),
        scheduleCaptureReferenceBaseline: async (action) => ({
          open: action === 'open',
          partition: action === 'open' ? 'hermes-ephemeral-demo1234' : '',
          ephemeral: true,
          currentHost: action === 'open' ? 'leap.lkcoffee.com' : '',
        }),
        scheduleDeleteReferenceBaseline: async () => ({ deleted: true }),
        snapshot: async () => ({
          settings: makeSettings(),
          run: { status: 'idle', checks: [], step: '' },
          lines: [],
        }),
        save: async (s) => { showMini = Boolean(s.showMiniConsole); return s },
        profilesList: async () => ({
          activeProfileId: 'default',
          profiles: [{
            id: 'default', name: '星河示范店', storageMode: 'google_sheets',
            settings: makeSettings(),
            createdAt: Date.now(), updatedAt: Date.now(),
          }],
        }),
        profilesCreate: async ({ name }) => ({ profiles: { activeProfileId: 'default', profiles: [] }, settings: {} }),
        profilesSwitch: async () => ({ profiles: { activeProfileId: 'default', profiles: [] }, settings: {} }),
        profilesDelete: async () => ({ profiles: { activeProfileId: 'default', profiles: [] }, settings: {} }),
        profilesSetStorageMode: async () => ({ activeProfileId: 'default', profiles: [] }),
        sheetBootstrapInit: async () => ({ ok: true, created_sheets: [], existing_sheets: [], message: '底表已齐全' }),
        probe: async () => true,
        pages: async () => 1,
        workspace: async () => null,
        persist: async () => {},
        leap: async (_,week,actual) => actual ? { ok:true, actual:{
          week, days:Array.from({length:7},(_,i)=>({closed:i===4,start:14,end:37})),
          people:['店长','值班A','伙伴B','伙伴C'].map((name,j)=>({
            name,used:182,replace:12,base:170,cap:200,
            shifts:Array.from({length:7},(_,i)=>{
              if(i===4)return null
              if(i===0)return [
                {start:13,end:22,rest_start:0,rest_end:0},
                {start:15,end:34,rest_start:19,rest_end:24},
                {start:22,end:38,rest_start:26,rest_end:31},null][j]
              if(i>4)return j===i-5 ? {start:13,end:38,rest_start:0,rest_end:0} : null
              if(j===(i+1)%4)return {start:13,end:38,rest_start:20,rest_end:25}
              if(j===i)return {start:15,end:i===3?38:34,rest_start:25,rest_end:29}
              return null
            })
          }))
        }} : ({ ok: false, reason: '模拟离线' }),
        compassLabor: async () => ({ ok: false, reason: '模拟离线' }),
        listenPull: () => () => {},
        solve: async () => ({ plans: [] }),
        copyRoster: async () => {},
        clipboardWriteText: async () => {},
        snapshotPng: async bytes => {window.preview=Array.from(bytes);return null},
        chrome: async () => {},
        open: async () => {},
        start: async () => {},
        diagnose: async () => '',
        listen: () => () => {},
        leapInventoryRun: async () => ({ mode: 'dry-run', date: '2026-12-24', counts: {inventory:{rows:2,documents:1}},
          wash_stock: [{name:'香水柠檬', unwashed:'2袋 + 5个', ready:'2个', total:'2袋 + 7个', ledger_gs:'GS-DEMO-A',
            members:[{gs:'GS-DEMO-A',text:'5个'},{gs:'GS-DEMO-B',text:'2袋'}]}],
          filtered_misc: 0, filtered_zero: 0, pending_new_skus: [], snapshot_99: { status: 'unavailable', updated_at: null, chunks: 0, reason: '' }, snapshot_97: { status: 'unavailable', updated_at: null, chunks: 0, reason: '' }, audit_report_path: null }),
        leapInventoryCancel: async () => ({ cancelled: false }),
        listenLeapProgress: () => () => {},
        lossStatusCheck: async ({checkCloud}={}) => checkCloud ? ({
          stop_sale:{status:'ok',label:'已核实零停售',slices:{A:true,B:true,C:true},item_rows:0,goods_rows:0,missing_files:[]},
          material_loss:{status:'ok',label:'已出账',settled_date:'2026-12-24',daily_rows:8,mtd_rows:12,missing_files:[]},
          cloud_ledger:{status:'unavailable',settled_date:'2026-12-24',reason:'云端台账未找到对应结算日'},
          snapshot_99:{status:'ok',updated_at:'2026-12-23T18:00:00',date_range:['2026-12-01','2026-12-23'],chunks:2,reason:''},
        }) : ({
          stop_sale: { status: 'ok', label: '已完成', slices: { A: true, B: true, C: true }, item_rows: 10, goods_rows: 6, missing_files: [] },
          material_loss: { status: 'ok', label: '已出账', settled_date: '2026-12-24', daily_rows: 12, mtd_rows: 20, missing_files: [] },
          cloud_ledger: { status: 'ok', settled_date: '2026-12-24', daily_loss_rate: 1.0, mtd_loss_rate: 1.1, daily_stopsale_rate: 0.4, mtd_stopsale_rate: 0.5 },
          snapshot_99: { status: 'ok', updated_at: '2026-12-25T08:00:00', date_range: ['2026-12-01', '2026-12-24'], chunks: 10, reason: '' },
        }),
        gsheetsAuthStatus: async () => ({ binary_found: true, binary_path: null, authenticated: true, masked_email: 'd***o@example.com', reason: '已授权' }),
        gsheetsAuthCopyLink: async () => {},
        gsheetsAuthLoginStart: async () => ({ started: true }),
        gsheetsAuthLoginSubmitCallback: async () => ({ submitted: true }),
        gsheetsAuthLoginCancel: async () => ({ cancelled: false }),
        gsheetsAuthTestSheets: async () => ({ ok: true, inventory_ok: true, loss_ok: true, details: {} }),
        listenGsheetsAuth: () => () => {},
        opsWeeklyCollect: async () => ({ files: [], pages: 0, bytes: 0, folder: '', pending_extra_docs: [], archived: false }),
        opsWeeklyInspect: async (date) => ({
          date, status: 'empty', pdfCount: 0, pdfNames: [], examPdfNames: [], totalBytes: 0,
          pages: 0, hasPageMap: false, hasRawPages: false, missingItems: [], otherFileCount: 0, files: [],
        }),
        opsArchiveList: async (q = '') => {
          const base = [
            {
              issueDate: '2026-12-24',
              relDir: '20261224_运营事务',
              pdfFiles: ['20261224_运营事务.pdf'],
              pageImages: ['page_01.png', 'page_02.png'],
              hasPageMap: true,
              summaryText: '【上新】\n• 示范拿铁冬季版上新\n【配方调整】\n• 示范糖浆效期 48h',
              searchText: '示范拿铁冬季版上新 示范糖浆',
              updatedAt: '2026-12-24T12:00:00Z',
            },
          ]
          return q ? base.filter((x) => x.summaryText.includes(q)) : base
        },
        opsArchiveReadPage: async (issueDate, idx) => ({
          issueDate,
          index: idx || 0,
          total: 2,
          fileName: `page_0${(idx || 0) + 1}.png`,
          kind: 'image',
          dataUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          sizeBytes: 68,
        }),
        opsArchiveSaveSummary: async (issueDate, summaryText) => ({
          issueDate,
          relDir: `${issueDate.replace(/-/g, '')}_运营事务`,
          pdfFiles: [],
          pageImages: [],
          hasPageMap: true,
          summaryText,
          searchText: summaryText,
          updatedAt: new Date().toISOString(),
        }),
        opsArchiveAiDigest: async () => ({ summaryText: 'AI 摘要样例', calendarDraft: '' }),
        recipesList: async () => [
          {
            id: 1,
            category: '咖啡',
            itemName: '示范生椰拿铁',
            lifecycleStatus: 'new',
            standardRecipe: '冰：椰浆200 + 浓缩2 + 满冰',
            keyIngredients: '冷榨椰浆',
            shelfLifeText: '冷藏 48h',
            pumpSlot: 'A2',
            note: '合成样例',
            updatedAt: '2026-12-24T10:00:00Z',
          },
          {
            id: 2,
            category: '茶饮',
            itemName: '示范茉莉轻乳茶',
            lifecycleStatus: 'hard_cut',
            standardRecipe: '冰：茉莉茶200 + 轻乳100',
            keyIngredients: '茉莉茶底',
            shelfLifeText: '冷藏 12h',
            pumpSlot: 'B1',
            note: '',
            updatedAt: '2026-12-24T10:00:00Z',
          },
        ],
        recipesUpsert: async (input) => ({
          id: input.id || 3,
          category: input.category,
          itemName: input.itemName,
          lifecycleStatus: input.lifecycleStatus,
          standardRecipe: input.standardRecipe,
          keyIngredients: input.keyIngredients,
          shelfLifeText: input.shelfLifeText,
          pumpSlot: input.pumpSlot,
          note: input.note || '',
          updatedAt: new Date().toISOString(),
        }),
        recipesDelete: async () => ({ deleted: true }),
        recipesExportXlsx: async () => ({ saved: true, fileName: 'recipes.xlsx', sheets: [], totalRows: 2, sizeBytes: 4096 }),
        recipesPreviewImportXlsx: async () => ({
          cancelled: false,
          token: 'mock-import-token',
          fileName: 'legacy-5tab-demo.xlsx',
          format: 'legacy_5tab',
          formatLabel: '旧 5-Tab 配方工作簿',
          totalParsed: 2,
          toInsert: 1,
          toUpdate: 1,
          archivedSkipped: 1,
          invalidSkipped: 0,
          sample: [
            {
              category: '咖啡',
              itemName: '示范生椰拿铁',
              lifecycleStatus: 'new',
              standardRecipe: '冰：椰浆200+浓缩2',
              keyIngredients: '冷榨椰浆',
              shelfLifeText: '冷藏48h',
              pumpSlot: 'A2',
              note: '',
            },
          ],
        }),
        recipesCommitImportXlsx: async () => ({ inserted: 1, updated: 1, skipped: 0 }),
        recipesPushToMini: async () => ({ synced: 1, message: '已同步 1 条在售配方至单屏机' }),
        driveMirrorGetConfig: async () => ({
          targetDir: 'D:\\DemoDriveMirror',
          frequency: 'daily',
          encrypted: false,
          lastBackupAt: '2026-12-24T08:00:00Z',
          lastBackupFile: 'luck-hermes-mirror-20261224-080000.lhpkg',
          lastStatus: 'ok',
        }),
        driveMirrorSaveConfig: async (patch) => ({
          targetDir: patch.targetDir ?? 'D:\\DemoDriveMirror',
          frequency: patch.frequency ?? 'daily',
          encrypted: Boolean(patch.encrypted),
          lastBackupAt: '2026-12-24T08:00:00Z',
          lastBackupFile: 'luck-hermes-mirror-20261224-080000.lhpkg',
          lastStatus: 'ok',
        }),
        driveMirrorPickDir: async () => 'D:\\DemoDriveMirror',
        driveMirrorRunNow: async () => ({
          ok: true,
          fileName: 'luck-hermes-mirror-20261225-090000.lhpkg',
          sizeBytes: 8192,
          sha256: 'a'.repeat(64),
          prunedCount: 0,
          backedUpAt: new Date().toISOString(),
        }),
        opsWeeklyArchive: async () => ({ status: 'ok', archived: true, archivedFiles: [] }),
        opsWeeklyCancel: async () => {},
        opsWeeklyOpenDir: async () => {},
        listenOps: () => () => {},
        opsCalendarParse: async () => ({ rows: [] }),
        opsCalendarExportIcs: async () => ({ path: '' }),
        opsCalendarSyncGoogle: async () => ({ status: 'ready' }),
        opsCalendarStatus: async () => ({ status: 'ready' }),
        reviewRead: async () => ({
          ok: true,
          source: 'dataWorkDir',
          snapshot: {
            meta: {
              schema_version: '1.0',
              generated_at: '2026-12-27T08:00:00+08:00',
              snapshot_date: '2026-12-27',
              exclude_weekends: true,
              bakery_daily_target: 30,
              bakery_fridge_cap: 90,
              counts: {
                urgent_restock: 2,
                lock_zero: 2,
                short_shipped: 1,
                trend_total: 5,
                trend_up: 2,
                trend_down: 1,
                stagnant: 1,
                high_waste: 1,
                all_core_count: 5,
              },
            },
            action_center: {
              urgent_restock: [
                {
                  name: '示例包材A',
                  category: '包材',
                  stock_display: '420个',
                  in_transit_display: '0',
                  daily_rate_display: '173个/天',
                  days_left: 2.4,
                  reason: '卡T+2',
                },
                {
                  name: '示例辅料B',
                  category: '辅料',
                  stock_display: '2袋',
                  in_transit_display: '0',
                  daily_rate_display: '1袋/天',
                  days_left: 2.0,
                  reason: '待补货',
                },
              ],
              lock_zero: [
                {
                  name: '示例果浆C',
                  tags: ['报损高'],
                  stock_display: '11.8盒',
                  days_left: 34,
                  reason: '改单清零',
                },
                {
                  name: '示例茶底D',
                  tags: ['压仓'],
                  stock_display: '8袋',
                  days_left: 28,
                  reason: '控损停订',
                },
              ],
              short_shipped: [
                {
                  delivery_date: '2026-12-25',
                  name: '示例耗材E',
                  ordered_qty: 10,
                  arrived_qty: 7,
                },
              ],
            },
            bakery_summary: {
              total_stock: 96,
              chilled_stock: 72,
              frozen_stock: 24,
              in_transit_total: 12,
              daily_target: 30,
              fridge_cap: 90,
              load_pct: 106.7,
              status: 'over_cap',
              items: [
                { name: '示例轻食1', stock_display: '56个', chilled_stock: 42, frozen_stock: 14, status: 'over_cap' },
                { name: '示例轻食2', stock_display: '40个', chilled_stock: 30, frozen_stock: 10, status: 'ok' },
              ],
            },
            trend_items: [
              {
                pool_id: 'demo-milk',
                gs_codes: ['GS-T-01'],
                name: '示例乳基A',
                category: '乳品',
                is_core_category: true,
                cadence: 'daily',
                unit: '箱',
                stock_display: '现6箱7盒',
                in_transit_display: '周一在途 +2箱',
                daily_rate: 2.4,
                daily_rate_display: '2.4箱/天',
                baseline_rate: 1.9,
                baseline_rate_display: '1.9箱',
                delta_pct: 28,
                trend_dir: 'up',
                trend_eligible: true,
                days_left: 3.1,
                recent_waste: 0.2,
                flags: [],
                series: [
                  { label: '一', value: 1.8, waste: 0 },
                  { label: '二', value: 2.0, waste: 0 },
                  { label: '三', value: 2.3, waste: 0 },
                  { label: '四', value: 2.5, waste: 0 },
                  { label: '五', value: 2.8, waste: 0.2 },
                ],
              },
              {
                pool_id: 'demo-lid',
                gs_codes: ['GS-T-02'],
                name: '示例杯盖B',
                category: '包材',
                is_core_category: true,
                cadence: 'daily',
                unit: '个',
                stock_display: '现420个',
                in_transit_display: '',
                daily_rate: 173,
                daily_rate_display: '173个/天',
                baseline_rate: 12,
                baseline_rate_display: '12个',
                delta_pct: 1250,
                trend_dir: 'up',
                trend_eligible: true,
                days_left: 2.4,
                recent_waste: 0,
                flags: ['takeover'],
                series: [
                  { label: '一', value: 10, waste: 0 },
                  { label: '二', value: 14, waste: 0 },
                  { label: '三', value: 18, waste: 0 },
                  { label: '四', value: 42, waste: 0 },
                  { label: '五', value: 173, waste: 0 },
                ],
              },
              {
                pool_id: 'demo-syrup',
                gs_codes: ['GS-T-03'],
                name: '示例果浆C',
                category: '果浆',
                is_core_category: true,
                cadence: 'daily',
                unit: '盒',
                stock_display: '现11.8盒',
                in_transit_display: '',
                daily_rate: 0.23,
                daily_rate_display: '0.23盒/天',
                baseline_rate: 0.43,
                baseline_rate_display: '0.43盒',
                delta_pct: -46,
                trend_dir: 'down',
                trend_eligible: true,
                days_left: 34,
                recent_waste: 1.5,
                flags: ['high_waste'],
                series: [
                  { label: '一', value: 0.4, waste: 0 },
                  { label: '二', value: 0.35, waste: 0.5 },
                  { label: '三', value: 0.3, waste: 0 },
                  { label: '四', value: 0.2, waste: 0.5 },
                  { label: '五', value: 0.15, waste: 0.5 },
                ],
              },
              {
                pool_id: 'demo-flat',
                gs_codes: ['GS-T-04'],
                name: '示例原料D',
                category: '椰浆',
                is_core_category: true,
                cadence: 'daily',
                unit: '箱',
                stock_display: '现2箱1盒',
                in_transit_display: '',
                daily_rate: 0.6,
                daily_rate_display: '0.6箱/天',
                baseline_rate: 0.6,
                baseline_rate_display: '0.6箱',
                delta_pct: 0,
                trend_dir: 'flat',
                trend_eligible: false,
                days_left: 4.5,
                recent_waste: 0,
                flags: ['stagnant'],
                series: [
                  { label: '一', value: 0.6, waste: 0 },
                  { label: '二', value: 0.6, waste: 0 },
                  { label: '三', value: 0.6, waste: 0 },
                  { label: '四', value: 0.6, waste: 0 },
                  { label: '五', value: 0.6, waste: 0 },
                ],
              },
              {
                pool_id: 'demo-week',
                gs_codes: ['GS-T-05'],
                name: '示例周盘E',
                category: '茶基',
                is_core_category: false,
                cadence: 'weekly',
                unit: '袋',
                stock_display: '现5袋',
                in_transit_display: '',
                daily_rate: 0.5,
                daily_rate_display: '0.5袋/天',
                baseline_rate: 0.4,
                baseline_rate_display: '0.4袋',
                delta_pct: 25,
                trend_dir: 'up',
                trend_eligible: true,
                days_left: 10,
                recent_waste: 0,
                flags: ['exit'],
                series: [
                  { label: 'W1', value: 0.35, waste: 0 },
                  { label: 'W2', value: 0.4, waste: 0 },
                  { label: 'W3', value: 0.48, waste: 0 },
                  { label: 'W4', value: 0.55, waste: 0 },
                ],
              },
            ],
          },
        }),
        mini: {
          getConfig: async () => ({
            config: { keysDir: 'D:\\MockKeys', xlsxPath: 'D:\\MockData\\demo_recipes.xlsx', opsConfigPath: '' },
            keysReady: true,
            ossKeysPresent: true,
            fcConfigPresent: true,
            xlsxReady: true,
            xlsxFileName: 'demo_recipes.xlsx',
            opsSource: 'default',
            opsUpdatedAt: null,
          }),
          saveConfig: async (c) => ({
            config: c,
            keysReady: true,
            ossKeysPresent: true,
            fcConfigPresent: true,
            xlsxReady: true,
            xlsxFileName: 'demo_recipes.xlsx',
            opsSource: 'default',
            opsUpdatedAt: null,
          }),
          pickPath: async () => null,
          importOpsConfig: async () => ({ emergencyNotices: [], opsNotices: [], presets: { brew: [], expiry: [] }, closingChecklist: [] }),
          loadOpsConfig: async () => ({
            emergencyNotices: [],
            opsNotices: [
              { id: 'ops_1', level: 'launch', tag: '上新', startDate: '2026-12-28', expireDate: '2027-01-03', title: '示范新品上市', detail: '核对物料' },
            ],
            presets: {
              brew: [{ name: '示例茶汤', brewMinutes: 8, expiryMinutes: 240, status: 'active' }],
              expiry: [{ name: '示例小料', minutes: 240, category: 'solid', status: 'active' }],
            },
            closingChecklist: [{ id: 'cl_1', text: '当日闭店检查项' }],
          }),
          saveOpsConfig: async (c) => c,
          healthCheck: async () => ({ ok: true, http_status: 200, configured: true, service: 'luck-mini-auth', latency_ms: 42, error: '' }),
          listLicenses: async () => ({
            devices: [
              {
                device_id: 'dev_demo_active',
                store_name: '示范在网店',
                cdk_hash: 'a'.repeat(64),
                cdk_display: 'K7P-***',
                cdk_type: 'single',
                status: 'active',
                device_model: 'DemoPad',
                os_version: 'Android 13',
                app_version: '2.1.0',
                activated_at: '2026-12-25T08:00:00Z',
                last_seen_at: '2026-12-29T08:00:00Z',
                revoked_at: null,
              },
              {
                device_id: 'dev_demo_revoked',
                store_name: '示范下线店',
                cdk_hash: 'b'.repeat(64),
                cdk_display: 'M2X-***',
                cdk_type: 'single',
                status: 'revoked',
                device_model: 'DemoPad',
                os_version: 'Android 13',
                app_version: '2.1.0',
                activated_at: '2026-12-20T08:00:00Z',
                last_seen_at: '2026-12-26T08:00:00Z',
                revoked_at: '2026-12-27T08:00:00Z',
              },
            ],
            codes: [
              {
                cdk_hash: 'c'.repeat(64),
                cdk: 'K7P-9M2',
                cdk_display: 'K7P-***',
                type: 'single',
                status: 'unused',
                note: '示范备注',
                created_at: '2026-12-29T08:00:00Z',
                expires_at: '2027-01-05T08:00:00Z',
                consumed_by_device: null,
                consumed_at: null,
              },
            ],
          }),
          generateCdk: async () => ({
            cdk_hash: 'd'.repeat(64),
            cdk: 'H3N-8Q4',
            cdk_display: 'H3N-***',
            type: 'single',
            status: 'unused',
            note: '',
            created_at: '2026-12-29T08:00:00Z',
            expires_at: '2027-01-05T08:00:00Z',
            consumed_by_device: null,
            consumed_at: null,
          }),
          revokeCode: async () => ({}),
          revokeDevice: async () => ({}),
          restoreDevice: async () => ({}),
          renameDevice: async (deviceId, storeName) => ({ device_id: deviceId, store_name: storeName, status: 'active' }),
          deleteDevices: async (ids) => ({ deleted: ids, count: ids.length }),
          loadRecipes: async () => ({
            categories: ['本周上新', '拿铁', '美式', '冰茶', '冰奶', '抹茶', '冰沙'],
            total: 2,
            overridden_count: 1,
            recipes: [
              {
                id: 'r1',
                name: '示范精简拿铁',
                cats: ['拿铁'],
                raw_cat: '奶咖',
                status: 'normal',
                ice: ['浓缩1份', '奶200', '满冰'],
                hot: ['浓缩1份', '热奶240'],
                note: '精简版',
                is_overridden: true,
                original: { ice: ['浓缩 1份', '牛乳 200ml', '冰块 满杯'], hot: ['浓缩 1份', '热牛乳 240ml'], note: '原备注' },
                updated_at: '2026-12-29T10:00:00+08:00',
              },
              {
                id: 'r2',
                name: '示范标准美式',
                cats: ['美式'],
                raw_cat: '美式',
                status: 'normal',
                ice: ['浓缩2份', '冰水220ml'],
                hot: ['浓缩2份', '热水240ml'],
                note: '',
                is_overridden: false,
                original: { ice: ['浓缩2份', '冰水220ml'], hot: ['浓缩2份', '热水240ml'], note: '' },
                updated_at: null,
              },
            ],
          }),
          saveRecipeOverride: async () => ({ categories: [], total: 0, overridden_count: 0, recipes: [] }),
          resetRecipeOverride: async () => ({ categories: [], total: 0, overridden_count: 0, recipes: [] }),
          pushStoreSync: async () => ({ version: '2026.12.29.100000', updated_at: '', recipe_count: 2, overridden_count: 1, size_bytes: 512, sync_sha256: 'a'.repeat(64), manifest_sha256: 'b'.repeat(64), preserved_nodes: ['app', 'voices'] }),
          saveLocalSync: async () => ({ saved: true, output_name: 'store_sync.json', recipe_count: 2, overridden_count: 1 }),
          verifyCloudReadonly: async () => ({ ok: true, version: '2026.12.29.100000', updated_at: '', recipe_count: 2, emergency_count: 0, ops_count: 1, size_bytes: 512, sha256_prefix: 'abcdef123456', has_app_node: true, has_voices_node: true }),
          listVoicePacks: async () => ({
            version: '2026.12.30.120000',
            updated_at: '2026-12-30T12:00:00+08:00',
            ffmpeg_available: true,
            packs: [
              {
                id: 'demo_pack',
                name: '示范清爽女声',
                desc: '干脆利落，标准吧台播报',
                version: '2026.12.30.120000',
                zipObjectKey: 'voices/demo_pack.zip',
                sha256: 'e'.repeat(64),
                sizeBytes: 428000,
                fileCount: 14,
                updatedAt: '2026-12-30T12:00:00+08:00',
              },
            ],
          }),
          uploadVoicePack: async () => ({
            pack: { id: 'male', name: '沉稳男声', desc: '', version: '2026.12.30.120100', zipObjectKey: 'voices/male.zip', sha256: 'f'.repeat(64), sizeBytes: 410000, fileCount: 14, updatedAt: '' },
            version: '2026.12.30.120100',
            updated_at: '',
            packs: [],
            normalized: true,
            ffmpeg_available: true,
            preserved_nodes: ['app', 'sync'],
          }),
          deleteVoicePack: async (id) => ({
            deleted_id: id,
            version: '2026.12.30.120200',
            updated_at: '',
            packs: [],
            ffmpeg_available: true,
            preserved_nodes: ['app', 'sync'],
          }),
        },
      }
    })

    await page.goto(pathToFileURL(path.resolve('dist/index.html')).href)
    await page.locator('.splash').waitFor({ state: 'detached' })

    // 1) Plan A Onboarding (5 viewports)
    await page.locator('.onbSplit').waitFor()
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp[0], height: vp[1] })
      await checkInvariants(page, 'Onboarding', vp)
    }
    await checkPrimaryReachable(page, 'form button.primary', 'Onboarding')
    await page.getByPlaceholder('例如：星河示范店').fill('星河示范店')
    await page.getByPlaceholder('留空则下次免密直接进入').fill('mock-password-123')
    await page.getByText('完成并进入').click()

    // 2) Minimalist Unlock screen (5 viewports + 260px lock crown + real status pills + wrong-pass shake + unlock)
    await page.locator('.unlockShell').waitFor()
    await page.locator('.crownPulseCore[data-variant="lock"]').waitFor()
    await page.locator('.unlockFoot').getByText('纯本地就绪').waitFor()
    await page.locator('.unlockFoot').getByText('Edge 9222 在线').waitFor()
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp[0], height: vp[1] })
      await checkInvariants(page, 'Unlock', vp)
    }
    await checkPrimaryReachable(page, 'form button.primary', 'Unlock')
    await page.getByPlaceholder('输入本机解锁口令').fill('wrong-pass')
    await page.getByText('解锁', { exact: true }).click()
    await page.locator('.unlockError').waitFor()
    await page.getByPlaceholder('输入本机解锁口令').fill('mock-password-123')
    await page.getByText('解锁', { exact: true }).click()
    await page.locator('.ovWrap').waitFor()
    await page.locator('.ovCard.interrupted').waitFor()

    const navChecks = [
      { nav: '总控台', ready: '.ovWrap', cta: '.ovCard.interrupted .ovCardBodyBtn' },
      { nav: '每日盘点', ready: '.leapPanel', cta: '.leapBtn.apply' },
      { nav: '审单与趋势', ready: '.reviewPage', cta: '.reviewCards button' },
      { nav: '损耗与停售', ready: '.lossWorkspace', cta: '.lossHeadBar button.primary' },
      { nav: '排班计算', ready: '.planner', cta: '.baseline button' },
      { nav: '运营与配方', ready: '.oarShell', cta: '.oarSeg button' },
      { nav: '单屏机控制台', ready: '.miniPage', cta: '.miniPushBar button.primary' },
      { nav: '系统设置', ready: '.profileCard', cta: '.settingsSticky button.primary' },
    ]
    for (const item of navChecks) {
      await page.locator('aside').getByText(item.nav, { exact: true }).click()
      await page.locator(item.ready).waitFor()
      if (item.nav === '总控台') {
        assert.equal(await page.locator('aside .navBadge').count(), 0, 'sidebar must not render global red badge')
        await page.locator('.crownPulseCore[data-variant="dashboard"] .crownPlate [data-progress]').waitFor()
        assert.match(await page.locator('.ovEnvBar').innerText(), /今日任务/)
        assert.match(await page.locator('.ovEnvBar').innerText(), /纯本地 SQLite 就绪/)
        // Click dashboard crown to trigger ripple & idle switch cleanly
        await page.locator('.crownPulseCore[data-variant="dashboard"]').click()
        // Toggle manual mark on 排班计算 card and verify counter updates, then restore auto
        await page.getByLabel('标记排班计算今日已完成').click()
        await page.locator('.ovCounter strong').getByText('3').waitFor()
        await page.getByLabel('排班计算更多操作').click()
        await page.locator('.ovCardMenu').getByText('今日忽略', { exact: true }).click()
        await page.locator('.ovCard.ignored').waitFor()
        await page.getByLabel('排班计算更多操作').click()
        await page.locator('.ovCardMenu').getByText('恢复自动检测', { exact: true }).click()
        await page.locator('.ovCounter strong').getByText('2').waitFor()
      }
      if (item.nav === '审单与趋势') {
        assert.equal(await page.locator('aside .navBadge').count(), 0, 'sidebar must not render global red badge')
        assert.equal(await page.locator('.rvProgressFill').evaluate((el) => el.style.width), '100%')
        assert.match(await page.locator('.rvCmdCard.bakery').innerText(), /超上限/)
        assert.match(await page.locator('.rvListRows').innerText(), />999%/)
        await page.locator('.rvListRows .rvRow').nth(1).click()
        assert.match(await page.locator('.rvInspector h2').innerText(), /示例乳基A/)
        assert.match(await page.locator('.rvInspFoot').innerText(), /解冻\/冷藏/)
        await page.locator('.rvConfigTrigger').click()
        await page.locator('.rvConfigPanel').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '审单与趋势(参数抽屉)', vp)
        }
        await page.locator('.rvConfigTrigger').click()
        await page.locator('.rvCadence').getByText('周对比', { exact: true }).click()
        assert.match(await page.locator('.rvListRows').innerText(), /定期盘点/)
        await page.locator('.rvCadence').getByText('近5工作日', { exact: true }).click()
        await page.locator('.reviewFilters').getByRole('tab', { name: /压仓/ }).click()
        assert.match(await page.locator('.rvListRows').innerText(), /示例原料D/)
        await page.locator('.reviewFilters').getByRole('tab', { name: /报损/ }).click()
        assert.match(await page.locator('.rvListRows').innerText(), /示例果浆C/)
        await page.locator('.reviewFilters').getByRole('tab', { name: /全店/ }).click()
        await page.locator('.reviewCategoryPills').waitFor()
        await page.locator('.reviewFilters').getByRole('tab', { name: /异动/ }).click()
        await page.locator('.rvCmdCard.bakery').click()
        await page.locator('.rvDrawer').waitFor()
        assert.match(await page.locator('.rvDrawerBody').innerText(), /107%/)
        await page.locator('.reviewDrawerTabs').getByRole('tab', { name: /短配复查/ }).click()
        assert.match(await page.locator('.rvDrawerBody').innerText(), /示例耗材E/)
        await page.locator('.rvDrawerClose').click()
      }
      if (item.nav==='每日盘点') {
        // Single 14-day strip invariant
        assert.equal(await page.locator('.ivDayGrid').count(), 1)
        assert.equal(await page.locator('.leapPanel .cpLedger').count(), 0)
        await page.locator('.leapBtn.dry').click()
        const panel=page.locator('.leapWash')
        await panel.waitFor({timeout:5000})
        assert.equal(await panel.locator('b').innerText(),'2个')
        assert.match(await panel.innerText(),/2袋 \+ 7个/)
        assert.equal(await page.locator('.leapConflictCard').count(),0)
      }
      if (item.nav==='损耗与停售') {
        // Single 14-day strip, zero .py script name, zero visible 99 snapshot in default collapsed view
        assert.equal(await page.locator('.lossDayStrip').count(), 1)
        assert.equal(await page.locator('.lossLegacyBody').count(), 0)
        assert.equal(await page.locator('.lossLogBody').count(), 0)
        const lossText = await page.locator('.lossWorkspace').innerText()
        assert.doesNotMatch(lossText, /\.py\b/i, 'Loss UI must not expose .py script names')
        assert.doesNotMatch(lossText, /99_看板快照/, '99 snapshot must stay hidden in main Loss workspace')
        assert.match(lossText, /01 停售明细/)
        assert.match(lossText, /04 审单联动/)
        // Expand optional legacy cloud fold and verify compatibility panel still renders cleanly
        await page.locator('.lossLegacyToggle').click()
        await page.locator('.lossRefresh').click()
        const panel=page.locator('.lossPanelCard')
        await panel.getByText('零停售',{exact:true}).waitFor()
        await panel.getByText('待入账',{exact:true}).waitFor()
        await panel.getByText('待刷新',{exact:true}).waitFor()
        assert.match(await panel.innerText(),/台账可读，尚无 2026-12-24/)
        assert.doesNotMatch(await panel.innerText(),/检查 Google 授权/)
        await page.locator('.lossLegacyToggle').click()
      }
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp[0], height: vp[1] })
        await checkInvariants(page, item.nav, vp)
      }
      if (item.nav === '运营与配方') {
        await page.locator('.oarThreeCol').waitFor()
        await page.locator('.oarIssueList').getByText('2026-12-24').waitFor()
        // Toggle embedded capture & calendar tool drawer and check invariants
        await page.getByText('采集本期 / 日历导出', { exact: true }).click()
        await page.locator('.oarToolDrawer .ops').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '运营与配方(采集与日历展开)', vp)
        }
        await page.getByText('收起采集与日历工具', { exact: true }).click()
        // Switch to Tab 2: 在售配方与效期, verify matrix, custom status dropdown, and editor modal
        await page.locator('.oarSeg').getByRole('tab', { name: '在售配方与效期' }).click()
        await page.locator('.rcpTable').getByText('示范生椰拿铁').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '运营与配方(在售配方与效期)', vp)
        }
        await page.locator('.rcpDropdownBtn').click()
        await page.locator('.rcpDropdownMenu').getByRole('option', { name: '一刀切' }).click()
        await page.locator('.rcpTable').getByText('示范茉莉轻乳茶').waitFor()
        await page.locator('.rcpDropdownBtn').click()
        await page.locator('.rcpDropdownMenu').getByRole('option', { name: '全部状态' }).click()
        await page.getByText('新增配方', { exact: true }).click()
        await page.locator('.rcpModalCard').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '运营与配方(新增配方弹窗)', vp)
        }
        await page.locator('.rcpModalCard').getByText('取消', { exact: true }).click()
        await page.getByText('导入 Excel (.xlsx)', { exact: true }).click()
        await page.locator('.rcpImportStats').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '运营与配方(Excel导入预览)', vp)
        }
        await page.locator('.rcpModalCard').getByText('取消', { exact: true }).click()
        await page.locator('.oarSeg').getByRole('tab', { name: '运营档案' }).click()
      }
      if (item.nav === '单屏机控制台') {
        await page.locator('.miniTable tbody tr').first().waitFor()
        // Verify unrevoked delete hard gate modal on frontend
        await page.getByLabel('勾选 示范在网店').check()
        await page.getByText('删除选中设备', { exact: true }).click()
        await page.locator('.miniDialog').getByText(/必须先执行下线后再删除/).waitFor()
        await page.locator('.miniDialog').getByText('我知道了', { exact: true }).click()
        // Verify compact rename modal opens with prefilled name and sync note
        await page.locator('.miniTable tbody tr').first().getByText('改名', { exact: true }).click()
        await page.locator('.miniDialog').getByText(/下次同步时自动更新店名/).waitFor()
        assert.equal(await page.locator('.miniDialog input').inputValue(), '示范在网店')
        await page.locator('.miniDialog').getByText('取消', { exact: true }).click()
        // Switch across tabs and check recipe inline table
        await page.locator('.miniTabs').getByRole('tab', { name: /在售配方/ }).click()
        await page.locator('.miniRecipeTable').getByText('已精简').waitFor()
        await page.locator('.miniTabs').getByRole('tab', { name: /快捷与红线/ }).click()
        await page.locator('.miniPresetGrid').waitFor()
        // Switch to Voice Packs tab and inspect 5 viewports + upload/delete dialogs
        await page.locator('.miniTabs').getByRole('tab', { name: /语音包管理/ }).click()
        await page.locator('.miniTable').getByText('示范清爽女声').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '单屏机控制台(语音包管理)', vp)
        }
        await page.getByText('上传新语音包', { exact: true }).click()
        await page.locator('.miniVoiceDialog').getByText(/自动响度归一化/).waitFor()
        await page.locator('.miniVoiceDialog').getByText('取消', { exact: true }).click()
        await page.locator('.miniTable tbody tr').first().getByText('删除', { exact: true }).click()
        await page.locator('.miniDialog').getByText(/v2\.1\.1/).waitFor()
        await page.locator('.miniDialog').getByText(/内置默认提示音/).waitFor()
        await page.locator('.miniDialog').getByText('取消', { exact: true }).click()
        await page.locator('.miniTabs').getByRole('tab', { name: /门店授权/ }).click()
      }
      if (item.nav === '排班计算') {
        await page.getByText('读取外部实排',{exact:true}).click()
        await page.locator('.quotaRow').first().waitFor()
        for(const vp of VIEWPORTS) {
          await page.setViewportSize({width:vp[0],height:vp[1]})
          await checkInvariants(page,'月额度核对',vp)
        }
        await page.getByText('实排发群图',{exact:true}).click()
        await page.waitForFunction(()=>window.preview)
        const bytes=Buffer.from(await page.evaluate(()=>window.preview))
        assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
        assert.equal(bytes.readUInt32BE(16),2464)
        await page.getByText('回填匹配额度并复核',{exact:true}).click()
        await page.locator('.quotaRow').first().getByText(/原填 170h/).waitFor()
        await page.locator('.policyCollapseToggle').click()
        await page.locator('.policyRow').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '排班计算(策略微调展开)', vp)
        }
        await page.getByText('门店规则', { exact: true }).click()
        await page.locator('.schRefModal').waitFor()
        // Regression guard: no stretched checkbox/switch > 48px and footer buttons stay on same horizontal row
        const modalCheck = await page.evaluate(() => {
          const modal = document.querySelector('.schRefModal')
          if (!modal) return { ok: false, reason: 'modal missing' }
          const switches = [...modal.querySelectorAll('input[type="checkbox"], button[role="switch"]')]
          for (const el of switches) {
            const w = el.getBoundingClientRect().width
            if (w > 48) return { ok: false, reason: `toggle/checkbox too wide: ${w}px` }
          }
          const footerBtns = [...modal.querySelectorAll('.schModalFooter > button')]
          if (footerBtns.length !== 2) return { ok: false, reason: `expected 2 footer buttons, got ${footerBtns.length}` }
          const r0 = footerBtns[0].getBoundingClientRect()
          const r1 = footerBtns[1].getBoundingClientRect()
          if (Math.abs(r0.top - r1.top) > 4) {
            return { ok: false, reason: `footer buttons stacked vertically: ${r0.top} vs ${r1.top}` }
          }
          return { ok: true }
        })
        assert.equal(modalCheck.ok, true, 'Schedule Rules modal guard: ' + modalCheck.reason)
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '排班计算(门店规则)', vp)
        }
        await page.locator('.schRefModal').getByText('取消', { exact: true }).click()
        await page.getByText('参考基线库', { exact: false }).first().click()
        await page.locator('.schRefCard').getByText('参考门店 A').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '排班计算(参考基线库)', vp)
        }
        await page.locator('.schRefModal').getByLabel('关闭').click()
      }
      if (item.nav === '系统设置') {
        // Verify legacy google_sheets profile displays one-click switch to local_only guidance banner & custom dialog
        await page.locator('.legacyLocalGuide').getByRole('button', { name: '切换为纯本地优先' }).click()
        await page.locator('.onbDialog').getByText('确认切换为纯本地优先').waitFor()
        await page.locator('.onbDialog').getByRole('button', { name: '取消' }).click()
        // Verify Layer 2 is collapsed by default, then expand and re-verify all 5 viewports
        assert.equal(await page.locator('.advBody').count(), 0)
        await page.locator('.advToggleBtn').click()
        await page.locator('.advBody').waitFor()
        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp[0], height: vp[1] })
          await checkInvariants(page, '系统设置(高级展开)', vp)
        }
      }
      await checkPrimaryReachable(page, item.cta, item.nav)
    }

    assert.deepEqual(runtimeErrors, [], 'Runtime errors: ' + JSON.stringify(runtimeErrors))
    console.log('Layout health PASSED · 9 views × 5 viewports + group PNG · zero overflow / overlap / <select> / errors')
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
