import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, shell, Tray } from 'electron'
import { dirname, join, relative, isAbsolute, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, realpathSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { Auth, seal, unseal, validate } from './auth'
import { ProfileStore } from './profiles'
import { ATrustMonitor } from './atrust'
import { CheckpointStore } from './checkpoints'
import { Runner, probe, probeBrowser, detectSystemBrowser, launchChrome, pageCount } from './runner'
import { EmbeddedBrowserManager } from './embeddedBrowser'
import { InventoryHost } from './inventory'
import { BackendHost, isOpsWeeklyDirComplete, summarizeStderr } from './backend'
import { MiniConsoleHost } from './miniConsole'
import { LocalDbRegistry, resolveProfileDbPath } from './localDb'
import { exportRecipesToXlsx, exportStoreDbToXlsx } from './xlsxExport'
import { commitRecipesImport, loadAndPreviewRecipesXlsx } from './xlsxImport'
import { exportBackupPackage, importBackupPackage } from './backupBundle'
import { readOpsArchivePage, scanAndSyncOpsArchive, summarizeOpsWithAi } from './opsArchive'
import { isMirrorDue, normalizeMirrorConfigPatch, runDriveMirrorBackup } from './driveMirror'
import { readReviewSnapshot } from './review'
import { computeReviewFromLocalDb } from './reviewEngine'
import { engine, scheduleBusy, disposeSchedule } from './schedule'
import { type Workspace, type Input, type Edit } from '../shared/schedule'
import {
  firstBrokenNode,
  localDay,
  mmdd,
  yesterdayText,
  type OverviewAutoStatus,
  type OverviewTask,
  type OverviewTaskKey,
  type TaskType,
} from '../shared/checkpoints'
import type { DashboardManualMarkStatus, ReferenceBaselineInput } from '../shared/localDb'
import type { ReviewEngineConfig } from '../shared/review'
import defaults from '../config/defaults.json'
import type { CheckpointRun, Dashboard, OverviewSummary, Settings, StorageMode } from '../shared/types'

let tray: Tray
let win: BrowserWindow
let quitting = false
let backend: BackendHost | undefined
let miniHost: MiniConsoleHost | undefined
let localDbRegistry: LocalDbRegistry | undefined
let embeddedBrowser: EmbeddedBrowserManager | undefined
function show() {
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

async function boot() {
  nativeTheme.themeSource = 'light'
  const dir = app.getPath('userData')
  const profileStore = new ProfileStore(dir)
  const localDbs = new LocalDbRegistry(dir)
  localDbRegistry = localDbs
  const workspace = () => profileStore.readWorkspace()
  const root = app.isPackaged ? join(process.resourcesPath, 'engine') : join(__dirname, '../../engine')
  const auth = new Auth(dir)
  const checkpoints = new CheckpointStore(dir, (record) => {
    if (auth.gate().unlocked && !win.isDestroyed()) win.webContents.send('checkpoint:updated', record)
  })
  checkpoints.setNamespace(profileStore.active().id)
  let settings = profileStore.activeSettings()
  const entry = pathToFileURL(join(__dirname, '../../dist/index.html')).href
  const icon = join(__dirname, '../../assets/icon.ico')
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1140,
    minHeight: 740,
    backgroundColor: '#FFFFFF',
    icon,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  })
  Menu.setApplicationMenu(null)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.session.setPermissionRequestHandler((_wc, _p, callback) => callback(false))
  win.once('ready-to-show', show)
  win.on('minimize', () => win.hide())
  win.on('close', (e) => {
    if (!quitting && (runner.run.status === 'running' || inventory.busy)) {
      e.preventDefault()
      win.hide()
    } else if (!quitting && (backend?.busy || miniHost?.busy || scheduleBusy())) {
      const choice = dialog.showMessageBoxSync(win, {
        type:'warning', message:'后台任务尚未结束，退出会中止任务。已提交的云端操作无法撤销。',
        buttons:['最小化到托盘','中止并退出'], defaultId:0, cancelId:0,
      })
      if (choice !== 1) { e.preventDefault(); win.hide() }
      else { backend?.dispose(); miniHost?.dispose(); embeddedBrowser?.close(); disposeSchedule('窗口关闭，已中止后台排班任务'); localDbRegistry?.closeAll() }
    }
  })
  tray = new Tray(icon)
  tray.setToolTip('Luck Hermes')
  tray.on('click', show)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 Luck Hermes', click: show },
      { label: '退出', click: () => app.quit() },
    ]),
  )
  const runner = new Runner(dir, (event) => {
    if (auth.gate().unlocked && !win.isDestroyed()) win.webContents.send('progress', event)
  }, probe, checkpoints, root)
  let lastGsheets: { checked: boolean; authenticated: boolean; maskedEmail: string | null } = {
    checked: false, authenticated: false, maskedEmail: null,
  }
  const resetGsheetsCache = () => {
    lastGsheets = { checked: false, authenticated: false, maskedEmail: null }
  }
  let profileEpoch = 0
  const atrust = new ATrustMonitor({
    intervalMs: 25000,
    failureThreshold: 2,
    isUnlocked: () => auth.gate().unlocked,
    onStatus: (status) => {
      if (!win.isDestroyed()) win.webContents.send('atrust:event', { status })
    },
    onDisconnect: (status) => {
      const pauseMsg = 'aTrust 已断开，已保留已完成节点断点'
      host.suspendForDisconnect(pauseMsg)
      mini.suspend(pauseMsg)
      embedded.close()
      disposeSchedule(pauseMsg)
      runner.abortForDisconnect(pauseMsg)
      inventory.suspend(pauseMsg)
      const reason = 'aTrust 已断开，重新登录工作台后解锁并从断点续跑'
      auth.lock(reason)
      if (!win.isDestroyed()) win.webContents.send('atrust:event', { status, locked: true, reason })
    },
  })
  const requireLogin = () => {
    if (!auth.gate().unlocked) throw Error('请先登录')
  }
  const publicIpc = new Set([
    'gate',
    'login',
    'onboarding:complete',
    'onboarding:pickLocalDataDir',
    'unlock:passcode',
    'atrust:status',
    'atrust:check',
    'localDb:status',
    'probe',
    'browser:probeInfo',
    'backup:importPackage',
  ])
  function handle<T extends unknown[]>(key: string, fn: (...args: T) => unknown) {
    ipcMain.handle(key, async (event, ...args) => {
      if (
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== entry
      )
        throw Error('禁止访问')
      if (!publicIpc.has(key)) requireLogin()
      try { return await fn(...(args as T)) }
      catch (e) { throw Error(summarizeStderr(e instanceof Error ? e.message : '操作失败')) }
    })
  }
  function confirmPrograms(checked: Settings) {
    const keys = ['scriptDir','python','chrome','antigravity','gsheetsBinPath'] as const
    const changes = keys.filter(k => checked[k] && settings[k] !== checked[k])
    if (changes.length && dialog.showMessageBoxSync(win, {
      type:'warning', title:'信任本机程序', message:'确认使用这些程序及脚本目录？',
      detail: changes.map(k => checked[k]).join('\n'), buttons:['取消','信任并保存'], defaultId:0, cancelId:0,
    }) !== 1) throw Error('未授权变更程序路径')
    requireLogin()
  }
  function save(data: Settings) {
    const checked = validate(data)
    confirmPrograms(checked)
    if (checked.gsheetsBinPath !== settings.gsheetsBinPath) resetGsheetsCache()
    return (settings = profileStore.saveActiveSettings(checked))
  }
  function outputDir(path: string) {
    const dest = realpathSync.native(path)
    for (const root of [defaults.scriptDir, settings.scriptDir]) {
      if (!root) continue
      const diff = relative(existsSync(root) ? realpathSync.native(root) : root, dest)
      if (!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep))
        throw Error('请勿写入业务目录')
    }
    return dest
  }
  const inventory = new InventoryHost(root, dir, win, () => settings, requireLogin)
  const mini = new MiniConsoleHost({
    root,
    userDir: dir,
    win,
    getSettings: () => settings,
    outputDir,
    requireLogin,
  })
  miniHost = mini
  const opsBaseDir = () => {
    const work = settings.dataWorkDir
    let location = dir
    if (work && existsSync(work)) {
      try { location = outputDir(work) } catch { /* business directories stay read-only */ }
    }
    const sub = join(location, 'ops_weekly')
    if (existsSync(sub) && realpathSync.native(sub) !== sub) throw Error('运营归档目录不可重定向')
    return location
  }
  const embedded = new EmbeddedBrowserManager()
  embeddedBrowser = embedded
  const host = new BackendHost({
    root,
    userDir: dir,
    checkpoints,
    getSettings: () => settings,
    getProfileId: () => profileStore.active().id,
    getAuditDir: () => profileStore.auditDir(),
    getStorageMode: () => profileStore.active().storageMode,
    getLocalDbPath: () => {
      const active = profileStore.active()
      return localDbs.get(active.id, active.settings, active.storageMode).dbPath
    },
    opsDirectory: opsBaseDir,
    onOpsProgress: event => {
      if (auth.gate().unlocked && !win.isDestroyed()) win.webContents.send('opsWeekly:progress', event)
    },
    onLeapProgress: (event) => {
      if (auth.gate().unlocked && !win.isDestroyed()) win.webContents.send('leapInventory:progress', event)
    },
    onAuthEvent: (event) => {
      if (auth.gate().unlocked && !win.isDestroyed()) win.webContents.send('gsheetsAuth:event', event)
    },
    openExternal: (url) => shell.openExternal(url),
  })
  backend = host
  const stopEngines = () => { atrust.stop(); host.dispose(); mini.dispose(); embedded.close(); disposeSchedule('引擎已关闭'); inventory.dispose() }
  win.once('closed', stopEngines)
  win.webContents.on('render-process-gone', () => { stopEngines(); app.quit() })
  app.once('before-quit', stopEngines)
  atrust.start()
  void atrust.checkNow()
  handle('atrust:status', () => atrust.latest())
  handle('atrust:check', () => atrust.checkNow())
  handle('checkpoint:ledger', (taskType: TaskType, days?: number) =>
    checkpoints.listRecent(taskType, typeof days === 'number' && Number.isInteger(days) ? days : 14),
  )
  handle('checkpoint:get', (taskType: TaskType, date: string) => checkpoints.get(taskType, date))
  handle('checkpoint:discard', (taskType: TaskType, date: string) => checkpoints.discard(taskType, date))
  handle('overview:summary', async (): Promise<OverviewSummary> => {
    const bizDate = yesterdayText()
    const todayDate = localDay()
    const nowSh = new Date(Date.now() + 8 * 3600000)
    const mondayShift = (nowSh.getUTCDay() + 6) % 7
    const mondayDate = new Date(nowSh)
    mondayDate.setUTCDate(mondayDate.getUTCDate() - mondayShift)
    const thisWeekMonday = mondayDate.toISOString().slice(0, 10)
    const nextMondayDate = new Date(mondayDate)
    nextMondayDate.setUTCDate(nextMondayDate.getUTCDate() + 7)
    const nextWeekMonday = nextMondayDate.toISOString().slice(0, 10)
    const thursdayDate = new Date(nowSh)
    thursdayDate.setUTCDate(thursdayDate.getUTCDate() - ((nowSh.getUTCDay() + 3) % 7))
    const thisThursday = thursdayDate.toISOString().slice(0, 10)

    const active = profileStore.active()
    const inv = checkpoints.get('daily_inventory', bizDate)
    const loss = checkpoints.get('loss_stopsale', bizDate)
    const ws = workspace()
    const thisWeekFinal = ws?.finals?.find((f) => f.week === thisWeekMonday)
    const nextWeekFinal = ws?.finals?.find((f) => f.week === nextWeekMonday)
    let opsDone = false
    try {
      opsDone = isOpsWeeklyDirComplete(opsBaseDir(), thisThursday)
    } catch { opsDone = false }

    let dbStats: ReturnType<import('./localDb').LocalStoreDb['getDashboardSummaryStats']> | null = null
    let manualMarks: Partial<Record<OverviewTaskKey, 'done' | 'ignored'>> = {}
    let recipeCounts = { total: 0, recentChanges: 0 }
    try {
      const db = localDbs.get(active.id, active.settings, active.storageMode)
      dbStats = db.getDashboardSummaryStats(bizDate)
      manualMarks = db.getDashboardManualMarks(todayDate)
      recipeCounts = db.getRecipeDashboardCounts()
    } catch {
      /* fail gracefully if localDb path temporarily unavailable */
    }

    const buildInvTask = (): OverviewTask => {
      if (inv && inv.status === 'running') {
        const node = inv.nodes.find((n) => n.state === 'running')
        return {
          key: 'daily_inventory',
          title: '每日盘点',
          status: 'running',
          autoStatus: 'running',
          date: bizDate,
          nodeLabel: node?.label,
          detail: node ? '进行中 · ' + node.label : '同步执行中',
          actionLabel: '查看进度',
        }
      }
      if (inv && inv.status === 'interrupted') {
        const node = firstBrokenNode(inv)
        const nodeLabel = node ? node.label : '断点'
        return {
          key: 'daily_inventory',
          title: '每日盘点',
          status: 'interrupted',
          autoStatus: 'interrupted',
          date: bizDate,
          nodeLabel,
          detail: inv.error || ('中断于 ' + nodeLabel),
          actionLabel: '继续同步',
        }
      }
      const synced = inv?.status === 'completed' || Boolean(dbStats?.inventorySynced)
      const skipped = Boolean(dbStats?.inventorySkipped)
      const missingDays = dbStats?.inventoryMissingDays ?? 0
      if (synced || skipped) {
        return {
          key: 'daily_inventory',
          title: '每日盘点',
          status: 'completed',
          autoStatus: 'completed',
          date: bizDate,
          detail: skipped
            ? `昨日 ${mmdd(bizDate)} 无单据已跳过`
            : missingDays > 0
              ? `昨日 ${mmdd(bizDate)} 已入库 · 近14天缺 ${missingDays} 天`
              : `昨日 ${mmdd(bizDate)} 已入库`,
          actionLabel: missingDays > 0 ? '补齐缺口' : '查看盘点',
        }
      }
      return {
        key: 'daily_inventory',
        title: '每日盘点',
        status: 'pending',
        autoStatus: 'pending',
        date: bizDate,
        detail: missingDays > 1
          ? `昨日 ${mmdd(bizDate)} 待补齐 · 近14天缺 ${missingDays} 天`
          : `昨日 ${mmdd(bizDate)} 待补齐`,
        actionLabel: '前往同步',
      }
    }

    const buildLossTask = (): OverviewTask => {
      if (loss && loss.status === 'running') {
        const node = loss.nodes.find((n) => n.state === 'running')
        return {
          key: 'loss_stopsale',
          title: '损耗与停售',
          status: 'running',
          autoStatus: 'running',
          date: bizDate,
          nodeLabel: node?.label,
          detail: node ? '进行中 · ' + node.label : '同步执行中',
          actionLabel: '查看进度',
        }
      }
      if (loss && loss.status === 'interrupted') {
        const node = firstBrokenNode(loss)
        const nodeLabel = node ? node.label : '断点'
        return {
          key: 'loss_stopsale',
          title: '损耗与停售',
          status: 'interrupted',
          autoStatus: 'interrupted',
          date: bizDate,
          nodeLabel,
          detail: loss.error || ('中断于 ' + nodeLabel),
          actionLabel: '断点续传',
        }
      }
      const synced = loss?.status === 'completed' || Boolean(dbStats?.lossSynced)
      const skipped = Boolean(dbStats?.lossSkipped)
      const attrCount = dbStats?.lossAttributionCount ?? 0
      const stopCount = dbStats?.stopsaleEventCount ?? 0
      if (synced || skipped) {
        return {
          key: 'loss_stopsale',
          title: '损耗与停售',
          status: 'completed',
          autoStatus: 'completed',
          date: bizDate,
          detail: skipped
            ? `昨日 ${mmdd(bizDate)} 未出账已跳过`
            : attrCount > 0 || stopCount > 0
              ? `已核对 · ${attrCount} 项报损 · ${stopCount} 项停售`
              : `昨日 ${mmdd(bizDate)} 已核对入库`,
          actionLabel: '查看账本',
        }
      }
      return {
        key: 'loss_stopsale',
        title: '损耗与停售',
        status: 'pending',
        autoStatus: 'pending',
        date: bizDate,
        detail: `昨日 ${mmdd(bizDate)} 损耗与停售待核对`,
        actionLabel: '去核对',
      }
    }

    const scheduleAutoDone = Boolean(nextWeekFinal || thisWeekFinal)
    const scheduleDetail = nextWeekFinal
      ? `下周排班已定稿 · 7 天已覆盖`
      : thisWeekFinal
        ? `本周已定稿 · 下周待排班`
        : `目标周 ${mmdd(thisWeekMonday)} 待排班`

    const rawTasks: OverviewTask[] = [
      buildInvTask(),
      buildLossTask(),
      {
        key: 'weekly_schedule',
        title: '排班计算',
        status: scheduleAutoDone ? 'completed' : 'pending',
        autoStatus: scheduleAutoDone ? 'completed' : 'pending',
        date: nextWeekFinal ? nextWeekMonday : thisWeekMonday,
        detail: scheduleDetail,
        actionLabel: scheduleAutoDone ? '查看班表' : '去排班',
      },
      {
        key: 'thursday_ops',
        title: '运营与配方',
        status: opsDone ? 'completed' : 'pending',
        autoStatus: opsDone ? 'completed' : 'pending',
        date: thisThursday,
        detail: opsDone
          ? `${mmdd(thisThursday)} 档案已归档${recipeCounts.recentChanges > 0 ? ` · 配方变动 ${recipeCounts.recentChanges} 项` : recipeCounts.total > 0 ? ` · 配方 ${recipeCounts.total} 项` : ''}`
          : `${mmdd(thisThursday)} 当期运营待采集${recipeCounts.recentChanges > 0 ? ` · 配方变动 ${recipeCounts.recentChanges} 项` : ''}`,
        actionLabel: opsDone ? '查看档案' : '去采集',
      },
    ]

    const tasks: OverviewTask[] = rawTasks.map((t) => {
      const mark = manualMarks[t.key] ?? null
      const autoStatus: OverviewAutoStatus = t.autoStatus ?? (t.status === 'ignored' ? 'pending' : t.status)
      if (mark === 'done') {
        return { ...t, autoStatus, manualMark: 'done', status: 'completed' }
      }
      if (mark === 'ignored') {
        return { ...t, autoStatus, manualMark: 'ignored', status: 'ignored' }
      }
      return { ...t, autoStatus, manualMark: null }
    })

    const probeInfo = await probeBrowser()
    const browserLabel =
      settings.browserMode === 'embedded'
        ? embedded.status(active.id).open
          ? '内置窗口在线'
          : '内置窗口就绪'
        : probeInfo.label

    return {
      atrust: atrust.latest(),
      chrome: probeInfo.online,
      gsheets: { ...lastGsheets },
      businessDate: bizDate,
      today: todayDate,
      lastSyncAt: dbStats?.lastSyncAt ?? null,
      storageMode: active.storageMode,
      browserLabel,
      tasks,
    }
  })
  handle(
    'dashboard:setManualMark',
    (day: string, moduleKey: OverviewTaskKey, status: DashboardManualMarkStatus) => {
      const active = profileStore.active()
      const db = localDbs.get(active.id, active.settings, active.storageMode)
      db.setDashboardManualMark(day, moduleKey, status)
    },
  )
  handle('opsWeekly:collect', (input: unknown) => host.opsWeeklyCollect(input))
  handle('opsWeekly:inspect', (date: string) => host.opsWeeklyInspect(date))
  handle('opsWeekly:archive', (date: string) => host.opsWeeklyArchive(date))
  handle('opsWeekly:cancel', () => host.opsWeeklyCancel())
  handle('opsWeekly:openDir', async (date: string) => {
    const folder = host.opsFolder(date)
    if (!statSync(folder).isDirectory() || realpathSync.native(folder) !== folder || await shell.openPath(folder))
      throw Error('无法打开本期目录')
  })
  handle('opsArchive:list', (query?: string) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    return scanAndSyncOpsArchive(opsBaseDir(), db, typeof query === 'string' ? query : '')
  })
  handle('opsArchive:readPage', (issueDate: string, pageIndex: number) =>
    readOpsArchivePage(opsBaseDir(), issueDate, pageIndex),
  )
  handle('opsArchive:saveSummary', (issueDate: string, summaryText: string) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const saved = db.saveOpsArchiveSummary(issueDate, summaryText)
    return { ...saved, pageImages: [], hasPageMap: false }
  })
  handle('opsArchive:aiDigest', (issueDate: string) =>
    summarizeOpsWithAi(opsBaseDir(), issueDate, settings),
  )
  handle('recipes:list', () => {
    const active = profileStore.active()
    return localDbs.get(active.id, active.settings, active.storageMode).listRecipes()
  })
  handle('recipes:upsert', (input: import('../shared/localDb').RecipeUpsertInput) => {
    const active = profileStore.active()
    return localDbs.get(active.id, active.settings, active.storageMode).upsertRecipe(input)
  })
  handle('recipes:delete', (id: number) => {
    const active = profileStore.active()
    return { deleted: localDbs.get(active.id, active.settings, active.storageMode).deleteRecipe(id) }
  })
  handle('recipes:exportXlsx', async () => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const stamp = new Date().toISOString().slice(0, 10)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出在售配方与效期 Excel',
      defaultPath: join(app.getPath('desktop'), `Luck-Hermes-配方速查-${stamp}.xlsx`),
      filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
    })
    if (canceled || !filePath) return { saved: false }
    requireLogin()
    outputDir(dirname(filePath))
    return exportRecipesToXlsx(db, filePath)
  })
  const pendingRecipeImports = new Map<
    string,
    { profileId: string; records: import('../shared/localDb').RecipeUpsertInput[]; createdAt: number }
  >()
  handle('recipes:previewImportXlsx', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '选择配方 Excel (.xlsx) 文件',
      filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
      properties: ['openFile'],
    })
    if (canceled || !filePaths.length) return { cancelled: true as const }
    requireLogin()
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const { parsed, preview } = loadAndPreviewRecipesXlsx(filePaths[0], db)
    const now = Date.now()
    for (const [k, v] of pendingRecipeImports.entries()) {
      if (now - v.createdAt > 15 * 60 * 1000) pendingRecipeImports.delete(k)
    }
    const token = randomUUID()
    pendingRecipeImports.set(token, { profileId: active.id, records: parsed.records, createdAt: now })
    return { ...preview, token }
  })
  handle(
    'recipes:commitImportXlsx',
    (token: string, strategy: import('../shared/localDb').RecipeImportStrategy) => {
      if (typeof token !== 'string' || !token) throw Error('导入预览会话无效，请重新选择文件')
      const entry = pendingRecipeImports.get(token)
      if (!entry) throw Error('导入预览已过期，请重新选择文件')
      const active = profileStore.active()
      if (entry.profileId !== active.id) {
        pendingRecipeImports.delete(token)
        throw Error('门店档案已切换，请重新预览后再导入')
      }
      pendingRecipeImports.delete(token)
      const db = localDbs.get(active.id, active.settings, active.storageMode)
      return commitRecipesImport(db, entry.records, strategy)
    },
  )
  handle('recipes:pushToMini', async () => {
    if (!settings.showMiniConsole) {
      throw Error('请先在「系统设置 → 高级与云端扩展」开启专用展示终端开关')
    }
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const allRecipes = db.listRecipes()
    const { synced } = mini.syncFromLocalRecipes(allRecipes)
    return {
      synced,
      message: `已将 ${synced} 条在售配方（含冰/热配方与四色状态标签）同步至单屏机通道，可在「单屏机控制台」预览或一键推送上云`,
    }
  })
  const mirrorForbiddenRoots = () => {
    const roots = [dir, defaults.scriptDir, settings.scriptDir, settings.dataWorkDir]
    for (const prof of profileStore.state().profiles) {
      if (prof.settings.localDataDir) roots.push(prof.settings.localDataDir)
    }
    return roots.filter(Boolean)
  }
  const maybeRunDueDriveMirror = () => {
    try {
      const active = profileStore.active()
      const db = localDbs.get(active.id, active.settings, active.storageMode)
      const cfg = db.getDriveMirrorConfig()
      if (!cfg.targetDir || cfg.encrypted) return
      if (!isMirrorDue(cfg.frequency, cfg.lastBackupAt)) return
      void runDriveMirrorBackup({
        targetDir: cfg.targetDir,
        forbiddenRoots: mirrorForbiddenRoots(),
        userDir: dir,
        appVersion: app.getVersion(),
        profileStore,
        localDbs,
      })
    } catch {
      /* non-blocking background mirror check */
    }
  }
  handle('driveMirror:getConfig', () => {
    const active = profileStore.active()
    return localDbs.get(active.id, active.settings, active.storageMode).getDriveMirrorConfig()
  })
  handle(
    'driveMirror:saveConfig',
    (patch: Partial<Pick<import('../shared/localDb').DriveMirrorConfig, 'targetDir' | 'frequency' | 'encrypted'>>) => {
      const active = profileStore.active()
      const db = localDbs.get(active.id, active.settings, active.storageMode)
      const clean = normalizeMirrorConfigPatch(patch ?? {}, mirrorForbiddenRoots())
      return db.setDriveMirrorConfig(clean)
    },
  )
  handle('driveMirror:pickDir', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '选择 Google Drive 本地镜像目录',
      properties: ['openDirectory'],
    })
    if (canceled || !filePaths.length) return null
    requireLogin()
    const clean = normalizeMirrorConfigPatch({ targetDir: filePaths[0] }, mirrorForbiddenRoots())
    return clean.targetDir ?? null
  })
  handle('driveMirror:runNow', async (password?: string) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const cfg = db.getDriveMirrorConfig()
    if (!cfg.targetDir) throw Error('请先选择 Google Drive 镜像目标目录')
    return runDriveMirrorBackup({
      targetDir: cfg.targetDir,
      forbiddenRoots: mirrorForbiddenRoots(),
      userDir: dir,
      appVersion: app.getVersion(),
      profileStore,
      localDbs,
      password: typeof password === 'string' && password.trim() ? password.trim() : undefined,
    })
  })
  handle('opsCalendar:parse', (input: string) => host.opsCalendar('parse', input))
  handle('opsCalendar:exportIcs', (rows: unknown) => host.opsCalendar('export-ics', rows))
  handle('opsCalendar:syncGoogle', (rows: unknown, name: string) => host.opsCalendar('sync-google', rows, name))
  handle('opsCalendar:status', () => host.opsCalendar('calendar-status'))
  handle('review:read', () => {
    const active = profileStore.active()
    try {
      const db = localDbs.get(active.id, active.settings, active.storageMode)
      if (active.storageMode === 'local_only' || db.hasInventoryData()) {
        const computed = computeReviewFromLocalDb(db, active.settings)
        if (computed) {
          return { ok: true as const, source: 'local_sqlite' as const, snapshot: computed }
        }
        if (active.storageMode === 'local_only') {
          return {
            ok: false as const,
            code: 'missing' as const,
            message: '本地数据库暂无盘点流水，请先前往「每日盘点」执行同步。',
          }
        }
      }
    } catch (err) {
      if (active.storageMode === 'local_only') {
        return {
          ok: false as const,
          code: 'invalid' as const,
          message: err instanceof Error ? err.message : '本地审单计算异常',
        }
      }
    }
    return readReviewSnapshot(settings)
  })
  handle('review:getConfig', () => {
    const active = profileStore.active()
    return localDbs.get(active.id, active.settings, active.storageMode).getReviewConfig()
  })
  handle('review:saveConfig', (patch: Partial<ReviewEngineConfig>) => {
    const active = profileStore.active()
    return localDbs.get(active.id, active.settings, active.storageMode).setReviewConfig(patch ?? {})
  })
  handle('schedule:listReferenceBaselines', () => {
    const active = profileStore.active()
    return localDbs.get(active.id, active.settings, active.storageMode).listScheduleBaselines('reference')
  })
  handle('schedule:saveReferenceBaseline', (input: ReferenceBaselineInput) => {
    const active = profileStore.active()
    return localDbs
      .get(active.id, active.settings, active.storageMode)
      .saveScheduleBaseline({ scope: 'reference', ...input })
  })
  handle(
    'schedule:captureReferenceBaseline',
    async (action: 'open' | 'status' | 'close' = 'open', target: 'leap' | 'compass' = 'leap') => {
      if (action === 'status') return embedded.ephemeralStatus()
      if (action === 'close') return embedded.closeEphemeralReferenceWindow()
      return embedded.openEphemeralReferenceWindow(target, icon)
    },
  )
  handle('schedule:deleteReferenceBaseline', (id: number) => {
    const active = profileStore.active()
    return {
      deleted: localDbs
        .get(active.id, active.settings, active.storageMode)
        .deleteScheduleBaseline(id, 'reference'),
    }
  })
  handle('mini:getConfig', () => mini.getConfigStatus())
  handle('mini:saveConfig', (cfg: unknown) => mini.saveConfig(cfg))
  handle('mini:pickPath', (kind: import('../shared/miniConsole').MiniPickKind) => mini.pickPath(kind))
  handle('mini:importOpsConfig', (filePath: unknown) => mini.importOpsConfig(filePath))
  handle('mini:loadOpsConfig', () => mini.loadOpsConfig())
  handle('mini:saveOpsConfig', (cfg: unknown) => mini.saveOpsConfig(cfg))
  handle('mini:healthCheck', () => mini.healthCheck())
  handle('mini:listLicenses', () => mini.listLicenses())
  handle('mini:generateCdk', (input: unknown) => mini.generateCdk(input))
  handle('mini:revokeCode', (cdkHash: unknown) => mini.revokeCode(cdkHash))
  handle('mini:revokeDevice', (deviceId: unknown) => mini.revokeDevice(deviceId))
  handle('mini:restoreDevice', (deviceId: unknown) => mini.restoreDevice(deviceId))
  handle('mini:rename-device', (deviceId: unknown, storeName: unknown) => mini.renameDevice(deviceId, storeName))
  handle('mini:deleteDevices', (deviceIds: unknown) => mini.deleteDevices(deviceIds))
  handle('mini:loadRecipes', () => mini.loadRecipes())
  handle('mini:saveRecipeOverride', (name: unknown, patch: unknown) => mini.saveRecipeOverride(name, patch))
  handle('mini:resetRecipeOverride', (name: unknown) => mini.resetRecipeOverride(name))
  handle('mini:pushStoreSync', (opsConfig: unknown) => mini.pushStoreSync(opsConfig))
  handle('mini:saveLocalSync', (opsConfig: unknown) => mini.saveLocalSync(opsConfig))
  handle('mini:verifyCloudReadonly', () => mini.verifyCloudReadonly())
  handle('mini:list-voice-packs', () => mini.listVoicePacks())
  handle('mini:upload-voice-pack', (input: unknown) => mini.uploadVoicePack(input))
  handle('mini:delete-voice-pack', (packId: unknown) => mini.deleteVoicePack(packId))
  handle('inventory', inventory.send)
  handle('inventory-thumb', inventory.thumb)
  const buildGate = () => {
    const base = auth.gate()
    const active = profileStore.active()
    const defaultLocalDir = resolveProfileDbPath(dir, active.id, active.settings.localDataDir).dir
    return {
      ...base,
      storeName: active.settings.storeName || active.name || base.user,
      defaultLocalDir: base.unlocked || base.first ? defaultLocalDir : undefined,
    }
  }
  handle('gate', () => buildGate())
  handle('login', async (name: string, pass: string, remember: boolean) => {
    const at = await atrust.checkNow()
    if (!at.online) throw Error('门店环境准入未通过：未检测到 aTrust 在线，请先登录 aTrust 后重试')
    await auth.login(name, pass, remember)
    atrust.resetDisconnectNotice()
    maybeRunDueDriveMirror()
    return buildGate()
  })
  handle('onboarding:pickLocalDataDir', async () => {
    if (!auth.gate().first && !auth.gate().unlocked) throw Error('请先解锁后再选择目录')
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '选择门店本地数据目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (canceled || !filePaths.length) return null
    resolveProfileDbPath(dir, profileStore.active().id, filePaths[0])
    return filePaths[0]
  })
  handle('onboarding:complete', async (input: import('../shared/localDb').OnboardingInput) => {
    const isAdditional = Boolean(input?.isAdditionalStore)
    if (isAdditional) {
      requireLogin()
      if (inventory.busy || host.busy || runner.run.status === 'running' || scheduleBusy()) {
        throw Error('任务运行中，请稍后再新建门店')
      }
    } else {
      if (!auth.gate().first) throw Error('本机已完成初始化，请在系统设置中新建门店')
      const at = await atrust.checkNow()
      if (!at.online) throw Error('门店环境准入未通过：未检测到 aTrust 在线，请先登录 aTrust 后重试')
    }
    if (!input || typeof input !== 'object') throw Error('建店参数无效')
    let res: { profiles: import('../shared/types').ProfilesState; settings: Settings }
    if (isAdditional) {
      res = profileStore.create(input.storeName, 'local_only', {
        deliveryDays: input.deliveryDays,
        leadDays: input.leadDays,
        localDataDir: input.localDataDir,
      })
    } else {
      res = profileStore.initializeFirstStore({
        storeName: input.storeName,
        deliveryDays: input.deliveryDays,
        leadDays: input.leadDays,
        localDataDir: input.localDataDir,
      })
      await auth.completeOnboarding(input.storeName, input.passcode ?? '')
      atrust.resetDisconnectNotice()
    }
    settings = res.settings
    profileEpoch++
    resetGsheetsCache()
    checkpoints.setNamespace(res.profiles.activeProfileId)
    const active = profileStore.active()
    localDbs.get(active.id, active.settings, active.storageMode)
    return { gate: buildGate(), profiles: res.profiles, settings }
  })
  handle('unlock:passcode', async (passcode: string) => {
    const at = await atrust.checkNow()
    if (!at.online) throw Error('门店环境准入未通过：未检测到 aTrust 在线，请先登录 aTrust 后重试')
    await auth.unlockWithPasscode(passcode)
    atrust.resetDisconnectNotice()
    const active = profileStore.active()
    localDbs.get(active.id, active.settings, active.storageMode)
    maybeRunDueDriveMirror()
    return buildGate()
  })
  handle('passcode:set', (input: import('../shared/localDb').PasscodeUpdateInput) => {
    if (!input || typeof input !== 'object') throw Error('口令参数无效')
    return auth.setPasscode(input.currentPasscode, input.nextPasscode ?? '')
  })
  handle('localDb:status', () => {
    const active = profileStore.active()
    const unlocked = auth.gate().unlocked
    return localDbs.status(active.id, active.settings, active.storageMode, unlocked)
  })
  handle('localDb:previewTable', (table: string, limit?: number, offset?: number) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    return db.previewTable(table, limit, offset)
  })
  handle('localDb:exportXlsx', async () => {
    const active = profileStore.active()
    const safeStore = (active.settings.storeName || active.name || 'LuckHermes').replace(/[\\/:*?"<>|]/g, '_')
    const stamp = new Date().toISOString().slice(0, 10)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出标准 Excel 工作簿 (.xlsx)',
      defaultPath: join(app.getPath('desktop'), `${safeStore}-本地账本-${stamp}.xlsx`),
      filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }],
    })
    requireLogin()
    if (canceled || !filePath) return { saved: false }
    outputDir(dirname(filePath))
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    return exportStoreDbToXlsx(db, filePath)
  })
  handle('backup:exportPackage', async (options: import('../shared/localDb').BackupExportOptions) => {
    const stamp = new Date().toISOString().slice(0, 10)
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出全量迁移数据包 (.lhpkg)',
      defaultPath: join(app.getPath('desktop'), `Luck-Hermes-Backup-${stamp}.lhpkg`),
      filters: [{ name: 'Luck Hermes 数据包', extensions: ['lhpkg'] }],
    })
    requireLogin()
    if (canceled || !filePath) return { saved: false }
    outputDir(dirname(filePath))
    return exportBackupPackage({
      destPath: filePath,
      userDir: dir,
      appVersion: app.getVersion(),
      profileStore,
      localDbs,
      options,
    })
  })
  handle('backup:importPackage', async (options?: { password?: string; fromOnboarding?: boolean }) => {
    const fromOnboarding = Boolean(options?.fromOnboarding)
    if (fromOnboarding) {
      if (!auth.gate().first) throw Error('本机已完成初始化，请在系统设置中导入数据包')
      const at = await atrust.checkNow()
      if (!at.online) throw Error('门店环境准入未通过：未检测到 aTrust 在线，请先登录 aTrust 后重试')
    } else {
      requireLogin()
    }
    if (inventory.busy || host.busy || runner.run.status === 'running' || scheduleBusy()) {
      throw Error('任务运行中，请稍后再导入数据包')
    }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '选择全量迁移数据包 (.lhpkg)',
      properties: ['openFile'],
      filters: [{ name: 'Luck Hermes 数据包', extensions: ['lhpkg'] }],
    })
    if (canceled || !filePaths.length) return { imported: false }
    const result = await importBackupPackage({
      filePath: filePaths[0],
      password: options?.password,
      userDir: dir,
      profileStore,
      localDbs,
    })
    settings = profileStore.activeSettings()
    profileEpoch++
    resetGsheetsCache()
    checkpoints.setNamespace(profileStore.active().id)
    if (fromOnboarding) {
      const active = profileStore.active()
      await auth.completeOnboarding(active.settings.storeName || active.name || '默认门店', '')
      atrust.resetDisconnectNotice()
    }
    return result
  })
  handle('browser:probeInfo', async () => {
    const info = await probeBrowser()
    const detected = detectSystemBrowser(settings.chrome)
    const active = profileStore.active()
    const embStatus = embedded.status(active.id)
    const mode = settings.browserMode === 'embedded' ? 'embedded' : 'auto'
    if (mode === 'embedded') {
      return {
        ...info,
        online: embStatus.open || info.online,
        kind: embStatus.open ? 'embedded' : info.kind,
        label: embStatus.open ? '内置窗口就绪' : info.online ? info.label : '内置窗口未打开',
        detectedKind: detected?.kind ?? 'none',
        embeddedOpen: embStatus.open,
        browserMode: mode,
      }
    }
    return {
      ...info,
      detectedKind: detected?.kind ?? 'none',
      embeddedOpen: embStatus.open,
      browserMode: mode,
    }
  })
  handle('browser:openEmbedded', (target?: 'leap' | 'compass') => {
    const active = profileStore.active()
    const st = embedded.open(active.id, target === 'compass' ? 'compass' : 'leap', icon)
    return { open: st.open, partition: st.partition, currentHost: st.currentHost, target: st.target }
  })
  handle('browser:embeddedStatus', () => {
    const st = embedded.status(profileStore.active().id)
    return { open: st.open, partition: st.partition, currentHost: st.currentHost, target: st.target }
  })
  handle('browser:closeEmbedded', () => {
    embedded.close()
    return { open: false }
  })
  const expandDateList = (req: { dates?: string[]; startDate?: string; endDate?: string; date?: string }): string[] => {
    const set = new Set<string>()
    const valid = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'))
    if (Array.isArray(req.dates) && req.dates.length) {
      for (const d of req.dates) {
        if (typeof d !== 'string' || !valid(d.trim())) throw Error('日期列表格式非法')
        set.add(d.trim())
      }
    } else if (req.startDate && req.endDate) {
      if (!valid(req.startDate) || !valid(req.endDate)) throw Error('起止日期格式须为 YYYY-MM-DD')
      const start = new Date(req.startDate + 'T12:00:00Z')
      const end = new Date(req.endDate + 'T12:00:00Z')
      if (start.getTime() > end.getTime()) throw Error('开始日期不能晚于结束日期')
      const diff = Math.round((end.getTime() - start.getTime()) / 86400000) + 1
      if (diff > 31) throw Error('单次区间补齐最多支持 31 天')
      for (let i = 0; i < diff; i++) {
        set.add(new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10))
      }
    } else if (req.date) {
      if (!valid(req.date)) throw Error('业务日期格式非法')
      set.add(req.date)
    }
    const list = [...set].sort()
    if (!list.length || list.length > 31) throw Error('请指定 1–31 天的有效业务日期')
    return list
  }
  handle('inventory:detectGaps', (days?: number) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const ref = yesterdayText()
    const extra = new Set<string>()
    for (const entry of checkpoints.listRecent('daily_inventory', 31, ref)) {
      if (entry.status === 'completed') extra.add(entry.date)
    }
    return db.detectInventoryGaps(ref, days ?? 14, extra)
  })
  handle('inventory:syncRange', async (req: import('../shared/localDb').InventoryRangeRequest) => {
    if (!req || typeof req !== 'object') throw Error('区间补齐参数无效')
    const dates = expandDateList(req)
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const results: import('../shared/localDb').InventoryRangeDayOutcome[] = []
    let succeeded = 0
    let skipped = 0
    let failed = 0
    for (let i = 0; i < dates.length; i++) {
      const ds = dates[i]
      if (!win.isDestroyed()) {
        win.webContents.send('leapInventory:progress', {
          type: 'progress',
          percent: Math.round(((i + 0.1) / dates.length) * 100),
          step: `顺序补齐 ${i + 1} / ${dates.length} · ${ds}`,
          detail: '单线程串行执行',
        })
      }
      try {
        const res = await host.leapInventoryRun({
          mode: 'apply',
          date: ds,
          modules: req.modules,
        })
        if ((res as Record<string, unknown>).no_documents === true) {
          const reason = String((res as Record<string, unknown>).skipped_reason || '当日无盘点单据，已安全跳过')
          db.markDaySkipped(ds, 'daily_inventory', reason)
          skipped++
          results.push({ date: ds, status: 'skipped', rows: 0, reason })
        } else if (res.error) {
          failed++
          results.push({ date: ds, status: 'failed', rows: 0, reason: res.error })
        } else {
          const rowSum = Object.values(res.counts || {}).reduce<number>((acc, item) => {
            const r = item && typeof item === 'object' ? Number((item as { rows?: number }).rows || 0) : 0
            return acc + r
          }, 0)
          succeeded++
          results.push({ date: ds, status: 'succeeded', rows: rowSum })
        }
      } catch (err) {
        failed++
        results.push({
          date: ds,
          status: 'failed',
          rows: 0,
          reason: summarizeStderr(err instanceof Error ? err.message : '补齐失败'),
        })
      }
    }
    return { total: dates.length, succeeded, skipped, failed, results }
  })
  handle('loss:localStatus', (days?: number) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    return db.getLocalLossSummary(active.storageMode, yesterdayText(), days ?? 14)
  })
  handle('loss:syncLocal', async (req?: import('../shared/localDb').LocalLossSyncRequest) => {
    const active = profileStore.active()
    const db = localDbs.get(active.id, active.settings, active.storageMode)
    const dates = req && (req.date || req.dates?.length || (req.startDate && req.endDate))
      ? expandDateList(req)
      : [yesterdayText()]
    const res = await host.lossSyncLocal(db.dbPath, dates, req?.auditDir)
    for (const item of res.results) {
      if (item.status === 'succeeded') checkpoints.complete('loss_stopsale', item.date)
    }
    return res
  })
  handle('lock', () => { host.gsheetsAuthLoginCancel(); embedded.close(); auth.lock(); return buildGate() })
  handle('snapshot', () => ({ settings, run: runner.run, lines: runner.lines }))
  handle('save', save)
  handle('profiles:list', () => profileStore.state())
  handle('profiles:create', (input: { name: string; storageMode?: StorageMode }) => {
    if (inventory.busy || host.busy || runner.run.status === 'running' || scheduleBusy())
      throw Error('任务运行中，请稍后再新建门店')
    const created = profileStore.create(input?.name, input?.storageMode)
    settings = created.settings
    profileEpoch++
    resetGsheetsCache()
    checkpoints.setNamespace(created.profiles.activeProfileId)
    return created
  })
  handle('profiles:switch', (profileId: string) => {
    if (inventory.busy || host.busy || runner.run.status === 'running' || scheduleBusy())
      throw Error('任务运行中，请稍后再切换门店')
    const switched = profileStore.switch(profileId)
    settings = switched.settings
    profileEpoch++
    embedded.close()
    resetGsheetsCache()
    checkpoints.setNamespace(switched.profiles.activeProfileId)
    return switched
  })
  handle('profiles:delete', (profileId: string) => {
    if (inventory.busy || host.busy || runner.run.status === 'running' || scheduleBusy())
      throw Error('任务运行中，请稍后再删除门店')
    const removed = profileStore.delete(profileId)
    settings = removed.settings
    profileEpoch++
    resetGsheetsCache()
    checkpoints.setNamespace(removed.profiles.activeProfileId)
    return removed
  })
  handle('profiles:setStorageMode', (profileId: string, storageMode: StorageMode) =>
    profileStore.setStorageMode(profileId, storageMode),
  )
  handle('sheetBootstrap:init', (spreadsheetId?: string) => host.sheetBootstrapInit(spreadsheetId))
  handle('probe', probe)
  handle('pages', pageCount)
  handle('workspace', () => workspace() ?? null)
  handle('persist', (value: Workspace) => profileStore.writeWorkspace(profileStore.active().id, value))
  const sendPull = (event: { source: 'leap' | 'compass'; percent: number; step: string }) => {
    if (auth.gate().unlocked && !win.isDestroyed()) win.webContents.send('pullProgress', event)
  }
  handle('leap', async (week?: 'prev' | 'current' | 'prev2', targetWeek?: string, actual = false) => {
    if (typeof actual !== 'boolean' || (actual && (week || !targetWeek))) throw Error('无效实排请求')
    if (week !== undefined && week !== 'prev' && week !== 'current' && week !== 'prev2')
      throw Error('无效的参考周')
    if (targetWeek !== undefined && (typeof targetWeek !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(targetWeek)))
      throw Error('无效的目标周')
    const epoch = profileEpoch
    const res = await engine(root, settings.python, 'leap', undefined, week, targetWeek, undefined, sendPull, actual)
    if (epoch !== profileEpoch) throw Error('门店档案已切换，已丢弃过期计算结果')
    return res
  })
  handle('compassLabor', async (month?: string) => {
    if (month !== undefined && (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)))
      throw Error('无效的月份')
    const epoch = profileEpoch
    const res = await engine(root, settings.python, 'compass', undefined, undefined, undefined, month, sendPull)
    if (epoch !== profileEpoch) throw Error('门店档案已切换，已丢弃过期计算结果')
    return res
  })
  handle('solve', async (input: Input, edit?: Edit) => {
    const epoch = profileEpoch
    const res = await engine(root, settings.python, edit ? 'validate' : 'solve', {
      ...(input.week ? { week: input.week } : {}),
      week_config: input.week_config,
      staff: input.staff,
      ...(edit ? { schedule: edit.schedule, title: edit.title } : {}),
    })
    if (epoch !== profileEpoch) throw Error('门店档案已切换，已丢弃过期计算结果')
    return res
  })
  handle('copyRoster', (text: string) => {
    if (typeof text !== 'string' || text.length > 64000) throw Error('排班文本无效')
    clipboard.writeText(text)
  })
  handle('clipboard:writeText', (text: string) => {
    if (typeof text !== 'string' || text.length > 512000) throw Error('复制文本无效')
    clipboard.writeText(text)
  })
  handle('snapshotPng', async (bytes: Uint8Array) => {
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length > 16000000 ||
      !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    )
      throw Error('快照格式错误')
    const { filePath } = await dialog.showSaveDialog(win, {
      defaultPath: join(app.getPath('desktop'), 'Hermes-' + Date.now() + '.png'),
      filters: [{ name: 'PNG', extensions: ['png'] }],
    })
    if (!filePath) return null
    requireLogin()
    outputDir(dirname(filePath))
    if (!filePath.toLowerCase().endsWith('.png') || existsSync(filePath))
      throw Error('请指定新 PNG 文件名')
    writeFileSync(filePath, bytes, { flag: 'wx' })
    return filePath
  })
  handle('chrome', () => launchChrome(settings, dir))
  handle('open', (key: Dashboard) => {
    if (!['overview', 'loss', 'orders'].includes(key)) throw Error('未知看板')
    const target = settings[key]?.trim()
    if (!target) throw Error('尚未配置该看板地址，请前往系统设置填写')
    return shell.openExternal(target)
  })
  handle('start', (options?: CheckpointRun & { date?: string }) => runner.start(settings, options))
  handle('diagnose', () => {
    const ctx = {
      storeName: settings.storeName,
      regionKeywords: settings.storeRegionKeywords,
      paths: [settings.scriptDir, settings.dataWorkDir, dir].filter(Boolean),
    }
    try {
      return runner.diagnose(outputDir(app.getPath('desktop')), ctx)
    } catch {
      return runner.diagnose(outputDir(app.getPath('temp')), ctx)
    }
  })
  handle('leapInventory:run', (request: unknown) => host.leapInventoryRun(request))
  handle('leapInventory:cancel', () => host.leapInventoryCancel())
  handle('lossStatus:check', (request?: unknown) => host.lossStatusCheck(request))
  handle('gsheetsAuth:status', async () => {
    const status = await host.gsheetsAuthStatus()
    lastGsheets = { checked: true, authenticated: status.authenticated, maskedEmail: status.masked_email }
    return status
  })
  handle('gsheetsAuth:copyLink', () => host.copyAuthLink(link => clipboard.writeText(link)))
  handle('gsheetsAuth:loginStart', () => host.gsheetsAuthLoginStart())
  handle('gsheetsAuth:loginSubmitCallback', (input: string) => host.gsheetsAuthLoginSubmitCallback(input))
  handle('gsheetsAuth:loginCancel', () => host.gsheetsAuthLoginCancel())
  handle('gsheetsAuth:testSheets', () => host.gsheetsAuthTestSheets())
  handle('vault', async (mode: string, pass: string) => {
    const filters = [{ name: 'Hermes Vault', extensions: ['enc'] }]
    if (mode === 'export') {
      const { filePath } = await dialog.showSaveDialog(win, {
        defaultPath: join(app.getPath('desktop'), 'hermes_vault.enc'),
        filters,
      })
      if (!filePath) return null
      const data = await seal({
        settings,
        tokens: {},
        workspace: workspace(),
        inventory: inventory.prefs,
        profiles: profileStore.state(),
        workspaces: profileStore.exportWorkspaces(),
      }, pass)
      requireLogin()
      outputDir(dirname(filePath))
      if (!filePath.toLowerCase().endsWith('.enc') || existsSync(filePath))
        throw Error('请输入新的 .enc 文件名')
      writeFileSync(filePath, data, { flag: 'wx' })
      return settings
    }
    if (mode !== 'import') throw Error('未知操作')
    const { filePaths } = await dialog.showOpenDialog(win, { filters, properties: ['openFile'] })
    if (!filePaths.length) return null
    if (statSync(filePaths[0]).size > 8 * 1024 * 1024) throw Error('配置包过大')
    const data = await unseal(readFileSync(filePaths[0]), pass)
    requireLogin()
    if (inventory.busy || host.busy || runner.run.status === 'running' || scheduleBusy())
      throw Error('任务运行中，请稍后再导入')
    if (data.profiles) {
      for (const entry of data.profiles.profiles) confirmPrograms(entry.settings)
      settings = profileStore.replaceAll(data.profiles)
      if (data.workspaces) {
        for (const [pid, ws] of Object.entries(data.workspaces)) {
          if (data.profiles.profiles.some((p) => p.id === pid)) profileStore.writeWorkspace(pid, ws)
        }
      }
      checkpoints.setNamespace(profileStore.active().id)
    } else {
      confirmPrograms(data.settings)
      if (data.workspace) profileStore.writeWorkspace(profileStore.active().id, data.workspace)
      settings = profileStore.saveActiveSettings(data.settings)
    }
    profileEpoch++
    resetGsheetsCache()
    if (data.inventory) inventory.configure(data.inventory)
    return settings
  })
  await win.loadURL(entry)
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (win) show()
  })
  app.on('before-quit', () => {
    quitting = true
    localDbRegistry?.closeAll()
  })
  app.on('window-all-closed', () => app.quit())
  app
    .whenReady()
    .then(boot)
    .catch((e) => {
      dialog.showErrorBox('Luck Hermes', summarizeStderr(String(e)))
      app.quit()
    })
}
