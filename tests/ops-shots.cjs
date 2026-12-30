const { chromium } = require('playwright-core')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const fs = require('node:fs')
const {execFileSync} = require('node:child_process')
const assert = require('node:assert/strict')
const output = path.resolve(__dirname, '../../preview_luck_hermes_v033')
const sheet = [
  '| 日期 | 时间 | 标题 | 动作备注 |',
  '|---|---|---|---|',
  '| 2026-12-24 | 15:00 | 【上新筹备】冬季风味系列 | 清点物料与陈列 |',
  '| 2026-12-25 | 17:30 | 【明日上新】果香轻乳茶[日期变更] | 复核首日备货 |',
  '| 2026-12-26 | 10:00 | 【下市清库】限定杯套 | 盘清余量 |',
  '| 2026-12-27 | 14:00 | 【事务截止】门店线上考试 | 完成线上考试 |',
  '| 2026-12-28 | 18:00 | 【事务截止】物料回收确认 | 核对回收清单 |',
].join('\n')

async function inspect(page,scope) {
  const errors=await page.evaluate(scope=>{
    const errors=[]
    for (const el of document.querySelectorAll('html,body,main,header,aside,'+scope+','+scope+' *')) {
      if(!el.clientWidth || el instanceof SVGElement)continue
      if(el.scrollWidth>el.clientWidth+2 || (el.scrollHeight>el.clientHeight+2 &&
          !el.matches('main,.opPaste textarea') && getComputedStyle(el).overflowY!=='auto'))
        errors.push([el.tagName,el.className,el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight])
    }
    if(document.querySelectorAll('select').length)errors.push('select')
    return errors
  },scope)
  assert.deepEqual(errors,[],JSON.stringify([page.viewportSize(),scope,errors]))
}

async function main() {
  const browser=await chromium.launch({channel:'chrome',args:['--allow-file-access-from-files','--disable-background-networking']})
  try{
    fs.mkdirSync(output,{recursive:true})
    const p=await browser.newPage({deviceScaleFactor:2,viewport:{width:1440,height:1110}})
    p.setDefaultTimeout(6000)
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    await p.route(/^https?:/,r=>r.abort())
    await p.exposeFunction('parseMock',text=>JSON.parse(execFileSync(process.env.TEST_PYTHON||'python',
      ['-I','-B','-X','utf8','engine/ops_calendar_engine.py','--action','parse'],{input:text,encoding:'utf8'})))
    await p.addInitScript(settings=>{
      window.inventory={listen:()=>()=>{},send:async()=>({
        state:{phase:'idle',logs:[],percent:0},folder:{exists:false,path:''},prefs:{inbox:'',channel:'codex'},
        queue:[],mode:'inventory',remove:true,date:'2026-12-23',
      })}
      window.hermes={
        gate:async()=>({unlocked:true,user:'Hermes'}),listen:()=>()=>{},probe:async()=>true,
        snapshot:async()=>({settings,run:{status:'idle'},lines:[]}),
        listenOps:()=>()=>{},opsWeeklyCollect:async()=>({
          pages:86,bytes:31800000,archived:true,folder:'Demo',
          files:[1,2].map(i=>'D:\\Demo\\ops_weekly\\20261224_运营事务\\20261224_运营事务高清合集_part'+i+'.pdf'),
          pending_extra_docs:['冬季风味 · 新品手册','果香轻乳茶 · 配方','暖饮 · 操作指引','轻食 · 上新物料'].map((title,i)=>({title,id:String(i)})),
        }),
        opsCalendarStatus:async()=>({status:'ready'}),opsCalendarParse:window.parseMock,
        gsheetsAuthLoginCancel:async()=>({cancelled:false}),
        listenLeapProgress:fn=>{window.progress=fn; return ()=>{}},
        leapInventoryRun:async()=>{
          window.progress({percent:100,step:'模拟采集结束'})
          return {mode:'dry-run',date:'2026-12-23',error:'LEAP 会话已过期，请在专用 Chrome 登录后重试',counts:{},pending_new_skus:[]}
        },
        save:async value=>value,
        listenGsheetsAuth:()=>()=>{},gsheetsAuthStatus:async()=>({binary_found:true,authenticated:false}),
      }
    },{...require('../config/defaults.json'),scriptDir:'D:\\Demo',overview:'',loss:'',orders:'',
      dataWorkDir:'D:\\Demo',storeName:'示范门店',storeRegionKeywords:'示范区'})
    await p.goto(pathToFileURL(path.resolve('dist/index.html')).href)
    const nav=text=>p.locator('aside').getByText(text,{exact:true}).click()
    const button=text=>p.getByRole('button',{name:text,exact:true})
    await nav('周四运营')
    await p.getByLabel('目标周四').fill('2026-12-24')
    await p.getByRole('switch').click()
    await button('开始无损采集').click()
    await p.getByText('按需补采',{exact:false}).waitFor()
    await p.getByLabel('主脑返回文本').fill(sheet)
    await button('解析并红线质检').click()
    await p.locator('.opBlocked').waitFor()
    const sync=button('确认防重写入 Google 日历')
    assert.equal(await p.locator('.opTable :checked').count(),4)
    assert.equal(await p.locator('.opBlocked :disabled[type=checkbox]').count(),1)
    const widths=[1024,1180,1280,1600,1440]
    const shot=name=>p.screenshot({path:path.join(output,name+'.png'),animations:'disabled'})
    for(const width of widths){
      await p.setViewportSize({width,height:1110})
      await inspect(p,'.ops')
      if(width===1440)await shot('01-ops-weekly-main')
      await sync.click()
      await p.getByRole('dialog').waitFor()
      await inspect(p,'.ops')
      if(width===1440)await shot('02-ops-calendar-confirm')
      await button('返回审核').click()
    }
    await p.getByLabel('标题0',{exact:true}).fill('【事务截止】线上学习')
    assert.ok(await sync.isDisabled())
    await button('重新质检修改项').click()
    await p.waitForFunction(()=>document.querySelectorAll('.opBlocked').length===2)
    const chip = p.locator('.opExtras button').first()
    await chip.click()
    await button('补采已选 1 份并重建合集').waitFor()
    assert.equal(await chip.getAttribute('aria-pressed'),'true')
    await button('补采已选 1 份并重建合集').click()
    await button('开始无损采集').waitFor()
    assert.equal(await chip.getAttribute('aria-pressed'),'false')
    await nav('系统设置')
    await p.locator('.opsProfile').waitFor()
    const inputs=p.locator('.profileFields input')
    for(let i=0;i<3;i++){
      const field=inputs.nth(i)
      await field.fill('https://docs.google.com/spreadsheets/d/demo_'+i+'/edit#gid=1')
      assert.equal(await field.inputValue(),'demo_'+i)
    }
    await inputs.first().fill('https://script.google.com/macros/s/demo/exec')
    await p.getByText('这是看板网页链接，请粘贴 docs.google.com 表格链接或纯 ID').waitFor()
    assert.ok(await button('保存设置').isDisabled())
    await inputs.first().fill('demo_0')
    for(const width of widths){
      await p.setViewportSize({width,height:1110})
      await p.locator('main').evaluate(el=>el.scrollTop=el.scrollHeight)
      await p.waitForFunction(()=>document.querySelector('main').scrollTop>0)
      const rect=await button('保存设置').boundingBox()
      assert.ok(rect.y>0 && rect.y<220)
      await inspect(p,'.settingsSticky')
      if(width===1440)await shot('05-settings-sticky')
      await p.locator('main').evaluate(el=>el.scrollTop=0)
      await inspect(p,'.profileCard')
      if(width===1440)await shot('03-settings-ops-profile')
    }
    await button('保存设置').click()
    await p.getByText('有未保存改动').waitFor({state:'hidden'})
    await nav('每日盘点')
    await button('干跑对账预览').click()
    await p.locator('.leapProgressCard.failed').waitFor()
    await p.waitForFunction(()=>!document.querySelector('.toast'))
    assert.equal(await p.locator('.leapAllMatched,.leapCountCard').count(),0)
    assert.equal(await p.locator('.leapRail').getAttribute('aria-valuenow'),'0')
    for(const width of widths){
      await p.setViewportSize({width,height:1110})
      await inspect(p,'.leapPanel')
      if(width===1440)await shot('04-leap-interrupted')
    }
    assert.deepEqual(errors,[])
    console.log('OK · 5 frames · 5 widths · no overflow, clipping or select')
  } finally {await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
