import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CalendarRange,
  Check,
  Database,
  LoaderCircle,
  Play,
  RefreshCw,
  X,
} from 'lucide-react'
import { yesterdayText } from '../../shared/checkpoints'
import type { InventoryGapReport, InventoryRangeResult } from '../../shared/localDb'
import type { StorageMode } from '../../shared/types'
import { api, message } from '../api'
import type { Notify } from '../chrome'
import { LeapInventoryPanel } from '../components/LeapInventoryPanel'
import './inventory.css'
import '../components/leap-inventory.css'

export function Inventory({
  notify,
  openSettings,
  initialDate,
  storageMode = 'local_only',
  onApplySuccess,
}: {
  notify: Notify
  openSettings?: () => void
  initialDate?: string
  storageMode?: StorageMode
  onApplySuccess?: () => void
}) {
  const [date, setDate] = useState(initialDate || yesterdayText)
  const [gaps, setGaps] = useState<InventoryGapReport | null>(null)
  const [loadingGaps, setLoadingGaps] = useState(false)
  const [batchRunning, setBatchRunning] = useState(false)
  const [batchResult, setBatchResult] = useState<InventoryRangeResult | null>(null)
  const [rangeOpen, setRangeOpen] = useState(false)
  const [rangeStart, setRangeStart] = useState(yesterdayText)
  const [rangeEnd, setRangeEnd] = useState(yesterdayText)
  const rangeDialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (initialDate) setDate(initialDate)
  }, [initialDate])

  useEffect(() => {
    if (rangeOpen) rangeDialogRef.current?.showModal()
  }, [rangeOpen])

  async function refreshGaps() {
    if (!api.inventoryDetectGaps) return
    setLoadingGaps(true)
    try {
      const report = await api.inventoryDetectGaps(14)
      setGaps(report)
      if (report.missingDates.length > 0) {
        setRangeStart(report.missingDates[0])
        setRangeEnd(report.missingDates[report.missingDates.length - 1])
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setLoadingGaps(false)
    }
  }

  useEffect(() => {
    void refreshGaps()
  }, [storageMode])

  async function runSequentialSync(dates: string[]) {
    if (!api.inventorySyncRange || batchRunning || !dates.length) return
    setBatchRunning(true)
    setBatchResult(null)
    try {
      const res = await api.inventorySyncRange({ dates })
      setBatchResult(res)
      notify(
        `批量补齐完成：成功 ${res.succeeded} 天，无单跳过 ${res.skipped} 天${res.failed ? `，失败 ${res.failed} 天` : ''}`,
        res.failed > 0,
      )
      await refreshGaps()
      onApplySuccess?.()
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBatchRunning(false)
    }
  }

  async function runCustomRange(e: React.FormEvent) {
    e.preventDefault()
    if (!api.inventorySyncRange || batchRunning) return
    setRangeOpen(false)
    setBatchRunning(true)
    setBatchResult(null)
    try {
      const res = await api.inventorySyncRange({ startDate: rangeStart, endDate: rangeEnd })
      setBatchResult(res)
      notify(
        `区间补齐完成：成功 ${res.succeeded} 天，无单跳过 ${res.skipped} 天${res.failed ? `，失败 ${res.failed} 天` : ''}`,
        res.failed > 0,
      )
      await refreshGaps()
      onApplySuccess?.()
    } catch (e) {
      notify(message(e), true)
    } finally {
      setBatchRunning(false)
    }
  }

  const missingCount = gaps?.missingDates.length ?? 0

  return (
    <div className="ivPage">
      {/* 14-day overview & gap strip */}
      <section className="ivGapShell">
        <div className="ivStatsRow">
          <div className="ivStatCard">
            <span>近 14 天已同步</span>
            <strong className="mono">{gaps ? `${gaps.stats.syncedDays} / 14` : '—'}</strong>
          </div>
          <div className="ivStatCard">
            <span>实盘物料记录</span>
            <strong className="mono">{gaps ? gaps.stats.inventoryRows : '—'}</strong>
          </div>
          <div className="ivStatCard">
            <span>损耗台账天数</span>
            <strong className="mono">{gaps ? gaps.stats.lossRows : '—'}</strong>
          </div>
          <div className="ivStatCard">
            <span>短配与停售异动</span>
            <strong className={'mono' + ((gaps?.stats.anomalyCount ?? 0) > 0 ? ' isRed' : '')}>
              {gaps ? gaps.stats.anomalyCount : '—'}
            </strong>
          </div>
        </div>

        <div className={'ivGapBanner' + (missingCount > 0 ? ' hasGap' : '')}>
          <div className="ivGapInfo">
            {missingCount > 0 ? <AlertTriangle className="isRed" /> : <Database />}
            <div>
              <b>
                {missingCount > 0
                  ? `检测到最近漏同步 ${missingCount} 天`
                  : '近 14 天盘点流水连续完整'}
              </b>
              {missingCount > 0 && (
                <small className="mono">
                  待补齐：{gaps!.missingDates.slice(0, 5).map((d) => d.slice(5)).join('、')}
                  {missingCount > 5 ? ` 等 ${missingCount} 天` : ''}
                </small>
              )}
            </div>
          </div>
          <div className="ivGapActions">
            <button
              type="button"
              disabled={loadingGaps || batchRunning}
              onClick={() => void refreshGaps()}
            >
              <RefreshCw className={loadingGaps ? 'animate-spin' : ''} />
              刷新缺口
            </button>
            <button
              type="button"
              disabled={batchRunning}
              onClick={() => setRangeOpen(true)}
            >
              <CalendarRange />
              自选日期区间
            </button>
            {missingCount > 0 && (
              <button
                type="button"
                className="primary"
                disabled={batchRunning}
                onClick={() => void runSequentialSync(gaps!.missingDates)}
              >
                {batchRunning ? <LoaderCircle className="animate-spin" /> : <Play />}
                {batchRunning ? '按序补齐中…' : '一键按序补齐'}
              </button>
            )}
          </div>
        </div>

        {gaps && gaps.days.length > 0 && (
          <div className="ivDayGrid" role="group" aria-label="近14天同步状态">
            {gaps.days.map((d) => {
              const selected = d.date === date
              return (
                <button
                  key={d.date}
                  type="button"
                  className={`ivDayTile ${d.state}${selected ? ' active' : ''}`}
                  title={
                    d.state === 'synced'
                      ? `${d.date} 已同步（实盘 ${d.inventoryRows} / 订货 ${d.orderRows}）`
                      : d.state === 'skipped'
                        ? `${d.date} ${d.note || '无单据跳过'}`
                        : `${d.date} 待补齐`
                  }
                  onClick={() => setDate(d.date)}
                >
                  <span className="mono">{d.date.slice(5)}</span>
                  <em>
                    {d.state === 'synced' ? (
                      <>
                        <Check />
                        已同步
                      </>
                    ) : d.state === 'skipped' ? (
                      '无单跳过'
                    ) : (
                      '! 待补齐'
                    )}
                  </em>
                </button>
              )
            })}
          </div>
        )}

        {batchResult && (
          <div className="ivBatchSummary" role="status">
            <span>
              批处理汇总：共 <b className="mono">{batchResult.total}</b> 天 · 成功{' '}
              <b className="mono">{batchResult.succeeded}</b> · 无单跳过{' '}
              <b className="mono">{batchResult.skipped}</b>
              {batchResult.failed > 0 && (
                <>
                  {' '}
                  · 失败 <b className="mono isRed">{batchResult.failed}</b>
                </>
              )}
            </span>
            <div className="ivBatchChips">
              {batchResult.results.map((r) => (
                <span key={r.date} className={`ivBatchChip ${r.status} mono`} title={r.reason || ''}>
                  {r.date.slice(5)}{' '}
                  {r.status === 'succeeded'
                    ? `✓${r.rows}`
                    : r.status === 'skipped'
                      ? '跳过'
                      : '失败'}
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      <LeapInventoryPanel
        notify={notify}
        openSettings={openSettings}
        date={date}
        storageMode={storageMode}
        hideLedgerStrip
        onDateChange={setDate}
        onApplySuccess={() => {
          void refreshGaps()
          onApplySuccess?.()
        }}
      />

      {rangeOpen && (
        <dialog
          ref={rangeDialogRef}
          className="onbDialog"
          onCancel={() => setRangeOpen(false)}
          aria-label="自选日期区间补齐"
        >
          <form onSubmit={runCustomRange}>
            <div className="onbDialogHead">
              <h2>自选日期区间补齐</h2>
              <button
                type="button"
                className="quiet"
                aria-label="关闭"
                onClick={() => setRangeOpen(false)}
              >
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
              按日期升序逐日串行补齐；若某日 LEAP 无任何单据将自动标记跳过，不写入假 0 行。
            </p>
            <div className="onbDialogActions">
              <button type="button" onClick={() => setRangeOpen(false)}>
                取消
              </button>
              <button type="submit" className="primary" disabled={batchRunning}>
                开始按序补齐
              </button>
            </div>
          </form>
        </dialog>
      )}
    </div>
  )
}
