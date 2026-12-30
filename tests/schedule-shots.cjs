// Only mock the desktop boundary. Render real solver output with neutral staff.
const { chromium } = require('playwright-core')
const { execFileSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

async function main() {
  const dir = process.argv[2] || fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'schedule-'))
  fs.mkdirSync(dir, { recursive: true })
  const b = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] })
  try {
    const p = await b.newPage({ viewport: { width: 1440, height: 1080 }, deviceScaleFactor: 2 })
    p.setDefaultTimeout(8000)
    p.on('pageerror', console.error)
    // Exercise the very same static page expression against an isolated DOM fixture.
    const expr = execFileSync(
      process.env.TEST_PYTHON || 'python.exe',
      ['-B', '-X', 'utf8', '-c', 'from engine.leap_reader import FRAME_EXPRESSION;print(FRAME_EXPRESSION)'],
      { encoding: 'utf8', windowsHide: true },
    )
    await p.setContent(
      '<table><tr><th>日期</th><th>01/02</th></tr><tr><td>推荐工时</td><td>20</td></tr></table>',
    )
    const dom = await p.evaluate(expr)
    assert.deepEqual(dom.tables[0], [
      ['日期', '01/02'],
      ['推荐工时', '20'],
    ])
    // Local fixture only. The actual date-selector expression must ignore all unrelated buttons.
    const expressions = JSON.parse(execFileSync(process.env.TEST_PYTHON || 'python.exe',
      ['-B','-X','utf8','-c', [
        'import json',
        'from engine import leap_reader as l, compass_labor_reader as c',
        'days=[d.isoformat() for d in l.resolve_dates(target_week="2026-12-28")[0]]',
        'print(json.dumps([days,l.week_expression(days,True),c.OPEN_OPS,c.OPEN_BOARD,c.QUERY_BOARD,c.FOCUS_SHOP,c.READ_BOARD_EXPRESSION]))',
      ].join(';')], {encoding:'utf8',windowsHide:true}))
    const [days, weekExp, menu, board, query, focus, read] = expressions
    const fixture = weekExp.replace('location.origin', "'https://scheduleweb.lkcoffee.com'")
      .replace('location.pathname', "'/schedule/shop/edit'")
    await p.setContent('<div class="ivu-select">第52周<ul><li class="ivu-select-item">第53周（2026/12/28~2027/01/03）</li></ul></div><button>保存</button>')
    await p.evaluate(days=>{
      window.actions=[]
      document.addEventListener('click',e=>window.actions.push(e.target.innerText))
      document.querySelector('li').onclick=e=>{
        e.target.classList.add('ivu-select-item-selected')
        document.body.insertAdjacentHTML('beforeend',days.map(d=>'<div class="ivu-tabs-tab">'+d+'</div>').join(''))
      }
    },days)
    assert.equal(await p.evaluate(fixture),'ready')
    assert.equal(await p.evaluate(fixture),'ready')
    assert.equal(await p.evaluate(fixture.replace('2026-12-28','2026-12-21')),'missing')
    assert.deepEqual(await p.evaluate(()=>window.actions),['第53周（2026/12/28~2027/01/03）'])
    await p.setContent('<div class="ant-menu-submenu-title">系统看板</div><div class="ant-menu-item">运营线看板</div>'+
      '<a class="board-public-name-link">运营-人员管理看板</a><button>保存</button>'+
      '<div class="ant-picker-range"><input value="2026-12-01"><input value="2026-12-24"></div>'+
      '<div class="filter-button"><button class="ant-btn-primary">搜索</button></div>'+
      '<div class="board-tab-container"><div class="ant-tabs-tab-btn">门店工时明细</div>'+
      '<div class="ant-tabs-tabpane-active"><div class="block-container">分部<br>考勤工时<br>自动排班工时<br>示例分公司<br>180<br>185</div></div></div>')
    await p.evaluate(()=>{
      window.actions=[]
      document.addEventListener('click',e=>window.actions.push(e.target.innerText))
      document.querySelector('.ant-tabs-tab-btn').onclick=e=>e.target.setAttribute('aria-selected','true')
    })
    for (const expr of [menu,board,query.replace('__PERIOD__','["2026-12-01","2026-12-24"]'),focus])
      assert.equal(await p.evaluate(expr),true)
    assert.deepEqual(await p.evaluate(()=>window.actions),['系统看板','运营线看板','运营-人员管理看板','搜索','门店工时明细'])
    assert.deepEqual((await p.evaluate(read)).rows,[{考勤工时:'180',自动排班工时:'185'}])
    await p.exposeFunction('compute', (input, edit) =>
      JSON.parse(
        execFileSync(
          process.env.TEST_PYTHON || 'python.exe',
          ['-B', '-I', '-X', 'utf8', 'engine/schedule_solver.py', ...(edit ? ['--validate'] : [])],
          { input: JSON.stringify({ ...input, ...edit }), encoding: 'utf8', windowsHide: true },
        ),
      ),
    )
    await p.addInitScript(() => {
      let workspace = null
      const Today = window.Date
      window.Date = class extends Today {
        constructor(...args) { super(...(args.length ? args : [2026,11,25,10])) }
      }
      window.hermes = {
        gate: async () => ({ user: 'Hermes', first: false, unlocked: true }),
        snapshot: async () => ({ run: { status: 'idle' }, lines: [], settings: {} }),
        probe: async () => true,
        pages: async () => 3,
        listen: () => () => {},
        listenPull: () => () => {},
        compassLabor: async () => ({ok:false,reason:'模拟工时错误'}),
        leap: async (_,week) => ({ok:false,reason:'模拟 '+week}),
        workspace: async () => workspace,
        persist: async (value) => {
          workspace = value
        },
        solve: (input, edit) => window.compute(input, edit),
        snapshotPng: async (bytes) => {
          window.pngLength = bytes.length
          return '模拟快照'
        },
        copyRoster: async (text) => {
          window.copied = text
        },
      }
    })
    await p.goto(pathToFileURL(path.resolve('dist/index.html')).href)
    await p.locator('.splash').waitFor({ state: 'detached' })
    await p.locator('aside').getByText('排班计算').click()
    const shot = name => p.screenshot({path:path.join(dir,name+'.png'), animations:'disabled'})
    const choose = async (name,value) => {
      await p.getByLabel(name,{exact:true}).click()
      await p.locator('.scheduleChoices [data-value="'+value+'"]').click()
    }
    await p.getByLabel('周日调时').click()
    await choose('营业开始','15')
    await p.getByText('应用调时').click()
    await p.getByLabel('已结截止日期').fill('2026-12-24')
    await p.getByLabel('已结净营业工时').fill('350')
    await p.getByLabel('已结自动排班工时').fill('370')
    await choose('值班A身份','deputy')
    await p.getByLabel('店长当前结余').fill('-4')
    await p.getByLabel('值班A当前结余').fill('12')
    await p.getByLabel('值班A当前结余').press('Enter')
    assert.equal(await p.getByLabel('本周理论工时').inputValue(),'40')
    const widths = [1024,1180,1280,1440,1600]
    async function geometry(width,height=1000) {
      await p.setViewportSize({width,height})
      await p.waitForTimeout(300)
      const problems=await p.evaluate(()=>{
        const root=document.querySelector('.planner')
        const errors=[]
        if(root.querySelector('select')) errors.push('select')
        for(const el of [document.documentElement,document.querySelector('main'),root,...root.querySelectorAll('.dayCard,.dayHead,.panel,.pair,.plans,.runRow,.titleRow,.matrix,.summaries,.summaries table,.countBadge,.mtdGrid,.checks,.between,.actions,button,small,b,em,.dayTimesWrap,.dayFoot,.weekGrid,.dayDate,.timeMain,.dayShiftRow,.tabs')]){
          if (!el.clientWidth) continue
          if(el.scrollWidth>el.clientWidth+1 || (el.closest('.dayCard') && el.scrollHeight>el.clientHeight+1))
             errors.push([el.className,el.innerText.slice(0,14),el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight])
        }
        for(const card of root.querySelectorAll('.dayCard')){
          const bounds=card.getBoundingClientRect()
          const items=[...card.querySelectorAll('button, input, .dayShiftRow small, .dayDate b, .dayDate em,.delta')].map(el=>el.getBoundingClientRect())
          items.forEach((a,i)=>{
            if(a.left<bounds.left || a.right>bounds.right || a.bottom>bounds.bottom) errors.push('outside day')
            if(items.slice(i+1).some(b=>a.right>b.left+1 && a.left<b.right-1 && a.bottom>b.top+1 && a.top<b.bottom-1)) errors.push('day overlap')
          })
        }
        return errors
      })
      if(problems.length) {console.log(width,problems.slice(0,10));process.exitCode=1}
    }
    for(const w of widths) await geometry(w)
    await geometry(1440,1080)
    await p.locator('.stepHead h2').click()
    await p.locator('main.scheduler').evaluate(el=>el.scrollTop=0)
    const bottom=await p.locator('.roster').evaluate(el=>Math.ceil(el.getBoundingClientRect().bottom))
    await geometry(1440,bottom+12)
    await p.getByLabel('周四模式').click()
    await p.getByRole('option',{name:'月盘双闭'}).waitFor()
    await p.getByText('月盘·店长必闭').waitFor()
    await shot('01-monthly-inventory-day')
    await p.keyboard.press('Escape')
    await p.getByRole('button',{name:'选择排班周'}).click()
    assert.equal(await p.locator('.calendarPanel .weekLine[aria-pressed=true] span').count(),7)
    assert.ok(await p.locator('.calendarQuick').evaluate(el=>el.getBoundingClientRect().top>el.previousElementSibling.getBoundingClientRect().bottom))

    await p.getByLabel('下一月').click()
    await p.getByRole('button',{name:'2027-01-04 起'}).click()
    await p.getByText('从 LEAP 拉取本周基线').click()
    await p.locator('.baseline').getByText('模拟 2027-01-04').waitFor()
    await p.getByText('从指南针拉取本月已结算工时').click()
    await p.locator('.mtdPanel').getByText('模拟工时错误').waitFor()
    assert.equal(await p.locator('.baseline .pullBar').count(),0)
    await p.getByLabel('上一周').click()
    await p.getByRole('button',{name:'本周',exact:true}).click()
    assert.match(await p.locator('.weekRange').innerText(),/2026\/12\/21/)
    await p.getByRole('button',{name:'下周',exact:true}).click()
    await p.getByText('恢复常规时段').waitFor()
    await p.locator('.avail').nth(15).click()
    await p.locator('.avail').nth(24).click()
    await p.locator('.avail').nth(24).click()
    await geometry(1440,730)
    await p.locator('.roster').evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}))
    await shot('02-fulltime-roster-balance')
    await p.getByText('生成最优排班方案').click()
    await p.locator('.plans button').nth(2).waitFor()
    assert.equal(await p.locator('.checks .bad').count(), 0)
    assert.equal(await p.locator('.heat span').count(), 25)
    if (await p.locator('.roster.collapsed').count()) await p.locator('.roster .bare').first().click()
    for (const width of widths) await geometry(width)
    await geometry(1440,1150)
    await p.locator('.roster').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
    await p.waitForTimeout(400)
    assert.ok(await p.locator('.summaries').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight))
    await shot('03-solver-optimized')
    await p.getByLabel('店长当前结余').fill('40')
    await p.getByLabel('店长当前结余').press('Enter')
    await p.locator('.balanceFlag.red').first().waitFor()
    assert.ok(await p.getByText('一键复制排班文本').isDisabled())
    await p.getByLabel('店长当前结余').fill('-4')
    await p.getByLabel('店长当前结余').press('Enter')
    await p.locator('.balanceFlag.red').first().waitFor({state:'detached'})
    await p.getByText('一键复制排班文本').click()
    await p.getByText('导出排班快照 PNG').click()
    await p.waitForFunction(() => window.pngLength > 10000 && window.copied.includes('周日'))
    await p.locator('.tabs button').last().click()
    assert.equal(await p.locator('.heat span').count(), 171)
    console.log('Schedule layouts checked',widths,dir)
  } finally {
    await b.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
