// Preview only. Use installed Chrome, a disposable profile and synthetic IPC responses.
const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

async function preview() {
  const dir = path.resolve(__dirname, '../../preview_luck_hermes_v01')
  fs.mkdirSync(dir, { recursive: true })
  const browser = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] })
  try {
    const p = await browser.newPage({ viewport: { width: 1480, height: 930 }, deviceScaleFactor: 2 })
    await p.addInitScript(() => {
      const gate = { first: false, user: 'Hermes', unlocked: false }
      const at = Date.now() - 85000
      const lines = [
        ['info', '正在检查业务脚本、Python 与 Chrome 调试会话…'],
        ['ok', '业务脚本  ·  通过'],
        ['ok', 'Python 3  ·  通过'],
        ['ok', 'Chrome 9222  ·  通过'],
        ['info', 'python -u run_daily_loss_stopsale.py'],
        ['out', '[1/2] 打开运营-停售看板...'],
        ['out', '[2/2] 打开运营-物料看板并核验昨日出账...'],
        ['out', '=== 执行云端台账幂等同步与 99_看板快照刷新 ==='],
        ['ok', '同步完成  ·  exit 0'],
      ].map(([kind, text], i) => ({ kind, text, at: at + [0, 1, 1, 1, 1, 3, 26, 55, 68][i] * 1000 }))
      window.hermes = {
        gate: async () => gate,
        login: async () => ({ ...gate, unlocked: true }),
        probe: async () => true,
        snapshot: async () => ({ run: { status: 'success', at, checks: [] }, lines, settings: {} }),
        listen: () => () => {},
      }
    })
    await p.goto(pathToFileURL(path.resolve('dist/index.html')).href)
    await p.locator('.splash').waitFor({ state: 'detached' })
    await p.getByText('欢迎回来').waitFor()
    await p.screenshot({ path: path.join(dir, '01-login.png') })
    await p.locator('input[type=password]').fill(require('node:crypto').randomUUID())
    await p.getByText('登录控制台').click()
    await p.getByRole('button', { name: '损耗与停售', exact: true }).click()
    await p.locator('.line').last().waitFor()
    await p.screenshot({ path: path.join(dir, '02-loss-sync.png') })
    for (const [width, height] of [
      [1480, 930],
      [1140, 700],
    ]) {
      await p.setViewportSize({ width, height })
      console.log(
        await p.evaluate(() =>
          ['header', 'main', '.hero', '.metrics', '.toolbar'].map((selector) => {
            const el = document.querySelector(selector)
            return [selector, el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]
          }),
        ),
      )
    }
  } finally {
    await browser.close()
  }
}
preview().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
