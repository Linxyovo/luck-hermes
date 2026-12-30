import { useEffect, useState } from 'react'
import { CircleCheck, CircleX, FolderOpen, MonitorSmartphone, Save, Upload } from 'lucide-react'
import type { MiniConfig, MiniConfigStatus } from '../../shared/miniConsole'
import { api, message } from '../api'
import type { Notify } from '../chrome'

export function MiniConsoleSettings({ notify }: { notify: Notify }) {
  const [status, setStatus] = useState<MiniConfigStatus>()
  const [draft, setDraft] = useState<MiniConfig>({ keysDir: '', xlsxPath: '', opsConfigPath: '' })
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    if (!api.mini?.getConfig) return
    void api.mini
      .getConfig()
      .then((res) => {
        setStatus(res)
        setDraft(res.config)
      })
      .catch((e) => notify(message(e), true))
  }, [])

  const dirty =
    !!status &&
    (status.config.keysDir !== draft.keysDir ||
      status.config.xlsxPath !== draft.xlsxPath ||
      status.config.opsConfigPath !== draft.opsConfigPath)

  async function pick(kind: 'keysDir' | 'xlsx') {
    if (!api.mini?.pickPath) return
    try {
      const picked = await api.mini.pickPath(kind)
      if (!picked) return
      setDraft((prev) => ({
        ...prev,
        ...(kind === 'keysDir' ? { keysDir: picked } : { xlsxPath: picked }),
      }))
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function save() {
    if (!api.mini?.saveConfig) return
    setSaving(true)
    try {
      const next = await api.mini.saveConfig(draft)
      setStatus(next)
      setDraft(next.config)
      notify('单屏机控制台配置已保存')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setSaving(false)
    }
  }

  async function importOps() {
    if (!api.mini?.pickPath || !api.mini?.importOpsConfig) return
    setImporting(true)
    try {
      const picked = await api.mini.pickPath('opsImport')
      if (!picked) return
      await api.mini.importOpsConfig(picked)
      const next = await api.mini.getConfig()
      setStatus(next)
      setDraft(next.config)
      notify('已导入运营配置至本机 userData')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setImporting(false)
    }
  }

  return (
    <section className="card settingsCard miniSettingsCard">
      <div className="settingsCardHead">
        <h2>
          <MonitorSmartphone />
          单屏机控制台配置
        </h2>
        <div className="storeProfileBar">
          {dirty && <span className="miniDirtyTag">未保存</span>}
          <button
            type="button"
            className="primary"
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            <Save />
            {saving ? '保存中…' : '保存单屏机配置'}
          </button>
        </div>
      </div>

      <div className="fields">
        <label>
          密钥目录（含 oss-keys.txt 与 fc-config.txt）
          <div className="miniPathRow">
            <input
              value={draft.keysDir}
              placeholder="留空不启用，选择本机外部密钥目录"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setDraft({ ...draft, keysDir: e.target.value })}
            />
            <button type="button" onClick={() => void pick('keysDir')}>
              <FolderOpen />
              选择目录
            </button>
          </div>
        </label>

        <label>
          在售配方表 (.xlsx · 只读来源)
          <div className="miniPathRow">
            <input
              value={draft.xlsxPath}
              placeholder="选择 03_当前在售速查表 所在的 .xlsx 文件"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setDraft({ ...draft, xlsxPath: e.target.value })}
            />
            <button type="button" onClick={() => void pick('xlsx')}>
              <FolderOpen />
              选择文件
            </button>
          </div>
        </label>
      </div>

      <div className="miniSettingsFoot">
        <div className="miniStatusPills">
          <span className={status?.ossKeysPresent ? 'ok' : 'wait'}>
            {status?.ossKeysPresent ? <CircleCheck /> : <CircleX />}
            oss-keys.txt {status?.ossKeysPresent ? '已就绪' : '未就绪'}
          </span>
          <span className={status?.fcConfigPresent ? 'ok' : 'wait'}>
            {status?.fcConfigPresent ? <CircleCheck /> : <CircleX />}
            fc-config.txt {status?.fcConfigPresent ? '已就绪' : '未就绪'}
          </span>
          <span className={status?.xlsxReady ? 'ok' : 'wait'}>
            {status?.xlsxReady ? <CircleCheck /> : <CircleX />}
            配方表 {status?.xlsxReady ? status.xlsxFileName : '未配置'}
          </span>
        </div>
        <button type="button" disabled={importing} onClick={() => void importOps()}>
          <Upload />
          {importing ? '导入中…' : '导入已有 store_ops_config.json'}
        </button>
      </div>
    </section>
  )
}
