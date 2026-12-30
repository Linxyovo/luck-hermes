import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ChartNoAxesCombined,
  CircleX,
  ClipboardCheck,
  Cloud,
  Database,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import { api, message } from '../api'
import type { Notify } from '../chrome'
import type { LossStatus } from '../../shared/types'
import './loss-status.css'

const slices = ['A', 'B', 'C'] as const

function rate(value: number | null) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) + '%' : '—'
}

function stamp(value: string | null | undefined) {
  if (!value) return '—'
  return value.replace('T', ' ').slice(0, 19)
}

type Tone = 'ok' | 'warn' | 'bad' | 'muted'

function isLossStatusData(value: unknown): value is LossStatus {
  if (!value || typeof value !== 'object') return false
  const data = value as Record<string, unknown>
  return ['stop_sale', 'material_loss', 'cloud_ledger', 'snapshot_99'].every(
    (key) => data[key] && typeof data[key] === 'object',
  )
}

function Card({
  index,
  title,
  tone,
  state,
  icon: Icon,
  children,
}: {
  index: string
  title: string
  tone: Tone
  state: string
  icon: typeof ChartNoAxesCombined
  children: ReactNode
}) {
  return (
    <article className={'lossCard tone-' + tone}>
      <div className="lossCardTop">
        <span className="lossCardIndex">{index}</span>
        <h3>
          <Icon />
          {title}
        </h3>
        <span className="lossLight">
          <i />
          {state}
        </span>
      </div>
      <div className="lossCardBody">{children}</div>
    </article>
  )
}

function SkeletonCard({ index, title }: { index: string; title: string }) {
  return (
    <article className="lossCard tone-muted lossSkeleton">
      <div className="lossCardTop">
        <span className="lossCardIndex">{index}</span>
        <h3>{title}</h3>
        <span className="lossLight">
          <i />
          读取中
        </span>
      </div>
      <div className="lossCardBody">
        <div className="lossSkeletonLine" />
        <div className="lossSkeletonLine short" />
      </div>
    </article>
  )
}

export function LossStatusPanel({
  notify,
  lastExitCode,
  lossSheetConfigured = true,
}: {
  notify?: Notify
  lastExitCode?: number | null
  lossSheetConfigured?: boolean
}) {
  const [status, setStatus] = useState<LossStatus>()
  const [loading, setLoading] = useState(false)
  const [cloudChecked, setCloudChecked] = useState(false)
  const [error, setError] = useState('')
  const [checkedAt, setCheckedAt] = useState<number>()

  const sequence = useRef(0)
  async function check(checkCloud: boolean) {
    const id = ++sequence.current
    setLoading(true)
    setStatus(undefined)
    setCloudChecked(false)
    setCheckedAt(undefined)
    setError('')
    try {
      const data = await api.lossStatusCheck({
        ...(checkCloud && lossSheetConfigured ? { checkCloud: true } : {}),
        ...(lastExitCode === 10 ? { lastExitCode: 10 } : {}),
      })
      if (id !== sequence.current) return
      if (!isLossStatusData(data)) throw Error('体检响应缺少状态块 · 请点击刷新重试')
      setStatus(data)
      setCloudChecked(checkCloud)
      setCheckedAt(Date.now())
    } catch (e) {
      if (id !== sequence.current) return
      const text = message(e)
      setError(text)
      notify?.(text, true)
    } finally {
      if (id === sequence.current) setLoading(false)
    }
  }

  useEffect(() => {
    void check(false)
    return () => { sequence.current++ }
  }, [lastExitCode, lossSheetConfigured])

  const stop = status?.stop_sale
  const material = status?.material_loss
  const ledger = status?.cloud_ledger
  const snapshot = status?.snapshot_99

  const wrongDate = stop?.label?.includes('日期不符')
  const stopTone: Tone = stop?.status === 'ok' ? 'ok' : stop?.status === 'missing' || wrongDate ? 'bad' : 'muted'
  const zeroDay = stop?.status === 'ok' && stop.label === '已核实零停售'
  const stopState = zeroDay ? '零停售' : stop?.status === 'ok' ? '已完成' : stop?.status === 'missing' ? '缺失文件' : wrongDate ? '日期异常' : '待核对'

  const materialTone: Tone =
    material?.status === 'ok' ? 'ok' : material?.status === 'unbilled_skip' ? 'warn' : 'bad'
  const materialState =
    material?.status === 'ok'
      ? '已出账完整'
      : material?.status === 'unbilled_skip'
        ? '昨日尚未出账'
        : material?.status === 'error' ? '待复核' : '采集失败或缺失'

  const missingDay = cloudChecked && ledger?.reason === '云端台账未找到对应结算日'
  const ledgerTone: Tone = missingDay || ledger?.source === 'snapshot' ? 'warn' : ledger?.status === 'ok' ? 'ok' : 'muted'
  const ledgerState = missingDay ? '待入账' : ledger?.source === 'snapshot' ? '快照参考' : ledger?.status === 'ok' ? '已同步' : cloudChecked ? '暂不可用' : '待核云端'

  const target = material?.settled_date || ledger?.settled_date
  const end = snapshot?.date_range?.[1]
  const stale = snapshot?.status === 'ok' && target && end && end < target
  const snapshotTone: Tone =
    stale ? 'warn' : snapshot?.status === 'ok' ? 'ok' : cloudChecked ? 'warn' : 'muted'
  const snapshotState = stale ? '待刷新' : snapshot?.status === 'ok' ? '已读取' : cloudChecked ? '不可用' : '待核云端'

  return (
    <section className="lossPanelCard">
      <div className="lossPanelHead">
        <div className="lossPanelTitle">
          <h2>今日状态体检</h2>
        </div>
        <div className="lossHeadActions">
          {checkedAt && (
            <span className="lossCheckedAt">上次体检 {new Date(checkedAt).toTimeString().slice(0, 8)}</span>
          )}
          <button
            className="lossRefresh"
            disabled={loading}
            onClick={() => void check(true)}
            title="只读刷新四格状态，并核验云端台账与 99 快照"
          >
            <RefreshCw className={loading ? 'animate-spin' : ''} />
            {loading ? '体检中…' : '刷新体检'}
          </button>
        </div>
      </div>

      {error && (
        <div className="lossPanelError" role="alert">
          <CircleX />
          {error}
        </div>
      )}

      {!status ? (
        error ? (
          <div className="lossGrid" role="status">
            <Card
              index="01"
              title="停售看板 (1/2)"
              tone="bad"
              state="体检失败"
              icon={ChartNoAxesCombined}
            >
              <div className="lossFailedText">体检失败 · 请点击刷新重试</div>
            </Card>
            <Card index="02" title="物料损耗 (2/2)" tone="bad" state="体检失败" icon={ClipboardCheck}>
              <div className="lossFailedText">体检失败 · 请点击刷新重试</div>
            </Card>
            <Card index="03" title="云端台账" tone="bad" state="体检失败" icon={Cloud}>
              <div className="lossFailedText">体检失败 · 请点击刷新重试</div>
            </Card>
            <Card index="04" title="99_看板快照" tone="bad" state="体检失败" icon={Database}>
              <div className="lossFailedText">体检失败 · 请点击刷新重试</div>
            </Card>
          </div>
        ) : (
          <div className="lossGrid">
            <SkeletonCard index="01" title="停售看板 (1/2)" />
            <SkeletonCard index="02" title="物料损耗 (2/2)" />
            <SkeletonCard index="03" title="云端台账" />
            <SkeletonCard index="04" title="99_看板快照" />
          </div>
        )
      ) : (
        <div className="lossGrid">
          <Card
            index="01"
            title="停售看板 (1/2)"
            tone={stopTone}
            state={stopState}
            icon={ChartNoAxesCombined}
          >
            {stop && (
              <>
                <div className="lossSlices">
                  {slices.map((key) => (
                    <span key={key} className={stop.slices[key] ? 'on' : ''}>
                      <i />
                      切片 {key}
                      <b>{stop.slices[key] ? '就绪' : '缺失'}</b>
                    </span>
                  ))}
                </div>
                <div className="lossPair">
                  <span>
                    商品明细 <b>{stop.item_rows}</b> 行
                  </span>
                  <span>
                    货物明细 <b>{stop.goods_rows}</b> 行
                  </span>
                </div>
                {stop.missing_files.length ? (
                  <div className="lossMissing">缺失：{stop.missing_files.join('、')}</div>
                ) : (
                  <div className="lossNote">
                    {zeroDay ? '两项停售率为 0，四类明细均为空' : stop.status === 'ok' ? 'A / B / C 切片与明细齐备' : stop.label}
                  </div>
                )}
              </>
            )}
          </Card>

          <Card
            index="02"
            title="物料损耗 (2/2)"
            tone={materialTone}
            state={materialState}
            icon={ClipboardCheck}
          >
            {material && (
              <>
                <div className="lossMainMeta">
                  结算日 <b>{material.settled_date || '—'}</b>
                </div>
                {material.status === 'ok' ? (
                  <>
                  <div className="lossRowsBadge">
                    <span>
                      单日 <b>{material.daily_rows}</b> 行
                    </span>
                    <span>
                      月累计 <b>{material.mtd_rows}</b> 行
                    </span>
                  </div>
                  {material.daily_rate != null && material.mtd_rate != null && (
                    <div className="lossNote">剔去冰 · 单日 {rate(material.daily_rate)} · 月累计 {rate(material.mtd_rate)}</div>
                  )}
                  </>
                ) : material.status === 'unbilled_skip' ? (
                  <div className="lossAmberNote">
                    安全跳过 · exit 10
                    <small>{material.missing_files.length ? '缺：' + material.missing_files.join('、') : '未写脏数，等待出账'}</small>
                  </div>
                ) : (
                  <div className="lossMissing">
                    {material.missing_files.length
                      ? '缺失：' + material.missing_files.join('、')
                      : material.label}
                  </div>
                )}
              </>
            )}
          </Card>

          <Card index="03" title="云端台账" tone={ledgerTone} state={ledgerState} icon={Cloud}>
            {ledger && ledger.status === 'ok' ? (
              <>
                <div className="lossMainMeta">
                  结算日 <b>{ledger.settled_date || '—'}</b>
                </div>
                <div className="lossRates">
                  <div>
                    <span>单日剔去冰损耗率</span>
                    <b>{rate(ledger.daily_loss_rate)}</b>
                  </div>
                  <div>
                    <span>月累计剔去冰损耗率</span>
                    <b>{rate(ledger.mtd_loss_rate)}</b>
                  </div>
                  <div>
                    <span>单日 SKU 停售率</span>
                    <b>{rate(ledger.daily_stopsale_rate)}</b>
                  </div>
                  <div>
                    <span>月累计 SKU 停售率</span>
                    <b>{rate(ledger.mtd_stopsale_rate)}</b>
                  </div>
                </div>
              </>
            ) : (
              <div className="lossCloudHint">
                <ShieldCheck />
                {!lossSheetConfigured
                  ? cloudChecked
                    ? '未配置损耗台账 Spreadsheet ID · 请到系统设置完善门店档案'
                    : '本地体检 · 点击刷新核云端'
                  : cloudChecked
                    ? missingDay ? `台账可读，尚无 ${ledger?.settled_date} 的结算记录` : ledger?.reason || '未能核对云端台账，请重试'
                    : '本地体检 · 点击刷新核云端'}
              </div>
            )}
          </Card>

          <Card index="04" title="99_看板快照" tone={snapshotTone} state={snapshotState} icon={Database}>
            {snapshot && snapshot.status === 'ok' ? (
              <div className="lossSnapMeta">
                <span>
                  刷新时间 <b>{stamp(snapshot.updated_at)}</b>
                </span>
                <span>
                  覆盖区间 <b>{snapshot.date_range ? snapshot.date_range.join(' → ') : '—'}</b>
                </span>
                <span>
                  分块数 <b>{snapshot.chunks}</b>
                </span>
              </div>
            ) : (
              <div className="lossReason">
                <span>
                  {cloudChecked && !lossSheetConfigured
                    ? '未配置损耗台账 Spreadsheet ID · 无法核验云端快照'
                    : snapshot?.reason || '尚未读取快照元信息'}
                </span>
                {!cloudChecked && lossSheetConfigured && (
                  <small>点击「刷新体检」核验云端 99 快照</small>
                )}
                {cloudChecked && !lossSheetConfigured && (
                  <small>请到系统设置填写损耗台账 Spreadsheet ID 后重试</small>
                )}
              </div>
            )}
          </Card>
        </div>
      )}
    </section>
  )
}
