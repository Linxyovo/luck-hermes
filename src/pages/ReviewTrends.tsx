import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FileWarning,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import {
  DEFAULT_REVIEW_CONFIG,
  clampPercent,
  computeComboChart,
  computeSparkline,
  filterTrendItems,
  formatDelta,
  formatMetricCompact,
  type ReviewCadenceMode,
  type ReviewEngineConfig,
  type ReviewFilterTab,
  type ReviewSnapshotResult,
  type TrendItem,
} from '../../shared/review'
import { api, message } from '../api'
import type { Notify } from '../chrome'
import './review.css'

type DrawerTab = 'urgent' | 'lock_zero' | 'short_shipped' | 'bakery' | null

type Props = {
  result: ReviewSnapshotResult | null
  loading: boolean
  query: string
  notify?: Notify
  onRefresh: () => void
  onClearQuery: () => void
  onNavigate: (page: 'inventory' | 'settings') => void
}

const FLAG_META: Record<string, { label: string; cls: string }> = {
  stopsale: { label: '缺货隔离', cls: 'stopsale' },
  exit: { label: '自然退场', cls: 'exit' },
  takeover: { label: '接棒预警', cls: 'takeover' },
  high_waste: { label: '报损高', cls: 'waste' },
  stagnant: { label: '压仓', cls: 'stagnant' },
}

const BAKERY_STATUS_LABEL: Record<string, string> = {
  low_stock: '偏低',
  ok: '正常',
  near_cap: '临上限',
  over_cap: '超上限',
}

function DeltaReadout({
  deltaPct,
  dir,
  large = false,
}: {
  deltaPct: number | null
  dir: TrendItem['trend_dir']
  large?: boolean
}) {
  const d = formatDelta(deltaPct, dir)
  return (
    <span className={`rvDelta tone-${d.tone} ${large ? 'lg' : ''}`}>
      {d.arrow === 'up' && (
        <svg className="rvTri" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M5 1.5 L9 8.5 L1 8.5 Z" />
        </svg>
      )}
      {d.arrow === 'down' && (
        <svg className="rvTri" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 1.5 L9 1.5 L5 8.5 Z" />
        </svg>
      )}
      {d.text}
    </span>
  )
}

function Sparkline({ item }: { item: TrendItem }) {
  const w = 192
  const h = 44
  const geo = useMemo(
    () => computeSparkline(item.series, item.baseline_rate, w, h, 7),
    [item.series, item.baseline_rate],
  )
  const stroke =
    item.trend_dir === 'up'
      ? '#E11D48'
      : item.trend_dir === 'down'
        ? '#64748B'
        : '#BCC6D3'

  return (
    <svg
      className="rvSpark"
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {geo.baselineY !== null && (
        <line
          x1={0}
          x2={w}
          y1={geo.baselineY}
          y2={geo.baselineY}
          stroke="#D9DEE5"
          strokeWidth="0.9"
          strokeDasharray="3 4"
        />
      )}
      {geo.path && (
        <>
          <path
            d={geo.path}
            fill="none"
            stroke={stroke}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx={geo.lastX} cy={geo.lastY} r="2.6" fill={stroke} />
        </>
      )}
    </svg>
  )
}

function ComboChart({ item }: { item: TrendItem }) {
  const box = { left: 38, right: 326, top: 36, bottom: 206 }
  const geo = useMemo(() => computeComboChart(item.series, box), [item.series])

  if (!item.series.length) {
    return <div className="rvChartEmpty">暂无序列数据</div>
  }

  return (
    <svg
      className="rvComboSvg"
      viewBox="0 0 340 236"
      role="img"
      aria-label={`${item.name} 实耗趋势图`}
    >
      {geo.ticks.map((t, idx) => (
        <g key={idx}>
          <line
            x1={box.left}
            x2={box.right}
            y1={t.y}
            y2={t.y}
            stroke={idx === 0 ? '#D8DDE4' : '#E2E6EB'}
            strokeWidth="0.9"
            strokeDasharray={idx === 0 ? undefined : '3 4'}
          />
          <text
            x={box.left - 8}
            y={t.y + 3.5}
            textAnchor="end"
            fill="#94A3B8"
            fontSize="11"
          >
            {t.label}
          </text>
        </g>
      ))}
      {geo.bars.map((b, i) => (
        <g key={i}>
          <rect
            x={b.x}
            y={b.y}
            width={b.width}
            height={Math.max(0, b.height)}
            rx="3"
            fill="#EDF0F4"
          />
          <text
            x={b.cx}
            y={box.bottom + 20}
            textAnchor="middle"
            fill="#64748B"
            fontSize="12"
          >
            {b.label}
          </text>
          <text
            x={b.cx}
            y={Math.max(24, b.y - 10)}
            textAnchor="middle"
            fill="#111315"
            fontSize="12"
            fontWeight="600"
          >
            {b.valueLabel}
          </text>
          {b.waste > 0 && (
            <g>
              <rect
                x={Math.max(box.left - 6, Math.min(336 - 46, b.cx - 23))}
                y={Math.max(2, b.y - 36)}
                width="46"
                height="17"
                rx="4"
                fill="#FFF0F3"
              />
              <text
                x={Math.max(box.left + 17, Math.min(336 - 23, b.cx))}
                y={Math.max(14, b.y - 24)}
                textAnchor="middle"
                fill="#E11D48"
                fontSize="10.5"
                fontWeight="600"
              >
                {b.wasteLabel}
              </text>
            </g>
          )}
        </g>
      ))}
      <path
        d={geo.linePath}
        fill="none"
        stroke="#111315"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {geo.bars.map((b, i) =>
        b.isLast ? (
          <circle
            key={i}
            cx={b.cx}
            cy={b.y}
            r="4.8"
            fill="#E11D48"
            stroke="#FFFFFF"
            strokeWidth="1.45"
          />
        ) : (
          <circle
            key={i}
            cx={b.cx}
            cy={b.y}
            r="3.5"
            fill="#FFFFFF"
            stroke="#111315"
            strokeWidth="1.65"
          />
        ),
      )}
    </svg>
  )
}

function previewNames(items: { name: string }[]): string {
  if (!items.length) return '当前无待办'
  return items
    .slice(0, 3)
    .map((x) => x.name)
    .join(' · ')
}

function hasTransit(text: string): boolean {
  const t = text.trim()
  return Boolean(t && t !== '—' && t !== '0' && t !== '-')
}

function splitRateDisplay(display: string): { num: string; unit: string } {
  const m = /^([0-9.,<>+\-]+)\s*(.*)$/.exec(display.trim())
  if (!m) return { num: display, unit: '' }
  return { num: m[1], unit: m[2] }
}

export function ReviewTrends({
  result,
  loading,
  query,
  notify,
  onRefresh,
  onClearQuery,
  onNavigate,
}: Props) {
  const [tab, setTab] = useState<ReviewFilterTab>('anomaly')
  const [cadence, setCadence] = useState<ReviewCadenceMode>('daily')
  const [category, setCategory] = useState('')
  const [drawer, setDrawer] = useState<DrawerTab>(null)
  const [selectedId, setSelectedId] = useState<string>('')
  const [configOpen, setConfigOpen] = useState(false)
  const [configSaving, setConfigSaving] = useState(false)
  const [cfg, setCfg] = useState<ReviewEngineConfig>(DEFAULT_REVIEW_CONFIG)
  const [excludeText, setExcludeText] = useState(DEFAULT_REVIEW_CONFIG.excludeAnomalyCategories.join('、'))

  useEffect(() => {
    if (!api.reviewGetConfig) return
    void api.reviewGetConfig().then((c) => {
      setCfg(c)
      setExcludeText(c.excludeAnomalyCategories.join('、'))
    }).catch(() => {})
  }, [])

  async function saveConfig() {
    if (!api.reviewSaveConfig || configSaving) return
    setConfigSaving(true)
    try {
      const cats = excludeText
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      const saved = await api.reviewSaveConfig({
        ...cfg,
        excludeAnomalyCategories: cats,
      })
      setCfg(saved)
      setExcludeText(saved.excludeAnomalyCategories.join('、'))
      setConfigOpen(false)
      notify?.('审单与趋势参数已更新')
      onRefresh()
    } catch (e) {
      notify?.(message(e), true)
    } finally {
      setConfigSaving(false)
    }
  }

  const snapshot = result?.ok ? result.snapshot : null

  const categories = useMemo(() => {
    if (!snapshot) return []
    const set = new Set<string>()
    for (const item of snapshot.trend_items) {
      if (cadence === 'daily' && item.cadence !== 'daily') continue
      if (item.category) set.add(item.category)
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }, [snapshot, cadence])

  const counts = useMemo(() => {
    if (!snapshot) {
      return { anomaly: 0, up: 0, down: 0, stagnant: 0, waste: 0, all: 0 }
    }
    const base = snapshot.trend_items
    return {
      anomaly: filterTrendItems(base, { tab: 'anomaly', cadence, query: '' }).length,
      up: filterTrendItems(base, { tab: 'up', cadence, query: '' }).length,
      down: filterTrendItems(base, { tab: 'down', cadence, query: '' }).length,
      stagnant: filterTrendItems(base, { tab: 'stagnant', cadence, query: '' }).length,
      waste: filterTrendItems(base, { tab: 'waste', cadence, query: '' }).length,
      all: filterTrendItems(base, { tab: 'all', cadence, query: '' }).length,
    }
  }, [snapshot, cadence])

  const filtered = useMemo(() => {
    if (!snapshot) return []
    return filterTrendItems(snapshot.trend_items, {
      tab,
      cadence,
      query,
      category: tab === 'all' ? category : '',
    })
  }, [snapshot, tab, cadence, query, category])

  useEffect(() => {
    if (!filtered.length) return
    if (!filtered.some((i) => i.pool_id === selectedId)) {
      setSelectedId(filtered[0].pool_id)
    }
  }, [filtered, selectedId])

  const selected = useMemo(
    () => filtered.find((i) => i.pool_id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  )

  if (!result && loading) {
    return (
      <div className="reviewPage">
        <div className="rvStateCard">
          <RefreshCw className="animate-spin" />
          <b>读取本地审单快照…</b>
        </div>
      </div>
    )
  }

  if (!result || !result.ok) {
    const code = result?.code ?? 'missing'
    const heading =
      code === 'unconfigured'
        ? '尚未配置工作区目录'
        : code === 'invalid'
          ? '审单快照校验未通过'
          : code === 'io_error'
            ? '读取审单快照失败'
            : '尚未生成审单快照'
    return (
      <div className="reviewPage">
        <div className={`rvStateCard ${code === 'invalid' || code === 'io_error' ? 'bad' : ''}`}>
          {code === 'invalid' || code === 'io_error' ? <AlertTriangle /> : <FileWarning />}
          <div className="rvStateBody">
            <h2>{heading}</h2>
            <p>{result?.message || '请先配置工作区或运行外部趋势刷新脚本生成审单快照。'}</p>
            <div className="rvStateActions">
              <button type="button" className="rvBtnSolid" disabled={loading} onClick={onRefresh}>
                <RefreshCw className={loading ? 'animate-spin' : ''} />
                重新读取
              </button>
              {code === 'unconfigured' ? (
                <button type="button" onClick={() => onNavigate('settings')}>
                  <Settings2 />
                  前往系统设置
                </button>
              ) : (
                <>
                  <button type="button" onClick={() => onNavigate('inventory')}>
                    前往每日盘点
                  </button>
                  <button type="button" onClick={() => onNavigate('settings')}>
                    <Settings2 />
                    前往系统设置
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const { action_center, bakery_summary, meta } = result.snapshot
  const urgentList = action_center.urgent_restock
  const lockList = action_center.lock_zero
  const shortList = action_center.short_shipped
  const clampedLoad = clampPercent(bakery_summary.load_pct)
  const isOverCap = bakery_summary.status === 'over_cap' || bakery_summary.load_pct > 100
  const isNearCap = bakery_summary.status === 'near_cap'

  const toggleDrawer = (target: Exclude<DrawerTab, null>) =>
    setDrawer((prev) => (prev === target ? null : target))

  const selRate = selected ? splitRateDisplay(selected.daily_rate_display.replace(/\/天$/, '')) : null
  const selBase = selected ? splitRateDisplay(selected.baseline_rate_display.replace(/\/天$/, '')) : null
  const queryAllMatches =
    query.trim() && tab !== 'all'
      ? filterTrendItems(result.snapshot.trend_items, { tab: 'all', cadence, query }).length
      : 0

  return (
    <div className="reviewPage">
      <section className="reviewCards" aria-label="审单指挥卡">
        <button
          type="button"
          className={`rvCmdCard urgent ${drawer === 'urgent' ? 'open' : ''}`}
          aria-expanded={drawer === 'urgent'}
          onClick={() => toggleDrawer('urgent')}
        >
          <div className="rvCardHead">
            <span className="rvCardTitle">急补漏订</span>
          </div>
          <div className="rvCardMetric">
            <strong className="rvBigNum">{urgentList.length}</strong>
            <span className={`rvPill ${urgentList.length > 0 ? 'red' : 'neutral'}`}>
              {urgentList.length > 0 ? '卡T+2' : '正常'}
            </span>
          </div>
          <span className="rvCardFoot">{previewNames(urgentList)}</span>
        </button>

        <button
          type="button"
          className={`rvCmdCard ${drawer === 'lock_zero' || drawer === 'short_shipped' ? 'open' : ''}`}
          aria-expanded={drawer === 'lock_zero'}
          onClick={() => toggleDrawer('lock_zero')}
        >
          <div className="rvCardHead">
            <span className="rvCardTitle">控损锁零</span>
            {shortList.length > 0 && (
              <span className="rvCardMetaTag">短配 {shortList.length}</span>
            )}
          </div>
          <div className="rvCardMetric">
            <strong className="rvBigNum">{lockList.length}</strong>
            <span className="rvPill neutral">改单清零</span>
          </div>
          <span className="rvCardFoot">{previewNames(lockList)}</span>
        </button>

        <button
          type="button"
          className={`rvCmdCard bakery ${isOverCap ? 'overCap' : ''} ${drawer === 'bakery' ? 'open' : ''}`}
          aria-expanded={drawer === 'bakery'}
          onClick={() => toggleDrawer('bakery')}
        >
          <div className="rvCardHead">
            <span className="rvCardTitle">轻食总盘</span>
            <span className="rvCardHint">日目标 ~{bakery_summary.daily_target}</span>
          </div>
          <div className="rvCardMetric bakeryMetric">
            <div className="rvCapNum">
              <strong className="rvBigNum">{bakery_summary.total_stock}</strong>
              <span className="rvCapDenom">/ {bakery_summary.fridge_cap} 冰箱上限</span>
            </div>
            <div className="rvCapBadges">
              {isOverCap && <span className="rvPill red">超上限</span>}
              {!isOverCap && isNearCap && (
                <span className="rvPill red">
                  {BAKERY_STATUS_LABEL[bakery_summary.status]}
                </span>
              )}
              <span className="rvPill neutral">在途 +{bakery_summary.in_transit_total}</span>
            </div>
          </div>
          <div
            className="rvProgressWrap"
            role="meter"
            aria-label="轻食冰箱负载"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(clampedLoad)}
          >
            <div className="rvProgressTrack">
              <div
                className={`rvProgressFill ${isOverCap ? 'overCap' : ''}`}
                style={{ width: `${clampedLoad}%` }}
              />
            </div>
            <span className={`rvCapTick ${isOverCap ? 'overCap' : ''}`} aria-hidden="true" />
          </div>
        </button>
      </section>

      {drawer && (
        <section className="rvDrawer" aria-label="行动清单明细">
          <div className="rvDrawerHead">
            <div className="reviewDrawerTabs" role="tablist">
              {(
                [
                  ['urgent', `急补漏订 ${urgentList.length}`],
                  ['lock_zero', `控损锁零 ${lockList.length}`],
                  ['short_shipped', `短配复查 ${shortList.length}`],
                  ['bakery', `轻食明细 ${bakery_summary.items.length}`],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={drawer === id}
                  className={drawer === id ? 'active' : ''}
                  onClick={() => setDrawer(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="rvDrawerClose"
              aria-label="收起明细"
              onClick={() => setDrawer(null)}
            >
              <X />
            </button>
          </div>

          <div className="rvDrawerBody">
            {drawer === 'urgent' &&
              (urgentList.length ? (
                <table className="rvTable">
                  <thead>
                    <tr>
                      <th>品名</th>
                      <th>品类</th>
                      <th>现存</th>
                      <th>在途</th>
                      <th>日均</th>
                      <th>可撑</th>
                      <th>原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {urgentList.map((row, idx) => (
                      <tr key={`${row.name}-${idx}`}>
                        <td className="rvStrong">{row.name}</td>
                        <td>{row.category}</td>
                        <td className="rvNum">{row.stock_display}</td>
                        <td className="rvNum">{row.in_transit_display}</td>
                        <td className="rvNum">{row.daily_rate_display}</td>
                        <td className="rvNum">
                          {row.days_left === null ? '—' : `${row.days_left}天`}
                        </td>
                        <td>
                          <span className="rvPill red">{row.reason}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="rvEmptyLine">当前无急补漏订项</div>
              ))}

            {drawer === 'lock_zero' &&
              (lockList.length ? (
                <table className="rvTable">
                  <thead>
                    <tr>
                      <th>品名</th>
                      <th>标签</th>
                      <th>现存</th>
                      <th>可撑</th>
                      <th>原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lockList.map((row, idx) => (
                      <tr key={`${row.name}-${idx}`}>
                        <td className="rvStrong">{row.name}</td>
                        <td>
                          <div className="rvTagList">
                            {row.tags.map((tag) => (
                              <span key={tag} className="rvMiniTag outline">
                                {tag}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="rvNum">{row.stock_display}</td>
                        <td className="rvNum">
                          {row.days_left === null ? '—' : `${row.days_left}天`}
                        </td>
                        <td>{row.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="rvEmptyLine">当前无控损锁零项</div>
              ))}

            {drawer === 'short_shipped' &&
              (shortList.length ? (
                <table className="rvTable">
                  <thead>
                    <tr>
                      <th>到货日期</th>
                      <th>品名</th>
                      <th>订货量</th>
                      <th>实到量</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shortList.map((row, idx) => (
                      <tr key={`${row.name}-${idx}`}>
                        <td className="rvNum">{row.delivery_date}</td>
                        <td className="rvStrong">{row.name}</td>
                        <td className="rvNum">{row.ordered_qty}</td>
                        <td className="rvNum rvRedText">{row.arrived_qty}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="rvEmptyLine">当前无短配差异</div>
              ))}

            {drawer === 'bakery' && (
              <>
                <div className="rvBakeryStrip">
                  <span>
                    冷藏 <b>{bakery_summary.chilled_stock}</b>
                  </span>
                  <span>
                    冷冻 <b>{bakery_summary.frozen_stock}</b>
                  </span>
                  <span>
                    在途 <b>+{bakery_summary.in_transit_total}</b>
                  </span>
                  <span className={isOverCap ? 'rvRedText' : ''}>
                    负载 <b>{Math.round(bakery_summary.load_pct)}%</b>
                  </span>
                </div>
                {bakery_summary.items.length ? (
                  <table className="rvTable">
                    <thead>
                      <tr>
                        <th>品名</th>
                        <th>库存</th>
                        <th>冷藏</th>
                        <th>冷冻</th>
                        <th>在途</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bakery_summary.items.map((item, idx) => (
                        <tr key={`${item.name}-${idx}`}>
                          <td className="rvStrong">{item.name}</td>
                          <td className="rvNum">
                            {item.stock_display ?? item.total_stock ?? '—'}
                          </td>
                          <td className="rvNum">{item.chilled_stock ?? '—'}</td>
                          <td className="rvNum">{item.frozen_stock ?? '—'}</td>
                          <td className="rvNum">{item.in_transit_display ?? '—'}</td>
                          <td>{item.status ? BAKERY_STATUS_LABEL[item.status] || item.status : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div className="rvEmptyLine">暂无在售冷链明细</div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      <section className="reviewSplit" aria-label="消耗趋势分析">
        <div className="rvListPane">
          <div className="rvToolbar">
            <div className="reviewFilters" role="tablist" aria-label="趋势筛选">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'anomaly'}
                className={tab === 'anomaly' ? 'active' : ''}
                onClick={() => setTab('anomaly')}
              >
                异动 {counts.anomaly}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'up'}
                className={tab === 'up' ? 'active' : ''}
                onClick={() => setTab('up')}
              >
                <ArrowUp />
                涨 {counts.up}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'down'}
                className={tab === 'down' ? 'active' : ''}
                onClick={() => setTab('down')}
              >
                <ArrowDown />
                跌 {counts.down}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'stagnant'}
                className={tab === 'stagnant' ? 'active' : ''}
                onClick={() => setTab('stagnant')}
              >
                压仓 {counts.stagnant}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'waste'}
                className={tab === 'waste' ? 'active' : ''}
                onClick={() => setTab('waste')}
              >
                报损 {counts.waste}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'all'}
                className={tab === 'all' ? 'active' : ''}
                onClick={() => setTab('all')}
              >
                全店
              </button>
            </div>

            <div className="rvCadence" role="group" aria-label="统计周期">
              <button
                type="button"
                aria-pressed={cadence === 'daily'}
                className={cadence === 'daily' ? 'active' : ''}
                onClick={() => setCadence('daily')}
              >
                近5工作日
              </button>
              <span className="rvCadenceSep" aria-hidden="true" />
              <button
                type="button"
                aria-pressed={cadence === 'weekly'}
                className={cadence === 'weekly' ? 'active' : ''}
                onClick={() => setCadence('weekly')}
              >
                周对比
              </button>
              <span className="rvCadenceSep" aria-hidden="true" />
              <button
                type="button"
                className={`rvConfigTrigger ${configOpen ? 'active' : ''}`}
                aria-expanded={configOpen}
                onClick={() => setConfigOpen((v) => !v)}
              >
                <SlidersHorizontal />
                参数
              </button>
            </div>
          </div>

          {configOpen && (
            <div className="rvConfigPanel" role="region" aria-label="审单与趋势参数配置">
              <div className="rvConfigGrid">
                <label>
                  <span>冰箱轻食上限</span>
                  <input
                    type="number"
                    min={10}
                    max={1000}
                    value={cfg.bakeryFridgeCap}
                    onChange={(e) => setCfg((prev) => ({ ...prev, bakeryFridgeCap: Number(e.target.value) || 90 }))}
                  />
                </label>
                <label>
                  <span>轻食日销目标</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={cfg.bakeryDailyTarget}
                    onChange={(e) => setCfg((prev) => ({ ...prev, bakeryDailyTarget: Number(e.target.value) || 30 }))}
                  />
                </label>
                <label>
                  <span>异动门槛 (%)</span>
                  <input
                    type="number"
                    min={5}
                    max={200}
                    value={cfg.anomalyThresholdPct}
                    onChange={(e) => setCfg((prev) => ({ ...prev, anomalyThresholdPct: Number(e.target.value) || 25 }))}
                  />
                </label>
                <label className="rvConfigWide">
                  <span>排除异动品类（逗号分隔）</span>
                  <input
                    type="text"
                    value={excludeText}
                    onChange={(e) => setExcludeText(e.target.value)}
                    placeholder="面包轻食、轻食、烘焙"
                  />
                </label>
              </div>
              <div className="rvConfigFoot">
                <label className="rvConfigCheck">
                  <input
                    type="checkbox"
                    checked={cfg.excludeWeekends}
                    onChange={(e) => setCfg((prev) => ({ ...prev, excludeWeekends: e.target.checked }))}
                  />
                  <span>日均与趋势计算剔除周末</span>
                </label>
                <div className="rvConfigBtns">
                  <button type="button" onClick={() => setConfigOpen(false)}>取消</button>
                  <button type="button" className="rvBtnSolid" disabled={configSaving} onClick={() => void saveConfig()}>
                    {configSaving ? '保存中…' : '保存并重算'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'all' && categories.length > 0 && (
            <div className="reviewCategoryPills" role="group" aria-label="品类筛选">
              <button
                type="button"
                aria-pressed={category === ''}
                onClick={() => setCategory('')}
              >
                全部 {counts.all}
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={category === cat}
                  onClick={() => setCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          <div className="rvListRows" role="listbox" aria-label="趋势列表">
            {filtered.length ? (
              filtered.map((item) => {
                const active = selected?.pool_id === item.pool_id
                const rateParts = splitRateDisplay(item.daily_rate_display)
                const subParts = [
                  item.stock_display,
                  item.days_left !== null ? `撑${item.days_left}天` : '',
                ].filter(Boolean)
                return (
                  <button
                    key={item.pool_id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`rvRow ${active ? 'active' : ''}`}
                    onClick={() => setSelectedId(item.pool_id)}
                  >
                    <div className="rvRowInfo">
                      <div className="rvRowTitle">
                        <strong>{item.name}</strong>
                        {item.cadence === 'weekly' && (
                          <span className="rvMiniTag gray">定期盘点</span>
                        )}
                        {item.flags.map((f) => {
                          const metaTag = FLAG_META[f]
                          if (!metaTag) return null
                          return (
                            <span key={f} className={`rvMiniTag ${metaTag.cls}`}>
                              {metaTag.label}
                            </span>
                          )
                        })}
                      </div>
                      <span className="rvRowSub">{subParts.join(' · ')}</span>
                    </div>

                    <div className="rvRowSpark">
                      <Sparkline item={item} />
                    </div>

                    <div className="rvRowMetric">
                      <div className="rvRateLine">
                        <strong>{rateParts.num}</strong>
                        {rateParts.unit && <span>{rateParts.unit}</span>}
                      </div>
                      <DeltaReadout deltaPct={item.delta_pct} dir={item.trend_dir} />
                    </div>
                  </button>
                )
              })
            ) : (
              <div className="rvEmptyList">
                <span>当前筛选下暂无数据</span>
                {queryAllMatches > 0 && (
                  <button type="button" onClick={() => setTab('all')}>
                    在全店中查看 {queryAllMatches} 项匹配
                  </button>
                )}
                {query.trim() && (
                  <button type="button" onClick={onClearQuery}>
                    清空搜索
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <aside className="rvInspector" aria-label="详情检视台">
          {selected ? (
            <>
              <div className="rvInspHead">
                <div className="rvInspTitleWrap">
                  <h2>{selected.name}</h2>
                  <span className="rvCatPill">
                    {selected.category} · {selected.cadence === 'weekly' ? '定期盘点' : '日盘'}
                  </span>
                  {(selected.is_stopsale || selected.flags.includes('stopsale')) && (
                    <span className="rvMiniTag stopsale">缺货隔离 · 基线已剔除</span>
                  )}
                </div>
                {hasTransit(selected.in_transit_display) && (
                  <span className="rvTransitPill">{selected.in_transit_display}</span>
                )}
              </div>

              <div className="rvInspKpis">
                <div>
                  <span className="rvKpiLabel">现日均</span>
                  <div className="rvKpiVal">
                    <strong>{selRate?.num}</strong>
                    {selRate?.unit && <span>{selRate.unit}</span>}
                  </div>
                </div>
                <div>
                  <span className="rvKpiLabel">基线</span>
                  <div className="rvKpiVal">
                    {selected.baseline_rate === null ? (
                      <strong>—</strong>
                    ) : (
                      <>
                        <strong>{selBase?.num || '—'}</strong>
                        {selBase?.unit && <span>{selBase.unit}</span>}
                      </>
                    )}
                  </div>
                </div>
                <div>
                  <span className="rvKpiLabel">增幅</span>
                  <div className="rvKpiVal">
                    <DeltaReadout
                      deltaPct={selected.delta_pct}
                      dir={selected.trend_dir}
                      large
                    />
                  </div>
                </div>
              </div>

              <div className="rvChartCard">
                <div className="rvChartTitle">
                  {selected.cadence === 'weekly' ? '近周期实耗' : '近5工作日实耗'}
                  {meta.exclude_weekends && selected.cadence === 'daily' && (
                    <span>剔除周末</span>
                  )}
                </div>
                <ComboChart item={selected} />
              </div>

              <div className="rvInspFoot">
                <div>
                  现存 <b>{selected.stock_display}</b>
                  {selected.days_left !== null && (
                    <>
                      {' · '}可撑 <b>{selected.days_left}天</b>
                    </>
                  )}
                </div>
                <span className="rvInspFootSep" aria-hidden="true" />
                <div>
                  解冻/冷藏{' '}
                  <b>{selected.thaw_display || '—'}</b>
                </div>
                <span className="rvInspFootSep" aria-hidden="true" />
                <div>
                  近周期报损{' '}
                  <b>
                    {formatMetricCompact(selected.recent_waste)}
                    {selected.unit}
                  </b>
                </div>
              </div>
            </>
          ) : (
            <div className="rvInspEmpty">选择左侧条目查看明细趋势</div>
          )}
        </aside>
      </section>
    </div>
  )
}
