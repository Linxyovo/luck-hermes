import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MotionConfig, motion } from 'motion/react'
import {
  ArrowLeftRight,
  ArrowUpRight,
  CalendarDays,
  Camera,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  CircleX,
  ClipboardList,
  Eye,
  EyeOff,
  Globe2,
  LayoutDashboard,
  LoaderCircle,
  LockKeyhole,
  MonitorSmartphone,
  PackageCheck,
  PieChart,
  RefreshCw,
  Search,
  Settings2,
  UserRound,
  X,
} from 'lucide-react'
import type { ATrustStatus, BrowserProbeInfo, Gate, ProfilesState, Snapshot, StorageMode } from '../shared/types'
import type { LocalDbStatus } from '../shared/localDb'
import { formatSnapshotMmDd, type ReviewSnapshotResult } from '../shared/review'
import { primaryActionState, yesterdayText, type CheckpointRecord } from '../shared/checkpoints'
import { api, message } from './api'
import { Mark, Orbit } from './Art'
import { CrownPulseCore, type CrownPulsePhase } from './components/CrownPulseCore'
import { OnboardingSetup } from './components/OnboardingSetup'
import { Schedule } from './Schedule'
import { startChrome, type Notify } from './chrome'
import { Inventory } from './pages/Inventory'
import { ReviewTrends } from './pages/ReviewTrends'
import { LossStatusPanel } from './components/LossStatusPanel'
import { LocalLossView } from './components/LocalLossView'
import { OpsAndRecipes } from './pages/OpsAndRecipes'
import { MiniConsole } from './pages/MiniConsole'
import { DashboardOverview, type PageId } from './components/DashboardOverview'
import { TaskCheckpointBar } from './components/TaskCheckpointBar'
import { Settings } from './Settings'
import './style.css'
import './workspace.css'

const navItems: { id: PageId; name: string; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', name: '总控台', icon: LayoutDashboard },
  { id: 'inventory', name: '每日盘点', icon: PackageCheck },
  { id: 'review', name: '审单与趋势', icon: ChartNoAxesCombined },
  { id: 'loss', name: '损耗与停售', icon: PieChart },
  { id: 'schedule', name: '排班计算', icon: CalendarDays },
  { id: 'thursday', name: '运营与配方', icon: ClipboardList },
  { id: 'mini', name: '单屏机控制台', icon: MonitorSmartphone },
]
const appVersionLabel = 'v' + __APP_VERSION__
const boards = { overview: '门店总看板', loss: '损耗停售看板', orders: '订货沙盘' }

function UnlockScreen({
  gate,
  enter,
}: {
  gate: Gate
  enter: (g: Gate, mode: 'unlock' | 'instant') => void
}) {
  const [pass, setPass] = useState('')
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [shakeKey, setShakeKey] = useState(0)
  const [keyPulseSeq, setKeyPulseSeq] = useState(0)
  const [phase, setPhase] = useState<CrownPulsePhase>('idle')
  const [unlockFading, setUnlockFading] = useState(false)
  const [atrust, setATrust] = useState<ATrustStatus | null>(null)
  const [checking, setChecking] = useState(false)
  const [dbStatus, setDbStatus] = useState<LocalDbStatus | null>(null)
  const [browserProbe, setBrowserProbe] = useState<BrowserProbeInfo | null>(null)
  const [chromeFallback, setChromeFallback] = useState<boolean | undefined>(undefined)

  const hasPasscode = gate.hasPasscode !== false

  async function recheckATrust() {
    setChecking(true)
    try {
      setATrust(await api.atrustCheck())
    } catch {
      /* keep previous status */
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    void api.atrustStatus().then((s) => (s.checkedAt ? setATrust(s) : recheckATrust())).catch(() => {})
    void api.localDbStatus?.().then(setDbStatus).catch(() => {})
    if (api.browserProbeInfo) {
      void api
        .browserProbeInfo()
        .then(setBrowserProbe)
        .catch(() => void api.probe().then(setChromeFallback).catch(() => setChromeFallback(false)))
    } else {
      void api.probe().then(setChromeFallback).catch(() => setChromeFallback(false))
    }
    const off = api.listenATrust((ev) => setATrust(ev.status))
    return off
  }, [])

  const blocked = atrust !== null && !atrust.online
  const browserOnline = browserProbe ? browserProbe.online : chromeFallback
  const browserText = browserProbe
    ? browserProbe.label
    : browserOnline === undefined
      ? '浏览器检测中'
      : browserOnline
        ? '浏览器在线'
        : '浏览器离线'

  async function submitUnlock(e: React.FormEvent) {
    e.preventDefault()
    if (busy || blocked) return
    setBusy(true)
    setError('')
    setPhase('waiting')
    try {
      const nextGate = api.unlockPasscode
        ? await api.unlockPasscode(hasPasscode ? pass : '')
        : await api.login(gate.user, pass, false)
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      if (reduced) {
        enter(nextGate, 'instant')
        return
      }
      setPhase('unlocking')
      // Crown-Motion.md: 420ms total (90ms hold + 330ms quadratic fade-out into dashboard)
      window.setTimeout(() => setUnlockFading(true), 90)
      window.setTimeout(() => enter(nextGate, 'unlock'), 420)
    } catch (err) {
      setPhase('idle')
      setUnlockFading(false)
      setError(message(err) || '密码有误，请重试')
      setShakeKey((k) => k + 1)
      setBusy(false)
    }
  }

  const submitMuted = hasPasscode && !pass && !busy && !blocked

  return (
    <div className="unlockShell">
      <header className="unlockTop">
        <div className="brand">
          <Mark size={30} />
          <span>Luck Hermes</span>
        </div>
        <span className="loginVersionTag">{appVersionLabel}</span>
      </header>

      <div className={`unlockCenter${unlockFading ? ' unlockingFade' : ''}`}>
        <div className="unlockCrownWrap">
          <CrownPulseCore
            variant="lock"
            progress={null}
            state={blocked ? 'alert' : 'normal'}
            phase={phase}
            keyPulseSeq={keyPulseSeq}
          />
        </div>
        <h1 className="unlockStoreName">{gate.storeName || gate.user || 'Luck Hermes'}</h1>
        {gate.lockReason && <p className="unlockLockReason">{gate.lockReason}</p>}

        {blocked && (
          <div className="atrustGate bad">
            <i />
            <span>
              <b>网络准入已断开</b>
              {atrust?.detail && <small>{atrust.detail}</small>}
            </span>
            <button type="button" disabled={checking} onClick={() => void recheckATrust()}>
              <RefreshCw className={checking ? 'animate-spin' : ''} />
              重新检测
            </button>
          </div>
        )}

        <form className="unlockForm" onSubmit={submitUnlock}>
          {hasPasscode && (
            <div
              key={shakeKey}
              className={
                'unlockPassBox' +
                (error ? ' invalid' : '') +
                (shakeKey > 0 && error ? ' shake' : '')
              }
            >
              <LockKeyhole className="unlockPassIcon" aria-hidden="true" />
              <input
                autoFocus
                type={visible ? 'text' : 'password'}
                value={pass}
                disabled={busy || blocked}
                maxLength={1024}
                placeholder="输入本机解锁口令"
                aria-invalid={!!error}
                onChange={(e) => {
                  setPass(e.target.value)
                  setKeyPulseSeq((s) => s + 1)
                  if (error) setError('')
                }}
              />
              <button
                type="button"
                aria-label="显示或隐藏密码"
                onClick={() => setVisible((v) => !v)}
              >
                {visible ? <EyeOff /> : <Eye />}
              </button>
            </div>
          )}

          {error && (
            <div className="unlockError" role="alert">
              {error}
            </div>
          )}

          <button
            type="submit"
            className={`primary unlockBtn${submitMuted ? ' mutedReady' : ''}`}
            disabled={busy || blocked || (hasPasscode && !pass)}
          >
            {busy ? '验证中…' : blocked ? '请先恢复网络准入' : hasPasscode ? '解锁' : '进入工作台'}
          </button>
        </form>
      </div>

      <footer className="unlockFoot">
        <div className="unlockStatusGroup">
          <span
            className={
              'onbEnvPill ' +
              (dbStatus === null ? 'wait' : dbStatus.ready ? 'ok' : 'bad')
            }
          >
            <i />
            {dbStatus === null
              ? '本地库检测中'
              : dbStatus.ready
                ? '纯本地就绪'
                : '本地库未初始化'}
          </span>
          <span
            className={
              'onbEnvPill ' +
              (browserOnline === undefined ? 'wait' : browserOnline ? 'ok' : 'muted')
            }
          >
            <i />
            {browserText}
          </span>
          <span
            className={
              'onbEnvPill ' +
              (atrust === null ? 'wait' : atrust.online ? 'ok' : 'bad')
            }
          >
            <i />
            {atrust === null ? '网络准入检测中' : atrust.online ? '网络准入在线' : '网络准入断开'}
          </span>
        </div>
        <span className="onbEnvPill">
          <LockKeyhole />
          本机安全隔离
        </span>
      </footer>
    </div>
  )
}

function FlipCrownOverlay({
  from,
  onDone,
}: {
  from: DOMRect
  onDone: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) {
      onDone()
      return
    }
    const target = document.querySelector('[data-crown-target="true"]')
    if (!target) {
      onDone()
      return
    }
    const to = target.getBoundingClientRect()
    const dx = to.left + to.width / 2 - (from.left + from.width / 2)
    const dy = to.top + to.height / 2 - (from.top + from.height / 2)
    const scale = from.width > 0 ? Math.max(0.35, Math.min(1, to.width / from.width)) : 0.63

    if (typeof el.animate === 'function') {
      const anim = el.animate(
        [
          { transform: 'translate3d(0px, 0px, 0) scale(1)', opacity: 1 },
          { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 1 },
        ],
        {
          duration: 500,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'forwards',
        },
      )
      anim.onfinish = () => onDone()
      anim.oncancel = () => onDone()
      return () => anim.cancel()
    }
    const t = window.setTimeout(onDone, 500)
    return () => window.clearTimeout(t)
  }, [from, onDone])

  return (
    <div
      ref={ref}
      className="flipCrownOverlay"
      style={{
        left: `${from.left}px`,
        top: `${from.top}px`,
        width: `${from.width}px`,
        height: `${from.height}px`,
      }}
      aria-hidden="true"
    >
      <CrownPulseCore variant="onboarding" progress={null} state="normal" phase="idle" />
    </div>
  )
}

function Sync({
  data,
  clear,
  perform,
  notify,
  initialDate,
  storageMode = 'local_only',
}: {
  data: Snapshot
  clear: () => void
  perform: (p: Promise<unknown>) => void
  notify: (s: string, error?: boolean) => void
  initialDate?: string
  storageMode?: StorageMode
}) {
  const { run, lines } = data
  const active = run.status === 'running'
  const [selectedDate, setSelectedDate] = useState(initialDate || yesterdayText)
  const [checkpoint, setCheckpoint] = useState<CheckpointRecord | null>(null)
  const [cpRefresh, setCpRefresh] = useState(0)
  const [unlockedForce, setUnlockedForce] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [repairAsk, setRepairAsk] = useState(false)
  const repairDialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (initialDate) setSelectedDate(initialDate)
  }, [initialDate])

  useEffect(() => {
    if (repairAsk) repairDialogRef.current?.showModal()
  }, [repairAsk])

  useEffect(() => {
    setUnlockedForce(false)
    void api.checkpointGet('loss_stopsale', selectedDate).then(setCheckpoint).catch(() => setCheckpoint(null))
  }, [selectedDate, cpRefresh])

  useEffect(() => {
    const off = api.listenCheckpoint((rec) => {
      if (rec.taskType === 'loss_stopsale' && rec.date === selectedDate) setCheckpoint(rec)
    })
    return off
  }, [selectedDate])

  const yesterday = yesterdayText()
  const isTodayTarget = selectedDate === yesterday
  const primary = primaryActionState(checkpoint, '旧云表兼容同步')
  const locked = primary.kind === 'locked' && !unlockedForce

  const discard = async () => {
    try {
      await api.checkpointDiscard('loss_stopsale', selectedDate)
      setCheckpoint(null)
      setCpRefresh((n) => n + 1)
      notify('已丢弃 ' + selectedDate + ' 断点')
    } catch (e) {
      notify(message(e), true)
    }
  }

  const handleDiagnose = () =>
    perform(
      api.diagnose().then((file) => notify('已生成 ' + file + '，转交前请复核脱敏内容')),
    )

  const legacySection =
    storageMode === 'google_sheets' ? (
      <>
        <LossStatusPanel
          notify={notify}
          lastExitCode={run.code ?? undefined}
          lossSheetConfigured={Boolean(data.settings?.lossSheetId)}
        />
        <TaskCheckpointBar
          taskType="loss_stopsale"
          selectedDate={selectedDate}
          onSelectDate={setSelectedDate}
          record={checkpoint}
          refreshKey={cpRefresh}
          disabled={active}
          onDiscard={() => void discard()}
        />
        <div className="ivGapBanner">
          <div className="ivGapInfo">
            <div>
              <b>旧云表兼容同步（{selectedDate}）</b>
              <small>仅在仍需写入旧版 Google 云端台账时使用</small>
            </div>
          </div>
          <div className="ivGapActions">
            <button
              type="button"
              className="primary"
              disabled={active || locked || !isTodayTarget}
              onClick={() => {
                perform(
                  api
                    .start({
                      date: selectedDate,
                      ...(primary.kind === 'resume' ? { resume: true } : {}),
                      ...(unlockedForce ? { force: true } : {}),
                    })
                    .then(() => setUnlockedForce(false)),
                )
              }}
            >
              <RefreshCw className={active ? 'animate-spin' : ''} />
              {active ? '正在同步…' : primary.label}
            </button>
            {locked && isTodayTarget && (
              <button
                type="button"
                disabled={active}
                onClick={() => setRepairAsk(true)}
              >
                重查物料并更正台账
              </button>
            )}
            {(primary.kind === 'locked' || checkpoint?.status === 'interrupted') && (
              <button
                type="button"
                onClick={() => setMoreOpen(!moreOpen)}
                aria-expanded={moreOpen}
              >
                {moreOpen ? <ChevronUp /> : <ChevronDown />}
                更多操作
              </button>
            )}
          </div>
        </div>
        {moreOpen && (
          <div className="cpMoreActions">
            {primary.kind === 'locked' && (
              <button type="button" disabled={active} onClick={() => setUnlockedForce(!unlockedForce)}>
                {unlockedForce ? '恢复锁定' : '解锁强制重跑'}
              </button>
            )}
            {checkpoint?.status === 'interrupted' && (
              <button type="button" disabled={active} onClick={() => void discard()}>
                丢弃断点·重新采集
              </button>
            )}
          </div>
        )}
        {repairAsk && (
          <dialog
            ref={repairDialogRef}
            className="onbDialog"
            onCancel={() => setRepairAsk(false)}
            aria-label="重查物料并更正台账确认"
          >
            <div className="onbDialogHead">
              <h2>重查物料并更正台账</h2>
              <button type="button" className="quiet" aria-label="关闭" onClick={() => setRepairAsk(false)}>
                <X />
              </button>
            </div>
            <p className="miniDialogHint">
              重新查询 <b>{selectedDate}</b> 单日及月累计物料，保留已核验的停售数据。核对通过后将更正旧云端台账，继续吗？
            </p>
            <div className="onbDialogActions">
              <button type="button" onClick={() => setRepairAsk(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setRepairAsk(false)
                  perform(api.start({ date: selectedDate, repairMaterial: true }))
                }}
              >
                确认重查
              </button>
            </div>
          </dialog>
        )}
      </>
    ) : null

  return (
    <div className="sync">
      <LocalLossView
        notify={notify}
        selectedDate={selectedDate}
        onSelectDate={setSelectedDate}
        storageMode={storageMode}
        run={run}
        lines={lines}
        onClearLogs={clear}
        onDiagnose={handleDiagnose}
        legacyCloudSection={legacySection}
      />
    </div>
  )
}

function Dashboard({
  gate,
  exit,
  onGatePatch,
  entryMode = 'instant',
  hideCrownDuringFlight = false,
}: {
  gate: Gate
  exit: (g: Gate) => void
  onGatePatch: (patch: Partial<Gate>) => void
  entryMode?: 'instant' | 'onboarding' | 'unlock'
  hideCrownDuringFlight?: boolean
}) {
  const [page, go] = useState<PageId>('overview')
  const [focusDate, setFocusDate] = useState<string>()
  const [atrust, setATrust] = useState<ATrustStatus>()
  const [profiles, setProfiles] = useState<ProfilesState>()
  const [reviewResult, setReviewResult] = useState<ReviewSnapshotResult | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewQuery, setReviewQuery] = useState('')
  const mainRef = useRef<HTMLElement>(null)
  useEffect(() => { mainRef.current?.scrollTo(0, 0) }, [page])
  const [inventoryVisited, visitInventory] = useState(false)
  useEffect(() => { if (page === 'inventory') visitInventory(true) }, [page])
  const [opsVisited, visitOps] = useState(false)
  useEffect(() => { if (page === 'thursday') visitOps(true) }, [page])
  const [data, set] = useState<Snapshot>()
  const [online, connected] = useState<boolean>()
  const [browserInfo, setBrowserInfo] = useState<BrowserProbeInfo>()
  const [starting, launch] = useState(false)
  const [toast, showToast] = useState<{ text: string; error: boolean }>()
  const notify: Notify = (text, error = false) => showToast({ text, error })
  function perform(p: Promise<unknown>) {
    p.catch((e) => notify(message(e), true))
  }
  async function refreshReview() {
    if (!api.reviewRead) return
    setReviewLoading(true)
    try {
      const res = await api.reviewRead()
      setReviewResult(res)
    } catch (e) {
      setReviewResult({ ok: false, code: 'io_error', message: message(e) })
    } finally {
      setReviewLoading(false)
    }
  }
  useEffect(() => {
    const unlisten = api.listen((event) =>
      set((prev) => {
        if (!prev) return prev
        if ('status' in event)
          return {
            ...prev,
            run: event,
            lines: event.status === 'running' && !event.checks.length ? [] : prev.lines,
          }
        return { ...prev, lines: [...prev.lines.slice(-2999), event] }
      }),
    )
    perform(api.snapshot().then(set))
    void api.profilesList?.().then(setProfiles).catch(() => {})
    void refreshReview()
    const check = () => {
      if (api.browserProbeInfo) {
        void api
          .browserProbeInfo()
          .then((info) => {
            setBrowserInfo(info)
            connected(info.online)
          })
          .catch(() => perform(api.probe().then(connected)))
      } else {
        perform(api.probe().then(connected))
      }
    }
    check()
    const poll = setInterval(check, 5000)
    void api.atrustStatus().then(setATrust).catch(() => {})
    const offATrust = api.listenATrust((ev) => {
      setATrust(ev.status)
      if (ev.locked) exit({ ...gate, unlocked: false, lockReason: ev.reason })
    })
    return () => {
      unlisten()
      offATrust()
      clearInterval(poll)
    }
  }, [])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => showToast(undefined), 5200)
    return () => clearTimeout(t)
  }, [toast])
  const snapshotMmDd = reviewResult?.ok
    ? formatSnapshotMmDd(reviewResult.snapshot.meta.snapshot_date)
    : '—'
  const visibleNavItems = navItems.filter((m) => m.id !== 'mini' || Boolean(data?.settings.showMiniConsole))
  useEffect(() => {
    if (page === 'mini' && data && !data.settings.showMiniConsole) {
      go('overview')
    }
  }, [page, data?.settings.showMiniConsole])
  const shellTransition =
    entryMode === 'onboarding'
      ? { duration: 0.36, delay: 0.14, ease: [0.22, 1, 0.36, 1] as const }
      : entryMode === 'unlock'
        ? { duration: 0.27, ease: [0.16, 1, 0.3, 1] as const }
        : { duration: 0.24 }
  return (
    <motion.div
      className={'shell' + (page === 'overview' ? ' overviewShell' : page === 'review' ? ' reviewShell' : ' workspace')}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={shellTransition}
    >
      <aside>
        <div className="brand">
          <Mark size={30} />
          <span>Luck Hermes</span>
        </div>
        <nav className="navGroup" aria-label="主菜单">
          {visibleNavItems.map((m) => (
            <button
              className={'nav ' + (page === m.id ? 'active' : '')}
              key={m.id}
              onClick={() => go(m.id)}
            >
              <m.icon />
              <span>{m.name}</span>
            </button>
          ))}
        </nav>
        <div className="asideFoot">
          <button
            className={'nav ' + (page === 'settings' ? 'active' : '')}
            onClick={() => go('settings')}
          >
            <Settings2 />
            系统设置
          </button>
          <div className="account">
            <span aria-hidden="true">
              <UserRound />
            </span>
            <div className="truncate">
              <strong>{appVersionLabel}</strong>
              <p>{data?.settings.storeName || gate.user}</p>
            </div>
          </div>
        </div>
      </aside>
      <header className={page === 'review' ? 'reviewHeader' : ''}>
        {page === 'review' ? (
          <>
            <div className="searchPill">
              <Search />
              <input
                type="text"
                value={reviewQuery}
                onChange={(e) => setReviewQuery(e.target.value)}
                placeholder="搜品名 / GS码"
                aria-label="搜品名或GS码"
              />
              {reviewQuery && (
                <button
                  type="button"
                  className="searchClear"
                  aria-label="清空搜索"
                  onClick={() => setReviewQuery('')}
                >
                  <X />
                </button>
              )}
            </div>
            <button
              type="button"
              className="signalBtn"
              disabled={starting}
              title={browserInfo?.label || (online ? '调试浏览器在线' : '点击启动专用浏览器')}
              onClick={() => {
                if (online) return
                if (data?.settings.browserMode === 'embedded' && api.browserOpenEmbedded) {
                  void api.browserOpenEmbedded('leap').then(() => connected(true)).catch((e) => notify(message(e), true))
                  return
                }
                launch(true)
                void startChrome(api, notify, connected).finally(() => launch(false))
              }}
            >
              <span className={online === undefined ? '' : online ? 'green' : 'red'} />
              {browserInfo?.label
                ? browserInfo.label
                : `调试浏览器 ${online === undefined ? '检测中' : online ? '在线' : '离线'}`}
            </button>
            <i />
            <span className="snapDatePill">
              <Camera />
              快照 {snapshotMmDd}
            </span>
            <div className="ml-auto flex items-center gap-2 headerActions">
              <button
                type="button"
                className="outlineCta"
                disabled={reviewLoading}
                onClick={() => void refreshReview()}
              >
                <RefreshCw className={reviewLoading ? 'animate-spin' : ''} />
                刷新
              </button>
              <button
                type="button"
                className="solidCta"
                onClick={() => go('inventory')}
              >
                <ArrowLeftRight />
                同步库存数据
              </button>
            </div>
            <i />
            <button title="一键锁屏" className="quiet lock" onClick={() => perform(api.lock().then(exit))}>
              <LockKeyhole />
              锁屏
            </button>
          </>
        ) : (
          <>
            <div className="signal">
              <span className={online === undefined ? '' : online ? 'green' : 'red'} />
              {browserInfo?.label
                ? browserInfo.label
                : `调试浏览器 ${online === undefined ? '检测中' : online ? '在线' : '离线'}`}
            </div>
            <button
              disabled={starting}
              onClick={() => {
                if (data?.settings.browserMode === 'embedded' && api.browserOpenEmbedded) {
                  void api
                    .browserOpenEmbedded('leap')
                    .then(() => {
                      connected(true)
                      notify('已打开隔离内置登录窗口')
                    })
                    .catch((e) => notify(message(e), true))
                  return
                }
                launch(true)
                void startChrome(api, notify, connected).finally(() => launch(false))
              }}
            >
              {starting ? <LoaderCircle className="animate-spin" /> : <Globe2 />}
              {starting
                ? '启动中…'
                : data?.settings.browserMode === 'embedded'
                  ? '打开内置登录窗'
                  : '启动专用浏览器 (Edge/Chrome)'}
            </button>
            <div className="ml-auto flex gap-1">
              {(Object.keys(boards) as (keyof typeof boards)[]).map((key) => (
                <button
                  className="quiet"
                  key={key}
                  onClick={() => {
                    if (!data?.settings[key]?.trim()) {
                      notify(`尚未配置「${boards[key]}」地址，请前往系统设置填写`, true)
                      go('settings')
                      return
                    }
                    perform(api.open(key))
                  }}
                >
                  {boards[key]}
                  <ArrowUpRight />
                </button>
              ))}
            </div>
            <i />
            <button title="一键锁屏" className="quiet lock" onClick={() => perform(api.lock().then(exit))}>
              <LockKeyhole />
              锁屏
            </button>
          </>
        )}
      </header>
      <main
        className={
          page === 'schedule'
            ? 'scheduler'
            : page === 'overview'
              ? 'overviewMain'
              : page === 'review'
                ? 'reviewMain'
                : ''
        }
        ref={mainRef}
      >
        {data && (
          <>
            {page === 'overview' ? (
              <DashboardOverview
                key={profiles?.activeProfileId || 'default'}
                chromeOnline={online}
                atrustOnline={atrust?.online}
                atrustDetail={atrust?.detail}
                profiles={profiles}
                hideCrownDuringFlight={hideCrownDuringFlight}
                onSwitchProfile={(pid) => {
                  void api.profilesSwitch(pid).then((res) => {
                    setProfiles(res.profiles)
                    set((d) => d && { ...d, settings: res.settings })
                    void refreshReview()
                    notify('已切换门店档案')
                  }).catch((e) => notify(message(e), true))
                }}
                onNavigate={(nextPage, targetDate) => {
                  setFocusDate(targetDate)
                  go(nextPage)
                }}
              />
            ) : page === 'review' ? (
              <ReviewTrends
                key={profiles?.activeProfileId || 'default'}
                result={reviewResult}
                loading={reviewLoading}
                query={reviewQuery}
                notify={notify}
                onRefresh={() => void refreshReview()}
                onClearQuery={() => setReviewQuery('')}
                onNavigate={(target) => go(target)}
              />
            ) : page === 'loss' ? (
              <Sync
                key={profiles?.activeProfileId || 'default'}
                data={data}
                clear={() => set({ ...data, lines: [] })}
                perform={perform}
                notify={notify}
                initialDate={focusDate}
                storageMode={
                  profiles?.profiles.find((p) => p.id === profiles.activeProfileId)?.storageMode ??
                  'google_sheets'
                }
              />
            ) : page === 'schedule' ? (
              <Schedule key={profiles?.activeProfileId || 'default'} notify={notify} store={data.settings?.storeName || ''} />
            ) : page === 'settings' ? (
              <Settings
                config={data.settings}
                change={(settings) => set((d) => d && { ...d, settings })}
                notify={notify}
                profiles={profiles}
                hasPasscode={Boolean(gate.hasPasscode)}
                onPasscodeChange={(hasPasscode) => onGatePatch({ hasPasscode })}
                chromeOnline={online}
                onProfilesChange={(next, settings) => {
                  setProfiles(next)
                  set((d) => d && { ...d, settings })
                  onGatePatch({ storeName: settings.storeName || next.profiles.find((p) => p.id === next.activeProfileId)?.name })
                  void refreshReview()
                }}
              />
            ) : page === 'mini' ? (
              <MiniConsole notify={notify} openSettings={() => go('settings')} />
            ) : null}
            {(page === 'inventory' || inventoryVisited) && <div hidden={page !== 'inventory'}>
              <Inventory
                key={profiles?.activeProfileId || 'default'}
                notify={notify}
                openSettings={() => go('settings')}
                initialDate={focusDate}
                storageMode={
                  profiles?.profiles.find((p) => p.id === profiles.activeProfileId)?.storageMode ??
                  'local_only'
                }
                onApplySuccess={() => void refreshReview()}
              />
            </div>}
            {(page === 'thursday' || opsVisited) && <div hidden={page !== 'thursday'}>
              <OpsAndRecipes config={data.settings} online={online} notify={notify} />
            </div>}
          </>
        )}
      </main>
      {toast && (
        <button
          key={toast.text}
          role="status"
          className={'toast ' + (toast.error ? 'err' : '')}
          onClick={() => showToast(undefined)}
        >
          {toast.error ? <CircleX /> : <CircleCheck />}
          {toast.text}
          <X />
        </button>
      )}
    </motion.div>
  )
}
function App() {
  const [gate, setGate] = useState<Gate>()
  const [splash, show] = useState(true)
  const [error, fail] = useState('')
  const [entryMode, setEntryMode] = useState<'instant' | 'onboarding' | 'unlock'>('instant')
  const [flipFrom, setFlipFrom] = useState<DOMRect | null>(null)
  useEffect(() => {
    api
      .gate()
      .then(setGate)
      .catch((e) => fail(message(e)))
    const t = setTimeout(() => show(false), 1200)
    return () => clearTimeout(t)
  }, [])
  return (
    <MotionConfig reducedMotion="user">
      {gate ? (
        gate.unlocked ? (
          <Dashboard
            gate={gate}
            entryMode={entryMode}
            hideCrownDuringFlight={Boolean(flipFrom)}
            onGatePatch={(patch) => setGate((prev) => (prev ? { ...prev, ...patch } : prev))}
            exit={(next) => {
              setFlipFrom(null)
              setEntryMode('instant')
              setGate(next)
            }}
          />
        ) : gate.first || gate.needsOnboarding ? (
          <OnboardingSetup
            mode="first"
            defaultLocalDir={gate.defaultLocalDir}
            onComplete={({ gate: nextGate, sourceRect }) => {
              setEntryMode(sourceRect ? 'onboarding' : 'instant')
              if (sourceRect) setFlipFrom(sourceRect)
              setGate(nextGate)
            }}
            onImported={(nextGate) => {
              setEntryMode('instant')
              setGate(nextGate)
            }}
          />
        ) : (
          <UnlockScreen
            gate={gate}
            enter={(nextGate, mode) => {
              setEntryMode(mode)
              setGate(nextGate)
            }}
          />
        )
      ) : (
        <div className="err p-8">{error}</div>
      )}
      {flipFrom && <FlipCrownOverlay from={flipFrom} onDone={() => setFlipFrom(null)} />}
      {splash && (
        <div className="splash">
          <Orbit />
          <h1>Luck Hermes</h1>
        </div>
      )}
    </MotionConfig>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
