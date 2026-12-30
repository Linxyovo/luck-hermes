const { app } = require('electron')
app.setPath('userData', process.env.HERMES_TEMP)
const path = require('node:path')
const dir = process.env.HERMES_TEMP
if (!dir || !path.basename(dir).startsWith('hermes-smoke-')) throw Error('isolated profile required')
require('node:fs').writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
  ...require('../config/defaults.json'), scriptDir: path.join(dir, 'mock-work'),
}))
delete process.env.HERMES_CALENDAR_OAUTH
delete process.env.HERMES_DRIVE_ROOT
process.env.HERMES_ATRUST_MOCK = 'online'
require('../out/electron/backend').BackendHost.prototype.gsheetsAuthStatus = async () =>
  ({ binary_found: false, authenticated: false })
const runner = require('../out/electron/runner')
runner.probe = async () => false
runner.pageCount = async () => null
const originalPython = runner.python
runner.python = () => originalPython(process.env.TEST_PYTHON || '')
const engine = require('../out/electron/schedule')
const calculate = engine.engine
engine.engine = (root, exe, task, data, week, targetWeek, month, onProgress) => {
  if (task === 'leap') {
    if (onProgress) onProgress({ source: 'leap', percent: 15, step: '连接 Chrome 9222' })
    return { ok: false, reason: '模拟离线，请手填' }
  }
  if (task === 'compass') {
    if (onProgress) onProgress({ source: 'compass', percent: 100, step: '模拟指南针完成' })
    return {
      ok: true,
      month: month || '2026-12',
      month_start: (month || '2026-12') + '-01',
      settled_until: (month || '2026-12') + '-22',
      attendance_hours: 380,
      exempt_hours: 0,
      net_hours: 380,
      auto_hours: 400,
      settled_diff: -20,
      achievement_pct: 105.26,
      area_rank_visible: false,
      area_permission_note: '店长账号受行级权限隔离，仅可见本店数据',
    }
  }
  return calculate(root, exe, task, data, week, targetWeek, month, onProgress)
}
runner.launchChrome = runner.Runner.prototype.start = () => {
  throw Error('Disabled in smoke test')
}
require('../out/electron/main')
