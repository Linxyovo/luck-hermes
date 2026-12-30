const { app, clipboard, dialog, nativeImage } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const dir = process.env.HERMES_TEMP
if (!dir || !path.basename(dir).startsWith('hermes-inventory-')) throw Error('isolated profile required')
app.setPath('userData', dir)
const inbox = path.join(dir, '..', path.basename(dir) + '-mock')
fs.mkdirSync(inbox)
fs.writeFileSync(
  path.join(dir, 'settings.json'),
  JSON.stringify({ ...require('../config/defaults.json'), scriptDir: path.join(dir, 'mock-work') }),
)
fs.writeFileSync(path.join(dir, 'inventory.json'), JSON.stringify({ inbox, channel: 'codex' }))
fs.writeFileSync(
  path.join(inbox, 'mock.png'),
  nativeImage.createFromPath(path.resolve('assets/icon.ico')).toPNG(),
)
const runner = require('../out/electron/runner')
process.env.HERMES_ATRUST_MOCK = 'online'
runner.probe = async () => false
require('../out/electron/backend').BackendHost.prototype.gsheetsAuthStatus = async () =>
  ({ binary_found: false, authenticated: false })
const runtime = runner.python
runner.python = () => runtime(process.env.TEST_PYTHON || '')
const { InventoryHost } = require('../out/electron/inventory')
let text = ''
clipboard.writeText = (s) => {
  text = s
}
clipboard.readText = () => text
if (clipboard.readText() !== '') throw Error('clipboard mock unavailable')
dialog.showMessageBox = async () => ({ response: 0 })
const call = InventoryHost.prototype.call
InventoryHost.prototype.call = async function (exe, action, ...rest) {
  if (action === 'dispatch') return { step: '模拟派发' }
  if (action === 'baseline' || action === 'verify') {
    const stamp = action === 'baseline' ? '2026-12-23T12:00:00+08:00' : '2026-12-23T12:02:00+08:00'
    return {
      ok: true,
      verified: action === 'verify',
      reason: '模拟快照',
      snapshot_99_rows: 12,
      snapshot_97_rows: 2,
      snapshot_99_updated_at: stamp,
      snapshot_97_updated_at: stamp,
    }
  }
  if (!['stage', 'finish', 'scan', 'locate', 'receipt'].includes(action)) throw Error('unexpected action')
  return call.call(this, exe, action, ...rest)
}
require('../out/electron/main')
