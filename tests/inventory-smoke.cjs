const { _electron } = require('playwright-core')
const path = require('node:path')
const fs = require('node:fs')
const assert = require('node:assert/strict')

async function smoke() {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hermes-inventory-'))
  const pass = require('node:crypto').randomUUID()
  let client
  try {
    client = await _electron.launch({
      args: [path.resolve('tests/inventory-main.cjs'), '--user-data-dir=' + dir],
      env: { ...process.env, HERMES_TEMP: dir },
      timeout: 18000,
    })
    const p = await client.firstWindow()
    p.setDefaultTimeout(14000)
    p.on('pageerror', console.error)

    // Complete Plan A Onboarding into local-first SQLite profile
    await p.getByPlaceholder('例如：星河示范店').fill('星河示范店')
    await p.getByPlaceholder('留空则下次免密直接进入').fill(pass)
    await p.getByText('完成并进入').click()

    await p.locator('aside').getByText('每日盘点').click()
    await p.locator('.ivGapShell').waitFor()
    await p.locator('.leapPanel').waitFor()

    // Confirm legacy manual photo dropbox & cloud inbox UI are fully retired
    assert.equal(await p.getByText('补录效期报损照片').count(), 0)
    assert.equal(await p.getByText('扫描云端投递箱').count(), 0)

    // Confirm 14-day gap banner, date grid, and local SQLite readiness render cleanly
    await p.getByText(/检测到最近漏同步/).waitFor()
    assert.equal(await p.locator('.ivDayTile').count(), 14)
    await p.getByText('纯本地 SQLite 就绪').waitFor()

    // Open and close custom date range dialog
    await p.getByText('自选日期区间', { exact: true }).click()
    await p.locator('.onbDialog').getByText('开始按序补齐').waitFor()
    await p.locator('.onbDialog').getByText('取消', { exact: true }).click()

    console.log('Inventory smoke passed · full-auto SQLite workspace, 14-day gap strip, retired manual dropbox')
  } finally {
    if (client) await client.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
    fs.rmSync(dir + '-mock', { recursive: true, force: true, maxRetries: 4 })
  }
}

smoke().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
