// Private temporary Chrome, offline DNS, intercepted .invalid fixtures only.
const {chromium}=require('playwright-core')
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const exec=require('node:util').promisify(require('node:child_process').execFile)
const base=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'hermes-session-'))
async function mock(){
 const context=await chromium.launchPersistentContext(base,{channel:'chrome',headless:true,
   args:['--remote-debugging-port=0','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
 try {
  const port=Number(fs.readFileSync(path.join(base,'DevToolsActivePort'),'utf8').split('\n')[0])
  assert.ok(port>1024 && port!==9222)
  const calls=[]
  const hosts=['stock.invalid','orders.invalid']
  await context.addCookies(hosts.map(h=>({name:'demo',value:'yes',url:'https://'+h})))
  await context.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url())
    if(!hosts.includes(url.hostname)||req.method()!=='POST')return route.abort()
    calls.push([url.hostname,Date.now()])
    return route.fulfill({json:{success:true,data:await req.headerValue('cookie')==='demo=yes'}})
  })
  const original=context.pages()[0].url()
  const code=[
    'import sys; from engine import leap_inventory_engine as e',
    'for k,h in zip(("unit","order"),("stock.invalid","orders.invalid")):',
    '    e.READ_ENDPOINTS[k]=("https://"+h,"POST","/query")',
    'c=e.LeapReadOnlyClient(sys.argv[1], min_interval=0,timeout=8)',
    'try:',
    '    assert c.query("unit") and c.query("order")',
    'finally: c.close()'
  ].join('\n')
  await exec(process.env.TEST_PYTHON||'python',['-B','-X','utf8','-c',code,'http://127.0.0.1:'+port],{timeout:25000})
  assert.deepEqual(calls.map(x=>x[0]),hosts)
  assert.ok(calls[1][1]-calls[0][1]>=2400)
  assert.deepEqual(context.pages().map(p=>p.url()),[original])
  console.log('Mock browser · no portal tab · two origins · 2.4s · session reused · temporary target closed')
 }finally{await context.close()}
}
mock().catch(e=>{console.error(e.stderr||e);process.exitCode=1}).finally(()=>{
 if(path.basename(base).startsWith('hermes-session-'))fs.rmSync(base,{recursive:true,force:true,maxRetries:3})
})
