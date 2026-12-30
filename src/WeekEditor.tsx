import { Choice } from './ScheduleControls'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CalendarClock, ChevronDown, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import {
  bindTemplates,
  changeMode,
  dayStaffingModes,
  deltaToRatio,
  difference,
  effective,
  modes,
  overridden,
  preset,
  ratioToDelta,
  recommendTargetRange,
  regular,
  retime,
  scaledHours,
  windowFor,
  type Day,
  type DayStaffing,
  type Draft,
  type Mode,
  type MonthlyLedger,
  type Period,
  type StoreHours,
  type Week,
  type ReferenceWeek,
  type Reading,
  type TargetMode,
} from '../shared/schedule'
import { clock, dayLabel, weekdays } from './rosterExport'
import './week.css'

const labels: Record<Mode, string> = {
  regular: '常规',
  inventory: '盘点双人',
  monthly: '月末盘点',
  weekend: '周末单轮',
  closed: '闭店停业',
  holiday: '节假低峰',
}
const staffingLabels: Record<DayStaffing, string> = {
  auto: '自动',
  solo: '单人全天',
  day_relay: '单日双人接力',
}
const range = (start: number, end: number) => clock(start) + '–' + clock(end)
const slots = Array.from({ length: 49 }, (_, i) => i)

export type PullUiState = {
  phase: 'idle' | 'running' | 'done' | 'error'
  source?: 'leap' | 'compass'
  percent: number
  step: string
  elapsedMs: number
  showBar: boolean
  summary?: string
  errorText?: string
}

export function Popup({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog ref={ref} onCancel={close} className="weekModal">
      <div className="between">
        <h2>
          <CalendarClock />
          {title}
        </h2>
        <button className="bare" aria-label="关闭" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}
function Interval({
  open,
  close,
  onChange,
}: {
  open: number
  close: number
  onChange: (a: number, b: number) => void
}) {
  return (
    <div className="actions">
      <Choice aria-label="营业开始" value={open} onChange={(e) => onChange(+e.target.value, close)}>
        {slots
          .filter((t) => t < close)
          .map((t) => (
            <option key={t} value={t}>
              {clock(t)}
            </option>
          ))}
      </Choice>
      至
      <Choice aria-label="营业结束" value={close} onChange={(e) => onChange(open, +e.target.value)}>
        {slots
          .filter((t) => t > open)
          .map((t) => (
            <option key={t} value={t}>
              {clock(t)}
            </option>
          ))}
      </Choice>
    </div>
  )
}
function Templates({
  store,
  apply,
  close,
}: {
  store: StoreHours
  apply: (s: StoreHours) => void
  close: () => void
}) {
  const [s, set] = useState(store)
  function patch(i: number, value: Partial<Period>) {
    set({ ...s, periods: s.periods.map((p, k) => (k === i ? { ...p, ...value } : p)) })
  }
  return (
    <Popup title="门店营业模板" close={close}>
      <p>维护对外营业时间。修改模板后，已单独调时的日期仍保留当天营业时间。</p>
      <div className="periods">
        {s.periods.map((p, i) => (
          <div className="actions" key={p.id}>
            <input
              aria-label="时段名称"
              maxLength={32}
              value={p.name}
              onChange={(e) => patch(i, { name: e.target.value })}
            />
            <Interval
              open={p.open}
              close={p.close}
              onChange={(open, close) => patch(i, { open, close })}
            />
            <button
              aria-label="删除时段"
              disabled={s.periods.length === 1}
              onClick={() => {
                const periods = s.periods.filter((x) => x.id !== p.id)
                set({
                  ...s,
                  periods,
                  bindings: s.bindings.map((id) => (id === p.id ? periods[0].id : id)),
                })
              }}
            >
              <Trash2 />
            </button>
          </div>
        ))}
      </div>
      <button
        onClick={() =>
          set({
            ...s,
            periods: [...s.periods, { id: crypto.randomUUID(), name: '新时段', open: 14, close: 37 }],
          })
        }
      >
        <Plus />
        新增时段
      </button>
      <div className="actions buffers">
        {(['early', 'late'] as const).map((k) => (
          <label key={k}>
            {k === 'early' ? '开早提前' : '闭店延后'}
            <Choice value={s[k]} onChange={(e) => set({ ...s, [k]: +e.target.value })}>
              <option value={0}>0 分钟</option>
              <option value={1}>30 分钟</option>
            </Choice>
          </label>
        ))}
      </div>
      <div className="bindings">
        {weekdays.map((name, i) => (
          <label key={name}>
            {name}
            <Choice
              value={s.bindings[i]}
              onChange={(e) =>
                set({ ...s, bindings: s.bindings.map((x, j) => (j === i ? e.target.value : x)) })
              }
            >
              {s.periods.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name} · {range(p.open, p.close)}
                </option>
              ))}
            </Choice>
          </label>
        ))}
      </div>
      <div className="modalActions">
        <button onClick={close}>取消</button>
        <button
          className="primary"
          disabled={s.periods.some((p) => !p.name.trim())}
          onClick={() => apply(s)}
        >
          保存模板
        </button>
      </div>
    </Popup>
  )
}
function Adjust({
  day,
  store,
  i,
  close,
  apply,
}: {
  day: Day
  store: StoreHours
  i: number
  close: () => void
  apply: (d: Day) => void
}) {
  const [period, set] = useState({ open: day.business_open, close: day.business_close })
  const next = retime(day, store, period.open, period.close)
  const [scale, toggle] = useState(false)
  const ref = next.reference!
  const showScale = !day.official && ref.ticks !== period.close - period.open
  const [choice, choose] = useState('')
  return (
    <Popup title={weekdays[i] + ' · 单日营业时间'} close={close}>
      <div className="actions">
        <Choice
          aria-label="套用时段"
          value={choice}
          onChange={(e) => {
            const p = store.periods.find((x) => x.id === e.target.value)
            choose(e.target.value)
            if (p) set({ open: p.open, close: p.close })
          }}
        >
          <option value="">自定义</option>
          {store.periods.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Choice>
        <Interval
          {...period}
          onChange={(open, close) => {
            choose('')
            set({ open, close })
          }}
        />
      </div>
      <p>
        对外营业 {range(period.open, period.close)}　排班窗口{' '}
        <b className="ice">{range(next.shift_open, next.shift_close)}</b>
      </p>
      {showScale && (
        <label className="scaleHours">
          <input type="checkbox" checked={scale} onChange={(e) => toggle(e.target.checked)} />
          按营业时长比例折算当日预估工时
          <br />
          {ref.hours} h × {(period.close - period.open) / 2} ÷ {ref.ticks / 2} → {scaledHours(next)} h
        </label>
      )}
      <div className="modalActions">
        <button
          onClick={() =>
            apply({
              ...day,
              ...windowFor(store, regular(store, i)),
              hours: day.reference?.hours ?? day.hours,
              reference: undefined,
            })
          }
        >
          恢复常规时段
        </button>
        <button
          className="primary"
          onClick={() => apply({ ...next, hours: scale && showScale ? scaledHours(next) : day.hours })}
        >
          应用调时
        </button>
      </div>
    </Popup>
  )
}
export function ManualBaseline({
  draft,
  apply,
  close,
}: {
  draft: Draft
  apply: (rows: Reading[]) => void
  close: () => void
}) {
  const [rows, set] = useState(draft.week_config.days.map((d) => effective(d)))
  return (
    <Popup title="录入正式基线" close={close}>
      <p>填入正式推荐工时和杯量。已闭店日期不计入，正式值不再重复折算。</p>
      <div className="officialRows">
        {rows.map((r, i) => (
          <div className="actions" key={i}>
            <b>{dayLabel(draft.week, i)}</b>
            {draft.week_config.days[i].mode === 'closed' ? (
              <small>闭店停业</small>
            ) : (
              (['hours', 'cups'] as const).map((k) => (
                <label key={k}>
                  {k === 'hours' ? '工时' : '杯量'}
                  <input
                    aria-label={weekdays[i] + k}
                    type="number"
                    min={0}
                    step={k === 'hours' ? 0.5 : 1}
                    value={r[k] || ''}
                    onChange={(e) =>
                      set(rows.map((x, j) => (i === j ? { ...x, [k]: +e.target.value } : x)))
                    }
                  />
                </label>
              ))
            )}
          </div>
        ))}
      </div>
      <div className="modalActions">
        <button onClick={close}>取消</button>
        <button
          className="primary"
          disabled={rows.some(
            (r, i) =>
              draft.week_config.days[i].mode !== 'closed' &&
              (!(r.hours > 0 && r.hours <= 1000) || r.cups < 0 || r.cups > 1000000),
          )}
          onClick={() => apply(rows)}
        >
          确认基线
        </button>
      </div>
    </Popup>
  )
}

function DualTarget({
  draft,
  ledger,
  week,
  base,
  setting,
}: {
  draft: Draft
  ledger?: MonthlyLedger
  week: Week
  base: number
  setting: (field: Partial<Week>) => void
}) {
  const mode: TargetMode = week.target_mode ?? 'auto'
  const rec = recommendTargetRange(draft, ledger)
  const conv = ratioToDelta(base, week.low, week.high)
  const [deltaLowText, setDeltaLowText] = useState(String(conv.minDelta))
  const [deltaHighText, setDeltaHighText] = useState(String(conv.maxDelta))
  const [editingDelta, setEditingDelta] = useState(false)

  useEffect(() => {
    if (!editingDelta) {
      setDeltaLowText(String(conv.minDelta))
      setDeltaHighText(String(conv.maxDelta))
    }
  }, [conv.minDelta, conv.maxDelta, editingDelta, mode])

  const commitDelta = (aStr: string, bStr: string) => {
    const a = Number(aStr)
    const b = Number(bStr)
    if (Number.isFinite(a) && Number.isFinite(b) && aStr.trim() !== '' && bStr.trim() !== '') {
      const next = deltaToRatio(base, a, b)
      setting({ low: next.low, high: next.high, target_mode: 'delta' })
    }
  }

  return (
    <div className="targetDual">
      <div className="actions options">
        <div className="segSwitch" role="group" aria-label="工时目标口径">
          <button
            type="button"
            className={mode === 'auto' ? 'on' : ''}
            aria-pressed={mode === 'auto'}
            onClick={() => setting({ target_mode: 'auto', low: rec.low, high: rec.high })}
          >
            自动推荐
          </button>
          <button
            type="button"
            className={mode === 'ratio' ? 'on' : ''}
            aria-pressed={mode === 'ratio'}
            onClick={() => setting({ target_mode: 'ratio' })}
          >
            使用率 %
          </button>
          <button
            type="button"
            className={mode === 'delta' ? 'on' : ''}
            aria-pressed={mode === 'delta'}
            onClick={() => setting({ target_mode: 'delta' })}
          >
            省工时 -h
          </button>
        </div>
        {mode === 'auto' ? (
          <span className="autoTargetChip" title={rec.reason}>
            <b>{rec.low}%–{rec.high}%</b>
          </span>
        ) : mode === 'ratio' ? (
          <>
            <label>
              <input
                type="number"
                value={week.low || ''}
                aria-label="low"
                onChange={(e) => setting({ low: +e.target.value })}
              />
              %
            </label>
            <span className="sep">–</span>
            <label>
              <input
                type="number"
                value={week.high || ''}
                aria-label="high"
                onChange={(e) => setting({ high: +e.target.value })}
              />
              %
            </label>
          </>
        ) : (
          <>
            <label>
              <input
                type="text"
                inputMode="decimal"
                aria-label="省工时下限"
                className="deltaInput"
                value={deltaLowText}
                onFocus={() => setEditingDelta(true)}
                onChange={(e) => {
                  setDeltaLowText(e.target.value)
                  commitDelta(e.target.value, deltaHighText)
                }}
                onBlur={() => setEditingDelta(false)}
              />
              h
            </label>
            <span className="sep">–</span>
            <label>
              <input
                type="text"
                inputMode="decimal"
                aria-label="省工时上限"
                className="deltaInput"
                value={deltaHighText}
                onFocus={() => setEditingDelta(true)}
                onChange={(e) => {
                  setDeltaHighText(e.target.value)
                  commitDelta(deltaLowText, e.target.value)
                }}
                onBlur={() => setEditingDelta(false)}
              />
              h
            </label>
          </>
        )}
      </div>
      <small
        className="targetHint"
        title={
          mode === 'auto'
            ? rec.reason
            : mode === 'ratio'
              ? '等价省工时与预计小时杯量达成比'
              : '自动换算为占推荐工时比例与达成比区间'
        }
      >
        {mode === 'auto'
          ? `自动 ${rec.low}%–${rec.high}% · 省 ${rec.maxDelta > 0 ? '+' : ''}${rec.maxDelta}h ~ ${rec.minDelta > 0 ? '+' : ''}${rec.minDelta}h · ${rec.reason}`
          : mode === 'ratio'
            ? `省 ${conv.maxDelta > 0 ? '+' : ''}${conv.maxDelta}h ~ ${conv.minDelta > 0 ? '+' : ''}${conv.minDelta}h · 达成 ${conv.minAchievement ?? '—'}%–${conv.maxAchievement ?? '—'}%`
            : `占 ${week.low}%–${week.high}% · 达成 ${conv.minAchievement ?? '—'}%–${conv.maxAchievement ?? '—'}%`}
      </small>
    </div>
  )
}

export function PullProgressStrip({
  state,
  dismiss,
}: {
  state: PullUiState
  dismiss: () => void
}) {
  if (!state.showBar) return null
  const isErr = state.phase === 'error'
  const isDone = state.phase === 'done'
  const elapsed = (state.elapsedMs / 1000).toFixed(1) + 's'
  return (
    <div className={'pullBar ' + state.phase} role="status">
      <div className="between pullBarHead">
        <span className="pullStep">
          {isErr ? state.errorText || state.step : isDone ? '100% 已完成 · ' + (state.summary || state.step) : state.step}
        </span>
        <div className="actions pullMeta">
          <span className="mono">{isErr ? state.percent + '%' : isDone ? '100%' : state.percent + '%'}</span>
          <span className="mono">{elapsed}</span>
          {isErr && (
            <button type="button" className="bare" aria-label="关闭错误提示" onClick={dismiss}>
              <X />
            </button>
          )}
        </div>
      </div>
      <div className="pullTrack">
        <div
          className="pullFill"
          style={{ width: Math.max(isErr ? 100 : 4, Math.min(100, state.percent)) + '%' }}
        />
      </div>
    </div>
  )
}

type Props = {
  draft: Draft
  ledger?: MonthlyLedger
  setting: (field: Partial<Week>) => void
  pull: (ref?: ReferenceWeek) => void
  local: () => void
  office: () => void
  manual: () => void
  pullState: PullUiState
  dismissPull: () => void
}
export function WeekEditor({
  draft,
  ledger,
  setting,
  pull,
  local,
  office,
  manual,
  pullState,
  dismissPull,
}: Props) {
  const [dialog, show] = useState<number | 'store' | null>(null)
  const w = draft.week_config,
    s = w.store
  const base = w.days.reduce((n, x) => n + effective(x).hours, 0)
  const launch = (compact = false) => {
    const closed = w.days[0].mode === 'closed'
    const active = w.monday_manager_launch && !closed
    return (
      <button
        className="launchToggle"
        disabled={closed}
        aria-pressed={active}
        title={
          closed
            ? '周一闭店，自动豁免'
            : active
              ? '店长须从周一开档开始值守，点击豁免'
              : '本周特例豁免，点击恢复'
        }
        onClick={() => setting({ monday_manager_launch: !w.monday_manager_launch })}
      >
        {compact
          ? '关键日·主管值守'
          : '关键日 · 主管早/通班' + (closed ? ' · 闭店豁免' : active ? '' : ' · 特例豁免')}
      </button>
    )
  }
  const patch = (i: number, updates: Partial<Day>) =>
    setting({ days: w.days.map((d, j) => (i === j ? { ...d, ...updates } : d)) })
  const close = () => show(null)
  const summary =
    s.early === s.late
      ? '开闭±' + s.early * 30 + 'm'
      : '早 −' + s.early * 30 + 'm / 晚 +' + s.late * 30 + 'm'
  return (
    <section className="panel baseline">
      <div className="between stepHead">
        <h2>① 本周基线与每日设置</h2>
        <small>{draft.week} 起 · {w.source || '默认模板'}</small>
      </div>
      <div className="between baselineTop">
        <div className="actions">
          <button className="tinted" onClick={() => pull()}>
            <RefreshCw className={pullState.phase === 'running' && pullState.source === 'leap' ? 'animate-spin' : ''} />
            从外部数据源拉取本周基线
          </button>
          <button onClick={manual}>手动录入基线</button>
          <Choice
            className="refSelect"
            aria-label="其他基线来源"
            value=""
            onChange={(e) => {
              const v = e.target.value
              if (v === 'local') local()
              if (v === 'office') office()
              if (v === 'prev' || v === 'prev2' || v === 'current') pull(v)
            }}
          >
            <option value="">其他基线来源</option>
            <option value="office">载入默认模板</option>
            <option value="local">参考上周基线 · 本地草稿</option>
            <option value="prev">LEAP 只读 · 上周</option>
            <option value="prev2">LEAP 只读 · 前两周</option>
          </Choice>

          {!pullState.showBar && pullState.phase === 'done' && pullState.summary && (
            <small className="syncDoneBadge">{pullState.summary}</small>
          )}
        </div>
        <DualTarget draft={draft} ledger={ledger} week={w} base={base} setting={setting} />
      </div>
      <PullProgressStrip state={pullState} dismiss={dismissPull} />
      <div className="between templateRow">
        <div className="actions">
          <button onClick={() => show('store')}>
            <CalendarClock />
            门店营业模板
          </button>
          <small>
            {s.periods.length} 套时段 · {summary}
          </small>
          {launch()}
        </div>
        <div className="actions">
          <Choice
            aria-label="节假日预设"
            value=""
            onChange={(e) => {
              const v = e.target.value
              if (v === 'closed' || v === 'short' || v === 'reset') setting(preset(w, v))
            }}
          >
            <option value="">节假日预设</option>
            <option value="short">周五闭店 + 周末调时</option>
            <option value="closed">五六日连闭 3 天</option>
            <option value="reset" disabled={!w.previous}>
              恢复常规
            </option>
          </Choice>
          {w.previous && <button onClick={() => setting(preset(w, 'reset'))}>撤销预设</button>}
        </div>
      </div>
      <div className="weekGrid">
        {w.days.map((day, i) => {
          const closed = day.mode === 'closed',
            delta = difference(day),
            val = effective(day),
            isCustom = overridden(day, s, i)
          return (
            <div key={i} className={'dayCard day-' + day.mode}>
              <div className="between dayHead">
                <div className="between dayDate"><b>{dayLabel(draft.week, i)}</b>
                  {!closed && isCustom && <em className="timeBadge">调时</em>}</div>
              {day.mode === 'monthly' && <strong className="countBadge">月盘·店长必闭</strong>}
              {day.mode === 'inventory' && <strong className="countBadge weekly">周盘·{draft.staff.some(m=>m.is_deputy) ? '全职' : '店长'}必闭</strong>}
                <Choice
                  aria-label={weekdays[i] + '模式'}
                  className={'mode ' + day.mode}
                  value={day.mode}
                  onChange={(e) => patch(i, { ...changeMode(day, e.target.value as Mode), manualMode: true, autoFrom: undefined })}
                >
                  {modes.map((m) => (
                    <option value={m} key={m}>
                      {labels[m]}
                    </option>
                  ))}
                </Choice>
              </div>
              {closed ? (
                <div className="closedDay">
                  <b>闭店</b>
                  <small>0h / 0杯</small>
                  <small>不排班 · 红线豁免</small>
                </div>
              ) : (
                <>
                  <div className="dayTimesWrap">
                    <button
                      className="dayTimes"
                      title="调整当天营业时间"
                      aria-label={weekdays[i] + '调时'}
                      onClick={() => show(i)}
                    >
                      <span>
                        <span className="timeMain">
                          {range(day.business_open, day.business_close)}
                        </span>
                        <ChevronDown />
                      </span>
                    </button>
                    <div className="between dayShiftRow">
                      <small>排班 {range(day.shift_open, day.shift_close)}</small>
                    </div>
                  </div>
                  <div className="dayRestore">
                    {isCustom && (
                      <button
                        type="button"
                        className="resetTimeBtn"
                        title="恢复常规时段"
                        onClick={() =>
                          patch(i, {
                            ...windowFor(s, regular(s, i)),
                            hours: day.reference?.hours ?? day.hours,
                            reference: undefined,
                          })
                        }
                      >
                        恢复常规时段
                      </button>
                    )}
                  </div>
                  <div className="pair">
                    {(['hours', 'cups'] as const).map((k) => (
                      <label key={k}>
                        {k === 'hours' ? '推荐 h' : '预计杯量'}
                        <input
                          type="number"
                          min="0"
                          step={k === 'hours' ? 0.5 : 1}
                          value={day[k] || ''}
                          onChange={(e) =>
                            patch(i, {
                              [k]: +e.target.value,
                              ...(k === 'hours' ? { reference: undefined } : {}),
                            })
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <div className="dayStaffingRow">
                    <Choice
                      aria-label={weekdays[i] + '排班方式'}
                      className={'staffingChoice ' + (day.staffing ?? 'auto')}
                      value={day.staffing ?? 'auto'}
                      onChange={(e) => patch(i, { staffing: e.target.value as DayStaffing })}
                    >
                      {dayStaffingModes.map((m) => (
                        <option key={m} value={m}>
                          {staffingLabels[m]}
                        </option>
                      ))}
                    </Choice>
                    {day.curve_source === 'leap' && (
                      <em className="curveBadge" title="已接入 LEAP 半小时推荐人数曲线">曲线</em>
                    )}
                  </div>
                </>
              )}
              <div className="dayFoot">
                {i === 0 ? (
                  <div className="mondayFoot">
                    {launch(true)}
                    {!closed && delta != null && (
                      <span className={'delta ' + (delta < 0 ? 'lower' : '')}>
                        正式 {delta >= 0 ? '+' : ''}
                        {delta.toFixed(Number.isInteger(delta * 2) ? 1 : 2)}h
                      </span>
                    )}
                  </div>
                ) : !closed && day.mode === 'holiday' && !day.official ? (
                  <div className="factorInline">
                    <label>
                      系数
                      <input
                        aria-label={weekdays[i] + '低峰系数'}
                        type="number"
                        min={0.01}
                        max={1}
                        step={0.05}
                        value={day.factor ?? 0.65}
                        onChange={(e) => {
                          const v = +e.target.value
                          if (v > 0 && v <= 1) patch(i, { factor: v })
                        }}
                      />
                    </label>
                    <small>{val.hours}h</small>
                  </div>
                ) : !closed && delta != null ? (
                  <div className={'delta ' + (delta < 0 ? 'lower' : '')}>
                    正式 {delta >= 0 ? '+' : ''}
                    {delta.toFixed(Number.isInteger(delta * 2) ? 1 : 2)}h
                  </div>
                ) : !closed && day.orders != null ? (
                  <small className="footNote">预计 {day.orders} 单</small>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
      {dialog === 'store' && (
        <Templates
          store={s}
          close={close}
          apply={(store) => {
            setting(bindTemplates(w, store))
            close()
          }}
        />
      )}
      {typeof dialog === 'number' && (
        <Adjust
          i={dialog}
          day={w.days[dialog]}
          store={s}
          close={close}
          apply={(day) => {
            patch(dialog, day)
            close()
          }}
        />
      )}
    </section>
  )
}
