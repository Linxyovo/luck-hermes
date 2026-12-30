const { _electron } = require('playwright-core')
const path = require('node:path')
const fs = require('node:fs')
const assert = require('node:assert/strict')

async function smoke() {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hermes-smoke-'))
  const pass = require('node:crypto').randomUUID()
  let client
  try {
    client = await _electron.launch({
      args: [path.resolve(__dirname, 'smoke-main.cjs'), '--user-data-dir=' + dir],
      env: { ...process.env, HERMES_TEMP: dir },
      timeout: 16000,
    })
    const p = await client.firstWindow({ timeout: 12000 })
    p.setDefaultTimeout(7000)
    p.on('pageerror', (e) => console.error(e))
    await p.getByText('创建门店').waitFor()
    await p.getByPlaceholder('例如：星河示范店').fill('星河示范店')
    await p.getByPlaceholder('留空则下次免密直接进入').fill(pass)
    await p.getByText('完成并进入').click()
    await p.locator('.ovWrap').waitFor()
    await p.locator('.crownPlate').waitFor()
    assert.ok(fs.existsSync(path.join(dir, 'auth.json')))
    assert.ok(fs.existsSync(path.join(dir, 'profiles', 'default', 'store.db')))
    await p.getByText('去核对', { exact: true }).click()
    await p.getByText('同步昨日', { exact: true }).waitFor()
    await p.locator('aside').getByText('排班计算').click()
    await p.getByText('从外部数据源拉取本周基线').click()
    await p.locator('.baseline').getByText('模拟离线，请手填').waitFor()
    const pick = async (trigger, value) => {
      await trigger.click()
      const opts = p.locator('.scheduleChoices [role=option]')
      await (typeof value === 'object' ? opts.nth(value.index) : p.locator('.scheduleChoices [data-value="'+value+'"]')).click()
    }
    assert.equal(await p.locator('.planner select').count(), 0)
    await pick(p.locator('.manager').nth(1),'manager')
    assert.equal(await p.locator('.manager[data-value=manager]').count(), 1)
    await pick(p.locator('.manager').first(),'manager')
    await pick(p.getByLabel('店长上周连班'), '6')
    assert.ok(await p.getByText('满6必休').isDisabled())
    await p
      .locator('.conflict')
      .getByText(/R7.*R8/)
      .waitFor()
    assert.ok(await p.getByText('生成最优排班方案').isDisabled())
    await p.locator('.dayCard .launchToggle').click()
    assert.ok(await p.getByText('生成最优排班方案').isEnabled())
    await p.locator('.templateRow .launchToggle').click()
    await pick(p.getByLabel('周一模式'), 'closed')
    assert.ok(await p.locator('.dayCard .launchToggle').isDisabled())
    await pick(p.getByLabel('周一模式'), 'regular')
    await pick(p.getByLabel('店长上周连班'), '0')
    await p.getByText('门店营业模板', { exact: true }).click()
    await p.getByText('新增时段').click()
    await p.getByLabel('时段名称').last().fill('模拟长营业')
    await p.getByText('保存模板').click()
    await p.getByText('4 套时段 · 开闭±30m').waitFor()
    await pick(p.getByLabel('周五模式'), 'closed')
    await p.getByText('0h / 0杯').waitFor()
    await pick(p.getByLabel('周五模式'), 'regular')
    await p.getByLabel('周一调时').click()
    await pick(p.getByLabel('营业开始'), '15')
    await pick(p.getByLabel('营业结束'), '36')
    await p.getByText('按营业时长比例折算当日预估工时', { exact: false }).click()
    await p.getByText('应用调时').click()
    assert.equal(await p.locator('.pair input').first().inputValue(), '18.5')
    await p.getByText('恢复常规时段').click()
    await pick(p.getByLabel('节假日预设'), 'short')
    await p.getByText('102.5 h', { exact: true }).waitFor()
    assert.equal(await p.getByLabel('本周理论工时').inputValue(),'32')
    await p.getByText('省工时 -h').click()
    await p.getByLabel('省工时下限').waitFor()
    await p.getByText('使用率 %').click()
    await p.getByText('从经营看板拉取本月已结算工时').click()
    await p.locator('.mtdPanel .pullBar.done').waitFor()
    await p.getByText('生成最优排班方案').click()
    await p.locator('.plans button').nth(2).waitFor()
    await p.getByText('存为本周定稿').click()
    await p.getByText('保存定稿').click()
    await p.getByText('定稿与模板库').click()
    await p.getByText('已存周定稿').waitFor()
    await p.getByLabel('关闭').click()
    await p.locator('.tabs button').nth(6).click()
    assert.equal(await p.locator('.heat span').count(), 23)
    assert.equal(await p.locator('.heat .h0').count(), 0)
    await p.locator('.bar').first().click()
    assert.ok(await p.getByText('添加中休').isDisabled())
    await p.getByText('撤销预设').click()
    await p.locator('.avail').nth(15).click()
    await p.getByText('生成最优排班方案').click()
    await p.locator('.plans button').nth(2).waitFor()
    const saved = () =>
      p.evaluate(async () => JSON.stringify((await window.hermes.workspace()).current.plans))
    const before = await saved()
    assert.equal(await p.locator('.checks span').count(), 9)
    assert.ok(
      JSON.parse(before).every(
        (plan) => plan.endings.length === 4 && plan.endings.every((r) => r.ending_consecutive_days <= 6),
      ),
    )
    await p.getByText('手动录入基线').click()
    await p.getByLabel('周一hours').fill('21.5')
    await p.getByText('确认基线').click()
    await p.getByText('仅校准工时 · 保留当前班表微调').click()
    await p.getByText('正式 +1.5h').waitFor()
    assert.equal(await saved(), before)
    await p.getByText('手动录入基线').click()
    await p.getByLabel('周一hours').fill('20')
    await p.getByText('确认基线').click()
    await p.getByText('覆盖并重新求解').click()
    await p.locator('.weekModal').waitFor({ state: 'detached' })
    await p.locator('.tabs button').nth(3).click()
    await p.locator('.bar').first().click()
    const controls = p.locator('.adjust .choice')
    const end = Number(await controls.nth(3).getAttribute('data-value'))
    await pick(controls.nth(2), String(end - 7))
    await p.getByText(/中休 3.5h/).waitFor()
    await p.locator('aside').getByText('总控台').click()
    await p.locator('aside').getByText('排班计算').click()
    await p.locator('.plans button').nth(2).waitFor()
    assert.equal(await p.locator('.avail.off').count(), 1)
    await p.getByText('4 套时段 · 开闭±30m').waitFor()
    await p.locator('.tabs button').nth(3).click()
    await p.getByText(/中休 3.5h/).waitFor()
    await p.locator('.roster .bare').first().click()
    await p.locator('.tabs button').first().click()
    await p.locator('.track').filter({ hasText: '店长' }).locator('.bar').click()
    await pick(p.getByLabel('替班伙伴'), { index: 1 })
    await p.locator('.checks .bad').filter({ hasText: 'R8 上新值守' }).waitFor()
    assert.ok(await p.getByText('一键复制排班文本').isDisabled())
    await p.getByText('系统设置').click()
    await p.getByText('保存设置').click()
    await p.getByText('设置已保存').waitFor()
    await p.locator('aside').getByText('运营与配方').click()
    await p.getByText('采集本期 / 日历导出', { exact: true }).click()
    await p.getByText(/Calendar · 需独立授权/).waitFor()
    await p.getByLabel('主脑返回文本').fill(JSON.stringify([
      { date:'2026-12-24', time:'10:00', title:'【事务截止】模拟清单' },
      { date:'2026-12-24', time:'11:00', title:'【事务截止】线上考试' },
    ]))
    await p.getByText('解析并红线质检').click()
    await p.getByText('红线拦截已自动排除').waitFor()
    assert.equal(await p.locator('.ops select').count(),0)
    await p.getByText('导出通用 .ics 日历文件').click()
    await p.getByText(/已导出 · .*\.ics/).waitFor()
    const folder = path.join(dir, 'ops_weekly')
    const calendar = fs.readFileSync(path.join(folder,fs.readdirSync(folder)[0]),'utf8')
    assert.ok(calendar.includes('模拟清单') && !calendar.includes('线上考试'))
    await p.getByRole('tab', { name: '在售配方与效期' }).click()
    await p.getByText('新增配方', { exact: true }).waitFor()
    await p.getByText('锁屏').click()
    await p.getByText('纯本地就绪').waitFor()
    assert.ok(await p.evaluate(() => window.hermes.opsCalendarStatus().then(() => false, () => true)))
    assert.ok(
      await p.evaluate(() =>
        window.hermes.workspace().then(
          () => false,
          () => true,
        ),
      ),
    )
    assert.ok(
      await p.evaluate(async () =>
        window.hermes.snapshot().then(
          () => false,
          () => true,
        ),
      ),
    )
    await p.getByPlaceholder('输入本机解锁口令').fill(pass)
    await p.getByText('解锁', { exact: true }).click()
    await p.locator('.ovWrap').waitFor()
    await client.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize())
    const state = () =>
      client.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0]
        return { visible: win.isVisible(), minimized: win.isMinimized() }
      })
    for (let i = 0; i < 20 && (await state()).visible; i++) await new Promise((r) => setTimeout(r, 100))
    console.log('Minimized window:', await state())
    assert.equal((await state()).visible, false)
    await client.evaluate(({ app }) => {
      app.emit('second-instance')
    })
    assert.ok((await state()).visible)
    console.log('Electron smoke passed')
  } finally {
    if (client) await client.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}
smoke().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
