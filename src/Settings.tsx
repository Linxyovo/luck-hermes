import { useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  Cloud,
  Copy,
  Cpu,
  Database,
  Download,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FolderCog,
  FolderOpen,
  Globe2,
  HardDrive,
  KeyRound,
  Link2,
  LoaderCircle,
  LockKeyhole,
  MonitorSmartphone,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Stethoscope,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import type {
  CalendarAuthReasonCode,
  CalendarState,
  GsheetsAuthStatus,
  GsheetsTestResult,
  ProfilesState,
  Settings as Config,
  StorageMode,
} from '../shared/types'
import {
  formatDeliverySummary,
  legacyCycleFromDeliveryDays,
  normalizeLeadDays,
  resolveDeliveryDays,
  WEEKDAY_LABELS,
} from '../shared/delivery'
import type { DriveMirrorConfig, DriveMirrorFrequency, LocalDbStatus } from '../shared/localDb'
import { sheetKeys, sheetInput } from '../shared/profile'
import { api, message } from './api'
import { OnboardingSetup } from './components/OnboardingSetup'
import { MiniConsoleSettings } from './components/MiniConsoleSettings'
import './settings.css'

const legacyPaths = {
  scriptDir: '外部业务脚本目录',
  python: 'Python 路径',
  antigravity: '反重力 .exe 路径',
}
const links = { overview: '门店总看板', loss: '损耗停售看板', orders: '订货沙盘' }

export function Settings({
  config,
  change,
  notify,
  profiles,
  onProfilesChange,
  hasPasscode = false,
  onPasscodeChange,
  chromeOnline,
}: {
  config: Config
  change: (s: Config) => void
  notify: (s: string, error?: boolean) => void
  profiles?: ProfilesState
  onProfilesChange?: (next: ProfilesState, settings: Config) => void
  hasPasscode?: boolean
  onPasscodeChange?: (has: boolean) => void
  chromeOnline?: boolean
}) {
  const [draft, set] = useState(config)
  useEffect(() => {
    set(config)
  }, [config])

  const activeDays = resolveDeliveryDays(draft)
  const activeLead = normalizeLeadDays(draft.leadDays)
  const origDays = resolveDeliveryDays(config)
  const daysChanged = activeDays.join(',') !== origDays.join(',')
  const dirty =
    daysChanged ||
    activeLead !== normalizeLeadDays(config.leadDays) ||
    (config.localDataDir ?? '') !== (draft.localDataDir ?? '') ||
    Boolean(config.showMiniConsole) !== Boolean(draft.showMiniConsole) ||
    (config.browserMode ?? 'auto') !== (draft.browserMode ?? 'auto') ||
    (config.opsCalendarOauthPath ?? '') !== (draft.opsCalendarOauthPath ?? '') ||
    (Object.keys(config) as (keyof Config)[]).some(
      (k) =>
        !['deliveryDays', 'leadDays', 'localDataDir', 'showMiniConsole', 'browserMode', 'opsCalendarOauthPath'].includes(
          String(k),
        ) && config[k] !== draft[k],
    )

  const curProfile = profiles?.profiles.find((p) => p.id === profiles.activeProfileId)
  const curMode: StorageMode = curProfile?.storageMode ?? 'google_sheets'
  const invalid = curMode === 'google_sheets' && sheetKeys.some((k) => sheetInput(draft[k]).error)

  const [busy, setBusy] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [newStoreModal, setNewStoreModal] = useState(false)
  const [deleteProfileOpen, setDeleteProfileOpen] = useState(false)
  const [switchLocalOpen, setSwitchLocalOpen] = useState(false)
  const deleteDialogRef = useRef<HTMLDialogElement>(null)
  const switchLocalDialogRef = useRef<HTMLDialogElement>(null)

  // Local SQLite status
  const [dbStatus, setDbStatus] = useState<LocalDbStatus>()
  const [exportingXlsx, setExportingXlsx] = useState(false)

  // Passcode editor
  const [passEditorOpen, setPassEditorOpen] = useState(false)
  const [curPass, setCurPass] = useState('')
  const [nextPass, setNextPass] = useState('')
  const [passBusy, setPassBusy] = useState(false)

  // Backup package modals
  const [pkgModal, setPkgModal] = useState<'export' | 'import' | null>(null)
  const [pkgPass, setPkgPass] = useState('')
  const [pkgPlain, setPkgPlain] = useState(false)
  const [pkgArchives, setPkgArchives] = useState(false)
  const [pkgBusy, setPkgBusy] = useState(false)
  const pkgDialogRef = useRef<HTMLDialogElement>(null)

  // Layer 2: Drive mirror backup
  const [mirrorCfg, setMirrorCfg] = useState<DriveMirrorConfig | null>(null)
  const [mirrorPass, setMirrorPass] = useState('')
  const [mirrorBusy, setMirrorBusy] = useState(false)

  // Layer 2: Google & legacy vault
  const [pass, password] = useState('')
  const [bootstrapping, setBootstrapping] = useState(false)
  const [auth, setAuth] = useState<GsheetsAuthStatus | 'loading' | 'error'>('loading')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<GsheetsTestResult>()
  const [logging, setLogging] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [authUrl, setAuthUrl] = useState('')
  const [callback, setCallback] = useState('')
  const [maskCallback, setMaskCallback] = useState(false)
  const [calCheck, setCalCheck] = useState<CalendarState | 'loading'>()
  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (deleteProfileOpen) deleteDialogRef.current?.showModal()
  }, [deleteProfileOpen])
  useEffect(() => {
    if (switchLocalOpen) switchLocalDialogRef.current?.showModal()
  }, [switchLocalOpen])
  useEffect(() => {
    if (pkgModal) pkgDialogRef.current?.showModal()
  }, [pkgModal])

  const calReasonLabel: Record<CalendarAuthReasonCode, string> = {
    env_missing: '未配置凭据路径或环境变量',
    dep_missing: '缺少 google-auth / requests 依赖',
    token_invalid: '凭据文件不可用或令牌已失效',
    scope_missing: '缺少日历写入权限',
  }

  async function refreshMirrorConfig() {
    if (!api.driveMirrorGetConfig) return
    try {
      setMirrorCfg(await api.driveMirrorGetConfig())
    } catch {
      /* ignore */
    }
  }

  async function pickMirrorDir() {
    if (!api.driveMirrorPickDir || !api.driveMirrorSaveConfig) return
    setMirrorBusy(true)
    try {
      const picked = await api.driveMirrorPickDir()
      if (picked) {
        const saved = await api.driveMirrorSaveConfig({ targetDir: picked })
        setMirrorCfg(saved)
        notify('已设置 Google Drive 镜像目标目录')
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setMirrorBusy(false)
    }
  }

  async function updateMirrorFrequency(freq: DriveMirrorFrequency) {
    if (!api.driveMirrorSaveConfig) return
    setMirrorBusy(true)
    try {
      const saved = await api.driveMirrorSaveConfig({ frequency: freq })
      setMirrorCfg(saved)
      notify(
        freq === 'manual'
          ? '镜像备份已设为手动一键'
          : freq === 'daily'
            ? '已开启每日自动镜像备份'
            : '已开启每周自动镜像备份',
      )
    } catch (e) {
      notify(message(e), true)
    } finally {
      setMirrorBusy(false)
    }
  }

  async function runMirrorNow() {
    if (!api.driveMirrorRunNow || mirrorBusy) return
    setMirrorBusy(true)
    try {
      const res = await api.driveMirrorRunNow(mirrorPass.trim() || undefined)
      await refreshMirrorConfig()
      if (res.ok) {
        setMirrorPass('')
        notify(
          `镜像备份已完成：${res.fileName}${res.prunedCount ? `（已自动清理 ${res.prunedCount} 份旧镜像）` : ''}`,
        )
      } else {
        notify(res.error || '镜像备份失败', true)
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setMirrorBusy(false)
    }
  }

  async function refreshDbStatus() {
    if (!api.localDbStatus) return
    try {
      setDbStatus(await api.localDbStatus())
    } catch {
      /* ignore */
    }
  }

  async function checkCalendarStatus() {
    setCalCheck('loading')
    try {
      setCalCheck(await api.opsCalendarStatus())
    } catch {
      setCalCheck({ status: 'unavailable' })
    }
  }

  async function refreshAuth() {
    setAuth('loading')
    try {
      setAuth(await api.gsheetsAuthStatus())
    } catch {
      setAuth('error')
    }
  }

  useEffect(() => {
    void refreshDbStatus()
  }, [profiles?.activeProfileId, curMode, config.localDataDir])

  useEffect(() => {
    if (!advancedOpen) return
    void refreshAuth()
  }, [advancedOpen])

  useEffect(() => {
    if (!advancedOpen) return
    void refreshMirrorConfig()
  }, [advancedOpen, profiles?.activeProfileId])

  useEffect(() => {
    const off = api.listenGsheetsAuth((event) => {
      if (event.type === 'auth_url') {
        setAuthUrl('https://accounts.google.com/…')
        setModalOpen(true)
        setCallback('')
        setSubmitted(false)
        setCopied(false)
        setLogging(true)
        return
      }
      setLogging(false)
      setCallback('')
      setAuthUrl('')
      setModalOpen(false)
      setSubmitted(false)
      void refreshAuth()
      if (event.authenticated) notify('Google 授权已完成')
      else notify(event.reason || 'Google 授权未完成', true)
    })
    return () => {
      off()
      void api.gsheetsAuthLoginCancel().catch(() => {})
    }
  }, [])

  function toggleDeliveryDay(dayNum: number) {
    const next = activeDays.includes(dayNum)
      ? activeDays.length <= 1
        ? activeDays
        : activeDays.filter((d) => d !== dayNum)
      : [...activeDays, dayNum].sort((a, b) => a - b)
    set({
      ...draft,
      deliveryDays: next,
      deliveryCycle: legacyCycleFromDeliveryDays(next),
    })
  }

  async function pickLocalDir() {
    if (!api.pickLocalDataDir) return
    try {
      const picked = await api.pickLocalDataDir()
      if (picked) set({ ...draft, localDataDir: picked })
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function switchProfile(profileId: string) {
    if (!profiles || profileId === profiles.activeProfileId) return
    setBusy(true)
    try {
      const res = await api.profilesSwitch(profileId)
      onProfilesChange?.(res.profiles, res.settings)
      set(res.settings)
      change(res.settings)
      setTestResult(undefined)
      notify('已切换门店档案')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBusy(false)
    }
  }

  async function confirmDeleteActiveProfile() {
    if (!profiles || profiles.profiles.length <= 1 || !curProfile) return
    setDeleteProfileOpen(false)
    setBusy(true)
    try {
      const res = await api.profilesDelete(curProfile.id)
      onProfilesChange?.(res.profiles, res.settings)
      set(res.settings)
      change(res.settings)
      notify('已删除门店档案：' + curProfile.name)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBusy(false)
    }
  }

  async function setStorageMode(mode: StorageMode) {
    if (!profiles) return
    setBusy(true)
    try {
      const next = await api.profilesSetStorageMode(profiles.activeProfileId, mode)
      onProfilesChange?.(next, draft)
      void refreshDbStatus()
      notify(mode === 'local_only' ? '已切换为纯本地优先 (SQLite)' : '已切换为 Google 云表兼容模式')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBusy(false)
    }
  }

  async function toggleMiniConsole() {
    const nextVal = !Boolean(draft.showMiniConsole)
    const updated = { ...draft, showMiniConsole: nextVal }
    set(updated)
    setBusy(true)
    try {
      const saved = await api.save(updated)
      set(saved)
      change(saved)
      notify(nextVal ? '已开启单屏机控制台导航入口' : '已隐藏单屏机控制台导航入口')
    } catch (e) {
      set(draft)
      notify(message(e), true)
    } finally {
      setBusy(false)
    }
  }

  async function savePasscodeUpdate(clear = false) {
    if (!api.setPasscode) return
    setPassBusy(true)
    try {
      const res = await api.setPasscode({
        currentPasscode: hasPasscode ? curPass : undefined,
        nextPasscode: clear ? '' : nextPass,
      })
      onPasscodeChange?.(res.hasPasscode)
      setCurPass('')
      setNextPass('')
      setPassEditorOpen(false)
      notify(res.hasPasscode ? '本机解锁口令已更新' : '已清除口令，下次可免密进入')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setPassBusy(false)
    }
  }

  async function handleExportXlsx() {
    if (!api.localDbExportXlsx) return
    setExportingXlsx(true)
    try {
      const res = await api.localDbExportXlsx()
      if (res.saved) {
        notify(`已导出 Excel：${res.fileName}（共 ${res.totalRows ?? 0} 行）`)
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setExportingXlsx(false)
    }
  }

  async function runPackageAction() {
    if (!pkgModal || pkgBusy) return
    setPkgBusy(true)
    try {
      if (pkgModal === 'export') {
        if (!pkgPlain && pkgPass.length < 8) {
          notify('迁移口令至少 8 位，或勾选免密导出', true)
          return
        }
        const res = await api.backupExportPackage({
          password: pkgPlain ? undefined : pkgPass,
          plain: pkgPlain,
          includeArchives: pkgArchives,
        })
        if (res.saved) {
          setPkgModal(null)
          setPkgPass('')
          notify(`已导出完整数据包：${res.fileName}（${res.profileCount ?? 1} 家门店）`)
        }
      } else {
        const res = await api.backupImportPackage({ password: pkgPass || undefined })
        if (res.imported) {
          setPkgModal(null)
          setPkgPass('')
          const [nextProfiles, snap] = await Promise.all([api.profilesList(), api.snapshot()])
          onProfilesChange?.(nextProfiles, snap.settings)
          set(snap.settings)
          change(snap.settings)
          void refreshDbStatus()
          notify(`已从 ${res.fileName} 完整恢复 ${res.profileCount ?? 1} 家门店数据`)
        }
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setPkgBusy(false)
    }
  }

  async function runBootstrap() {
    const id = draft.inventorySheetId.trim()
    if (!id) return notify('请先填写库存主表 ID 或链接', true)
    setBootstrapping(true)
    try {
      const res = await api.sheetBootstrapInit(id)
      notify(res.message)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBootstrapping(false)
    }
  }

  async function apply(mode: 'import' | 'export' | 'save') {
    setBusy(true)
    try {
      if (mode !== 'save' && pass.length < 8) throw Error('迁移口令至少 8 位')
      const data = mode === 'save' ? await api.save(draft) : await api.vault(mode, pass)
      if (!data) return
      if (mode !== 'export') {
        set(data)
        change(data)
        setTestResult(undefined)
        void refreshDbStatus()
        if (advancedOpen) void refreshAuth()
        if (mode === 'import' && onProfilesChange) {
          void api.profilesList().then((next) => onProfilesChange(next, data)).catch(() => {})
        }
      }
      password('')
      notify(
        { save: '设置已保存', import: '配置已恢复，请核对本机路径', export: '已导出旧版加密配置包' }[mode],
      )
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBusy(false)
    }
  }

  async function startLogin() {
    if (logging) return
    setLogging(true)
    setSubmitted(false)
    try {
      await api.gsheetsAuthLoginStart()
    } catch (e) {
      setLogging(false)
      notify(message(e), true)
    }
  }

  async function cancelLogin() {
    try {
      await api.gsheetsAuthLoginCancel()
    } catch (e) {
      notify(message(e), true)
    } finally {
      setModalOpen(false)
      setLogging(false)
      setSubmitting(false)
      setSubmitted(false)
      setCallback('')
    }
  }

  async function submitCallback() {
    const value = callback.trim()
    if (!value) return notify('请粘贴 127.0.0.1 回调地址或授权码', true)
    setSubmitting(true)
    try {
      const result = await api.gsheetsAuthLoginSubmitCallback(value)
      if (result.submitted) {
        setSubmitted(true)
        setCallback('')
      } else {
        notify('授权进程未就绪，请点击重新连接 Google', true)
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setSubmitting(false)
    }
  }

  async function copyAuthLink() {
    try {
      await api.gsheetsAuthCopyLink()
    } catch {
      notify('授权链接已过期，请重新登录', true)
      return
    }
    setCopied(true)
    notify('授权链接已复制')
  }

  async function runTest() {
    setTesting(true)
    try {
      const result = await api.gsheetsAuthTestSheets()
      setTestResult(result)
      if (result.ok) notify('云表只读连通性自检通过')
      else notify('云表只读连通性自检未全部通过', true)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setTesting(false)
    }
  }

  async function runDiagnose() {
    try {
      const path = await api.diagnose()
      notify('已导出脱敏诊断报告：' + path.split(/[\\/]/).pop())
    } catch (e) {
      notify(message(e), true)
    }
  }

  function fields(group: typeof legacyPaths | typeof links) {
    const placeholder = group === links ? '留空不启用，填 HTTPS 链接' : '留空自动探测'
    return (
      <div className="fields">
        {Object.entries(group).map(([name, label]) => {
          const k = name as keyof typeof legacyPaths | keyof typeof links
          return (
            <label key={name}>
              {label}
              <input
                value={draft[k]}
                onChange={(e) => set({ ...draft, [k]: e.target.value })}
                placeholder={placeholder}
              />
            </label>
          )
        })}
      </div>
    )
  }

  let authTone = 'wait'
  let authTitle = '正在检测 gsheets 与授权状态…'
  let authDetail = '通过本机 gsheets CLI 读取脱敏登录状态'
  if (auth === 'error') {
    authTone = 'bad'
    authTitle = '授权状态检测失败'
    authDetail = '请检查 Python 3 与 gsheets CLI 是否就绪'
  } else if (auth !== 'loading') {
    if (!auth.binary_found) {
      authTone = 'bad'
      authTitle = '未检测到 gsheets'
      authDetail = auth.reason || '请安装 gsheets CLI 或填写路径'
    } else if (auth.authenticated) {
      authTone = 'ok'
      authTitle = '已连接 · ' + (auth.masked_email || '已授权')
      authDetail = auth.reason || '本机 Google Sheets 授权可用'
    } else {
      authTone = 'warn'
      authTitle = '未授权登录'
      authDetail = auth.reason || '点击按钮完成 Google 授权'
    }
  }

  const testDetails = testResult?.details as
    | Record<string, { reason?: string; title?: string } | undefined>
    | undefined

  return (
    <>
      <div className="pageTitle settingsSticky">
        <h1>系统设置</h1>
        {dirty && <span role="status">{invalid ? '请检查表格链接' : '有未保存改动'}</span>}
        <button className="primary" disabled={busy || invalid} onClick={() => void apply('save')}>
          <Save />
          保存设置
        </button>
      </div>

      {/* Layer 1: 常规设置（默认展示，一屏清爽） */}
      <section className="card settingsCard profileCard">
        <div className="settingsCardHead">
          <h2>
            <HardDrive />
            常规设置
          </h2>
          {profiles && (
            <div className="storeProfileBar">
              <div className="storePills" role="group" aria-label="门店档案切换">
                {profiles.profiles.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={p.id === profiles.activeProfileId}
                    disabled={busy}
                    onClick={() => void switchProfile(p.id)}
                  >
                    {p.name}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="profileMiniBtn"
                disabled={busy}
                onClick={() => setNewStoreModal(true)}
              >
                <Plus />
                新建门店
              </button>
              {profiles.profiles.length > 1 && (
                <button
                  type="button"
                  className="profileMiniBtn danger"
                  disabled={busy}
                  onClick={() => setDeleteProfileOpen(true)}
                >
                  <Trash2 />
                  删除
                </button>
              )}
            </div>
          )}
        </div>

        {curMode === 'google_sheets' && (
          <div className="legacyLocalGuide" role="region" aria-label="纯本地优先切换引导">
            <div className="legacyLocalGuideText">
              <b>切换为纯本地优先（SQLite）</b>
              <small>
                当前档案仍启用旧版云表兼容模式；切换后盘点、损耗与审单将收口为单一本地视图，不再加载云端 99 快照（原有云表 ID 安全保留在高级设置中，可随时切回）。
              </small>
            </div>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => setSwitchLocalOpen(true)}
            >
              切换为纯本地优先
            </button>
          </div>
        )}

        <div className="profileGroup">
          <div className="profileRow">
            <label>
              门店展示名称
              <input
                value={draft.storeName}
                onChange={(e) => set({ ...draft, storeName: e.target.value })}
                placeholder="例如：星河示范店"
                autoComplete="off"
              />
            </label>
            <div className="cycleField">
              <span>每周到货日</span>
              <div className="settingsDaysRow" role="group" aria-label="每周到货日">
                {WEEKDAY_LABELS.map((lbl, idx) => {
                  const num = idx + 1
                  const on = activeDays.includes(num)
                  return (
                    <button
                      key={num}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleDeliveryDay(num)}
                    >
                      {lbl}
                    </button>
                  )
                })}
              </div>
              <div className="settingsDaysMeta">
                <span>{formatDeliverySummary(activeDays)}</span>
                <div className="leadPills" role="group" aria-label="订货提前期">
                  {[1, 2, 3].map((lead) => (
                    <button
                      key={lead}
                      type="button"
                      aria-pressed={activeLead === lead}
                      onClick={() => set({ ...draft, leadDays: lead })}
                    >
                      T+{lead}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="profileGroup">
          <div className="profileRow">
            <div className="localDirField">
              <div className="localDirHead">
                <span>本地数据目录</span>
                <span className={'settingsStatusTag ' + (dbStatus?.ready ? 'ok' : 'warn')}>
                  {dbStatus?.ready
                    ? `SQLite v${dbStatus.schemaVersion} · ${dbStatus.totalRows} 条`
                    : dbStatus?.error || '检测中'}
                </span>
              </div>
              <div className="localDirRow">
                <input
                  readOnly
                  value={draft.localDataDir || dbStatus?.dataDirDisplay || '应用默认安全目录'}
                  aria-label="本地数据目录"
                />
                <button type="button" onClick={() => void pickLocalDir()}>
                  <FolderOpen />
                  更改目录
                </button>
              </div>
            </div>

            <div className="localDirField">
              <div className="localDirHead">
                <span>浏览器接入方式</span>
                <span className={'settingsStatusTag ' + (chromeOnline ? 'ok' : 'neutral')}>
                  <Globe2 />
                  {chromeOnline === undefined ? '检测中' : chromeOnline ? '在线' : '未启动'}
                </span>
              </div>
              <div className="cycleCapsules" role="group" aria-label="浏览器接入方式">
                <button
                  type="button"
                  aria-pressed={(draft.browserMode ?? 'auto') === 'auto'}
                  onClick={() => set({ ...draft, browserMode: 'auto' })}
                >
                  {(draft.browserMode ?? 'auto') === 'auto' && <Check />}
                  自动探测 Edge / Chrome
                </button>
                <button
                  type="button"
                  aria-pressed={draft.browserMode === 'embedded'}
                  onClick={() => set({ ...draft, browserMode: 'embedded' })}
                >
                  {draft.browserMode === 'embedded' && <Check />}
                  内置窗口
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void api.browserOpenEmbedded?.('leap')
                      .then(() => notify('已打开隔离内置登录窗口'))
                      .catch((e) => notify(message(e), true))
                  }
                >
                  打开内置登录窗
                </button>
              </div>
              {(draft.browserMode ?? 'auto') === 'auto' && (
                <input
                  value={draft.chrome}
                  onChange={(e) => set({ ...draft, chrome: e.target.value })}
                  placeholder="Chrome / Edge 路径（留空自动探测）"
                  autoComplete="off"
                  spellCheck={false}
                />
              )}
            </div>
          </div>
        </div>

        <div className="profileGroup settingsInlineRow">
          <div className="settingsInlineLeft">
            <LockKeyhole />
            <b>本机解锁口令</b>
            <span className={'settingsStatusTag ' + (hasPasscode ? 'ok' : 'neutral')}>
              {hasPasscode ? '已启用口令' : '免密进入'}
            </span>
          </div>
          <button
            type="button"
            className="profileMiniBtn"
            onClick={() => {
              setCurPass('')
              setNextPass('')
              setPassEditorOpen((v) => !v)
            }}
          >
            {passEditorOpen ? '收起' : hasPasscode ? '修改 / 清除口令' : '设置解锁口令'}
          </button>
        </div>

        {passEditorOpen && (
          <div className="passcodeEditor">
            {hasPasscode && (
              <input
                type="password"
                value={curPass}
                placeholder="输入当前口令"
                onChange={(e) => setCurPass(e.target.value)}
              />
            )}
            <input
              type="password"
              value={nextPass}
              placeholder="输入新口令（4 位以上）"
              onChange={(e) => setNextPass(e.target.value)}
            />
            <button
              type="button"
              className="primary"
              disabled={passBusy || nextPass.length < 4}
              onClick={() => void savePasscodeUpdate(false)}
            >
              保存口令
            </button>
            {hasPasscode && (
              <button
                type="button"
                disabled={passBusy}
                onClick={() => void savePasscodeUpdate(true)}
              >
                清除口令
              </button>
            )}
          </div>
        )}

        <div className="profileGroup settingsDataBar">
          <div className="settingsDataLabel">
            <Database />
            <span>数据管理与换机迁移</span>
          </div>
          <div className="settingsDataActions">
            <button
              type="button"
              disabled={exportingXlsx}
              onClick={() => void handleExportXlsx()}
            >
              {exportingXlsx ? <LoaderCircle className="animate-spin" /> : <FileSpreadsheet />}
              导出标准 Excel (.xlsx)
            </button>
            <button
              type="button"
              disabled={busy || dirty}
              onClick={() => {
                setPkgPass('')
                setPkgPlain(false)
                setPkgArchives(false)
                setPkgModal('export')
              }}
            >
              <Download />
              一键导出完整数据包
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setPkgPass('')
                setPkgModal('import')
              }}
            >
              <Upload />
              导入数据包恢复
            </button>
          </div>
        </div>
      </section>

      {/* Layer 2: 高级与云端扩展（默认折叠收起） */}
      <section className="card settingsCard advSection">
        <button
          type="button"
          className="advToggleBtn"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span className="advToggleLeft">
            {advancedOpen ? <ChevronDown /> : <ChevronRight />}
            <Cloud />
            <b>高级与云端扩展</b>
            <span className="settingsTag">
              {curMode === 'local_only' ? '纯本地优先' : 'Google 云表兼容'}
            </span>
          </span>
          <span className="advToggleHint">{advancedOpen ? '收起' : '展开配置'}</span>
        </button>

        {advancedOpen && (
          <div className="advBody">
            {profiles && (
              <div className="storageModeRow">
                <span>存储模式</span>
                <div className="cycleCapsules" role="group" aria-label="存储模式">
                  <button
                    type="button"
                    aria-pressed={curMode === 'local_only'}
                    disabled={busy}
                    onClick={() => void setStorageMode('local_only')}
                  >
                    {curMode === 'local_only' && <Check />}
                    纯本地优先 (SQLite)
                  </button>
                  <button
                    type="button"
                    aria-pressed={curMode === 'google_sheets'}
                    disabled={busy}
                    onClick={() => void setStorageMode('google_sheets')}
                  >
                    {curMode === 'google_sheets' && <Check />}
                    Google 云表兼容
                  </button>
                </div>
              </div>
            )}

            {/* 专用展示终端（单屏机控制台）开关 */}
            <div className="profileGroup settingsInlineRow">
              <div className="settingsInlineLeft">
                <MonitorSmartphone />
                <b>专用展示终端（单屏机控制台）</b>
                <span className="settingsTag">
                  {draft.showMiniConsole ? '左侧导航已显示' : '已隐藏'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(draft.showMiniConsole)}
                className={'miniSwitch ' + (draft.showMiniConsole ? 'on' : '')}
                disabled={busy}
                onClick={() => void toggleMiniConsole()}
              >
                <i />
                {draft.showMiniConsole ? '已开启' : '未开启'}
              </button>
            </div>

            {draft.showMiniConsole && (
              <div className="advSubBlock">
                <MiniConsoleSettings notify={notify} />
              </div>
            )}

            {curMode === 'google_sheets' && (
              <>
                <div className="profileGroup">
                  <div className="profileGroupHead">
                    <Database />
                    云端表档案
                    <button
                      type="button"
                      className="profileMiniBtn bootstrapBtn"
                      disabled={bootstrapping || busy || !draft.inventorySheetId.trim()}
                      onClick={() => void runBootstrap()}
                    >
                      {bootstrapping ? <LoaderCircle className="animate-spin" /> : <Plus />}
                      {bootstrapping ? '初始化中…' : '初始化门店底表'}
                    </button>
                  </div>
                  <div className="fields profileFields">
                    {sheetKeys.map((key, i) => {
                      const field = sheetInput(draft[key])
                      return (
                        <label key={key}>
                          {['库存主表', '损耗台账', '配方表'][i]} Spreadsheet ID
                          <input
                            value={draft[key]}
                            autoComplete="off"
                            spellCheck={false}
                            aria-invalid={!!field.error}
                            placeholder="表格链接或纯 ID"
                            onChange={(e) => set({ ...draft, [key]: sheetInput(e.target.value).value })}
                          />
                          {field.error && <small role="alert">{field.error}</small>}
                        </label>
                      )
                    })}
                  </div>
                </div>

                <div className="profileGroup">
                  <div className="profileGroupHead">
                    <KeyRound />
                    内置 Google 授权
                  </div>
                  <div className={'authLamp ' + authTone}>
                    <span className="authLampDot">
                      <i />
                    </span>
                    <div className="authLampText">
                      <b>{authTitle}</b>
                      <small>{authDetail}</small>
                    </div>
                    <button
                      type="button"
                      className="quiet authReload"
                      onClick={() => void refreshAuth()}
                      disabled={auth === 'loading'}
                      aria-label="刷新授权状态"
                    >
                      <RefreshCw className={auth === 'loading' ? 'animate-spin' : ''} />
                    </button>
                  </div>
                  <div className="authActions">
                    <button className="primary" disabled={logging || dirty} onClick={() => void startLogin()}>
                      {logging ? <LoaderCircle className="animate-spin" /> : <KeyRound />}
                      {logging ? '正在唤起授权…' : '一键连接 / 重新登录 Google'}
                    </button>
                    <button disabled={testing || dirty} onClick={() => void runTest()}>
                      <RefreshCw className={testing ? 'animate-spin' : ''} />
                      {testing ? '只读自检中…' : '云表只读连通性自检'}
                    </button>
                  </div>
                  {logging && !modalOpen && (
                    <div className="authWaiting">
                      <LoaderCircle className="animate-spin" />
                      正在等待 Google 授权链接…{' '}
                      <button onClick={() => void cancelLogin()}>取消授权</button>
                    </div>
                  )}
                  {testResult && (
                    <div className={'authTestResult ' + (testResult.ok ? 'ok' : 'bad')}>
                      <div className="authTestHead">
                        <ShieldCheck />
                        <b>{testResult.ok ? '云端只读连通性正常' : '云端只读连通性未全部通过'}</b>
                      </div>
                      <div className="authTestLights">
                        <span className={testResult.inventory_ok ? 'ok' : 'bad'}>
                          {testResult.inventory_ok ? <CircleCheck /> : <CircleX />}
                          库存主表 · {testResult.inventory_ok ? '已连通' : '连接失败'}
                          {!testResult.inventory_ok && testDetails?.inventory?.reason ? (
                            <em>{testDetails.inventory.reason}</em>
                          ) : null}
                        </span>
                        <span className={testResult.loss_ok ? 'ok' : 'bad'}>
                          {testResult.loss_ok ? <CircleCheck /> : <CircleX />}
                          损耗台账 · {testResult.loss_ok ? '已连通' : '连接失败'}
                          {!testResult.loss_ok && testDetails?.loss?.reason ? (
                            <em>{testDetails.loss.reason}</em>
                          ) : null}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="profileGroup opsProfile">
              <div className="profileGroupHead">
                <Cloud />
                周四运营 · 地区属性与日历
              </div>
              <div className="profileRow">
                <label>
                  适用地区关键词
                  <input
                    value={draft.storeRegionKeywords}
                    placeholder="多地区以逗号分隔，留空仅全国"
                    onChange={(e) => set({ ...draft, storeRegionKeywords: e.target.value })}
                  />
                </label>
                <div className="cycleField">
                  <span>门店类型与设备</span>
                  <div className="cycleCapsules">
                    {(['self_operated', 'franchise'] as const).map((type) => (
                      <button
                        key={type}
                        type="button"
                        aria-pressed={draft.storeType === type}
                        onClick={() => set({ ...draft, storeType: type })}
                      >
                        {type === draft.storeType && <Check />}
                        {type === 'self_operated' ? '直营' : '加盟'}
                      </button>
                    ))}
                    {(['hasFreshFruit', 'hasSyrupMachine'] as const).map((key) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={draft[key]}
                        onClick={() => set({ ...draft, [key]: !draft[key] })}
                      >
                        {draft[key] && <Check />}
                        {key === 'hasFreshFruit' ? '生鲜物料' : '定量设备'}
                      </button>
                    ))}
                  </div>
                </div>
                <label>
                  专属子日历 · 不可留空
                  <input
                    value={draft.opsCalendarName}
                    onChange={(e) => set({ ...draft, opsCalendarName: e.target.value })}
                  />
                </label>
                <label>
                  Drive 归档路径
                  <textarea
                    rows={2}
                    value={draft.opsDriveFolderPath}
                    onChange={(e) => set({ ...draft, opsDriveFolderPath: e.target.value })}
                  />
                </label>
                <label>
                  Calendar OAuth 凭据路径（可选 .json）
                  <input
                    value={draft.opsCalendarOauthPath ?? ''}
                    placeholder="留空读取环境变量 HERMES_CALENDAR_OAUTH"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => set({ ...draft, opsCalendarOauthPath: e.target.value })}
                  />
                </label>
                <div className="cycleField">
                  <span>日历授权检测</span>
                  <div className="cycleCapsules">
                    <button
                      type="button"
                      disabled={calCheck === 'loading' || dirty}
                      onClick={() => void checkCalendarStatus()}
                    >
                      <RefreshCw className={calCheck === 'loading' ? 'animate-spin' : ''} />
                      {calCheck === 'loading' ? '检测中…' : '检测日历授权'}
                    </button>
                    {calCheck && calCheck !== 'loading' && (
                      <small>
                        {calCheck.status === 'ready' || calCheck.status === 'ok'
                          ? '已连接'
                          : calCheck.status === 'auth_required'
                            ? calCheck.reason_code
                              ? calReasonLabel[calCheck.reason_code]
                              : '需独立授权'
                            : calCheck.status === 'calendar_not_found'
                              ? '未找到唯一可写子日历'
                              : '连接不可用'}
                      </small>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="profileGroup">
              <div className="profileGroupHead">
                <FolderCog />
                外部脚本、CLI 与快捷外链
              </div>
              <div className="fields profileFields">
                <label>
                  本地数据工作目录（旧版兼容）
                  <input
                    value={draft.dataWorkDir}
                    onChange={(e) => set({ ...draft, dataWorkDir: e.target.value })}
                    placeholder="用于审计目录与运营归档"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <label>
                  gsheets CLI 路径（留空自动探测）
                  <input
                    value={draft.gsheetsBinPath}
                    onChange={(e) => set({ ...draft, gsheetsBinPath: e.target.value })}
                    placeholder="留空自动探测，如 C:\Tools\gsheets.exe"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              </div>
              {fields(legacyPaths)}
              <div className="profileGroupHead mt-4">
                <Link2 />
                快捷看板外链
              </div>
              {fields(links)}
            </div>

            {/* 可选 Google Drive 镜像备份 */}
            <div className="profileGroup">
              <div className="profileGroupHead">
                <Cloud />
                Google Drive 镜像备份（可选）
                <span className="settingsTag">
                  {mirrorCfg?.lastStatus === 'ok'
                    ? '上次成功'
                    : mirrorCfg?.lastStatus === 'error'
                      ? '上次失败'
                      : '未配置'}
                </span>
              </div>
              <div className="profileRow">
                <label>
                  本机 Google Drive 同步目录
                  <div className="onbDirRow">
                    <input
                      readOnly
                      value={mirrorCfg?.targetDir || ''}
                      placeholder="留空不启用；请选择已挂载的 Drive 独立目录"
                    />
                    <button type="button" disabled={mirrorBusy} onClick={() => void pickMirrorDir()}>
                      选择目录
                    </button>
                  </div>
                </label>
                <div className="cycleField">
                  <span>备份触发频率</span>
                  <div className="cycleCapsules">
                    {(
                      [
                        ['manual', '手动一键'],
                        ['daily', '每日自动'],
                        ['weekly', '每周自动'],
                      ] as const
                    ).map(([freq, label]) => (
                      <button
                        key={freq}
                        type="button"
                        disabled={mirrorBusy}
                        aria-pressed={(mirrorCfg?.frequency ?? 'manual') === freq}
                        onClick={() => void updateMirrorFrequency(freq)}
                      >
                        {(mirrorCfg?.frequency ?? 'manual') === freq && <Check />}
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <label>
                  可选镜像加密口令（不落盘明文，留空则免密带 SHA-256 校验）
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={mirrorPass}
                    placeholder="至少 8 位，留空则免密镜像"
                    onChange={(e) => setMirrorPass(e.target.value)}
                  />
                </label>
                <div className="cycleField">
                  <span>
                    {mirrorCfg?.lastBackupAt
                      ? `上次备份：${mirrorCfg.lastBackupAt.slice(0, 16).replace('T', ' ')} · ${mirrorCfg.lastBackupFile || ''}`
                      : mirrorCfg?.lastError
                        ? `最近错误：${mirrorCfg.lastError}`
                        : '保留最近 5 份 .lhpkg 镜像'}
                  </span>
                  <div className="cycleCapsules">
                    <button
                      type="button"
                      className="primary"
                      disabled={mirrorBusy || !mirrorCfg?.targetDir}
                      onClick={() => void runMirrorNow()}
                    >
                      {mirrorBusy ? <LoaderCircle className="animate-spin" /> : <Upload />}
                      {mirrorBusy ? '镜像备份中…' : '立即镜像备份'}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="profileGroup">
              <div className="profileGroupHead">
                <Cpu />
                自定义 AI 精读 API（可选）· 旧版配置包 · 诊断报告
              </div>
              <div className="fields profileFields mt-2">
                <label>
                  OpenAI 兼容 Base URL（HTTPS）
                  <input
                    value={draft.aiBaseUrl ?? ''}
                    placeholder="例如：https://api.example.com/v1"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => set({ ...draft, aiBaseUrl: e.target.value })}
                  />
                </label>
                <label>
                  模型名称 (Model)
                  <input
                    value={draft.aiModel ?? ''}
                    placeholder="例如：gpt-4o-mini"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => set({ ...draft, aiModel: e.target.value })}
                  />
                </label>
                <label>
                  API Key（仅存本机档案）
                  <input
                    type="password"
                    value={draft.aiApiKey ?? ''}
                    placeholder="留空则使用免费本地提取"
                    autoComplete="new-password"
                    onChange={(e) => set({ ...draft, aiApiKey: e.target.value })}
                  />
                </label>
              </div>
              <div className="flex gap-3 mt-4 flex-wrap">
                <input
                  className="flex-1"
                  type="password"
                  placeholder="旧版 .enc 配置包口令（至少 8 位）"
                  value={pass}
                  onChange={(e) => password(e.target.value)}
                />
                <button disabled={busy || dirty} onClick={() => void apply('export')}>
                  <Download />
                  导出旧版 .enc
                </button>
                <button disabled={busy} onClick={() => void apply('import')}>
                  <Upload />
                  导入旧版 .enc
                </button>
                <button type="button" onClick={() => void runDiagnose()}>
                  <Stethoscope />
                  导出脱敏诊断包
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* 新建门店单屏向导弹窗 */}
      {newStoreModal && (
        <OnboardingSetup
          mode="modal"
          defaultLocalDir={dbStatus?.dataDirDisplay}
          onCancel={() => setNewStoreModal(false)}
          onComplete={({ profiles: nextProfiles, settings: nextSettings }) => {
            setNewStoreModal(false)
            onProfilesChange?.(nextProfiles, nextSettings)
            set(nextSettings)
            change(nextSettings)
            notify('已新建并切换到门店：' + nextSettings.storeName)
          }}
        />
      )}

      {/* 删除门店确认弹窗 */}
      {switchLocalOpen && (
        <dialog
          ref={switchLocalDialogRef}
          className="onbDialog"
          onCancel={() => setSwitchLocalOpen(false)}
          aria-label="切换为纯本地优先确认"
        >
          <div className="onbDialogHead">
            <h2>切换为纯本地优先 (SQLite)</h2>
            <button type="button" className="quiet" aria-label="关闭" onClick={() => setSwitchLocalOpen(false)}>
              <X />
            </button>
          </div>
          <p className="miniDialogHint">
            切换后，盘点、损耗与审单界面将收口为单一本地数据库视图，隐藏旧云端 99 快照面板；原有的云表 ID 与配置会完整保留在「高级与云端扩展」中，随时可切回。
          </p>
          <div className="onbDialogActions">
            <button type="button" onClick={() => setSwitchLocalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => {
                setSwitchLocalOpen(false)
                void setStorageMode('local_only')
              }}
            >
              确认切换为纯本地优先
            </button>
          </div>
        </dialog>
      )}

      {deleteProfileOpen && curProfile && (
        <dialog
          ref={deleteDialogRef}
          className="onbDialog"
          onCancel={() => setDeleteProfileOpen(false)}
          aria-label="确认删除门店档案"
        >
          <div className="onbDialogHead">
            <h2>确认删除门店档案「{curProfile.name}」</h2>
            <button
              type="button"
              className="quiet"
              aria-label="关闭"
              onClick={() => setDeleteProfileOpen(false)}
            >
              <X />
            </button>
          </div>
          <p className="miniDialogText">
            删除档案将从切换列表移除该门店，不会主动删除磁盘上的历史导出文件。
          </p>
          <div className="onbDialogActions">
            <button type="button" onClick={() => setDeleteProfileOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="miniDangerSolid"
              onClick={() => void confirmDeleteActiveProfile()}
            >
              确认删除
            </button>
          </div>
        </dialog>
      )}

      {/* 全量数据包导出 / 导入弹窗 */}
      {pkgModal && (
        <dialog
          ref={pkgDialogRef}
          className="onbDialog"
          onCancel={() => {
            if (!pkgBusy) setPkgModal(null)
          }}
          aria-label={pkgModal === 'export' ? '导出完整数据包' : '导入数据包恢复'}
        >
          <div className="onbDialogHead">
            <h2>{pkgModal === 'export' ? '一键导出完整数据包 (.lhpkg)' : '导入数据包恢复'}</h2>
            <button
              type="button"
              className="quiet"
              aria-label="关闭"
              disabled={pkgBusy}
              onClick={() => setPkgModal(null)}
            >
              <X />
            </button>
          </div>
          {pkgModal === 'export' ? (
            <>
              <label className="onbField">
                <span className="onbLabel">迁移口令（AES-256-GCM 加密，推荐）</span>
                <input
                  type="password"
                  value={pkgPass}
                  disabled={pkgPlain || pkgBusy}
                  placeholder={pkgPlain ? '已选择免密导出' : '设置至少 8 位迁移口令'}
                  onChange={(e) => setPkgPass(e.target.value)}
                />
              </label>
              <label className="pkgCheckRow">
                <input
                  type="checkbox"
                  checked={pkgPlain}
                  disabled={pkgBusy}
                  onChange={(e) => setPkgPlain(e.target.checked)}
                />
                本机自用免密导出（仍带 SHA-256 完整性校验）
              </label>
              <label className="pkgCheckRow">
                <input
                  type="checkbox"
                  checked={pkgArchives}
                  disabled={pkgBusy}
                  onChange={(e) => setPkgArchives(e.target.checked)}
                />
                一并打包本地大体积审计归档文件
              </label>
            </>
          ) : (
            <label className="onbField">
              <span className="onbLabel">迁移口令（免密数据包留空即可）</span>
              <input
                type="password"
                value={pkgPass}
                disabled={pkgBusy}
                placeholder="输入导出时设置的迁移口令"
                onChange={(e) => setPkgPass(e.target.value)}
              />
            </label>
          )}
          <div className="onbDialogActions">
            <button type="button" disabled={pkgBusy} onClick={() => setPkgModal(null)}>
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={pkgBusy || (pkgModal === 'export' && !pkgPlain && pkgPass.length < 8)}
              onClick={() => void runPackageAction()}
            >
              {pkgBusy
                ? '处理中…'
                : pkgModal === 'export'
                  ? '选择保存位置并导出'
                  : '选择 .lhpkg 并校验恢复'}
            </button>
          </div>
        </dialog>
      )}

      {modalOpen && (
        <div className="authModalOverlay" role="presentation">
          <div
            className="authModal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="auth-modal-title"
          >
            <div className="authModalHead">
              <span className="authModalIcon">
                <KeyRound />
              </span>
              <div>
                <h2 id="auth-modal-title">Google 授权辅助</h2>
                <p>已自动唤起默认浏览器，请完成账号授权确认</p>
              </div>
              <button
                type="button"
                className="quiet authModalClose"
                onClick={() => void cancelLogin()}
                aria-label="关闭授权弹层"
              >
                <X />
              </button>
            </div>
            <div className="authModalNotice">
              <ShieldCheck />
              <span>
                已自动唤起默认浏览器。若浏览器未自动跳转完成，可复制下方授权链接，或粘贴{' '}
                <b>127.0.0.1</b> 回调地址。
              </span>
            </div>
            <div className="authUrlField">
              <span>授权链接</span>
              <div className="authUrlBox">
                <code>{authUrl}</code>
                <button type="button" onClick={() => void copyAuthLink()}>
                  <Copy />
                  {copied ? '已复制' : '复制授权链接'}
                </button>
              </div>
            </div>
            <label className="authCallbackField">
              若浏览器未自动跳转完成，粘贴 127.0.0.1 回调地址或授权码
              <div className="authCallbackRow">
                <input
                  type={maskCallback ? 'password' : 'text'}
                  value={callback}
                  onChange={(e) => setCallback(e.target.value)}
                  placeholder="http://127.0.0.1:…/?code=… 或授权码"
                  disabled={submitting || submitted}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="quiet"
                  aria-label={maskCallback ? '显示回调地址' : '隐藏回调地址'}
                  onClick={() => setMaskCallback((v) => !v)}
                >
                  {maskCallback ? <Eye /> : <EyeOff />}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={!callback.trim() || submitting || submitted}
                  onClick={() => void submitCallback()}
                >
                  {submitting ? <LoaderCircle className="animate-spin" /> : <Check />}
                  {submitting ? '提交中…' : '提交回调'}
                </button>
              </div>
            </label>
            {submitted && (
              <div className="authSubmitted">
                <LoaderCircle className="animate-spin" />
                回调已转发，等待授权完成…
              </div>
            )}
            <div className="authModalActions">
              <button type="button" onClick={() => void cancelLogin()}>
                取消授权
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
