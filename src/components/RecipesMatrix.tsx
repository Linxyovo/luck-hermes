import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  Download,
  FileSpreadsheet,
  Image as ImageIcon,
  LoaderCircle,
  MonitorSmartphone,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  composeStandardRecipe,
  splitIceHotRecipe,
  type RecipeImportPreview,
  type RecipeImportStrategy,
  type RecipeLifecycleStatus,
  type RecipeRecord,
  type RecipeUpsertInput,
} from '../../shared/localDb'
import { api, message } from '../api'
import type { Notify } from '../chrome'

const STATUS_OPTIONS: { value: '' | RecipeLifecycleStatus; label: string }[] = [
  { value: '', label: '全部状态' },
  { value: 'new', label: '上新' },
  { value: 'normal', label: '在售' },
  { value: 'natural_deplete', label: '自然消耗' },
  { value: 'hard_cut', label: '一刀切' },
]

const STATUS_LABEL: Record<RecipeLifecycleStatus, string> = {
  new: '上新',
  normal: '在售',
  natural_deplete: '自然消耗',
  hard_cut: '一刀切',
}

const BASE_CATEGORIES = ['咖啡', '茶饮', '非咖啡']

/**
 * Pure HTML5 Canvas high-DPI light-theme PNG renderer for store group sharing.
 * Zero third-party libraries, zero network dependencies.
 */
async function renderRecipesPng(storeName: string, rows: RecipeRecord[]): Promise<Uint8Array> {
  const width = 1480
  const padX = 36
  const headerH = 92
  const tableHeadH = 44
  const rowH = 54
  const footH = 42
  const safeRows = rows.slice(0, 60)
  const height = headerH + tableHeadH + Math.max(1, safeRows.length) * rowH + footH + 28
  const scale = 2

  const canvas = document.createElement('canvas')
  canvas.width = width * scale
  canvas.height = height * scale
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('Canvas 不可用，无法生成发群图')
  ctx.scale(scale, scale)

  // Background
  ctx.fillStyle = '#FFFFFF'
  ctx.fillRect(0, 0, width, height)

  // Top red accent bar
  ctx.fillStyle = '#E11D48'
  ctx.fillRect(0, 0, width, 4)

  // Title
  ctx.fillStyle = '#111315'
  ctx.font = '700 26px "Microsoft YaHei UI", "Segoe UI", sans-serif'
  ctx.fillText(`${storeName || '门店'} · 在售配方与效期速查`, padX, 46)

  ctx.fillStyle = '#64748B'
  ctx.font = '500 13px "Microsoft YaHei UI", "Segoe UI", sans-serif'
  const stamp = new Date().toISOString().slice(0, 10)
  ctx.fillText(`共 ${safeRows.length} 项 · 生成日期 ${stamp}`, padX, 72)

  // Column definitions
  const cols = [
    { label: '品名', x: padX, w: 200 },
    { label: '分类', x: padX + 200, w: 100 },
    { label: '状态', x: padX + 300, w: 110 },
    { label: '标准配方', x: padX + 410, w: 430 },
    { label: '关键原料', x: padX + 840, w: 250 },
    { label: '原料效期', x: padX + 1090, w: 190 },
    { label: '泵头位', x: padX + 1280, w: 128 },
  ]

  // Table header
  const thY = headerH
  ctx.fillStyle = '#F6F7F9'
  ctx.fillRect(padX, thY, width - padX * 2, tableHeadH)
  ctx.strokeStyle = '#E6E8EC'
  ctx.lineWidth = 1
  ctx.strokeRect(padX, thY, width - padX * 2, tableHeadH)

  ctx.fillStyle = '#424B56'
  ctx.font = '700 13px "Microsoft YaHei UI", "Segoe UI", sans-serif'
  for (const col of cols) {
    ctx.fillText(col.label, col.x + 10, thY + 27)
  }

  const clipText = (text: string, maxW: number) => {
    const clean = text || '—'
    if (ctx.measureText(clean).width <= maxW) return clean
    let out = clean
    while (out.length > 1 && ctx.measureText(out + '…').width > maxW) {
      out = out.slice(0, -1)
    }
    return out + '…'
  }

  const badgeColors: Record<RecipeLifecycleStatus, { bg: string; fg: string }> = {
    new: { bg: '#EFF6FF', fg: '#1D4ED8' },
    normal: { bg: '#F1F3F6', fg: '#424B56' },
    natural_deplete: { bg: '#FEF3C7', fg: '#B45309' },
    hard_cut: { bg: '#FFF0F3', fg: '#E11D48' },
  }

  if (safeRows.length === 0) {
    ctx.fillStyle = '#94A3B8'
    ctx.font = '500 14px "Microsoft YaHei UI", "Segoe UI", sans-serif'
    ctx.fillText('暂无配方记录', padX + 16, thY + tableHeadH + 32)
  } else {
    safeRows.forEach((row, idx) => {
      const y = thY + tableHeadH + idx * rowH
      ctx.fillStyle = idx % 2 === 1 ? '#FAFAFB' : '#FFFFFF'
      ctx.fillRect(padX, y, width - padX * 2, rowH)
      ctx.strokeStyle = '#ECEEF1'
      ctx.beginPath()
      ctx.moveTo(padX, y + rowH)
      ctx.lineTo(width - padX, y + rowH)
      ctx.stroke()

      ctx.fillStyle = '#111315'
      ctx.font = '600 13.5px "Microsoft YaHei UI", "Segoe UI", sans-serif'
      ctx.fillText(clipText(row.itemName, cols[0].w - 16), cols[0].x + 10, y + 32)

      ctx.fillStyle = '#424B56'
      ctx.font = '500 13px "Microsoft YaHei UI", "Segoe UI", sans-serif'
      ctx.fillText(clipText(row.category, cols[1].w - 14), cols[1].x + 10, y + 32)

      const bc = badgeColors[row.lifecycleStatus] || badgeColors.normal
      ctx.fillStyle = bc.bg
      ctx.fillRect(cols[2].x + 8, y + 16, 76, 22)
      ctx.fillStyle = bc.fg
      ctx.font = '600 12px "Microsoft YaHei UI", "Segoe UI", sans-serif'
      ctx.fillText(STATUS_LABEL[row.lifecycleStatus] || '在售', cols[2].x + 16, y + 31)

      ctx.fillStyle = '#111315'
      ctx.font = '500 12.5px "Microsoft YaHei UI", "Segoe UI", sans-serif'
      const splitSpec = splitIceHotRecipe(row.standardRecipe, row.iceRecipe, row.hotRecipe)
      if (splitSpec.ice && splitSpec.hot) {
        ctx.fillText(clipText(`冰：${splitSpec.ice}`, cols[3].w - 16), cols[3].x + 10, y + 22)
        ctx.fillStyle = '#424B56'
        ctx.fillText(clipText(`热：${splitSpec.hot}`, cols[3].w - 16), cols[3].x + 10, y + 42)
      } else {
        const single = splitSpec.ice || (splitSpec.hot ? `热：${splitSpec.hot}` : row.standardRecipe)
        ctx.fillText(clipText(single, cols[3].w - 16), cols[3].x + 10, y + 32)
      }

      ctx.fillStyle = '#424B56'
      ctx.fillText(clipText(row.keyIngredients, cols[4].w - 16), cols[4].x + 10, y + 32)
      ctx.fillText(clipText(row.shelfLifeText, cols[5].w - 16), cols[5].x + 10, y + 32)

      ctx.fillStyle = '#111315'
      ctx.font = '600 13px Consolas, monospace'
      ctx.fillText(clipText(row.pumpSlot, cols[6].w - 16), cols[6].x + 10, y + 32)
    })
  }

  ctx.fillStyle = '#94A3B8'
  ctx.font = '500 11.5px "Microsoft YaHei UI", "Segoe UI", sans-serif'
  ctx.fillText('Luck Hermes · 本地真源配方速查图', padX, height - 18)

  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(Error('PNG 编码失败'))), 'image/png'),
  )
  return new Uint8Array(await blob.arrayBuffer())
}

const EMPTY_FORM: RecipeUpsertInput = {
  category: '咖啡',
  itemName: '',
  lifecycleStatus: 'normal',
  standardRecipe: '',
  iceRecipe: '',
  hotRecipe: '',
  keyIngredients: '',
  shelfLifeText: '',
  pumpSlot: '',
  note: '',
}

function renderDualSpec(standardRecipe?: string, iceRecipe?: string, hotRecipe?: string) {
  const { ice, hot } = splitIceHotRecipe(standardRecipe, iceRecipe, hotRecipe)
  if (!ice && !hot) return '—'
  if (ice && hot) {
    return (
      <div className="rcpDualSpec">
        <div className="rcpSpecLine">
          <span className="rcpTempTag ice">冰</span>
          <span>{ice}</span>
        </div>
        <div className="rcpSpecLine">
          <span className="rcpTempTag hot">热</span>
          <span>{hot}</span>
        </div>
      </div>
    )
  }
  if (hot) {
    return (
      <div className="rcpDualSpec">
        <div className="rcpSpecLine">
          <span className="rcpTempTag hot">热</span>
          <span>{hot}</span>
        </div>
      </div>
    )
  }
  return <span className="rcpSingleSpec">{ice}</span>
}

export function RecipesMatrix({
  storeName,
  showMiniConsole,
  initialQuery = '',
  notify,
}: {
  storeName: string
  showMiniConsole: boolean
  initialQuery?: string
  notify: Notify
}) {
  const [items, setItems] = useState<RecipeRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [category, setCategory] = useState('')
  const [statusFilter, setStatusFilter] = useState<'' | RecipeLifecycleStatus>('')
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [query, setQuery] = useState(initialQuery)
  const [editorOpen, setEditorOpen] = useState(false)
  const [form, setForm] = useState<RecipeUpsertInput>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<RecipeRecord | null>(null)
  const [exportingPng, setExportingPng] = useState(false)
  const [exportingXlsx, setExportingXlsx] = useState(false)
  const [pushingMini, setPushingMini] = useState(false)
  const [importingXlsx, setImportingXlsx] = useState(false)
  const [importPreview, setImportPreview] = useState<Extract<RecipeImportPreview, { cancelled: false }> | null>(null)
  const [importStrategy, setImportStrategy] = useState<RecipeImportStrategy>('overwrite_existing')
  const [committingImport, setCommittingImport] = useState(false)
  const deleteDialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery)
  }, [initialQuery])

  useEffect(() => {
    if (deleteTarget) deleteDialogRef.current?.showModal()
  }, [deleteTarget])

  useEffect(() => {
    if (!statusMenuOpen) return
    const close = () => setStatusMenuOpen(false)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [statusMenuOpen])

  async function load() {
    if (!api.recipesList) return
    setLoading(true)
    try {
      setItems(await api.recipesList())
    } catch (e) {
      notify(message(e), true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const categories = useMemo(() => {
    if (items.length === 0) return BASE_CATEGORIES
    const set = new Set<string>()
    for (const item of items) {
      const cat = (item.category || '').trim()
      if (cat) set.add(cat)
    }
    return [...set]
  }, [items])

  useEffect(() => {
    if (category && !categories.includes(category)) {
      setCategory('')
    }
  }, [category, categories])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter((item) => {
      if (category && item.category !== category) return false
      if (statusFilter && item.lifecycleStatus !== statusFilter) return false
      if (!q) return true
      return (
        item.itemName.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.standardRecipe.toLowerCase().includes(q) ||
        item.keyIngredients.toLowerCase().includes(q) ||
        item.shelfLifeText.toLowerCase().includes(q) ||
        item.pumpSlot.toLowerCase().includes(q) ||
        item.note.toLowerCase().includes(q)
      )
    })
  }, [items, category, statusFilter, query])

  function openNew() {
    setForm({ ...EMPTY_FORM, category: category || categories[0] || '咖啡' })
    setEditorOpen(true)
  }

  function openEdit(rec: RecipeRecord) {
    const { ice, hot } = splitIceHotRecipe(rec.standardRecipe, rec.iceRecipe, rec.hotRecipe)
    setForm({
      id: rec.id,
      category: rec.category,
      itemName: rec.itemName,
      lifecycleStatus: rec.lifecycleStatus,
      standardRecipe: rec.standardRecipe,
      iceRecipe: ice,
      hotRecipe: hot,
      keyIngredients: rec.keyIngredients,
      shelfLifeText: rec.shelfLifeText,
      pumpSlot: rec.pumpSlot,
      note: rec.note,
    })
    setEditorOpen(true)
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!api.recipesUpsert || saving) return
    if (!form.itemName.trim()) {
      notify('请输入饮品或原料品名', true)
      return
    }
    setSaving(true)
    try {
      const payload: RecipeUpsertInput = {
        ...form,
        standardRecipe: composeStandardRecipe(form.iceRecipe, form.hotRecipe) || form.standardRecipe,
      }
      await api.recipesUpsert(payload)
      setEditorOpen(false)
      await load()
      notify(form.id ? '配方已更新并写入本地 SQLite' : '已新增配方并写入本地 SQLite')
    } catch (err) {
      notify(message(err), true)
    } finally {
      setSaving(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || !api.recipesDelete) return
    const target = deleteTarget
    setDeleteTarget(null)
    try {
      await api.recipesDelete(target.id)
      await load()
      notify(`已删除配方：${target.itemName}`)
    } catch (e) {
      notify(message(e), true)
    }
  }

  async function handleExportPng() {
    if (exportingPng) return
    setExportingPng(true)
    try {
      const bytes = await renderRecipesPng(storeName, filtered)
      const saved = await api.snapshotPng(bytes)
      if (saved) notify('配方发群图已保存至本机')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setExportingPng(false)
    }
  }

  async function handleExportXlsx() {
    if (!api.recipesExportXlsx || exportingXlsx) return
    setExportingXlsx(true)
    try {
      const res = await api.recipesExportXlsx()
      if (res.saved) notify(`已导出配方 Excel：${res.fileName}（${res.totalRows ?? 0} 条）`)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setExportingXlsx(false)
    }
  }

  async function handlePreviewImportXlsx() {
    if (!api.recipesPreviewImportXlsx || importingXlsx) return
    setImportingXlsx(true)
    try {
      const res = await api.recipesPreviewImportXlsx()
      if (!res.cancelled) {
        setImportStrategy('overwrite_existing')
        setImportPreview(res)
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setImportingXlsx(false)
    }
  }

  async function handleCommitImportXlsx() {
    if (!importPreview || !api.recipesCommitImportXlsx || committingImport) return
    setCommittingImport(true)
    try {
      const res = await api.recipesCommitImportXlsx(importPreview.token, importStrategy)
      setImportPreview(null)
      await load()
      notify(`配方导入完成：新增 ${res.inserted} 条 · 更新 ${res.updated} 条 · 跳过 ${res.skipped} 条`)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setCommittingImport(false)
    }
  }

  async function handlePushMini() {
    if (!api.recipesPushToMini || pushingMini) return
    setPushingMini(true)
    try {
      const res = await api.recipesPushToMini()
      notify(res.message || `已同步 ${res.synced} 条在售配方至单屏机通道`)
    } catch (e) {
      notify(message(e), true)
    } finally {
      setPushingMini(false)
    }
  }

  const currentStatusLabel = STATUS_OPTIONS.find((o) => o.value === statusFilter)?.label || '全部状态'

  return (
    <div className="rcpShell">
      <div className="rcpTopBar">
        <div className="rcpCats" role="group" aria-label="配方分类筛选">
          <button type="button" aria-pressed={category === ''} onClick={() => setCategory('')}>
            全部 ({items.length})
          </button>
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="rcpTools">
          <div className="rcpSearch">
            <Search />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜品名 / 原料 / 泵头位"
              aria-label="搜索配方"
            />
            {query && (
              <button type="button" className="rcpSearchClear" aria-label="清空搜索" onClick={() => setQuery('')}>
                <X />
              </button>
            )}
          </div>

          <div className="rcpDropdownWrap">
            <button
              type="button"
              className="rcpDropdownBtn"
              aria-haspopup="listbox"
              aria-expanded={statusMenuOpen}
              onClick={(e) => {
                e.stopPropagation()
                setStatusMenuOpen((v) => !v)
              }}
            >
              <span>{currentStatusLabel}</span>
              <ChevronDown />
            </button>
            {statusMenuOpen && (
              <div className="rcpDropdownMenu" role="listbox" onClick={(e) => e.stopPropagation()}>
                {STATUS_OPTIONS.map((opt) => (
                  <button
                    key={opt.value || 'all'}
                    type="button"
                    role="option"
                    aria-selected={statusFilter === opt.value}
                    onClick={() => {
                      setStatusFilter(opt.value)
                      setStatusMenuOpen(false)
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button type="button" disabled={importingXlsx} onClick={() => void handlePreviewImportXlsx()}>
            {importingXlsx ? <LoaderCircle className="animate-spin" /> : <Upload />}
            导入 Excel (.xlsx)
          </button>
          <button type="button" disabled={exportingPng} onClick={() => void handleExportPng()}>
            {exportingPng ? <LoaderCircle className="animate-spin" /> : <ImageIcon />}
            导出发群图 (.png)
          </button>
          <button type="button" disabled={exportingXlsx} onClick={() => void handleExportXlsx()}>
            {exportingXlsx ? <LoaderCircle className="animate-spin" /> : <FileSpreadsheet />}
            导出 Excel (.xlsx)
          </button>
          {showMiniConsole && (
            <button type="button" disabled={pushingMini} onClick={() => void handlePushMini()}>
              {pushingMini ? <LoaderCircle className="animate-spin" /> : <MonitorSmartphone />}
              推送至单屏机
            </button>
          )}
          <button type="button" className="primary" onClick={openNew}>
            <Plus />
            新增配方
          </button>
        </div>
      </div>

      <div className="rcpTableWrap">
        <table className="rcpTable">
          <thead>
            <tr>
              <th>品名</th>
              <th>分类</th>
              <th>状态</th>
              <th>标准配方</th>
              <th>关键原料</th>
              <th>原料效期</th>
              <th>泵头位</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading && items.length === 0 ? (
              <tr>
                <td colSpan={8} className="rcpEmptyCell">
                  读取本地配方库…
                </td>
              </tr>
            ) : filtered.length === 0 ? (
              <tr>
                <td colSpan={8} className="rcpEmptyCell">
                  {items.length === 0
                    ? '本地尚无配方记录，点击右上角「+ 新增配方」录入本店在售标准。'
                    : '当前筛选条件下无匹配配方。'}
                </td>
              </tr>
            ) : (
              filtered.map((rec) => (
                <tr key={rec.id}>
                  <td className="rcpNameCell">
                    <strong>{rec.itemName}</strong>
                    {rec.note && <small>{rec.note}</small>}
                  </td>
                  <td>{rec.category}</td>
                  <td>
                    <span className={`rcpBadge status-${rec.lifecycleStatus}`}>
                      {STATUS_LABEL[rec.lifecycleStatus]}
                    </span>
                  </td>
                  <td className="rcpSpecCell">{renderDualSpec(rec.standardRecipe, rec.iceRecipe, rec.hotRecipe)}</td>
                  <td>{rec.keyIngredients || '—'}</td>
                  <td>{rec.shelfLifeText || '—'}</td>
                  <td className="mono">{rec.pumpSlot || '—'}</td>
                  <td>
                    <div className="rcpRowActions">
                      <button type="button" className="quiet" aria-label={`编辑 ${rec.itemName}`} onClick={() => openEdit(rec)}>
                        <Pencil />
                      </button>
                      <button
                        type="button"
                        className="quiet danger"
                        aria-label={`删除 ${rec.itemName}`}
                        onClick={() => setDeleteTarget(rec)}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {editorOpen && (
        <div className="rcpModalMask" role="dialog" aria-modal="true" aria-label={form.id ? '编辑配方' : '新增配方'} onClick={() => setEditorOpen(false)}>
          <form className="rcpModalCard" onSubmit={handleSave} onClick={(e) => e.stopPropagation()}>
            <div className="rcpModalHead">
              <h3>{form.id ? '编辑配方与效期' : '新增配方与效期'}</h3>
              <button type="button" className="quiet" aria-label="关闭" onClick={() => setEditorOpen(false)}>
                <X />
              </button>
            </div>
            <div className="rcpFormGrid">
              <label>
                <span>品名 *</span>
                <input
                  required
                  maxLength={80}
                  value={form.itemName}
                  onChange={(e) => setForm((p) => ({ ...p, itemName: e.target.value }))}
                  placeholder="例如：示范生椰拿铁"
                />
              </label>
              <label>
                <span>分类</span>
                <input
                  maxLength={32}
                  value={form.category}
                  onChange={(e) => setForm((p) => ({ ...p, category: e.target.value }))}
                  placeholder="咖啡 / 茶饮 / 非咖啡"
                />
              </label>
              <div className="rcpStatusField">
                <span>生命周期状态</span>
                <div className="rcpStatusSeg" role="group" aria-label="生命周期状态">
                  {(['new', 'normal', 'natural_deplete', 'hard_cut'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      aria-pressed={form.lifecycleStatus === st}
                      onClick={() => setForm((p) => ({ ...p, lifecycleStatus: st }))}
                    >
                      {STATUS_LABEL[st]}
                    </button>
                  ))}
                </div>
              </div>
              <label className="rcpSpan2">
                <span>冰饮配方</span>
                <input
                  maxLength={300}
                  value={form.iceRecipe ?? ''}
                  onChange={(e) => setForm((p) => ({ ...p, iceRecipe: e.target.value }))}
                  placeholder="例如：冷榨椰浆200 + 浓缩2 + 满冰"
                />
              </label>
              <label className="rcpSpan2">
                <span>热饮配方（仅冰可留空）</span>
                <input
                  maxLength={300}
                  value={form.hotRecipe ?? ''}
                  onChange={(e) => setForm((p) => ({ ...p, hotRecipe: e.target.value }))}
                  placeholder="例如：冷榨椰浆220 + 浓缩2（仅冰可留空）"
                />
              </label>
              <label>
                <span>关键原料</span>
                <input
                  maxLength={240}
                  value={form.keyIngredients}
                  onChange={(e) => setForm((p) => ({ ...p, keyIngredients: e.target.value }))}
                  placeholder="例如：冷榨椰浆、IIAC浓缩"
                />
              </label>
              <label>
                <span>原料效期</span>
                <input
                  maxLength={120}
                  value={form.shelfLifeText}
                  onChange={(e) => setForm((p) => ({ ...p, shelfLifeText: e.target.value }))}
                  placeholder="例如：冷藏开封 48h / 常温 4h"
                />
              </label>
              <label>
                <span>泵头位</span>
                <input
                  maxLength={64}
                  value={form.pumpSlot}
                  onChange={(e) => setForm((p) => ({ ...p, pumpSlot: e.target.value }))}
                  placeholder="例如：A2 / 糖浆机 3 号"
                />
              </label>
              <label>
                <span>备注</span>
                <input
                  maxLength={240}
                  value={form.note ?? ''}
                  onChange={(e) => setForm((p) => ({ ...p, note: e.target.value }))}
                  placeholder="可选提示"
                />
              </label>
            </div>
            <div className="rcpModalActions">
              <button type="button" onClick={() => setEditorOpen(false)}>
                取消
              </button>
              <button type="submit" className="primary" disabled={saving}>
                <Download />
                {saving ? '保存中…' : '保存到本地库'}
              </button>
            </div>
          </form>
        </div>
      )}

      {importPreview && (
        <div
          className="rcpModalMask"
          role="dialog"
          aria-modal="true"
          aria-label="配方 Excel 导入预览"
          onClick={() => setImportPreview(null)}
        >
          <div className="rcpModalCard wide" onClick={(e) => e.stopPropagation()}>
            <div className="rcpModalHead">
              <div>
                <h3>配方 Excel 导入预览</h3>
                <small className="rcpImportMeta">
                  {importPreview.fileName} · {importPreview.formatLabel}
                </small>
              </div>
              <button type="button" className="quiet" aria-label="关闭" onClick={() => setImportPreview(null)}>
                <X />
              </button>
            </div>

            <div className="rcpImportStats">
              <div>
                <span>解析总条数</span>
                <strong className="mono">{importPreview.totalParsed}</strong>
              </div>
              <div>
                <span>将新增</span>
                <strong className="mono">{importPreview.toInsert}</strong>
              </div>
              <div>
                <span>同名可更新</span>
                <strong className="mono">{importPreview.toUpdate}</strong>
              </div>
              <div>
                <span>已归档跳过</span>
                <strong className="mono">{importPreview.archivedSkipped}</strong>
              </div>
            </div>

            <div className="rcpStatusField">
              <span>同名项合并策略</span>
              <div className="rcpStatusSeg" role="group" aria-label="导入合并策略">
                <button
                  type="button"
                  aria-pressed={importStrategy === 'overwrite_existing'}
                  onClick={() => setImportStrategy('overwrite_existing')}
                >
                  按导入表更新同名项
                </button>
                <button
                  type="button"
                  aria-pressed={importStrategy === 'fill_new'}
                  onClick={() => setImportStrategy('fill_new')}
                >
                  仅补齐新项（不覆盖已手改）
                </button>
              </div>
            </div>

            <div className="rcpImportTableWrap">
              <table className="rcpTable">
                <thead>
                  <tr>
                    <th>品名</th>
                    <th>分类</th>
                    <th>状态</th>
                    <th>标准配方</th>
                    <th>效期 / 泵头</th>
                  </tr>
                </thead>
                <tbody>
                  {importPreview.sample.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="rcpEmptyCell">
                        无可导入的有效在售配方记录
                      </td>
                    </tr>
                  ) : (
                    importPreview.sample.map((row, idx) => (
                      <tr key={`${row.itemName}-${idx}`}>
                        <td><strong>{row.itemName}</strong></td>
                        <td>{row.category}</td>
                        <td>
                          <span className={`rcpBadge status-${row.lifecycleStatus}`}>
                            {STATUS_LABEL[row.lifecycleStatus]}
                          </span>
                        </td>
                        <td className="rcpSpecCell">{renderDualSpec(row.standardRecipe, row.iceRecipe, row.hotRecipe)}</td>
                        <td>{[row.shelfLifeText, row.pumpSlot].filter(Boolean).join(' · ') || '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="rcpModalActions">
              <button type="button" onClick={() => setImportPreview(null)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={committingImport || importPreview.totalParsed === 0}
                onClick={() => void handleCommitImportXlsx()}
              >
                {committingImport ? <LoaderCircle className="animate-spin" /> : <Upload />}
                {committingImport ? '写入中…' : `确认导入 ${importPreview.totalParsed} 条`}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <dialog
          ref={deleteDialogRef}
          className="onbDialog"
          onCancel={() => setDeleteTarget(null)}
          aria-label="删除配方确认"
        >
          <div className="onbDialogHead">
            <h2>删除配方</h2>
            <button type="button" className="quiet" aria-label="关闭" onClick={() => setDeleteTarget(null)}>
              <X />
            </button>
          </div>
          <p className="miniDialogHint">
            确认从本地数据库删除「<b>{deleteTarget.itemName}</b>」？删除后不可撤销。
          </p>
          <div className="onbDialogActions">
            <button type="button" onClick={() => setDeleteTarget(null)}>
              取消
            </button>
            <button type="button" className="primary" onClick={() => void confirmDelete()}>
              确认删除
            </button>
          </div>
        </dialog>
      )}
    </div>
  )
}
