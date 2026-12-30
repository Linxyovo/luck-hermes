import { useEffect, useRef, useState, type ComponentType } from 'react'
import {
  Activity,
  AlertTriangle,
  CalendarDays,
  CircleCheck,
  CircleX,
  ClipboardCheck,
  ChevronDown,
  ChevronUp,
  Database,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  ShoppingBag,
  Square,
  Terminal,
  Trash2,
  Truck,
} from 'lucide-react'
import { api, message } from '../api'
import type { Notify } from '../chrome'
import { primaryActionState, type CheckpointRecord } from '../../shared/checkpoints'
import { TaskCheckpointBar } from './TaskCheckpointBar'
import type {
  GsheetsAuthStatus,
  LeapInventorySummary,
  LeapMappingConflict,
  LeapModule,
  LeapProgressEvent,
  LeapSyncMode,
  SnapshotMeta,
  StorageMode,
} from '../../shared/types'
import './leap-inventory.css'

const pad = (value: number) => String(value).padStart(2, '0')
const dayText = (value: Date) =>
  value.getFullYear() + '-' + pad(value.getMonth() + 1) + '-' + pad(value.getDate())
const yesterday = () => {
  const value = new Date()
  value.setDate(value.getDate() - 1)
  return dayText(value)
}

const moduleOptions: { id: LeapModule; label: string; icon: ComponentType<{ className?: string }> }[] = [
  { id: 'inventory', label: '盘点', icon: ClipboardCheck },
  { id: 'order', label: '订货', icon: ShoppingBag },
  { id: 'arrival', label: '到货', icon: Truck },
  { id: 'thaw', label: '解冻', icon: RotateCw },
]

type LogEntry = { at: number; kind: 'info' | 'ok' | 'err'; text: string }

function stamp(value: string | null | undefined) {
  if (!value) return '—'
  return value.replace('T', ' ').replace(/\+.*$/, '').slice(0, 19)
}

function moduleCount(summary: LeapInventorySummary, key: LeapModule) {
  const counts = summary.counts as Record<string, unknown> | undefined
  const item = counts?.[key]
  if (!item || typeof item !== 'object') return { rows: 0, docs: 0 }
  const record = item as Record<string, unknown>
  return {
    rows: typeof record.rows === 'number' ? record.rows : 0,
    docs: typeof record.documents === 'number' ? record.documents : 0,
  }
}

function pendingSkus(summary: LeapInventorySummary) {
  if (!Array.isArray(summary.pending_new_skus)) return []
  return summary.pending_new_skus
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => ({
      gs: typeof item.gs === 'string' ? item.gs : '—',
      name: typeof item.name === 'string' ? item.name : '',
    }))
}

function snapshotDisplay(
  summary: LeapInventorySummary | undefined,
  key: 'snapshot_99' | 'snapshot_97',
) {
  if (!summary) return { state: '等待结果', tone: 'wait', meta: '—' }
  const snapshot: SnapshotMeta | undefined = summary[key]
  if (summary.mode === 'dry-run') {
    const existing =
      snapshot?.status === 'ok'
        ? stamp(snapshot.updated_at) || snapshot.date || ''
        : ''
    return {
      state: '干跑未刷新',
      tone: 'neutral',
      meta: existing ? '仅预览 · ' + existing : '仅预览 · 未读取云端快照',
    }
  }
  if (summary.mode === 'apply' && snapshot?.status === 'ok' && summary.snapshot_refresh?.verified === true && !summary.error) {
    const viaTag = summary.snapshot_refresh?.via === 'builtin' ? ' · 内置引擎' : ''
    return {
      state: '已刷新' + viaTag,
      tone: 'ok',
      meta: stamp(snapshot.updated_at) || snapshot.date || '快照元信息已回读',
    }
  }
  return {
    state: '未刷新',
    tone: 'bad',
    meta: snapshot?.status === 'unavailable' ? snapshot.reason || '快照不可用' : summary.error || '快照刷新未确认',
  }
}

export function LeapInventoryPanel({
  notify,
  openSettings,
  initialDate,
  date: controlledDate,
  storageMode = 'google_sheets',
  hideLedgerStrip = false,
  onDateChange,
  onApplySuccess,
}: {
  notify: Notify
  openSettings?: () => void
  initialDate?: string
  date?: string
  storageMode?: StorageMode
  hideLedgerStrip?: boolean
  onDateChange?: (next: string) => void
  onApplySuccess?: () => void
}) {
  const [innerDate, setInnerDate] = useState(initialDate || yesterday)
  const date = controlledDate ?? innerDate
  const setDate = (next: string) => {
    if (onDateChange) onDateChange(next)
    else setInnerDate(next)
  }
  const [selected, setSelected] = useState<LeapModule[]>(moduleOptions.map((m) => m.id))
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState({ percent: 0, step: '等待执行', detail: '' })
  const [summary, setSummary] = useState<LeapInventorySummary>()
  const [conflicts, setConflicts] = useState<LeapMappingConflict[]>([])
  const [conflictsOpen, setConflictsOpen] = useState(false)
  const [selectedSkipKeys, setSelectedSkipKeys] = useState<string[]>([])
  const [applySkipKeys, setApplySkipKeys] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [logsOpen, setLogsOpen] = useState(false)
  const [confirmApply, setConfirmApply] = useState(false)
  const [authStatus, setAuthStatus] = useState<GsheetsAuthStatus | 'loading' | 'error'>('loading')
  const [refreshing, setRefreshing] = useState(false)
  const [checkpoint, setCheckpoint] = useState<CheckpointRecord | null>(null)
  const [cpRefresh, setCpRefresh] = useState(0)
  const [unlockedForce, setUnlockedForce] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const active = useRef(false)
  const logBox = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (initialDate && !controlledDate) setInnerDate(initialDate)
  }, [initialDate, controlledDate])

  useEffect(() => {
    setUnlockedForce(false)
    if (!date) return setCheckpoint(null)
    void api.checkpointGet('daily_inventory', date).then(setCheckpoint).catch(() => setCheckpoint(null))
  }, [date, cpRefresh])

  useEffect(() => {
    const off = api.listenCheckpoint((rec) => {
      if (rec.taskType === 'daily_inventory' && rec.date === date) setCheckpoint(rec)
    })
    return off
  }, [date])

  const addLog = (kind: LogEntry['kind'], text: string) =>
    setLogs((prev) => [...prev.slice(-79), { at: Date.now(), kind, text }])

  const isLocal = storageMode === 'local_only'

  async function refreshReadiness() {
    if (isLocal) return
    setRefreshing(true)
    try {
      setAuthStatus(await api.gsheetsAuthStatus())
    } catch {
      setAuthStatus('error')
    } finally {
      setRefreshing(false)
    }
  }

  useEffect(() => {
    void refreshReadiness()
    const off = api.listenLeapProgress((event: LeapProgressEvent) => {
      if (!active.current) return
      setProgress({ percent: Math.min(event.percent, 99), step: event.step, detail: event.detail || '' })
      addLog('info', event.detail ? event.step + ' · ' + event.detail : event.step)
    })
    return off
  }, [])

  useEffect(() => {
    if (error) setLogsOpen(true)
  }, [error])

  useEffect(() => {
    if (logsOpen && logBox.current) logBox.current.scrollTop = logBox.current.scrollHeight
  }, [logs, logsOpen])

  function resetResult() {
    setSummary(undefined)
    setConflicts([])
    setConflictsOpen(false)
    setSelectedSkipKeys([])
    setApplySkipKeys(null)
    setError('')
    setProgress({percent:0,step:'等待执行',detail:''})
  }

  function toggleSkipKey(key: string) {
    setSelectedSkipKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    )
  }

  function toggleModule(id: LeapModule) {
    if (running) return
    resetResult()
    setSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  async function execute(
    mode: LeapSyncMode,
    extra: {
      resume?: boolean
      force?: boolean
      discardCheckpoint?: boolean
      skipConflictKeys?: string[]
    } = {},
  ) {
    if (running) return
    if (!selected.length) {
      notify('至少选择一个同步模块', true)
      return
    }
    if (active.current || !date) return
    active.current = true
    setConfirmApply(false)
    setApplySkipKeys(null)
    setError('')
    setSummary(undefined)
    setConflicts([])
    setRunning(true)
    setProgress({
      percent: 0,
      step: mode === 'apply' ? '准备正式入库…' : '准备预览对账…',
      detail:
        mode === 'apply'
          ? isLocal
            ? '幂等写入本地 store.db 并更新本地审单引擎'
            : '写入兼容云表流水并刷新摘要视图'
          : '仅本地对账预览，不写入数据库',
    })
    addLog(
      'info',
      (mode === 'apply' ? '正式入库并刷新摘要' : '干跑对账预览') +
        ' · ' +
        date +
        ' · ' +
        selected.map((id) => moduleOptions.find((item) => item.id === id)?.label || id).join('、'),
    )
    try {
      const result = await api.leapInventoryRun({
        mode, date, modules: selected,
        ...(extra.resume ? { resume: true } : {}),
        ...(extra.force ? { force: true } : {}),
        ...(extra.discardCheckpoint ? { discardCheckpoint: true } : {}),
        ...(extra.skipConflictKeys && extra.skipConflictKeys.length
          ? { skipConflictKeys: extra.skipConflictKeys }
          : {}),
      })
      const nextConflicts = Array.isArray(result.mapping_conflicts)
        ? result.mapping_conflicts.filter(
            (item): item is LeapMappingConflict =>
              !!item && typeof item === 'object' && typeof item.conflict_key === 'string',
          )
        : []
      if (nextConflicts.length) {
        setConflicts(nextConflicts)
        setSelectedSkipKeys(nextConflicts.map((item) => item.conflict_key))
        setConflictsOpen(true)
      }
      if (result.error || (mode === 'apply' && (!result.committed || result.snapshot_refresh?.verified !== true))) {
        throw Error((result.committed ? '流水已入库，快照未确认 · ' : '') + (result.error || '请检查双快照'))
      }
      setSummary(result)
      setUnlockedForce(false)
      const step = mode === 'apply' ? '正式入库完成' : '干跑对账完成'
      setProgress({ percent:100, step, detail:mode === 'apply' ? '已核验摘要状态' : '安全模式 · 未写入云端' })
      addLog('ok', step)
      notify(step)
      if (mode === 'apply') onApplySuccess?.()
    } catch (e) {
      const text = message(e)
      setError(text)
      setProgress({ percent:0, step:'执行中止', detail:'请核查下方异常原因' })
      addLog('err', text)
      notify(text, true)
    } finally {
      active.current = false
      setRunning(false)
      setCpRefresh((n) => n + 1)
    }
  }

  async function discardCheckpoint() {
    if (!date || running) return
    try {
      await api.checkpointDiscard('daily_inventory', date)
      setCheckpoint(null)
      setCpRefresh((n) => n + 1)
      notify('已丢弃 ' + date + ' 断点缓存')
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function cancel() {
    try {
      const result = await api.leapInventoryCancel()
      if (!result.cancelled) notify('当前没有运行中的同步任务')
      else addLog('info', '已请求取消运行中的任务')
    } catch (e) {
      notify(message(e), true)
    }
  }

  let authTone: 'ok' | 'warn' | 'bad' | 'wait' = 'wait'
  let authText = 'Google 检测中'
  let needAuth = false
  if (authStatus === 'error') {
    authTone = 'bad'
    authText = 'Google 检测失败'
    needAuth = true
  } else if (authStatus !== 'loading') {
    if (!authStatus.binary_found) {
      authTone = 'bad'
      authText = '未检测到 gsheets'
      needAuth = true
    } else if (authStatus.authenticated) {
      authTone = 'ok'
      authText = 'Google 已连接'
    } else {
      authTone = 'warn'
      authText = 'Google 未授权'
      needAuth = true
    }
  }

  const progressValue = Math.max(0, Math.min(100, progress.percent))
  const pending = summary ? pendingSkus(summary) : []
  const snap99 = snapshotDisplay(summary, 'snapshot_99')
  const snap97 = snapshotDisplay(summary, 'snapshot_97')
  const primary = primaryActionState(checkpoint, '正式入库', selected)
  const applyLocked = primary.kind === 'locked' && !unlockedForce
  const authTitle =
    authStatus !== 'loading' && authStatus !== 'error' && authStatus.authenticated && authStatus.masked_email
      ? authStatus.masked_email
      : undefined

  return (
    <section className="leapPanel">
      <div className="leapHead">
        <div className="leapTitle">
          <div className="leapTitleRow">
            <h2>同步库存数据</h2>
            <span className="leapMainTag">{isLocal ? '本地 SQLite 真源' : '云表兼容模式'}</span>
          </div>
          <p>{isLocal ? '自动拉取盘点、订货、到货与解冻数据幂等写入本地 store.db' : '自动拉取盘点、订货、到货与解冻数据写入云表'}</p>
        </div>
        <div className="leapReadiness">
          {isLocal ? (
            <span className="leapBadge ok">
              <i />
              纯本地 SQLite 就绪
            </span>
          ) : (
            <>
              <span className={'leapBadge ' + authTone} title={authTitle}>
                <i />
                {authText}
              </span>
              {needAuth && openSettings && (
                <button type="button" className="leapAuthGo" onClick={openSettings}>
                  去授权
                </button>
              )}
              <button
                className="leapIconButton"
                onClick={() => void refreshReadiness()}
                disabled={refreshing}
                aria-label="刷新就绪状态"
                title="刷新 Google 授权状态"
              >
                <RefreshCw className={refreshing ? 'animate-spin' : ''} />
              </button>
            </>
          )}
        </div>
      </div>

      {!hideLedgerStrip && (
        <TaskCheckpointBar
          taskType="daily_inventory"
          selectedDate={date}
          onSelectDate={(d) => { if (!running) { setDate(d); resetResult() } }}
          record={checkpoint}
          refreshKey={cpRefresh}
          disabled={running}
          onDiscard={() => void discardCheckpoint()}
        />
      )}

      <div className="leapControlBar">
        <div className="leapDateField">
          <label htmlFor="leap-date">
            <CalendarDays />
            业务日期
          </label>
          <input
            id="leap-date"
            type="date"
            value={date}
            max={dayText(new Date())}
            disabled={running}
            onChange={(event) => { setDate(event.target.value); resetResult() }}
          />
        </div>
        <div className="leapModules">
          <label>同步模块</label>
          <div className="leapCapsules" role="group" aria-label="同步模块多选">
            {moduleOptions.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                aria-pressed={selected.includes(id)}
                disabled={running}
                onClick={() => toggleModule(id)}
              >
                <Icon />
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="leapActions">
          <button
            className="leapBtn dry"
            disabled={running || !date || !selected.length}
            onClick={() => void execute('dry-run')}
          >
            <Play />
            预览对账
          </button>
          <button
            className="leapBtn apply"
            disabled={running || !date || !selected.length || applyLocked}
            onClick={() => {
              if (primary.kind === 'resume') void execute('apply', { resume: true })
              else {
                setApplySkipKeys(null)
                setConfirmApply(true)
              }
            }}
          >
            <ShieldCheck />
            {applyLocked ? primary.label : primary.kind === 'resume' ? primary.label : '正式入库'}
          </button>
          {running && (
            <button className="leapBtn cancel" onClick={() => void cancel()}>
              <Square />
              取消任务
            </button>
          )}
        </div>
      </div>

      {(primary.kind === 'locked' || checkpoint?.status === 'interrupted') && (
        <div className="cpSecondary">
          <button type="button" className="cpMoreToggle" onClick={() => setMoreOpen(!moreOpen)} aria-expanded={moreOpen}>
            {moreOpen ? <ChevronUp /> : <ChevronDown />}
            更多操作
          </button>
          {moreOpen && (
            <div className="cpMoreActions">
              {primary.kind === 'locked' && (
                <button type="button" disabled={running} onClick={() => setUnlockedForce(!unlockedForce)}>
                  {unlockedForce ? '恢复锁定' : '解锁强制重核'}
                </button>
              )}
              {checkpoint?.status === 'interrupted' && (
                <button type="button" disabled={running} onClick={() => void discardCheckpoint()}>
                  丢弃断点·重新采集
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {(running || error || summary || progressValue > 0) && (
        <div className={'leapProgressCard ' + (error ? 'failed' : running ? 'running' : '')}>
          <div className="leapProgressTop">
            <span className="leapProgressStep">
              {running ? <LoaderCircle className="animate-spin" /> : error ? <AlertTriangle /> : <Activity />}
              {progress.step}
              {progress.detail && <small>{progress.detail}</small>}
            </span>
            <strong>{error ? '异常' : progressValue + '%'}</strong>
          </div>
          <div
            className="leapRail"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressValue}
          >
            <div style={{ width: progressValue + '%' }} />
          </div>
        </div>
      )}

      {error && (
        <div className="leapError" role="alert">
          <CircleX />
          {error}
        </div>
      )}

      {conflicts.length > 0 && (
        <div className={'leapConflictCard ' + (conflictsOpen ? 'open' : 'collapsed')}>
          <div className="leapConflictHead">
            <button
              type="button"
              className="leapConflictToggle"
              aria-expanded={conflictsOpen}
              onClick={() => setConflictsOpen(!conflictsOpen)}
            >
              <AlertTriangle />
              <span>多主映射冲突 · {conflicts.length} 项</span>
              {conflictsOpen ? <ChevronUp /> : <ChevronDown />}
            </button>
            {!running && (error || summary?.mode === 'dry-run') && (
              <button
                type="button"
                className="leapConflictApply"
                disabled={!selectedSkipKeys.length || applyLocked}
                onClick={() => {
                  setApplySkipKeys(selectedSkipKeys)
                  setConfirmApply(true)
                }}
              >
                隔离选中项并入库
              </button>
            )}
          </div>
          {conflictsOpen && (
            <div className="leapConflictList">
              {conflicts.map((item) => {
                const modLabel =
                  moduleOptions.find((m) => m.id === item.module)?.label || String(item.module)
                const checked = selectedSkipKeys.includes(item.conflict_key)
                return (
                  <div className="leapConflictItem" key={item.conflict_key}>
                    <div className="leapConflictTop">
                      <label className="leapConflictCheck">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSkipKey(item.conflict_key)}
                        />
                        <span className="leapConflictTag">{item.label || '多主映射冲突'}</span>
                      </label>
                      <span className="leapConflictMeta">
                        {modLabel} · 清洗键 <b>{item.clean_key}</b>
                      </span>
                      {item.material_name && (
                        <span className="leapConflictPrep">{item.material_name}</span>
                      )}
                      {item.document && <span className="leapConflictDoc">{item.document}</span>}
                    </div>
                    <div className="leapConflictCands">
                      {(item.candidates || []).map((cand) => (
                        <span
                          className={
                            'leapConflictChip ' +
                            (cand.source === 'auto_bootstrap' ? 'auto' : 'dict')
                          }
                          key={cand.gs}
                          title={cand.raw_name || cand.short_name}
                        >
                          <b>{cand.gs}</b>
                          <em>
                            {cand.row_num != null
                              ? '第' + cand.row_num + '行'
                              : cand.source === 'auto_bootstrap'
                                ? '自动建典'
                                : '字典行'}
                          </em>
                          {(cand.short_name || cand.raw_name) && (
                            <span>{cand.short_name || cand.raw_name}</span>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {summary && (
        <div className="leapSummary">
          <div className="leapSummaryHead">
            <h3>
              <Database />
              对账摘要
            </h3>
            <span className="leapModeTag">
              {summary.mode === 'apply' ? '正式入库' : '预览模式'} · {summary.date}
            </span>
          </div>
          <div className="leapCounts">
            {moduleOptions.map(({ id, label }) => {
              const value = moduleCount(summary, id)
              return (
                <div className="leapCountCard" key={id}>
                  <span>{label}</span>
                  <strong>{value.rows}</strong>
                  <small>{value.docs} 张单据</small>
                </div>
              )
            })}
          </div>
          {Array.isArray(summary.wash_stock) && summary.wash_stock.length > 0 && (
            <section className="leapWash" aria-label="鲜果分盘">
              <div className="leapWashRow leapWashHead">
                <span>鲜果分盘</span><span>待清洗</span><span>已洗 · 明早可用</span><span>闭店合计</span>
              </div>
              {summary.wash_stock.map((fruit, i) => (
                <div key={fruit.ledger_gs + '-' + i} className="leapWashRow">
                  <strong>{fruit.name}</strong>
                  <span>{fruit.unwashed}</span>
                  <b>{fruit.ready}</b>
                  <span>{fruit.total}</span>
                  {fruit.members.length > 1 && (
                    <small>待洗分规格　{fruit.members.map(m => m.gs + ' · ' + m.text).join('　/　')}
                      <br />已洗为同品共用，随 {fruit.ledger_gs} 记一次，不区分供应商。</small>
                  )}
                </div>
              ))}
            </section>
          )}
          <div className="leapSummaryGrid">
            <div className="leapSummaryBlock">
              <div className="leapMetrics">
                <span>
                  已过滤杂项 <b>{summary.filtered_misc}</b>
                </span>
                <span>
                  零量僵尸行 <b>{summary.filtered_zero}</b>
                </span>
                <span>
                  待核新码 <b>{pending.length}</b>
                </span>
                {summary.auto_bootstrap && Number(summary.auto_bootstrap.new_skus || 0) > 0 && (
                  <span>
                    自动建典 <b>+{Number(summary.auto_bootstrap.new_skus)}</b>
                  </span>
                )}
                {Array.isArray(summary.estimated_references) && summary.estimated_references.length > 0 && (
                  <span>
                    估算参考 <b>{summary.estimated_references.length}</b>
                  </span>
                )}
                {conflicts.length > 0 && (
                  <span>
                    冲突隔离 <b>{conflicts.length}</b>
                  </span>
                )}
              </div>
              <div className="leapPendingTitle">未入字典待核新码</div>
              {pending.length ? (
                <div className="leapPending">
                  {pending.map((item) => (
                    <span className="leapChip" key={item.gs} title={item.name}>
                      <b>{item.gs}</b>
                      {item.name && <em>{item.name}</em>}
                    </span>
                  ))}
                </div>
              ) : (
                !selected.some(id => id !== 'thaw' && moduleCount(summary,id).rows > 0) ||
                conflicts.length > 0 ||
                (Array.isArray(summary.issues) && summary.issues.length > 0) ?
                <div className="leapMuted">无可确认匹配的明细或有待核事项，请查看对账报告</div> :
                <div className="leapAllMatched">
                  <CircleCheck />
                  全部命中字典
                </div>
              )}
            </div>
            {isLocal ? (
              <div className="leapSnapshots">
                <div className={'leapSnapshot ' + (summary.mode === 'apply' && !summary.error ? 'ok' : 'neutral')}>
                  <span>
                    <Database />
                    本地 SQLite 账本
                  </span>
                  <b>{summary.mode === 'apply' && !summary.error ? '已幂等写入并回读' : '预览未入库'}</b>
                  <small>{summary.mode === 'apply' ? '本地四维审单引擎已同步更新' : '确认无误后点击正式入库'}</small>
                </div>
              </div>
            ) : (
              <div className="leapSnapshots">
                <div className={'leapSnapshot ' + snap99.tone}>
                  <span>
                    <Database />
                    99_看板快照
                  </span>
                  <b>{snap99.state}</b>
                  <small>{snap99.meta}</small>
                </div>
                <div className={'leapSnapshot ' + snap97.tone}>
                  <span>
                    <Database />
                    97_消耗异动快照
                  </span>
                  <b>{snap97.state}</b>
                  <small>{snap97.meta}</small>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className={'leapLogCard ' + (logsOpen ? 'open' : 'collapsed')}>
        <div className="leapLogHead">
          <button
            type="button"
            className="leapLogToggle"
            aria-expanded={logsOpen}
            onClick={() => setLogsOpen(!logsOpen)}
          >
            <Terminal />
            <span>执行日志 · {logs.length} 条</span>
            {logsOpen ? <ChevronUp /> : <ChevronDown />}
          </button>
          {logsOpen && (
            <button
              type="button"
              className="leapClear"
              disabled={!logs.length || running}
              onClick={() => setLogs([])}
            >
              <Trash2 />
              清空
            </button>
          )}
        </div>
        {logsOpen && (
          <div className="leapLogs" ref={logBox} role="log" aria-live="polite">
            {!logs.length && <div className="leapMuted">暂无日志</div>}
            {logs.map((item, index) => (
              <div key={index} className={item.kind}>
                <time>{new Date(item.at).toTimeString().slice(0, 8)}</time>
                <span>{item.text}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {confirmApply && (
        <div className="leapModalOverlay" role="presentation" onClick={() => setConfirmApply(false)}>
          <div
            className="leapModal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="leap-apply-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="leapModalIcon">
              <ShieldCheck />
            </div>
            <h3 id="leap-apply-title">{isLocal ? '确认写入本地数据库？' : '确认正式写入云端？'}</h3>
            <p>
              本次将对 <b>{date}</b> 执行 <b>幂等入库</b>
              {isLocal ? '并自动刷新本地四维审单引擎。' : '，并触发快照刷新。'}
            </p>
            <ul>
              {isLocal ? (
                <>
                  <li>写入本地 store.db：SKU 字典 / 每日实盘 / 订货 / 到货 / 解冻</li>
                  <li>同一幂等键已存在时原位更新，零单据日安全跳过不写假 0 行</li>
                </>
              ) : (
                <>
                  <li>写入云端台账：02 实盘报损 / 03 订货日志 / 04 到货核销</li>
                  <li>刷新 99_看板快照 与 97_消耗异动快照</li>
                  <li>同一幂等键已存在时自动跳过，内容冲突时停止写入</li>
                </>
              )}
              {applySkipKeys && applySkipKeys.length > 0 && (
                <li>隔离跳过 {applySkipKeys.length} 项多主映射冲突（不覆写 01_SKU字典）</li>
              )}
            </ul>
            <div className="leapModalActions">
              <button
                type="button"
                onClick={() => {
                  setConfirmApply(false)
                  setApplySkipKeys(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="primary"
                onClick={() =>
                  void execute('apply', {
                    force: unlockedForce,
                    ...(applySkipKeys && applySkipKeys.length
                      ? { skipConflictKeys: applySkipKeys }
                      : {}),
                  })
                }
              >
                {applySkipKeys && applySkipKeys.length
                  ? '确认隔离并写入'
                  : isLocal
                    ? '确认写入本地库'
                    : '确认写入并刷新'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
