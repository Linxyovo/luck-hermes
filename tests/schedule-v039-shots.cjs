// Offline v0.3.9 UI regression: real local solver, fully mocked desktop bridge.
const {chromium}=require('playwright-core')
const {execFileSync}=require('node:child_process')
const {pathToFileURL}=require('node:url')
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
async function main(){
 const dir=process.argv[2]
 assert.ok(dir&&path.isAbsolute(dir)&&!path.resolve(dir).startsWith(path.resolve('.')+path.sep),'use outside output directory')
 fs.mkdirSync(dir,{recursive:true})
 let actual=null, fixtureMode=false
 const browser=await chromium.launch({channel:'chrome',args:['--allow-file-access-from-files','--disable-background-networking']})
 try{
  const p=await browser.newPage({viewport:{width:1440,height:1250},deviceScaleFactor:2})
  p.setDefaultTimeout(20000);const errors=[];p.on('pageerror',e=>errors.push(e.message))
  await p.exposeFunction('compute', (input,edit)=>{
   if(fixtureMode){
    const make=(id,a,b,u=0,v=0)=>({id,start:a,end:b,rest_start:u,rest_end:v})
    const ids=input.staff.map(x=>x.id), days=input.week_config.days
    const schedule=days.map((d,i)=>{
      if(d.mode==='closed')return []
      const a=d.shift_open
      if(i===0)return [make(ids[0],a,a+1),make(ids[1],a,a+2),make(ids[2],a+2,a+6),make(ids[3],a,a+7)]
      if(i===1)return [make(ids[0],a,a+13),make(ids[1],a,a+9,a+3,a+4),make(ids[2],a,a+15,a+5,a+7),make(ids[3],a,a+15,a+3,a+7)]
      return []
    })
    edit={schedule}
   }
   const result=JSON.parse(execFileSync(process.env.TEST_PYTHON||'python.exe',['-B','-I','-X','utf8','engine/schedule_solver.py',...(edit?['--validate']:[])],{input:JSON.stringify({...input,...edit}),encoding:'utf8',windowsHide:true}))
   if(!fixtureMode&&!edit)actual=result
   return result
  })
  await p.addInitScript(()=>{
    let workspace=null
    const Today=window.Date
    window.Date=class extends Today {constructor(...args){super(...(args.length?args:[2026,11,25,10]))}}
    window.hermes={gate:async()=>({user:'Hermes',first:false,unlocked:true}),snapshot:async()=>({run:{status:'idle'},lines:[],settings:{}}),probe:async()=>true,pages:async()=>3,listen:()=>()=>{},listenPull:()=>()=>{},compassLabor:async()=>({ok:false,reason:'模拟'}),leap:async()=>({ok:false,reason:'模拟'}),workspace:async()=>workspace,persist:async v=>{workspace=v},solve:(i,e)=>window.compute(i,e),snapshotPng:async()=> '模拟',copyRoster:async()=>{}}
  })
  await p.goto(pathToFileURL(path.resolve('dist/index.html')).href)
  await p.locator('.splash').waitFor({state:'detached'})
  await p.locator('aside').getByText('排班计算').click()
  const choose=async(name,v)=>{await p.getByLabel(name,{exact:true}).click();await p.locator('.scheduleChoices [data-value="'+v+'"]').click()}
  await choose('周五模式','closed')
  await p.getByText('手动录入基线').click()
  for(const [day,cups] of [['周一',240],['周二',240],['周三',240],['周四',240],['周六',138],['周日',132]]) await p.getByLabel(day+'cups').fill(String(cups))
  await p.getByText('确认基线').click()
  await choose('值班A身份','deputy')
  const bal=p.getByLabel('店长当前结余')
  await bal.fill('-');assert.equal(await bal.inputValue(),'-')
  await bal.fill('-10.');assert.equal(await bal.inputValue(),'-10.')
  await bal.fill('-10.40');await bal.press('Enter');assert.equal(await bal.inputValue(),'-10.4')
  const deputy=p.getByLabel('值班A当前结余')
  await deputy.fill('+12.3');await deputy.press('Enter');assert.equal(await deputy.inputValue(),'12.3')
  assert.equal(await p.getByLabel('本周理论工时').inputValue(),'32')
  const widths=[1024,1180,1280,1440,1600]
  async function geometry(width,height=1000,allLabels=false){
    await p.setViewportSize({width,height});await p.waitForTimeout(350)
    const info=await p.evaluate(()=>{
      const root=document.querySelector('.planner'),errs=[],sizes=[]
      if(root.querySelector('select'))errs.push('native select')
      for(const el of [document.documentElement,document.querySelector('main'),root,...root.querySelectorAll('.panel,.dayCard,.roster,.summaries table,.plans,.track,.bar,.slot,.resultHead')]){
        if(el.clientWidth&&el.scrollWidth>el.clientWidth+1)errs.push('overflow '+el.className)
      }
      for(const el of root.querySelectorAll('.bar > span')){
        const label=el.querySelector('.segmentLabel'),r=el.getBoundingClientRect(),t=label?.getBoundingClientRect()
        if(!label||!label.textContent.trim()||!el.title)errs.push('empty segment')
        else if(t.left<r.left-1.5||t.right>r.right+1.5||t.top<r.top-1.5||t.bottom>r.bottom+1.5)errs.push('segment text overflow '+label.textContent)
        const h=el.title.match(/（([\d.]+)h）/)
        if(h)sizes.push(Number(h[1]))
      }
      return {errs,sizes}
    })
    assert.deepEqual(info.errs,[],JSON.stringify({width,errors:info.errs}))
    if(allLabels)for(const h of [.5,1,2,3.5,6.5])assert.ok(info.sizes.includes(h),'missing label duration '+h+' at '+width)
  }
  for(const width of widths)await geometry(width)
  await p.getByText('生成最优排班方案').click();await p.locator('.plans button').nth(2).waitFor()
  assert.equal(actual.plans.length,3)
  assert.equal(new Set(actual.plans.map(q=>[q.score,q.hours,q.summary[0].hours].join('|'))).size,3)
  assert.ok(actual.plans.every(q=>q.days.every(d=>d.heat.every(n=>n>0))))
  assert.ok(actual.plans.every(q=>q.passed===8),JSON.stringify(actual.plans.map(q=>[q.passed,q.days[0].issues])))
  let choice
  const order=actual.plans.map((q,k)=>({k,end:q.summary[0].ending_balance,h:q.summary[0].hours})).sort((a,b)=>(a.end>=0)-(b.end>=0)||Math.abs(a.h-40)-Math.abs(b.h-40))
  for(const {k} of order){
    let day=actual.plans[k].schedule.findIndex((s,i)=>[0,1,2].includes(i)&&s.length===2&&s.every(x=>x.rest_end-x.rest_start>=4&&x.end-x.rest_end>4))
    if(day>=0){choice={k,day};break}
  }
  assert.ok(choice,'no generated regular-day staggered pair')
  await p.locator('.plans button').nth(choice.k).click()
  await p.locator('.tabs button').nth(choice.day).click()
  if(await p.locator('.roster.collapsed').count())await p.locator('.roster .bare').first().click()
  for(const w of widths)await geometry(w)
  await geometry(1440,1250)
  await p.locator('.roster').evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));await p.waitForTimeout(300)
  assert.ok(await p.locator('.summaries').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight))
  assert.match(await p.locator('.summaries').innerText(),/-10\.4.*→/)
  await p.screenshot({path:path.join(dir,'01-decimal-balance-roster.png'),animations:'disabled'})
  await geometry(1440,1050)
  await p.locator('.resultHead').evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));await p.waitForTimeout(300)
  assert.ok(await p.locator('.staggerNote').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight))
  await p.screenshot({path:path.join(dir,'02-staggered-solver-clean.png'),animations:'disabled'})
  // Deliberately non-operational fixture: only exercise renderer with every small span.
  fixtureMode=true
  await p.getByText('生成最优排班方案').click()
  await p.waitForTimeout(700)
  await p.locator('.tabs button').last().click()
  for(const w of widths)await geometry(w,1000,true)
  assert.deepEqual(errors,[])
  console.log('v039 layouts + labels 0.5/1/2/3.5/6.5h checked',widths,'plan metrics',actual.plans.map(q=>[q.hours,q.summary[0].hours,q.summary[0].ending_balance,q.score]),dir)
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
