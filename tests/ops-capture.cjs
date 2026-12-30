const {chromium}=require('playwright-core')
const {mkdtempSync,readFileSync,rmSync}=require('node:fs')
const {tmpdir}=require('node:os')
const path=require('node:path')
const assert=require('node:assert/strict')
const exec=require('node:util').promisify(require('node:child_process').execFile)
async function mock(){
 const base=mkdtempSync(path.join(tmpdir(),'hermes-local-course-'))
 const profile=path.join(base,'profile')
 const context=await chromium.launchPersistentContext(profile,{channel:'chrome',headless:true,
   args:['--remote-debugging-port=0','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
 try {
  const port=Number(readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0])
  assert.ok(port>1024 && port!==9222)
  const list='<title>瑞幸大学 · 线上课堂</title><li data-date="2026-12-24" data-region="全国"><a href="/detail">模拟运营事务</a></li>'
  const detail='<title>模拟运营事务</title><nav>导航</nav><article style="margin:20px 0 0 60px;width:400px;height:260px;background:#225588">模拟课件</article>'
  await context.route('**/*',route=>{
   const url=new URL(route.request().url())
   if(url.hostname!=='courses.invalid')return route.abort()
   return route.fulfill({contentType:'text/html; charset=utf-8',body:url.pathname==='/detail'?detail:list})
  })
  await context.pages()[0].goto('https://courses.invalid/')
  const {stdout,stderr}=await exec(process.env.TEST_PYTHON||'python',['-I','-B','-X','utf8','engine/ops_weekly_collector.py',
    '--date','20261224','--cdp-url','http://127.0.0.1:'+port,'--work-dir',base],{timeout:40000})
  const out=JSON.parse(stdout)
  const pdf=readFileSync(out.files[0])
  assert.equal(out.pages,1)
  assert.ok(pdf.includes(Buffer.from('/Width 800 /Height 520')),String(pdf.subarray(0,430)))
  assert.equal(JSON.parse(stderr.trim().split('\n').pop()).percent,100)
  console.log('Local classroom · 400×260 → 800×520, JPEG stream and PDF verified')
 }finally{
  await context.close()
  if(path.dirname(base)===tmpdir() && path.basename(base).startsWith('hermes-local-course-'))
    rmSync(base,{recursive:true,force:true,maxRetries:3})
 }
}
mock().catch(e=>{console.error(e); process.exitCode=1})
