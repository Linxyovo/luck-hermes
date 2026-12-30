import { useEffect, useState } from 'react'
import {
  BookOpen,
  CalendarCheck,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  FlaskConical,
  LoaderCircle,
  Maximize2,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import type { OpsArchiveIssue, OpsArchivePageData } from '../../shared/localDb'
import type { Settings } from '../../shared/types'
import { api, message } from '../api'
import { RecipesMatrix } from '../components/RecipesMatrix'
import { ThursdayOps } from './ThursdayOps'
import './ops-recipes.css'

type ActiveTab = 'archive' | 'recipes'

export function OpsAndRecipes({
  config,
  online,
  notify,
}: {
  config: Settings
  online?: boolean
  notify: (s: string, error?: boolean) => void
}) {
  const [tab, setTab] = useState<ActiveTab>('archive')
  const [toolsOpen, setToolsOpen] = useState(false)
  const [issues, setIssues] = useState<OpsArchiveIssue[]>([])
  const [loadingIssues, setLoadingIssues] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedDate, setSelectedDate] = useState('')
  const [pageIdx, setPageIdx] = useState(0)
  const [pageData, setPageData] = useState<OpsArchivePageData | null>(null)
  const [loadingPage, setLoadingPage] = useState(false)
  const [zoom, setZoom] = useState(100)
  const [fitWidth, setFitWidth] = useState(true)
  const [summaryDraft, setSummaryDraft] = useState('')
  const [savingSummary, setSavingSummary] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [recipeSeedQuery, setRecipeSeedQuery] = useState('')

  async function refreshIssues(q = searchQuery) {
    if (!api.opsArchiveList) return
    setLoadingIssues(true)
    try {
      const list = await api.opsArchiveList(q)
      setIssues(list)
      if (list.length > 0 && !list.some((x) => x.issueDate === selectedDate)) {
        setSelectedDate(list[0].issueDate)
        setPageIdx(0)
      }
    } catch (e) {
      notify(message(e), true)
    } finally {
      setLoadingIssues(false)
    }
  }

  useEffect(() => {
    void refreshIssues('')
  }, [config.dataWorkDir])

  const selectedIssue = issues.find((x) => x.issueDate === selectedDate) ?? issues[0] ?? null

  useEffect(() => {
    setSummaryDraft(selectedIssue?.summaryText ?? '')
  }, [selectedIssue?.issueDate, selectedIssue?.summaryText])

  useEffect(() => {
    if (!selectedIssue || !api.opsArchiveReadPage) {
      setPageData(null)
      return
    }
    let alive = true
    setLoadingPage(true)
    void api
      .opsArchiveReadPage(selectedIssue.issueDate, pageIdx)
      .then((res) => {
        if (alive) setPageData(res)
      })
      .catch(() => {
        if (alive) setPageData(null)
      })
      .finally(() => {
        if (alive) setLoadingPage(false)
      })
    return () => {
      alive = false
    }
  }, [selectedIssue?.issueDate, pageIdx])

  async function handleSaveSummary() {
    if (!selectedIssue || !api.opsArchiveSaveSummary || savingSummary) return
    setSavingSummary(true)
    try {
      await api.opsArchiveSaveSummary(selectedIssue.issueDate, summaryDraft)
      await refreshIssues(searchQuery)
      notify('当期结构化摘要已保存至本地数据库')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setSavingSummary(false)
    }
  }

  async function handleAiDigest() {
    if (!selectedIssue || !api.opsArchiveAiDigest || aiBusy) return
    setAiBusy(true)
    try {
      const res = await api.opsArchiveAiDigest(selectedIssue.issueDate)
      setSummaryDraft(res.summaryText)
      await api.opsArchiveSaveSummary?.(selectedIssue.issueDate, res.summaryText)
      await refreshIssues(searchQuery)
      notify('AI 精读完成并已写入摘要')
    } catch (e) {
      notify(message(e), true)
    } finally {
      setAiBusy(false)
    }
  }

  function jumpToRelatedRecipes() {
    const keyword =
      searchQuery.trim() ||
      (selectedIssue?.summaryText.match(/(?:上新|配方|新品|下市)[^\n，。；、:：]{1,12}/)?.[0]?.slice(2).trim() ?? '')
    setRecipeSeedQuery(keyword)
    setTab('recipes')
  }

  const aiConfigured = Boolean(config.aiBaseUrl?.trim() && config.aiModel?.trim() && config.aiApiKey?.trim())

  return (
    <div className="oarShell">
      <div className="oarHeader">
        <div className="oarHeaderLeft">
          <h1>运营与配方</h1>
          <div className="oarSeg" role="tablist" aria-label="运营与配方模块切换">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'archive'}
              className={tab === 'archive' ? 'active' : ''}
              onClick={() => setTab('archive')}
            >
              <BookOpen />
              运营档案
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'recipes'}
              className={tab === 'recipes' ? 'active' : ''}
              onClick={() => setTab('recipes')}
            >
              <FlaskConical />
              在售配方与效期
            </button>
          </div>
        </div>

        {tab === 'archive' && (
          <div className="oarHeaderActions">
            <button
              type="button"
              className={toolsOpen ? 'primary' : ''}
              onClick={() => setToolsOpen((v) => !v)}
            >
              <Download />
              {toolsOpen ? '收起采集与日历工具' : '采集本期 / 日历导出'}
            </button>
            <button type="button" disabled={loadingIssues} onClick={() => void refreshIssues(searchQuery)}>
              <RefreshCw className={loadingIssues ? 'animate-spin' : ''} />
              刷新索引
            </button>
          </div>
        )}
      </div>

      {tab === 'archive' ? (
        <>
          {toolsOpen && (
            <div className="oarToolDrawer">
              <ThursdayOps config={config} online={online} notify={notify} />
            </div>
          )}

          <section className="oarThreeCol" aria-label="运营档案三栏工作区">
            {/* Left Column: Issue index + cross-issue search */}
            <div className="oarPane">
              <div className="oarPaneHead">
                <span>往期索引</span>
                <span className="mono">{issues.length} 期</span>
              </div>
              <div className="oarSearchBox">
                <Search />
                <input
                  type="text"
                  value={searchQuery}
                  aria-label="跨期全文检索"
                  placeholder="跨期检索标题或摘要…"
                  onChange={(e) => {
                    const next = e.target.value
                    setSearchQuery(next)
                    void refreshIssues(next)
                  }}
                />
              </div>
              <div className="oarIssueList" role="listbox" aria-label="运营期数列表">
                {issues.length === 0 ? (
                  <div className="oarEmptyBox">
                    <FileText />
                    <span>暂无已归档期数</span>
                    <button type="button" className="primary" onClick={() => setToolsOpen(true)}>
                      打开采集本期工具
                    </button>
                  </div>
                ) : (
                  issues.map((issue) => {
                    const active = selectedIssue?.issueDate === issue.issueDate
                    return (
                      <button
                        key={issue.issueDate}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`oarIssueBtn ${active ? 'active' : ''}`}
                        onClick={() => {
                          setSelectedDate(issue.issueDate)
                          setPageIdx(0)
                        }}
                      >
                        <div className="oarIssueRow">
                          <strong className="mono">{issue.issueDate}</strong>
                          <span className="oarIssueMeta">
                            {issue.pageImages.length > 0
                              ? `${issue.pageImages.length} 页`
                              : `${issue.pdfFiles.length} 卷`}
                          </span>
                        </div>
                        {issue.matchedSnippet && (
                          <span className="oarSnippet">{issue.matchedSnippet}</span>
                        )}
                      </button>
                    )
                  })
                )}
              </div>
            </div>

            {/* Middle Column: HD page viewer */}
            <div className="oarPane">
              <div className="oarPaneHead">
                <span>
                  {selectedIssue ? `${selectedIssue.issueDate} 原件预览` : '原件预览'}
                </span>
                <div className="oarViewerTools">
                  <button
                    type="button"
                    aria-label="上一页"
                    disabled={!pageData || pageData.index <= 0}
                    onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
                  >
                    <ChevronLeft />
                  </button>
                  <span className="mono">
                    {pageData && pageData.total > 0 ? `${pageData.index + 1}/${pageData.total}` : '0/0'}
                  </span>
                  <button
                    type="button"
                    aria-label="下一页"
                    disabled={!pageData || pageData.index >= pageData.total - 1}
                    onClick={() => setPageIdx((i) => i + 1)}
                  >
                    <ChevronRight />
                  </button>
                  <button
                    type="button"
                    aria-label="缩小"
                    onClick={() => {
                      setFitWidth(false)
                      setZoom((z) => Math.max(50, z - 20))
                    }}
                  >
                    <ZoomOut />
                  </button>
                  <span className="mono">{fitWidth ? '适应' : `${zoom}%`}</span>
                  <button
                    type="button"
                    aria-label="放大"
                    onClick={() => {
                      setFitWidth(false)
                      setZoom((z) => Math.min(200, z + 20))
                    }}
                  >
                    <ZoomIn />
                  </button>
                  <button type="button" onClick={() => setFitWidth(true)}>
                    <Maximize2 />
                    适应宽度
                  </button>
                  {selectedIssue && (
                    <button
                      type="button"
                      onClick={() =>
                        api.opsWeeklyOpenDir(selectedIssue.issueDate).catch((e) => notify(message(e), true))
                      }
                    >
                      <ExternalLink />
                      打开原件
                    </button>
                  )}
                </div>
              </div>
              <div className="oarViewerStage">
                {loadingPage ? (
                  <div className="oarEmptyBox">
                    <LoaderCircle className="animate-spin" />
                    <span>加载高清页面…</span>
                  </div>
                ) : pageData?.kind === 'image' && pageData.dataUrl ? (
                  <img
                    src={pageData.dataUrl}
                    alt={`${pageData.issueDate} 第 ${pageData.index + 1} 页`}
                    className={fitWidth ? 'fitWidth' : ''}
                    style={fitWidth ? undefined : { width: `${zoom}%` }}
                  />
                ) : pageData?.kind === 'pdf' ? (
                  <div className="oarEmptyBox">
                    <FileText />
                    <b>{pageData.fileName}</b>
                    <span>{(pageData.sizeBytes / 1024 / 1024).toFixed(1)} MB · 当前期数含合集 PDF</span>
                    {selectedIssue && (
                      <button
                        type="button"
                        className="primary"
                        onClick={() =>
                          api.opsWeeklyOpenDir(selectedIssue.issueDate).catch((e) => notify(message(e), true))
                        }
                      >
                        <ExternalLink />
                        打开 PDF 原件目录
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="oarEmptyBox">
                    <CalendarCheck />
                    <span>选择左侧期数，或点击上方「采集本期 / 日历导出」完成无损采集</span>
                  </div>
                )}
              </div>
            </div>

            {/* Right Column: Structured highlights + local/paste/AI */}
            <div className="oarPane">
              <div className="oarPaneHead">
                <span>重点摘要</span>
                <span className="oarIssueMeta">本地 SQLite 留存</span>
              </div>
              <div className="oarSummaryBody">
                <textarea
                  aria-label="当期结构化摘要"
                  value={summaryDraft}
                  onChange={(e) => setSummaryDraft(e.target.value)}
                  disabled={!selectedIssue}
                  placeholder="支持自动提取 page_map.md、手工粘贴重点笔记（上新 / 下市 / 配方调整 / 陈列与 QA）…"
                />
                <div className="oarSummaryActions">
                  <button
                    type="button"
                    className="primary"
                    disabled={!selectedIssue || savingSummary}
                    onClick={() => void handleSaveSummary()}
                  >
                    <Save />
                    {savingSummary ? '保存中…' : '保存摘要'}
                  </button>
                  <button
                    type="button"
                    disabled={!selectedIssue || aiBusy}
                    title={
                      aiConfigured
                        ? '使用系统设置中配置的自定义 OpenAI 兼容 API 精读'
                        : '需先在「系统设置 → 高级与云端扩展」配置自定义 AI API'
                    }
                    onClick={() => void handleAiDigest()}
                  >
                    {aiBusy ? <LoaderCircle className="animate-spin" /> : <Sparkles />}
                    {aiBusy ? 'AI 精读中…' : 'AI 精读'}
                  </button>
                </div>
                <button
                  type="button"
                  className="oarLinkRecipeBtn"
                  onClick={jumpToRelatedRecipes}
                >
                  <FlaskConical />
                  查看关联配方
                </button>
              </div>
            </div>
          </section>
        </>
      ) : (
        <RecipesMatrix
          storeName={config.storeName || '当前门店'}
          showMiniConsole={Boolean(config.showMiniConsole)}
          initialQuery={recipeSeedQuery}
          notify={notify}
        />
      )}
    </div>
  )
}
