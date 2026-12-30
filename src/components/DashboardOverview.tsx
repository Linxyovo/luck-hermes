import { useEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import {
  AlertTriangle,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronRight,
  Database,
  EyeOff,
  FileText,
  Globe2,
  MoreHorizontal,
  Package,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react'
import {
  localDay,
  summarizeOverview,
  type CheckpointRecord,
  type OverviewTask,
  type OverviewTaskKey,
} from '../../shared/checkpoints'
import type { DashboardManualMarkStatus } from '../../shared/localDb'
import type { OverviewSummary, ProfilesState } from '../../shared/types'
import { api } from '../api'
import { CrownPulseCore, type CrownPulseState } from './CrownPulseCore'
import { computeTaskProgressPct } from './crownMath'
import './overview.css'

const ICONS: Record<OverviewTaskKey, typeof Package> = {
  daily_inventory: Package,
  weekly_schedule: CalendarDays,
  loss_stopsale: TrendingUp,
  thursday_ops: FileText,
}

const LEFT_KEYS: OverviewTaskKey[] = ['daily_inventory', 'weekly_schedule']
const RIGHT_KEYS: OverviewTaskKey[] = ['loss_stopsale', 'thursday_ops']

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function formatDateLabel(d: Date) {
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${WEEKDAYS[d.getDay()]}`
}

function formatClock(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function formatSyncTime(iso?: string | null): string {
  if (!iso) return '尚未同步'
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return '—'
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`
}

function calcProgress(task: OverviewTask, cp?: CheckpointRecord | null) {
  if (task.status === 'completed') return 100
  if (task.status === 'ignored') return 0
  if (cp && Array.isArray(cp.nodes) && cp.nodes.length > 0) {
    const done = cp.nodes.filter((n) => n.state === 'completed').length
    const running = cp.nodes.some((n) => n.state === 'running') ? 0.5 : 0
    const pct = Math.round(((done + running) / cp.nodes.length) * 100)
    if (task.status === 'running' || task.status === 'interrupted') {
      return Math.max(15, Math.min(95, pct))
    }
  }
  if (task.status === 'running') return 50
  if (task.status === 'interrupted') return 40
  return 0
}

export type PageId =
  | 'overview'
  | 'inventory'
  | 'review'
  | 'loss'
  | 'schedule'
  | 'thursday'
  | 'mini'
  | 'settings'

type Props = {
  onNavigate: (page: PageId, focusDate?: string) => void
  chromeOnline?: boolean
  atrustOnline?: boolean
  atrustDetail?: string
  profiles?: ProfilesState
  onSwitchProfile?: (profileId: string) => void
  hideCrownDuringFlight?: boolean
}

export function DashboardOverview({
  onNavigate,
  chromeOnline,
  atrustOnline,
  atrustDetail,
  profiles,
  onSwitchProfile,
  hideCrownDuringFlight = false,
}: Props) {
  const [summary, setSummary] = useState<OverviewSummary>()
  const [checkpoints, setCheckpoints] = useState<Partial<Record<OverviewTaskKey, CheckpointRecord | null>>>({})
  const [loading, setLoading] = useState(false)
  const [markingKey, setMarkingKey] = useState<OverviewTaskKey | null>(null)
  const [menuOpenKey, setMenuOpenKey] = useState<OverviewTaskKey | null>(null)
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)
  const [now, setNow] = useState(() => new Date())
  const genRef = useRef(0)

  async function refresh() {
    const gen = ++genRef.current
    setLoading(true)
    try {
      const s = await api.overviewSummary()
      if (gen !== genRef.current) return
      setSummary(s)
      setUpdatedAt(new Date())
      const [invCp, lossCp] = await Promise.all([
        api.checkpointGet('daily_inventory', s.businessDate).catch(() => null),
        api.checkpointGet('loss_stopsale', s.businessDate).catch(() => null),
      ])
      if (gen !== genRef.current) return
      setCheckpoints({ daily_inventory: invCp, loss_stopsale: lossCp })
      if (s.storageMode !== 'local_only' && !s.gsheets.checked && api.gsheetsAuthStatus) {
        void api.gsheetsAuthStatus()
          .then((st) => {
            if (gen !== genRef.current) return
            setSummary((prev) =>
              prev
                ? {
                    ...prev,
                    gsheets: {
                      checked: true,
                      authenticated: st.authenticated,
                      maskedEmail: st.masked_email,
                    },
                  }
                : prev,
            )
          })
          .catch(() => {})
      }
    } catch {
      /* keep previous overview if transient IPC error */
    } finally {
      if (gen === genRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    const offCp = api.listenCheckpoint(() => void refresh())
    return () => {
      genRef.current++
      offCp()
    }
  }, [])

  useEffect(() => {
    if (!menuOpenKey) return
    const close = () => setMenuOpenKey(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [menuOpenKey])

  useEffect(() => {
    let timer = 0
    const start = () => {
      if (timer) return
      setNow(new Date())
      timer = window.setInterval(() => setNow(new Date()), 1000)
    }
    const stop = () => {
      if (timer) {
        clearInterval(timer)
        timer = 0
      }
    }
    const onVis = () => {
      if (document.visibilityState === 'hidden') stop()
      else start()
    }
    document.addEventListener('visibilitychange', onVis)
    if (document.visibilityState !== 'hidden') start()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  async function applyManualMark(key: OverviewTaskKey, status: DashboardManualMarkStatus) {
    if (!api.dashboardSetManualMark || markingKey) return
    const day = summary?.today || localDay()
    setMarkingKey(key)
    setMenuOpenKey(null)
    try {
      await api.dashboardSetManualMark(day, key, status)
      await refresh()
    } finally {
      setMarkingKey(null)
    }
  }

  const targetPage = (key: OverviewTaskKey): PageId =>
    key === 'loss_stopsale'
      ? 'loss'
      : key === 'weekly_schedule'
        ? 'schedule'
        : key === 'daily_inventory'
          ? 'inventory'
          : 'thursday'

  const tasks = summary?.tasks ?? []
  const byKey = new Map<OverviewTaskKey, OverviewTask>()
  for (const t of tasks) byKey.set(t.key, t)

    const fallbackTask = (key: OverviewTaskKey): OverviewTask => {
    const titles: Record<OverviewTaskKey, string> = {
      daily_inventory: '每日盘点',
      weekly_schedule: '排班计算',
      loss_stopsale: '损耗与停售',
      thursday_ops: '运营与配方',
    }
    return { key, title: titles[key], status: 'pending', date: '', detail: '检测中…' }
  }

  const grouped = summarizeOverview(tasks)
  const totalCount = grouped.total || 4
  const doneCount = grouped.completed.length
  const ignoredCount = grouped.ignored.length
  const todoCount = grouped.todo.length
  const progressPct = computeTaskProgressPct(doneCount, totalCount, ignoredCount)

  const tunnelOk = atrustOnline ?? summary?.atrust.online
  const tunnelText = tunnelOk === undefined ? '检测中' : tunnelOk ? '在线' : '断开'
  const cdpOk = chromeOnline ?? summary?.chrome
  const isLocalOnly = summary?.storageMode === 'local_only'
  const gOk = summary?.gsheets.checked ? summary.gsheets.authenticated : undefined

  const anyActive = tasks.some((t) => t.status === 'running')
  const anyBroken = tasks.some((t) => t.status === 'interrupted')
  const coreState: CrownPulseState =
    tunnelOk === false ? 'alert' : anyActive || anyBroken ? 'active' : 'normal'

  const renderCard = (key: OverviewTaskKey, idx: number) => {
    const task = byKey.get(key) ?? fallbackTask(key)
    const displayTitle = key === 'weekly_schedule' ? '排班计算' : key === 'thursday_ops' ? '运营与配方' : task.title
    const Icon = ICONS[key]
    const pct = calcProgress(task, checkpoints[key])
    const isManualDone = task.manualMark === 'done'
    const isIgnored = task.status === 'ignored'
    const isChecked = task.status === 'completed'
    const statusLabel =
      task.status === 'completed'
        ? isManualDone
          ? '手动已完成'
          : '已完成'
        : task.status === 'ignored'
          ? '今日已忽略'
          : task.status === 'running'
            ? '执行中'
            : task.status === 'interrupted'
              ? '中断待续'
              : '待处理'

    const handleToggleCheck = () => {
      if (isManualDone) {
        void applyManualMark(key, null)
      } else if (isChecked) {
        // Already auto-completed; allow toggling manual override only if not auto-completed
        void applyManualMark(key, 'ignored')
      } else {
        void applyManualMark(key, 'done')
      }
    }

    return (
      <motion.article
        key={key}
        className={`ovCard ${task.status}`}
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.34, delay: 0.05 * idx, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="ovCardHeader">
          <button
            type="button"
            className="ovCardTitleBtn"
            onClick={() => onNavigate(targetPage(key), task.date || undefined)}
          >
            <Icon className="ovCardIcon" />
            <h3>{displayTitle}</h3>
          </button>

          <div className="ovCardControls">
            <button
              type="button"
              role="checkbox"
              aria-checked={isChecked}
              aria-label={`标记${displayTitle}今日已完成`}
              title={isManualDone ? '取消手动完成，恢复自动检测' : isChecked ? '已完成' : '手动标记今日已完成'}
              disabled={markingKey === key}
              className={`ovCheckBtn ${isChecked ? 'checked' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                handleToggleCheck()
              }}
            >
              {isChecked && <Check />}
            </button>

            <div className="ovMenuWrap">
              <button
                type="button"
                className="ovMoreBtn"
                aria-label={`${displayTitle}更多操作`}
                aria-expanded={menuOpenKey === key}
                disabled={markingKey === key}
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpenKey((prev) => (prev === key ? null : key))
                }}
              >
                <MoreHorizontal />
              </button>
              {menuOpenKey === key && (
                <div
                  className="ovCardMenu"
                  role="menu"
                  onClick={(e) => e.stopPropagation()}
                >
                  {!isIgnored && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void applyManualMark(key, 'ignored')}
                    >
                      <EyeOff />
                      今日忽略
                    </button>
                  )}
                  {task.manualMark !== null && task.manualMark !== undefined && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void applyManualMark(key, null)}
                    >
                      <RotateCcw />
                      恢复自动检测
                    </button>
                  )}
                  {!isChecked && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void applyManualMark(key, 'done')}
                    >
                      <Check />
                      手动标记完成
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <button
          type="button"
          className="ovCardBodyBtn"
          onClick={() => onNavigate(targetPage(key), task.date || undefined)}
          title={task.detail || undefined}
        >
          <p className="ovCardDetail">{task.detail}</p>
          <div className="ovCardMeta">
            <span className={`ovCardState ${task.status}`}>
              {task.status === 'completed' && <CheckCircle2 />}
              {task.status === 'interrupted' && <AlertTriangle />}
              {task.status === 'ignored' && <EyeOff />}
              {statusLabel}
            </span>
            <span className="ovCardPct">{isIgnored ? '—' : `${pct}%`}</span>
          </div>
          <div className="ovBarTrack" aria-hidden="true">
            <span
              className={`ovBarFill ${task.status}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="ovCardFoot">
            <span className={`ovActionLink ${task.status === 'interrupted' ? 'bad' : ''}`}>
              {task.status === 'interrupted' && task.nodeLabel
                ? `续传 · ${task.nodeLabel}`
                : task.actionLabel || '进入处理'}
            </span>
            <ChevronRight className="ovCardArrow" />
          </div>
        </button>
      </motion.article>
    )
  }

  return (
    <div className="ovWrap">
      <div className="ovTitleBar">
        <div className="ovTitleLeft">
          <h1>总控台</h1>
          <span className="ovDateText">
            {updatedAt
              ? `更新于 ${formatClock(updatedAt).slice(0, 5)}`
              : formatDateLabel(now)}
          </span>
          {profiles && profiles.profiles.length > 1 && onSwitchProfile && (
            <div className="ovProfilePills" role="group" aria-label="快捷切换门店">
              {profiles.profiles.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={p.id === profiles.activeProfileId}
                  onClick={() => onSwitchProfile(p.id)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          )}
        </div>
        <button type="button" className="ovRefresh" disabled={loading} onClick={() => void refresh()}>
          <RefreshCw className={loading ? 'animate-spin' : ''} />
          刷新总览
        </button>
      </div>

      <section className="ovStage" aria-label="核心模块状态">
        <div className="ovCol">{LEFT_KEYS.map((k, i) => renderCard(k, i))}</div>

        <motion.div
          className="ovCenter"
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
        >
          <div className="ovCrownStage">
            <div
              className="ovCrownTarget"
              data-crown-target="true"
              style={{ opacity: hideCrownDuringFlight ? 0 : 1 }}
            >
              <CrownPulseCore
                variant="dashboard"
                progress={progressPct}
                state={coreState}
                spinning={loading}
                onDoubleTrigger={() => void refresh()}
              />
            </div>
          </div>
          <div className="ovCounter">
            <strong>{doneCount}</strong>
            <span>/ {totalCount}</span>
          </div>
          <p className="ovCounterSub">
            {todoCount === 0
              ? ignoredCount > 0
                ? `今日已完成 · 已忽略 ${ignoredCount} 项`
                : '今日已完成 · 全部就绪'
              : `今日已完成 · 剩余 ${todoCount} 项`}
          </p>
        </motion.div>

        <div className="ovCol">{RIGHT_KEYS.map((k, i) => renderCard(k, i + 2))}</div>
      </section>

      <div className="ovEnvBar" role="contentinfo" aria-label="运行环境状态">
        <div className="ovLights">
          <span className="ovTaskDigest">
            今日任务 | 已完成 <b className="mono">{doneCount}</b> 待办 <b className="mono">{todoCount}</b> 已忽略 <b className="mono">{ignoredCount}</b>
          </span>
          <i className="ovSep" aria-hidden="true" />
          <span className="ovLight">
            <span>最近同步 {formatSyncTime(summary?.lastSyncAt)}</span>
          </span>
          <i className="ovSep" aria-hidden="true" />
          <span
            className={'ovLight ' + (tunnelOk === undefined ? 'wait' : tunnelOk ? 'ok' : 'bad')}
            title={atrustDetail || summary?.atrust.detail}
          >
            <ShieldCheck />
            <span>网络准入 {tunnelText}</span>
          </span>
          <i className="ovSep" aria-hidden="true" />
          <span className={'ovLight ' + (cdpOk === undefined ? 'wait' : cdpOk ? 'ok' : 'bad')}>
            <Globe2 />
            <span>{summary?.browserLabel || `浏览器 ${cdpOk === undefined ? '检测中' : cdpOk ? '在线' : '离线'}`}</span>
          </span>
          <i className="ovSep" aria-hidden="true" />
          {isLocalOnly ? (
            <span className="ovLight ok">
              <Database />
              <span>纯本地 SQLite 就绪</span>
            </span>
          ) : (
            <span className={'ovLight ' + (gOk === undefined ? 'wait' : gOk ? 'ok' : 'warn')}>
              <b className="ovGlyphG" aria-hidden="true">G</b>
              <span>Google {gOk === undefined ? '待核验' : gOk ? '已连接' : '未授权'}</span>
            </span>
          )}
        </div>
        <time className="ovClock">{formatClock(now)}</time>
      </div>
    </div>
  )
}
