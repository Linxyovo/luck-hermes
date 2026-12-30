import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  Bridge,
  GsheetsAuthEvent,
  LeapProgressEvent,
  Line,
  Run,
} from '../shared/types'

const bridge: Bridge = {
  atrustStatus: () => ipcRenderer.invoke('atrust:status'),
  atrustCheck: () => ipcRenderer.invoke('atrust:check'),
  listenATrust(fn) {
    const receive = (_: unknown, event: import('../shared/types').ATrustEvent) => fn(event)
    ipcRenderer.on('atrust:event', receive)
    return () => { ipcRenderer.removeListener('atrust:event', receive) }
  },
  checkpointLedger: (taskType, days) => ipcRenderer.invoke('checkpoint:ledger', taskType, days),
  checkpointGet: (taskType, date) => ipcRenderer.invoke('checkpoint:get', taskType, date),
  checkpointDiscard: (taskType, date) => ipcRenderer.invoke('checkpoint:discard', taskType, date),
  listenCheckpoint(fn) {
    const receive = (_: unknown, record: import('../shared/checkpoints').CheckpointRecord) => fn(record)
    ipcRenderer.on('checkpoint:updated', receive)
    return () => { ipcRenderer.removeListener('checkpoint:updated', receive) }
  },
  overviewSummary: () => ipcRenderer.invoke('overview:summary'),
  dashboardSetManualMark: (day, moduleKey, status) =>
    ipcRenderer.invoke('dashboard:setManualMark', day, moduleKey, status),
  opsWeeklyCollect: input => ipcRenderer.invoke('opsWeekly:collect', input),
  opsWeeklyInspect: date => ipcRenderer.invoke('opsWeekly:inspect', date),
  opsWeeklyArchive: date => ipcRenderer.invoke('opsWeekly:archive', date),
  opsWeeklyCancel: () => ipcRenderer.invoke('opsWeekly:cancel'),
  opsWeeklyOpenDir: date => ipcRenderer.invoke('opsWeekly:openDir', date),
  opsArchiveList: (query) => ipcRenderer.invoke('opsArchive:list', query),
  opsArchiveReadPage: (issueDate, pageIndex) =>
    ipcRenderer.invoke('opsArchive:readPage', issueDate, pageIndex),
  opsArchiveSaveSummary: (issueDate, summaryText) =>
    ipcRenderer.invoke('opsArchive:saveSummary', issueDate, summaryText),
  opsArchiveAiDigest: (issueDate) => ipcRenderer.invoke('opsArchive:aiDigest', issueDate),
  recipesList: () => ipcRenderer.invoke('recipes:list'),
  recipesUpsert: (input) => ipcRenderer.invoke('recipes:upsert', input),
  recipesDelete: (id) => ipcRenderer.invoke('recipes:delete', id),
  recipesExportXlsx: () => ipcRenderer.invoke('recipes:exportXlsx'),
  recipesPreviewImportXlsx: () => ipcRenderer.invoke('recipes:previewImportXlsx'),
  recipesCommitImportXlsx: (token, strategy) =>
    ipcRenderer.invoke('recipes:commitImportXlsx', token, strategy),
  recipesPushToMini: () => ipcRenderer.invoke('recipes:pushToMini'),
  driveMirrorGetConfig: () => ipcRenderer.invoke('driveMirror:getConfig'),
  driveMirrorSaveConfig: (patch) => ipcRenderer.invoke('driveMirror:saveConfig', patch),
  driveMirrorPickDir: () => ipcRenderer.invoke('driveMirror:pickDir'),
  driveMirrorRunNow: (password) => ipcRenderer.invoke('driveMirror:runNow', password),
  listenOps(fn) {
    const receive = (_: unknown, event: import('../shared/types').OpsProgress) => fn(event)
    ipcRenderer.on('opsWeekly:progress', receive)
    return () => ipcRenderer.removeListener('opsWeekly:progress', receive)
  },
  opsCalendarParse: text => ipcRenderer.invoke('opsCalendar:parse', text),
  opsCalendarExportIcs: rows => ipcRenderer.invoke('opsCalendar:exportIcs', rows),
  opsCalendarSyncGoogle: (rows, name) => ipcRenderer.invoke('opsCalendar:syncGoogle', rows, name),
  opsCalendarStatus: () => ipcRenderer.invoke('opsCalendar:status'),
  reviewRead: () => ipcRenderer.invoke('review:read'),
  reviewGetConfig: () => ipcRenderer.invoke('review:getConfig'),
  reviewSaveConfig: (patch) => ipcRenderer.invoke('review:saveConfig', patch),
  scheduleListReferenceBaselines: () => ipcRenderer.invoke('schedule:listReferenceBaselines'),
  scheduleSaveReferenceBaseline: (input) => ipcRenderer.invoke('schedule:saveReferenceBaseline', input),
  scheduleCaptureReferenceBaseline: (action, target) =>
    ipcRenderer.invoke('schedule:captureReferenceBaseline', action, target),
  scheduleDeleteReferenceBaseline: (id) => ipcRenderer.invoke('schedule:deleteReferenceBaseline', id),
  gate: () => ipcRenderer.invoke('gate'),
  login: (user, pass, remember) => ipcRenderer.invoke('login', user, pass, remember),
  onboardingComplete: (input) => ipcRenderer.invoke('onboarding:complete', input),
  unlockPasscode: (passcode) => ipcRenderer.invoke('unlock:passcode', passcode),
  setPasscode: (input) => ipcRenderer.invoke('passcode:set', input),
  pickLocalDataDir: () => ipcRenderer.invoke('onboarding:pickLocalDataDir'),
  localDbStatus: () => ipcRenderer.invoke('localDb:status'),
  localDbPreviewTable: (table, limit, offset) => ipcRenderer.invoke('localDb:previewTable', table, limit, offset),
  localDbExportXlsx: () => ipcRenderer.invoke('localDb:exportXlsx'),
  backupExportPackage: (options) => ipcRenderer.invoke('backup:exportPackage', options),
  backupImportPackage: (options) => ipcRenderer.invoke('backup:importPackage', options),
  browserProbeInfo: () => ipcRenderer.invoke('browser:probeInfo'),
  browserOpenEmbedded: (target) => ipcRenderer.invoke('browser:openEmbedded', target),
  browserEmbeddedStatus: () => ipcRenderer.invoke('browser:embeddedStatus'),
  browserCloseEmbedded: () => ipcRenderer.invoke('browser:closeEmbedded'),
  inventoryDetectGaps: (days) => ipcRenderer.invoke('inventory:detectGaps', days),
  inventorySyncRange: (request) => ipcRenderer.invoke('inventory:syncRange', request),
  lossLocalStatus: (days) => ipcRenderer.invoke('loss:localStatus', days),
  lossSyncLocal: (request) => ipcRenderer.invoke('loss:syncLocal', request),
  lock: () => ipcRenderer.invoke('lock'),
  snapshot: () => ipcRenderer.invoke('snapshot'),
  save: (settings) => ipcRenderer.invoke('save', settings),
  profilesList: () => ipcRenderer.invoke('profiles:list'),
  profilesCreate: (input) => ipcRenderer.invoke('profiles:create', input),
  profilesSwitch: (profileId) => ipcRenderer.invoke('profiles:switch', profileId),
  profilesDelete: (profileId) => ipcRenderer.invoke('profiles:delete', profileId),
  profilesSetStorageMode: (profileId, storageMode) => ipcRenderer.invoke('profiles:setStorageMode', profileId, storageMode),
  sheetBootstrapInit: (spreadsheetId) => ipcRenderer.invoke('sheetBootstrap:init', spreadsheetId),
  vault: (mode, password) => ipcRenderer.invoke('vault', mode, password),
  probe: () => ipcRenderer.invoke('probe'),
  pages: () => ipcRenderer.invoke('pages'),
  workspace: () => ipcRenderer.invoke('workspace'),
  persist: (value) => ipcRenderer.invoke('persist', value),
  leap: (week, targetWeek, actual) => ipcRenderer.invoke('leap', week, targetWeek, actual),
  compassLabor: (month) => ipcRenderer.invoke('compassLabor', month),
  listenPull(fn) {
    const receive = (_: unknown, event: import('../shared/schedule').PullProgress) => fn(event)
    ipcRenderer.on('pullProgress', receive)
    return () => {
      ipcRenderer.removeListener('pullProgress', receive)
    }
  },
  solve: (input, edit) => ipcRenderer.invoke('solve', input, edit),
  copyRoster: (text) => ipcRenderer.invoke('copyRoster', text),
  clipboardWriteText: (text) => ipcRenderer.invoke('clipboard:writeText', text),
  snapshotPng: (bytes) => ipcRenderer.invoke('snapshotPng', bytes),
  chrome: () => ipcRenderer.invoke('chrome'),
  open: (key) => ipcRenderer.invoke('open', key),
  start: (options) => ipcRenderer.invoke('start', options),
  diagnose: () => ipcRenderer.invoke('diagnose'),
  listen(fn) {
    const receive = (_: unknown, event: Line | Run) => fn(event)
    ipcRenderer.on('progress', receive)
    return () => {
      ipcRenderer.removeListener('progress', receive)
    }
  },
  leapInventoryRun: (request) => ipcRenderer.invoke('leapInventory:run', request),
  leapInventoryCancel: () => ipcRenderer.invoke('leapInventory:cancel'),
  listenLeapProgress(fn) {
    const receive = (_: unknown, event: LeapProgressEvent) => fn(event)
    ipcRenderer.on('leapInventory:progress', receive)
    return () => {
      ipcRenderer.removeListener('leapInventory:progress', receive)
    }
  },
  lossStatusCheck: (request) => ipcRenderer.invoke('lossStatus:check', request),
  gsheetsAuthStatus: () => ipcRenderer.invoke('gsheetsAuth:status'),
  gsheetsAuthCopyLink: () => ipcRenderer.invoke('gsheetsAuth:copyLink'),
  gsheetsAuthLoginStart: () => ipcRenderer.invoke('gsheetsAuth:loginStart'),
  gsheetsAuthLoginSubmitCallback: (input) =>
    ipcRenderer.invoke('gsheetsAuth:loginSubmitCallback', input),
  gsheetsAuthLoginCancel: () => ipcRenderer.invoke('gsheetsAuth:loginCancel'),
  gsheetsAuthTestSheets: () => ipcRenderer.invoke('gsheetsAuth:testSheets'),
  listenGsheetsAuth(fn) {
    const receive = (_: unknown, event: GsheetsAuthEvent) => fn(event)
    ipcRenderer.on('gsheetsAuth:event', receive)
    return () => {
      ipcRenderer.removeListener('gsheetsAuth:event', receive)
    }
  },
  mini: {
    getConfig: () => ipcRenderer.invoke('mini:getConfig'),
    saveConfig: (config) => ipcRenderer.invoke('mini:saveConfig', config),
    pickPath: (kind) => ipcRenderer.invoke('mini:pickPath', kind),
    importOpsConfig: (filePath) => ipcRenderer.invoke('mini:importOpsConfig', filePath),
    loadOpsConfig: () => ipcRenderer.invoke('mini:loadOpsConfig'),
    saveOpsConfig: (config) => ipcRenderer.invoke('mini:saveOpsConfig', config),
    healthCheck: () => ipcRenderer.invoke('mini:healthCheck'),
    listLicenses: () => ipcRenderer.invoke('mini:listLicenses'),
    generateCdk: (input) => ipcRenderer.invoke('mini:generateCdk', input),
    revokeCode: (cdkHash) => ipcRenderer.invoke('mini:revokeCode', cdkHash),
    revokeDevice: (deviceId) => ipcRenderer.invoke('mini:revokeDevice', deviceId),
    restoreDevice: (deviceId) => ipcRenderer.invoke('mini:restoreDevice', deviceId),
    renameDevice: (deviceId, storeName) => ipcRenderer.invoke('mini:rename-device', deviceId, storeName),
    deleteDevices: (deviceIds) => ipcRenderer.invoke('mini:deleteDevices', deviceIds),
    loadRecipes: () => ipcRenderer.invoke('mini:loadRecipes'),
    saveRecipeOverride: (name, patch) => ipcRenderer.invoke('mini:saveRecipeOverride', name, patch),
    resetRecipeOverride: (name) => ipcRenderer.invoke('mini:resetRecipeOverride', name),
    pushStoreSync: (opsConfig) => ipcRenderer.invoke('mini:pushStoreSync', opsConfig),
    saveLocalSync: (opsConfig) => ipcRenderer.invoke('mini:saveLocalSync', opsConfig),
    verifyCloudReadonly: () => ipcRenderer.invoke('mini:verifyCloudReadonly'),
    listVoicePacks: () => ipcRenderer.invoke('mini:list-voice-packs'),
    uploadVoicePack: (input) => ipcRenderer.invoke('mini:upload-voice-pack', input),
    deleteVoicePack: (packId) => ipcRenderer.invoke('mini:delete-voice-pack', packId),
  },
}
contextBridge.exposeInMainWorld('hermes', bridge)

const inventory: import('../shared/inventory').InventoryBridge = {
  send: (command, data) => {
    if (String(command) === 'drop') throw Error('请直接拖入图片')
    return ipcRenderer.invoke('inventory', String(command), data)
  },
  drop: (files) => ipcRenderer.invoke('inventory', 'drop', files.map(file => webUtils.getPathForFile(file))),
  thumb: (id) => ipcRenderer.invoke('inventory-thumb', id),
  listen(fn) {
    const receive = (_: unknown, value: import('../shared/inventory').Board) => fn(value)
    ipcRenderer.on('inventory-state', receive)
    return () => ipcRenderer.removeListener('inventory-state', receive)
  },
}
contextBridge.exposeInMainWorld('inventory', inventory)
