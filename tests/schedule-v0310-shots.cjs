// Offline policy verification. Pass --window for the 104h arrival / break regression.
const {chromium}=require('playwright-core')
const {execFileSync}=require('node:child_process')
const {pathToFileURL}=require('node:url')
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
async function main(){
 const dir=process.argv[2]
 const guard=process.argv.includes('--window')
 assert.ok(dir&&path.isAbsolute(dir)&&!path.resolve(dir).startsWith(path.resolve('.')+path.sep))
 fs.mkdirSync(dir,{recursive:true})
 let actual=null, saved=null, generation=0
 const browser=await chromium.launch({channel:'chrome',args:['--allow-file-access-from-files','--disable-background-networking']})
 try{
  const p=await browser.newPage({viewport:{width:1440,height:1250},deviceScaleFactor:2})
  p.setDefaultTimeout(45000);const errors=[];p.on('pageerror',e=>errors.push(e.message))
  await p.exposeFunction('compute',(input,edit)=>{
   const r=JSON.parse(execFileSync(process.env.TEST_PYTHON||'python.exe',['-B','-I','-X','utf8','engine/schedule_solver.py',...(edit?['--validate']:[])],{input:JSON.stringify({...input,...edit}),encoding:'utf8',windowsHide:true,timeout:120000}))
   if(!edit){actual=r;generation++} return r
  })
  await p.exposeFunction('readSaved',()=>saved)
  await p.exposeFunction('writeSaved',v=>{saved=v})
  await p.addInitScript(()=>{
   const Today=window.Date
   window.Date=class extends Today {constructor(...args){super(...(args.length?args:[2026,11,25,10]))}}
   window.hermes={gate:async()=>({user:'Hermes',first:false,unlocked:true}),snapshot:async()=>({run:{status:'idle'},lines:[],settings:{}}),probe:async()=>true,pages:async()=>3,listen:()=>()=>{},listenPull:()=>()=>{},compassLabor:async()=>({ok:false,reason:'模拟'}),leap:async()=>({ok:false,reason:'模拟'}),workspace:()=>window.readSaved(),persist:v=>window.writeSaved(v),solve:(i,e)=>window.compute(i,e),snapshotPng:async()=> '模拟',copyRoster:async()=>{}}
  })
  await p.goto(pathToFileURL(path.resolve('dist/index.html')).href)
  await p.locator('.splash').waitFor({state:'detached'})
  await p.locator('aside').getByText('排班计算').click()
  const choose=async(name,v)=>{await p.getByLabel(name,{exact:true}).click();await p.locator('.scheduleChoices [data-value="'+v+'"]').click()}
  assert.equal(await p.getByLabel('工作日离岗底线').getAttribute('data-value'),'16:00')
  await choose('工作日离岗底线','15:00');assert.equal(await p.getByLabel('工作日离岗底线').getAttribute('data-value'),'15:00')
  await choose('工作日离岗底线','none');assert.equal(await p.getByLabel('工作日离岗底线').getAttribute('data-value'),'none')
  await choose('工作日离岗底线','16:00')
  if(guard){
    assert.equal(await p.getByLabel('工作日到位上限').getAttribute('data-value'),'08:00')
    for(const v of ['07:30','08:30','none','08:00']){
      await choose('工作日到位上限',v)
      assert.equal(await p.getByLabel('工作日到位上限').getAttribute('data-value'),v)
    }
  }
  await choose('周五模式','closed')
  await p.getByText('手动录入基线').click()
  for(const [day,cups] of [['周一',240],['周二',240],['周三',240],['周四',240],['周六',138],['周日',132]]) await p.getByLabel(day+'cups').fill(String(cups))
  if(guard)await p.getByLabel('周四hours').fill('21.5')
  await p.getByText('确认基线').click()
  if(guard){
    await p.getByLabel('low',{exact:true}).fill('82')
    await p.getByLabel('high',{exact:true}).fill('87')
  }
  await choose('值班A身份','deputy')
  const bal=p.getByLabel('店长当前结余')
  await bal.fill('-10.4');await bal.press('Enter');assert.equal(await bal.inputValue(),'-10.4')
  const deputy=p.getByLabel('值班A当前结余');await deputy.fill('12.3');await deputy.press('Enter')
  await p.locator('button[title="伙伴B 周二 · 13:00 分界"]').click()
  await p.locator('button[title="伙伴C 周四 · 13:00 分界"]').click()
  await p.locator('button[title="伙伴C 周四 · 13:00 分界"]').click()
  assert.equal(await p.getByLabel('本周理论工时').inputValue(),'32')
  assert.equal(await p.getByRole('button',{name:'温和均衡',exact:true}).getAttribute('aria-pressed'),'true')
  assert.equal(await p.getByRole('button',{name:'双休接力',exact:true}).getAttribute('aria-pressed'),'true')
  const widths=[1024,1180,1280,1440,1600]
  async function geometry(width,height=1000){
   await p.setViewportSize({width,height});await p.waitForTimeout(350)
   const info=await p.evaluate(()=>{
    const root=document.querySelector('.planner'),errs=[]
    if(root.querySelector('select'))errs.push('native select')
    const pair=[...root.querySelectorAll('.weekdayFloor button')]
    if(pair.length!==2||pair[0].getBoundingClientRect().right>pair[1].getBoundingClientRect().left||
       pair[0].offsetTop!==pair[1].offsetTop||pair.some(el=>el.scrollWidth>el.clientWidth+1||el.scrollHeight>el.clientHeight+1))
      errs.push('weekday controls overlap or clip')
    for(const el of [document.documentElement,document.querySelector('main'),root,...root.querySelectorAll('.panel,.dayCard,.roster,.summaries table,.plans,.track,.bar,.slot,.resultHead,.policyRow,.policyGroup,.policySeg,.templateRow,.weekdayFloor')])
     if(el.clientWidth&&el.scrollWidth>el.clientWidth+1)errs.push('overflow '+el.className)
    for(const el of root.querySelectorAll('.bar > span')){
     const label=el.querySelector('.segmentLabel'),r=el.getBoundingClientRect(),t=label?.getBoundingClientRect()
     if(!label||!label.textContent.trim()||!el.title)errs.push('empty segment')
     else if(t.left<r.left-1.5||t.right>r.right+1.5||t.top<r.top-1.5||t.bottom>r.bottom+1.5)errs.push('segment text overflow '+label.textContent)
    }
    return errs
   })
   assert.deepEqual(info,[],JSON.stringify({width,errors:info}))
  }
  for(const width of widths)await geometry(width)
  // The taller viewport contains both actual section ① and section ④ controls.
  await geometry(1440,1380);await p.evaluate(()=>document.querySelector('main').scrollTop=0)
  await p.locator('.baseline').evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));await p.waitForTimeout(250)
  assert.ok(await p.locator('.policyRow').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight),'both control groups must fit')
  await p.screenshot({path:path.join(dir,guard?'01-weekday-window-bar.png':'01-weekday-floor-and-switches.png'),animations:'disabled'})
  const waitPlans=async()=>{await p.locator('.plans button').nth(2).waitFor();await p.locator('.planner:not([disabled])').waitFor()}
  await p.getByText('生成最优排班方案').click();await waitPlans()
  const checkBalanced=()=>{
    assert.equal(actual.plans.length,3)
    assert.ok(actual.plans.every(q=>q.passed===8),JSON.stringify(actual.plans.map(q=>[q.passed,q.summary[0].hours,q.days.map(d=>d.issues)])))
    const q=actual.plans[0],m=q.summary[0]
    assert.ok(m.hours>=32&&m.hours<=36,JSON.stringify(m))
    assert.ok(q.schedule[0].every(x=>x.end>=32))
    assert.ok([5,6].filter(i=>q.schedule[i].some(s=>s.id==='0')).length<=1)
    assert.ok(m.ending_consecutive_days<=1)
    return q
  }
  let q=checkBalanced()
  if(guard){
    assert.equal(saved.current.week_config.weekdayMaxSecondArrival,'08:00')
    for(const plan of actual.plans){
      assert.equal(plan.base,104)
      assert.ok(plan.ratio>=82&&plan.ratio<=87)
      assert.deepEqual(plan.schedule[4],[])
      assert.equal(plan.schedule.filter(day=>day.length).length,6)
      const daily=plan.schedule.map((day,i)=>{
        if(day.length<2)return null
        const second=day.map(s=>s.start).sort((a,b)=>a-b)[1],firstOff=Math.min(...day.map(s=>s.end))
        const max=Math.max(...day.map(s=>s.rest_end?Math.max(s.rest_start-s.start,s.end-s.rest_end):s.end-s.start))
        assert.ok(max<=13)
        if(i<4){
          assert.ok(second<=16&&firstOff>=32&&day.every(s=>!s.rest_start||s.rest_start>=19))
          for(let t=16;t<19;t++)assert.ok(plan.days[i].heat[t-plan.days[i].shift_open]>=2)
        }
        return [second/2,firstOff/2,max/2,plan.days[i].hours]
      })
      assert.ok(daily.slice(0,4).every(Boolean))
      console.log(JSON.stringify({hours:plan.hours,ratio:plan.ratio,daily}))
    }
  }else{
  // Switch after generation: the resulting plan must be freshly computed, then persisted.
  let g=generation
  await p.getByRole('button',{name:'优先补全职',exact:true}).click();await waitPlans()
  assert.ok(generation>g);assert.equal(saved.current.week_config.fulltimeBalancePolicy,'catchup_first')
  assert.ok(actual.plans[0].summary[0].hours>q.summary[0].hours)
  g=generation
  await p.getByRole('button',{name:'温和均衡',exact:true}).click();await waitPlans()
  assert.ok(generation>g);q=checkBalanced()
  assert.equal(saved.current.week_config.weekendRelayPolicy,'relay')
  for(const [label,field,value] of [
    ['让利兼职','fulltimeBalancePolicy','share_parttime'],
    ['温和均衡','fulltimeBalancePolicy','balanced'],
    ['单人整天','weekendRelayPolicy','full_day'],
    ['自动','weekendRelayPolicy','auto'],
    ['双休接力','weekendRelayPolicy','relay']
  ]){
    const before=generation
    await p.getByRole('button',{name:label,exact:true}).click();await waitPlans()
    assert.ok(generation>before)
    assert.equal(saved.current.week_config[field],value)
    assert.ok(actual.plans.every(x=>x.passed===8))
  }
  q=checkBalanced()
  }
  // Reload the mocked application's persisted workspace and verify policy restoration.
  await p.reload();await p.locator('.splash').waitFor({state:'detached'})
  await p.locator('aside').getByText('排班计算').click();await waitPlans()
  if(guard)assert.equal(await p.getByLabel('工作日到位上限').getAttribute('data-value'),'08:00')
  assert.equal(await p.getByLabel('工作日离岗底线').getAttribute('data-value'),'16:00')
  assert.equal(await p.getByRole('button',{name:'温和均衡',exact:true}).getAttribute('aria-pressed'),'true')
  assert.equal(await p.getByRole('button',{name:'双休接力',exact:true}).getAttribute('aria-pressed'),'true')
  await p.locator('.tabs button').last().click()
  for(const w of widths)await geometry(w)
  await geometry(1440,1990)
  await p.locator('.resultHead').evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));await p.waitForTimeout(350)
  const summary=await p.locator('.summaries').innerText()
  assert.match(summary,/-10\.4.*→/)
  assert.ok(await p.locator('.summaries').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight),'week Gantt and summary must fit')
  await p.screenshot({path:path.join(dir,guard?'02-fullweek-fixed-gantt.png':'02-balanced-relay-gantt.png'),animations:'disabled'})
  assert.deepEqual(errors,[])
  console.log('layouts + persisted policies',widths,'balanced plan',q.hours,dir)
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
