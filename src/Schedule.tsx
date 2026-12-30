import { Choice, WeekPicker } from './ScheduleControls'
import { groupRoster, localRoster, pngBytes } from './groupRoster'
import type { ActualWeek } from '../shared/schedule'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  BookmarkPlus,
  BookOpen,
  Users,
  ChevronDown,
  Copy,
  Download,
  FolderKanban,
  Gauge,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  Sparkles,
  CheckCircle2,
  Clock3,
  ChartNoAxesCombined,
  Layers,
  ShieldCheck,
} from 'lucide-react'
import { api, message } from './api'
import type { Notify } from './chrome'
import {
  seed,
  assignRole, roleOf, isFullTime, DEFAULT_MONTHLY_MAX_HOURS, defaultMonthlyMaxHours, normalizeNonNegativeDecimal,
  computeMtdScheduledHours, syncMtdFromFinals, computeMemberMonthlyStatus,
  countConflict, calendarDays, normalizeBalanceDraft, formatBalance, type StaffRole,
  baseline,
  monday,
  states,
  type Draft,
  type Workspace,
  type Member,
  type Plan,
  type SavedFinal,
  type Shift,
  effective,
  withBaseline,
  usePrior,
  type ReferenceWeek,
  type Reading,
  type MonthlyLedger,
  carry,
  carryDraft,
  switchWeek,
  addDaysIso,
  buildCupScenarios,
  coverageStrategyOf,
  launchConflict,
  recommendTargetRange,
  resolveDailyCups,
  savePlan,
  fullTimeReference,
  projectMonthEnd,
  upsertFinal,
  renameFinal,
  deleteFinal,
  saveWeekTemplate,
  renameWeekTemplate,
  deleteWeekTemplate,
  applyWeekTemplate,
  clearLegacyHistory,
  weekPolicies,
  normalizeStoreScheduleRules,
  bindTemplates,
  type CoverageStrategy,
  type StoreScheduleRules,
  type Week,
  type WeekdayArrival,
  type WeekdayOffTime,
} from '../shared/schedule'
import type { ScheduleBaselineRecord } from '../shared/localDb'
import { clock, dayLabel, hours, pngRoster, span, textRoster, weekdays } from './rosterExport'
import './schedule.css'

import { WeekEditor, PullProgressStrip, Popup, ManualBaseline, type PullUiState } from './WeekEditor'
import { LibraryModal, SaveFinalModal, SaveTemplateModal } from './LibraryModals'
import { StoreRulesModal, ReferenceBaselineLibraryModal } from './components/ScheduleReferenceModals'
import { applyOfficial } from './calibration'
const rules = [
  '开早绿值',
  '闭店绿值',
  '中休分段',
  '覆盖与起止',
  '供班约束',
  '工时与结余',
  '跨周连班',
  '上新值守',
  '月工时上限',
]
const ticks = Array.from({ length: 49 }, (_, i) => i)
const fmt = (v: number) => Number(v.toFixed(2))

function Time({
  value,
  change,
  allow,
}: {
  value: number
  change: (t: number) => void
  allow: (t: number) => boolean
}) {
  return (
    <Choice value={value} onChange={(e) => change(+e.target.value)}>
      {ticks.filter(allow).map((t) => (
        <option key={t} value={t}>
          {clock(t)}
        </option>
      ))}
    </Choice>
  )
}

// Keep partial input such as "-" local until the editor commits a half-hour value.
function HourInput({ label, value, commit, theory = false }: {
  label: string; value: number; commit: (value: number) => void; theory?: boolean
}) {
  return <input key={value} aria-label={label} type="number" step={0.5}
    min={theory ? 0 : undefined} max={theory ? 168 : undefined} defaultValue={value}
    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
    onBlur={e => {
      const input = e.currentTarget
      if (!input.value || !input.validity.valid) {
        input.value = String(value)
        return
      }
      if (+input.value !== value) commit(+input.value)
    }} />
}

function BalanceInput({label,value,commit}: {label:string;value:number;commit:(v:number)=>void}) {
  const [draft,setDraft]=useState(String(value))
  useEffect(()=>setDraft(String(value)),[value])
  return <input aria-label={label} type="text" inputMode="decimal" value={draft}
    title="支持工作站一位小数结余，例如 -10.4h；范围 -200～+200h"
    onChange={e=>{if(/^[+-]?\d*(?:\.\d*)?$/.test(e.target.value)) setDraft(e.target.value)}}
    onKeyDown={e=>{if(e.key==='Enter') e.currentTarget.blur()}}
    onBlur={()=>{const n=normalizeBalanceDraft(draft);setDraft(String(n??value));if(n!==undefined&&n!==value)commit(n)}}/>
}

function DecimalHourInput({label,value,commit,max=744,title}: {
  label:string;value:number;commit:(v:number)=>void;max?:number;title?:string
}) {
  const [draft,setDraft]=useState(String(value))
  useEffect(()=>setDraft(String(value)),[value])
  return <input aria-label={label} type="text" inputMode="decimal" value={draft}
    title={title ?? '支持 0.1h 精度；范围 0～'+max+'h'}
    onChange={e=>{if(/^\+?\d*(?:\.\d*)?$/.test(e.target.value)) setDraft(e.target.value)}}
    onKeyDown={e=>{if(e.key==='Enter') e.currentTarget.blur()}}
    onBlur={()=>{
      const n=normalizeNonNegativeDecimal(draft,max)
      setDraft(String(n??value))
      if(n!==undefined&&n!==value) commit(n)
    }}/>
}

function ShiftSegment({from,to,start,rest=false}:{from:number;to:number;start:number;rest?:boolean}) {
  const outer=useRef<HTMLSpanElement>(null)
  const h=(to-from)/2
  const duration=(rest?'休':'')+h+'h'
  const full=rest?'休 '+h+'h':clock(from)+' - '+clock(to)
  const compact=rest?duration:clock(from)+'-'+clock(to)
  const [view,setView]=useState({text:duration,size:10.5,scale:1})
  useLayoutEffect(()=>{
    const el=outer.current
    if(!el)return
    const canvas=document.createElement('canvas')
    const ctx=canvas.getContext('2d')
    if(!ctx)return
    const calc=()=>{
      const width=el.clientWidth
      if(width<=0)return
      const family=getComputedStyle(el).fontFamily
      const measure=(txt:string,size:number)=>{ctx.font=size+'px '+family;return ctx.measureText(txt).width}
      let text=duration,size=10.5
      if(h>=3 && measure(full,12)<=width-2){text=full;size=12}
      else if(h>=1.5 && measure(compact,10.5)<=width-2){text=compact}
      const measured=measure(text,size)
      const scale=Math.min(1,Math.max(0.1,(width-1)/Math.max(1,measured)))
      if(scale<1){size=Math.max(8,Math.min(size, size*scale))}
      const finalScale=Math.min(1,Math.max(0.1,(width-1)/Math.max(1,measure(text,size))))
      setView(v=>v.text===text&&v.size===size&&v.scale===finalScale?v:{text,size,scale:finalScale})
    }
    calc()
    const resize=new ResizeObserver(calc)
    resize.observe(el)
    return ()=>resize.disconnect()
  },[from,to,rest,full,compact,duration,h])
  return <span ref={outer} className={rest?'restSegment':'workSegment'} style={{gridColumn:from-start+1+' / '+(to-start+1)}}
    title={clock(from)+' - '+clock(to)+'（'+h+'h）'}>
    <span className="segmentLabel" style={{fontSize:view.size,transform:'scaleX('+view.scale+')'}}>{view.text}</span>
  </span>
}

function Roster({
  draft: d,
  plan,
  finals,
  update,
  recalibrate,
  open,
  toggle,
}: {
  draft: Draft
  plan?: Plan
  finals?: SavedFinal[]
  update: (d: Draft) => void
  recalibrate: (d: Draft) => void
  open: boolean
  toggle: (next: boolean) => void
}) {
  const unavailableCount = d.staff.reduce(
    (n, m) => n + m.availability.filter((a) => a !== 'available').length,
    0,
  )
  const autoMtdMap = computeMtdScheduledHours(finals, d.week, d.staff)
  function patch(i: number, field: Partial<Member>) {
    update({ ...d, staff: d.staff.map((x, j) => (i === j ? { ...x, ...field } : x)) })
  }
  const add = () =>
    update({
      ...d,
      staff: [
        ...d.staff,
        {
          id: crypto.randomUUID(),
          name: '新伙伴',
          is_store_manager: !d.staff.length,
          is_student: false,
          monthlyMaxHours: DEFAULT_MONTHLY_MAX_HOURS,
          mtdScheduledHours: 0,
          trailing_work_days: 0,
          priority_weight: Math.max(0, ...d.staff.map((s) => s.priority_weight)) + 1,
          has_green_lead: !d.staff.length,
          min_weekly_hours: 0,
          max_weekly_hours: 32,
          availability: Array(7).fill('available'),
        },
      ],
    })
  return (
    <section className={'panel roster' + (open ? '' : ' collapsed')}>
      <div className="between">
        <button className="bare" onClick={() => toggle(!open)} aria-expanded={open}>
          <Users />
          ③ 伙伴花名册与本周不可供班{' '}
          <em>
            {open
              ? d.staff.length + ' 人'
              : d.staff.length + ' 人 · 已设 ' + unavailableCount + ' 处约束 · 点击展开编辑'}
          </em>
          <ChevronDown className={open ? '' : '-rotate-90'} />
        </button>
        <div className="actions">
          <small>点击切换　可供 → 休 → 早禁 → 晚禁</small>
          <button disabled={d.staff.length >= 24} onClick={add}>
            <Plus />
            添加伙伴
          </button>
        </div>
      </div>
      <div className={'rosterCollapse' + (open ? ' isOpen' : '')}>
        <div className="rosterInner">
          <div className="matrix">
          <div className="matrixHead">
            <span>伙伴姓名</span>
            <span>身份</span>
            <span>当前结余 h</span>
            <span>优先权</span>
            <span>主岗</span>
            <span>目标 h</span>
            <span>上限 h</span>
            <span>上周连班</span>
            {weekdays.map((x) => (
              <span key={x}>{x}</span>
            ))}
            <span />
          </div>
          {d.staff.map((p, i) => {
            const ms = computeMemberMonthlyStatus(d, p, plan)
            const autoMtd = autoMtdMap[p.id] ?? 0
            return (
            <div className="matrixItem" key={p.id}>
              <div className="matrixMain">
                <input
                  aria-label="姓名"
                  maxLength={48}
                  value={p.name}
                  onChange={(e) => patch(i, { name: e.target.value })}
                />
                <Choice className={'manager '+roleOf(p)} aria-label={p.name+'身份'} value={roleOf(p)}
                  onChange={e=>update({...d,staff:assignRole(d.staff,i,e.target.value as StaffRole)})}>
                  <option value="manager">店长</option>
                  <option value="deputy">副店长</option>
                  <option value="partner">兼职加</option>
                  <option value="student">学生兼职</option>
                </Choice>
                {!isFullTime(p) ? <span>—</span> :
                  <BalanceInput label={p.name+'当前结余'} value={p.balance ?? 0}
                    commit={balance=>recalibrate({...d,staff:d.staff.map((x,j)=>i===j?{...x,balance}:x)})}/>}

                <label className="weight">
                  P
                  <input
                    type="number"
                    min="1"
                    value={p.priority_weight || ''}
                    onChange={(e) => patch(i, { priority_weight: +e.target.value })}
                  />
                </label>
                <button
                  className={p.has_green_lead ? 'lead' : ''}
                  aria-pressed={p.has_green_lead}
                  title="切换绿值资格"
                  onClick={() => patch(i, { has_green_lead: !p.has_green_lead })}
                >
                  {p.has_green_lead ? '值' : '—'}
                </button>
                {(['min_weekly_hours', 'max_weekly_hours'] as const).map((k) => (
                  <input
                    key={k}
                    aria-label={k}
                    type="number"
                    min={0}
                    max={168}
                    step={0.5}
                    value={p[k]}
                    onChange={(e) => patch(i, { [k]: +e.target.value })}
                  />
                ))}
                <Choice
                  className={p.trailing_work_days === 6 ? 'six' : ''}
                  aria-label={p.name + '上周连班'}
                  value={p.trailing_work_days}
                  onChange={(e) => patch(i, { trailing_work_days: +e.target.value })}
                >
                  {ticks.slice(0, 7).map((n) => (
                    <option value={n} key={n}>
                      {n} 天
                    </option>
                  ))}
                </Choice>
                {p.availability.map((a, j) =>
                  j === 0 && p.trailing_work_days === 6 ? (
                    <button
                      key={j}
                      className="avail six"
                      disabled
                      title="R7 · 上周连班满 6 天，周一必须休息"
                    >
                      满6必休
                    </button>
                  ) : (
                    <button
                      key={j}
                      className={'avail ' + a}
                      title={p.name + ' ' + weekdays[j] + ' · 13:00 分界'}
                      onClick={() =>
                        patch(i, {
                          availability: p.availability.map((v, k) =>
                            k === j ? states[(states.indexOf(v) + 1) % 4] : v,
                          ),
                        })
                      }
                    >
                      {['可供', '休', '早禁', '晚禁'][states.indexOf(a)]}
                    </button>
                  ),
                )}
                <button
                  title="移除伙伴"
                  className="bare remove"
                  onClick={() => {
                    if (confirm('移除 ' + p.name + '？'))
                      update({ ...d, staff: d.staff.filter((x) => x.id !== p.id) })
                  }}
                >
                  <Trash2 />
                </button>
              </div>
              <div className="matrixMonth">
                <label className="monthField">
                  <span title="含目标周之前的出勤、未结算班次与其他占用，不含将替换的本周班次">周前已占</span>
                  <DecimalHourInput
                    label={p.name + '本月已排工时'}
                    value={p.mtdScheduledHours ?? 0}
                    title="目标周之前当月已排工时（支持 0.1h 精度，可对照实排微调）"
                    commit={(v) =>
                      recalibrate({
                        ...d,
                        staff: d.staff.map((x, j) =>
                          i === j ? { ...x, mtdScheduledHours: v, mtdManual: true } : x,
                        ),
                      })
                    }
                  />
                  <span>h</span>
                </label>
                {p.mtdManual && autoMtd !== (p.mtdScheduledHours ?? 0) && (
                  <button
                    type="button"
                    className="monthResetBtn"
                    onClick={() =>
                      recalibrate({
                        ...d,
                        staff: d.staff.map((x, j) =>
                          i === j ? { ...x, mtdScheduledHours: autoMtd, mtdManual: false } : x,
                        ),
                      })
                    }
                  >
                    恢复定稿 {autoMtd}h
                  </button>
                )}
                <label className="monthField">
                  <span>月上限</span>
                  <DecimalHourInput
                    label={p.name + '月工时上限'}
                    value={p.monthlyMaxHours ?? defaultMonthlyMaxHours(p)}
                    title="单人自然月工时硬上限（按人员类别可配置）"
                    commit={(v) =>
                      recalibrate({
                        ...d,
                        staff: d.staff.map((x, j) =>
                          i === j ? { ...x, monthlyMaxHours: v } : x,
                        ),
                      })
                    }
                  />
                  <span>h</span>
                </label>
                <span
                  className={'monthQuota ' + ms.level}
                  title={
                    ms.nextMonthHours > 0
                      ? '含次月 ' + ms.nextMonthHours.toFixed(1) + 'h（计入次月额度）'
                      : undefined
                  }
                >
                  本月 {ms.projectedMonth.toFixed(1)}h / {ms.monthlyMax}h（
                  {ms.remainingMonth < 0
                    ? '超 ' + Math.abs(ms.remainingMonth).toFixed(1) + 'h'
                    : '余 ' + ms.remainingMonth.toFixed(1) + 'h'}
                  ）
                </span>
              </div>
            </div>
            )
          })}
          </div>
        </div>
      </div>
    </section>
  )
}

function Timeline({
  draft: d,
  plan: p,
  i,
  edit,
  busy,
}: {
  draft: Draft
  plan: Plan
  i: number
  edit: (s: Shift[]) => void
  busy: boolean
}) {
  const [selected, select] = useState('')
  const w = d.week_config,
    a = w.days[i].shift_open,
    b = w.days[i].shift_close,
    day = p.days[i],
    shifts = p.schedule[i]
  if (w.days[i].mode === 'closed')
    return (
      <div className="timeline between">
        <b>{dayLabel(d.week, i)}</b>
        <small>闭店停业 · 0h / 0杯 · 连班归零 · 红线豁免</small>
      </div>
    )
  const s = shifts.find((x) => x.id === selected)
  const dayCfg = w.days[i]
  const dayCurve =
    dayCfg.curve_source === 'leap' &&
    Array.isArray(dayCfg.recommended_curve) &&
    dayCfg.recommended_curve.length === 48
      ? dayCfg.recommended_curve
      : null
  const recSlice = dayCurve ? day.heat.map((_, j) => Math.round(dayCurve[j + a] ?? 0)) : null
  const redundantCount = recSlice
    ? day.heat.reduce((acc, v, j) => acc + (v > recSlice[j] ? 1 : 0), 0)
    : 0
  const protectedPeak = i < 5 && ['regular','inventory','monthly'].includes(w.days[i].mode)
  const meal = s && !s.rest_end && shifts.length >= 2
    ? [3,4,5].flatMap(length => ticks.map(start=>({start,end:start+length}))).find(({start,end}) =>
        (!protectedPeak || start >= 19) && start-s.start >= 5 && start-s.start <= 13 &&
        s.end-end >= 5 && s.end-end <= 13 && day.heat.slice(start-a,end-a).every(n=>n>=2))
    : undefined
  const layout = { gridTemplateColumns: 'repeat(' + (b - a) + ',minmax(0,1fr))' }
  function change(patch: Partial<Shift>) {
    edit(shifts.map((x) => (x === s ? { ...x, ...patch } : x)))
  }
  function segment(from: number, to: number, rest = false) {
    return <ShiftSegment from={from} to={to} start={a} rest={rest}/>
  }
  return (
    <div className="timeline">
      <div className="track">
        <strong>{dayLabel(d.week, i)}</strong>
        <div className="slots" style={layout}>
          {day.heat.map((_, j) => (
            <span key={j} title={clock(j + a)}>
              {j === 0
                ? clock(a)
                : j === b - a - 1
                  ? clock(b)
                  : j % (b - a > 30 ? 4 : 2) === 0 && j < b - a - 2
                    ? clock(j + a)
                    : ''}
            </span>
          ))}
        </div>
        <small>{day.hours} h</small>
      </div>
      {shifts.map((x) => {
        const m = d.staff.find((y) => y.id === x.id)!
        return (
          <div className="track" key={x.id}>
            <strong className="truncate">
              {m.name}
              {m.has_green_lead && <em>值</em>}
            </strong>
            <button
              className="slots bar"
              style={layout}
              title={span(x) + ' · 点击微调'}
              onClick={() => select(x.id === selected ? '' : x.id)}
            >
              {x.rest_end ? (
                <>
                  {segment(x.start, x.rest_start)}
                  {segment(x.rest_start, x.rest_end, true)}
                  {segment(x.rest_end, x.end)}
                </>
              ) : (
                segment(x.start, x.end)
              )}
            </button>
            <b>{hours(x)} h</b>
          </div>
        )
      })}
      <div className="track">
        <small>在岗人数</small>
        <div className="slots heat" style={layout}>
          {day.heat.map((v, j) => {
            const isRedundant = recSlice !== null && v > recSlice[j]
            return (
              <span
                key={j}
                title={
                  clock(j + a) +
                  ' · 在岗 ' +
                  v +
                  ' 人' +
                  (recSlice !== null
                    ? ' / 推荐 ' + recSlice[j] + ' 人' + (isRedundant ? '（冗余）' : '')
                    : '')
                }
                className={'h' + Math.min(v, 3) + (isRedundant ? ' redundant' : '')}
              >
                {v}
              </span>
            )
          })}
        </div>
        {redundantCount > 0 ? (
          <small className="redundantTag">冗余 {redundantCount}格</small>
        ) : (
          <small>0.5 h</small>
        )}
      </div>
      <div className="track">
        <small>推荐人数</small>
        <div className="slots recCurve" style={layout}>
          {recSlice ? (
            recSlice.map((r, j) => (
              <span
                key={j}
                title={clock(j + a) + ' · 推荐 ' + r + ' 人' + (day.heat[j] > r ? '（在岗冗余）' : '')}
                className={'r' + Math.min(r, 3) + (day.heat[j] > r ? ' redundant' : '')}
              >
                {r}
              </span>
            ))
          ) : (
            <span className="recFallback" style={{ gridColumn: '1 / -1' }}>
              未实抓曲线（估算降级）
            </span>
          )}
        </div>
        <small>{recSlice ? '实抓' : '降级'}</small>
      </div>
      {s && (
        <fieldset disabled={busy} className="adjust actions">
          <b>{d.staff.find((x) => x.id === s.id)?.name}</b> 上班
          <Time
            value={s.start}
            change={(start) => change({ start })}
            allow={(t) => t >= a && t < (s.rest_start || s.end)}
          />
          至{' '}
          <Time
            value={s.end}
            change={(end) => change({ end })}
            allow={(t) => t <= b && t > (s.rest_end || s.start)}
          />
          <button
            disabled={!s.rest_end && !meal}
            title="仅在其他伙伴能完整覆盖时安排中休"
            onClick={() =>
              change(
                s.rest_end
                  ? { rest_start: 0, rest_end: 0 }
                  : { rest_start: meal!.start, rest_end: meal!.end },
              )
            }
          >
            {s.rest_end ? '取消中休' : '添加中休'}
          </button>
          {!!s.rest_end && (
            <>
              中休{' '}
              <Time
                value={s.rest_start}
                change={(rest_start) => change({ rest_start })}
                allow={(t) => t > s.start && t < s.rest_end}
              />
              至{' '}
              <Time
                value={s.rest_end}
                change={(rest_end) => change({ rest_end })}
                allow={(t) => t > s.rest_start && t < s.end}
              />
            </>
          )}
          <Choice aria-label="替班伙伴" value={s.id} onChange={(e) => change({ id: e.target.value })}>
            {d.staff
              .filter((m) => m.id === s.id || !shifts.some((x) => x.id === m.id))
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
          </Choice>
          <button onClick={() => select('')}>完成</button>
        </fieldset>
      )}
      <div className="checks">
        {day.issues.map((issue, k) => (
          <span key={k} className={issue ? 'bad' : ''} title={issue || '通过'}>
            R{k + 1} {rules[k]}
          </span>
        ))}
      </div>
      {day.issues.map(
        (issue, k) =>
          issue && (
            <div className="err" key={k}>
              R{k + 1}　{issue}
            </div>
          ),
      )}
    </div>
  )
}
function Totals({
  draft: d,
  plan: p,
  measuredAvgCups,
  onSetDailyCups,
}: {
  draft: Draft
  plan: Plan
  measuredAvgCups?: number | null
  onSetDailyCups: (val: number | undefined) => void
}) {
  const cupsInfo = resolveDailyCups(d, measuredAvgCups)
  const scenarioRows = buildCupScenarios(cupsInfo.dailyAvg, cupsInfo.openDays, p.hours, p.base)
  return (
    <div className="summaries">
      <section className="panel">
        <h2>
          <Clock3 />
          伙伴周工时
        </h2>
        <div className="tableScroll">
          <table>
            <thead>
              <tr>
                <th>伙伴</th>
                <th>出勤</th>
                <th>本周末尾连班</th>
                <th>周工时</th>
                <th>目标 / 上限</th>
                <th>本月累计 / 剩余</th>
                <th>理论工时</th>
                <th>本周盈亏</th>
                <th>期初 → 期末结余</th>
              </tr>
            </thead>
            <tbody>
              {p.summary.map((row) => {
                const m = d.staff.find((x) => x.id === row.id)!
                const monthlyMax = row.monthly_max_hours ?? defaultMonthlyMaxHours(m)
                const projected = row.projected_month_hours ?? (m.mtdScheduledHours ?? 0) + row.hours
                const remaining = row.remaining_month_hours ?? monthlyMax - projected
                const mLevel = row.monthly_level ?? (remaining < 0 ? 'red' : remaining <= 10 ? 'amber' : 'ok')
                return (
                  <tr key={row.id}>
                    <td>{m.name}</td>
                    <td>{row.days} 天</td>
                    <td
                      className={row.ending_consecutive_days >= 6 ? 'six' : ''}
                      title={'跨周最长连班 ' + row.max_consecutive_in_window + ' 天'}
                    >
                      {row.ending_consecutive_days} 天
                      {m.is_store_manager && p.manager_warning && (
                        <strong className="warning">下周一受限</strong>
                      )}
                    </td>
                    <td className="ice">{row.hours} h</td>
                    <td>
                      {m.min_weekly_hours} / {row.effective_cap ?? m.max_weekly_hours} h
                    </td>
                    <td
                      title={
                        row.next_month_hours && row.next_month_hours > 0
                          ? '含次月 ' + row.next_month_hours.toFixed(1) + 'h（计入次月额度）'
                          : undefined
                      }
                    >
                      <span className={'monthQuota ' + mLevel}>
                        本月 {projected.toFixed(1)}h / {monthlyMax}h（
                        {remaining < 0 ? '超 ' + Math.abs(remaining).toFixed(1) + 'h' : '余 ' + remaining.toFixed(1) + 'h'}
                        ）
                      </span>
                    </td>
                    <td>{row.theory_hours == null ? '—' : row.theory_hours+' h'}</td>
                    <td>{row.week_delta == null ? '—' : formatBalance(row.week_delta)+' h'}</td>
                    <td>{row.ending_balance == null ? '—' : <>
                      {formatBalance(row.balance ?? 0)} → {formatBalance(row.ending_balance)} h
                      {row.balance_level !== 'ok' && <strong className={'balanceFlag '+row.balance_level}>
                        {row.balance_level==='red'?'越界':'临界'} · {row.ending_balance<0?'-37h':'+40h'}</strong>}
                    </>}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {p.manager_warning && <strong className="warning">{p.manager_warning}</strong>}
      </section>
      <section className="panel">
        <div className="between scenarioHead">
          <h2>
            <ChartNoAxesCombined />
            销量情景预估
          </h2>
          <div className="actions scenarioMeta">
            <span className={'cupsSourceBadge ' + cupsInfo.source}>{cupsInfo.label}</span>
            <label className="cupsInputLabel">
              日均
              <input
                aria-label="日均杯量"
                type="number"
                min={1}
                step={1}
                defaultValue={Math.round(cupsInfo.dailyAvg)}
                key={cupsInfo.source + '-' + Math.round(cupsInfo.dailyAvg)}
                onBlur={(e) => {
                  const v = Number(e.target.value)
                  if (Number.isFinite(v) && v > 0 && Math.round(v) !== Math.round(cupsInfo.dailyAvg)) {
                    onSetDailyCups(Math.round(v))
                  }
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
              />
              杯
            </label>
            {cupsInfo.source === 'manual' && (
              <button type="button" className="resetCupsBtn" onClick={() => onSetDailyCups(undefined)}>
                自动
              </button>
            )}
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>销量</th>
              <th>日均杯量</th>
              <th>本周总杯量</th>
              <th>杯 / 小时</th>
              <th>达成比</th>
            </tr>
          </thead>
          <tbody>
            {scenarioRows.map((row) => (
              <tr key={row.sales}>
                <td>{row.sales}%</td>
                <td className="dailyCupsCell">{row.dailyCups} 杯</td>
                <td>{row.weeklyCups} 杯</td>
                <td>{row.efficiency ?? '—'}</td>
                <td className="ice">{row.achievement == null ? '—' : row.achievement + '%'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <small>达成比 = 情景杯效 ÷ 基准杯效（按营业 {cupsInfo.openDays} 天联动换算）</small>
      </section>
    </div>
  )
}

const fmtSigned = (v: number) => (v > 0 ? '+' : '') + fmt(v)
const shortDate = (iso: string) => iso.slice(5).replace('-', '/')
const shortRange = (list: string[]) =>
  !list.length ? '' : list.length === 1 ? shortDate(list[0]) : shortDate(list[0]) + '–' + shortDate(list[list.length - 1])

const idlePull: PullUiState = {
  phase: 'idle',
  percent: 0,
  step: '',
  elapsedMs: 0,
  showBar: false,
}

export function Schedule({ notify, store='' }: { notify: Notify; store?:string }) {
  const [actual, setActual] = useState<ActualWeek>()
  const [pairs, setPairs] = useState<Record<string,string>>({})
  const [pending, choose] = useState<Draft>()
  const [manual, enter] = useState(false)
  const [modal, setModal] = useState<'saveFinal' | 'saveTpl' | 'library' | 'rules' | 'refBaselines' | null>(null)
  const [refBaselines, setRefBaselines] = useState<ScheduleBaselineRecord[]>([])
  const [rosterOpen, setRosterOpen] = useState(true)
  const [policyOpen, setPolicyOpen] = useState(false)
  const [measuredAvgCups, setMeasuredAvgCups] = useState<number | null>(null)
  const [space, set] = useState<Workspace>()
  useEffect(()=>{setActual(undefined);setPairs({})},[space?.current.week])
  const [plans, results] = useState<Plan[]>([])
  const [busy, wait] = useState(false)
  const [day, view] = useState(0)
  const [pullState, setPullState] = useState<PullUiState>(idlePull)
  const [checkingQuota, setCheckingQuota] = useState(false)
  const pullStartRef = useRef<number>(0)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const plansRef = useRef<HTMLDivElement>(null)
  const fail = (e: unknown) => notify(message(e), true)

  useEffect(() => {
    const unlisten = api.listenPull((ev) => {
      setPullState((prev) =>
        prev.phase === 'running' && prev.source === ev.source
          ? { ...prev, percent: ev.percent, step: ev.step }
          : prev,
      )
    })
    return () => {
      unlisten()
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (pullState.phase !== 'running') return
    const t = setInterval(() => {
      setPullState((prev) =>
        prev.phase === 'running'
          ? { ...prev, elapsedMs: Date.now() - pullStartRef.current }
          : prev,
      )
    }, 100)
    return () => clearInterval(t)
  }, [pullState.phase])

  function startPull(source: 'leap' | 'compass', initStep: string, quota=false) {
    setCheckingQuota(quota)
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    pullStartRef.current = Date.now()
    setPullState({
      phase: 'running',
      source,
      percent: 8,
      step: initStep,
      elapsedMs: 0,
      showBar: true,
    })
  }
  function finishPull(summary: string) {
    const elapsedMs = Date.now() - pullStartRef.current
    const fullSummary = summary + ' · ' + (elapsedMs / 1000).toFixed(1) + 's'
    setPullState((prev) => ({
      ...prev,
      phase: 'done',
      percent: 100,
      step: '已完成',
      elapsedMs,
      showBar: true,
      summary: fullSummary,
      errorText: undefined,
    }))
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = setTimeout(() => {
      setPullState((prev) => (prev.phase === 'done' ? { ...prev, showBar: false } : prev))
    }, 1500)
  }
  function failPull(reason: string) {
    const elapsedMs = Date.now() - pullStartRef.current
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    setPullState((prev) => ({
      ...prev,
      phase: 'error',
      elapsedMs,
      showBar: true,
      errorText: reason,
    }))
  }

  function save(value: Workspace) {
    set(value)
    api.persist(value).catch((e) => notify('草稿保存失败 · ' + message(e), true))
  }
  async function restore(value: Workspace) {
    set(value)
    results([])
    if (!value.current.plans.length) return
    wait(true)
    try {
      results(
        await Promise.all(
          value.current.plans.map(async (p) => (await api.solve(value.current, p)).plans[0]),
        ),
      )
    } catch (e) {
      fail(e)
    } finally {
      wait(false)
    }
  }
  async function reloadReferenceBaselines() {
    if (!api.scheduleListReferenceBaselines) return
    try {
      setRefBaselines(await api.scheduleListReferenceBaselines())
    } catch {
      /* ignore */
    }
  }
  useEffect(() => {
    void reloadReferenceBaselines()
    api
      .lossStatusCheck?.({ checkCloud: false })
      .then((res) => {
        const val = res?.daily_avg_cups?.value
        if (typeof val === 'number' && val > 0) setMeasuredAvgCups(val)
      })
      .catch(() => {})
    api
      .workspace()
      .then((raw) => {
        let value = raw ?? { current: seed(), history: [] }
        if (value.current.week !== monday()) {
          value = switchWeek(value, monday())
          save(value)
        }
        if (!value.current.plans.length) {
          const draft = value.current
          const config = draft.week_config
          value = {...value,current:{...draft,week_config:{...config,days:calendarDays(draft.week,config.days)}}}
        }
        value = syncMtdFromFinals(value)
        void restore(value)
      })
      .catch(fail)
  }, [])
  if (!space) return <div>正在读取本机排班…</div>
  const ws = space,
    d = space.current,
    w = d.week_config,
    p = plans[d.selected]
  const base = w.days.reduce((n, x) => n + effective(x).hours, 0)
  const closed = w.days.filter((day) => day.mode === 'closed')
  const deducted = closed.reduce((n, x) => n + x.hours, 0)
  const fullTimeRef = fullTimeReference(w.days)
  const currentOfficial = w.days.some((day) => day.official && day.mode !== 'closed')
  const needsCoverage = p?.days.some((day) => !day.exempt && day.heat.includes(0))
  const conflict = launchConflict(d) || countConflict(d)
  const invalid = p?.days.some((day) => day.issues[6] || day.issues[7] || day.issues[8])
  const unsafe = p?.summary.some(r=>r.balance_level==='red' || r.monthly_level==='red') || p?.days.some((x,i)=>
    x.issues[2] || x.issues[3] ||
    (['inventory','monthly'].includes(w.days[i].mode) && x.issues[1]))
  const managerId = d.staff.find((x) => x.is_store_manager)?.id
  const month = d.week.slice(0, 7)
  const monthNum = Number(month.slice(5))
  const ledgerEntry: MonthlyLedger = ws.monthly_ledgers?.[month] ?? {
    month,
    settled_until: '',
    settled_diff: 0,
  }
  const proj = projectMonthEnd(d, p, ledgerEntry, ws.finals)
  const live = actual?.week === d.week ? actual : undefined
  async function checkActual(){
    setActual(undefined)
    startPull('leap','逐日核对 LEAP 实排与月额度',true)
    try {
      const res=await api.leap(undefined,d.week,true)
      if(!res.ok)throw Error(res.reason)
      const data=res.actual
      if(!data || data.week!==d.week || data.days.length!==7) throw Error('未取得完整实排，保留原班表')
      const mapping:Record<string,string>={}
      for(const m of d.staff){
        const matches=data.people.filter(person=>person.name.trim()===m.name.trim())
        if(matches.length===1 && d.staff.filter(x=>x.name.trim()===m.name.trim()).length===1)
          mapping[m.id]=String(data.people.indexOf(matches[0]))
      }
      setPairs(mapping)
      setActual(data)
      finishPull('已读取七天实排，请在花名册核对')
    }catch(e){failPull(message(e));notify(message(e),true)}
  }
  function applyLimits(){
    if(!live)return
    const staff=d.staff.map(m=>{
      if(!pairs[m.id])return m
      const row=live.people[Number(pairs[m.id])]
      if(!row || row.base==null || !row.cap)return m
      const cap=Math.min(m.monthlyMaxHours??defaultMonthlyMaxHours(m),row.cap)
      return {...m,mtdScheduledHours:row.base,mtdManual:true,monthlyMaxHours:cap}
    })
    recalibrate({...d,staff})
  }
  async function exportWeek(source:ActualWeek, label:'LEAP 实排'|'本地方案'){
    const monthly=w.days.flatMap((x,i)=>x.mode==='monthly'?[i]:[])
    const path=await api.snapshotPng(await pngBytes(groupRoster(source,store,label,monthly)))
    if(path)notify('发群图已保存到本机')
  }

  function patchLedger(patch: Partial<MonthlyLedger>) {
    const merged: MonthlyLedger = {
      ...ledgerEntry,
      ...patch,
      month,
      updated_at: Date.now(),
    }
    save({
      ...ws,
      monthly_ledgers: { ...(ws.monthly_ledgers ?? {}), [month]: merged },
    })
  }
  function update(next: Draft) {
    save({ ...ws, current: { ...next, plans: [], selected: 0 } })
    results([])
    setRosterOpen(true)
  }
  async function run(job: () => Promise<void>) {
    wait(true)
    try {
      await job()
    } catch (e) {
      fail(e)
    } finally {
      wait(false)
    }
  }
  function importOfficial(rows: Reading[], source: string) {
    const next = withBaseline(d, rows, source, true)
    if (d.plans.length) choose(next)
    else update(next)
  }
  async function pull(ref?: ReferenceWeek) {
    startPull('leap', '连接 Chrome 9222')
    try {
      const result = await api.leap(ref, d.week)
      if (!result.ok) {
        failPull(result.reason)
        return
      }
      const expectedStart = addDaysIso(d.week, ref === 'prev2' ? -14 : ref ? -7 : 0)
      if (result.days.length !== 7 ||
          result.days.some((row, i) => row.date !== addDaysIso(expectedStart, i)) ||
          (result.detected_week_start && result.detected_week_start !== expectedStart) ||
          (result.detected_week_end && result.detected_week_end !== addDaysIso(expectedStart, 6))) {
        failPull('LEAP 七天日期与目标周不符，已保留原基线')
        return
      }
      const actualStart = result.days[0].date
      const actualEnd = result.days[6].date
      if (!ref) {
        importOfficial(result.days, 'LEAP ' + actualStart + '~' + actualEnd)
        finishPull('已同步 ' + shortDate(actualStart) + '–' + shortDate(actualEnd))
        if (result.days.some((x, i) => w.days[i].mode !== 'closed' && x.cups == null))
          notify('部分日期未提供杯量，已保留原杯量，请核对')
        return
      }
      const isAdjacent = actualStart === addDaysIso(d.week, -7)
      update({
        ...withBaseline(d, result.days, 'LEAP 参考 ' + actualStart + '~' + actualEnd),
        staff: carry(d.staff, isAdjacent ? result.attendance : undefined),
      })
      finishPull('已同步 ' + shortDate(actualStart) + '–' + shortDate(actualEnd))
      const missingCups = result.days.some((x, i) => w.days[i].mode !== 'closed' && x.cups == null)
      if (!isAdjacent && result.attendance?.length)
        notify('已载入 ' + actualStart + '~' + actualEnd + ' 参考基线，非相邻周未自动覆盖上周连班，请核对实际出勤')
      else if (missingCups)
        notify('已载入 ' + actualStart + '~' + actualEnd + ' 推荐工时，部分日期未提供杯量已保留原值')
    } catch (e) {
      failPull(message(e))
    }
  }
  async function pullCompass() {
    startPull('compass', '连接 Chrome 9222 并定位指南针会话')
    try {
      const res = await api.compassLabor(month)
      if (!res.ok) {
        failPull(res.reason)
        return
      }
      if (res.month !== month || !res.settled_until.startsWith(month + '-')) {
        failPull('已结算日期与所选月份不符，未覆盖原数据')
        return
      }
      patchLedger({
        month: res.month,
        settled_until: res.settled_until,
        attendance_hours: res.attendance_hours,
        exempt_hours: res.exempt_hours,
        net_hours: res.net_hours,
        auto_hours: res.auto_hours,
        settled_diff: res.settled_diff,
        achievement_pct: res.achievement_pct,
        area_rank_visible: res.area_rank_visible,
        area_rank: res.area_rank ?? null,
        area_total: res.area_total ?? null,
        area_avg_achievement: res.area_avg_achievement ?? null,
        area_permission_note: res.area_permission_note ?? '',
        source: res.source_board ?? '指南针',
      })
      finishPull('指南针已结至 ' + shortDate(res.settled_until))
    } catch (e) {
      failPull(message(e))
    }
  }
  async function compute(next = d, keep = false) {
    const useAuto = (next.week_config.target_mode ?? 'auto') === 'auto'
    const effNext = useAuto && !keep
      ? (() => {
          const rec = recommendTargetRange(next, ws.monthly_ledgers?.[next.week.slice(0, 7)])
          return { ...next, week_config: { ...next.week_config, low: rec.low, high: rec.high } }
        })()
      : next
    const list = await applyOfficial(effNext, keep, api.solve)
    results(list)
    if (!keep) view(0)
    save({
      ...ws,
      current: { ...effNext, plans: list.map((v) => savePlan(effNext, v)), selected: keep ? effNext.selected : 0 },
    })
    choose(undefined)
    if (!keep) {
      setRosterOpen(false)
      setTimeout(() => plansRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 120)
    }
    if (!keep && (list.length < 3 || list[0].passed < 9) && list[0].holiday_summary.open_days > 0)
      notify('当前约束下可选方案有限，请核对红线和人员供班', true)
  }
  function recalibrate(next: Draft) {
    if (next.plans.length) void run(() => compute(next, true))
    else save({...ws, current: next})
  }
  const theory = (theory_hours?: number) =>
    recalibrate({...d, week_config: {...w, theory_hours}})

  async function edit(i: number, shifts: Shift[]) {
    const next = (
      await api.solve(d, {
        title: p.title,
        schedule: p.schedule.map((row, j) => (j === i ? shifts : row)),
      })
    ).plans[0]
    const blocked = [2,3].filter(k=>next.days[i].issues[k]).map(k=>'R'+(k+1)+' '+next.days[i].issues[k])
    if (blocked.length) {
      notify('调整未应用 · '+blocked.join('；'),true)
      return
    }
    const list = plans.map((old, j) => (d.selected === j ? next : old))
    results(list)
    save({ ...ws, current: { ...d, plans: list.map((v) => savePlan(d, v)) } })
  }
  const setting = (field: Partial<typeof w>) => update({ ...d, week_config: { ...w, ...field,
    days: field.days ? calendarDays(d.week, field.days) : w.days } })
  const storeRules = normalizeStoreScheduleRules(ws.store_rules)
  function saveStoreRules(nextRules: StoreScheduleRules) {
    const early = Math.round(nextRules.openBufferMinutes / 30)
    const late = Math.round(nextRules.closeBufferMinutes / 30)
    const nextStore = { ...w.store, early, late }
    let nextWeek = bindTemplates(
      { ...w, monday_manager_launch: nextRules.mondayManagerLaunch },
      nextStore,
    )
    if (!nextRules.fridayDoubleClose && nextWeek.days[4]?.mode === 'inventory' && !nextWeek.days[4].manualMode) {
      nextWeek = {
        ...nextWeek,
        days: nextWeek.days.map((day, idx) => (idx === 4 ? { ...day, mode: 'regular' } : day)),
      }
    } else if (nextRules.fridayDoubleClose && nextWeek.days[4]?.mode === 'regular' && !nextWeek.days[4].manualMode) {
      nextWeek = {
        ...nextWeek,
        days: nextWeek.days.map((day, idx) => (idx === 4 ? { ...day, mode: 'inventory' } : day)),
      }
    }
    const nextStaff = d.staff.map((m) =>
      !m.is_student && (m.monthlyMaxHours == null || m.monthlyMaxHours === storeRules.regionMonthlyMaxHours)
        ? { ...m, monthlyMaxHours: nextRules.regionMonthlyMaxHours }
        : m,
    )
    save({
      ...ws,
      store_rules: nextRules,
      current: { ...d, week_config: nextWeek, staff: nextStaff, plans: [], selected: 0 },
    })
    results([])
    notify('门店排班规则已保存')
  }
  const sameWeekFinal = (ws.finals ?? []).find((f) => f.week === d.week)
  const policy = weekPolicies(w)
  function changePolicy(field: Partial<Week>) {
    const next = {...d,week_config:{...w,...field},plans:[],selected:0}
    const hadPlans = !!d.plans.length
    update(next)
    if(hadPlans) void run(()=>compute(next))
  }
  const openDays = w.days.filter((x) => x.mode !== 'closed')
  const leapCurveDays = openDays.filter(
    (x) =>
      x.curve_source === 'leap' &&
      Array.isArray(x.recommended_curve) &&
      x.recommended_curve.length === 48,
  ).length
  const hasLeapCurve = openDays.length > 0 && leapCurveDays > 0
  return (
    <fieldset className="planner" disabled={busy}>
      <div className="between titleRow">
        <div className="actions">
          <h1>排班计算</h1>
          <WeekPicker week={d.week} change={(iso) => {
            if (iso === d.week) return
            setPullState(idlePull)
            view(0)
            setRosterOpen(true)
            const value = switchWeek(ws, iso)
            save(value)
            void restore(value)
          }} />
          <span
            className={'curveStatusBadge ' + (hasLeapCurve ? 'leap' : 'fallback')}
            title={
              hasLeapCurve
                ? `已实抓 ${leapCurveDays}/${openDays.length} 个营业日的外部半小时推荐人数曲线`
                : '当前基线未含实抓推荐人数曲线，正使用估算规则降级；点击「从外部数据源拉取本周基线」即可实抓'
            }
          >
            {hasLeapCurve ? '曲线：实抓同步' : '曲线：估算降级'}
          </span>
        </div>
        <div className="actions">
          <button type="button" onClick={() => setModal('rules')}>
            <SlidersHorizontal />
            门店规则
          </button>
          <button type="button" onClick={() => setModal('refBaselines')}>
            <BookOpen />
            参考基线库
            <em>{refBaselines.length}</em>
          </button>
          <button onClick={() => setModal('saveFinal')}>
            <BookmarkPlus />
            存为本周定稿
          </button>
          <button onClick={() => setModal('saveTpl')}>
            <Layers />
            存为周模板
          </button>
          <button className="tinted" onClick={() => setModal('library')}>
            <FolderKanban />
            定稿与模板库
            <em>
              {(ws.finals ?? []).length}/{(ws.templates ?? []).length}
            </em>
          </button>
        </div>
      </div>
      <WeekEditor
        draft={d}
        ledger={ledgerEntry}
        setting={setting}
        manual={() => enter(true)}
        office={() => setting({ days: baseline(w.store).map((day,i)=>w.days[i].manualMode ? {...day,mode:w.days[i].mode,manualMode:true} : day), source: '写字楼默认', previous: undefined })}
        local={() => run(async () => update(usePrior(ws)))}
        pull={(ref) => run(() => pull(ref))}
        pullState={pullState.source === 'leap' && !checkingQuota ? pullState : idlePull}
        dismissPull={() => setPullState(idlePull)}
      />
      {modal === 'rules' && (
        <StoreRulesModal
          rules={storeRules}
          onSave={saveStoreRules}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'refBaselines' && (
        <ReferenceBaselineLibraryModal
          weekStart={d.week}
          items={refBaselines}
          onReload={reloadReferenceBaselines}
          onClose={() => setModal(null)}
          notify={notify}
        />
      )}
      {modal === 'saveFinal' && (
        <SaveFinalModal
          week={d.week}
          existing={sameWeekFinal}
          close={() => setModal(null)}
          save={(name, mode) => {
            save(syncMtdFromFinals(upsertFinal(ws, name, mode)))
            setModal(null)
            notify(mode === 'overwrite' && sameWeekFinal ? '本周定稿已覆盖更新' : '已存为本周定稿')
          }}
        />
      )}
      {modal === 'saveTpl' && (
        <SaveTemplateModal
          close={() => setModal(null)}
          save={(name) => {
            save(saveWeekTemplate(ws, name))
            setModal(null)
            notify('已保存到周模板库')
          }}
        />
      )}
      {modal === 'library' && (
        <LibraryModal
          ws={ws}
          close={() => setModal(null)}
          loadFinal={(f) => {
            const loaded: Draft =
              f.week === d.week
                ? JSON.parse(JSON.stringify({ ...f, id: undefined, name: undefined, saved_at: undefined }))
                : {
                    ...JSON.parse(JSON.stringify({ ...f, id: undefined, name: undefined, saved_at: undefined })),
                    week: d.week,
                    week_config: { ...f.week_config, days: calendarDays(d.week,f.week_config.days), monday_manager_launch: w.monday_manager_launch },
                    staff: carryDraft(
                      f.staff.map((m) => ({
                        ...m,
                        trailing_work_days: d.staff.find((x) => x.id === m.id)?.trailing_work_days ?? 0,
                      })),
                      f,
                      d.week,
                    ),
                  }
            const nextWs = { ...ws, current: loaded }
            save(nextWs)
            void restore(nextWs)
            notify('已加载定稿「' + f.name + '」')
          }}
          renameFinal={(id, name) => save(renameFinal(ws, id, name))}
          deleteFinal={(id) => save(syncMtdFromFinals(deleteFinal(ws, id)))}
          applyTemplate={(t) => {
            update(applyWeekTemplate(d, t))
            notify('已套用模板「' + t.name + '」')
          }}
          renameTemplate={(id, name) => save(renameWeekTemplate(ws, id, name))}
          deleteTemplate={(id) => save(deleteWeekTemplate(ws, id))}
          clearHistory={() => {
            save(clearLegacyHistory(ws))
            notify('旧版自动草稿已清理')
          }}
        />
      )}
      {manual && (
        <ManualBaseline
          draft={d}
          close={() => enter(false)}
          apply={(rows) => {
            enter(false)
            importOfficial(rows, '手动正式录入')
          }}
        />
      )}
      {pending && (
        <Popup title="正式出账 · 选择校准方式" close={() => choose(undefined)}>
          <p>
            原推荐 {fmt(base)} h　→　正式{' '}
            {fmt(pending.week_config.days.reduce((n, x) => n + effective(x).hours, 0))}{' '}
            h。原方案如需留档，可在校准前点击「存为本周定稿」。
          </p>
          <div className="modalActions">
            <button className="primary" onClick={() => run(() => compute(pending, true))}>
              仅校准工时 · 保留当前班表微调
            </button>
            <button onClick={() => run(() => compute(pending))}>覆盖并重新求解</button>
          </div>
        </Popup>
      )}
      <div className="holidayLedger">
        <span className={currentOfficial ? 'official' : 'estimate'} title={w.source}>
          {currentOfficial ? '正式基线 · ' + w.source : '预估基线（待正式出账校准）'}
        </span>
        <span>
          营业 <b>{7 - closed.length}</b> 天 · 闭店 <b>{closed.length}</b> 天
        </span>
        <span>
          闭店扣减 <b>{fmt(deducted)} h</b>
        </span>
        <label className="theory">本周理论工时
          <HourInput label="本周理论工时" theory value={w.theory_hours ?? fullTimeRef} commit={theory}/> h
          {w.theory_hours != null && <button onClick={()=>theory()}>自动 {fullTimeRef}h</button>}
        </label>
      </div>
      <section className="panel mtdPanel">
        <div className="between mtdHead">
          <div className="actions">
            <h2>
              <Gauge />
              ② 本月工时盘子与月底推演
            </h2>
            <span className="splitChip inMonth">
              计入 {monthNum} 月 {shortRange(proj.in_month_dates) || '0 天'} ({proj.in_month_dates.length}天)
            </span>
            {proj.next_month_dates.length > 0 && (
              <span className="splitChip nextMonth">
                次月起算 {shortRange(proj.next_month_dates)} ({proj.next_month_dates.length}天)
              </span>
            )}
            {ledgerEntry.area_rank_visible && ledgerEntry.area_rank ? (
              <span className="splitChip areaChip">
                区域 #{ledgerEntry.area_rank}/{ledgerEntry.area_total} · 均值 {ledgerEntry.area_avg_achievement}%
              </span>
            ) : null}
          </div>
          <button className="tinted" onClick={() => run(pullCompass)}>
            <RefreshCw className={pullState.phase === 'running' && pullState.source === 'compass' ? 'animate-spin' : ''} />
            从经营看板拉取本月已结算工时
          </button>
        </div>
        {pullState.source === 'compass' && <PullProgressStrip state={pullState} dismiss={() => setPullState(idlePull)} />}
        <div className="mtdGrid">
          <div className="mtdInputs">
            <label>
              已结截止
              <input
                type="date"
                aria-label="已结截止日期"
                value={ledgerEntry.settled_until}
                onChange={(e) => patchLedger({ settled_until: e.target.value })}
              />
            </label>
            <label>
              净营业 h
              <input
                type="number"
                step={0.1}
                aria-label="已结净营业工时"
                value={ledgerEntry.net_hours ?? ''}
                onChange={(e) => {
                  const net = e.target.value === '' ? undefined : +e.target.value
                  const auto = ledgerEntry.auto_hours
                  patchLedger({
                    net_hours: net,
                    ...(net != null && auto != null
                      ? {
                          settled_diff: Math.round((net - auto) * 100) / 100,
                          achievement_pct: net > 0 ? Math.round((auto / net) * 10000) / 100 : null,
                        }
                      : {}),
                  })
                }}
              />
            </label>
            <label>
              自动排班 h
              <input
                type="number"
                step={0.1}
                aria-label="已结自动排班工时"
                value={ledgerEntry.auto_hours ?? ''}
                onChange={(e) => {
                  const auto = e.target.value === '' ? undefined : +e.target.value
                  const net = ledgerEntry.net_hours
                  patchLedger({
                    auto_hours: auto,
                    ...(net != null && auto != null
                      ? {
                          settled_diff: Math.round((net - auto) * 100) / 100,
                          achievement_pct: net > 0 ? Math.round((auto / net) * 10000) / 100 : null,
                        }
                      : {}),
                  })
                }}
              />
            </label>
            <label>
              已结差异 h
              <input
                type="number"
                step={0.1}
                aria-label="已结工时差异"
                value={ledgerEntry.settled_diff}
                onChange={(e) => patchLedger({ settled_diff: +e.target.value })}
              />
            </label>
            <label>
              已结达成 %
              <input
                type="number"
                step={0.01}
                aria-label="已结达成比"
                value={ledgerEntry.achievement_pct ?? ''}
                onChange={(e) =>
                  patchLedger({ achievement_pct: e.target.value === '' ? null : +e.target.value })
                }
              />
            </label>
            {proj.gap_dates.length > 0 && (
              proj.uncovered_gap_dates.length > 0 ? (
                <label className="gapField" title={'未结算过渡期 ' + shortRange(proj.uncovered_gap_dates) + ' 暂无定稿'}>
                  余日预估差 ({shortRange(proj.uncovered_gap_dates)})
                  <input
                    type="number"
                    step={0.5}
                    aria-label="本周余日预估差"
                    value={ledgerEntry.gap_estimate_diff ?? 0}
                    onChange={(e) => patchLedger({ gap_estimate_diff: +e.target.value })}
                  />
                </label>
              ) : (
                <div className="gapAuto">
                  <small>过渡期 {shortRange(proj.gap_dates)}（定稿）</small>
                  <b>{fmtSigned(proj.gap_diff)} h</b>
                </div>
              )
            )}
          </div>
          <div className="mtdResults">
            <div className="mtdStat">
              <small>本周{p ? '实排' : '目标'}差异</small>
              <b>{fmtSigned(proj.week_diff)} h</b>
            </div>
            <div className={'mtdStat heroStat tier-' + proj.safety.tier}>
              <small>照此排 {monthNum} 月底预计差异</small>
              <strong>{fmtSigned(proj.projected_month_diff)} h</strong>
              <span className={'safetyBadge tier-' + proj.safety.tier}>{proj.safety.label}</span>
            </div>
            <div className="mtdStat">
              <small>预计月底达成比</small>
              <b
                className={
                  proj.projected_achievement_pct != null &&
                  proj.projected_achievement_pct >= storeRules.sweetSpotMinPct &&
                  proj.projected_achievement_pct <= storeRules.sweetSpotMaxPct
                    ? 'sweetPct'
                    : ''
                }
              >
                {proj.projected_achievement_pct == null ? '—' : proj.projected_achievement_pct + '%'}
              </b>
              <small>目标区间 {storeRules.sweetSpotMinPct}%–{storeRules.sweetSpotMaxPct}%</small>
            </div>
          </div>
        </div>
      </section>
      <Roster draft={d} plan={p} finals={ws.finals} recalibrate={recalibrate} update={update} open={rosterOpen} toggle={setRosterOpen} />
      <section className="panel quotaCheck">
        <div className="between">
          <div><b>月额度核对</b><small>周前已占 = 外部月累计 − 本周同月可替换班次，含尚未结算的前序班次</small></div>
          <button onClick={()=>run(checkActual)}><RefreshCw/>读取外部实排</button>
        </div>
        {checkingQuota && <PullProgressStrip state={pullState} dismiss={() => setPullState(idlePull)} />}
        {live && <>
          {d.staff.map(m=>{
            const choice=pairs[m.id]??''
            const row=choice===''?undefined:live.people[Number(choice)]
            return <div className="quotaRow" key={m.id}>
              <b>{m.name}</b>
              <Choice aria-label={m.name+'网页对应伙伴'} value={choice}
                onChange={e=>setPairs({...pairs,[m.id]:e.target.value})}>
                <option value="">不回填</option>
                {live.people.map((r,j)=><option value={String(j)} key={j}
                  disabled={choice!==String(j)&&Object.values(pairs).includes(String(j))}>{r.name} · {r.used??'—'}h</option>)}
              </Choice>
              {row?.base!=null ? <><span>{row.used} − {row.replace} → <b>{row.base}h</b>　原填 {m.mtdScheduledHours??0}h</span>
                <span>本月可排 {Math.max(0,Math.floor((Math.min(row.cap!,m.monthlyMaxHours??defaultMonthlyMaxHours(m))-row.base)*2+1e-7)/2)}h</span></>
                : <small>{row?'非未来周或额度数据不全，请手动核对':'未匹配，请选择对应伙伴'}</small>}
            </div>
          })}
          <div className="actions">
            <button disabled={!Object.values(pairs).some(v=>v!==''&&live.people[Number(v)]?.base!=null)}
              onClick={applyLimits}>回填匹配额度并复核</button>
            <button onClick={()=>run(()=>exportWeek(live,'LEAP 实排'))}><Download/>实排发群图</button>
            <button className="bare" onClick={()=>setActual(undefined)}>收起</button>
            <small>仅更新匹配行，取较低月上限。实排图使用本次网页读数，月盘标记沿用本周设置。</small>
          </div>
        </>}
      </section>
      {conflict && (
        <div className="err conflict" role="alert">
          {conflict}
        </div>
      )}
      <div className="between resultHead"><h2>④ 生成班表与结果核验</h2>
        <div className="actions">
          <button
            disabled={!p || needsCoverage || invalid || !!unsafe}
            onClick={() =>
              run(async () => {
                await api.copyRoster(textRoster(d, p))
                notify('排班文本已复制')
              })
            }
          >
            <Copy />
            一键复制排班文本
          </button>
          <button
            disabled={!p || needsCoverage || invalid || !!unsafe}
            onClick={() =>
              run(async () => {
                const path = await api.snapshotPng(await pngRoster(d, p))
                if (path) notify('快照已保存 · ' + path)
              })
            }
          >
            <Download />
            导出排班快照 PNG
          </button>
          <button disabled={!p || p.passed!==9 || !!unsafe || needsCoverage}
            onClick={()=>run(()=>exportWeek(localRoster(d,p),'本地方案'))}><Download/>本地方案发群图</button>
        </div>
      </div>
      <div className="policyCollapseWrap">
        <button
          type="button"
          className="bare policyCollapseToggle"
          aria-expanded={policyOpen}
          onClick={() => setPolicyOpen(!policyOpen)}
        >
          <ChevronDown className={policyOpen ? '' : '-rotate-90'} />
          <span>策略微调</span>
          <em>
            {coverageStrategyOf(w) === 'curve_adaptive' ? '曲线自适应' : '手动到离岗覆写'} ·{' '}
            {policy.fulltimeBalancePolicy === 'balanced' ? '温和均衡' : policy.fulltimeBalancePolicy === 'catchup_first' ? '优先补全职' : '让利兼职'} ·{' '}
            {policy.weekendRelayPolicy === 'relay' ? '跨日交替' : policy.weekendRelayPolicy === 'full_day' ? '单人整天' : '自动'}
          </em>
        </button>
        {policyOpen && (
          <div className="policyRow">
            <div className="policyGroup" role="group" aria-label="覆盖策略">
              <span>覆盖策略</span>
              <div className="policySeg">
                {([
                  ['curve_adaptive', '跟随推荐曲线自适应', '按外部半小时推荐人数曲线自动匹配早/午/晚高峰'],
                  ['manual_override', '手动到离岗覆写', '强制应用下方固定到位上限与离岗底线'],
                ] as const).map(([v, label, title]) => (
                  <button
                    key={v}
                    type="button"
                    title={title}
                    aria-pressed={coverageStrategyOf(w) === v}
                    onClick={() => changePolicy({ coverageStrategy: v })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="policyGroup" role="group" aria-label="工作日到离岗微调">
              <span>工作日到离岗</span>
              <span className="weekdayFloor" title="仅在「手动到离岗覆写」或无实抓曲线降级时生效">
                <Choice className="floorChoice" aria-label="工作日到位上限" value={policy.weekdayMaxSecondArrival}
                  onChange={e => changePolicy({ weekdayMaxSecondArrival: e.target.value as WeekdayArrival })}>
                  <option value="07:30" label="到位 ≤ 07:30">07:30</option>
                  <option value="08:00" label="到位 ≤ 08:00">08:00</option>
                  <option value="08:30" label="到位 ≤ 08:30">08:30</option>
                  <option value="none" label="到位不限">不限</option>
                </Choice>
                <Choice className="floorChoice" aria-label="工作日离岗底线" value={policy.weekdayMinOffTime}
                  onChange={e => changePolicy({ weekdayMinOffTime: e.target.value as WeekdayOffTime })}>
                  <option value="16:00" label="离岗 ≥ 16:00">离岗 ≥ 16:00</option>
                  <option value="15:00" label="离岗 ≥ 15:00">离岗 ≥ 15:00</option>
                  <option value="none" label="离岗不限">离岗不限</option>
                </Choice>
              </span>
            </div>
            <div className="policyGroup" role="group" aria-label="全职结余策略">
              <span>全职结余策略</span>
              <div className="policySeg">{([
                ['balanced','温和均衡','−20～+20h 舒适带，工作日微补欠；严重偏离加权纠偏'],
                ['catchup_first','优先补全职','负结余优先补欠，仍受周上限与 −37/+40h 红线约束'],
                ['share_parttime','让利兼职','优先伙伴目标工时；允许低于全职理论，仍守结余红线'],
              ] as const).map(([v,label,title])=><button key={v} type="button" title={title} aria-pressed={policy.fulltimeBalancePolicy===v} onClick={()=>changePolicy({fulltimeBalancePolicy:v})}>{label}</button>)}</div>
            </div>
            <div className="policyGroup" role="group" aria-label="双休跨日交替">
              <span>双休跨日交替</span>
              <div className="policySeg">{([
                ['relay','跨日交替','周六/周日优先分由不同绿值值守（不影响单日双人接力）'],
                ['full_day','单人整天','单轮/低峰优先单人整天、另一天整休'],
                ['auto','自动','不施加双休跨日交替偏好'],
              ] as const).map(([v,label,title])=><button key={v} type="button" title={title} aria-pressed={policy.weekendRelayPolicy===v} onClick={()=>changePolicy({weekendRelayPolicy:v})}>{label}</button>)}</div>
            </div>
          </div>
        )}
      </div>
      <div className="between runRow">
        <div className="actions">
          <button className="primary" disabled={!!conflict} onClick={() => run(() => compute())}>
            <Sparkles />
            {busy ? '处理中…' : '生成最优排班方案'}
          </button>
          <span>
            推荐工时 <b>{fmt(base)} h</b>
          </span>
          <span>
            目标工时{' '}
            <b>
              {fmt((base * w.low) / 100)} – {fmt((base * w.high) / 100)} h
            </b>
          </span>
        </div>
        {p ? (
          <span>
            周内对冲池 <b>{p.remaining.map((n) => (n > 0 ? '+' : '') + n).join(' ~ ')} h</b>
          </span>
        ) : (
          <small>按 13:00 区分早晚班 · 修改输入后重新计算</small>
        )}
      </div>
      {!!p && (
        <>
          {!!p.capacity_notes.length && (
            <div className="capacity">
              {p.capacity_notes.map((note, i) => (
                <p key={i}>{note}</p>
              ))}
            </div>
          )}
          {needsCoverage && (
            <div className="err">存在无人覆盖时段，暂不可复制或导出，请检查供班与绿值资格。</div>
          )}
          {unsafe && <div className="err">全职结余、月工时上限、盘点闭店、中休或覆盖与起止规则未通过，请核对班表后再导出。</div>}
          {invalid && (
            <div role="alert" className="err">
              R7 / R8 / R9 校验未通过，暂不可复制或导出。
              {p.days
                .map((day, i) =>
                  day.issues.slice(6).some(Boolean)
                    ? weekdays[i] + ' ' + day.issues.slice(6).join(' ')
                    : '',
                )
                .join(' ')}
            </div>
          )}
          <div className="plans" ref={plansRef} style={{gridTemplateColumns:'repeat('+plans.length+', minmax(0,1fr))'}}>
            {plans.map((v, i) => {
              const vp = projectMonthEnd(d, v, ledgerEntry, ws.finals)
              return (
                <button
                  key={i}
                  aria-pressed={d.selected === i}
                  className={d.selected === i ? 'picked' : ''}
                  onClick={() => save({ ...ws, current: { ...d, selected: i } })}
                >
                  <div className="between">
                    <strong>
                      方案 {i + 1} · {v.title}
                    </strong>
                    <em>{v.score} 分</em>
                  </div>
                  <div className="between stats">
                    {['周总工时', '占推荐', managerId ? '店长工时' : '首位工时', '排班红线'].map(
                      (label, j) => (
                        <div key={j}>
                          <small>{label}</small>
                          <b className={j === 3 ? (v.passed === 9 ? 'ok' : 'err') : ''}>
                            {
                              [
                                v.hours + ' h',
                                v.ratio + '%',
                                (v.summary.find((x) => x.id === managerId) ?? v.summary[0]).hours + ' h',
                                v.passed + '/9',
                              ][j]
                            }
                          </b>
                        </div>
                      ),
                    )}
                  </div>
                  <div className="planProj">
                    <span>本周差 {fmtSigned(vp.week_diff)}h</span>
                    <span className={'planTier tier-' + vp.safety.tier}>
                      {monthNum}月底预计 {fmtSigned(vp.projected_month_diff)}h
                    </span>
                    {vp.projected_achievement_pct != null && (
                      <span>达成 {vp.projected_achievement_pct}%</span>
                    )}
                  </div>
                  {v.manager_warning && <strong className="warning">{v.manager_warning}</strong>}
                </button>
              )
            })}
          </div>
          <section className="panel gantt">
            <div className="between">
              <div className="actions tabs">
                {[...weekdays, '全周'].map((x, i) => (
                  <button key={i} className={day === i ? 'current' : ''} onClick={() => view(i)}>
                    {x}
                    {i < 7 && p.days[i].issues.some(Boolean) && <sup>●</sup>}
                  </button>
                ))}
              </div>
              <div className="actions key">
                <span>上班</span>
                <span>中休</span>
                <span>冗余</span>
                <small>点击班次微调</small>
              </div>
            </div>
            {p.days.map(
              (_, i) =>
                (day === i || day === 7) && (
                  <Timeline
                    key={i + '-' + d.selected}
                    draft={d}
                    plan={p}
                    i={i}
                    busy={busy}
                    edit={(shifts) => run(() => edit(i, shifts))}
                  />
                ),
            )}
            <div className="between note">
              <span>
                <ShieldCheck />
                按每日排班窗口核验 · 盘点日末 2 小时双人在岗 · 单轮与低峰无缝值守
              </span>
              <span>
                <CheckCircle2 />
                红线核验 {p.passed} 项通过
              </span>
            </div>
            <p className="staggerNote">账面按错峰合规排班以防系统校验异常，门店现场实际休息时间可由店长灵活拆分</p>
          </section>
          <Totals
            draft={d}
            plan={p}
            measuredAvgCups={measuredAvgCups}
            onSetDailyCups={(val) =>
              save({
                ...ws,
                current: {
                  ...d,
                  week_config: {
                    ...w,
                    daily_avg_cups: val,
                    daily_avg_cups_source: val == null ? undefined : 'manual',
                  },
                },
              })
            }
          />
        </>
      )}
    </fieldset>
  )
}
