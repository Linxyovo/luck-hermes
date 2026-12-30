const { chromium } = require('playwright-core')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const dir = path.resolve(process.argv[2] || '.tmp/inventory-preview')
async function audit(page) {
  const errors = await page.evaluate(() => {
    const issues = []
    const main = document.querySelector('main')
    if (main.scrollWidth > main.clientWidth + 1) issues.push('horizontal scroll')
    if (main.querySelector('select')) issues.push('select')
    for (const box of main.querySelectorAll('.ivWork,.ivWork *')) {
      if (box.scrollWidth > box.clientWidth + 1 && !box.matches('.ivCaption b'))
        issues.push('overflow ' + box.className)
      const sibling = [...box.children].filter(
        (e) => e.clientWidth && getComputedStyle(e).position !== 'absolute' && e.tagName !== 'svg',
      )
      sibling.forEach((a, i) =>
        sibling.slice(i + 1).forEach((b) => {
          const x = a.getBoundingClientRect(),
            y = b.getBoundingClientRect()
          if (
            Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 &&
            Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1
          )
            issues.push('overlap ' + box.className)
        }),
      )
    }
    return issues
  })
  assert.deepEqual(errors, [])
}
async function main() {
  fs.mkdirSync(dir, { recursive: true })
  const b = await chromium.launch({ channel: 'chrome', args: ['--allow-file-access-from-files'] })
  try {
    const p = await b.newPage({ viewport: { width: 1520, height: 1060 }, deviceScaleFactor: 2 })
    p.setDefaultTimeout(6500)
    await p.addInitScript(() => {
      window.hermes = {
        gate: async () => ({ user: 'Hermes', unlocked: true }),
        snapshot: async () => ({ run: { status: 'idle' }, lines: [], settings: {} }),
        probe: async () => true,
        listen: () => () => {},
      }
      const now = Date.now()
      const logs = (text, i) => ({
        level: i === 2 || i === 4 ? 'ok' : 'info',
        text,
        time: now - 18000 + i * 3100,
      })
      const names = [
        '闭店盘点_原料区_模拟.png',
        '闭店盘点_冷藏区_模拟.jpg',
        '当日报损_模拟明细.webp',
        '盘点记录_补充页_仅供界面展示_不含真实门店数据.png',
      ]
      const mock = {
        prefs: { inbox: '', channel: 'antigravity' },
        folder: { exists: true, path: 'G:\\My Drive\\Mock' },
        date: '2026-12-23',
        mode: 'inventory',
        remove: true,
        queue: names.map((name, id) => ({
          name,
          id: String(id),
          bytes: [2194500, 2350010, 1280400, 1127600][id],
          cloud: id < 2,
        })),
        state: {
          phase: 'idle',
          step: '等待启动',
          percent: 0,
          logs: [
            '已连接 Drive 模拟投递箱',
            '投递箱 · 新增 2 张，重复 0 张',
            '本机 · 新增 2 张，重复 0 张',
          ].map(logs),
        },
      }
      const base = {
        ok: true,
        snapshot_99_updated_at: '2026-12-23T18:20:14',
        snapshot_97_updated_at: '2026-12-23T18:20:28',
        snapshot_99_rows: 128,
        snapshot_97_rows: 4,
      }
      window.inventory = {
        listen: () => () => {},
        send: async (cmd, value) => {
          if (cmd === 'options') Object.assign(mock, value)
          if (cmd === 'configure') mock.prefs = value
          if (cmd === 'start')
            mock.state = {
              phase: 'waiting',
              percent: 75,
              run: 'f1c290de',
              began: now - 18000,
              base,
              latest: { ...base, snapshot_99_updated_at: '2026-12-23T19:12:38' },
              canCopy: true,
              step: '等待云端 99 / 97 快照刷新',
              logs: [
                '锁定云端 99 / 97 基线',
                '暂存图片并生成规则指令',
                '已生成 dispatch_prompt.md · 4 张',
                '唤醒执行通道 · Codex 顶班',
                '指令已复制，请在目标工作区粘贴发送',
                '等待 99 / 97 均刷新',
              ].map(logs),
            }
          return structuredClone(mock)
        },
        thumb: async (id) => {
          const c = document.createElement('canvas')
          c.width = 760
          c.height = 346
          const g = c.getContext('2d'),
            i = Number(id)
          const accent = ['#1e587d', '#166258', '#97583b', '#424d85'][i]
          g.fillStyle = ['#94aab9', '#98b0ae', '#bea790', '#989eb3'][i]
          g.fillRect(0, 0, 760, 346)
          g.translate(380, 180)
          g.rotate([-0.09, 0.045, -0.035, 0.095][i])
          g.shadowColor = '#25344588'
          g.shadowBlur = 25
          g.fillStyle = '#eff3f5'
          g.fillRect(-303, -154, 606, 540)
          g.shadowBlur = 0
          g.fillStyle = accent
          g.fillRect(-303, -154, 606, 12)
          g.font = 'bold 28px sans-serif'
          g.fillText(
            ['原料区 · 模拟盘点', '冷藏区 · 模拟盘点', '报损单 · 样张', '盘点补充 · 样张'][i],
            -258,
            -83,
          )
          g.font = 'bold 19px monospace'
          g.fillText('DEMO / 0' + (i + 1), 125, -85)
          for (let j = 0; j < 6; j++) {
            const y = j * 44 - 56
            g.fillStyle = j === 0 ? accent : j % 2 ? '#e4eaed' : '#f8f9fa'
            g.fillRect(-263, y, 526, 44)
            g.font = '19px sans-serif'
            g.fillStyle = j === 0 ? 'white' : '#354259'
            const values =
              j === 0
                ? ['序号', '模拟项目', '单位', '备注']
                : ['0' + j, '样品 ' + String.fromCharCode(65 + i * 4 + j), '—', '✓']
            values.forEach((s, k) => g.fillText(s, [-245, -145, 75, 188][k], y + 29))
          }
          return c.toDataURL()
        },
      }
    })
    await p.goto(pathToFileURL(path.resolve('dist/index.html')).href)
    await p.locator('aside').getByText('每日盘点').click()
    await p.locator('.ivPreview img').nth(3).waitFor()
    await p.getByText('订货单记录', { exact: true }).click()
    await p.getByText('早班到货核销', { exact: true }).click()
    await p.getByText('闭店盘点 + 报损', { exact: true }).click()
    for (const name of ['01-inventory-queue', '02-inventory-running']) {
      if (name.startsWith('02')) {
        await p.getByText('Codex 顶班', { exact: true }).click()
        await p.getByText('启动入库流水线').click()
        await p.getByText('75%', { exact: true }).waitFor()
      }
      for (const width of [1140, 1280, 1366, 1440, 1520]) {
        await p.setViewportSize({ width, height: 880 })
        await audit(p)
      }
      const height = await p
        .locator('.ivWork')
        .evaluate((e) => Math.ceil(e.getBoundingClientRect().bottom) + 32)
      await p.setViewportSize({ width: 1520, height })
      await p.locator('main').evaluate((e) => (e.scrollTop = 0))
      await p.waitForTimeout(420)
      await audit(p)
      await p.screenshot({ path: path.join(dir, name + '.png') })
      console.log(name, 3040, height * 2, 'layout passed')
    }
  } finally {
    await b.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
