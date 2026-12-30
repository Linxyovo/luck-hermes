export const modes = ['regular', 'inventory', 'monthly', 'weekend', 'closed', 'holiday'] as const
export type Mode = (typeof modes)[number]
export type ShiftWindow = {
  business_open: number
  business_close: number
  shift_open: number
  shift_close: number
}
export type Period = { id: string; name: string; open: number; close: number }
export type StoreHours = { periods: Period[]; bindings: string[]; early: number; late: number }
export const dayStaffingModes = ['auto', 'solo', 'day_relay'] as const
export type DayStaffing = (typeof dayStaffingModes)[number]
export const coverageStrategies = ['curve_adaptive', 'manual_override'] as const
export type CoverageStrategy = (typeof coverageStrategies)[number]
export type Reading = {
  closed?: boolean
  plan_closed?: boolean
  business_open?: number
  business_close?: number
  hourly_cups?: Record<string, number>
  recommended_curve?: number[] | null
  curve_source?: 'leap' | 'fallback'
  hours: number
  cups?: number
  orders?: number
}
export type Day = ShiftWindow & {
  hours: number
  cups: number
  mode: Mode
  staffing?: DayStaffing
  recommended_curve?: number[] | null
  curve_source?: 'leap' | 'fallback'
  manualMode?: boolean
  autoFrom?: Mode
  orders?: number
  factor?: number
  reference?: { hours: number; ticks: number }
  estimated?: number
  official?: boolean
}
export type TargetMode = 'auto' | 'ratio' | 'delta'
export const weekdayOffTimes = ['16:00','15:00','none'] as const
export const balancePolicies = ['balanced','catchup_first','share_parttime'] as const
export const relayPolicies = ['relay','full_day','auto'] as const
export type WeekdayOffTime = typeof weekdayOffTimes[number]
export const weekdayArrivals = ['07:30','08:00','08:30','none'] as const
export type WeekdayArrival = typeof weekdayArrivals[number]
export type BalancePolicy = typeof balancePolicies[number]
export type RelayPolicy = typeof relayPolicies[number]
export const defaultPolicies = {weekdayMaxSecondArrival:'08:00',weekdayMinOffTime:'16:00',fulltimeBalancePolicy:'balanced',weekendRelayPolicy:'relay'} as const
export function weekPolicies(w: Week) {
  return {
    weekdayMinOffTime:w.weekdayMinOffTime ?? defaultPolicies.weekdayMinOffTime,
    weekdayMaxSecondArrival:w.weekdayMaxSecondArrival ?? defaultPolicies.weekdayMaxSecondArrival,
    fulltimeBalancePolicy:w.fulltimeBalancePolicy ?? defaultPolicies.fulltimeBalancePolicy,
    weekendRelayPolicy:w.weekendRelayPolicy ?? defaultPolicies.weekendRelayPolicy,
  }
}
export function coverageStrategyOf(w: Week): CoverageStrategy {
  return w.coverageStrategy ?? 'curve_adaptive'
}
export type Week = {
  theory_hours?: number
  coverageStrategy?: CoverageStrategy
  daily_avg_cups?: number
  daily_avg_cups_source?: 'measured' | 'baseline' | 'manual'
  weekdayMinOffTime?: WeekdayOffTime
  weekdayMaxSecondArrival?: WeekdayArrival
  fulltimeBalancePolicy?: BalancePolicy
  weekendRelayPolicy?: RelayPolicy
  monday_manager_launch: boolean
  store: StoreHours
  low: number
  high: number
  target_mode?: TargetMode
  days: Day[]
  previous?: Day[]
  source?: string
}
export type ReferenceWeek = 'prev' | 'current' | 'prev2'
export type PullProgress = {
  source: 'leap' | 'compass'
  percent: number
  step: string
}
export type SafetyTier = 'safe' | 'sweet' | 'tight' | 'danger'
export type CompassLabor =
  | {
      ok: true
      month: string
      month_start: string
      settled_until: string
      attendance_hours: number
      exempt_hours: number
      exempt_reconciled?: boolean
      net_hours: number
      auto_hours: number
      actual_schedule_hours?: number
      settled_diff: number
      achievement_pct: number | null
      hr_efficiency?: number | null
      auto_efficiency?: number | null
      area_rank_visible: boolean
      area_rank?: number | null
      area_total?: number | null
      area_avg_achievement?: number | null
      area_permission_note?: string
      source_board?: string
      fields_hit?: string[]
    }
  | { ok: false; reason: string }
export type MonthlyLedger = {
  month: string
  settled_until: string
  attendance_hours?: number
  exempt_hours?: number
  net_hours?: number
  auto_hours?: number
  settled_diff: number
  achievement_pct?: number | null
  gap_estimate_diff?: number
  area_rank_visible?: boolean
  area_rank?: number | null
  area_total?: number | null
  area_avg_achievement?: number | null
  area_permission_note?: string
  updated_at?: number
  source?: string
}
export type SavedFinal = Draft & {
  id: string
  name: string
  saved_at: number
}
export type WeekTemplate = {
  id: string
  name: string
  saved_at: number
  week_config: Week
}
export type MonthProjection = {
  month: string
  in_month_dates: string[]
  next_month_dates: string[]
  already_settled_dates: string[]
  gap_dates: string[]
  uncovered_gap_dates: string[]
  week_diff: number
  in_month_diff: number
  next_month_diff: number
  gap_diff: number
  projected_month_diff: number
  projected_achievement_pct: number | null
  safety: { tier: SafetyTier; label: string }
}
export function defaults(): StoreHours {
  return {
    periods: [
      { id: 'work', name: '常规工作日', open: 14, close: 37 },
      { id: 'sat', name: '周六时段', open: 15, close: 36 },
      { id: 'sun', name: '周日时段', open: 16, close: 36 },
    ],
    bindings: ['work', 'work', 'work', 'work', 'work', 'sat', 'sun'],
    early: 1,
    late: 1,
  }
}
export function regular(store: StoreHours, i: number) {
  return store.periods.find((p) => p.id === store.bindings[i])!
}
export function windowFor(store: StoreHours, period: Pick<Period, 'open' | 'close'>): ShiftWindow {
  return {
    business_open: period.open,
    business_close: period.close,
    shift_open: Math.max(0, period.open - store.early),
    shift_close: Math.min(48, period.close + store.late),
  }
}
export function overridden(day: Day, store: StoreHours, i: number) {
  const p = regular(store, i)
  return day.business_open !== p.open || day.business_close !== p.close
}
export function retime(d: Day, store: StoreHours, open: number, close: number): Day {
  return {
    ...d,
    ...windowFor(store, { open, close }),
    reference: d.reference ?? { hours: d.hours, ticks: d.business_close - d.business_open },
  }
}
export function bindTemplates(w: Week, store: StoreHours): Week {
  const apply = (day: Day, i: number) => {
    const p = overridden(day, w.store, i)
      ? { open: day.business_open, close: day.business_close }
      : regular(store, i)
    return retime(day, store, p.open, p.close)
  }
  return { ...w, store, days: w.days.map(apply), previous: w.previous?.map(apply) }
}
export function scaledHours(day: Day) {
  const ref = day.reference
  return ref
    ? Math.round((2 * ref.hours * (day.business_close - day.business_open)) / ref.ticks) / 2
    : day.hours
}
// Preserve the raw reference on closed days so reopening never scales twice.
export function effective(day: Day) {
  const factor =
    day.mode === 'closed' ? 0 : day.mode === 'holiday' && !day.official ? (day.factor ?? 0.65) : 1
  return {
    hours: Math.round((day.hours * factor + Number.EPSILON) * 100) / 100,
    cups: Math.round(day.cups * factor),
  }
}
export function changeMode(day: Day, mode: Mode): Day {
  return { ...day, mode }
}
export function preset(w: Week, action: 'short' | 'closed' | 'reset'): Week {
  if (action === 'reset') return { ...w, days: w.previous ?? w.days, previous: undefined }
  const previous = w.previous ?? w.days
  return {
    ...w,
    previous,
    days: previous.map((d, i) =>
      i < 4
        ? d
        : i === 4 || action === 'closed'
          ? changeMode(d, 'closed')
          : changeMode(retime(d, w.store, 15, 36), 'weekend'),
    ),
  }
}
export function withBaseline(d: Draft, rows: Reading[], source: string, official = false): Draft {
  if (rows.length !== 7) throw Error('需要完整七天基线')
  const w = d.week_config
  const apply = (day: Day, i: number) => {
    const row = rows[i]
    if (row.closed) return official ? changeMode(day, 'closed') : day
    if (day.mode === 'closed' && !row.hours) return day
    if (!(row.hours > 0 && row.hours <= 1000)) throw Error('营业日推荐工时必须大于 0')
    const p = regular(w.store, i)
    const estimated = official ? (day.estimated ?? effective(day).hours) : undefined
    return {
      ...day,
      ...(official && row.business_open != null && row.business_close != null
        ? windowFor(w.store, { open: row.business_open, close: row.business_close }) : {}),
      hours: row.hours,
      cups: row.cups ?? day.cups,
      orders: row.orders,
      recommended_curve: row.recommended_curve ?? null,
      curve_source: (row.curve_source === 'leap' && Array.isArray(row.recommended_curve) && row.recommended_curve.length === 48 ? 'leap' : 'fallback') as 'leap' | 'fallback',
      official,
      estimated,
      reference: { hours: row.hours, ticks: p.close - p.open },
    }
  }
  return {
    ...d,
    week_config: {
      ...w,
      source,
      days: calendarDays(d.week,w.days.map(apply)),
      previous: w.previous?.map((day, i) => (rows[i].hours ? apply(day, i) : day)),
    },
  }
}
export function difference(day: Day) {
  return day.estimated == null || day.mode === 'closed'
    ? null
    : Math.round((effective(day).hours - day.estimated) * 100) / 100
}
// A late input edit archives the selected roster and leaves a planless draft.
export function lastRoster(history: Draft[], week: string, finals: SavedFinal[] = []) {
  const match = (d: Draft) =>
    d.plans[d.selected] && Date.parse(week) - Date.parse(d.week) === 7 * 86400000
  return finals.find(match) ?? history.find(match)
}
export function prior(ws: Workspace) {
  const finals = ws.finals ?? []
  const lastWeek = addDaysIso(ws.current.week, -7)
  const choices = [...finals, ...ws.history]
  return choices.find(d => d.week === lastWeek) ??
    choices.filter(d => d.week < ws.current.week).sort((a,b) => b.week.localeCompare(a.week))[0] ??
    ws.history.find(d => d.week === ws.current.week)
}
export function usePrior(ws: Workspace) {
  const previous = prior(ws)
  if (!previous) throw Error('暂无已存周定稿或历史草稿，可选择 LEAP 参考周或手动填写')
  const sourceLabel =
    'name' in previous ? '定稿 ' + String(previous.name) : '本地草稿 ' + (previous as Draft).week
  const next = withBaseline(ws.current, previous.week_config.days, sourceLabel)
  next.staff = carryDraft(next.staff, lastRoster(ws.history, next.week, ws.finals) ?? previous, next.week)
  next.week_config.days.forEach((day, i) => {
    const ref = previous.week_config.days[i]
    day.reference = { hours: ref.hours, ticks: ref.business_close - ref.business_open }
  })
  return next
}
export const states = ['available', 'off', 'no_morning', 'no_afternoon'] as const
export function validBalance(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 200 &&
    Number(v.toFixed(1)) === v
}
export function normalizeBalanceDraft(text: string): number | undefined {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text.trim())) return undefined
  const n = Number(text)
  if (!Number.isFinite(n) || Math.abs(n) > 200) return undefined
  const v = Math.sign(n) * Math.round((Math.abs(n)+Number.EPSILON)*10)/10
  return v === 0 ? 0 : v
}
export const formatBalance = (n: number) => (n > 0 ? '+' : '') + Number(n.toFixed(1))
export const DEFAULT_MONTHLY_MAX_HOURS = 180
export const STUDENT_MONTHLY_MAX_HOURS = 140
export type StaffRole = 'manager' | 'deputy' | 'partner' | 'student'
export function isFullTime(m: Pick<Member, 'is_store_manager' | 'is_deputy'>): boolean {
  return Boolean(m.is_store_manager || m.is_deputy)
}
export function defaultMonthlyMaxHours(
  roleOrMember: StaffRole | Pick<Member, 'is_store_manager' | 'is_deputy' | 'is_student'>,
): number {
  const student =
    typeof roleOrMember === 'string' ? roleOrMember === 'student' : Boolean(roleOrMember.is_student)
  return student ? STUDENT_MONTHLY_MAX_HOURS : DEFAULT_MONTHLY_MAX_HOURS
}
export function roleOf(m: Member): StaffRole {
  return m.is_store_manager ? 'manager' : m.is_deputy ? 'deputy' : m.is_student ? 'student' : 'partner'
}
export function assignRole(staff: Member[], index: number, role: StaffRole) {
  return staff.map((m, i) => {
    if (i !== index) return role === 'manager' && m.is_store_manager ? { ...m, is_store_manager: false } : m
    const prevDefault = defaultMonthlyMaxHours(m)
    const nextDefault = defaultMonthlyMaxHours(role)
    const monthlyMaxHours =
      m.monthlyMaxHours == null || m.monthlyMaxHours === prevDefault ? nextDefault : m.monthlyMaxHours
    return {
      ...m,
      is_store_manager: role === 'manager',
      is_deputy: role === 'deputy',
      is_student: role === 'student',
      has_green_lead: role === 'manager' || role === 'deputy' || m.has_green_lead,
      balance: m.balance ?? 0,
      monthlyMaxHours,
    }
  })
}
export function countConflict(d: Draft) {
  for (const [i,day] of d.week_config.days.entries()) {
    if (day.mode !== 'inventory' && day.mode !== 'monthly') continue
    const month = day.mode === 'monthly'
    if (!d.staff.some(m => (month ? m.is_store_manager : isFullTime(m)) &&
      !['off','no_afternoon'].includes(m.availability[i])))
      return '周'+'一二三四五六日'[i]+(month?'月盘须店长':'周盘须全职')+'闭店，请调整不可供班或盘点日'
  }
  return ''
}

// Recompute only calendar-generated modes, keeping explicit daily choices intact.
export function calendarDays(week:string, input:Day[]): Day[] {
  const days = input.map(d => {
    const {autoFrom,...rest} = d
    return {...rest, mode:d.mode==='monthly' && autoFrom ? autoFrom : d.mode}
  }) as Day[]
  let last = days.findIndex((_,i)=>addDaysIso(week,i+1).endsWith('-01'))
  while (last >= 0 && days[last].mode === 'closed') last--
  if (last >= 0 && !days[last].manualMode && !days.some(d=>d.mode==='monthly')) {
    const d = days[last]
    days[last] = {...d,mode:'monthly',autoFrom:d.mode}
  }
  if (days.some(d=>d.mode==='monthly'))
    for(const d of days) if(d.mode==='inventory' && !d.manualMode) d.mode='regular'
  return days
}

export function validNonNegativeHours(v: unknown, max = 744): v is number {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    v >= 0 &&
    v <= max &&
    Number(v.toFixed(1)) === v
  )
}
export function normalizeNonNegativeDecimal(text: string, max = 744): number | undefined {
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text.trim())) return undefined
  const n = Number(text)
  if (!Number.isFinite(n) || n < 0 || n > max) return undefined
  const v = Math.round((n + Number.EPSILON) * 10) / 10
  return v === 0 ? 0 : v
}
export function computeMtdScheduledHours(
  finals: SavedFinal[] | undefined,
  targetWeek: string,
  staff: Member[],
): Record<string, number> {
  const targetMonth = targetWeek.slice(0, 7)
  const sorted = [...(finals ?? [])].sort((a, b) => b.saved_at - a.saved_at)
  const totals10: Record<string, number> = {}
  for (const m of staff) totals10[m.id] = 0
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetWeek) || !sorted.length) {
    return Object.fromEntries(staff.map((m) => [m.id, 0]))
  }
  const uniqueNames = new Map<string, string>()
  const nameCounts = new Map<string, number>()
  for (const m of staff) {
    const k = m.name.trim()
    nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1)
  }
  for (const m of staff) {
    const k = m.name.trim()
    if (k && nameCounts.get(k) === 1) uniqueNames.set(k, m.id)
  }
  let cursor = targetMonth + '-01'
  while (cursor < targetWeek) {
    for (const f of sorted) {
      const fp = f.plans[f.selected]
      if (!fp) continue
      const idx = Math.round((Date.parse(cursor) - Date.parse(f.week)) / 86400000)
      if (idx >= 0 && idx < 7) {
        if (f.week_config.days[idx].mode !== 'closed') {
          for (const s of fp.schedule[idx] ?? []) {
            let targetId: string | undefined = totals10[s.id] !== undefined ? s.id : undefined
            if (!targetId) {
              const srcName = f.staff.find((x) => x.id === s.id)?.name.trim()
              if (srcName) targetId = uniqueNames.get(srcName)
            }
            if (targetId !== undefined) {
              totals10[targetId] += Math.round(shiftDurationHours(s) * 10)
            }
          }
        }
        break
      }
    }
    cursor = addDaysIso(cursor, 1)
  }
  return Object.fromEntries(staff.map((m) => [m.id, round1(totals10[m.id] / 10)]))
}
export function syncMtdFromFinals(ws: Workspace): Workspace {
  const mtdMap = computeMtdScheduledHours(ws.finals, ws.current.week, ws.current.staff)
  let changed = false
  const staff = ws.current.staff.map((m) => {
    if (m.mtdManual) return m
    const next = mtdMap[m.id] ?? 0
    if ((m.mtdScheduledHours ?? 0) === next) return m
    changed = true
    return { ...m, mtdScheduledHours: next }
  })
  return changed ? { ...ws, current: { ...ws.current, staff } } : ws
}
export function computeMemberMonthlyStatus(draft: Draft, member: Member, plan?: Edit | Plan) {
  const targetMonth = draft.week.slice(0, 7)
  const monthlyMax = member.monthlyMaxHours ?? defaultMonthlyMaxHours(member)
  const mtd = member.mtdScheduledHours ?? 0
  let same10 = 0
  let next10 = 0
  if (plan) {
    for (let i = 0; i < 7; i++) {
      if (draft.week_config.days[i].mode === 'closed') continue
      let day10 = 0
      for (const s of plan.schedule[i] ?? []) {
        if (s.id === member.id) day10 += Math.round(shiftDurationHours(s) * 10)
      }
      if (addDaysIso(draft.week, i).slice(0, 7) === targetMonth) same10 += day10
      else next10 += day10
    }
  }
  const sameMonthHours = round1(same10 / 10)
  const nextMonthHours = round1(next10 / 10)
  const projectedMonth = round1((Math.round(mtd * 10) + same10) / 10)
  const remainingMonth = round1((Math.round(monthlyMax * 10) - Math.round(projectedMonth * 10)) / 10)
  const hasNextMonth = Array.from({ length: 7 }, (_, i) => addDaysIso(draft.week, i)).some(
    (dt) => dt.slice(0, 7) !== targetMonth,
  )
  const level: 'red' | 'amber' | 'ok' =
    remainingMonth < 0 || nextMonthHours > monthlyMax
      ? 'red'
      : remainingMonth <= 10 || (hasNextMonth && monthlyMax - nextMonthHours <= 10)
        ? 'amber'
        : 'ok'
  return {
    monthlyMax,
    mtd,
    sameMonthHours,
    nextMonthHours,
    projectedMonth,
    remainingMonth,
    level,
  }
}

export type Member = {
  balance?: number
  is_deputy?: boolean
  is_student?: boolean
  monthlyMaxHours?: number
  mtdScheduledHours?: number
  mtdManual?: boolean
  id: string
  trailing_work_days: number
  is_store_manager: boolean
  name: string
  priority_weight: number
  has_green_lead: boolean
  min_weekly_hours: number
  max_weekly_hours: number
  availability: (typeof states)[number][]
}
export type Input = {
  week?: string
  week_config: Week
  staff: Member[]
}
export type Shift = { id: string; start: number; end: number; rest_start: number; rest_end: number }
export type Attendance = { id: string; name: string; ending_consecutive_days: number }
export type Edit = { title: string; schedule: Shift[][]; endings?: Attendance[] }
export type Plan = Edit & {
  holiday_summary: {
    open_days: number
    closed_days: number
    deducted_hours: number
    full_time_reference: number
  }
  capacity_notes: string[]
  score: number
  hours: number
  base: number
  ratio: number
  rules: number[]
  passed: number
  remaining: number[]
  days: {
    hours: number
    heat: number[]
    issues: string[]
    exempt: boolean
    curve_source?: 'leap' | 'fallback'
    redundant_slots?: number
  }[]
  manager_warning: string
  summary: {
    theory_hours?: number
    balance?: number
    week_delta?: number
    ending_balance?: number
    effective_cap?: number
    balance_level?: 'red' | 'amber' | 'ok'
    monthly_max_hours?: number
    mtd_scheduled_hours?: number
    same_month_hours?: number
    next_month_hours?: number
    projected_month_hours?: number
    remaining_month_hours?: number
    monthly_level?: 'red' | 'amber' | 'ok'
    id: string
    hours: number
    days: number
    ending_consecutive_days: number
    max_consecutive_in_window: number
  }[]
  scenarios: { sales: number; efficiency: number | null; achievement: number | null }[]
}
export type Draft = Input & { week: string; plans: Edit[]; selected: number }
export type StoreScheduleRules = {
  regionMonthlyMaxHours: number
  sweetSpotMinPct: number
  sweetSpotMaxPct: number
  openBufferMinutes: number
  closeBufferMinutes: number
  mondayManagerLaunch: boolean
  fridayDoubleClose: boolean
}

export const DEFAULT_STORE_SCHEDULE_RULES: StoreScheduleRules = {
  regionMonthlyMaxHours: 180,
  sweetSpotMinPct: 95,
  sweetSpotMaxPct: 108,
  openBufferMinutes: 30,
  closeBufferMinutes: 30,
  mondayManagerLaunch: true,
  fridayDoubleClose: true,
}

export function normalizeStoreScheduleRules(raw: unknown): StoreScheduleRules {
  const src = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const clamp = (v: unknown, def: number, min: number, max: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def
  }
  const snapBuffer = (v: unknown, def: number) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return def
    const stepped = Math.round(n / 30) * 30
    return Math.max(0, Math.min(120, stepped))
  }
  const sweetMin = clamp(src.sweetSpotMinPct, DEFAULT_STORE_SCHEDULE_RULES.sweetSpotMinPct, 80, 140)
  const sweetMaxRaw = clamp(src.sweetSpotMaxPct, DEFAULT_STORE_SCHEDULE_RULES.sweetSpotMaxPct, 85, 160)
  return {
    regionMonthlyMaxHours: clamp(src.regionMonthlyMaxHours, DEFAULT_STORE_SCHEDULE_RULES.regionMonthlyMaxHours, 100, 320),
    sweetSpotMinPct: sweetMin,
    sweetSpotMaxPct: Math.max(sweetMin + 1, sweetMaxRaw),
    openBufferMinutes: snapBuffer(src.openBufferMinutes, DEFAULT_STORE_SCHEDULE_RULES.openBufferMinutes),
    closeBufferMinutes: snapBuffer(src.closeBufferMinutes, DEFAULT_STORE_SCHEDULE_RULES.closeBufferMinutes),
    mondayManagerLaunch:
      typeof src.mondayManagerLaunch === 'boolean'
        ? src.mondayManagerLaunch
        : DEFAULT_STORE_SCHEDULE_RULES.mondayManagerLaunch,
    fridayDoubleClose:
      typeof src.fridayDoubleClose === 'boolean'
        ? src.fridayDoubleClose
        : DEFAULT_STORE_SCHEDULE_RULES.fridayDoubleClose,
  }
}

export type Workspace = {
  current: Draft
  history: Draft[]
  finals?: SavedFinal[]
  templates?: WeekTemplate[]
  monthly_ledgers?: Record<string, MonthlyLedger>
  store_rules?: StoreScheduleRules
}
const round1 = (n: number) => Math.round((n + Number.EPSILON) * 10) / 10
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
export function addDaysIso(iso: string, delta: number) {
  const d = new Date(iso + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}
export function fullTimeReference(days: Day[]) {
  return days.slice(0, 5).filter((d) => d.mode !== 'closed').length * 8
}
export function shiftDurationHours(s: Shift) {
  return (s.end - s.start - (s.rest_end - s.rest_start)) / 2
}
export function ratioToDelta(base: number, lowPct: number, highPct: number) {
  if (!(base > 0)) {
    return {
      minDelta: 0,
      maxDelta: 0,
      minHours: 0,
      maxHours: 0,
      minAchievement: null as number | null,
      maxAchievement: null as number | null,
    }
  }
  const minHours = round1((base * lowPct) / 100)
  const maxHours = round1((base * highPct) / 100)
  return {
    minDelta: round1((base * lowPct) / 100 - base),
    maxDelta: round1((base * highPct) / 100 - base),
    minHours,
    maxHours,
    minAchievement: highPct > 0 ? round1((100 * 100) / highPct) : null,
    maxAchievement: lowPct > 0 ? round1((100 * 100) / lowPct) : null,
  }
}
export function recommendTargetRange(draft: Draft, ledger?: MonthlyLedger) {
  const days = draft.week_config.days
  const base = days.reduce((n, d) => n + effective(d).hours, 0)
  if (!(base > 0)) {
    return {
      low: 88, high: 92, minDelta: 0, maxDelta: 0, minHours: 0, maxHours: 0,
      minAchievement: null as number | null, maxAchievement: null as number | null,
      reason: '暂无推荐工时基线，沿用默认 88%–92%',
    }
  }
  const minOperating = days.reduce((sum, d) => {
    if (d.mode === 'closed') return sum
    const span = (d.shift_close - d.shift_open) / 2
    const invExtra = d.mode === 'inventory' || d.mode === 'monthly' ? 2 : 0
    return sum + span + invExtra
  }, 0)
  const openCount = days.filter((d) => d.mode !== 'closed').length
  const theory = draft.week_config.theory_hours ?? fullTimeReference(days)
  const targetMonth = draft.week.slice(0, 7)
  const nextMonthOpenDays = days.filter(
    (d, i) => d.mode !== 'closed' && addDaysIso(draft.week, i).slice(0, 7) !== targetMonth,
  ).length
  const maxStaffHours = draft.staff.reduce((sum, m) => {
    const availDays = days.filter((d, i) => d.mode !== 'closed' && m.availability[i] !== 'off' && !(i === 0 && m.trailing_work_days === 6)).length
    const dailyCap = Math.min(availDays, 6) * 12.5
    const ftCap = m.is_store_manager || m.is_deputy
      ? Math.max(0, theory + 40 - (m.balance ?? 0))
      : m.max_weekly_hours
    const monthlyMax = m.monthlyMaxHours ?? defaultMonthlyMaxHours(m)
    const mtd = m.mtdScheduledHours ?? 0
    const remSame = Math.max(0, monthlyMax - mtd)
    const monthCap = nextMonthOpenDays > 0
      ? remSame + Math.min(monthlyMax, nextMonthOpenDays * 12.5)
      : remSame
    return sum + Math.min(m.max_weekly_hours, dailyCap, ftCap, monthCap)
  }, 0)

  let low = 88
  let high = 92
  let reason = '常规甜蜜安全区'
  if (ledger?.settled_until && ledger.settled_diff <= -20) {
    low = 90; high = 94; reason = '月累安全垫充裕（≤-20h），适度放宽至 90%–94%'
  } else if (ledger?.settled_until && ledger.settled_diff > -5) {
    low = 84; high = 89; reason = '月累差异偏紧（>-5h），建议收紧至 84%–89%'
  }

  const floorPct = Math.min(96, Math.max(50, Math.ceil((minOperating / base) * 100)))
  const ceilPct = Math.max(50, Math.min(110, Math.floor((maxStaffHours / base) * 100)))
  if (low < floorPct) {
    low = floorPct
    high = Math.max(high, Math.min(100, low + 4))
    reason = '已按营业底线（' + round1(minOperating) + 'h）上浮下限'
  }
  if (high > ceilPct && ceilPct >= low + 2) {
    high = ceilPct
    reason = '已按团队可用工时上限（' + round1(maxStaffHours) + 'h）收敛上限'
  }
  if (openCount === 0) {
    low = 88; high = 92
  }
  high = Math.max(low + 2, high)
  const conv = ratioToDelta(base, low, high)
  return { low, high, ...conv, reason }
}
export function resolveDailyCups(draft: Draft, measuredAvg?: number | null) {
  const days = draft.week_config.days
  const openDays = days.filter((d) => d.mode !== 'closed').length
  const w = draft.week_config
  const baselineWeekly = days.reduce((n, d) => n + effective(d).cups, 0)
  if (w.daily_avg_cups_source === 'manual' && typeof w.daily_avg_cups === 'number' && w.daily_avg_cups > 0) {
    const dailyAvg = round1(w.daily_avg_cups)
    return { dailyAvg, weeklyCups: Math.round(dailyAvg * Math.max(1, openDays)), openDays, source: 'manual' as const, label: '手动日均' }
  }
  if (typeof measuredAvg === 'number' && Number.isFinite(measuredAvg) && measuredAvg > 0) {
    const dailyAvg = round1(measuredAvg)
    return { dailyAvg, weeklyCups: Math.round(dailyAvg * Math.max(1, openDays)), openDays, source: 'measured' as const, label: '实测日均' }
  }
  const dailyAvg = openDays > 0 ? round1(baselineWeekly / openDays) : 0
  return { dailyAvg, weeklyCups: Math.round(baselineWeekly), openDays, source: 'baseline' as const, label: '基线估算' }
}
export function buildCupScenarios(dailyAvg: number, openDays: number, planHours: number, baseHours: number) {
  const weekly = dailyAvg * Math.max(0, openDays)
  return ([85, 90, 97, 100] as const).map((sales) => {
    const dailyCups = Math.round((dailyAvg * sales) / 100)
    const weeklyCups = Math.round((weekly * sales) / 100)
    const efficiency = planHours > 0 ? round2(weeklyCups / planHours) : null
    const achievement = planHours > 0 && weekly > 0 ? round1((baseHours * sales) / planHours) : null
    return { sales, dailyCups, weeklyCups, efficiency, achievement }
  })
}
export function deltaToRatio(base: number, deltaA: number, deltaB: number) {
  if (!(base > 0)) {
    return {
      low: 88,
      high: 92,
      minAchievement: null as number | null,
      maxAchievement: null as number | null,
    }
  }
  const minDelta = Math.min(deltaA, deltaB)
  const maxDelta = Math.max(deltaA, deltaB)
  const clamp = (v: number) => Math.max(0.5, Math.min(200, round1(v)))
  const low = clamp(((base + minDelta) / base) * 100)
  const high = Math.max(low, clamp(((base + maxDelta) / base) * 100))
  return {
    low,
    high,
    minAchievement: round1((100 * 100) / high),
    maxAchievement: round1((100 * 100) / low),
  }
}
export function safetyCushion(diffHours: number): { tier: SafetyTier; label: string } {
  if (diffHours <= -20) return { tier: 'safe', label: '前排稳健（安全垫充裕）' }
  if (diffHours <= -10) return { tier: 'sweet', label: '甜蜜安全区' }
  if (diffHours <= -5) return { tier: 'tight', label: '偏紧需盯控' }
  return { tier: 'danger', label: '超支风险' }
}
export function projectMonthEnd(
  draft: Draft,
  plan: Edit | Plan | undefined,
  ledger: MonthlyLedger | undefined,
  finals: SavedFinal[] = [],
): MonthProjection {
  const month = draft.week.slice(0, 7)
  const settledUntil =
    ledger?.settled_until && ledger.settled_until.startsWith(month) ? ledger.settled_until : ''
  const settledDiff = ledger?.settled_diff ?? 0

  const gap_dates: string[] = []
  const uncovered_gap_dates: string[] = []
  let coveredGapAuto = 0
  let coveredGapNet = 0
  if (settledUntil && draft.week > addDaysIso(settledUntil, 1)) {
    let cursor = addDaysIso(settledUntil, 1)
    while (cursor < draft.week) {
      if (cursor.slice(0, 7) === month) {
        gap_dates.push(cursor)
        let matched = false
        for (const f of finals) {
          const fp = f.plans[f.selected]
          if (!fp) continue
          const idx = Math.round((Date.parse(cursor) - Date.parse(f.week)) / 86400000)
          if (idx >= 0 && idx < 7) {
            const fd = f.week_config.days[idx]
            coveredGapAuto += effective(fd).hours
            coveredGapNet +=
              fd.mode === 'closed'
                ? 0
                : fp.schedule[idx].reduce((n, s) => n + shiftDurationHours(s), 0)
            matched = true
            break
          }
        }
        if (!matched) uncovered_gap_dates.push(cursor)
      }
      cursor = addDaysIso(cursor, 1)
    }
  }

  const in_month_dates: string[] = []
  const next_month_dates: string[] = []
  const already_settled_dates: string[] = []
  let inMonthAuto = 0
  let inMonthNet = 0
  let nextMonthAuto = 0
  let nextMonthNet = 0
  let weekAuto = 0
  let weekNet = 0
  let openDays = 0
  const midRatio = (draft.week_config.low + draft.week_config.high) / 2
  for (let i = 0; i < 7; i++) {
    const dt = addDaysIso(draft.week, i)
    const dayCfg = draft.week_config.days[i]
    const dayAuto = effective(dayCfg).hours
    const dayNet =
      dayCfg.mode === 'closed'
        ? 0
        : plan
          ? 'days' in plan
            ? plan.days[i].hours
            : plan.schedule[i].reduce((n, s) => n + shiftDurationHours(s), 0)
          : round2((dayAuto * midRatio) / 100)
    weekAuto += dayAuto
    weekNet += dayNet
    if (dayCfg.mode !== 'closed' && dayAuto > 0) openDays++
    if (dt.slice(0, 7) !== month) {
      next_month_dates.push(dt)
      nextMonthAuto += dayAuto
      nextMonthNet += dayNet
    } else if (settledUntil && dt <= settledUntil) {
      already_settled_dates.push(dt)
    } else {
      in_month_dates.push(dt)
      inMonthAuto += dayAuto
      inMonthNet += dayNet
    }
  }

  const uncoveredEst = uncovered_gap_dates.length ? (ledger?.gap_estimate_diff ?? 0) : 0
  const gap_diff = round2(coveredGapNet - coveredGapAuto + uncoveredEst)
  const in_month_diff = round2(inMonthNet - inMonthAuto)
  const next_month_diff = round2(nextMonthNet - nextMonthAuto)
  const week_diff = round2(weekNet - weekAuto)
  const projected_month_diff = round2(settledDiff + gap_diff + in_month_diff)

  let projected_achievement_pct: number | null = null
  if (ledger?.auto_hours != null && ledger?.net_hours != null && ledger.auto_hours > 0) {
    const uncoveredAuto = uncovered_gap_dates.length
      ? (weekAuto / Math.max(1, openDays)) * uncovered_gap_dates.length
      : 0
    const uncoveredNet = uncoveredAuto + uncoveredEst
    const totalAuto = ledger.auto_hours + coveredGapAuto + inMonthAuto + uncoveredAuto
    const totalNet = ledger.net_hours + coveredGapNet + inMonthNet + uncoveredNet
    if (totalNet > 0) projected_achievement_pct = round2((totalAuto / totalNet) * 100)
  }

  return {
    month,
    in_month_dates,
    next_month_dates,
    already_settled_dates,
    gap_dates,
    uncovered_gap_dates,
    week_diff,
    in_month_diff,
    next_month_diff,
    gap_diff,
    projected_month_diff,
    projected_achievement_pct,
    safety: safetyCushion(projected_month_diff),
  }
}
const makeId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
export function upsertFinal(
  ws: Workspace,
  name: string,
  mode: 'overwrite' | 'copy' = 'overwrite',
  id?: string,
): Workspace {
  const cleanName = name.trim().slice(0, 60) || ws.current.week + ' 周定稿'
  const copyDraft = JSON.parse(JSON.stringify(ws.current)) as Draft
  const list = [...(ws.finals ?? [])]
  const entry: SavedFinal = {
    ...copyDraft,
    id: id ?? makeId(),
    name: cleanName,
    saved_at: Date.now(),
  }
  if (mode === 'overwrite') {
    const idx = list.findIndex((f) => f.week === ws.current.week)
    if (idx >= 0) {
      entry.id = list[idx].id
      list[idx] = entry
      return { ...ws, finals: list.sort((a, b) => b.saved_at - a.saved_at) }
    }
  }
  return { ...ws, finals: [entry, ...list].sort((a, b) => b.saved_at - a.saved_at) }
}
export function renameFinal(ws: Workspace, id: string, name: string): Workspace {
  const cleanName = name.trim().slice(0, 60)
  if (!cleanName) return ws
  return { ...ws, finals: (ws.finals ?? []).map((f) => (f.id === id ? { ...f, name: cleanName } : f)) }
}
export function deleteFinal(ws: Workspace, id: string): Workspace {
  return { ...ws, finals: (ws.finals ?? []).filter((f) => f.id !== id) }
}
export function saveWeekTemplate(ws: Workspace, name: string, id?: string): Workspace {
  const cleanName = name.trim().slice(0, 60) || '周模板'
  const entry: WeekTemplate = {
    id: id ?? makeId(),
    name: cleanName,
    saved_at: Date.now(),
    week_config: JSON.parse(JSON.stringify(ws.current.week_config)) as Week,
  }
  return { ...ws, templates: [entry, ...(ws.templates ?? [])] }
}
export function renameWeekTemplate(ws: Workspace, id: string, name: string): Workspace {
  const cleanName = name.trim().slice(0, 60)
  if (!cleanName) return ws
  return {
    ...ws,
    templates: (ws.templates ?? []).map((t) => (t.id === id ? { ...t, name: cleanName } : t)),
  }
}
export function deleteWeekTemplate(ws: Workspace, id: string): Workspace {
  return { ...ws, templates: (ws.templates ?? []).filter((t) => t.id !== id) }
}
export function applyWeekTemplate(draft: Draft, tpl: WeekTemplate): Draft {
  const wc = {...JSON.parse(JSON.stringify(tpl.week_config)) as Week, ...weekPolicies(tpl.week_config)}
  wc.days = calendarDays(draft.week,wc.days)
  return { ...draft, week_config: { ...wc, source: '模板 ' + tpl.name }, plans: [], selected: 0 }
}
export function clearLegacyHistory(ws: Workspace): Workspace {
  return { ...ws, history: [] }
}
export type ActualWeek = {
  week: string
  days: {closed:boolean; start:number|null; end:number|null}[]
  people: {name:string; shifts:(Omit<Shift,'id'>|null)[]; used?:number; replace?:number; base?:number; cap?:number}[]
}
export type Leap =
  | {
      ok: true
      days: (Reading & { date: string })[]
      actual?: ActualWeek
      attendance?: Attendance[]
      curveSource?: 'leap' | 'fallback'
      recommendedCurveByDay?: (number[] | null)[]
      detected_week_start?: string
      detected_week_end?: string
      matched_target?: boolean
      source_label?: string
    }
  | {
      ok: false
      reason: string
      detected_week_start?: string
      detected_week_end?: string
    }

export function weekMonday(iso: string) {
  const weekday = new Date(iso + 'T00:00:00Z').getUTCDay()
  return addDaysIso(iso, -((weekday + 6) % 7))
}

export function switchWeek(ws: Workspace, iso: string): Workspace {
  const week = weekMonday(iso)
  const old = ws.current
  if (week === old.week) return ws
  const history = [old, ...ws.history]
  const saved = history.find(d => d.week === week)
  const members = old.staff.map(m => ({ ...m, trailing_work_days: 0, availability: Array(7).fill('available') }))
  const current = saved
    ? (() => {
        const mtdMap = computeMtdScheduledHours(ws.finals, week, saved.staff)
        return {
          ...saved,
          staff: saved.staff.map((m) =>
            m.mtdManual ? m : { ...m, mtdScheduledHours: mtdMap[m.id] ?? 0 },
          ),
        }
      })()
    : (() => {
        const carried = carryDraft(members, lastRoster(history, week, ws.finals) ?? old, week)
        const mtdMap = computeMtdScheduledHours(ws.finals, week, carried)
        return {
          ...seed(old.week_config.store, week),
          week_config: { ...seed(old.week_config.store, week).week_config, ...weekPolicies(old.week_config) },
          week,
          staff: carried.map((m) => ({
            ...m,
            mtdScheduledHours: mtdMap[m.id] ?? 0,
            mtdManual: false,
          })),
        }
      })()
  const config = current.week_config
  const prepared = current.plans.length ? current : {
    ...current, week_config: {...config, days:calendarDays(week,config.days)}
  }
  return { ...ws, current: prepared, history: history.filter(d => d !== saved) }
}

export function monday(offset = 1, today = new Date()) {
  const d = new Date(today)
  d.setDate(d.getDate() + 7 * offset - ((d.getDay() + 6) % 7))
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-')
}
export function baseline(store = defaults()): Day[] {
  return [20, 20, 20, 20, 20, 11.5, 11].map((hours, i) => ({
    ...windowFor(store, regular(store, i)),
    hours,
    cups: [420, 400, 440, 430, 410, 230, 210][i],
    mode: i >= 5 ? 'weekend' : i === 4 ? 'inventory' : 'regular',
  }))
}
export function seed(store = defaults(), week = monday()): Draft {
  return {
    week,
    selected: 0,
    plans: [],
    week_config: {
      store, low: 88, high: 92, target_mode: 'auto', coverageStrategy: 'curve_adaptive',
      days: calendarDays(week, baseline(store)), monday_manager_launch: true, ...defaultPolicies,
    },
    staff: ['店长', '值班A', '伙伴B', '伙伴C'].map((name, i) => ({
      id: String(i),
      trailing_work_days: 0,
      is_store_manager: i === 0,
      is_deputy: false,
      is_student: false,
      balance: 0,
      monthlyMaxHours: DEFAULT_MONTHLY_MAX_HOURS,
      mtdScheduledHours: 0,
      name,
      priority_weight: i + 1,
      has_green_lead: i < 2,
      min_weekly_hours: [42, 26, 12, 8][i],
      max_weekly_hours: [50, 48, 32, 26][i],
      availability: Array(7).fill('available'),
    })),
  }
}

export function savePlan(d: Draft, p: Plan): Edit {
  return {
    title: p.title,
    schedule: p.schedule,
    endings: p.summary.map((row) => ({
      id: row.id,
      name: d.staff.find((m) => m.id === row.id)!.name,
      ending_consecutive_days: row.ending_consecutive_days,
    })),
  }
}
export function carry(staff: Member[], records?: Attendance[]): Member[] {
  if (!records?.length) return staff
  return staff.map((m) => {
    const byId = records.filter((r) => r.id && r.id === m.id)
    const uniqueName = staff.filter((p) => p.name.trim() === m.name.trim()).length === 1
    const matches = byId.length
      ? byId
      : uniqueName
        ? records.filter((r) => r.name && r.name.trim() === m.name.trim())
        : []
    if (matches.length !== 1) return m
    const count = matches[0].ending_consecutive_days
    return Number.isInteger(count) && count >= 0 ? { ...m, trailing_work_days: Math.min(6, count) } : m
  })
}
export function carryDraft(staff: Member[], old: Draft, week: string) {
  const plan = old.plans[old.selected]
  if (!plan || Date.parse(week) - Date.parse(old.week) !== 7 * 86400000) return staff
  // Older plans did not persist the Sunday summary. Reconstruct the suffix.
  const records =
    plan.endings ??
    old.staff.map((m) => {
      let n = 0
      for (let i = 6; i >= 0; i--) {
        if (old.week_config.days[i].mode === 'closed' || !plan.schedule[i].some((s) => s.id === m.id))
          break
        n++
      }
      return { id: m.id, name: m.name, ending_consecutive_days: n }
    })
  return carry(staff, records)
}
export function launchConflict(d: Draft) {
  if (!d.week_config.monday_manager_launch || d.week_config.days[0].mode === 'closed') return ''
  const m = d.staff.find((x) => x.is_store_manager)
  if (!m) return 'R8 周一上新须指定店长，请选择店长或关闭本周上新要求。'
  const reason =
    m.trailing_work_days === 6
      ? '店长上周已连班 6 天，本周一受 R7 约束强制必休'
      : ['off', 'no_morning'].includes(m.availability[0])
        ? '店长周一为休或早禁'
        : !m.has_green_lead
          ? '店长缺少开早绿值资格'
          : ''
  return reason ? reason + '，与 R8 周一上新开档冲突。请关闭本周上新要求或核对连班、供班与绿值。' : ''
}
function migrate(original: Draft): Draft {
  const legacy = original.staff.every((m) => m.is_store_manager === undefined)
  const inferred = legacy
    ? original.staff.find((m) => m.priority_weight === 1 || m.name === '店长')
    : undefined
  const d = {
    ...original,
    staff: original.staff.map((m) => {
      const isStoreManager = m.is_store_manager ?? m === inferred
      const isDeputy = m.is_deputy ?? false
      const isStudent = Boolean(m.is_student)
      return {
        ...m,
        trailing_work_days: m.trailing_work_days ?? 0,
        is_store_manager: isStoreManager,
        is_deputy: isDeputy,
        is_student: isStudent,
        balance: m.balance ?? 0,
        monthlyMaxHours:
          m.monthlyMaxHours ??
          defaultMonthlyMaxHours({
            is_store_manager: isStoreManager,
            is_deputy: isDeputy,
            is_student: isStudent,
          }),
        mtdScheduledHours: m.mtdScheduledHours ?? 0,
      }
    }),
    week_config: {
      ...original.week_config,
      ...weekPolicies(original.week_config),
      monday_manager_launch: original.week_config.monday_manager_launch ?? true,
    },
  }
  const w = d.week_config as Week & { open?: number; close?: number }
  if (w.store) return d
  // v0.2.0 stored the actual window, including preparation. Never shift a saved roster.
  const store = defaults()
  const a = w.open ?? 13,
    b = w.close ?? 38
  if (a !== 13 || b !== 38) {
    store.early = store.late = 0
    store.periods = [{ id: 'legacy', name: '原营业时段', open: a, close: b }]
    store.bindings = Array(7).fill('legacy')
  }
  const times = windowFor(store, { open: a + store.early, close: b - store.late })
  return {
    ...d,
    week_config: {
      store,
      low: w.low,
      high: w.high,
      days: w.days.map((day) => ({ ...times, ...day })),
      monday_manager_launch: w.monday_manager_launch,
      ...weekPolicies(w),
    },
  }
}
export function checkedWorkspace(raw: Workspace): Workspace {
  const finals = Array.isArray(raw.finals)
    ? raw.finals.map((f) => ({ ...migrate(f), id: f.id, name: f.name, saved_at: f.saved_at }))
    : undefined
  const templates = Array.isArray(raw.templates) ? raw.templates.map(t=>({...t,week_config:{...t.week_config,...weekPolicies(t.week_config)}})) : undefined
  const monthly_ledgers = raw.monthly_ledgers
  const store_rules =
    raw.store_rules !== undefined ? normalizeStoreScheduleRules(raw.store_rules) : undefined
  const value: Workspace = {
    current: migrate(raw.current),
    history: (raw.history ?? []).map(migrate),
    ...(finals ? { finals } : {}),
    ...(templates ? { templates } : {}),
    ...(monthly_ledgers ? { monthly_ledgers } : {}),
    ...(store_rules ? { store_rules } : {}),
  }
  const tick = (n: number) => Number.isInteger(n) && n >= 0 && n <= 48
  function validDay(day: Day) {
    return (
      [day.business_open, day.business_close, day.shift_open, day.shift_close].every(tick) &&
      day.shift_open <= day.business_open &&
      day.business_open < day.business_close &&
      day.business_close <= day.shift_close &&
      modes.includes(day.mode) &&
      (day.staffing == null || dayStaffingModes.includes(day.staffing)) &&
      (day.curve_source == null || day.curve_source === 'leap' || day.curve_source === 'fallback') &&
      (day.recommended_curve == null || (Array.isArray(day.recommended_curve) && day.recommended_curve.length === 48 && day.recommended_curve.every((x) => Number.isFinite(x) && x >= 0 && x <= 24))) &&
      (day.autoFrom == null || modes.includes(day.autoFrom)) &&
      (day.manualMode == null || typeof day.manualMode === 'boolean') &&
      Number.isFinite(day.hours) &&
      Number.isFinite(day.cups) &&
      (day.factor == null || (Number.isFinite(day.factor) && day.factor > 0 && day.factor <= 1)) &&
      (day.estimated == null || Number.isFinite(day.estimated)) &&
      (day.reference == null ||
        (Number.isFinite(day.reference.hours) && tick(day.reference.ticks) && day.reference.ticks > 0))
    )
  }
  function valid(d: Draft) {
    const w = d.week_config
    return (
      /^\d{4}-\d\d-\d\d$/.test(d.week) &&
      Number.isInteger(d.selected) &&
      d.selected >= 0 &&
      d.selected < Math.max(1, d.plans.length) &&
      [w.low, w.high].every(Number.isFinite) &&
      (w.target_mode == null || w.target_mode === 'auto' || w.target_mode === 'ratio' || w.target_mode === 'delta') &&
      (w.coverageStrategy == null || coverageStrategies.includes(w.coverageStrategy)) &&
      (w.daily_avg_cups == null || (Number.isFinite(w.daily_avg_cups) && w.daily_avg_cups >= 0 && w.daily_avg_cups <= 100000)) &&
      (w.daily_avg_cups_source == null || ['measured', 'baseline', 'manual'].includes(w.daily_avg_cups_source)) &&
      (!w.source || typeof w.source === 'string') &&
      [w.store.early, w.store.late].every((n) => n === 0 || n === 1) &&
      w.store.periods.every(
        (p) =>
          typeof p.name === 'string' &&
          p.name.trim() &&
          typeof p.id === 'string' &&
          tick(p.open) &&
          tick(p.close) &&
          p.open < p.close,
      ) &&
      new Set(w.store.periods.map((p) => p.id)).size === w.store.periods.length &&
      w.store.bindings.length === 7 &&
      w.store.bindings.every((_, i) => !!regular(w.store, i)) &&
      (w.theory_hours == null || (Number.isInteger(w.theory_hours*2) && w.theory_hours>=0 && w.theory_hours<=168)) &&
      w.days.length === 7 &&
      w.days.every(validDay) &&
      (!w.previous || (w.previous.length === 7 && w.previous.every(validDay))) &&
      d.staff.length <= 24 &&
      typeof w.monday_manager_launch === 'boolean' &&
      weekdayOffTimes.includes(weekPolicies(w).weekdayMinOffTime) &&
      weekdayArrivals.includes(weekPolicies(w).weekdayMaxSecondArrival) &&
      balancePolicies.includes(weekPolicies(w).fulltimeBalancePolicy) &&
      relayPolicies.includes(weekPolicies(w).weekendRelayPolicy) &&
      d.staff.filter((m) => m.is_store_manager).length <= 1 &&
      new Set(d.staff.map((m) => m.id)).size === d.staff.length &&
      d.staff.every(
        (m) =>
          typeof m.id === 'string' &&
          typeof m.name === 'string' &&
          m.name.length <= 48 &&
          typeof m.has_green_lead === 'boolean' &&
          typeof m.is_store_manager === 'boolean' &&
          typeof m.is_deputy === 'boolean' && !(m.is_store_manager && m.is_deputy) &&
          typeof m.is_student === 'boolean' && !(m.is_student && (m.is_store_manager || m.is_deputy)) &&
          validBalance(m.balance) &&
          validNonNegativeHours(m.monthlyMaxHours, 744) &&
          validNonNegativeHours(m.mtdScheduledHours, 744) &&
          (m.mtdManual == null || typeof m.mtdManual === 'boolean') &&
          Number.isInteger(m.trailing_work_days) &&
          m.trailing_work_days >= 0 &&
          m.trailing_work_days <= 6 &&
          [m.priority_weight, m.max_weekly_hours, m.min_weekly_hours].every(Number.isFinite) &&
          m.availability.length === 7 &&
          m.availability.every((a) => states.includes(a)),
      ) &&
      d.plans.length <= 3 &&
      d.plans.every(
        (p) =>
          typeof p.title === 'string' &&
          (!p.endings ||
            p.endings.every(
              (x) =>
                typeof x.id === 'string' &&
                typeof x.name === 'string' &&
                Number.isInteger(x.ending_consecutive_days) &&
                x.ending_consecutive_days >= 0 &&
                x.ending_consecutive_days <= 13,
            )) &&
          p.schedule.length === 7 &&
          p.schedule.every(
            (day) =>
              day.length <= 24 &&
              day.every(
                (s) =>
                  d.staff.some((m) => m.id === s.id) &&
                  [s.start, s.end, s.rest_start, s.rest_end].every(
                    (t) => Number.isInteger(t) && t >= 0 && t <= 48,
                  ),
              ),
          ),
      )
    )
  }
  function validLedger(l: MonthlyLedger) {
    return (
      typeof l === 'object' &&
      l !== null &&
      /^\d{4}-\d{2}$/.test(l.month) &&
      (l.settled_until === '' || /^\d{4}-\d{2}-\d{2}$/.test(l.settled_until)) &&
      Number.isFinite(l.settled_diff) &&
      (l.net_hours == null || (Number.isFinite(l.net_hours) && l.net_hours >= 0)) &&
      (l.auto_hours == null || (Number.isFinite(l.auto_hours) && l.auto_hours >= 0)) &&
      (l.attendance_hours == null || (Number.isFinite(l.attendance_hours) && l.attendance_hours >= 0)) &&
      (l.exempt_hours == null || (Number.isFinite(l.exempt_hours) && l.exempt_hours >= 0)) &&
      (l.gap_estimate_diff == null || Number.isFinite(l.gap_estimate_diff)) &&
      (l.achievement_pct == null || Number.isFinite(l.achievement_pct))
    )
  }
  function validTemplate(t: WeekTemplate) {
    const mockDraft: Draft = { ...seed(), week_config: t.week_config }
    return (
      typeof t.id === 'string' &&
      t.id.length <= 80 &&
      typeof t.name === 'string' &&
      t.name.length <= 80 &&
      Number.isFinite(t.saved_at) &&
      valid(mockDraft)
    )
  }
  const finalsOk =
    !value.finals ||
    (value.finals.length <= 64 &&
      value.finals.every(
        (f) =>
          typeof f.id === 'string' &&
          f.id.length <= 80 &&
          typeof f.name === 'string' &&
          f.name.length <= 80 &&
          Number.isFinite(f.saved_at) &&
          valid(f),
      ))
  const templatesOk =
    !value.templates || (value.templates.length <= 40 && value.templates.every(validTemplate))
  const ledgersOk =
    !value.monthly_ledgers ||
    (typeof value.monthly_ledgers === 'object' &&
      Object.entries(value.monthly_ledgers).every(
        ([k, v]) => /^\d{4}-\d{2}$/.test(k) && validLedger(v),
      ))
  if (value.store_rules !== undefined) {
    value.store_rules = normalizeStoreScheduleRules(value.store_rules)
  }
  if (
    JSON.stringify(value).length > 2500000 ||
    !valid(value.current) ||
    !value.history.every(valid) ||
    !finalsOk ||
    !templatesOk ||
    !ledgersOk
  )
    throw Error('排班数据格式错误或草稿过大')
  return value
}
