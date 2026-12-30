import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Activity,
  AlertCircle,
  ArrowRight,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  Database,
  FileText,
  Layers,
  LoaderCircle,
  Play,
  RefreshCw,
  Stethoscope,
  Trash2,
  TrendingUp,
  X,
} from 'lucide-react'
import { yesterdayText } from '../../shared/checkpoints'
import type { LocalLossSummary, LocalLossSyncResult } from '../../shared/localDb'
import type { Line, Run, StorageMode } from '../../shared/types'
import { api, message } from '../api'
import type { Notify } from '../chrome'

function fmtRate(v: number | null) {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(2)}%` : '—'
}

function fmtShortDate(iso?: string | null) {
  if (!iso) return '—'
  return iso.length >= 10 ? iso.slice(5, 10).replace('-', '/') : iso
}

function fmtRunStamp(ts?: number) {
  if (!ts) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * Pure real-data mini sparkline: renders ONLY when >= 2 genuine historical points exist.
 * Never fabricates waveforms on empty or single-day datasets.
 */
function RealMiniSpark({ values, stroke = '#111315' }: { values: number[]; stroke?: string }) {
  if (values.length < 2) return null
  const w = 68
  const h = 24
  const pad = 3
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = Math.max(0.05, max - min)
  const pts = values.map((v, i) => {
    const x = pad + (i / (values.length - 1)) * (w - pad * 2)
    const y = h - pad - ((v - min) / span) * (h - pad * 2)
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) }
  })
  const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ')
  const last = pts[pts.length - 1]
  return (
    <svg className="lossKpiSpark" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <path d={d} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={last.x} cy={last.y} r="2.2" fill={stroke} />
    </svg>
  )
}

const SYNC_STAGES = [
  '连接浏览器会话…',
  '正在同步外部看板停售与损耗…',
  '拆解归因并写入本地库…',
  '回读核验完成…',
]

export function LocalLossView({
  notify,
  selectedDate,
  onSelectDate,
  storageMode = 'local_only',
  run,
  lines = [],
  onClearLogs,
  onDiagnose,
  legacyCloudSection,
}: {
  notify: Notify
  selectedDate: string
  onSelectDate: (d: string) => void
  storageMode?: StorageMode
  run?: Run
  lines?: Line[]
  onClearLogs?: () => void
  onDiagnose?: () => void
  legacyCloudSection?: ReactNode
}) {
  const [summary, setSummary] = useState<LocalLossSummary | null>(null)
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [stageIdx, setStageIdx] = useState(0)
  const [syncResult, setSyncResult] = useState<LocalLossSyncResult | null>(null)
  const [syncError, setSyncError] = useState('')
  const [lastSyncAt, setLastSyncAt] = useState<number | undefined>(undefined)
  const [rangeOpen, setRangeOpen] = useState(false)
  const [rangeStart, setRangeStart] = useState(yesterdayText)
  const [rangeEnd, setRangeEnd] = useState(yesterdayText)
  const [logsOpen, setLogsOpen] = useState(false)
  const [legacyOpen, setLegacyOpen] = useState(false)
  const rangeRef = useRef<HTMLDialogElement>(null)
  const logBoxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (rangeOpen) rangeRef.current?.showModal()
  }, [rangeOpen])

  useEffect(() => {
    if (!syncing) {
      setStageIdx(0)
      return
    }
    const timer = window.setInterval(() => {
      setStageIdx((i) => Math.min(SYNC_STAGES.length - 1, i + 1))
    }, 1800)
    return () => clearInterval(timer)
  }, [syncing])

  useEffect(() => {
    if (syncError || run?.status === 'failed') setLogsOpen(true)
  }, [syncError, run?.status])

  useEffect(() => {
    if (logsOpen && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight
    }
  }, [lines, logsOpen])

  async function refresh() {
    if (!api.lossLocalStatus) return
    setLoading(true)
    try {
      const res = await api.lossLocalStatus(14)
      setSummary(res)
      if (res.missingDates.length) {
        setRangeStart(res.missingDates[0])
        setRangeEnd(res.missingDates[res.missingDates.length - 1])
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
  }, [storageMode])

  async function runSync(req: { date?: string; dates?: string[]; startDate?: string; endDate?: string }) {
    if (!api.lossSyncLocal || syncing) return
    setSyncing(true)
    setSyncError('')
    setSyncResult(null)
    try {
      const res = await api.lossSyncLocal(req)
      setSyncResult(res)
      setLastSyncAt(Date.now())
      if (res.failed > 0) {
        const reason = res.results.find((r) => r.status === 'failed')?.reason || '部分日期同步失败'
        setSyncError(reason)
      }
      notify(
        `损耗与停售同步完成：成功 ${res.succeeded} 天，跳过 ${res.skipped} 天${res.failed ? `，失败 ${res.failed} 天` : ''}`,
        res.failed > 0,
      )
      await refresh()
    } catch (e) {
      const msg = message(e)
      setSyncError(msg)
      notify(msg, true)
    } finally {
      setSyncing(false)
    }
  }

  const missingDates = summary?.missingDates ?? []
  const missingCount = missingDates.length
  const syncedCount = summary ? summary.days.filter((d) => d.state === 'synced').length : 0
  const isRunning = syncing || run?.status === 'running'
  const hasError = Boolean(syncError) || run?.status === 'failed'
  const isYesterday = selectedDate === yesterdayText()

  // Extract genuine multi-day numeric series (zero fake points)
  const lossRateSeries = useMemo(
    () =>
      (summary?.days ?? [])
        .map((d) => d.dailyLossRate)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
    [summary],
  )
  const stopRateSeries = useMemo(
    () =>
      (summary?.days ?? [])
        .map((d) => d.dailyStopsaleRate)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
    [summary],
  )

  const statusTone = isRunning ? 'running' : hasError ? 'failed' : syncedCount > 0 || run?.status === 'success' ? 'ok' : 'idle'
  const statusText = isRunning
    ? '进行中'
    : hasError
      ? '同步异常'
      : syncResult && syncResult.failed === 0
        ? '已完成'
        : '待命'

  const progressText = isRunning
    ? SYNC_STAGES[stageIdx]
    : hasError
      ? syncError || run?.step || '执行未完成，请展开日志复核'
      : syncResult
        ? `成功 ${syncResult.succeeded} 天 · 跳过 ${syncResult.skipped} 天`
        : '本地内置引擎 · 就绪'

  return (
    <div className="lossWorkspace">
      {/* Top title & actions */}
      <div className="lossHeadBar">
        <div className="lossHeadTitle">
          <h1>损耗与停售</h1>
          <span className="lossSettleTag">
            结算日 {fmtShortDate(summary?.latestSettledDate)}
          </span>
        </div>
        <div className="ivGapActions">
          <button type="button" disabled={loading || isRunning} onClick={() => void refresh()}>
            <RefreshCw className={loading ? 'animate-spin' : ''} />
            刷新状态
          </button>
          <button type="button" disabled={isRunning} onClick={() => setRangeOpen(true)}>
            <CalendarRange />
            区间补齐
          </button>
          <button
            type="button"
            className="primary"
            disabled={isRunning}
            onClick={() => void runSync({ date: selectedDate })}
          >
            {isRunning ? <LoaderCircle className="animate-spin" /> : <Play />}
            {isRunning ? '同步中…' : isYesterday ? '同步昨日' : `同步 ${selectedDate.slice(5)}`}
          </button>
        </div>
      </div>

      {/* Row 1: 4 KPI cards with genuine sparklines only */}
      <section className="lossKpiGrid" aria-label="损耗与停售核心指标">
        <div className="lossKpiCard">
          <span>单日损耗率</span>
          <div className="lossKpiRow">
            <strong className="mono">{fmtRate(summary?.dailyLossRate ?? null)}</strong>
            <RealMiniSpark values={lossRateSeries} stroke="#E11D48" />
          </div>
        </div>
        <div className="lossKpiCard">
          <span>月累计 MTD 损耗率</span>
          <div className="lossKpiRow">
            <strong className="mono">{fmtRate(summary?.mtdLossRate ?? null)}</strong>
            <RealMiniSpark values={lossRateSeries} stroke="#64748B" />
          </div>
        </div>
        <div className="lossKpiCard">
          <span>单日停售率</span>
          <div className="lossKpiRow">
            <strong className="mono">{fmtRate(summary?.dailyStopsaleRate ?? null)}</strong>
            <RealMiniSpark values={stopRateSeries} stroke="#64748B" />
          </div>
        </div>
        <div className="lossKpiCard">
          <span>停售事件 / 归因</span>
          <div className="lossKpiRow">
            <strong className="mono">
              {summary ? `${summary.stopsaleEventCount} / ${summary.attributionCount}` : '—'}
            </strong>
            {summary && (summary.stopsaleEventCount > 0 || summary.attributionCount > 0) && (
              <div className="lossDotMeter" aria-hidden="true">
                {Array.from({ length: 6 }, (_, i) => (
                  <i
                    key={i}
                    className={i < Math.min(6, summary.stopsaleEventCount + summary.attributionCount) ? 'on' : ''}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Row 2: Single 14-day timeline card */}
      <section className="lossTimelineCard" aria-label="近 14 天同步状态">
        <div className="lossTimelineHead">
          <b>近 14 天</b>
          <div className="lossLegend">
            <span><Check />已同步</span>
            <span className="warn"><AlertCircle />待补齐</span>
          </div>
        </div>
        {summary && summary.days.length > 0 && (
          <div className="lossDayStrip" role="group" aria-label="近14天损耗与停售日期">
            {summary.days.map((d) => (
              <button
                key={d.date}
                type="button"
                className={`ivDayTile ${d.state}${d.date === selectedDate ? ' active' : ''}`}
                onClick={() => onSelectDate(d.date)}
                title={
                  d.state === 'synced'
                    ? `${d.date} 损耗 ${fmtRate(d.dailyLossRate)} / 停售 ${fmtRate(d.dailyStopsaleRate)}`
                    : d.state === 'skipped'
                      ? `${d.date} ${d.note || '未出账跳过'}`
                      : `${d.date} 待补齐`
                }
              >
                <span className="mono">{d.date.slice(5)}</span>
                <em>
                  {d.state === 'synced' ? (
                    <Check />
                  ) : d.state === 'skipped' ? (
                    '跳过'
                  ) : (
                    <AlertCircle />
                  )}
                </em>
              </button>
            ))}
          </div>
        )}
        {missingCount > 0 && (
          <div className="lossGapFoot">
            <span className="lossGapHint">
              <AlertCircle />
              近 14 天待补齐 <b className="isRed">{missingCount} 天</b>
              <small className="mono">
                {missingDates[0].slice(5)} – {missingDates[missingDates.length - 1].slice(5)}
              </small>
            </span>
            <button
              type="button"
              className="quiet lossGapAction"
              disabled={isRunning}
              onClick={() => void runSync({ dates: missingDates })}
            >
              按序补齐全部缺口
              <ArrowRight />
            </button>
          </div>
        )}
      </section>

      {/* Row 3: 4 business status cards (zero 99 snapshot / zero engineering jargon) */}
      <section className="lossBizGrid" aria-label="业务数据核验状态">
        <article className="lossBizCard">
          <div className="lossBizTop">
            <span>01 停售明细</span>
            <Layers />
          </div>
          <strong>
            {summary?.latestSettledDate
              ? `停售事件 ${summary.stopsaleEventCount} 项`
              : '待同步'}
          </strong>
          <small>
            {summary?.latestSettledDate ? '已同步缺货隔离' : '同步后自动识别缺货隔离'}
          </small>
        </article>

        <article className="lossBizCard">
          <div className="lossBizTop">
            <span>02 损耗归因</span>
            <TrendingUp />
          </div>
          <strong>
            {summary?.dailyLossRate !== null && summary?.dailyLossRate !== undefined
              ? `单日损耗率 ${fmtRate(summary.dailyLossRate)}`
              : '—'}
          </strong>
          <small>
            {summary && summary.attributionCount > 0
              ? `高报损物料 ${summary.attributionCount} 项已核验`
              : '同步后展示高报损归因明细'}
          </small>
        </article>

        <article className="lossBizCard">
          <div className="lossBizTop">
            <span>03 本地账本</span>
            <Database />
          </div>
          <strong>已入库 {syncedCount} 天</strong>
          <small>最近结算日 {fmtShortDate(summary?.latestSettledDate)}</small>
        </article>

        <article className="lossBizCard">
          <div className="lossBizTop">
            <span>04 审单联动</span>
            <Activity />
          </div>
          <strong>{summary?.latestSettledDate ? '最新规则已生效' : '等待同步联动'}</strong>
          <small>
            {summary?.latestSettledDate
              ? '本地审单已应用停售与损耗数据'
              : '入库后自动注入本地四维审单'}
          </small>
        </article>
      </section>

      {/* Row 4: 3-column hairline status bar (zero .py script name, zero squashed crown) */}
      <section className="lossExecBar" aria-label="同步执行状态">
        <div className="lossExecCell">
          <span className="lossExecLabel">
            <Clock3 />
            最近同步
          </span>
          <div className="lossExecVal">
            <strong className="mono">{fmtRunStamp(lastSyncAt ?? run?.at)}</strong>
            <small>结算日 {fmtShortDate(summary?.latestSettledDate)}</small>
          </div>
        </div>

        <div className="lossExecCell">
          <span className="lossExecLabel">
            <Activity />
            同步状态
          </span>
          <div className="lossExecVal">
            <span className={`lossStatusDot ${statusTone}`} aria-hidden="true" />
            <strong className={statusTone === 'failed' ? 'isRed' : ''}>{statusText}</strong>
            <small className="mono">{selectedDate.slice(5)}</small>
          </div>
        </div>

        <div className={`lossExecCell lossProgressCell ${isRunning ? 'running' : ''}`}>
          {isRunning && <span className="lossShimmerRail" aria-hidden="true" />}
          <span className="lossExecLabel">
            <FileText />
            执行进度
          </span>
          <div className="lossExecVal spread">
            <span className={`lossProgressText ${isRunning ? 'shimmer' : hasError ? 'isRed' : ''}`}>
              {progressText}
            </span>
            {isRunning && (
              <svg className="lossThinSpin" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8" r="6" fill="none" stroke="#E6E8EC" strokeWidth="1.5" />
                <path d="M8 2 A6 6 0 0 1 14 8" fill="none" stroke="#111315" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            )}
          </div>
        </div>
      </section>

      {/* Row 5: Default-collapsed 1-line execution log bar */}
      <section className="lossLogBar">
        <div className="lossLogSummary">
          <button
            type="button"
            className="lossLogToggle"
            aria-expanded={logsOpen}
            onClick={() => setLogsOpen((v) => !v)}
          >
            <FileText />
            <span>
              执行日志 · {hasError ? '异常' : '正常'}
              {lines.length > 0 ? ` (${lines.length} 行)` : ''}
            </span>
          </button>
          <div className="lossLogActions">
            <button
              type="button"
              className="quiet"
              onClick={() => setLogsOpen((v) => !v)}
            >
              {logsOpen ? '收起日志' : '展开日志'}
              {logsOpen ? <ChevronUp /> : <ChevronDown />}
            </button>
            {onDiagnose && (
              <button type="button" className="quiet" onClick={onDiagnose}>
                <Stethoscope />
                生成诊断包
              </button>
            )}
            {logsOpen && onClearLogs && lines.length > 0 && (
              <button type="button" className="quiet" disabled={isRunning} onClick={onClearLogs}>
                <Trash2 />
                清空
              </button>
            )}
          </div>
        </div>

        {logsOpen && (
          <div ref={logBoxRef} className="lossLogBody" role="log" aria-live="polite">
            {syncError && <div className="lossLogLine err">{syncError}</div>}
            {lines.length === 0 && !syncError ? (
              <div className="lossLogMuted">当前暂无运行日志</div>
            ) : (
              lines.map((l, i) => (
                <div key={i} className={`lossLogLine ${l.kind}`}>
                  <time className="mono">{new Date(l.at).toTimeString().slice(0, 8)}</time>
                  <span>{l.text}</span>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* Optional collapsed legacy Google Sheets compatibility drawer */}
      {storageMode === 'google_sheets' && legacyCloudSection && (
        <section className="lossLegacyFold">
          <button
            type="button"
            className="lossLegacyToggle"
            aria-expanded={legacyOpen}
            onClick={() => setLegacyOpen((v) => !v)}
          >
            <span>旧云表兼容同步（可选）</span>
            <span>
              {legacyOpen ? '收起' : '展开'}
              {legacyOpen ? <ChevronUp /> : <ChevronDown />}
            </span>
          </button>
          {legacyOpen && <div className="lossLegacyBody">{legacyCloudSection}</div>}
        </section>
      )}

      {rangeOpen && (
        <dialog
          ref={rangeRef}
          className="onbDialog"
          onCancel={() => setRangeOpen(false)}
          aria-label="损耗与停售区间补齐"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              setRangeOpen(false)
              void runSync({ startDate: rangeStart, endDate: rangeEnd })
            }}
          >
            <div className="onbDialogHead">
              <h2>损耗与停售区间补齐</h2>
              <button type="button" className="quiet" aria-label="关闭" onClick={() => setRangeOpen(false)}>
                <X />
              </button>
            </div>
            <div className="ivRangeFields">
              <label className="onbField">
                <span className="onbLabel">开始日期</span>
                <input
                  type="date"
                  required
                  value={rangeStart}
                  max={yesterdayText()}
                  onChange={(e) => setRangeStart(e.target.value)}
                />
              </label>
              <label className="onbField">
                <span className="onbLabel">结束日期</span>
                <input
                  type="date"
                  required
                  value={rangeEnd}
                  max={yesterdayText()}
                  onChange={(e) => setRangeEnd(e.target.value)}
                />
              </label>
            </div>
            <p className="miniDialogHint">
              按日期顺序串行执行，遇未出账或无归档日期安全标记跳过，不写脏数。
            </p>
            <div className="onbDialogActions">
              <button type="button" onClick={() => setRangeOpen(false)}>
                取消
              </button>
              <button type="submit" className="primary" disabled={isRunning}>
                开始补齐
              </button>
            </div>
          </form>
        </dialog>
      )}
    </div>
  )
}
