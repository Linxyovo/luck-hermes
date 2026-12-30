import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Auth, seal, unseal, validate, read, store } from '../electron/auth'
import { Runner, resolveChromeProfileDir } from '../electron/runner'
import { CheckpointStore } from '../electron/checkpoints'
import { yesterdayText } from '../shared/checkpoints'
import { redact, writeReport } from '../electron/diagnostics'
import rawDefaults from '../config/defaults.json'
import type { Run } from '../shared/types'
import {
  seed,
  switchWeek,
  assignRole, roleOf, calendarDays, countConflict, normalizeBalanceDraft, validBalance, formatBalance, weekPolicies, defaultPolicies,
  monday,
  weekMonday,
  carry,
  carryDraft,
  launchConflict,
  checkedWorkspace,
  bindTemplates,
  changeMode,
  defaults as officeTemplates,
  difference,
  effective,
  overridden,
  preset,
  retime,
  scaledHours,
  usePrior,
  withBaseline,
  fullTimeReference,
  ratioToDelta,
  deltaToRatio,
  projectMonthEnd,
  upsertFinal,
  renameFinal,
  deleteFinal,
  saveWeekTemplate,
  renameWeekTemplate,
  deleteWeekTemplate,
  applyWeekTemplate,
  clearLegacyHistory,
  type Workspace,
  type Plan,
  type Draft,
} from '../shared/schedule'
import { applyOfficial } from '../src/calibration'
import { startChrome } from '../src/chrome'
import { copyTextWith } from '../src/utils/clipboard'

const defaults = validate(rawDefaults)

test('resume forwards the interrupted stage, never re-launches the collector', async t => {
  const dir = temp(t)
  const cp = new CheckpointStore(dir)
  const date = yesterdayText()
  writeFileSync(join(dir,'run_daily_loss_stopsale.py'), 'raise AssertionError("collector ran")')
  writeFileSync(join(dir,'loss_resume.py'), 'import sys\nprint(sys.argv[2])\n')
  for (const stage of ['write_ledger','refresh_snapshot']) {
    cp.startRun('loss_stopsale',date)
    cp.advance('loss_stopsale',date,stage)
    cp.interrupt('loss_stopsale',date,'mock')
    let finish!: (r:Run)=>void
    const done = new Promise<Run>(resolve=>{finish=resolve})
    const runner = new Runner(dir,e=>{
      if ('status' in e && e.status!=='running') finish(e)
    },async()=>false,cp,dir)
    await runner.start({...defaults,scriptDir:dir,python:process.env.TEST_PYTHON||''},{resume:true})
    assert.equal((await done).code,0)
    assert.ok(runner.lines.some(l=>l.text===stage))
    assert.equal(cp.get('loss_stopsale',date)?.status,'completed')
  }
})

test('已完成日可单独更正物料，保留核验归档且查询失败只重试第二步', async t => {
  const dir = temp(t), cp = new CheckpointStore(dir), date = yesterdayText()
  const opts = { ...defaults, scriptDir: dir, python: process.env.TEST_PYTHON || '' }
  const pointer = cp.cachePath('loss_stopsale',date)
  writeFileSync(join(dir,'run_daily_loss_stopsale.py'), 'raise AssertionError("full collection")')
  cp.complete('loss_stopsale',date)
  writeFileSync(pointer,'verified')
  for (const code of [1,0]) {
    writeFileSync(join(dir,'loss_resume.py'), 'import sys\nprint(sys.argv[2])\nsys.exit('+code+')')
    let finish!: (r:Run)=>void
    const done = new Promise<Run>(resolve=>{finish=resolve})
    const runner = new Runner(dir,e=>{
      if ('status' in e && e.status!=='running') finish(e)
    },async()=>true,cp,dir)
    await assert.rejects(runner.start(opts,{repairMaterial:true,discardCheckpoint:true}))
    await runner.start(opts,code ? {repairMaterial:true} : {resume:true})
    assert.equal((await done).code,code)
    assert.equal(readFileSync(pointer,'utf8'),'verified')
    assert.ok(runner.lines.some(l=>l.text==='repair_material'))
  }
  assert.equal(cp.get('loss_stopsale',date)?.status,'completed')
})

test('跨年草稿按已选方案的 ID、唯一姓名接续，旧版可从排班重建', () => {
  const current = seed(),
    old = seed()
  old.week = '2026-12-28'
  current.week = '2027-01-04'
  const schedule = Array.from({ length: 7 }, (_, i) =>
    i < 4 ? [] : [{ id: '0', start: 15, end: 36, rest_start: 0, rest_end: 0 }],
  )
  old.plans = [
    { title: '旧', schedule },
    {
      title: '已选',
      schedule,
      endings: [
        { id: '0', name: '原店长', ending_consecutive_days: 3 },
        { id: 'new', name: '值班A', ending_consecutive_days: 6 },
      ],
    },
  ]
  old.selected = 1
  current.staff[2].trailing_work_days = 2
  const next = usePrior({ current, history: [{ ...old, plans: [], selected: 0 }, old] })
  assert.deepEqual(
    next.staff.map((m) => m.trailing_work_days),
    [3, 6, 2, 0],
  )
  assert.equal(carryDraft(current.staff, old, '2027-01-11')[0].trailing_work_days, 0)
  old.selected = 0
  assert.equal(carryDraft(current.staff, old, current.week)[0].trailing_work_days, 3)
  old.week_config.days[5].mode = 'closed'
  assert.equal(carryDraft(current.staff, old, current.week)[0].trailing_work_days, 1)
  assert.equal(carry(next.staff, []), next.staff)
  assert.equal(
    carry(next.staff, [{ id: '', name: '伙伴B', ending_consecutive_days: 4 }])[2].trailing_work_days,
    4,
  )
})

test('v0.2.1 花名册与历史迁移、店长改选和连班字段加密往返', async (t) => {
  const raw = JSON.parse(JSON.stringify(seed()))
  delete raw.week_config.monday_manager_launch
  for (const member of raw.staff) {
    delete member.trailing_work_days
    delete member.is_store_manager
  }
  raw.staff[0].name = '伙伴A'
  const file = join(temp(t), 'schedule.json')
  const legacy = { current: raw, history: [raw] }
  store(file, legacy)
  const saved = checkedWorkspace(read(file, legacy))
  const pass = randomBytes(16).toString('hex')
  const roundtrip = async (workspace: Workspace) =>
    (await unseal(await seal({ settings: defaults, tokens: {}, workspace }, pass), pass)).workspace!
  assert.deepEqual(await roundtrip(legacy), saved)
  for (const d of [saved.current, ...saved.history]) {
    assert.equal(d.week_config.monday_manager_launch, true)
    assert.deepEqual(
      d.staff.map((m) => m.is_store_manager),
      [true, false, false, false],
    )
    assert.ok(d.staff.every((m) => m.trailing_work_days === 0))
  }
  const d = saved.current
  d.staff[0].is_store_manager = false
  d.staff[1].is_store_manager = true
  d.staff[1].trailing_work_days = 6
  assert.match(launchConflict(d), /R7.*R8/)
  d.week_config.monday_manager_launch = false
  assert.equal(launchConflict(d), '')
  d.plans = [
    {
      title: '模拟',
      schedule: Array.from({ length: 7 }, () => []),
      endings: d.staff.map((m) => ({ id: m.id, name: m.name, ending_consecutive_days: 0 })),
    },
  ]
  assert.deepEqual(await roundtrip(saved), saved)
  d.staff[0].trailing_work_days = 7
  assert.throws(() => checkedWorkspace(saved))
})

test('门店时段绑定与准备缓冲经本机存储及加密包往返', async (t) => {
  const draft = seed(),
    s = officeTemplates()
  s.periods.push({ id: 'long', name: '长营业', open: 14, close: 44 })
  s.bindings[2] = 'long'
  draft.week_config = bindTemplates(draft.week_config, s)
  assert.equal(draft.week_config.days[2].shift_close, 45)
  const custom = retime(draft.week_config.days[6], s, 15, 36)
  draft.week_config.days[6] = custom
  assert.deepEqual([custom.shift_open, custom.shift_close], [14, 37])
  assert.ok(overridden(custom, s, 6))
  const zero = bindTemplates(draft.week_config, { ...s, early: 0, late: 0 })
  assert.equal(zero.days[6].shift_open, 15)
  assert.equal(zero.days[6].shift_close, 36)
  const ws = { current: draft, history: [seed()] }
  const file = join(temp(t), 'schedule.json')
  store(file, checkedWorkspace(ws))
  const saved = checkedWorkspace(read(file, ws))
  const pass = randomBytes(16).toString('hex')
  const restored = await unseal(
    await seal({ settings: defaults, tokens: {}, workspace: saved }, pass),
    pass,
  )
  assert.deepEqual(restored.workspace, JSON.parse(JSON.stringify(ws)))
})

test('v0.2.0 旧版加密草稿迁移不平移班次或丢失历史', async () => {
  const old = {
    ...seed(),
    week_config: {
      open: 14,
      close: 37,
      low: 88,
      high: 92,
      days: Array.from({ length: 7 }, () => ({ mode: 'regular', hours: 18, cups: 200 })),
    },
  }
  old.staff[2].availability[0] = 'off'
  old.plans = [
    {
      title: '旧草稿',
      schedule: Array.from({ length: 7 }, () => [
        { id: '0', start: 14, end: 37, rest_start: 0, rest_end: 0 },
      ]),
    },
  ]
  const workspace = { current: old, history: [old] } as unknown as Workspace
  const pass = randomBytes(20).toString('hex')
  const value = await unseal(await seal({ settings: defaults, tokens: {}, workspace }, pass), pass)
  for (const d of [value.workspace!.current, ...value.workspace!.history]) {
    assert.equal(d.week_config.days[0].shift_open, 14)
    assert.equal(d.week_config.days[6].shift_close, 37)
    assert.deepEqual(d.plans, old.plans)
    assert.deepEqual(d.staff, old.staff)
  }
})

test('营业时长折算到半小时，以原值反复试算，闭店可无损恢复', () => {
  const w = seed().week_config
  assert.equal(
    w.days.reduce((n, d) => n + d.hours, 0),
    122.5,
  )
  const day = retime(w.days[0], w.store, 15, 36)
  assert.equal(scaledHours(day), 18.5)
  const again = retime({ ...day, hours: 18.5 }, w.store, 14, 37)
  assert.equal(scaledHours(again), 20)
  const holiday = { ...changeMode(day, 'holiday'), factor: 0.65 }
  assert.deepEqual(effective(holiday), { hours: 13, cups: 273 })
  const closed = changeMode(holiday, 'closed')
  assert.deepEqual(effective(closed), { hours: 0, cups: 0 })
  assert.deepEqual(changeMode(closed, 'holiday'), holiday)
  const special = preset(w, 'short')
  assert.equal(special.days[4].mode, 'closed')
  assert.deepEqual(
    special.days.slice(5).map((x) => [x.shift_open, x.shift_close]),
    [
      [14, 37],
      [14, 37],
    ],
  )
  assert.deepEqual(preset(preset(special, 'closed'), 'reset').days, w.days)
})

test('上周参考不冲掉闭店与调时，正式校准保留方案并逐套复验', async () => {
  const d = seed(),
    old = seed()
  old.week_config.days[0].hours = 18.5
  d.week_config = preset(d.week_config, 'short')
  const ref = usePrior({ current: d, history: [old] })
  assert.equal(ref.week_config.days[4].mode, 'closed')
  assert.equal(ref.week_config.days[6].shift_open, 14)
  assert.equal(ref.week_config.days[0].hours, 18.5)
  ref.plans = [0, 1, 2].map((i) => ({
    title: '方案' + i,
    schedule: Array.from({ length: 7 }, (_, j) =>
      j === 4 ? [] : [{ id: '0', start: 14, end: 36, rest_start: 19, rest_end: 23 }],
    ),
  }))
  ref.selected = 1
  const official = withBaseline(ref, seed().week_config.days, 'LEAP 下周', true)
  assert.equal(difference(official.week_config.days[0]), 1.5)
  assert.equal(difference(official.week_config.days[4]), null)
  assert.equal(official.selected, 1)
  let calls = 0
  const plans = await applyOfficial(official, true, async (input, edit) => {
    assert.equal(input.week_config.days[0].hours, 20)
    assert.deepEqual(edit, ref.plans[calls++])
    return { plans: [edit as Plan] }
  })
  assert.deepEqual(plans, ref.plans)
  assert.equal(calls, 3)
  await applyOfficial(official, false, async (_, edit) => {
    assert.equal(edit, undefined)
    return { plans: [] }
  })
})

test('保险箱加密迁移花名册、供班与草稿，保留 v0.1 兼容', async () => {
  const pass = randomBytes(20).toString('hex')
  const draft = seed()
  draft.staff[1].availability[0] = 'no_morning'
  draft.plans = [
    {
      title: '模拟排班',
      schedule: Array.from({ length: 7 }, () => [
        { id: '0', start: 13, end: 38, rest_start: 21, rest_end: 26 },
      ]),
    },
  ]
  const value = { settings: defaults, tokens: {}, workspace: { current: draft, history: [draft] } }
  const encrypted = await seal(value, pass)
  assert.ok(!encrypted.includes('值班A') && !encrypted.includes('no_morning'))
  assert.deepEqual(await unseal(encrypted, pass), value)
  const legacy = await seal({ settings: defaults, tokens: {} }, pass)
  assert.equal((await unseal(legacy, pass)).workspace, undefined)
})

test('Chrome 在线、空列表、列表不可读均不重复启动', async () => {
  for (const count of [3, 0, null]) {
    const events: string[] = []
    let launches = 0
    await startChrome(
      {
        probe: async () => true,
        pages: async () => count,
        chrome: async () => {
          launches++
        },
      },
      (text) => events.push(text),
      () => {},
    )
    assert.equal(launches, 0)
    assert.match(events[0], /已启动/)
    assert.match(events.at(-1)!, count === 0 ? /无界面/ : count === 3 ? /3 个页面/ : /无需重复/)
  }
})

test('Chrome 离线才启动，成功更新状态，失败高亮', async () => {
  for (const error of [true, false]) {
    const events: [string, boolean][] = []
    let online = false
    await startChrome(
      {
        probe: async () => false,
        pages: async () => null,
        chrome: async () => {
          if (error) throw Error('路径无效')
        },
      },
      (t, e) => events.push([t, !!e]),
      (v) => {
        online = v
      },
    )
    assert.match(events[0][0], /正在启动/)
    assert.equal(events[1][1], error)
    assert.equal(online, !error)
  }
})

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('scrypt 独立随机盐、验证、7 天免密与主动锁屏', async (t) => {
  const pass = randomBytes(16).toString('hex')
  const a = temp(t),
    b = temp(t)
  const auth = new Auth(a)
  assert.ok(auth.gate().first)
  await auth.login('test', pass, true)
  await new Auth(b).login('test', pass, false)
  const content = (dir: string) => readFileSync(join(dir, 'auth.json'), 'utf8')
  const c = JSON.parse(content(a))
  assert.ok(!content(a).includes(pass))
  assert.notEqual(c.salt, JSON.parse(content(b)).salt)
  assert.notEqual(c.hash, JSON.parse(content(b)).hash)
  assert.ok(Math.abs(c.until - Date.now() - 604800000) < 10000)
  assert.ok(new Auth(a).gate().unlocked)
  auth.lock()
  assert.ok(!auth.gate().unlocked && !new Auth(a).gate().unlocked)
  await assert.rejects(auth.login('test', pass + 'x', false))
  await auth.login('test', pass, false)
  assert.ok(auth.gate().unlocked)
  assert.ok(!new Auth(a).gate().unlocked)
  writeFileSync(join(a, 'auth.json'), JSON.stringify({ ...c, until: Date.now() - 1 }))
  assert.ok(!new Auth(a).gate().unlocked)
})

test('AES-GCM 迁移、错密与篡改检测', async () => {
  const pass = randomBytes(12).toString('hex')
  const data = { settings: { ...defaults, scriptDir: 'D:\\MockBizDir' }, tokens: {} }
  const raw = await seal(data, pass)
  assert.ok(!raw.includes('D:\\MockBizDir'))
  assert.deepEqual(await unseal(raw, pass), data)
  await assert.rejects(unseal(raw, pass + 'x'))
  raw[48] ^= 1
  await assert.rejects(unseal(raw, pass))
  assert.throws(() => validate({ ...defaults, loss: 'file:///tmp' }))
})

test('诊断包包含卡点、完整回溯、体检与退出码，隐藏隐私', (t) => {
  const secret = randomBytes(8).toString('hex')
  const file = writeReport(
    temp(t),
    {
      status: 'failed',
      step: '采集',
      at: Date.now(),
      code: 2,
      checks: [{ name: 'Chrome', ok: true, detail: '' }],
    },
    'Traceback\n  File "C:\\Users\\Tester\\app.py", line 7\nValueError: token=' +
      secret +
      '\nhttps://example.org/private\nCookie: abc\n门店金额 abc',
  )
  const text = readFileSync(file, 'utf8')
  for (const s of ['采集', 'Chrome', '退出码 2', 'Traceback', 'app.py', 'line 7', 'ValueError'])
    assert.ok(text.includes(s), s)
  for (const s of [secret, 'Tester', 'private', 'abc']) assert.ok(!text.includes(s))
})

test('三项体检失败全部报告，不会启动业务脚本', async (t) => {
  const dir = temp(t)
  const runner = new Runner(
    dir,
    () => {},
    async () => false,
  )
  await runner.start({ ...defaults, scriptDir: dir, python: join(dir, 'missing.exe') })
  assert.equal(runner.run.checks.filter((c) => !c.ok).length, 3)
  assert.equal(runner.run.status, 'failed')
  assert.equal(runner.run.code, null)
})

for (const [code, status] of [
  [0, 'success'],
  [10, 'skipped'],
  [2, 'failed'],
] as const) {
  test('临时 Python 脚本流式输出与退出码 ' + code, { timeout: 20000 }, async (t) => {
    const dir = temp(t)
    writeFileSync(
      join(dir, 'run_daily_loss_stopsale.py'),
      [
        'import sys,time',
        'print("[2/2] 模拟流式输出")',
        'time.sleep(0.15)',
        'print("MockError: 模拟错误",file=sys.stderr)',
        'sys.exit(' + code + ')',
      ].join('\n'),
    )
    let finish!: (r: Run) => void
    const done = new Promise<Run>((resolve) => {
      finish = resolve
    })
    let streamed = false
    const runner = new Runner(
      dir,
      (event) => {
        if ('status' in event) {
          if (event.status !== 'running') finish(event)
        } else if (event.text.includes('模拟流式输出')) streamed = runner.run.status === 'running'
      },
      async () => true,
    )
    const settings = { ...defaults, scriptDir: dir, python: process.env.TEST_PYTHON || '' }
    const started = runner.start(settings)
    await assert.rejects(runner.start(settings))
    await started
    const run = await done
    assert.equal(run.code, code, JSON.stringify(runner.lines))
    assert.ok(streamed && runner.lines.some((l) => l.kind === 'err' && l.text.includes('模拟错误')))
    assert.equal(new Runner(dir, () => {}).run.status, status)
    if (code === 2)
      assert.match(readFileSync(runner.diagnose(dir), 'utf8'), /物料与昨日出账核验[\s\S]+MockError/)
  })
}

test('v0.2.4 周五闭店全职满勤参考为 32h，双口径工时目标互算精确', () => {
  const w = preset(seed().week_config, 'short')
  assert.equal(w.days[4].mode, 'closed')
  assert.equal(fullTimeReference(w.days), 32)
  assert.equal(fullTimeReference(seed().week_config.days), 40)

  const conv = ratioToDelta(103.5, 88, 92)
  assert.equal(conv.minDelta, -12.4)
  assert.equal(conv.maxDelta, -8.3)
  assert.equal(conv.minAchievement, 108.7)
  assert.equal(conv.maxAchievement, 113.6)

  const back = deltaToRatio(103.5, -10, -15)
  assert.ok(back.low < back.high)
  assert.equal(back.low, 85.5)
  assert.equal(back.high, 90.3)
})

test('v0.2.4 跨月周拆分、过渡期定稿自动累加与月底安全垫推演', () => {
  const target = seed()
  target.week = '2026-12-28'
  target.week_config = preset(target.week_config, 'short')
  // Mon..Thu open (20h auto each), Fri closed (0h), Sat (11.5h), Sun (11h)
  target.week_config.days[5].hours = 11.5
  target.week_config.days[6].hours = 11
  target.plans = [
    {
      title: '模拟',
      schedule: target.week_config.days.map((d, i) =>
        d.mode === 'closed'
          ? []
          : [
              {
                id: '0',
                start: 14,
                end: 14 + (i < 4 ? 36 : i === 5 ? 22 : 21),
                rest_start: 0,
                rest_end: 0,
              },
            ],
      ),
    },
  ]
  const prevFinal = seed()
  prevFinal.week = '2026-12-21'
  prevFinal.plans = [
    {
      title: '上周定稿',
      schedule: Array.from({ length: 7 }, (_, i) => [
        {
          id: '0',
          start: 14,
          end: 14 + (i < 5 ? 36 : i === 5 ? 22 : 21),
          rest_start: 0,
          rest_end: 0,
        },
      ]),
    },
  ]
  const wsWithFinal = upsertFinal({ current: prevFinal, history: [] }, '2026-12-21 定稿')
  const ledger = {
    month: '2026-12',
    settled_until: '2026-12-22',
    net_hours: 380,
    auto_hours: 395.5,
    settled_diff: -15.5,
    achievement_pct: 104.08,
  }
  const proj = projectMonthEnd(target, target.plans[0], ledger, wsWithFinal.finals)
  assert.deepEqual(proj.in_month_dates, ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31'])
  assert.deepEqual(proj.next_month_dates, ['2027-01-01', '2027-01-02', '2027-01-03'])
  assert.equal(proj.gap_dates.length, 5)
  assert.equal(proj.uncovered_gap_dates.length, 0)
  // Gap (Wed..Fri 3×(18-20) = -6, Sat 11-11.5=-0.5, Sun 10.5-11=-0.5) = -7h
  assert.equal(proj.gap_diff, -7)
  // In-month Mon..Thu 4×(18-20) = -8h
  assert.equal(proj.in_month_diff, -8)
  // Next-month Fri closed(0), Sat(-0.5), Sun(-0.5) = -1h
  assert.equal(proj.next_month_diff, -1)
  assert.equal(proj.projected_month_diff, -30.5)
  assert.equal(proj.safety.tier, 'safe')
  assert.ok(proj.projected_achievement_pct && proj.projected_achievement_pct > 105)

  // Without saved final, transition gap falls back to gap_estimate_diff
  const projNoFinal = projectMonthEnd(target, target.plans[0], { ...ledger, gap_estimate_diff: -4 }, [])
  assert.equal(projNoFinal.uncovered_gap_dates.length, 5)
  assert.equal(projNoFinal.gap_diff, -4)
  assert.equal(projNoFinal.projected_month_diff, -27.5)
})

test('v0.2.4 手动定稿覆写/重命名/删除、模板套用、清理旧草稿与加密往返', async () => {
  const d1 = seed()
  d1.week = '2026-12-21'
  d1.plans = [
    {
      title: '定稿方案',
      schedule: Array.from({ length: 7 }, () => []),
      endings: d1.staff.map((m, i) => ({ id: m.id, name: m.name, ending_consecutive_days: i === 0 ? 5 : 0 })),
    },
  ]
  let ws: Workspace = { current: d1, history: [seed(), seed()] }
  ws = upsertFinal(ws, '第52周初版', 'overwrite', 'fin-1')
  assert.equal(ws.finals!.length, 1)
  ws = upsertFinal(ws, '第52周覆写', 'overwrite')
  assert.equal(ws.finals!.length, 1)
  assert.equal(ws.finals![0].name, '第52周覆写')
  ws = upsertFinal(ws, '第52周另存', 'copy', 'fin-2')
  assert.equal(ws.finals!.length, 2)
  ws = renameFinal(ws, 'fin-1', '已定稿52周')
  assert.equal(ws.finals!.find((f) => f.id === 'fin-1')!.name, '已定稿52周')
  ws = deleteFinal(ws, 'fin-2')
  assert.equal(ws.finals!.length, 1)

  // usePrior & R7 lastRoster prioritize finals over history
  const nextWeek = seed()
  nextWeek.week = '2026-12-28'
  const wsNext: Workspace = { ...ws, current: nextWeek }
  const carried = usePrior(wsNext)
  assert.equal(carried.staff[0].trailing_work_days, 5)
  assert.match(carried.week_config.source ?? '', /已定稿52周/)

  // Template save, rename, apply, delete
  wsNext.current.week_config = preset(wsNext.current.week_config, 'short')
  ws = saveWeekTemplate(wsNext, '节假版', 'tpl-1')
  ws = renameWeekTemplate(ws, 'tpl-1', '周五闭店节假版')
  const applied = applyWeekTemplate(seed(), ws.templates![0])
  assert.equal(applied.week_config.days[4].mode, 'closed')
  assert.match(applied.week_config.source ?? '', /周五闭店节假版/)

  // Clear legacy auto drafts without losing finals/templates
  ws = {
    ...ws,
    monthly_ledgers: {
      '2026-12': { month: '2026-12', settled_until: '2026-12-22', settled_diff: -15.5, net_hours: 380, auto_hours: 395.5 },
    },
  }
  ws = clearLegacyHistory(ws)
  assert.equal(ws.history.length, 0)
  assert.equal(ws.finals!.length, 1)
  assert.equal(ws.templates!.length, 1)

  // Vault encryption roundtrip preserves finals, templates, monthly_ledgers
  const checked = checkedWorkspace(ws)
  const pass = randomBytes(16).toString('hex')
  const restored = await unseal(await seal({ settings: defaults, tokens: {}, workspace: checked }, pass), pass)
  assert.deepEqual(restored.workspace, checked)

  ws = deleteWeekTemplate(ws, 'tpl-1')
  assert.equal(ws.templates!.length, 0)
})

test('v0.3.6 原生剪贴板优先 IPC、三级降级与主进程白名单通道', async () => {
  const calls: string[] = []
  assert.equal(
    await copyTextWith('hello', {
      ipcWrite: async (text) => { calls.push('ipc:' + text) },
      navigatorWrite: async () => { calls.push('nav') },
      execCommandCopy: () => { calls.push('exec'); return true },
    }),
    'ipc',
  )
  assert.deepEqual(calls, ['ipc:hello'])

  assert.equal(
    await copyTextWith('fallback-nav', {
      ipcWrite: async () => { throw Error('ipc unavailable') },
      navigatorWrite: async () => {},
      execCommandCopy: () => false,
    }),
    'navigator',
  )

  assert.equal(
    await copyTextWith('fallback-exec', {
      ipcWrite: async () => { throw Error('ipc denied') },
      navigatorWrite: async () => { throw Error('permission denied') },
      execCommandCopy: (text) => text === 'fallback-exec',
    }),
    'exec',
  )

  await assert.rejects(
    copyTextWith('fail', {
      ipcWrite: async () => { throw Error('x') },
      navigatorWrite: async () => { throw Error('y') },
      execCommandCopy: () => false,
    }),
    /复制失败/,
  )

  const mainSource = readFileSync(join(process.cwd(), 'electron', 'main.ts'), 'utf8')
  assert.match(mainSource, /handle\('clipboard:writeText'/)
})

test('周日历整周吸附、跨年快捷键和往返草稿', () => {
  const sun = new Date(2027,0,3,23)
  assert.equal(monday(0,sun),'2026-12-28')
  assert.equal(monday(1,sun),'2027-01-04')
  assert.equal(weekMonday('2027-01-01'),'2026-12-28')
  assert.equal(weekMonday('2027-01-04'),'2027-01-04')
  const current = {...seed(),week:'2026-12-28'}
  current.week_config.days[2].cups = 315
  const moved = switchWeek({current,history:[]}, '2027-01-06')
  assert.equal(moved.current.week, '2027-01-04')
  assert.equal(switchWeek(moved,'2026-12-31').current.week_config.days[2].cups,315)
  assert.deepEqual(projectMonthEnd(current,undefined,undefined).next_month_dates,['2027-01-01','2027-01-02','2027-01-03'])
})

test('LEAP 正式周使用逐日窗口，参考周不把非营业日带到目标周', () => {
  const draft = seed()
  const rows = draft.week_config.days.map((day,i) => i===4
    ? {hours:0,cups:0,closed:true}
    : {hours:day.hours,business_open:15,business_close:36})
  const official = withBaseline(draft,rows,'模拟',true).week_config.days
  assert.equal(official[4].mode,'closed')
  assert.deepEqual([official[0].shift_open,official[0].shift_close],[14,37])
  assert.equal(withBaseline(draft,rows,'参考').week_config.days[4].mode,draft.week_config.days[4].mode)
})

test('排班主视图、弹窗和日期控件没有原生下拉', () => {
  for (const file of ['Schedule','WeekEditor','ScheduleControls','LibraryModals'])
    assert.doesNotMatch(readFileSync(join('src',file+'.tsx'),'utf8'), /<select\b/i)
})

test('月末跨年与闭店回退，尊重手工日型和提前月盘', () => {
  const d = seed(undefined,'2026-12-28')
  const days = d.week_config.days
  assert.equal(days[3].mode,'monthly')
  assert.equal(days[4].mode,'regular')
  assert.equal(calendarDays(d.week,days.map((x,i)=>i===3?changeMode(x,'closed'):x))[2].mode,'monthly')
  assert.equal(calendarDays(d.week,days.map((x,i)=>i===3?{...changeMode(x,'regular'),manualMode:true}:x))[3].mode,'regular')
  const jan = switchWeek({current:d,history:[]},'2027-01-31').current
  assert.equal(jan.week_config.days[6].mode,'monthly')
  const special = calendarDays(d.week,days.map((x,i)=>i===1?{...changeMode(x,'monthly'),manualMode:true}:x))
  assert.deepEqual(special.map(x=>x.mode==='monthly'),[false,true,false,false,false,false,false])
})

test('副店长绿值、双闭冲突与全职结余持久化', () => {
  const d = seed(undefined,'2026-12-28')
  d.staff = assignRole(d.staff,2,'deputy')
  assert.equal(roleOf(d.staff[2]),'deputy')
  assert.ok(d.staff[2].has_green_lead)
  d.staff[0].availability[3]='off'
  assert.match(countConflict(d),/月盘须店长/)
  d.week_config.days[3].mode='inventory'
  assert.equal(countConflict(d),'')
  d.staff[2].availability[3]='no_afternoon'
  assert.match(countConflict(d),/周盘须全职/)
  d.staff[2].balance=-12.5
  d.week_config.theory_hours=32
  const restored=checkedWorkspace({current:d,history:[]}).current
  assert.equal(restored.staff[2].balance,-12.5)
  assert.equal(restored.week_config.theory_hours,32)
  d.staff[2].balance=1.25
  assert.throws(()=>checkedWorkspace({current:d,history:[]}))
})

test('全职结余字符串草稿标准化、精确一位小数与持久化', () => {
  for (const [text,want] of [['-10.4',-10.4],['+12.3',12.3],['0',0],['-10.',-10],['.5',0.5],['-10.45',-10.5],['200.0',200],['-200.0',-200]] as const)
    assert.equal(normalizeBalanceDraft(text),want)
  for (const text of ['-','.','-.','', '200.1','-200.1','x','1e2'])
    assert.equal(normalizeBalanceDraft(text),undefined)
  assert.equal(formatBalance(-2.4000000000000004),'-2.4')
  assert.equal(formatBalance(8),'+8')
  assert.equal(validBalance(-10.4),true)
  assert.equal(validBalance(1.25),false)
  const d=seed()
  d.staff[0].balance=-10.4
  assert.equal(checkedWorkspace({current:d,history:[]}).current.staff[0].balance,-10.4)
})


test('排班策略旧存档默认、持久化、跨周及模板校验',()=>{
  const d=seed(undefined,'2026-12-28')
  delete d.week_config.weekdayMaxSecondArrival;delete d.week_config.weekdayMinOffTime;delete d.week_config.fulltimeBalancePolicy;delete d.week_config.weekendRelayPolicy
  const legacy=checkedWorkspace({current:d,history:[]})
  assert.deepEqual(weekPolicies(legacy.current.week_config),defaultPolicies)
  const custom={weekdayMaxSecondArrival:'07:30',weekdayMinOffTime:'15:00',fulltimeBalancePolicy:'share_parttime',weekendRelayPolicy:'full_day'} as const
  Object.assign(legacy.current.week_config,custom)
  const persisted=checkedWorkspace(JSON.parse(JSON.stringify(legacy)))
  assert.deepEqual(weekPolicies(persisted.current.week_config),custom)
  assert.deepEqual(weekPolicies(switchWeek(persisted,'2027-01-04').current.week_config),custom)
  const template=saveWeekTemplate(persisted,'测试模板').templates![0]
  assert.deepEqual(weekPolicies(applyWeekTemplate(seed(),template).week_config),custom)
  for(const key of Object.keys(custom)){
    const bad=JSON.parse(JSON.stringify(persisted));bad.current.week_config[key]='invalid'
    assert.throws(()=>checkedWorkspace(bad))
  }
})

test('工作日第二人到位默认八点，四档上限可独立保存',()=>{
  const d=seed()
  delete d.week_config.weekdayMaxSecondArrival
  assert.equal(weekPolicies(d.week_config).weekdayMaxSecondArrival,'08:00')
  for(const value of ['07:30','08:00','08:30','none'] as const){
    d.week_config.weekdayMaxSecondArrival=value
    const w=checkedWorkspace({current:d,history:[]}).current.week_config
    assert.equal(weekPolicies(w).weekdayMaxSecondArrival,value)
    assert.equal(weekPolicies(w).weekdayMinOffTime,'16:00')
  }
})

test('resolveChromeProfileDir 优先复用已存在的 scriptDir，缺失或为空时安全回退 userDir', (t) => {
  const dir = temp(t)
  const existing = join(dir, 'work')
  const userDir = join(dir, 'user')
  require('node:fs').mkdirSync(existing, { recursive: true })
  assert.equal(resolveChromeProfileDir(existing, userDir), join(existing, 'luck_chrome_profile'))
  assert.equal(resolveChromeProfileDir('', userDir), join(userDir, 'chrome_profile'))
  assert.equal(resolveChromeProfileDir(join(dir, 'nonexistent'), userDir), join(userDir, 'chrome_profile'))
})

test('diagnostics.redact 保留框架安全提示，精准擦除门店上下文、凭据与金额行', () => {
  const text = [
    '归档门店不符，已停止',
    '当前门店 示范南区店 所属 华东试点',
    '工作目录 D:\\PrivateWork\\x.py',
    'token=super-secret-value',
    '昨日金额 1234.56 元',
  ].join('\n')
  const clean = redact(text, {
    storeName: '示范南区店',
    regionKeywords: '华东试点,示例区',
    paths: ['D:\\PrivateWork'],
  })
  assert.ok(clean.includes('归档门店不符，已停止'))
  assert.ok(!clean.includes('示范南区店'))
  assert.ok(!clean.includes('华东试点'))
  assert.ok(!clean.includes('PrivateWork'))
  assert.ok(!clean.includes('super-secret-value'))
  assert.ok(!clean.includes('1234.56'))
})
