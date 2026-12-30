import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  seed,
  assignRole,
  roleOf,
  isFullTime,
  defaultMonthlyMaxHours,
  DEFAULT_MONTHLY_MAX_HOURS,
  STUDENT_MONTHLY_MAX_HOURS,
  countConflict,
  computeMtdScheduledHours,
  syncMtdFromFinals,
  computeMemberMonthlyStatus,
  switchWeek,
  upsertFinal,
  recommendTargetRange,
  resolveDailyCups,
  buildCupScenarios,
  checkedWorkspace,
  coverageStrategyOf,
  withBaseline,
  type MonthlyLedger,
  type Workspace,
} from '../shared/schedule'

test('recommendTargetRange adapts to cushion tiers, operating floor, and staff cap', () => {
  const draft = seed(undefined, '2026-12-28')
  const baseHours = draft.week_config.days.reduce((n, d) => n + d.hours, 0)

  const normal = recommendTargetRange(draft)
  assert.equal(normal.low, 88)
  assert.equal(normal.high, 92)
  assert.equal(normal.maxDelta <= 0, true)
  assert.equal(normal.minDelta <= normal.maxDelta, true)
  assert.equal(normal.minHours, Math.round(baseHours * 0.88 * 100) / 100)

  const generous: MonthlyLedger = {
    month: '2026-12',
    settled_until: '2026-12-22',
    settled_diff: -24.5,
  }
  const relaxed = recommendTargetRange(draft, generous)
  assert.equal(relaxed.low, 90)
  assert.equal(relaxed.high, 94)
  assert.match(relaxed.reason, /≤-20h/)

  const tight: MonthlyLedger = {
    month: '2026-12',
    settled_until: '2026-12-22',
    settled_diff: -2.0,
  }
  const stricter = recommendTargetRange(draft, tight)
  assert.equal(stricter.low, 84)
  assert.equal(stricter.high, 89)
  assert.match(stricter.reason, />-5h/)

  // Low recommended baseline pushes target range up to minimum operating floor
  const tiny = seed(undefined, '2026-12-28')
  tiny.week_config.days.forEach((d) => {
    d.hours = 10
  })
  const floored = recommendTargetRange(tiny)
  assert.ok(floored.low >= 88)
  assert.match(floored.reason, /营业底线/)

  // Tight team capacity clamps upper percentage
  const capped = seed(undefined, '2026-12-28')
  capped.staff = capped.staff.slice(0, 2).map((m) => ({ ...m, max_weekly_hours: 55 }))
  const clamped = recommendTargetRange(capped)
  assert.ok(clamped.high <= 92)
  assert.ok(clamped.high >= clamped.low + 2)
})

test('resolveDailyCups and buildCupScenarios cover small and large stores', () => {
  const draft = seed(undefined, '2026-12-28')
  const openDays = draft.week_config.days.filter((d) => d.mode !== 'closed').length

  const fromBaseline = resolveDailyCups(draft)
  assert.equal(fromBaseline.source, 'baseline')
  assert.equal(fromBaseline.label, '基线估算')
  assert.equal(fromBaseline.openDays, openDays)
  assert.ok(fromBaseline.dailyAvg > 0)

  const fromMeasured = resolveDailyCups(draft, 150.4)
  assert.equal(fromMeasured.source, 'measured')
  assert.equal(fromMeasured.label, '实测日均')
  assert.equal(fromMeasured.dailyAvg, 150.4)
  assert.equal(fromMeasured.weeklyCups, Math.round(150.4 * openDays))

  const manualDraft = {
    ...draft,
    week_config: { ...draft.week_config, daily_avg_cups: 600, daily_avg_cups_source: 'manual' as const },
  }
  const fromManual = resolveDailyCups(manualDraft, 150.4)
  assert.equal(fromManual.source, 'manual')
  assert.equal(fromManual.label, '手动日均')
  assert.equal(fromManual.dailyAvg, 600)
  assert.equal(fromManual.weeklyCups, 600 * openDays)

  const scenariosSmall = buildCupScenarios(150, 7, 100, 110)
  assert.deepEqual(
    scenariosSmall.map((s) => s.sales),
    [85, 90, 97, 100],
  )
  assert.equal(scenariosSmall[3].dailyCups, 150)
  assert.equal(scenariosSmall[3].weeklyCups, 1050)
  assert.equal(scenariosSmall[3].efficiency, 10.5)
  assert.equal(scenariosSmall[3].achievement, 110)

  const scenariosLarge = buildCupScenarios(600, 7, 210, 220)
  assert.equal(scenariosLarge[3].dailyCups, 600)
  assert.equal(scenariosLarge[3].weeklyCups, 4200)
  assert.equal(scenariosLarge[3].efficiency, 20)
})

test('checkedWorkspace validates M2 curve, day_relay, coverageStrategy and preserves legacy drafts', () => {
  const curve = Array.from({ length: 48 }, (_, t) => (t >= 16 && t < 20 ? 2 : t >= 13 && t < 38 ? 1 : 0))
  const current = seed(undefined, '2026-12-28')
  const withCurve = withBaseline(
    current,
    current.week_config.days.map((d) => ({
      hours: d.hours,
      cups: d.cups,
      recommended_curve: curve,
      curve_source: 'leap' as const,
    })),
    'LEAP 曲线测试',
    true,
  )
  withCurve.week_config.days[5].staffing = 'day_relay'
  withCurve.week_config.coverageStrategy = 'curve_adaptive'
  withCurve.week_config.daily_avg_cups = 320
  withCurve.week_config.daily_avg_cups_source = 'manual'
  const ws: Workspace = { current: withCurve, history: [] }

  const checked = checkedWorkspace(ws)
  assert.equal(checked.current.week_config.target_mode, 'auto')
  assert.equal(coverageStrategyOf(checked.current.week_config), 'curve_adaptive')
  assert.equal(checked.current.week_config.days[0].curve_source, 'leap')
  assert.equal(checked.current.week_config.days[0].recommended_curve?.length, 48)
  assert.equal(checked.current.week_config.days[5].staffing, 'day_relay')

  // Legacy draft without M2 fields stays valid and defaults safely
  const legacy = seed(undefined, '2026-12-21')
  delete legacy.week_config.coverageStrategy
  delete legacy.week_config.target_mode
  const legacyChecked = checkedWorkspace({ current: legacy, history: [] })
  assert.equal(coverageStrategyOf(legacyChecked.current.week_config), 'curve_adaptive')

  // Invalid curve length rejected
  const brokenCurve = structuredClone(ws)
  brokenCurve.current.week_config.days[0].recommended_curve = [1, 2, 3]
  assert.throws(() => checkedWorkspace(brokenCurve))

  // Invalid staffing rejected
  const brokenStaffing = structuredClone(ws)
  ;(brokenStaffing.current.week_config.days[0] as unknown as { staffing: string }).staffing = 'invalid_mode'
  assert.throws(() => checkedWorkspace(brokenStaffing))
})

test('v0.5.1 monthly hours cap defaults, student role guards, migration, MTD aggregation, and cross-month status', () => {
  const draft = seed(undefined, '2026-12-28')
  assert.equal(DEFAULT_MONTHLY_MAX_HOURS, 180)
  assert.equal(STUDENT_MONTHLY_MAX_HOURS, 140)
  assert.ok(draft.staff.every((m) => defaultMonthlyMaxHours(m) === 180))

  // Assigning student role sets default 140h, excludes from full-time & inventory closing
  draft.staff = assignRole(draft.staff, 2, 'student')
  assert.equal(roleOf(draft.staff[2]), 'student')
  assert.equal(draft.staff[2].is_student, true)
  assert.equal(draft.staff[2].monthlyMaxHours, 140)
  assert.equal(draft.staff[2].has_green_lead, false)
  assert.equal(isFullTime(draft.staff[2]), false)

  // Custom monthlyMaxHours survives role switch (including legacy 200h profile values)
  draft.staff[3].monthlyMaxHours = 200
  draft.staff = assignRole(draft.staff, 3, 'student')
  assert.equal(draft.staff[3].monthlyMaxHours, 200)

  // Switching student back to partner restores default 180h
  draft.staff = assignRole(draft.staff, 2, 'partner')
  assert.equal(draft.staff[2].monthlyMaxHours, 180)

  // Student does NOT satisfy weekly inventory full-time closing
  draft.staff = assignRole(draft.staff, 2, 'student')
  draft.staff[0].availability[3] = 'off'
  draft.week_config.days[3].mode = 'inventory'
  assert.match(countConflict(draft), /周盘须全职/)

  // Legacy migration backfills monthlyMaxHours, mtdScheduledHours, is_student
  const legacy = seed(undefined, '2026-12-14')
  delete legacy.staff[0].monthlyMaxHours
  delete legacy.staff[0].mtdScheduledHours
  delete legacy.staff[0].is_student
  const migrated = checkedWorkspace({ current: legacy, history: [] }).current
  assert.equal(migrated.staff[0].monthlyMaxHours, 180)
  assert.equal(migrated.staff[0].mtdScheduledHours, 0)
  assert.equal(migrated.staff[0].is_student, false)

  // Invalid monthly cap rejected
  const invalidCap = structuredClone({ current: migrated, history: [] })
  invalidCap.current.staff[0].monthlyMaxHours = 12.25
  assert.throws(() => checkedWorkspace(invalidCap))

  // MTD aggregation from cross-month final (2026-11-30..2026-12-06): only Dec days count for 2026-12-07
  const novCross = seed(undefined, '2026-11-30')
  novCross.plans = [
    {
      title: '跨月定稿',
      schedule: Array.from({ length: 7 }, () => [
        { id: '0', start: 14, end: 34, rest_start: 0, rest_end: 0 }, // 10h each day
      ]),
    },
  ]
  const wsFinals = upsertFinal({ current: novCross, history: [] }, '跨月周定稿', 'overwrite', 'fin-nov')
  const decTarget = seed(undefined, '2026-12-07')
  const mtdMap = computeMtdScheduledHours(wsFinals.finals, decTarget.week, decTarget.staff)
  // Mon 11/30 excluded, Tue 12/01..Sun 12/06 (6 days) × 10h = 60h
  assert.equal(mtdMap['0'], 60)
  assert.equal(mtdMap['1'], 0)

  // syncMtdFromFinals & switchWeek respect mtdManual override
  decTarget.staff[0].mtdScheduledHours = 0
  decTarget.staff[1].mtdScheduledHours = 25
  decTarget.staff[1].mtdManual = true
  const synced = syncMtdFromFinals({ ...wsFinals, current: decTarget })
  assert.equal(synced.current.staff[0].mtdScheduledHours, 60)
  assert.equal(synced.current.staff[1].mtdScheduledHours, 25)
  const switched = switchWeek(wsFinals, '2026-12-07')
  assert.equal(switched.current.staff[0].mtdScheduledHours, 60)

  // Cross-month status splits Dec (12/28..12/31) vs Jan (1/1..1/3) and flags amber/red (default cap 180h)
  const cross = seed(undefined, '2026-12-28')
  cross.staff[0].mtdScheduledHours = 155
  const plan = {
    title: '测试',
    schedule: [
      [{ id: '0', start: 14, end: 34, rest_start: 0, rest_end: 0 }], // 12/28 10h
      [{ id: '0', start: 14, end: 34, rest_start: 0, rest_end: 0 }], // 12/29 10h
      [],
      [],
      [{ id: '0', start: 14, end: 34, rest_start: 0, rest_end: 0 }], // 1/1 10h
      [],
      [],
    ],
  }
  const st = computeMemberMonthlyStatus(cross, cross.staff[0], plan)
  assert.equal(st.sameMonthHours, 20)
  assert.equal(st.nextMonthHours, 10)
  assert.equal(st.projectedMonth, 175)
  assert.equal(st.remainingMonth, 5)
  assert.equal(st.level, 'amber')

  cross.staff[0].mtdScheduledHours = 165
  const stRed = computeMemberMonthlyStatus(cross, cross.staff[0], plan)
  assert.equal(stRed.projectedMonth, 185)
  assert.equal(stRed.remainingMonth, -5)
  assert.equal(stRed.level, 'red')
})
