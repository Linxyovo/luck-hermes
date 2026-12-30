import { useState } from 'react'
import { Globe2, Plus, ShieldCheck, Trash2, X } from 'lucide-react'
import type { EphemeralCaptureStatus, ReferenceBaselineDay, ScheduleBaselineRecord } from '../../shared/localDb'
import {
  DEFAULT_STORE_SCHEDULE_RULES,
  normalizeStoreScheduleRules,
  type StoreScheduleRules,
} from '../../shared/schedule'
import { api, message } from '../api'
import type { Notify } from '../chrome'

const DAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

export function StoreRulesModal({
  rules,
  onSave,
  onClose,
}: {
  rules: StoreScheduleRules
  onSave: (next: StoreScheduleRules) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState<StoreScheduleRules>(() => normalizeStoreScheduleRules(rules))

  return (
    <div className="modalMask" role="dialog" aria-modal="true" aria-label="门店排班规则配置" onClick={onClose}>
      <div className="modalCard schRefModal" onClick={(e) => e.stopPropagation()}>
        <div className="between schRefHead">
          <h3>门店排班规则</h3>
          <button type="button" className="quiet" aria-label="关闭" onClick={onClose}>
            <X />
          </button>
        </div>

        <div className="schRulesGrid">
          <label>
            <span>区域月工时上限 (h)</span>
            <input
              type="number"
              min={100}
              max={320}
              value={draft.regionMonthlyMaxHours}
              onChange={(e) =>
                setDraft((p) => ({
                  ...p,
                  regionMonthlyMaxHours: Number(e.target.value) || DEFAULT_STORE_SCHEDULE_RULES.regionMonthlyMaxHours,
                }))
              }
            />
          </label>
          <label>
            <span>目标达成区间下限 (%)</span>
            <input
              type="number"
              min={80}
              max={140}
              value={draft.sweetSpotMinPct}
              onChange={(e) =>
                setDraft((p) => ({
                  ...p,
                  sweetSpotMinPct: Number(e.target.value) || DEFAULT_STORE_SCHEDULE_RULES.sweetSpotMinPct,
                }))
              }
            />
          </label>
          <label>
            <span>目标达成区间上限 (%)</span>
            <input
              type="number"
              min={85}
              max={160}
              value={draft.sweetSpotMaxPct}
              onChange={(e) =>
                setDraft((p) => ({
                  ...p,
                  sweetSpotMaxPct: Number(e.target.value) || DEFAULT_STORE_SCHEDULE_RULES.sweetSpotMaxPct,
                }))
              }
            />
          </label>
          <label>
            <span>开店准备缓冲 (分钟)</span>
            <div className="policySeg">
              {[0, 30, 60].map((min) => (
                <button
                  key={min}
                  type="button"
                  aria-pressed={draft.openBufferMinutes === min}
                  onClick={() => setDraft((p) => ({ ...p, openBufferMinutes: min }))}
                >
                  {min}m
                </button>
              ))}
            </div>
          </label>
          <label>
            <span>闭店收尾缓冲 (分钟)</span>
            <div className="policySeg">
              {[0, 30, 60].map((min) => (
                <button
                  key={min}
                  type="button"
                  aria-pressed={draft.closeBufferMinutes === min}
                  onClick={() => setDraft((p) => ({ ...p, closeBufferMinutes: min }))}
                >
                  {min}m
                </button>
              ))}
            </div>
          </label>
        </div>

        <div className="schSwitchList">
          <div className="schSwitchCard">
            <div className="schSwitchText">
              <strong>关键日店长早/通值守</strong>
              <small>关键营业日优先安排主管覆盖核心班段</small>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.mondayManagerLaunch}
              aria-label="关键日店长早/通值守"
              className={`schToggle ${draft.mondayManagerLaunch ? 'on' : ''}`}
              onClick={() => setDraft((p) => ({ ...p, mondayManagerLaunch: !p.mondayManagerLaunch }))}
            >
              <span className="schToggleThumb" aria-hidden="true" />
            </button>
          </div>
          <div className="schSwitchCard">
            <div className="schSwitchText">
              <strong>盘点日末 2 小时双人在岗</strong>
              <small>指定盘点日闭店前 2 小时保持双人收尾</small>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.fridayDoubleClose}
              aria-label="盘点日末 2 小时双人在岗"
              className={`schToggle ${draft.fridayDoubleClose ? 'on' : ''}`}
              onClick={() => setDraft((p) => ({ ...p, fridayDoubleClose: !p.fridayDoubleClose }))}
            >
              <span className="schToggleThumb" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="schModalFooter">
          <button type="button" className="schBtnCancel" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="primary schBtnSave"
            onClick={() => {
              onSave(normalizeStoreScheduleRules(draft))
              onClose()
            }}
          >
            保存门店规则
          </button>
        </div>
      </div>
    </div>
  )
}

export function ReferenceBaselineLibraryModal({
  weekStart,
  items,
  onReload,
  onClose,
  notify,
}: {
  weekStart: string
  items: ScheduleBaselineRecord[]
  onReload: () => Promise<void>
  onClose: () => void
  notify: Notify
}) {
  const [filterLabel, setFilterLabel] = useState('')
  const [ephemeral, setEphemeral] = useState<EphemeralCaptureStatus | null>(null)
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [sourceLabel, setSourceLabel] = useState('参考门店 A')
  const [targetWeek, setTargetWeek] = useState(weekStart)
  const [note, setNote] = useState('')
  const [jsonInput, setJsonInput] = useState('')
  const [days, setDays] = useState<ReferenceBaselineDay[]>(() =>
    Array.from({ length: 7 }, (_, i) => ({
      weekday: i + 1,
      hours: i < 5 ? 36 : 28,
      cups: i < 5 ? 420 : 310,
    })),
  )

  const labels = [...new Set(items.map((x) => x.sourceLabel))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const visible = filterLabel ? items.filter((x) => x.sourceLabel === filterLabel) : items

  async function openEphemeral() {
    if (!api.scheduleCaptureReferenceBaseline) return
    try {
      const st = await api.scheduleCaptureReferenceBaseline('open', 'leap')
      setEphemeral(st)
      notify('已打开用完即焚内存采集窗（关闭即自动清零会话，不污染本店登录态）')
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function closeEphemeral() {
    if (!api.scheduleCaptureReferenceBaseline) return
    try {
      const st = await api.scheduleCaptureReferenceBaseline('close')
      setEphemeral(st)
      notify('用完即焚会话已关闭并清空存储与认证缓存')
    } catch (e) {
      notify(message(e), true)
    }
  }

  function applyJson() {
    try {
      const parsed = JSON.parse(jsonInput) as {
        sourceLabel?: string
        weekStart?: string
        note?: string
        days?: { hours: number; cups?: number; closed?: boolean }[]
      }
      if (!Array.isArray(parsed.days) || parsed.days.length !== 7) {
        throw Error('JSON 须包含 7 天 days 数组')
      }
      if (parsed.sourceLabel) setSourceLabel(String(parsed.sourceLabel).slice(0, 40))
      if (parsed.weekStart && /^\d{4}-\d{2}-\d{2}$/.test(parsed.weekStart)) setTargetWeek(parsed.weekStart)
      if (parsed.note) setNote(String(parsed.note).slice(0, 160))
      setDays(
        parsed.days.map((d, i) => ({
          weekday: i + 1,
          hours: Number(d.hours) || 0,
          cups: Number(d.cups) || 0,
          ...(d.closed ? { closed: true } : {}),
        })),
      )
      notify('已解析 7 天参考基线 JSON')
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function handleSave() {
    if (!api.scheduleSaveReferenceBaseline || saving) return
    setSaving(true)
    try {
      await api.scheduleSaveReferenceBaseline({
        sourceLabel: sourceLabel.trim(),
        weekStart: targetWeek,
        days,
        note: note.trim(),
      })
      await onReload()
      setAdding(false)
      setJsonInput('')
      notify('已留存他店参考基线（与本店正式排班严格隔离）')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: number) {
    if (!api.scheduleDeleteReferenceBaseline) return
    try {
      await api.scheduleDeleteReferenceBaseline(id)
      await onReload()
      notify('已删除该条参考基线')
    } catch (e) {
      notify(message(e), true)
    }
  }

  return (
    <div className="modalMask" role="dialog" aria-modal="true" aria-label="他店参考基线库" onClick={onClose}>
      <div className="modalCard schRefModal wide" onClick={(e) => e.stopPropagation()}>
        <div className="between schRefHead">
          <div>
            <h3>他店参考基线库</h3>
            <small>与本店正式排班物理隔离（scope = reference），仅作跨店工时与杯量对照</small>
          </div>
          <button type="button" className="quiet" aria-label="关闭" onClick={onClose}>
            <X />
          </button>
        </div>

        <div className="schRefToolbar">
          <div className="schRefActions">
            <button type="button" className="primary" onClick={() => void openEphemeral()}>
              <Globe2 />
              打开用完即焚采集窗
            </button>
            {ephemeral?.open && (
              <button type="button" onClick={() => void closeEphemeral()}>
                立即销毁采集会话
              </button>
            )}
            <button type="button" onClick={() => setAdding((v) => !v)}>
              <Plus />
              {adding ? '收起录入' : '手动 / JSON 录入'}
            </button>
          </div>
          <span className="schEphemeralHint">
            <ShieldCheck />
            纯内存临时分区，关闭即清零 Cookie 与缓存
          </span>
        </div>

        {adding && (
          <div className="schRefForm">
            <div className="schRefFormTop">
              <label>
                <span>参考门店标签</span>
                <input
                  type="text"
                  maxLength={40}
                  value={sourceLabel}
                  onChange={(e) => setSourceLabel(e.target.value)}
                  placeholder="例如：参考门店 A"
                />
              </label>
              <label>
                <span>参考周起始 (周一)</span>
                <input type="date" value={targetWeek} onChange={(e) => setTargetWeek(e.target.value)} />
              </label>
              <label>
                <span>备注</span>
                <input
                  type="text"
                  maxLength={160}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="可选：商圈类型或季节"
                />
              </label>
            </div>

            <div className="schRefDaysGrid">
              {days.map((d, i) => (
                <div key={d.weekday} className="schRefDayCell">
                  <b>{DAY_LABELS[i]}</b>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    step={0.5}
                    aria-label={`${DAY_LABELS[i]}推荐工时`}
                    value={d.hours}
                    onChange={(e) =>
                      setDays((prev) =>
                        prev.map((x, j) => (j === i ? { ...x, hours: Number(e.target.value) || 0 } : x)),
                      )
                    }
                  />
                  <input
                    type="number"
                    min={0}
                    max={100000}
                    aria-label={`${DAY_LABELS[i]}预计杯量`}
                    value={d.cups}
                    onChange={(e) =>
                      setDays((prev) =>
                        prev.map((x, j) => (j === i ? { ...x, cups: Number(e.target.value) || 0 } : x)),
                      )
                    }
                  />
                </div>
              ))}
            </div>

            <div className="schRefJsonRow">
              <input
                type="text"
                value={jsonInput}
                onChange={(e) => setJsonInput(e.target.value)}
                placeholder='可选粘贴 JSON：{"sourceLabel":"参考门店 B","weekStart":"2026-12-28","days":[{"hours":36,"cups":400},...]}'
              />
              <button type="button" disabled={!jsonInput.trim()} onClick={applyJson}>
                解析 JSON
              </button>
              <button type="button" className="primary" disabled={saving || !sourceLabel.trim()} onClick={() => void handleSave()}>
                {saving ? '保存中…' : '保存参考基线'}
              </button>
            </div>
          </div>
        )}

        {labels.length > 0 && (
          <div className="schRefFilters" role="group" aria-label="按参考门店筛选">
            <button type="button" aria-pressed={filterLabel === ''} onClick={() => setFilterLabel('')}>
              全部 ({items.length})
            </button>
            {labels.map((lbl) => (
              <button
                key={lbl}
                type="button"
                aria-pressed={filterLabel === lbl}
                onClick={() => setFilterLabel(lbl)}
              >
                {lbl}
              </button>
            ))}
          </div>
        )}

        <div className="schRefList">
          {visible.length === 0 ? (
            <div className="schRefEmpty">暂无已留存的他店参考基线，可通过上方用完即焚采集窗或手动/JSON 录入。</div>
          ) : (
            visible.map((rec) => {
              const totalHours = rec.days.reduce((s, d) => s + (d.closed ? 0 : d.hours), 0)
              const totalCups = rec.days.reduce((s, d) => s + (d.closed ? 0 : d.cups), 0)
              return (
                <article key={rec.id} className="schRefCard">
                  <div className="between">
                    <div>
                      <strong>{rec.sourceLabel}</strong>
                      <span className="schRefWeek mono">周起 {rec.weekStart}</span>
                      {rec.note && <small className="schRefNote">{rec.note}</small>}
                    </div>
                    <div className="actions">
                      <span className="mono schRefTotal">
                        合计 {totalHours.toFixed(1)}h · {totalCups} 杯
                      </span>
                      <button
                        type="button"
                        className="quiet"
                        aria-label={`删除 ${rec.sourceLabel} 参考基线`}
                        onClick={() => void handleDelete(rec.id)}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  </div>
                  <div className="schRefMiniTable">
                    {rec.days.map((d, i) => (
                      <div key={d.weekday}>
                        <span>{DAY_LABELS[i]}</span>
                        <b className="mono">{d.closed ? '闭店' : `${d.hours}h`}</b>
                        <small className="mono">{d.closed ? '—' : `${d.cups}杯`}</small>
                      </div>
                    ))}
                  </div>
                </article>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
