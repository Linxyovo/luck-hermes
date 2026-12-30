import { useState } from 'react'
import { BookmarkPlus, Check, FolderKanban, Layers, Pencil, Trash2, Upload } from 'lucide-react'
import type { SavedFinal, WeekTemplate, Workspace } from '../shared/schedule'
import { Popup } from './WeekEditor'

export function SaveFinalModal({
  week,
  existing,
  close,
  save,
}: {
  week: string
  existing?: SavedFinal
  close: () => void
  save: (name: string, mode: 'overwrite' | 'copy') => void
}) {
  const [name, setName] = useState(existing?.name ?? week + ' 周定稿')
  return (
    <Popup title="存为本周定稿" close={close}>
      <div className="libForm">
        <label>
          定稿名称
          <input
            autoFocus
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={week + ' 周定稿'}
          />
        </label>
        {existing && (
          <small className="libHint">
            已存在 {week} 定稿「{existing.name}」，可覆盖更新或另存为新定稿。
          </small>
        )}
      </div>
      <div className="modalActions">
        <button onClick={close}>取消</button>
        {existing && (
          <button onClick={() => save(name, 'copy')}>另存为新定稿</button>
        )}
        <button className="primary" onClick={() => save(name, 'overwrite')}>
          <BookmarkPlus />
          {existing ? '覆盖本周定稿' : '保存定稿'}
        </button>
      </div>
    </Popup>
  )
}

export function SaveTemplateModal({
  close,
  save,
}: {
  close: () => void
  save: (name: string) => void
}) {
  const [name, setName] = useState('常规排班模板')
  return (
    <Popup title="存为周模板" close={close}>
      <div className="libForm">
        <label>
          模板名称
          <input
            autoFocus
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：周五闭店节假版"
          />
        </label>
      </div>
      <div className="modalActions">
        <button onClick={close}>取消</button>
        <button className="primary" onClick={() => save(name)}>
          <Layers />
          保存模板
        </button>
      </div>
    </Popup>
  )
}

export function LibraryModal({
  ws,
  close,
  loadFinal,
  renameFinal,
  deleteFinal,
  applyTemplate,
  renameTemplate,
  deleteTemplate,
  clearHistory,
}: {
  ws: Workspace
  close: () => void
  loadFinal: (f: SavedFinal) => void
  renameFinal: (id: string, name: string) => void
  deleteFinal: (id: string) => void
  applyTemplate: (t: WeekTemplate) => void
  renameTemplate: (id: string, name: string) => void
  deleteTemplate: (id: string) => void
  clearHistory: () => void
}) {
  const [tab, setTab] = useState<'finals' | 'templates'>('finals')
  const [editing, setEditing] = useState<{ kind: 'finals' | 'templates'; id: string; text: string } | null>(null)
  const finals = ws.finals ?? []
  const templates = ws.templates ?? []

  const commitRename = () => {
    if (!editing) return
    const next = editing.text.trim()
    if (next) {
      if (editing.kind === 'finals') renameFinal(editing.id, next)
      else renameTemplate(editing.id, next)
    }
    setEditing(null)
  }

  return (
    <Popup title="定稿与模板库" close={close}>
      <div className="libTabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab === 'finals'}
          className={tab === 'finals' ? 'active' : ''}
          onClick={() => setTab('finals')}
        >
          <FolderKanban />
          已存周定稿 <em>{finals.length}</em>
        </button>
        <button
          role="tab"
          aria-selected={tab === 'templates'}
          className={tab === 'templates' ? 'active' : ''}
          onClick={() => setTab('templates')}
        >
          <Layers />
          周模板库 <em>{templates.length}</em>
        </button>
      </div>

      {tab === 'finals' ? (
        <div className="libList">
          {!finals.length ? (
            <div className="libEmpty">暂无已存周定稿</div>
          ) : (
            finals.map((f) => {
              const isEdit = editing?.kind === 'finals' && editing.id === f.id
              return (
                <div className="libRow" key={f.id}>
                  <div className="libMeta">
                    {isEdit ? (
                      <input
                        autoFocus
                        maxLength={60}
                        value={editing.text}
                        onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitRename()
                          if (e.key === 'Escape') setEditing(null)
                        }}
                      />
                    ) : (
                      <b>{f.name}</b>
                    )}
                    <small>
                      {f.week} · {f.plans.length ? '含方案' : '仅输入'} ·{' '}
                      {new Date(f.saved_at).toLocaleDateString('zh-CN')}
                    </small>
                  </div>
                  <div className="libOps">
                    {isEdit ? (
                      <button className="tinted" aria-label="确认重命名" onClick={commitRename}>
                        <Check />
                      </button>
                    ) : (
                      <button
                        aria-label={'重命名 ' + f.name}
                        title="重命名"
                        onClick={() => setEditing({ kind: 'finals', id: f.id, text: f.name })}
                      >
                        <Pencil />
                      </button>
                    )}
                    <button
                      className="tinted"
                      aria-label={'加载 ' + f.name}
                      title="加载定稿"
                      onClick={() => {
                        loadFinal(f)
                        close()
                      }}
                    >
                      <Upload />
                      加载
                    </button>
                    <button
                      className="dangerIcon"
                      aria-label={'删除 ' + f.name}
                      title="删除"
                      onClick={() => {
                        if (confirm('删除定稿「' + f.name + '」？')) deleteFinal(f.id)
                      }}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      ) : (
        <div className="libList">
          {!templates.length ? (
            <div className="libEmpty">暂无周模板</div>
          ) : (
            templates.map((t) => {
              const isEdit = editing?.kind === 'templates' && editing.id === t.id
              const closedCnt = t.week_config.days.filter((d) => d.mode === 'closed').length
              return (
                <div className="libRow" key={t.id}>
                  <div className="libMeta">
                    {isEdit ? (
                      <input
                        autoFocus
                        maxLength={60}
                        value={editing.text}
                        onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitRename()
                          if (e.key === 'Escape') setEditing(null)
                        }}
                      />
                    ) : (
                      <b>{t.name}</b>
                    )}
                    <small>
                      营业 {7 - closedCnt} 天 · 目标 {t.week_config.low}%–{t.week_config.high}% ·{' '}
                      {new Date(t.saved_at).toLocaleDateString('zh-CN')}
                    </small>
                  </div>
                  <div className="libOps">
                    {isEdit ? (
                      <button className="tinted" aria-label="确认重命名" onClick={commitRename}>
                        <Check />
                      </button>
                    ) : (
                      <button
                        aria-label={'重命名 ' + t.name}
                        title="重命名"
                        onClick={() => setEditing({ kind: 'templates', id: t.id, text: t.name })}
                      >
                        <Pencil />
                      </button>
                    )}
                    <button
                      className="tinted"
                      aria-label={'套用 ' + t.name}
                      title="套用模板"
                      onClick={() => {
                        applyTemplate(t)
                        close()
                      }}
                    >
                      <Upload />
                      加载
                    </button>
                    <button
                      className="dangerIcon"
                      aria-label={'删除 ' + t.name}
                      title="删除"
                      onClick={() => {
                        if (confirm('删除模板「' + t.name + '」？')) deleteTemplate(t.id)
                      }}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      )}

      {ws.history.length > 0 && (
        <div className="libFooter">
          <small>检测到 {ws.history.length} 条旧版自动草稿</small>
          <button
            className="dangerIcon"
            onClick={() => {
              if (confirm('清理 ' + ws.history.length + ' 条旧版自动草稿？（不影响已存周定稿与模板）'))
                clearHistory()
            }}
          >
            <Trash2 />
            清理旧版自动草稿 ({ws.history.length} 条)
          </button>
        </div>
      )}
    </Popup>
  )
}
