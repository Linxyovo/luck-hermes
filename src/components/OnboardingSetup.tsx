import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react'
import {
  DEFAULT_DELIVERY_DAYS,
  formatDeliverySummary,
  WEEKDAY_LABELS,
} from '../../shared/delivery'
import type { ATrustStatus, Gate, ProfilesState, Settings } from '../../shared/types'
import { api, message } from '../api'
import { Mark } from '../Art'
import { CrownPulseCore, type CrownPulsePhase } from './CrownPulseCore'
import './onboarding.css'

export type OnboardingDonePayload = {
  gate: Gate
  profiles: ProfilesState
  settings: Settings
  sourceRect?: DOMRect | null
}

type Props = {
  mode: 'first' | 'modal'
  defaultLocalDir?: string
  onComplete: (payload: OnboardingDonePayload) => void
  onCancel?: () => void
  onImported?: (gate: Gate) => void
}

export function OnboardingSetup({
  mode,
  defaultLocalDir = '',
  onComplete,
  onCancel,
  onImported,
}: Props) {
  const [storeName, setStoreName] = useState('')
  const [deliveryDays, setDeliveryDays] = useState<number[]>([...DEFAULT_DELIVERY_DAYS])
  const [localDataDir, setLocalDataDir] = useState('')
  const [passcode, setPasscode] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<CrownPulsePhase>('idle')
  const [fadingForm, setFadingForm] = useState(false)

  // Real environment status probes (first-launch mode)
  const [atrust, setATrust] = useState<ATrustStatus | null>(null)
  const [checkingATrust, setCheckingATrust] = useState(false)
  const [chromeOnline, setChromeOnline] = useState<boolean | undefined>(undefined)

  // Backup import modal from onboarding
  const [importOpen, setImportOpen] = useState(false)
  const [importPassword, setImportPassword] = useState('')
  const [importing, setImporting] = useState(false)
  const [importErr, setImportErr] = useState('')
  const importDialogRef = useRef<HTMLDialogElement>(null)
  const crownSourceRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (importOpen) importDialogRef.current?.showModal()
  }, [importOpen])

  async function recheckATrust() {
    setCheckingATrust(true)
    try {
      setATrust(await api.atrustCheck())
    } catch {
      /* keep prior state */
    } finally {
      setCheckingATrust(false)
    }
  }

  useEffect(() => {
    if (mode !== 'first') return
    void api.atrustStatus().then((s) => (s.checkedAt ? setATrust(s) : recheckATrust())).catch(() => {})
    void api.probe().then(setChromeOnline).catch(() => setChromeOnline(false))
    const off = api.listenATrust((ev) => setATrust(ev.status))
    return off
  }, [mode])

  const blocked = mode === 'first' && atrust !== null && !atrust.online

  function toggleDay(dayNum: number) {
    setDeliveryDays((prev) => {
      if (prev.includes(dayNum)) {
        if (prev.length <= 1) return prev
        return prev.filter((d) => d !== dayNum)
      }
      return [...prev, dayNum].sort((a, b) => a - b)
    })
  }

  async function pickDir() {
    if (!api.pickLocalDataDir) return
    try {
      const picked = await api.pickLocalDataDir()
      if (picked) setLocalDataDir(picked)
    } catch (e) {
      setError(message(e))
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || blocked) return
    const cleanName = storeName.trim()
    if (!cleanName) {
      setError('请输入门店展示名称')
      return
    }
    if (mode === 'first' && passcode && passcode.length < 4) {
      setError('本机解锁口令至少 4 位，或留空免密直接进入')
      return
    }
    setBusy(true)
    setError('')
    setPhase('waiting')
    try {
      const res = await api.onboardingComplete({
        storeName: cleanName,
        deliveryDays,
        leadDays: 2,
        localDataDir: localDataDir.trim() || undefined,
        passcode: mode === 'first' ? passcode : undefined,
        isAdditionalStore: mode === 'modal',
      })
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      if (mode === 'first' && !reduced) {
        setPhase('entering')
        setFadingForm(true)
        window.setTimeout(() => {
          const rect = crownSourceRef.current?.getBoundingClientRect() ?? null
          onComplete({ ...res, sourceRect: rect })
        }, 260)
      } else {
        onComplete(res)
      }
    } catch (err) {
      setPhase('idle')
      setFadingForm(false)
      setError(message(err))
      setBusy(false)
    }
  }

  async function runImportFromOnboarding() {
    if (importing) return
    setImporting(true)
    setImportErr('')
    try {
      const res = await api.backupImportPackage({
        password: importPassword || undefined,
        fromOnboarding: true,
      })
      if (!res.imported) {
        setImporting(false)
        return
      }
      const nextGate = await api.gate()
      setImportOpen(false)
      onImported?.(nextGate)
    } catch (err) {
      setImportErr(message(err))
    } finally {
      setImporting(false)
    }
  }

  const summary = formatDeliverySummary(deliveryDays)
  const shownDir = localDataDir || defaultLocalDir || '应用默认安全目录'

  return (
    <div className={mode === 'modal' ? 'onbOverlay' : 'onbShell'}>
      <div className={mode === 'modal' ? 'onbSplit modal' : 'onbSplit'}>
        <section className="onbLeft">
          <div className="onbBrand">
            <Mark size={30} />
            <span>Luck Hermes</span>
          </div>
          <div className="onbCrownStage" ref={crownSourceRef} data-crown-source="true">
            <CrownPulseCore
              variant="onboarding"
              progress={null}
              state={blocked ? 'alert' : 'normal'}
              phase={phase}
            />
          </div>
          {mode === 'first' ? (
            <div className="onbEnvFoot">
              <span className={'onbEnvPill ' + (atrust === null ? 'wait' : atrust.online ? 'ok' : 'bad')}>
                <i />
                {atrust === null ? '网络准入检测中' : atrust.online ? '网络准入在线' : '网络准入离线'}
              </span>
              <span className={'onbEnvPill ' + (chromeOnline === undefined ? 'wait' : chromeOnline ? 'ok' : 'muted')}>
                <i />
                {chromeOnline === undefined ? '浏览器检测中' : chromeOnline ? '浏览器在线' : '浏览器未启动'}
              </span>
            </div>
          ) : (
            <div className="onbEnvFoot">
              <span className="onbEnvPill ok">
                <HardDrive />
                独立本地 SQLite 账本
              </span>
            </div>
          )}
        </section>

        <section className={'onbRight' + (fadingForm ? ' fading' : '')}>
          <form className="onbForm" onSubmit={submit}>
            <div className="onbFormHead">
              <div>
                <h1>{mode === 'modal' ? '新建门店' : '创建门店'}</h1>
                <span className="onbTimeTag">约 30 秒</span>
              </div>
              {mode === 'modal' && onCancel && (
                <button
                  type="button"
                  className="quiet"
                  aria-label="关闭新建门店"
                  disabled={busy}
                  onClick={onCancel}
                >
                  <X />
                </button>
              )}
            </div>

            {mode === 'first' && blocked && (
              <div className="atrustGate bad">
                <i />
                <span>
                  <b>网络准入已断开</b>
                  {atrust?.detail && <small>{atrust.detail}</small>}
                </span>
                <button type="button" disabled={checkingATrust} onClick={() => void recheckATrust()}>
                  <RefreshCw className={checkingATrust ? 'animate-spin' : ''} />
                  重新检测
                </button>
              </div>
            )}

            <label className="onbField">
              <span className="onbLabel">门店展示名称</span>
              <input
                autoFocus
                required
                maxLength={64}
                value={storeName}
                disabled={busy}
                placeholder="例如：星河示范店"
                onChange={(e) => {
                  setStoreName(e.target.value)
                  if (error) setError('')
                }}
              />
            </label>

            <div className="onbField">
              <span className="onbLabel">每周到货日</span>
              <div className="onbDaysRow" role="group" aria-label="每周到货日">
                {WEEKDAY_LABELS.map((label, idx) => {
                  const dayNum = idx + 1
                  const active = deliveryDays.includes(dayNum)
                  return (
                    <button
                      key={dayNum}
                      type="button"
                      className={active ? 'onbDayBtn active' : 'onbDayBtn'}
                      aria-pressed={active}
                      disabled={busy}
                      onClick={() => toggleDay(dayNum)}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
              <div className="onbDerived">{summary}</div>
            </div>

            <div className="onbField">
              <span className="onbLabel">本地数据目录</span>
              <div className="onbDirRow">
                <input
                  readOnly
                  value={shownDir}
                  aria-label="本地数据目录"
                  title={shownDir}
                />
                <button type="button" disabled={busy} onClick={() => void pickDir()}>
                  <FolderOpen />
                  更改目录
                </button>
              </div>
            </div>

            {mode === 'first' && (
              <label className="onbField">
                <span className="onbLabel">本机解锁口令（可选）</span>
                <div className="onbPassWrap">
                  <input
                    type={showPass ? 'text' : 'password'}
                    value={passcode}
                    maxLength={1024}
                    disabled={busy}
                    placeholder="留空则下次免密直接进入"
                    onChange={(e) => {
                      setPasscode(e.target.value)
                      if (error) setError('')
                    }}
                  />
                  <button
                    type="button"
                    aria-label="显示或隐藏口令"
                    onClick={() => setShowPass((v) => !v)}
                  >
                    {showPass ? <EyeOff /> : <Eye />}
                  </button>
                </div>
              </label>
            )}

            {error && <div className="onbError" role="alert">{error}</div>}

            <button
              type="submit"
              className="primary onbSubmit"
              disabled={busy || blocked}
            >
              {busy ? '验证中…' : blocked ? '请先恢复网络准入' : '完成并进入'}
              {!busy && !blocked && <ArrowRight />}
            </button>

            {mode === 'first' && (
              <button
                type="button"
                className="onbImportLink"
                disabled={busy || blocked}
                onClick={() => {
                  setImportErr('')
                  setImportPassword('')
                  setImportOpen(true)
                }}
              >
                <Upload />
                已有旧电脑备份？一键导入数据包
              </button>
            )}
          </form>
        </section>
      </div>

      {importOpen && (
        <dialog
          ref={importDialogRef}
          className="onbDialog"
          onCancel={() => { if (!importing) setImportOpen(false) }}
          aria-label="导入数据包恢复"
        >
          <div className="onbDialogHead">
            <h2>导入数据包恢复</h2>
            <button
              type="button"
              className="quiet"
              aria-label="关闭"
              disabled={importing}
              onClick={() => setImportOpen(false)}
            >
              <X />
            </button>
          </div>
          <label className="onbField">
            <span className="onbLabel">迁移口令（免密数据包留空即可）</span>
            <input
              type="password"
              value={importPassword}
              disabled={importing}
              placeholder="输入导出时设置的迁移口令"
              onChange={(e) => setImportPassword(e.target.value)}
            />
          </label>
          {importErr && <div className="onbError" role="alert">{importErr}</div>}
          <div className="onbDialogActions">
            <button type="button" disabled={importing} onClick={() => setImportOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={importing}
              onClick={() => void runImportFromOnboarding()}
            >
              {importing ? '校验并导入中…' : '选择 .lhpkg 数据包'}
            </button>
          </div>
        </dialog>
      )}
    </div>
  )
}
