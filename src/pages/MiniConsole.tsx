import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CloudUpload,
  Copy,
  FileArchive,
  FileSpreadsheet,
  FolderOpen,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Volume2,
  X,
} from 'lucide-react'
import {
  checkMiniDeleteSelection,
  defaultMiniOpsConfig,
  formatMiniBytes,
  formatMiniLinesInput,
  formatMiniUtcToBeijing,
  MINI_OPS_LEVEL_META,
  MINI_REQUIRED_VOICE_FILES,
  parseMiniLinesInput,
  validateMiniStoreName,
  validateMiniVoicePackId,
  validateMiniVoicePackName,
  type MiniBrewPreset,
  type MiniCdk,
  type MiniCdkTtl,
  type MiniCdkType,
  type MiniConfigStatus,
  type MiniDevice,
  type MiniExpiryPreset,
  type MiniHealthResult,
  type MiniOpsConfig,
  type MiniOpsLevel,
  type MiniOpsNotice,
  type MiniRecipeItem,
  type MiniRecipesPayload,
  type MiniVoicePack,
  type MiniVoicePacksPayload,
} from '../../shared/miniConsole'
import { api, message } from '../api'
import type { Notify } from '../chrome'
import { copyText } from '../utils/clipboard'
import './mini-console.css'

type MiniTab = 'auth' | 'recipes' | 'emergency' | 'ops' | 'presets' | 'voices'

type Props = {
  notify: Notify
  openSettings: () => void
}

function todayIso(): string {
  const d = new Date(Date.now() + 8 * 3600000)
  return d.toISOString().slice(0, 10)
}

function shiftIso(days: number): string {
  const d = new Date(Date.now() + 8 * 3600000 + days * 86400000)
  return d.toISOString().slice(0, 10)
}

const CDK_STATUS_LABEL: Record<string, string> = {
  unused: '未激活',
  consumed: '已使用',
  revoked: '已作废',
}

export function MiniConsole({ notify, openSettings }: Props) {
  const [tab, setTab] = useState<MiniTab>('auth')
  const [cfgStatus, setCfgStatus] = useState<MiniConfigStatus>()
  const [ops, setOps] = useState<MiniOpsConfig>(defaultMiniOpsConfig)
  const [opsDirty, setOpsDirty] = useState(false)

  // Tab 1: Auth / Licenses
  const [devices, setDevices] = useState<MiniDevice[]>([])
  const [codes, setCodes] = useState<MiniCdk[]>([])
  const [authLoading, setAuthLoading] = useState(false)
  const [health, setHealth] = useState<MiniHealthResult>()
  const [healthLoading, setHealthLoading] = useState(false)
  const [cdkNote, setCdkNote] = useState('')
  const [cdkType, setCdkType] = useState<MiniCdkType>('single')
  const [cdkTtl, setCdkTtl] = useState<MiniCdkTtl>('7d')
  const [generating, setGenerating] = useState(false)
  const [freshCdk, setFreshCdk] = useState<MiniCdk | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [deviceBusyId, setDeviceBusyId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteModal, setDeleteModal] = useState<
    | { kind: 'blocked'; unrevokedStores: string[] }
    | { kind: 'confirm'; ids: string[]; names: string[] }
    | null
  >(null)
  const deleteDialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (deleteModal) deleteDialogRef.current?.showModal()
  }, [deleteModal])
  const [renameModal, setRenameModal] = useState<{ device: MiniDevice; value: string } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const renameDialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (renameModal) renameDialogRef.current?.showModal()
  }, [renameModal])

  // Tab 2: Recipes
  const [recipeData, setRecipeData] = useState<MiniRecipesPayload | null>(null)
  const [recipeLoading, setRecipeLoading] = useState(false)
  const [recipeError, setRecipeError] = useState('')
  const [recipeCat, setRecipeCat] = useState('全部')
  const [recipeQuery, setRecipeQuery] = useState('')
  const [onlyOverridden, setOnlyOverridden] = useState(false)
  const [editingName, setEditingName] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState({ ice: '', hot: '', note: '' })
  const [recipeSaving, setRecipeSaving] = useState(false)

  // Tab 6: Voice Packs
  const [voiceData, setVoiceData] = useState<MiniVoicePacksPayload | null>(null)
  const [voiceLoading, setVoiceLoading] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const [voiceUploadOpen, setVoiceUploadOpen] = useState(false)
  const [voiceUploadDraft, setVoiceUploadDraft] = useState({
    packId: '',
    name: '',
    subtitle: '',
    sourcePath: '',
    sourceKind: '' as '' | 'dir' | 'zip',
    normalize: true,
  })
  const [voiceUploading, setVoiceUploading] = useState(false)
  const [voiceUploadError, setVoiceUploadError] = useState('')
  const voiceUploadDialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (voiceUploadOpen) voiceUploadDialogRef.current?.showModal()
  }, [voiceUploadOpen])

  const [voiceDeleteTarget, setVoiceDeleteTarget] = useState<MiniVoicePack | null>(null)
  const [voiceDeleting, setVoiceDeleting] = useState(false)
  const voiceDeleteDialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (voiceDeleteTarget) voiceDeleteDialogRef.current?.showModal()
  }, [voiceDeleteTarget])

  // Bottom bar actions
  const [verifying, setVerifying] = useState(false)
  const [savingLocal, setSavingLocal] = useState(false)
  const [pushing, setPushing] = useState(false)
  const [syncReceipt, setSyncReceipt] = useState('')

  const mini = api.mini

  async function refreshConfigAndOps() {
    if (!mini) return
    try {
      const [status, loadedOps] = await Promise.all([mini.getConfig(), mini.loadOpsConfig()])
      setCfgStatus(status)
      setOps(loadedOps)
      setOpsDirty(false)
      if (status.keysReady) {
        void refreshLicenses()
        void refreshVoicePacks()
      }
      if (status.xlsxReady) void refreshRecipes()
    } catch (e) {
      notify(message(e), true)
    }
  }

  useEffect(() => {
    void refreshConfigAndOps()
  }, [])

  async function refreshLicenses() {
    if (!mini?.listLicenses) return
    setAuthLoading(true)
    try {
      const res = await mini.listLicenses()
      setDevices(res.devices)
      setCodes(res.codes)
      setSelectedIds((prev) => prev.filter((id) => res.devices.some((d) => d.device_id === id)))
    } catch (e) {
      notify(message(e), true)
    } finally {
      setAuthLoading(false)
    }
  }

  async function runHealthCheck() {
    if (!mini?.healthCheck) return
    setHealthLoading(true)
    try {
      const res = await mini.healthCheck()
      setHealth(res)
      if (res.ok) notify(`云函数在线 · ${res.latency_ms}ms`)
      else notify(res.error || '云函数异常', true)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setHealthLoading(false)
    }
  }

  async function handleGenerateCdk() {
    if (!mini?.generateCdk) return
    setGenerating(true)
    try {
      const doc = await mini.generateCdk({ cdkType, ttl: cdkTtl, note: cdkNote })
      setFreshCdk(doc)
      setCdkNote('')
      notify(`已生成短码 ${doc.cdk}`)
      void refreshLicenses()
    } catch (e) {
      notify(message(e), true)
    } finally {
      setGenerating(false)
    }
  }

  async function handleRevokeCode(cdkHash: string) {
    if (!mini?.revokeCode) return
    try {
      await mini.revokeCode(cdkHash)
      notify('已作废该授权码')
      void refreshLicenses()
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function handleToggleDevice(dev: MiniDevice) {
    if (!mini) return
    setDeviceBusyId(dev.device_id)
    try {
      if (dev.status === 'revoked') {
        await mini.restoreDevice(dev.device_id)
        notify(`已恢复授权：${dev.store_name || dev.device_id}`)
      } else {
        await mini.revokeDevice(dev.device_id)
        notify(`已下线设备：${dev.store_name || dev.device_id}`)
      }
      await refreshLicenses()
    } catch (e) {
      notify(message(e), true)
    } finally {
      setDeviceBusyId(null)
    }
  }

  async function submitRenameDevice() {
    if (!mini?.renameDevice || !renameModal || renaming) return
    const checked = validateMiniStoreName(renameModal.value)
    if (!checked.ok) {
      notify(checked.error, true)
      return
    }
    const targetId = renameModal.device.device_id
    setRenaming(true)
    try {
      const updated = await mini.renameDevice(targetId, checked.value)
      setRenameModal(null)
      notify(`已更新门店名称：${updated.store_name || checked.value}`)
      await refreshLicenses()
    } catch (e) {
      notify(message(e), true)
    } finally {
      setRenaming(false)
    }
  }

  function handleRequestDeleteSelected() {
    const check = checkMiniDeleteSelection(devices, selectedIds)
    if (!check.validIds.length) {
      notify('请先勾选要删除的设备', true)
      return
    }
    if (!check.allowed) {
      setDeleteModal({ kind: 'blocked', unrevokedStores: check.unrevokedStores })
      return
    }
    const byId = new Map(devices.map((d) => [d.device_id, d]))
    const names = check.validIds.map((id) => byId.get(id)?.store_name || id)
    setDeleteModal({ kind: 'confirm', ids: check.validIds, names })
  }

  async function confirmDeleteDevices() {
    if (!mini?.deleteDevices || deleteModal?.kind !== 'confirm') return
    const ids = deleteModal.ids
    setDeleteModal(null)
    setDeleting(true)
    try {
      const res = await mini.deleteDevices(ids)
      setSelectedIds([])
      notify(`已删除 ${res.count} 台已下线设备记录`)
      await refreshLicenses()
    } catch (e) {
      notify(message(e), true)
      await refreshLicenses()
    } finally {
      setDeleting(false)
    }
  }

  async function refreshVoicePacks() {
    if (!mini?.listVoicePacks) return
    setVoiceLoading(true)
    setVoiceError('')
    try {
      const res = await mini.listVoicePacks()
      setVoiceData(res)
    } catch (e) {
      setVoiceError(message(e))
    } finally {
      setVoiceLoading(false)
    }
  }

  function openVoiceUploadModal() {
    setVoiceUploadError('')
    setVoiceUploadDraft({
      packId: '',
      name: '',
      subtitle: '',
      sourcePath: '',
      sourceKind: '',
      normalize: Boolean(voiceData?.ffmpeg_available),
    })
    setVoiceUploadOpen(true)
  }

  async function pickVoiceSource(kind: 'voiceDir' | 'voiceZip') {
    if (!mini?.pickPath) return
    try {
      const picked = await mini.pickPath(kind)
      if (!picked) return
      setVoiceUploadError('')
      setVoiceUploadDraft((prev) => ({
        ...prev,
        sourcePath: picked,
        sourceKind: kind === 'voiceDir' ? 'dir' : 'zip',
      }))
    } catch (e) {
      setVoiceUploadError(message(e))
    }
  }

  async function submitVoiceUpload() {
    if (!mini?.uploadVoicePack || voiceUploading) return
    const idCheck = validateMiniVoicePackId(voiceUploadDraft.packId)
    if (!idCheck.ok) {
      setVoiceUploadError(idCheck.error)
      return
    }
    const nameCheck = validateMiniVoicePackName(voiceUploadDraft.name)
    if (!nameCheck.ok) {
      setVoiceUploadError(nameCheck.error)
      return
    }
    if (!voiceUploadDraft.sourcePath.trim()) {
      setVoiceUploadError('请先选择包含 14 条 MP3 的文件夹或 .zip 压缩包')
      return
    }
    setVoiceUploading(true)
    setVoiceUploadError('')
    try {
      const res = await mini.uploadVoicePack({
        packId: idCheck.value,
        name: nameCheck.value,
        subtitle: voiceUploadDraft.subtitle.trim(),
        sourcePath: voiceUploadDraft.sourcePath.trim(),
        normalize: Boolean(voiceData?.ffmpeg_available) && voiceUploadDraft.normalize,
      })
      setVoiceData({
        version: res.version,
        updated_at: res.updated_at,
        packs: res.packs,
        ffmpeg_available: res.ffmpeg_available,
      })
      setVoiceUploadOpen(false)
      notify(
        `已上传语音包：${res.pack.name}（${formatMiniBytes(res.pack.sizeBytes)}${res.normalized ? ' · 已响度归一化' : ' · 原样封装'}）`,
      )
    } catch (e) {
      setVoiceUploadError(message(e))
    } finally {
      setVoiceUploading(false)
    }
  }

  async function confirmDeleteVoicePack() {
    if (!mini?.deleteVoicePack || !voiceDeleteTarget || voiceDeleting) return
    const target = voiceDeleteTarget
    setVoiceDeleting(true)
    try {
      const res = await mini.deleteVoicePack(target.id)
      setVoiceData({
        version: res.version,
        updated_at: res.updated_at,
        packs: res.packs,
        ffmpeg_available: res.ffmpeg_available,
      })
      setVoiceDeleteTarget(null)
      notify(`已从云端删除语音包：${target.name}`)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setVoiceDeleting(false)
    }
  }

  async function refreshRecipes() {
    if (!mini?.loadRecipes) return
    setRecipeLoading(true)
    setRecipeError('')
    try {
      const res = await mini.loadRecipes()
      setRecipeData(res)
    } catch (e) {
      setRecipeError(message(e))
    } finally {
      setRecipeLoading(false)
    }
  }

  function startEditRecipe(item: MiniRecipeItem) {
    setEditingName(item.name)
    setEditDraft({
      ice: formatMiniLinesInput(item.ice),
      hot: formatMiniLinesInput(item.hot),
      note: item.note || '',
    })
  }

  async function saveEditRecipe(name: string) {
    if (!mini?.saveRecipeOverride) return
    setRecipeSaving(true)
    try {
      const res = await mini.saveRecipeOverride(name, {
        ice: parseMiniLinesInput(editDraft.ice),
        hot: parseMiniLinesInput(editDraft.hot),
        note: editDraft.note.trim(),
      })
      setRecipeData(res)
      setEditingName(null)
      notify(`已保存精简覆写：${name}`)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setRecipeSaving(false)
    }
  }

  async function resetRecipe(name: string) {
    if (!mini?.resetRecipeOverride) return
    setRecipeSaving(true)
    try {
      const res = await mini.resetRecipeOverride(name)
      setRecipeData(res)
      if (editingName === name) setEditingName(null)
      notify(`已恢复原表配方：${name}`)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setRecipeSaving(false)
    }
  }

  function patchOps(next: MiniOpsConfig) {
    setOps(next)
    setOpsDirty(true)
  }

  async function persistOpsLocal() {
    if (!mini?.saveOpsConfig) return
    try {
      const saved = await mini.saveOpsConfig(ops)
      setOps(saved)
      setOpsDirty(false)
      notify('运营配置已保存至本机')
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function handleVerifyCloud() {
    if (!mini?.verifyCloudReadonly) return
    setVerifying(true)
    try {
      const res = await mini.verifyCloudReadonly()
      const msg = `云端 v${res.version} · ${res.recipe_count} 款配方 · SHA ${res.sha256_prefix}`
      setSyncReceipt(msg)
      notify('云端只读核验通过 · ' + msg)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setVerifying(false)
    }
  }

  async function handleSaveLocalSync() {
    if (!mini?.saveLocalSync) return
    setSavingLocal(true)
    try {
      const res = await mini.saveLocalSync(ops)
      setOpsDirty(false)
      if (res.saved) {
        const msg = `本地已保存 ${res.output_name} · ${res.recipe_count} 款（精简 ${res.overridden_count}）`
        setSyncReceipt(msg)
        notify(msg)
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setSavingLocal(false)
    }
  }

  async function handlePushOss() {
    if (!mini?.pushStoreSync) return
    setPushing(true)
    try {
      const res = await mini.pushStoreSync(ops)
      setOpsDirty(false)
      const msg = `已推送 v${res.version} · ${res.recipe_count} 款（精简 ${res.overridden_count}）· ${(res.size_bytes / 1024).toFixed(1)} KB`
      setSyncReceipt(msg)
      notify(msg)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setPushing(false)
    }
  }

  const filteredRecipes = useMemo(() => {
    const items = recipeData?.recipes ?? []
    const q = recipeQuery.trim().toLowerCase()
    return items.filter((r) => {
      if (onlyOverridden && !r.is_overridden) return false
      if (recipeCat !== '全部' && !r.cats.includes(recipeCat)) return false
      if (q) {
        const hay = `${r.name} ${r.raw_cat} ${r.note} ${(r.ice ?? []).join(' ')} ${(r.hot ?? []).join(' ')}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [recipeData, recipeCat, recipeQuery, onlyOverridden])

  const allChecked = devices.length > 0 && selectedIds.length === devices.length
  const toggleAllDevices = () => setSelectedIds(allChecked ? [] : devices.map((d) => d.device_id))
  const toggleOneDevice = (id: string) =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const activeEm = ops.emergencyNotices[0]
  const emEnabled = !!activeEm

  const toggleEmergency = (on: boolean) => {
    if (!on) {
      patchOps({ ...ops, emergencyNotices: [] })
      return
    }
    patchOps({
      ...ops,
      emergencyNotices: [
        {
          id: `p0_${Date.now()}`,
          level: 'P0',
          startDate: todayIso(),
          expireDate: todayIso(),
          title: '',
          detail: '',
        },
      ],
    })
  }

  const updateEmergency = (patch: Partial<typeof activeEm>) => {
    if (!activeEm) return
    patchOps({ ...ops, emergencyNotices: [{ ...activeEm, ...patch }] })
  }

  const addOpsNotice = () => {
    const next: MiniOpsNotice = {
      id: `ops_${Date.now()}`,
      level: 'launch',
      tag: MINI_OPS_LEVEL_META.launch.tag,
      startDate: todayIso(),
      expireDate: shiftIso(6),
      title: '',
      detail: '',
    }
    patchOps({ ...ops, opsNotices: [next, ...ops.opsNotices] })
  }

  const updateOpsNotice = (idx: number, patch: Partial<MiniOpsNotice>) => {
    patchOps({
      ...ops,
      opsNotices: ops.opsNotices.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    })
  }

  const cleanupExpiredOps = () => {
    const today = todayIso()
    const kept = ops.opsNotices.filter((row) => !row.expireDate || row.expireDate >= today)
    const removed = ops.opsNotices.length - kept.length
    patchOps({ ...ops, opsNotices: kept })
    notify(removed ? `已清理 ${removed} 条过期事项` : '当前无过期事项')
  }

  const moveItem = <T,>(list: T[], idx: number, dir: -1 | 1): T[] => {
    const nextIdx = idx + dir
    if (nextIdx < 0 || nextIdx >= list.length) return list
    const copy = [...list]
    ;[copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]]
    return copy
  }

  const updateBrew = (next: MiniBrewPreset[]) => patchOps({ ...ops, presets: { ...ops.presets, brew: next } })
  const updateExpiry = (next: MiniExpiryPreset[]) => patchOps({ ...ops, presets: { ...ops.presets, expiry: next } })

  return (
    <div className="miniPage">
      <div className="miniHead">
        <div className="miniTitleGroup">
          <h1>单屏机控制台</h1>
          <div className="miniTabs" role="tablist" aria-label="单屏机模块">
            {(
              [
                ['auth', '门店授权'],
                ['recipes', '在售配方'],
                ['emergency', '紧急插播'],
                ['ops', '本周运营'],
                ['presets', '快捷与红线'],
                ['voices', '语音包管理'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={tab === id ? 'active' : ''}
                onClick={() => setTab(id)}
              >
                {label}
                {id === 'recipes' && (recipeData?.overridden_count ?? 0) > 0 && (
                  <em>{recipeData!.overridden_count}</em>
                )}
                {id === 'voices' && (voiceData?.packs.length ?? 0) > 0 && (
                  <em>{voiceData!.packs.length}</em>
                )}
                {id === 'emergency' && emEnabled && <i className="miniDotRed" />}
              </button>
            ))}
          </div>
        </div>
        <div className="miniHeadActions">
          {opsDirty && (
            <button type="button" onClick={() => void persistOpsLocal()}>
              <Save />
              保存草稿
            </button>
          )}
          <button type="button" className="quiet" onClick={openSettings}>
            <Settings2 />
            配置路径
          </button>
        </div>
      </div>

      {/* Tab 1: 门店授权 */}
      {tab === 'auth' && (
        <div className="miniBody">
          {!cfgStatus?.keysReady ? (
            <section className="miniGuideCard">
              <KeyRound />
              <div>
                <h2>尚未配置单屏机密钥目录</h2>
                <p>在系统设置中选择外部密钥目录（含 oss-keys.txt 与 fc-config.txt）后即可管理门店短码与设备。</p>
                <button type="button" className="primary" onClick={openSettings}>
                  <Settings2 />
                  前往系统设置
                </button>
              </div>
            </section>
          ) : (
            <>
              <section className="miniCard miniIssuerBar">
                <div className="miniIssuerLeft">
                  <input
                    className="miniNoteInput"
                    value={cdkNote}
                    maxLength={80}
                    placeholder="备注（如：新开门店）"
                    onChange={(e) => setCdkNote(e.target.value)}
                  />
                  <div className="miniSeg" role="group" aria-label="授权码类型">
                    {(
                      [
                        ['single', '一次性门店码'],
                        ['admin_multi', '管理员测试码'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={cdkType === val}
                        onClick={() => setCdkType(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="miniSeg" role="group" aria-label="有效期">
                    {(
                      [
                        ['24h', '24小时'],
                        ['7d', '7天'],
                        ['never', '长期'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={cdkTtl === val}
                        onClick={() => setCdkTtl(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="primary"
                    disabled={generating}
                    onClick={() => void handleGenerateCdk()}
                  >
                    {generating ? <LoaderCircle className="animate-spin" /> : <Plus />}
                    生成 XXX-XXX
                  </button>
                </div>
                <div className="miniIssuerRight">
                  <button
                    type="button"
                    disabled={healthLoading}
                    onClick={() => void runHealthCheck()}
                  >
                    <span className={'miniLamp ' + (health ? (health.ok ? 'ok' : 'bad') : 'idle')} />
                    <Activity />
                    {health ? (health.ok ? `在线 ${health.latency_ms}ms` : '异常') : '云函数体检'}
                  </button>
                  <button
                    type="button"
                    disabled={authLoading}
                    onClick={() => void refreshLicenses()}
                  >
                    <RefreshCw className={authLoading ? 'animate-spin' : ''} />
                    刷新
                  </button>
                </div>
              </section>

              {freshCdk && (
                <section className="miniFreshBanner" role="status">
                  <div className="miniFreshCode">
                    <span>新生成短码</span>
                    <strong>{freshCdk.cdk}</strong>
                    <small>
                      {freshCdk.type === 'admin_multi' ? '管理员测试码' : '一次性门店码'} ·{' '}
                      {freshCdk.expires_at ? `过期 ${formatMiniUtcToBeijing(freshCdk.expires_at)}` : '长期有效'}
                    </small>
                  </div>
                  <div className="miniFreshActions">
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void copyText(freshCdk.cdk).then(() => notify('短码已复制'))}
                    >
                      <Copy />
                      复制短码
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      aria-label="关闭短码提示"
                      onClick={() => setFreshCdk(null)}
                    >
                      <X />
                    </button>
                  </div>
                </section>
              )}

              <section className="miniCard">
                <div className="miniSectionHead">
                  <h2>
                    已激活设备 <em className="mono">{devices.length}</em>
                  </h2>
                  <div className="miniBulkActions">
                    {selectedIds.length > 0 && <span className="miniSelectedCount">已选 {selectedIds.length} 台</span>}
                    <button
                      type="button"
                      className="miniDangerBtn"
                      disabled={!selectedIds.length || deleting}
                      onClick={handleRequestDeleteSelected}
                    >
                      <Trash2 />
                      {deleting ? '删除中…' : '删除选中设备'}
                    </button>
                  </div>
                </div>
                <div className="miniTableWrap">
                  <table className="miniTable">
                    <thead>
                      <tr>
                        <th className="colCheck">
                          <input
                            type="checkbox"
                            aria-label="全选设备"
                            checked={allChecked}
                            disabled={!devices.length}
                            onChange={toggleAllDevices}
                          />
                        </th>
                        <th>门店名称</th>
                        <th>状态</th>
                        <th>类型</th>
                        <th>CDK</th>
                        <th>机型 / 系统</th>
                        <th>App 版本</th>
                        <th>首次激活</th>
                        <th>最近在线</th>
                        <th className="colOps">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {!devices.length ? (
                        <tr>
                          <td colSpan={10} className="miniEmptyCell">
                            {authLoading ? '加载设备列表中…' : '暂无已激活设备'}
                          </td>
                        </tr>
                      ) : (
                        devices.map((dev) => {
                          const revoked = dev.status === 'revoked'
                          return (
                            <tr key={dev.device_id} className={revoked ? 'isRevoked' : ''}>
                              <td className="colCheck">
                                <input
                                  type="checkbox"
                                  aria-label={`勾选 ${dev.store_name || dev.device_id}`}
                                  checked={selectedIds.includes(dev.device_id)}
                                  onChange={() => toggleOneDevice(dev.device_id)}
                                />
                              </td>
                              <td className="fontStrong">{dev.store_name || '未命名门店'}</td>
                              <td>
                                <span className={'miniPill ' + (revoked ? 'red' : 'ok')}>
                                  {revoked ? '已下线' : '在线授权'}
                                </span>
                              </td>
                              <td>{dev.cdk_type === 'admin_multi' ? '管理员' : '门店'}</td>
                              <td className="mono">{dev.cdk_display || '—'}</td>
                              <td>
                                {[dev.device_model, dev.os_version].filter(Boolean).join(' / ') || '—'}
                              </td>
                              <td className="mono">{dev.app_version || '—'}</td>
                              <td className="mono">{formatMiniUtcToBeijing(dev.activated_at)}</td>
                              <td className="mono">{formatMiniUtcToBeijing(dev.last_seen_at)}</td>
                              <td className="colOps">
                                <div className="miniRowBtns">
                                  <button
                                    type="button"
                                    className="miniBtnSubtle"
                                    disabled={deviceBusyId === dev.device_id || renaming}
                                    onClick={() => setRenameModal({ device: dev, value: dev.store_name || '' })}
                                  >
                                    改名
                                  </button>
                                  <button
                                    type="button"
                                    className={revoked ? 'miniBtnSubtle' : 'miniBtnWarn'}
                                    disabled={deviceBusyId === dev.device_id}
                                    onClick={() => void handleToggleDevice(dev)}
                                  >
                                    {revoked ? '恢复授权' : '下线（转单机）'}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="miniCard">
                <div className="miniSectionHead">
                  <h2>
                    CDK 台账 <em className="mono">{codes.length}</em>
                  </h2>
                </div>
                <div className="miniTableWrap">
                  <table className="miniTable">
                    <thead>
                      <tr>
                        <th>CDK</th>
                        <th>类型</th>
                        <th>状态</th>
                        <th>备注</th>
                        <th>过期时间</th>
                        <th>使用情况</th>
                        <th className="colOps">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {!codes.length ? (
                        <tr>
                          <td colSpan={7} className="miniEmptyCell">
                            {authLoading ? '加载台账中…' : '暂无授权码记录'}
                          </td>
                        </tr>
                      ) : (
                        codes.map((c) => {
                          const canRevoke =
                            c.status !== 'revoked' && !(c.type === 'single' && c.status === 'consumed')
                          return (
                            <tr key={c.cdk_hash} className={c.status === 'revoked' ? 'isRevoked' : ''}>
                              <td className="mono fontStrong">{c.cdk || c.cdk_display}</td>
                              <td>{c.type === 'admin_multi' ? '管理员测试码' : '一次性门店码'}</td>
                              <td>
                                <span
                                  className={
                                    'miniPill ' +
                                    (c.status === 'unused'
                                      ? 'ok'
                                      : c.status === 'revoked'
                                        ? 'red'
                                        : 'neutral')
                                  }
                                >
                                  {CDK_STATUS_LABEL[c.status] || c.status}
                                </span>
                              </td>
                              <td>{c.note || '—'}</td>
                              <td className="mono">
                                {c.expires_at ? formatMiniUtcToBeijing(c.expires_at) : '长期'}
                              </td>
                              <td className="mono">
                                {c.consumed_at ? formatMiniUtcToBeijing(c.consumed_at) : '未使用'}
                              </td>
                              <td className="colOps">
                                <div className="miniRowBtns">
                                  <button
                                    type="button"
                                    className="miniBtnSubtle"
                                    onClick={() =>
                                      void copyText(c.cdk || c.cdk_display).then(() => notify('已复制授权码'))
                                    }
                                  >
                                    <Copy />
                                    复制
                                  </button>
                                  {canRevoke && (
                                    <button
                                      type="button"
                                      className="miniBtnWarn"
                                      onClick={() => void handleRevokeCode(c.cdk_hash)}
                                    >
                                      作废
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {/* Tab 2: 在售配方（非破坏性内联精修） */}
      {tab === 'recipes' && (
        <div className="miniBody">
          {!cfgStatus?.xlsxReady ? (
            <section className="miniGuideCard">
              <FileSpreadsheet />
              <div>
                <h2>尚未配置在售配方表 (.xlsx)</h2>
                <p>在系统设置中选择 03_当前在售速查表 所在的 .xlsx（只读解析，绝不写回原表）。</p>
                <button type="button" className="primary" onClick={openSettings}>
                  <Settings2 />
                  前往系统设置
                </button>
              </div>
            </section>
          ) : (
            <section className="miniCard">
              <div className="miniRecipeToolbar">
                <div className="miniCatPills" role="group" aria-label="配方分类">
                  {['全部', ...(recipeData?.categories ?? [])].map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      aria-pressed={recipeCat === cat}
                      onClick={() => setRecipeCat(cat)}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
                <div className="miniRecipeControls">
                  <div className="miniSearchBox">
                    <Search />
                    <input
                      value={recipeQuery}
                      placeholder="搜饮品 / 配方 / 备注"
                      onChange={(e) => setRecipeQuery(e.target.value)}
                    />
                    {recipeQuery && (
                      <button
                        type="button"
                        className="quiet"
                        aria-label="清空搜索"
                        onClick={() => setRecipeQuery('')}
                      >
                        <X />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className={'miniTogglePill ' + (onlyOverridden ? 'on' : '')}
                    aria-pressed={onlyOverridden}
                    onClick={() => setOnlyOverridden((v) => !v)}
                  >
                    仅看已精简
                  </button>
                  <span className="miniStatsText mono">
                    共 {recipeData?.total ?? 0} 款 · 已精简 {recipeData?.overridden_count ?? 0} 款
                  </span>
                  <button type="button" disabled={recipeLoading} onClick={() => void refreshRecipes()}>
                    <RefreshCw className={recipeLoading ? 'animate-spin' : ''} />
                    重载
                  </button>
                </div>
              </div>

              {recipeError && (
                <div className="miniAlert bad" role="alert">
                  <AlertTriangle />
                  {recipeError}
                </div>
              )}

              <div className="miniTableWrap">
                <table className="miniTable miniRecipeTable">
                  <thead>
                    <tr>
                      <th>大类</th>
                      <th>饮品名称</th>
                      <th>冰饮配方</th>
                      <th>热饮配方</th>
                      <th>备注</th>
                      <th className="colOps">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!filteredRecipes.length ? (
                      <tr>
                        <td colSpan={6} className="miniEmptyCell">
                          {recipeLoading ? '正在只读解析 .xlsx…' : '无匹配配方'}
                        </td>
                      </tr>
                    ) : (
                      filteredRecipes.map((rec) => {
                        const isEditing = editingName === rec.name
                        return (
                          <tr key={rec.name} className={rec.is_overridden ? 'isOverridden' : ''}>
                            <td>
                              <span className="miniPill neutral">{rec.cats.join(' · ')}</span>
                            </td>
                            <td className="fontStrong">
                              <div className="miniDrinkCell">
                                <span>{rec.name}</span>
                                {rec.is_overridden && <span className="miniPill red">已精简</span>}
                              </div>
                            </td>
                            {isEditing ? (
                              <>
                                <td>
                                  <textarea
                                    className="miniCellEditor"
                                    rows={3}
                                    value={editDraft.ice}
                                    placeholder="每行一步，留空表示无冰饮"
                                    onChange={(e) => setEditDraft({ ...editDraft, ice: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <textarea
                                    className="miniCellEditor"
                                    rows={3}
                                    value={editDraft.hot}
                                    placeholder="每行一步，留空表示无热饮"
                                    onChange={(e) => setEditDraft({ ...editDraft, hot: e.target.value })}
                                  />
                                </td>
                                <td>
                                  <textarea
                                    className="miniCellEditor"
                                    rows={2}
                                    value={editDraft.note}
                                    placeholder="备注"
                                    onChange={(e) => setEditDraft({ ...editDraft, note: e.target.value })}
                                  />
                                </td>
                                <td className="colOps">
                                  <div className="miniRowBtns">
                                    <button
                                      type="button"
                                      className="primary miniBtnSm"
                                      disabled={recipeSaving}
                                      onClick={() => void saveEditRecipe(rec.name)}
                                    >
                                      <Check />
                                      保存
                                    </button>
                                    <button
                                      type="button"
                                      className="miniBtnSubtle"
                                      disabled={recipeSaving}
                                      onClick={() => setEditingName(null)}
                                    >
                                      取消
                                    </button>
                                  </div>
                                </td>
                              </>
                            ) : (
                              <>
                                <td
                                  className="miniRecipeCell"
                                  title={
                                    rec.is_overridden
                                      ? `原表：${formatMiniLinesInput(rec.original.ice) || '无'}`
                                      : '点击编辑'
                                  }
                                  onClick={() => startEditRecipe(rec)}
                                >
                                  {rec.ice ? rec.ice.join(' ｜ ') : <span className="muted">—</span>}
                                </td>
                                <td
                                  className="miniRecipeCell"
                                  title={
                                    rec.is_overridden
                                      ? `原表：${formatMiniLinesInput(rec.original.hot) || '无'}`
                                      : '点击编辑'
                                  }
                                  onClick={() => startEditRecipe(rec)}
                                >
                                  {rec.hot ? rec.hot.join(' ｜ ') : <span className="muted">—</span>}
                                </td>
                                <td
                                  className="miniRecipeCell"
                                  title={
                                    rec.is_overridden ? `原表：${rec.original.note || '无'}` : '点击编辑'
                                  }
                                  onClick={() => startEditRecipe(rec)}
                                >
                                  {rec.note || <span className="muted">—</span>}
                                </td>
                                <td className="colOps">
                                  <div className="miniRowBtns">
                                    <button
                                      type="button"
                                      className="miniBtnSubtle"
                                      onClick={() => startEditRecipe(rec)}
                                    >
                                      <Pencil />
                                      精修
                                    </button>
                                    {rec.is_overridden && (
                                      <button
                                        type="button"
                                        className="miniBtnWarn"
                                        disabled={recipeSaving}
                                        onClick={() => void resetRecipe(rec.name)}
                                      >
                                        <RotateCcw />
                                        恢复原表
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </>
                            )}
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* Tab 3: 紧急插播 */}
      {tab === 'emergency' && (
        <div className="miniBody">
          <section className="miniCard miniFormCard">
            <div className="miniSectionHead">
              <h2>P0 紧急插播</h2>
              <button
                type="button"
                role="switch"
                aria-checked={emEnabled}
                className={'miniSwitch ' + (emEnabled ? 'on' : '')}
                onClick={() => toggleEmergency(!emEnabled)}
              >
                <i />
                {emEnabled ? '已启用插播' : '未启用'}
              </button>
            </div>
            {emEnabled && activeEm ? (
              <div className="miniEmForm">
                <div className="miniFormRow">
                  <label className="grow">
                    标题
                    <input
                      value={activeEm.title}
                      maxLength={80}
                      placeholder="例如：临时停售 / 紧急调整"
                      onChange={(e) => updateEmergency({ title: e.target.value })}
                    />
                  </label>
                  <label>
                    生效日
                    <input
                      type="date"
                      value={activeEm.startDate}
                      onChange={(e) => updateEmergency({ startDate: e.target.value })}
                    />
                  </label>
                  <label>
                    失效日
                    <input
                      type="date"
                      value={activeEm.expireDate}
                      onChange={(e) => updateEmergency({ expireDate: e.target.value })}
                    />
                  </label>
                </div>
                <div className="miniQuickDays">
                  {[
                    [0, '仅今日'],
                    [2, '近 3 天'],
                    [6, '近 7 天'],
                  ].map(([offset, label]) => (
                    <button
                      key={String(offset)}
                      type="button"
                      className="miniBtnSubtle"
                      onClick={() =>
                        updateEmergency({ startDate: todayIso(), expireDate: shiftIso(Number(offset)) })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <label>
                  插播正文
                  <textarea
                    rows={4}
                    value={activeEm.detail}
                    placeholder="填写门店单屏机醒目提醒正文"
                    onChange={(e) => updateEmergency({ detail: e.target.value })}
                  />
                </label>
              </div>
            ) : (
              <div className="miniEmptyBlock">当前无紧急插播，打开右上角开关即可编排 P0 插播内容。</div>
            )}
          </section>
        </div>
      )}

      {/* Tab 4: 本周运营 */}
      {tab === 'ops' && (
        <div className="miniBody">
          <section className="miniCard">
            <div className="miniSectionHead">
              <h2>
                本周运营事务 <em className="mono">{ops.opsNotices.length}</em>
              </h2>
              <div className="miniBulkActions">
                <button type="button" onClick={cleanupExpiredOps}>
                  <Trash2 />
                  清理过期项
                </button>
                <button type="button" className="primary" onClick={addOpsNotice}>
                  <Plus />
                  新增事项
                </button>
              </div>
            </div>
            {!ops.opsNotices.length ? (
              <div className="miniEmptyBlock">暂无本周运营事务</div>
            ) : (
              <div className="miniOpsList">
                {ops.opsNotices.map((row, idx) => (
                  <div className="miniOpsItem" key={row.id}>
                    <div className="miniFormRow">
                      <div className="miniSeg" role="group" aria-label="事项状态">
                        {(['launch', 'natural', 'cutoff', 'normal'] as MiniOpsLevel[]).map((lvl) => (
                          <button
                            key={lvl}
                            type="button"
                            aria-pressed={row.level === lvl}
                            onClick={() =>
                              updateOpsNotice(idx, { level: lvl, tag: MINI_OPS_LEVEL_META[lvl].tag })
                            }
                          >
                            {MINI_OPS_LEVEL_META[lvl].tag}
                          </button>
                        ))}
                      </div>
                      <label>
                        生效日
                        <input
                          type="date"
                          value={row.startDate}
                          onChange={(e) => updateOpsNotice(idx, { startDate: e.target.value })}
                        />
                      </label>
                      <label>
                        失效日
                        <input
                          type="date"
                          value={row.expireDate}
                          onChange={(e) => updateOpsNotice(idx, { expireDate: e.target.value })}
                        />
                      </label>
                      <button
                        type="button"
                        className="quiet miniIconDanger"
                        aria-label="删除事项"
                        onClick={() =>
                          patchOps({ ...ops, opsNotices: ops.opsNotices.filter((_, i) => i !== idx) })
                        }
                      >
                        <Trash2 />
                      </button>
                    </div>
                    <div className="miniFormRow">
                      <input
                        className="grow"
                        value={row.title}
                        placeholder="事项标题"
                        onChange={(e) => updateOpsNotice(idx, { title: e.target.value })}
                      />
                      <input
                        className="grow"
                        value={row.detail}
                        placeholder="执行动作与备注"
                        onChange={(e) => updateOpsNotice(idx, { detail: e.target.value })}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Tab 5: 快捷与红线 */}
      {tab === 'presets' && (
        <div className="miniBody miniPresetGrid">
          <section className="miniCard">
            <div className="miniSectionHead">
              <h2>
                茶汤快捷（茶） <em className="mono">{ops.presets.brew.length}</em>
              </h2>
              <button
                type="button"
                onClick={() =>
                  updateBrew([
                    ...ops.presets.brew,
                    { name: '', brewMinutes: 8, expiryMinutes: 240, status: 'active' },
                  ])
                }
              >
                <Plus />
                新增茶汤
              </button>
            </div>
            <div className="miniPresetList">
              {ops.presets.brew.map((b, idx) => (
                <div className="miniPresetRow" key={idx}>
                  <input
                    className="grow"
                    value={b.name}
                    placeholder="茶名"
                    onChange={(e) =>
                      updateBrew(
                        ops.presets.brew.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)),
                      )
                    }
                  />
                  <label className="miniNumField">
                    泡
                    <input
                      type="number"
                      min={1}
                      value={b.brewMinutes}
                      onChange={(e) =>
                        updateBrew(
                          ops.presets.brew.map((x, i) =>
                            i === idx ? { ...x, brewMinutes: Number(e.target.value) || 1 } : x,
                          ),
                        )
                      }
                    />
                    分
                  </label>
                  <label className="miniNumField">
                    效
                    <input
                      type="number"
                      min={1}
                      value={b.expiryMinutes}
                      onChange={(e) =>
                        updateBrew(
                          ops.presets.brew.map((x, i) =>
                            i === idx ? { ...x, expiryMinutes: Number(e.target.value) || 1 } : x,
                          ),
                        )
                      }
                    />
                    分
                  </label>
                  <button
                    type="button"
                    className={'miniPillBtn ' + (b.status === 'cutoff' ? 'red' : '')}
                    onClick={() =>
                      updateBrew(
                        ops.presets.brew.map((x, i) =>
                          i === idx ? { ...x, status: x.status === 'cutoff' ? 'active' : 'cutoff' } : x,
                        ),
                      )
                    }
                  >
                    {b.status === 'cutoff' ? '一刀切' : '正常'}
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    aria-label="上移"
                    disabled={idx === 0}
                    onClick={() => updateBrew(moveItem(ops.presets.brew, idx, -1))}
                  >
                    <ArrowUp />
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    aria-label="下移"
                    disabled={idx === ops.presets.brew.length - 1}
                    onClick={() => updateBrew(moveItem(ops.presets.brew, idx, 1))}
                  >
                    <ArrowDown />
                  </button>
                  <button
                    type="button"
                    className="quiet miniIconDanger"
                    aria-label="删除茶汤"
                    onClick={() => updateBrew(ops.presets.brew.filter((_, i) => i !== idx))}
                  >
                    <Trash2 />
                  </button>
                </div>
              ))}
            </div>

            <div className="miniSectionHead miniSubHead">
              <h2>
                小料快捷（料） <em className="mono">{ops.presets.expiry.length}</em>
              </h2>
              <button
                type="button"
                onClick={() =>
                  updateExpiry([
                    ...ops.presets.expiry,
                    { name: '', minutes: 240, category: 'solid', status: 'active' },
                  ])
                }
              >
                <Plus />
                新增小料
              </button>
            </div>
            <div className="miniPresetList">
              {ops.presets.expiry.map((ex, idx) => (
                <div className="miniPresetRow" key={idx}>
                  <input
                    className="grow"
                    value={ex.name}
                    placeholder="小料名"
                    onChange={(e) =>
                      updateExpiry(
                        ops.presets.expiry.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)),
                      )
                    }
                  />
                  <label className="miniNumField">
                    效
                    <input
                      type="number"
                      min={1}
                      value={ex.minutes}
                      onChange={(e) =>
                        updateExpiry(
                          ops.presets.expiry.map((x, i) =>
                            i === idx ? { ...x, minutes: Number(e.target.value) || 1 } : x,
                          ),
                        )
                      }
                    />
                    分
                  </label>
                  <button
                    type="button"
                    className="miniPillBtn"
                    onClick={() =>
                      updateExpiry(
                        ops.presets.expiry.map((x, i) =>
                          i === idx ? { ...x, category: x.category === 'tea' ? 'solid' : 'tea' } : x,
                        ),
                      )
                    }
                  >
                    {ex.category === 'tea' ? '茶汤' : '小料'}
                  </button>
                  <button
                    type="button"
                    className={'miniPillBtn ' + (ex.status === 'cutoff' ? 'red' : '')}
                    onClick={() =>
                      updateExpiry(
                        ops.presets.expiry.map((x, i) =>
                          i === idx ? { ...x, status: x.status === 'cutoff' ? 'active' : 'cutoff' } : x,
                        ),
                      )
                    }
                  >
                    {ex.status === 'cutoff' ? '一刀切' : '正常'}
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    aria-label="上移"
                    disabled={idx === 0}
                    onClick={() => updateExpiry(moveItem(ops.presets.expiry, idx, -1))}
                  >
                    <ArrowUp />
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    aria-label="下移"
                    disabled={idx === ops.presets.expiry.length - 1}
                    onClick={() => updateExpiry(moveItem(ops.presets.expiry, idx, 1))}
                  >
                    <ArrowDown />
                  </button>
                  <button
                    type="button"
                    className="quiet miniIconDanger"
                    aria-label="删除小料"
                    onClick={() => updateExpiry(ops.presets.expiry.filter((_, i) => i !== idx))}
                  >
                    <Trash2 />
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="miniCard">
            <div className="miniSectionHead">
              <h2>
                闭店红线清单 <em className="mono">{ops.closingChecklist.length}</em>
              </h2>
              <button
                type="button"
                onClick={() =>
                  patchOps({
                    ...ops,
                    closingChecklist: [...ops.closingChecklist, { id: `cl_${Date.now()}`, text: '' }],
                  })
                }
              >
                <Plus />
                新增红线
              </button>
            </div>
            <div className="miniPresetList">
              {ops.closingChecklist.map((item, idx) => (
                <div className="miniPresetRow" key={item.id}>
                  <input
                    className="grow"
                    value={item.text}
                    placeholder="输入闭店检查项"
                    onChange={(e) =>
                      patchOps({
                        ...ops,
                        closingChecklist: ops.closingChecklist.map((x, i) =>
                          i === idx ? { ...x, text: e.target.value } : x,
                        ),
                      })
                    }
                  />
                  <button
                    type="button"
                    className="quiet"
                    aria-label="上移"
                    disabled={idx === 0}
                    onClick={() =>
                      patchOps({ ...ops, closingChecklist: moveItem(ops.closingChecklist, idx, -1) })
                    }
                  >
                    <ArrowUp />
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    aria-label="下移"
                    disabled={idx === ops.closingChecklist.length - 1}
                    onClick={() =>
                      patchOps({ ...ops, closingChecklist: moveItem(ops.closingChecklist, idx, 1) })
                    }
                  >
                    <ArrowDown />
                  </button>
                  <button
                    type="button"
                    className="quiet miniIconDanger"
                    aria-label="删除红线"
                    onClick={() =>
                      patchOps({
                        ...ops,
                        closingChecklist: ops.closingChecklist.filter((_, i) => i !== idx),
                      })
                    }
                  >
                    <Trash2 />
                  </button>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* Tab 6: 语音包管理 */}
      {tab === 'voices' && (
        <div className="miniBody">
          {!cfgStatus?.keysReady ? (
            <div className="miniGuideCard">
              <Volume2 />
              <div>
                <h2>尚未配置阿里云 OSS 密钥目录</h2>
                <p>请先在「系统设置 → 单屏机控制台配置」选择包含 oss-keys.txt 的密钥目录，即可查看、上传或删除云端语音包。</p>
                <button type="button" className="primary" onClick={openSettings}>
                  前往系统设置
                </button>
              </div>
            </div>
          ) : (
            <section className="miniCard">
              <div className="miniSectionHead">
                <div className="miniVoiceHeadMeta">
                  <h2>
                    云端语音包 <em className="mono">{voiceData?.packs.length ?? 0}</em>
                  </h2>
                  <span className="miniPill neutral mono">
                    清单 {voiceData?.version ? `v${voiceData.version}` : '未初始化'}
                  </span>
                  {voiceData && (
                    <span className={'miniPill ' + (voiceData.ffmpeg_available ? 'ok' : 'neutral')}>
                      {voiceData.ffmpeg_available ? 'ffmpeg 就绪' : '无 ffmpeg（仅原样封装）'}
                    </span>
                  )}
                </div>
                <div className="miniBulkActions">
                  <button
                    type="button"
                    disabled={voiceLoading}
                    onClick={() => void refreshVoicePacks()}
                  >
                    <RefreshCw className={voiceLoading ? 'animate-spin' : ''} />
                    刷新列表
                  </button>
                  <button
                    type="button"
                    className="primary"
                    onClick={openVoiceUploadModal}
                  >
                    <Plus />
                    上传新语音包
                  </button>
                </div>
              </div>

              {voiceError && (
                <div className="miniInlineAlert">
                  <AlertTriangle />
                  <span>{voiceError}</span>
                </div>
              )}

              <div className="miniTableWrap">
                <table className="miniTable">
                  <thead>
                    <tr>
                      <th>语音包名称</th>
                      <th>英文 ID</th>
                      <th>体积</th>
                      <th>SHA-256 摘要</th>
                      <th className="colOps">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!(voiceData?.packs.length) ? (
                      <tr>
                        <td colSpan={5} className="miniEmptyCell">
                          {voiceLoading ? '读取云端语音清单中…' : '云端暂无语音包，点击右上角「上传新语音包」发布'}
                        </td>
                      </tr>
                    ) : (
                      voiceData.packs.map((pack) => (
                        <tr key={pack.id}>
                          <td>
                            <div className="fontStrong">{pack.name}</div>
                            {pack.desc && <div className="miniVoiceSub">{pack.desc}</div>}
                          </td>
                          <td className="mono">{pack.id}</td>
                          <td className="mono">{formatMiniBytes(pack.sizeBytes)}</td>
                          <td className="mono" title={pack.sha256}>
                            {pack.sha256 ? pack.sha256.slice(0, 16) : '—'}
                          </td>
                          <td className="colOps">
                            <button
                              type="button"
                              className="miniBtnWarn"
                              disabled={voiceDeleting}
                              onClick={() => setVoiceDeleteTarget(pack)}
                            >
                              删除
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* 底部常驻推送状态栏 */}
      <footer className="miniPushBar">
        <div className="miniPushMeta">
          <span className="miniFileChip">
            <FileSpreadsheet />
            {cfgStatus?.xlsxReady ? cfgStatus.xlsxFileName : '未配置配方表'}
          </span>
          <span className="mono miniOverlayStat">
            已精简 {recipeData?.overridden_count ?? 0} 款
          </span>
          {syncReceipt && <span className="miniReceipt">{syncReceipt}</span>}
        </div>
        <div className="miniPushActions">
          <button
            type="button"
            disabled={!cfgStatus?.keysReady || verifying}
            onClick={() => void handleVerifyCloud()}
          >
            {verifying ? <LoaderCircle className="animate-spin" /> : <ShieldCheck />}
            云端只读核验
          </button>
          <button
            type="button"
            disabled={!cfgStatus?.xlsxReady || savingLocal}
            onClick={() => void handleSaveLocalSync()}
          >
            {savingLocal ? <LoaderCircle className="animate-spin" /> : <Save />}
            仅保存本地 JSON
          </button>
          <button
            type="button"
            className="primary"
            disabled={!cfgStatus?.keysReady || !cfgStatus?.xlsxReady || pushing}
            onClick={() => void handlePushOss()}
          >
            {pushing ? <LoaderCircle className="animate-spin" /> : <CloudUpload />}
            {pushing ? '推送中…' : '保存并推送到阿里云 OSS'}
          </button>
        </div>
      </footer>

      {/* 上传新语音包弹窗 */}
      {voiceUploadOpen && (() => {
        const idCheck = validateMiniVoicePackId(voiceUploadDraft.packId)
        const nameCheck = validateMiniVoicePackName(voiceUploadDraft.name)
        const ffmpegOk = Boolean(voiceData?.ffmpeg_available)
        const shortSource = voiceUploadDraft.sourcePath
          ? voiceUploadDraft.sourcePath.split(/[\\/]/).filter(Boolean).pop() || voiceUploadDraft.sourcePath
          : ''
        const canSubmit = idCheck.ok && nameCheck.ok && Boolean(voiceUploadDraft.sourcePath.trim()) && !voiceUploading
        return (
          <dialog
            ref={voiceUploadDialogRef}
            className="miniDialog miniVoiceDialog"
            onCancel={() => { if (!voiceUploading) setVoiceUploadOpen(false) }}
            aria-label="上传新语音包"
          >
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void submitVoiceUpload()
              }}
            >
              <div className="miniDialogHead">
                <h2>
                  <Volume2 />
                  上传新语音包
                </h2>
                <button
                  type="button"
                  className="quiet"
                  aria-label="关闭"
                  disabled={voiceUploading}
                  onClick={() => setVoiceUploadOpen(false)}
                >
                  <X />
                </button>
              </div>

              <div className="miniVoiceSourceRow">
                <button
                  type="button"
                  disabled={voiceUploading}
                  onClick={() => void pickVoiceSource('voiceDir')}
                >
                  <FolderOpen />
                  选择 14 条 MP3 文件夹
                </button>
                <button
                  type="button"
                  disabled={voiceUploading}
                  onClick={() => void pickVoiceSource('voiceZip')}
                >
                  <FileArchive />
                  选择 .zip 压缩包
                </button>
              </div>
              <div className="miniVoicePicked">
                {shortSource ? (
                  <>
                    <span className="miniPill ok">{voiceUploadDraft.sourceKind === 'zip' ? 'ZIP' : '文件夹'}</span>
                    <span className="mono">{shortSource}</span>
                  </>
                ) : (
                  <span className="miniVoicePlaceholder">尚未选择来源文件夹或 .zip 压缩包</span>
                )}
              </div>

              <div className="miniVoiceGrid">
                <label className="miniRenameField">
                  <span>显示名称</span>
                  <input
                    maxLength={24}
                    value={voiceUploadDraft.name}
                    placeholder="例如：沉稳男声"
                    disabled={voiceUploading}
                    onChange={(e) => setVoiceUploadDraft((prev) => ({ ...prev, name: e.target.value }))}
                  />
                </label>
                <label className="miniRenameField">
                  <span>英文 ID</span>
                  <input
                    maxLength={24}
                    className="mono"
                    value={voiceUploadDraft.packId}
                    placeholder="例如：male"
                    disabled={voiceUploading}
                    onChange={(e) => setVoiceUploadDraft((prev) => ({ ...prev, packId: e.target.value.toLowerCase() }))}
                  />
                </label>
              </div>
              <div className="miniRenameMeta">
                <span className={!voiceUploadDraft.packId || idCheck.ok ? '' : 'miniRenameError'}>
                  {!voiceUploadDraft.packId
                    ? '英文 ID 仅支持小写字母、数字、_ 或 -（2–24 位）'
                    : idCheck.ok
                      ? `云端目标：voices/${idCheck.value}.zip`
                      : idCheck.error}
                </span>
              </div>

              <label className="miniRenameField">
                <span>简介（可选）</span>
                <input
                  maxLength={60}
                  value={voiceUploadDraft.subtitle}
                  placeholder="例如：干脆利落，吧台清晰播报"
                  disabled={voiceUploading}
                  onChange={(e) => setVoiceUploadDraft((prev) => ({ ...prev, subtitle: e.target.value }))}
                />
              </label>

              <div className="miniVoiceNormRow">
                <button
                  type="button"
                  role="switch"
                  aria-checked={ffmpegOk && voiceUploadDraft.normalize}
                  disabled={!ffmpegOk || voiceUploading}
                  className={'miniSwitch ' + (ffmpegOk && voiceUploadDraft.normalize ? 'on' : '')}
                  onClick={() => setVoiceUploadDraft((prev) => ({ ...prev, normalize: !prev.normalize }))}
                >
                  <i />
                  自动响度归一化 (-14 LUFS)
                </button>
                <span className="miniVoiceNormNote">
                  {ffmpegOk ? '44.1kHz 单声道 96kbps MP3' : '未检测到 ffmpeg，将直接原样封装'}
                </span>
              </div>

              <details className="miniVoiceChecklist">
                <summary>核对必需的 14 个标准 MP3 文件名</summary>
                <div className="miniVoiceFiles mono">
                  {MINI_REQUIRED_VOICE_FILES.map((fname) => (
                    <span key={fname}>{fname}</span>
                  ))}
                </div>
              </details>

              {voiceUploadError && (
                <div className="miniInlineAlert miniVoiceModalAlert">
                  <AlertTriangle />
                  <span>{voiceUploadError}</span>
                </div>
              )}

              <div className="miniDialogActions">
                <button type="button" disabled={voiceUploading} onClick={() => setVoiceUploadOpen(false)}>
                  取消
                </button>
                <button type="submit" className="primary" disabled={!canSubmit}>
                  {voiceUploading ? <LoaderCircle className="animate-spin" /> : <CloudUpload />}
                  {voiceUploading ? '打包并推送中…' : '上传并推送到 OSS'}
                </button>
              </div>
            </form>
          </dialog>
        )
      })()}

      {/* 删除语音包二次确认弹窗 */}
      {voiceDeleteTarget && (
        <dialog
          ref={voiceDeleteDialogRef}
          className="miniDialog"
          onCancel={() => { if (!voiceDeleting) setVoiceDeleteTarget(null) }}
          aria-label="确认删除语音包"
        >
          <div className="miniDialogHead">
            <h2>
              <Trash2 className="textRed" />
              确认删除语音包「{voiceDeleteTarget.name}」
            </h2>
            <button
              type="button"
              className="quiet"
              aria-label="关闭"
              disabled={voiceDeleting}
              onClick={() => setVoiceDeleteTarget(null)}
            >
              <X />
            </button>
          </div>
          <p className="miniDialogText">
            删除后将从阿里云 OSS 移除（<span className="mono">{voiceDeleteTarget.id}</span>），已激活的 v2.1.1 及以上单屏机下次同步将自动清理本地该语音包并安全回退。
          </p>
          {(voiceData?.packs.length ?? 0) <= 1 && (
            <div className="miniInlineAlert miniVoiceLastAlert">
              <ShieldAlert />
              <span>当前为云端最后一个语音包，删除后单屏机将回退为内置默认提示音。</span>
            </div>
          )}
          <div className="miniDialogActions">
            <button type="button" disabled={voiceDeleting} onClick={() => setVoiceDeleteTarget(null)}>
              取消
            </button>
            <button
              type="button"
              className="miniDangerSolid"
              disabled={voiceDeleting}
              onClick={() => void confirmDeleteVoicePack()}
            >
              {voiceDeleting ? '删除中…' : '确认永久删除'}
            </button>
          </div>
        </dialog>
      )}

      {/* 修改已激活设备门店名称弹窗 */}
      {renameModal && (() => {
        const validation = validateMiniStoreName(renameModal.value)
        const trimmedLen = renameModal.value.trim().length
        return (
          <dialog
            ref={renameDialogRef}
            className="miniDialog"
            onCancel={() => { if (!renaming) setRenameModal(null) }}
            aria-label="修改门店名称"
          >
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void submitRenameDevice()
              }}
            >
              <div className="miniDialogHead">
                <h2>
                  <Pencil />
                  修改门店名称
                </h2>
                <button
                  type="button"
                  className="quiet"
                  aria-label="关闭"
                  disabled={renaming}
                  onClick={() => setRenameModal(null)}
                >
                  <X />
                </button>
              </div>
              <label className="miniRenameField">
                <span>新门店名称</span>
                <input
                  autoFocus
                  maxLength={40}
                  value={renameModal.value}
                  placeholder="请输入 1–40 字门店名称"
                  disabled={renaming}
                  onChange={(e) => setRenameModal((prev) => (prev ? { ...prev, value: e.target.value } : null))}
                />
              </label>
              <div className="miniRenameMeta">
                <span className={validation.ok ? '' : 'miniRenameError'}>
                  {validation.ok ? '1–40 字有效名称' : validation.error}
                </span>
                <span className="mono">{trimmedLen} / 40</span>
              </div>
              <p className="miniDialogHint">
                保存后对方单屏机将在下次同步时自动更新店名，无需重新激活
              </p>
              <div className="miniDialogActions">
                <button type="button" disabled={renaming} onClick={() => setRenameModal(null)}>
                  取消
                </button>
                <button type="submit" className="primary" disabled={!validation.ok || renaming}>
                  {renaming ? '保存中…' : '保存改名'}
                </button>
              </div>
            </form>
          </dialog>
        )
      })()}

      {/* 删除设备硬拦截 / 二次确认弹窗 */}
      {deleteModal && (
        <dialog
          ref={deleteDialogRef}
          className="miniDialog"
          onCancel={() => setDeleteModal(null)}
          aria-label={deleteModal.kind === 'blocked' ? '删除受阻' : '确认删除设备'}
        >
          {deleteModal.kind === 'blocked' ? (
            <>
              <div className="miniDialogHead">
                <h2>
                  <ShieldAlert className="textRed" />
                  无法删除未下线设备
                </h2>
                <button
                  type="button"
                  className="quiet"
                  aria-label="关闭"
                  onClick={() => setDeleteModal(null)}
                >
                  <X />
                </button>
              </div>
              <p className="miniDialogText">
                勾选的门店中包含未下线设备（<b>{deleteModal.unrevokedStores.join('、')}</b>），必须先执行下线后再删除。
              </p>
              <div className="miniDialogActions">
                <button type="button" className="primary" onClick={() => setDeleteModal(null)}>
                  我知道了
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="miniDialogHead">
                <h2>
                  <Trash2 className="textRed" />
                  确认删除 {deleteModal.ids.length} 台已下线设备
                </h2>
                <button
                  type="button"
                  className="quiet"
                  aria-label="关闭"
                  onClick={() => setDeleteModal(null)}
                >
                  <X />
                </button>
              </div>
              <p className="miniDialogText">
                将从云端永久移除以下已下线设备档案：<b>{deleteModal.names.join('、')}</b>。
              </p>
              <p className="miniDialogHint">
                建议确认对方单屏机已联网同步并进入单机模式后再删档，操作前后端将再次实时回读校验。
              </p>
              <div className="miniDialogActions">
                <button type="button" onClick={() => setDeleteModal(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="miniDangerSolid"
                  onClick={() => void confirmDeleteDevices()}
                >
                  确认永久删除
                </button>
              </div>
            </>
          )}
        </dialog>
      )}
    </div>
  )
}
