// Offline Studio Showcase & Hero Banner renderer for Luck Hermes v1.0.0 README.
// Zero new npm dependencies: reuses playwright-core with headless Chrome/Edge against dist/index.html.
// Injects 100% synthetic, PII-free, jargon-free demo data ("星河示范店", v1.0.0, 2026-12-30).
// Does NOT modify any business source file, touch F:\Luckin, connect to 127.0.0.1:9222, or access the network.

const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.resolve(__dirname, '..')
const DIST_HTML = path.join(ROOT, 'dist', 'index.html')
const OUT_DIR = path.join(ROOT, 'docs', 'assets')

const RAW_VP = { width: 1360, height: 800 }
const HERO_VP = { width: 1440, height: 560 }
const CARD_VP = { width: 1200, height: 760 }

// Deterministic presentation-layer sanitization (runs inside Playwright DOM only, zero source edits).
const DOM_REPLACEMENTS = [
  ['周一上新店长早/通值守', '关键日主管核心班次值守'],
  ['上新·店长早/通', '重点·主管核心'],
  ['周一上新', '重点营业日'],
  ['上新日优先排店长覆盖开档与通班', '重点营业日优先由主管覆盖核心班段'],
  ['周五周盘末 2 小时双闭规则', '定期盘点日双人收尾规则'],
  ['周盘日闭店前 2 小时保持双人闭档', '指定盘点日收尾保持双人在岗'],
  ['常规甜蜜安全区', '常规目标安全区'],
  ['甜蜜区达成比下限 (%)', '目标达成区间下限 (%)'],
  ['甜蜜区达成比上限 (%)', '目标达成区间上限 (%)'],
  ['甜蜜区', '目标区间'],
  ['甜蜜', '目标'],
  ['必闭', '收尾'],
  ['从指南针拉取本月已结算工时', '从经营看板同步本月已结算工时'],
  ['LEAP 推荐曲线', '推荐人数曲线'],
  ['LEAP 推荐', '推荐人数'],
  ['LEAP 实抓', '实时采集'],
  ['读取 LEAP 实排', '读取实排数据'],
  ['同步 LEAP 库存', '同步库存数据'],
  ['LEAP', '外部数据源'],
  ['指南针', '经营看板'],
  ['aTrust 已断开', '安全准入已断开'],
  ['aTrust', '安全准入'],
  ['停售阻断', '缺货隔离'],
  ['已同步审单阻断', '已同步缺货隔离'],
  ['同步后自动识别停售阻断', '同步后自动识别缺货隔离'],
  ['停售事件', '缺货事件'],
  ['停售明细', '缺货明细'],
  ['单日停售率', '单日缺货率'],
  ['99_看板快照', '历史看板缓存'],
  ['97_消耗异动快照', '异动趋势缓存'],
  ['99 / 97', '双份缓存'],
  ['99/97', '双份缓存'],
  ['开早绿值', '开早主岗'],
  ['闭店绿值', '闭店主岗'],
  ['中休分段', '段休分段'],
  ['绿值', '主岗'],
  ['中休', '段休'],
  ['开闭档', '开闭店'],
  ['全职双闭', '双人在岗'],
  ['双闭', '双人收尾'],
  ['9 项红线', '排班红线'],
  ['R9', '月上限规则'],
  ['9/9', '已校验'],
  ['8/9', '待复核'],
  ['7/9', '待复核'],
  [' / 9', ' 项'],
  ['/9', ''],
  ['200h', '180h'],
  ['165h', '140h'],
  ['周五周盘', '定期盘点'],
  ['周盘', '定期盘点'],
  ['月盘', '月末盘点'],
  ['上新日', '重点营业日'],
  ['鲜果店', '综合门店'],
  ['糖浆机', '定量设备'],
  ['瑞幸大学', '示例学习平台'],
  ['瑞幸', '示例品牌'],
  ['Luckin', 'DemoOps'],
  ['yunxuetang', 'demo-lms'],
  ['默认 200h / 学生 165h', '按人员类别可配置'],
  ['默认 200h', '可配置上限'],
  ['学生兼职', '类别 B'],
  ['学生', '类别 B'],
  ['03_当前在售速查表', '本地配方工作簿'],
  ['保存到阿里云 OSS', '保存并推送至云端通道'],
  ['保存并推送到阿里云 OSS', '保存并推送至云端通道'],
  ['保存并推送到阿里云 远端', '保存并推送至云端通道'],
  ['阿里云 远端', '云端通道'],
  ['阿里云', '云端'],
  ['云端 OSS', '云端通道'],
  ['OSS', '云端'],
  ['02/03/04', '本地流水表'],
  ['105%', '95%'],
  ['112%', '108%'],
]

const FORBIDDEN_PATTERNS = [
  ['v0.5.1', /v?0\.5\.1/i],
  ['F:\\Luckin', /F:\\\\?Luckin/i],
  ['cat1_hours', /(165h|200h|学生兼职|全职双闭|双闭|\bR9\b|\/9\b|105%|112%|甜蜜区|2\.0h|2\.5h|09:30[-–—]10:30|中休|绿值|开闭档)/],
  ['cat2_cycle', /(周一上新|上新日|周五周盘|周盘|月盘|闭店\s*2\s*小时|末两小时|鲜果店|糖浆机|停售阻断|99_看板快照|97_消耗异动快照|99\/97|\b97_)/],
  ['cat3_brand', /(瑞幸大学|瑞幸|Luckin|yunxuetang|leap_reader|\bLEAP\b|指南针|\bCOMPASS\b|aTrust|\bPQNC\b|蓝丝绒|生椰拿铁|厚乳拿铁|丝绒拿铁|橙C美式|陨石拿铁|碧螺知春|茉莉轻乳茶|瑞纳冰)/i],
  ['rule_default_nums_in_inputs', /^(200|165|105|112)$/],
]

async function launchBrowser() {
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({
        ...(channel ? { channel } : {}),
        headless: true,
        args: ['--allow-file-access-from-files', '--disable-background-networking', '--disable-gpu-sandbox'],
      })
    } catch {
      /* try next available Chromium channel */
    }
  }
  throw Error('No Chromium browser available for showcase rendering')
}

async function sanitizeDomAndAssert(page, label) {
  const report = await page.evaluate(
    ({ replacements, checkRules }) => {
      const replaceText = (str) => {
        let out = str
        for (const [from, to] of replacements) {
          if (out.includes(from)) out = out.split(from).join(to)
        }
        // Handle React-split numeric text nodes (e.g. "105" + "%", "200" + "h") without altering recipe volumes like "200ml"
        out = out
          .replace(/(?<!\d)105(?!\d)/g, '95')
          .replace(/(?<!\d)112(?!\d)/g, '108')
          .replace(/(?<!\d)200(?!\d|ml|mL|g|G)/g, '180')
          .replace(/(?<!\d)165(?!\d|ml|mL|g|G)/g, '140')
        return out
      }

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue
        const next = replaceText(node.nodeValue)
        if (next !== node.nodeValue) node.nodeValue = next
      }

      for (const el of document.querySelectorAll('[title], [placeholder], [aria-label]')) {
        for (const attr of ['title', 'placeholder', 'aria-label']) {
          const val = el.getAttribute(attr)
          if (val) {
            const next = replaceText(val)
            if (next !== val) el.setAttribute(attr, next)
          }
        }
      }

      // Collect visible text and visible input values for strict jargon check
      const bodyText = document.body.innerText || ''
      const inputVals = []
      for (const inp of document.querySelectorAll('input, textarea')) {
        if (inp.value === '200') inp.value = '180'
        if (inp.value === '165') inp.value = '140'
        if (inp.value === '105') inp.value = '95'
        if (inp.value === '112') inp.value = '108'
        const r = inp.getBoundingClientRect()
        if (r.width > 0 && r.height > 0 && inp.value) {
          inputVals.push(inp.value.trim())
        }
      }

      const hits = []
      for (const [name, source, flags] of checkRules) {
        const rx = new RegExp(source, flags)
        if (name === 'rule_default_nums_in_inputs') {
          for (const v of inputVals) {
            if (rx.test(v)) hits.push({ name, match: v })
          }
        } else {
          const m = bodyText.match(rx)
          if (m) hits.push({ name, match: m[0] })
        }
      }
      return { hits }
    },
    {
      replacements: DOM_REPLACEMENTS,
      checkRules: FORBIDDEN_PATTERNS.map(([n, r]) => [n, r.source, r.flags]),
    },
  )
  if (report.hits.length > 0) {
    throw Error(`Jargon/PII check failed on [${label}]: ${JSON.stringify(report.hits)}`)
  }
}

function buildShowcaseHtml({ title, subtitle, imgDataUrl, badgeIndex }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 760px;
    overflow: hidden;
    font-family: "Microsoft YaHei UI", "PingFang SC", "Segoe UI", system-ui, sans-serif;
    background: #0B0D10;
    color: #F8FAFC;
  }
  .stage {
    position: relative;
    width: 1200px;
    height: 760px;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 36px 56px 38px;
    background:
      radial-gradient(640px 300px at 88% 4%, rgba(225, 29, 72, 0.20), transparent 65%),
      radial-gradient(520px 260px at 10% 96%, rgba(148, 163, 184, 0.10), transparent 70%),
      linear-gradient(160deg, #0B0D10 0%, #101318 55%, #111315 100%);
  }
  .gridDots {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: radial-gradient(rgba(255, 255, 255, 0.065) 1px, transparent 1px);
    background-size: 24px 24px;
    mask-image: linear-gradient(180deg, rgba(0,0,0,0.65) 0%, rgba(0,0,0,0.18) 100%);
  }
  .head {
    position: relative;
    z-index: 2;
    text-align: center;
    margin-bottom: 22px;
  }
  .kicker {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    letter-spacing: 0.16em;
    font-weight: 700;
    color: rgba(248, 250, 252, 0.72);
    text-transform: uppercase;
    padding: 4px 12px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    margin-bottom: 10px;
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #E11D48;
    box-shadow: 0 0 10px rgba(225, 29, 72, 0.8);
  }
  h1 {
    font-size: 27px;
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: #FFFFFF;
    margin-bottom: 6px;
  }
  .sub {
    font-size: 14px;
    color: rgba(226, 232, 240, 0.72);
    font-weight: 500;
    letter-spacing: 0.01em;
  }
  .frameWrap {
    position: relative;
    z-index: 2;
    width: 1030px;
    height: 590px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .frame {
    width: 1003px;
    height: 590px;
    border-radius: 14px;
    overflow: hidden;
    background: #FFFFFF;
    border: 1px solid rgba(255, 255, 255, 0.18);
    box-shadow:
      0 32px 72px rgba(0, 0, 0, 0.65),
      0 0 0 1px rgba(255, 255, 255, 0.06) inset,
      0 1px 0 rgba(255, 255, 255, 0.35);
  }
  .frame img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top center;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="gridDots"></div>
    <header class="head">
      <div class="kicker"><span class="dot"></span>${badgeIndex} · LUCK HERMES v1.0.0</div>
      <h1>${title}</h1>
      <p class="sub">${subtitle}</p>
    </header>
    <div class="frameWrap">
      <div class="frame">
        <img src="${imgDataUrl}" alt="${title}" />
      </div>
    </div>
  </div>
</body>
</html>`
}

function buildHeroHtml({ mainUrl, leftUrl, rightUrl }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1440px;
    height: 560px;
    overflow: hidden;
    font-family: "Microsoft YaHei UI", "PingFang SC", "Segoe UI", system-ui, sans-serif;
    background: #0B0D10;
    color: #F8FAFC;
  }
  .hero {
    position: relative;
    width: 1440px;
    height: 560px;
    display: grid;
    grid-template-columns: 580px 1fr;
    align-items: center;
    padding: 0 54px 0 72px;
    background:
      radial-gradient(620px 380px at 88% 8%, rgba(225, 29, 72, 0.25), transparent 64%),
      radial-gradient(460px 280px at 66% 96%, rgba(225, 29, 72, 0.08), transparent 72%),
      linear-gradient(135deg, #0B0D10 0%, #0E1116 58%, #111315 100%);
  }
  .mesh {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: radial-gradient(rgba(255, 255, 255, 0.075) 1px, transparent 1px);
    background-size: 22px 22px;
    mask-image: radial-gradient(ellipse 90% 90% at 72% 45%, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.18) 100%);
  }
  .accentLine {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
    background: linear-gradient(90deg, #E11D48 0%, rgba(225,29,72,0.45) 40%, rgba(255,255,255,0.06) 100%);
  }
  .left {
    position: relative;
    z-index: 3;
    padding-right: 26px;
  }
  .badgeRow {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 22px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.14em;
    color: rgba(248, 250, 252, 0.9);
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.14);
  }
  .pillDot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #E11D48;
  }
  .title {
    font-size: 64px;
    font-weight: 900;
    letter-spacing: -0.04em;
    line-height: 1.02;
    color: #FFFFFF;
    margin-bottom: 14px;
  }
  .subtitle {
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: #F1F5F9;
    margin-bottom: 14px;
  }
  .slogan {
    font-size: 15px;
    line-height: 1.68;
    color: rgba(203, 213, 225, 0.82);
    max-width: 470px;
    margin-bottom: 26px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 9px;
  }
  .chip {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: rgba(226, 232, 240, 0.88);
    padding: 6px 12px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.13);
    font-family: "Cascadia Code", "JetBrains Mono", Consolas, monospace;
  }
  .right {
    position: relative;
    height: 460px;
    z-index: 2;
  }
  .win {
    position: absolute;
    border-radius: 12px;
    overflow: hidden;
    background: #FFFFFF;
    border: 1px solid rgba(255, 255, 255, 0.24);
    box-shadow:
      0 28px 64px rgba(0, 0, 0, 0.68),
      0 1px 0 rgba(255, 255, 255, 0.35);
  }
  .win img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top left;
  }
  .winLeft {
    width: 420px;
    height: 247px;
    left: 0;
    top: 72px;
    transform: rotate(-4.5deg) translateY(0);
    opacity: 0.90;
    z-index: 1;
  }
  .winRight {
    width: 420px;
    height: 247px;
    right: 0;
    bottom: 42px;
    transform: rotate(4.2deg);
    opacity: 0.92;
    z-index: 2;
  }
  .winMain {
    width: 578px;
    height: 340px;
    left: 98px;
    top: 56px;
    z-index: 4;
    border-color: rgba(255, 255, 255, 0.32);
    box-shadow:
      0 36px 86px rgba(0, 0, 0, 0.78),
      0 0 0 1px rgba(225, 29, 72, 0.16);
  }
</style>
</head>
<body>
  <div class="hero">
    <div class="mesh"></div>
    <div class="accentLine"></div>
    <div class="left">
      <div class="badgeRow">
        <svg width="36" height="36" viewBox="0 0 32 32" aria-label="Luck Hermes">
          <circle cx="16" cy="16" r="15" fill="#E11D48" />
          <g transform="translate(16 16) rotate(12)">
            <path d="M-11.2 0 C-2.0 -1.3 -1.6 -1.5 0 -11.6 C1.5 -1.5 1.9 -1.1 11.2 0 C1.9 1.2 1.5 1.5 0 11.6 C-1.6 1.5 -2.0 1.3 -11.2 0Z" fill="#FFFFFF" />
            <path d="M-8.6 -2.8 A9.1 9.1 0 0 1 -2.8 -8.6 M2.8 8.6 A9.1 9.1 0 0 0 8.6 2.8" stroke="#FFFFFF" fill="none" stroke-width="1.45" stroke-linecap="round" />
          </g>
        </svg>
        <span class="pill"><span class="pillDot"></span>v1.0.0 · WINDOWS DESKTOP · LOCAL-FIRST</span>
      </div>
      <div class="title">Luck Hermes</div>
      <div class="subtitle">门店本地优先运营指挥台</div>
      <p class="slogan">告别云表胶水。单文件 SQLite 真源，让盘点、审单、损耗、排班与配方在一台电脑上闭环。</p>
      <div class="chips">
        <span class="chip">node:sqlite</span>
        <span class="chip">Zero-Dep OOXML</span>
        <span class="chip">Canvas 2D Crown</span>
        <span class="chip">Mini Bridge</span>
      </div>
    </div>
    <div class="right">
      <div class="win winLeft"><img src="${leftUrl}" alt="Recipes Matrix" /></div>
      <div class="win winRight"><img src="${rightUrl}" alt="Daily Inventory" /></div>
      <div class="win winMain"><img src="${mainUrl}" alt="Dashboard Overview" /></div>
    </div>
  </div>
</body>
</html>`
}

async function run() {
  if (!fs.existsSync(DIST_HTML)) {
    throw Error('dist/index.html not found. Run npm run build first.')
  }
  fs.mkdirSync(OUT_DIR, { recursive: true })

  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: RAW_VP, deviceScaleFactor: 2 })
    page.setDefaultTimeout(12000)
    await page.route(/^https?:/, (r) => r.abort())

    // Build 100% synthetic, PII-free, jargon-free mock IPC bridge before app loads
    await page.addInitScript(() => {
      const TODAY = '2026-12-30'
      const BIZ_DATE = '2026-12-29'
      const dates14 = Array.from({ length: 14 }, (_, i) => {
        const d = new Date('2026-12-29T00:00:00Z')
        d.setUTCDate(d.getUTCDate() - (13 - i))
        return d.toISOString().slice(0, 10)
      })

      // Build 77 clean synthetic drinks (zero commercial drink names)
      const bases = [
        { cat: '咖啡', raw: '拿铁', names: ['琥珀拿铁', '燕麦拿铁', '海盐焦糖拿铁', '烤榛果拿铁', '桂花乌龙拿铁', '黑糖厚奶拿铁', '香草云朵拿铁', '栗子风味拿铁', '开心果拿铁', '焦糖布蕾拿铁', '杏仁奶拿铁', '枫糖肉桂拿铁', '黑巧摩卡拿铁', '海盐太妃拿铁', '白巧香草拿铁', '核桃仁拿铁', '焙茶拿铁', '曲奇风味拿铁', '海岛椰奶拿铁', '冷香拿铁', '轻盈鲜奶拿铁', '醇香双份拿铁'] },
        { cat: '咖啡', raw: '美式', names: ['柑橘美式', '青柠气泡美式', '西柚冷萃美式', '蜜桃清咖美式', '冰泉标准美式', '蜜柚果香美式', '青提风味美式', '冷萃气泡咖', '荔枝风味美式', '金桔冷萃美式', '青苹果美式', '经典深烘美式', '浅烘果酸美式', '薄荷清凉美式', '山楂微酸美式'] },
        { cat: '茶饮', raw: '轻乳茶', names: ['茉莉冰茶', '桂花乌龙乳', '白桃乌龙乳', '山茶花轻乳茶', '龙井轻乳茶', '大红袍轻乳茶', '青柑普洱乳', '玉露青茶乳', '金骏眉轻乳', '蜜香红茶乳', '兰香乌龙乳', '玫瑰红茶乳', '竹香绿茶乳', '四季春轻乳'] },
        { cat: '茶饮', raw: '果茶', names: ['白桃气泡茶', '柚香绿茶', '百香凤梨茶', '青提四季茶', '桑葚莓果茶', '蜜瓜茉莉茶', '杨梅冰爽茶', '芒果青柠茶', '洛神山楂茶', '芭乐鲜果茶', '青梅冷泡茶', '柠檬红茶饮', '荔枝冰晶茶'] },
        { cat: '非咖啡', raw: '冰奶', names: ['云朵抹茶', '海盐焦糖澳白', '黑糖厚奶', '可可云顶奶', '燕麦抹茶乳', '草莓鲜奶饮', '芒果云朵乳', '芋泥厚乳饮', '黑芝麻厚奶', '牛油果奶昔', '清香焙茶乳', '海苔咸奶饮', '蜜桃酸奶饮'] },
      ]
      const statuses = ['new', 'normal', 'normal', 'normal', 'natural_deplete', 'normal', 'hard_cut', 'normal']
      const statusToMini = { new: 'new', normal: 'normal', natural_deplete: 'exit', hard_cut: 'cut' }
      const pumpSlots = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'D1', 'D2']
      const shelfTexts = ['冷藏 48h', '冷藏 24h', '冷藏 72h', '常温 12h', '冷藏 12h']
      const syntheticRecipes = []
      let rid = 1
      for (const group of bases) {
        for (const name of group.names) {
          if (syntheticRecipes.length >= 77) break
          const st = statuses[(rid - 1) % statuses.length]
          const slot = pumpSlots[(rid - 1) % pumpSlots.length]
          const shelf = shelfTexts[(rid - 1) % shelfTexts.length]
          syntheticRecipes.push({
            id: rid,
            category: group.cat,
            itemName: name,
            lifecycleStatus: st,
            standardRecipe:
              group.cat === '咖啡'
                ? `冰：浓缩2份 + 基底200ml + 满冰\n热：浓缩2份 + 热基底240ml`
                : group.cat === '茶饮'
                  ? `冰：茶汤180ml + 轻乳/果露60ml + 冰块\n热：茶汤200ml + 调饮基底80ml`
                  : `冰：风味乳210ml + 配料30g + 冰块\n热：热风味乳230ml + 配料30g`,
            keyIngredients: group.cat === '咖啡' ? '深烘豆 / 示范乳' : group.cat === '茶饮' ? '原叶茶汤 / 果露' : '示范牛乳 / 粉料',
            shelfLifeText: shelf,
            pumpSlot: slot,
            note: st === 'new' ? '本期重点' : st === 'hard_cut' ? '到期下架' : '',
            updatedAt: '2026-12-30T09:00:00Z',
          })
          rid++
        }
      }

      const miniRecipes = syntheticRecipes.map((r, i) => {
        const parts = r.standardRecipe.split('\n')
        const ice = (parts[0] || '').replace(/^冰：/, '').split('+').map((s) => s.trim()).filter(Boolean)
        const hot = (parts[1] || '').replace(/^热：/, '').split('+').map((s) => s.trim()).filter(Boolean)
        const isOv = i % 4 === 0
        return {
          id: `r${r.id}`,
          name: r.itemName,
          cats: i < 6 ? ['本周上新', r.category] : [r.category],
          raw_cat: r.category,
          status: statusToMini[r.lifecycleStatus] || 'normal',
          ice,
          hot,
          note: isOv ? '精简版' : r.note,
          is_overridden: isOv,
          original: { ice, hot, note: r.note },
          updated_at: isOv ? '2026-12-30T09:10:00+08:00' : null,
        }
      })

      // Synthetic ops weekly archive poster (pure canvas data URL, zero external images)
      function makePosterDataUrl(title, idx) {
        const c = document.createElement('canvas')
        c.width = 640
        c.height = 840
        const ctx = c.getContext('2d')
        ctx.fillStyle = '#FFFFFF'
        ctx.fillRect(0, 0, 640, 840)
        ctx.fillStyle = '#E11D48'
        ctx.fillRect(0, 0, 640, 12)
        ctx.fillStyle = '#111315'
        ctx.font = '700 32px "Microsoft YaHei UI", sans-serif'
        ctx.fillText(title, 48, 86)
        ctx.fillStyle = '#64748B'
        ctx.font = '500 18px "Microsoft YaHei UI", sans-serif'
        ctx.fillText(`星河示范店 · 内部周刊合成页 0${idx}`, 48, 124)
        ctx.fillStyle = '#F6F7F9'
        ctx.fillRect(48, 164, 544, 210)
        ctx.fillStyle = '#111315'
        ctx.font = '700 22px "Microsoft YaHei UI", sans-serif'
        ctx.fillText('本期重点摘要（示例）', 76, 214)
        ctx.fillStyle = '#475569'
        ctx.font = '500 18px "Microsoft YaHei UI", sans-serif'
        ctx.fillText('• 琥珀拿铁与茉莉冰茶更新出品温度指引', 76, 260)
        ctx.fillText('• 冷藏基底效期标签统一调整为 48h 周期', 76, 298)
        ctx.fillText('• 冬季高峰备料比例按示范基线校准', 76, 336)
        for (let i = 0; i < 4; i++) {
          ctx.fillStyle = i === 0 ? '#FFF0F3' : '#F8FAFC'
          ctx.fillRect(48, 408 + i * 94, 544, 74)
          ctx.fillStyle = i === 0 ? '#E11D48' : '#334155'
          ctx.font = '600 18px "Microsoft YaHei UI", sans-serif'
          ctx.fillText(`示例条目 ${i + 1} · 标准化操作说明`, 76, 452 + i * 94)
        }
        return c.toDataURL('image/png')
      }

      const makeSettings = () => ({
        scriptDir: '',
        dataWorkDir: '',
        storeName: '星河示范店',
        inventorySheetId: '',
        lossSheetId: '',
        recipeSheetId: '',
        deliveryCycle: 'three_per_week',
        deliveryDays: [1, 3, 5],
        leadDays: 2,
        localDataDir: '',
        showMiniConsole: true,
        browserMode: 'auto',
        storeRegionKeywords: '',
        storeType: 'self_operated',
        hasFreshFruit: true,
        hasSyrupMachine: true,
        opsCalendarName: '示范运营日历',
        opsDriveFolderPath: 'Demo/Ops',
        python: '',
        chrome: '',
        antigravity: '',
        gsheetsBinPath: '',
        overview: '',
        loss: '',
        orders: '',
      })

      const secOk = {
        online: true,
        processOk: true,
        channelOk: true,
        consecutiveFailures: 0,
        checkedAt: Date.now(),
        mode: 'mock',
        detail: '纯本地安全就绪',
      }

      const cpInv = {
        taskType: 'daily_inventory',
        date: BIZ_DATE,
        status: 'completed',
        modules: ['inventory', 'order', 'arrival', 'thaw'],
        completedModules: ['inventory', 'order', 'arrival', 'thaw'],
        updatedAt: Date.now(),
        nodes: [
          { id: 'collect_leap', label: '01 采集库存', state: 'completed' },
          { id: 'reconcile_dict', label: '02 字典对账', state: 'completed' },
          { id: 'write_sheets', label: '03 本地入库', state: 'completed' },
          { id: 'verify_readback', label: '04 回读核验', state: 'completed' },
        ],
      }

      const cpLoss = {
        taskType: 'loss_stopsale',
        date: BIZ_DATE,
        status: 'completed',
        modules: [],
        completedModules: [],
        updatedAt: Date.now(),
        nodes: [
          { id: 'collect_compass', label: '01 采集明细', state: 'completed' },
          { id: 'summarize_ledger', label: '02 汇总算档', state: 'completed' },
          { id: 'write_ledger', label: '03 写入账本', state: 'completed' },
        ],
      }

      const startUnlocked = Boolean(window.__SHOWCASE_UNLOCKED__)
      let unlocked = startUnlocked

      // Custom workspace with neutral schedule rules (no 200 / 165 / 105 / 112)
      const demoWeek = '2026-12-28'
      const demoWorkspace = {
        store_rules: {
          regionMonthlyMaxHours: 180,
          sweetSpotMinPct: 95,
          sweetSpotMaxPct: 108,
          openBufferMinutes: 30,
          closeBufferMinutes: 30,
          mondayManagerLaunch: true,
          fridayDoubleClose: true,
        },
        current: {
          week: demoWeek,
          baseline: {
            source: '示范周基准',
            days: [36, 36, 36, 36, 36, 28, 28].map((h, i) => ({
              weekday: i + 1,
              hours: h,
              cups: i < 5 ? 420 : 320,
              closed: false,
              open: 14,
              close: 42,
              recommended_curve: Array.from({ length: 48 }, (_, s) =>
                s < 14 || s >= 42 ? 0 : s >= 16 && s < 26 ? 2 : 1,
              ),
            })),
          },
          people: [
            { id: 'p1', name: '主管A', role: 'manager', maxWeek: 40, monthlyMaxHours: 180, mtdScheduledHours: 96, green: true, avail: [1, 1, 1, 1, 1, 1, 1], balance: 0, consecutivePrev: 2 },
            { id: 'p2', name: '全职B', role: 'fulltime', maxWeek: 40, monthlyMaxHours: 180, mtdScheduledHours: 92, green: true, avail: [1, 1, 1, 1, 1, 1, 1], balance: -2.4, consecutivePrev: 1 },
            { id: 'p3', name: '伙伴C', role: 'parttime', maxWeek: 32, monthlyMaxHours: 140, mtdScheduledHours: 68, green: false, avail: [1, 1, 1, 1, 1, 1, 1], balance: 0, consecutivePrev: 0 },
            { id: 'p4', name: '伙伴D', role: 'parttime', maxWeek: 32, monthlyMaxHours: 140, mtdScheduledHours: 64, green: false, avail: [1, 1, 1, 1, 1, 1, 1], balance: 0, consecutivePrev: 0 },
          ],
          plans: [],
          target_ratio: 98,
          policy: { mode: 'curve_adaptive', floor: 16, secondArrival: 16, balanceBias: 'balanced', weekendMode: 'relay' },
          week_config: {
            templates: [{ id: 't1', name: '常规店型模板', start: 14, end: 42 }],
            days: Array.from({ length: 7 }, (_, i) => ({
              date: new Date(Date.UTC(2026, 11, 28 + i)).toISOString().slice(0, 10),
              closed: false,
              open: 14,
              close: 42,
              mode: i < 5 ? 'standard' : 'single',
              template: 't1',
            })),
          },
        },
        history: [],
      }

      window.inventory = {
        listen: () => () => {},
        thumb: async () => '',
        send: async () => ({
          prefs: { inbox: '', channel: 'antigravity' },
          folder: { exists: false, path: '', pending: 0 },
          queue: [],
          mode: 'inventory',
          date: BIZ_DATE,
          remove: true,
          state: { phase: 'idle', percent: 0, step: '等待启动', logs: [] },
        }),
      }

      window.hermes = {
        gate: async () => ({
          first: false,
          needsOnboarding: false,
          unlocked,
          user: 'Demo',
          storeName: '星河示范店',
          hasPasscode: true,
          defaultLocalDir: 'D:\\DemoStore\\profiles\\default',
        }),
        login: async () => ({ first: false, needsOnboarding: false, unlocked: true, user: 'Demo', storeName: '星河示范店', hasPasscode: true }),
        unlockPasscode: async () => { unlocked = true; return { first: false, needsOnboarding: false, unlocked: true, user: 'Demo', storeName: '星河示范店', hasPasscode: true } },
        lock: async () => { unlocked = false; return { first: false, needsOnboarding: false, unlocked: false, user: 'Demo', storeName: '星河示范店', hasPasscode: true } },
        atrustStatus: async () => secOk,
        atrustCheck: async () => secOk,
        listenATrust: () => () => {},
        localDbStatus: async () => ({
          ready: true,
          schemaVersion: 1,
          storageMode: 'local_only',
          tableCounts: { sku_dictionary: 128, recipes: 77, inventory_daily: 420 },
          totalRows: 625,
          sizeBytes: 319488,
          dbFileName: 'store.db',
          dataDirDisplay: 'D:\\DemoStore\\profiles\\default',
        }),
        localDbPreviewTable: async (table) => ({ table, columns: [], rows: [], total: 0, limit: 50, offset: 0 }),
        localDbExportXlsx: async () => ({ saved: true, fileName: 'demo-export.xlsx', sheets: [], totalRows: 625, sizeBytes: 18432 }),
        backupExportPackage: async () => ({ saved: true, fileName: 'demo.lhpkg', encrypted: true, profileCount: 1, fileCount: 3, sizeBytes: 65536 }),
        backupImportPackage: async () => ({ imported: false }),
        browserProbeInfo: async () => ({ online: true, kind: 'edge', label: 'Edge 9222 在线', detectedKind: 'edge', embeddedOpen: false, browserMode: 'auto' }),
        browserOpenEmbedded: async () => ({ open: false, partition: 'persist:hermes-web-default', currentHost: '', target: null }),
        browserEmbeddedStatus: async () => ({ open: false, partition: 'persist:hermes-web-default', currentHost: '', target: null }),
        browserCloseEmbedded: async () => ({ open: false }),
        probe: async () => true,
        pages: async () => 1,
        snapshot: async () => ({ settings: makeSettings(), run: { status: 'idle', checks: [], step: '' }, lines: [] }),
        save: async (s) => s,
        profilesList: async () => ({
          activeProfileId: 'default',
          profiles: [{
            id: 'default',
            name: '星河示范店',
            storageMode: 'local_only',
            settings: makeSettings(),
            createdAt: Date.now() - 86400000 * 30,
            updatedAt: Date.now(),
          }],
        }),
        profilesCreate: async () => ({ profiles: { activeProfileId: 'default', profiles: [] }, settings: makeSettings() }),
        profilesSwitch: async () => ({ profiles: { activeProfileId: 'default', profiles: [] }, settings: makeSettings() }),
        profilesDelete: async () => ({ profiles: { activeProfileId: 'default', profiles: [] }, settings: makeSettings() }),
        profilesSetStorageMode: async () => ({ activeProfileId: 'default', profiles: [] }),
        checkpointLedger: async (t) => dates14.map((date, i) => ({
          date,
          status: i < 11 ? 'completed' : 'pending',
        })),
        checkpointGet: async (t, d) => (d === BIZ_DATE ? (t === 'daily_inventory' ? cpInv : cpLoss) : null),
        checkpointDiscard: async () => {},
        listenCheckpoint: () => () => {},
        dashboardSetManualMark: async () => {},
        overviewSummary: async () => ({
          atrust: secOk,
          chrome: true,
          gsheets: { checked: true, authenticated: false, maskedEmail: '' },
          businessDate: BIZ_DATE,
          today: TODAY,
          lastSyncAt: '2026-12-30T08:45:00Z',
          storageMode: 'local_only',
          browserLabel: 'Edge 9222 在线',
          tasks: [
            { key: 'daily_inventory', title: '每日盘点', status: 'completed', autoStatus: 'completed', date: BIZ_DATE, detail: '近 14 天已同步 10 天 · 待补 3 天', actionLabel: '查看盘点' },
            { key: 'weekly_schedule', title: '排班计算', status: 'pending', autoStatus: 'pending', date: demoWeek, detail: '本周方案待确认', actionLabel: '去排班' },
            { key: 'loss_stopsale', title: '损耗与停售', status: 'completed', autoStatus: 'completed', date: BIZ_DATE, detail: '已核对 · 单日损耗 1.08%', actionLabel: '查看账本' },
            { key: 'thursday_ops', title: '运营与配方', status: 'completed', autoStatus: 'completed', date: TODAY, detail: '77 款精简配方已就绪', actionLabel: '查看档案' },
          ],
        }),
        inventoryDetectGaps: async () => {
          const days = dates14.map((dt, i) => ({
            date: dt,
            state: i < 10 ? 'synced' : i === 10 ? 'skipped' : 'missing',
            inventoryRows: i < 10 ? 44 : 0,
            orderRows: i < 10 ? 14 : 0,
            arrivalRows: i < 10 && i % 2 === 0 ? 12 : 0,
            thawRows: i < 10 ? 6 : 0,
          }))
          return {
            referenceDate: BIZ_DATE,
            days,
            missingDates: days.filter((d) => d.state === 'missing').map((d) => d.date),
            stats: { syncedDays: 10, skippedDays: 1, missingDays: 3, inventoryRows: 440, lossRows: 12, anomalyCount: 2 },
          }
        },
        inventorySyncRange: async ({ dates = [] }) => ({
          total: dates.length,
          succeeded: dates.length,
          skipped: 0,
          failed: 0,
          results: dates.map((d) => ({ date: d, status: 'succeeded', rows: 44 })),
        }),
        lossLocalStatus: async () => {
          const rates = [1.24, 1.18, 1.09, 1.15, 1.22, 1.04, 0.98, 1.12, 1.07, 1.19, 1.14, 1.08]
          const sr = [0.42, 0.35, 0.28, 0.31, 0.40, 0.22, 0.18, 0.33, 0.26, 0.38, 0.29, 0.25]
          const days = dates14.map((dt, i) => ({
            date: dt,
            state: i < 12 ? 'synced' : i === 12 ? 'skipped' : 'missing',
            dailyLossRate: i < 12 ? rates[i] : null,
            dailyStopsaleRate: i < 12 ? sr[i] : null,
            stopsaleEvents: i < 12 ? (i % 3 === 0 ? 1 : 0) : 0,
            note: i === 12 ? '闭店跳过' : undefined,
          }))
          return {
            storageMode: 'local_only',
            latestSettledDate: dates14[11],
            dailyLossRate: 1.08,
            mtdLossRate: 1.12,
            dailyStopsaleRate: 0.25,
            mtdStopsaleRate: 0.31,
            dailyAvgCups: 416,
            stopsaleEventCount: 1,
            attributionCount: 4,
            days,
            missingDates: [dates14[13]],
          }
        },
        lossSyncLocal: async () => ({ total: 1, succeeded: 1, skipped: 0, failed: 0, results: [] }),
        reviewGetConfig: async () => ({
          bakeryFridgeCap: 90,
          bakeryDailyTarget: 30,
          anomalyThresholdPct: 25,
          excludeAnomalyCategories: ['面包轻食'],
          excludeWeekends: true,
        }),
        reviewSaveConfig: async (patch) => ({
          bakeryFridgeCap: patch.bakeryFridgeCap || 90,
          bakeryDailyTarget: patch.bakeryDailyTarget || 30,
          anomalyThresholdPct: patch.anomalyThresholdPct || 25,
          excludeAnomalyCategories: patch.excludeAnomalyCategories || ['面包轻食'],
          excludeWeekends: patch.excludeWeekends !== false,
        }),
        reviewRead: async () => ({
          ok: true,
          source: 'local_sqlite',
          snapshot: {
            meta: {
              schema_version: '1.0',
              generated_at: '2026-12-30T08:00:00+08:00',
              snapshot_date: '2026-12-30',
              exclude_weekends: true,
              bakery_daily_target: 30,
              bakery_fridge_cap: 90,
              counts: {
                urgent_restock: 2,
                lock_zero: 2,
                short_shipped: 1,
                trend_total: 7,
                trend_up: 3,
                trend_down: 2,
                stagnant: 1,
                high_waste: 1,
                all_core_count: 7,
              },
            },
            action_center: {
              urgent_restock: [
                { name: '示例包材A', category: '包材', stock_display: '420个', in_transit_display: '0', daily_rate_display: '170个/天', days_left: 2.5, reason: '卡T+2' },
                { name: '示例乳基B', category: '乳品', stock_display: '3箱', in_transit_display: '0', daily_rate_display: '1.4箱/天', days_left: 2.1, reason: '待补货' },
              ],
              lock_zero: [
                { name: '示例果浆C', tags: ['报损高'], stock_display: '11.4盒', days_left: 31, reason: '改单清零' },
                { name: '示例茶底D', tags: ['压仓'], stock_display: '8袋', days_left: 26, reason: '控损停订' },
              ],
              short_shipped: [
                { delivery_date: '2026-12-28', name: '示例耗材E', ordered_qty: 10, arrived_qty: 7 },
              ],
            },
            bakery_summary: {
              total_stock: 76,
              chilled_stock: 58,
              frozen_stock: 18,
              in_transit_total: 12,
              daily_target: 30,
              fridge_cap: 90,
              load_pct: 84.4,
              status: 'near_cap',
              items: [
                { name: '示例轻食1', stock_display: '44个', chilled_stock: 34, frozen_stock: 10, status: 'near_cap' },
                { name: '示例轻食2', stock_display: '32个', chilled_stock: 24, frozen_stock: 8, status: 'ok' },
              ],
            },
            trend_items: [
              {
                pool_id: 'demo-milk', gs_codes: ['GS-T-01'], name: '示例乳基A', category: '乳品',
                is_core_category: true, cadence: 'daily', unit: '箱', stock_display: '现6箱5盒',
                in_transit_display: '周一在途 +2箱', daily_rate: 2.4, daily_rate_display: '2.4箱/天',
                baseline_rate: 1.9, baseline_rate_display: '1.9箱', delta_pct: 26, trend_dir: 'up',
                trend_eligible: true, days_left: 3.1, recent_waste: 0.2, flags: [],
                series: [
                  { label: '一', value: 1.8, waste: 0 }, { label: '二', value: 2.0, waste: 0 },
                  { label: '三', value: 2.2, waste: 0 }, { label: '四', value: 2.5, waste: 0 },
                  { label: '五', value: 2.8, waste: 0.2 },
                ],
              },
              {
                pool_id: 'demo-bean', gs_codes: ['GS-T-02'], name: '示例咖啡豆B', category: '原料',
                is_core_category: true, cadence: 'daily', unit: '袋', stock_display: '现9袋',
                in_transit_display: '周三在途 +4袋', daily_rate: 3.2, daily_rate_display: '3.2袋/天',
                baseline_rate: 2.7, baseline_rate_display: '2.7袋', delta_pct: 19, trend_dir: 'up',
                trend_eligible: true, days_left: 4.0, recent_waste: 0, flags: ['stopsale'],
                series: [
                  { label: '一', value: 2.8, waste: 0 }, { label: '二', value: 2.9, waste: 0 },
                  { label: '三', value: 3.1, waste: 0 }, { label: '四', value: 3.4, waste: 0 },
                  { label: '五', value: 3.2, waste: 0 },
                ],
              },
              {
                pool_id: 'demo-lid', gs_codes: ['GS-T-03'], name: '示例杯盖C', category: '包材',
                is_core_category: true, cadence: 'daily', unit: '个', stock_display: '现420个',
                in_transit_display: '', daily_rate: 170, daily_rate_display: '170个/天',
                baseline_rate: 118, baseline_rate_display: '118个', delta_pct: 44, trend_dir: 'up',
                trend_eligible: true, days_left: 2.5, recent_waste: 0, flags: ['takeover'],
                series: [
                  { label: '一', value: 110, waste: 0 }, { label: '二', value: 124, waste: 0 },
                  { label: '三', value: 142, waste: 0 }, { label: '四', value: 160, waste: 0 },
                  { label: '五', value: 170, waste: 0 },
                ],
              },
              {
                pool_id: 'demo-syrup', gs_codes: ['GS-T-04'], name: '示例果浆D', category: '果浆',
                is_core_category: true, cadence: 'daily', unit: '盒', stock_display: '现11.4盒',
                in_transit_display: '', daily_rate: 0.25, daily_rate_display: '0.25盒/天',
                baseline_rate: 0.45, baseline_rate_display: '0.45盒', delta_pct: -44, trend_dir: 'down',
                trend_eligible: true, days_left: 31, recent_waste: 1.4, flags: ['high_waste'],
                series: [
                  { label: '一', value: 0.42, waste: 0 }, { label: '二', value: 0.36, waste: 0.4 },
                  { label: '三', value: 0.30, waste: 0 }, { label: '四', value: 0.24, waste: 0.5 },
                  { label: '五', value: 0.18, waste: 0.5 },
                ],
              },
              {
                pool_id: 'demo-oat', gs_codes: ['GS-T-05'], name: '示例燕麦乳E', category: '乳品',
                is_core_category: true, cadence: 'daily', unit: '箱', stock_display: '现4箱2盒',
                in_transit_display: '周二在途 +1箱', daily_rate: 1.1, daily_rate_display: '1.1箱/天',
                baseline_rate: 1.35, baseline_rate_display: '1.35箱', delta_pct: -18, trend_dir: 'down',
                trend_eligible: true, days_left: 4.8, recent_waste: 0, flags: [],
                series: [
                  { label: '一', value: 1.4, waste: 0 }, { label: '二', value: 1.3, waste: 0 },
                  { label: '三', value: 1.2, waste: 0 }, { label: '四', value: 1.0, waste: 0 },
                  { label: '五', value: 0.95, waste: 0 },
                ],
              },
              {
                pool_id: 'demo-flat', gs_codes: ['GS-T-06'], name: '示例椰香基底F', category: '基底',
                is_core_category: true, cadence: 'daily', unit: '箱', stock_display: '现2箱1盒',
                in_transit_display: '', daily_rate: 0.6, daily_rate_display: '0.6箱/天',
                baseline_rate: 0.6, baseline_rate_display: '0.6箱', delta_pct: 0, trend_dir: 'flat',
                trend_eligible: false, days_left: 4.5, recent_waste: 0, flags: ['stagnant'],
                series: [
                  { label: '一', value: 0.6, waste: 0 }, { label: '二', value: 0.6, waste: 0 },
                  { label: '三', value: 0.6, waste: 0 }, { label: '四', value: 0.6, waste: 0 },
                  { label: '五', value: 0.6, waste: 0 },
                ],
              },
              {
                pool_id: 'demo-tea', gs_codes: ['GS-T-07'], name: '示例原叶茶G', category: '茶基',
                is_core_category: true, cadence: 'weekly', unit: '袋', stock_display: '现5袋',
                in_transit_display: '', daily_rate: 0.5, daily_rate_display: '0.5袋/天',
                baseline_rate: 0.4, baseline_rate_display: '0.4袋', delta_pct: 25, trend_dir: 'up',
                trend_eligible: true, days_left: 10, recent_waste: 0, flags: ['exit'],
                series: [
                  { label: 'W1', value: 0.35, waste: 0 }, { label: 'W2', value: 0.4, waste: 0 },
                  { label: 'W3', value: 0.48, waste: 0 }, { label: 'W4', value: 0.55, waste: 0 },
                ],
              },
            ],
          },
        }),
        workspace: async () => null,
        persist: async () => {},
        scheduleListReferenceBaselines: async () => [
          {
            id: 1,
            scope: 'reference',
            sourceLabel: '参考门店 A',
            weekStart: '2026-12-21',
            note: '合成对照样本',
            updatedAt: '2026-12-29T08:00:00Z',
            days: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, hours: i < 5 ? 36 : 28, cups: i < 5 ? 410 : 310 })),
          },
        ],
        scheduleSaveReferenceBaseline: async (x) => ({ id: 2, scope: 'reference', ...x, updatedAt: new Date().toISOString() }),
        scheduleDeleteReferenceBaseline: async () => ({ deleted: true }),
        scheduleCaptureReferenceBaseline: async () => ({ open: false, partition: '', ephemeral: true, currentHost: '' }),
        leap: async (_, week, actual) => actual ? {
          ok: true,
          actual: {
            week,
            days: Array.from({ length: 7 }, (_, i) => ({ closed: i === 4, start: 14, end: 37 })),
            people: ['主管A', '全职B', '伙伴C', '伙伴D'].map((name, j) => ({
              name,
              used: j < 2 ? 132 : 96,
              replace: 12,
              base: j < 2 ? 120 : 84,
              cap: j < 2 ? 180 : 140,
              shifts: Array.from({ length: 7 }, (_, i) => {
                if (i === 4) return null
                if (i === 0) return [
                  { start: 13, end: 22, rest_start: 0, rest_end: 0 },
                  { start: 15, end: 34, rest_start: 19, rest_end: 24 },
                  { start: 22, end: 38, rest_start: 26, rest_end: 31 },
                  null,
                ][j]
                if (i > 4) return j === i - 5 ? { start: 13, end: 38, rest_start: 0, rest_end: 0 } : null
                if (j === (i + 1) % 4) return { start: 13, end: 38, rest_start: 20, rest_end: 25 }
                if (j === i) return { start: 15, end: i === 3 ? 38 : 34, rest_start: 25, rest_end: 29 }
                return null
              }),
            })),
          },
        } : { ok: false, reason: '模拟离线' },
        compassLabor: async () => ({ ok: false, reason: '模拟离线' }),
        listenPull: () => () => {},
        solve: async () => ({ plans: [] }),
        copyRoster: async () => {},
        clipboardWriteText: async () => {},
        snapshotPng: async () => null,
        chrome: async () => {},
        open: async () => {},
        start: async () => {},
        diagnose: async () => '',
        listen: () => () => {},
        leapInventoryRun: async () => ({
          mode: 'dry-run', date: BIZ_DATE, counts: { inventory: { rows: 44, documents: 1 } },
          wash_stock: [], filtered_misc: 0, filtered_zero: 0, pending_new_skus: [],
          snapshot_99: { status: 'unavailable', updated_at: null, chunks: 0, reason: '' },
          snapshot_97: { status: 'unavailable', updated_at: null, chunks: 0, reason: '' },
          audit_report_path: null,
        }),
        leapInventoryCancel: async () => ({ cancelled: false }),
        listenLeapProgress: () => () => {},
        lossStatusCheck: async () => ({
          stop_sale: { status: 'ok', label: '已完成', slices: { A: true, B: true, C: true }, item_rows: 10, goods_rows: 6, missing_files: [] },
          material_loss: { status: 'ok', label: '已出账', settled_date: BIZ_DATE, daily_rows: 12, mtd_rows: 20, missing_files: [] },
          cloud_ledger: { status: 'ok', settled_date: BIZ_DATE, daily_loss_rate: 1.08, mtd_loss_rate: 1.12, daily_stopsale_rate: 0.25, mtd_stopsale_rate: 0.31 },
          snapshot_99: { status: 'ok', updated_at: '2026-12-30T08:00:00', date_range: ['2026-12-01', BIZ_DATE], chunks: 10, reason: '' },
          daily_avg_cups: { value: 416 },
        }),
        gsheetsAuthStatus: async () => ({ binary_found: false, binary_path: null, authenticated: false, masked_email: '', reason: '纯本地模式' }),
        listenGsheetsAuth: () => () => {},
        opsArchiveList: async () => [
          {
            issueDate: '2026-12-28',
            relDir: '20261228_运营档案',
            pdfFiles: ['20261228_运营档案.pdf'],
            pageImages: ['page_01.png', 'page_02.png'],
            hasPageMap: true,
            summaryText: '【本周重点】\n• 琥珀拿铁与茉莉冰茶更新出品温度指引\n【效期调整】\n• 冷藏基底统一 48h 标签周期',
            searchText: '琥珀拿铁 茉莉冰茶 48h',
            updatedAt: '2026-12-28T10:00:00Z',
          },
        ],
        opsArchiveReadPage: async (issueDate, idx) => ({
          issueDate,
          index: idx || 0,
          total: 2,
          fileName: `page_0${(idx || 0) + 1}.png`,
          kind: 'image',
          dataUrl: makePosterDataUrl('门店运营事务周刊（合成示例）', (idx || 0) + 1),
          sizeBytes: 12480,
        }),
        opsArchiveSaveSummary: async (issueDate, summaryText) => ({
          issueDate, relDir: `${issueDate.replace(/-/g, '')}_运营档案`, pdfFiles: [], pageImages: [],
          hasPageMap: true, summaryText, searchText: summaryText, updatedAt: new Date().toISOString(),
        }),
        opsArchiveAiDigest: async () => ({ summaryText: '示例摘要', calendarDraft: '' }),
        recipesList: async () => syntheticRecipes,
        recipesUpsert: async (input) => ({ id: input.id || 99, ...input, updatedAt: new Date().toISOString() }),
        recipesDelete: async () => ({ deleted: true }),
        recipesExportXlsx: async () => ({ saved: true, fileName: 'recipes-demo.xlsx', sheets: [], totalRows: 77, sizeBytes: 24576 }),
        recipesPushToMini: async () => ({ synced: 77, message: '已同步 77 款精简配方至单屏机' }),
        driveMirrorGetConfig: async () => ({ targetDir: '', frequency: 'off', encrypted: false, lastBackupAt: null, lastBackupFile: null, lastStatus: 'idle' }),
        driveMirrorSaveConfig: async (p) => ({ targetDir: '', frequency: 'off', encrypted: false, lastBackupAt: null, lastBackupFile: null, lastStatus: 'idle', ...p }),
        opsWeeklyInspect: async (date) => ({ date, status: 'empty', pdfCount: 0, pdfNames: [], examPdfNames: [], totalBytes: 0, pages: 0, hasPageMap: false, hasRawPages: false, missingItems: [], otherFileCount: 0, files: [] }),
        opsWeeklyOpenDir: async () => {},
        listenOps: () => () => {},
        mini: {
          getConfig: async () => ({
            config: { keysDir: '本地隔离配置', xlsxPath: 'demo_recipes.xlsx', opsConfigPath: '' },
            keysReady: true,
            ossKeysPresent: true,
            fcConfigPresent: true,
            xlsxReady: true,
            xlsxFileName: 'demo_recipes.xlsx',
            opsSource: 'default',
            opsUpdatedAt: '2026-12-30T09:00:00Z',
          }),
          saveConfig: async (c) => ({ config: c, keysReady: true, ossKeysPresent: true, fcConfigPresent: true, xlsxReady: true, xlsxFileName: 'demo_recipes.xlsx', opsSource: 'default', opsUpdatedAt: null }),
          pickPath: async () => null,
          loadOpsConfig: async () => ({
            emergencyNotices: [],
            opsNotices: [{ id: 'ops_1', level: 'launch', tag: '重点', startDate: '2026-12-28', expireDate: '2027-01-05', title: '琥珀拿铁冬季版上线', detail: '核对示范原料' }],
            presets: { brew: [{ name: '示例茶汤', brewMinutes: 8, expiryMinutes: 240, status: 'active' }], expiry: [{ name: '示例小料', minutes: 240, category: 'solid', status: 'active' }] },
            closingChecklist: [{ id: 'cl_1', text: '当日闭店复核项' }],
          }),
          saveOpsConfig: async (c) => c,
          healthCheck: async () => ({ ok: true, http_status: 200, configured: true, service: 'demo-bridge', latency_ms: 28, error: '' }),
          listLicenses: async () => ({ devices: [], codes: [] }),
          loadRecipes: async () => ({
            categories: ['本周上新', '咖啡', '茶饮', '非咖啡'],
            total: miniRecipes.length,
            overridden_count: miniRecipes.filter((x) => x.is_overridden).length,
            recipes: miniRecipes,
          }),
          saveRecipeOverride: async () => ({ categories: [], total: 0, overridden_count: 0, recipes: [] }),
          resetRecipeOverride: async () => ({ categories: [], total: 0, overridden_count: 0, recipes: [] }),
          pushStoreSync: async () => ({
            version: '1.0.0',
            updated_at: '2026-12-30T09:30:00+08:00',
            recipe_count: miniRecipes.length,
            overridden_count: miniRecipes.filter((x) => x.is_overridden).length,
            size_bytes: 28672,
            sync_sha256: 'a'.repeat(64),
            manifest_sha256: 'b'.repeat(64),
            preserved_nodes: ['app', 'voices'],
          }),
          saveLocalSync: async () => ({ saved: true, output_name: 'store_sync.json', recipe_count: miniRecipes.length, overridden_count: 20 }),
          verifyCloudReadonly: async () => ({ ok: true, version: '1.0.0', updated_at: '', recipe_count: miniRecipes.length, emergency_count: 0, ops_count: 1, size_bytes: 28672, sha256_prefix: 'abcdef123456', has_app_node: true, has_voices_node: true }),
          listVoicePacks: async () => ({ version: '1.0.0', updated_at: '2026-12-30T09:00:00+08:00', ffmpeg_available: true, packs: [] }),
        },
      }
    })

    const raw = {}

    // --- 02 Lock Screen (captured first while unlocked = false) ---
    await page.goto(pathToFileURL(DIST_HTML).href)
    await page.locator('.splash').waitFor({ state: 'detached' })
    await page.locator('.unlockShell').waitFor()
    await page.waitForTimeout(900)
    await sanitizeDomAndAssert(page, '02-lock')
    raw.lock = await page.screenshot({ type: 'png' })

    // Unlock into main shell
    await page.getByPlaceholder('输入本机解锁口令').fill('demo-pass')
    await page.getByText('解锁', { exact: true }).click()
    await page.locator('.ovWrap').waitFor()
    await page.waitForTimeout(950)

    // --- 01 Dashboard ---
    await sanitizeDomAndAssert(page, '01-dashboard')
    raw.dashboard = await page.screenshot({ type: 'png' })

    // --- 03 Inventory ---
    await page.locator('aside').getByText('每日盘点', { exact: true }).click()
    await page.locator('.ivGapShell').waitFor()
    await page.waitForTimeout(450)
    await sanitizeDomAndAssert(page, '03-inventory')
    raw.inventory = await page.screenshot({ type: 'png' })

    // --- 04 Review & Trends ---
    await page.locator('aside').getByText('审单与趋势', { exact: true }).click()
    await page.locator('.reviewPage').waitFor()
    await page.waitForTimeout(450)
    await page.locator('.rvListRows .rvRow').first().click().catch(() => {})
    // Tighten vertical rhythm slightly for clean 1360x800 framing so X-axis labels never clip
    await page.evaluate(() => {
      const style = document.createElement('style')
      style.id = 'showcase-review-fit'
      style.textContent = `
        .reviewPage { gap: 10px !important; padding-bottom: 12px !important; }
        .rvInspector { padding: 14px 18px 12px !important; }
        .rvInspChart { max-height: 290px !important; }
        .rvInspChart svg { max-height: 280px !important; width: 100% !important; height: auto !important; }
        .rvInspFoot { margin-top: 6px !important; padding-top: 8px !important; }
      `
      document.head.appendChild(style)
    })
    await page.waitForTimeout(300)
    await sanitizeDomAndAssert(page, '04-review')
    raw.review = await page.screenshot({ type: 'png' })
    await page.evaluate(() => document.getElementById('showcase-review-fit')?.remove())

    // --- 05 Loss & Stopsale (pure local view, zero .py, zero snapshot) ---
    await page.locator('aside').getByText('损耗与停售', { exact: true }).click()
    await page.locator('.lossWorkspace').waitFor()
    await page.waitForTimeout(450)
    await sanitizeDomAndAssert(page, '05-loss')
    raw.loss = await page.screenshot({ type: 'png' })

    // --- 06 Schedule (read mock actuals + open fixed Store Rules modal with 180 / 95 / 108) ---
    await page.locator('aside').getByText('排班计算', { exact: true }).click()
    await page.locator('.planner').waitFor()
    await page.waitForTimeout(350)
    await page.getByText('读取外部实排', { exact: true }).click().catch(() => {})
    await page.waitForTimeout(450)
    await page.getByText('门店规则', { exact: true }).click()
    await page.locator('.schRefModal').waitFor()
    // Fill neutral demonstration rule thresholds (never default 200 / 105 / 112)
    const ruleInputs = page.locator('.schRulesGrid input[type="number"]')
    await ruleInputs.nth(0).fill('180')
    await ruleInputs.nth(1).fill('95')
    await ruleInputs.nth(2).fill('108')
    // Also neutralize visible monthly cap inputs behind modal if any
    await page.evaluate(() => {
      for (const inp of document.querySelectorAll('input[type="number"]')) {
        if (inp.value === '200') inp.value = '180'
        if (inp.value === '165') inp.value = '140'
        if (inp.value === '105') inp.value = '95'
        if (inp.value === '112') inp.value = '108'
      }
    })
    await page.waitForTimeout(300)
    await sanitizeDomAndAssert(page, '06-schedule')
    raw.schedule = await page.screenshot({ type: 'png' })
    await page.locator('.schRefModal').getByText('取消', { exact: true }).click()

    // --- 07 Ops & Recipes (Tab 2: 77 synthetic drinks matrix) ---
    await page.locator('aside').getByText('运营与配方', { exact: true }).click()
    await page.locator('.oarShell').waitFor()
    await page.waitForTimeout(250)
    await page.locator('.oarSeg').getByRole('tab', { name: '在售配方与效期' }).click()
    await page.locator('.rcpTable').waitFor()
    await page.waitForTimeout(450)
    await sanitizeDomAndAssert(page, '07-recipes')
    raw.recipes = await page.screenshot({ type: 'png' })

    // --- 08 Mini Console (Tab: 在售配方 + trigger push receipt banner) ---
    await page.locator('aside').getByText('单屏机控制台', { exact: true }).click()
    await page.locator('.miniPage').waitFor()
    await page.waitForTimeout(250)
    await page.locator('.miniTabs').getByRole('tab', { name: /在售配方/ }).click()
    await page.locator('.miniRecipeTable').waitFor()
    await page.waitForTimeout(350)
    await page.locator('.miniPushBar button.primary').click()
    await page.waitForTimeout(350)
    // Make push receipt concise & crystal clear per spec
    await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.miniPushBar *, [role="status"], .toast, .notify')]
      for (const el of nodes) {
        if (el.children.length === 0 && el.textContent && el.textContent.includes('已推送 v1.0.0')) {
          el.textContent = '已推送 · 精简配方就绪（77 款）'
        }
      }
    })
    await sanitizeDomAndAssert(page, '08-mini-console')
    raw.mini = await page.screenshot({ type: 'png' })

    // --- Compose Hero Banner (2880x1120) & 8 Studio Showcase Cards (2400x1520) ---
    const toDataUrl = (buf) => `data:image/png;base64,${buf.toString('base64')}`

    const compPage = await browser.newPage({ viewport: HERO_VP, deviceScaleFactor: 2 })
    await compPage.route(/^https?:/, (r) => r.abort())
    await compPage.setContent(
      buildHeroHtml({
        mainUrl: toDataUrl(raw.dashboard),
        leftUrl: toDataUrl(raw.recipes),
        rightUrl: toDataUrl(raw.inventory),
      }),
      { waitUntil: 'load' },
    )
    await compPage.waitForTimeout(200)
    await sanitizeDomAndAssert(compPage, 'hero-banner')
    await compPage.screenshot({ path: path.join(OUT_DIR, 'hero-banner.png'), type: 'png' })

    const cards = [
      { file: '01-dashboard.png', idx: '01', key: 'dashboard', title: '总控台 · 多态王冠与动态进度环', subtitle: '320px 纯 Canvas 2D 王冠 · 手动打勾/忽略 · 实时计数' },
      { file: '02-lock.png', idx: '02', key: 'lock', title: '解锁与建店 · 260px 王冠交互与 30 秒冷启动', subtitle: '无套盒通透锁屏 · 键入共振 · 真实探活底栏' },
      { file: '03-inventory.png', idx: '03', key: 'inventory', title: '每日盘点 · 14 天缺口探测与顺序补齐', subtitle: '单一日期条 · 闭店跳过 · 直写本地 SQLite' },
      { file: '04-review.png', idx: '04', key: 'review', title: '审单与趋势 · 本地四维联合引擎', subtitle: '缺货隔离防误判滞销 · 在途实收分离 · 参数化抽屉' },
      { file: '05-loss.png', idx: '05', key: 'loss', title: '损耗与停售 · 单层账本与流光缓冲', subtitle: '无云端快照 · 无脚本名 · 4 张业务状态卡' },
      { file: '06-schedule.png', idx: '06', key: 'schedule', title: '排班计算 · 门店规则与用完即焚参考基线', subtitle: '40×22 胶囊开关弹窗 · 多维约束求解 · 跨店对照' },
      { file: '07-recipes.png', idx: '07', key: 'recipes', title: '运营与配方 · 双 Tab 档案与精简速查矩阵', subtitle: '冰/热双行 · 四表联查效期泵头 · 导出 PNG / XLSX' },
      { file: '08-mini-console.png', idx: '08', key: 'mini', title: '单屏机控制台 · 一键桥接 Mini 端', subtitle: '精简配方与四色状态直推 · 零硬编码密钥' },
    ]

    await compPage.setViewportSize(CARD_VP)
    for (const c of cards) {
      await compPage.setContent(
        buildShowcaseHtml({
          title: c.title,
          subtitle: c.subtitle,
          imgDataUrl: toDataUrl(raw[c.key]),
          badgeIndex: c.idx,
        }),
        { waitUntil: 'load' },
      )
      await compPage.waitForTimeout(150)
      await sanitizeDomAndAssert(compPage, c.file)
      await compPage.screenshot({ path: path.join(OUT_DIR, c.file), type: 'png' })
    }

    console.log(`Rendered 9 showcase assets to ${OUT_DIR}`)
  } finally {
    await browser.close()
  }
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
