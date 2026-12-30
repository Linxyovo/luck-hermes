<p align="center">
  <img src="docs/assets/hero-banner.png" width="100%" alt="Luck Hermes v1.0.0" />
</p>

<div align="center">

### 门店本地优先运营指挥台 · Local-First Store Ops Command Center

把散落在表格、脚本和浏览器标签页里的门店日常，收拢成一台电脑就能闭环运行的桌面工作台。

<p>
  <img src="https://img.shields.io/badge/VERSION-v1.0.0-E11D48?style=for-the-badge" alt="Version v1.0.0" />
  <img src="https://img.shields.io/badge/PLATFORM-Windows%2010%2F11-111315?style=for-the-badge" alt="Platform Windows 10/11" />
  <img src="https://img.shields.io/badge/RUNTIME-Electron%2042%20%C2%B7%20Node%2024-334155?style=for-the-badge" alt="Runtime Electron 42 Node 24" />
  <img src="https://img.shields.io/badge/STORAGE-node%3Asqlite-111315?style=for-the-badge" alt="Storage node:sqlite" />
</p>
<p>
  <img src="https://img.shields.io/badge/EXCEL-Zero--Dep%20OOXML-334155?style=for-the-badge" alt="Zero-Dep OOXML" />
  <img src="https://img.shields.io/badge/MOTION-Pure%20Canvas%202D-E11D48?style=for-the-badge" alt="Pure Canvas 2D" />
  <img src="https://img.shields.io/badge/SECURITY-Fail--Closed%20%C2%B7%20Zero--PII-111315?style=for-the-badge" alt="Security Fail-Closed Zero-PII" />
  <img src="https://img.shields.io/badge/LICENSE-MIT-334155?style=for-the-badge" alt="License MIT" />
</p>

</div>

---

## 界面展示 · Studio Showcase

<table align="center">
  <tr>
    <td width="50%" align="center"><img src="docs/assets/01-dashboard.png" alt="总控台 · 多态王冠与动态进度环" width="100%" /></td>
    <td width="50%" align="center"><img src="docs/assets/02-lock.png" alt="解锁与建店 · 260px 王冠交互与 30 秒冷启动" width="100%" /></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/assets/03-inventory.png" alt="每日盘点 · 14 天缺口探测与顺序补齐" width="100%" /></td>
    <td width="50%" align="center"><img src="docs/assets/04-review.png" alt="审单与趋势 · 本地四维联合引擎" width="100%" /></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/assets/05-loss.png" alt="损耗与停售 · 单层账本与流光缓冲" width="100%" /></td>
    <td width="50%" align="center"><img src="docs/assets/06-schedule.png" alt="排班计算 · 门店规则与用完即焚参考基线" width="100%" /></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/assets/07-recipes.png" alt="运营与配方 · 双 Tab 档案与精简速查矩阵" width="100%" /></td>
    <td width="50%" align="center"><img src="docs/assets/08-mini-console.png" alt="单屏机控制台 · 一键桥接 Mini 端" width="100%" /></td>
  </tr>
</table>

> 以上展卡全部由 `scripts/render_readme_showcase.cjs` 在离线环境中基于合成示范数据（**星河示范店 · v1.0.0**）实时渲染截取，不含任何真实门店数据、真实云端链接或商业素材。

---

## 核心特性 · Why v1.0.0

- **真·本地优先（Local-First）**：单门店档案独立维护 `store.db`（WAL 模式 + 外键约束 + `schema_migrations`），告别脆弱的云端表格胶水与中转快照；支持 `VACUUM INTO` 原子打包 `.lhpkg`（可选 AES-256-GCM 加密）一键换机迁移。
- **零重型依赖，拒绝臃肿**：无需 `better-sqlite3` C++ 编译、无 Lottie、无视频资产、无第三方 Excel 依赖包——纯 Node 原生 `zlib`/ZIP 引擎支撑多工作表 OOXML 导出与四表联查 `.xlsx` 导入（内置公式注入与 Zip 边界防爆护栏）；纯 Canvas 2D + SVG 驱动 82 丝多态王冠。
- **四维联动，诚实出数**：缺货状态隔离防误判滞销、在途与实收分离、冷藏解冻核对、近 14 天缺口升序串行补齐；闭店或未出账日诚实标记跳过，空库显式渲染 `—`，绝不伪造假波形或假 0 行。
- **双端协同，按需扩展**：主侧栏精简为 6 项通用店务（总控台、每日盘点、审单与趋势、损耗与停售、排班计算、运营与配方）；排班支持可配置人员类别月工时上限、关键日双人在岗约束、自定义目标达成区间与定期盘点日规则；硬件终端「单屏机控制台」与可选云表/网盘镜像备份默认收起，按需开启，不打扰纯本地用户。

---

## 技术栈与安全底线

| 维度 | 方案与防线 |
| :--- | :--- |
| 桌面壳与隔离 | Electron 42（`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`）、白名单 IPC 与 `mainFrame` 来源校验 |
| 前端与动效 | React 18 + TypeScript + Vite + Tailwind CSS；纯 Canvas 2D 王冠核心，支持 `prefers-reduced-motion` 静态降级与后台 `0 fps` 自动暂停 |
| 数据与引擎 | Node 内置 `node:sqlite` + 17 个内嵌 Python 3 确定性本地引擎（外部排班/库存/经营看板数据源适配器、约束求解、只读导入与校验） |
| 会话与迁移 | 独立命名 `persist:` 分区与用完即焚内存会话 `hermes-ephemeral-<uuid>`（禁 `preload`、沙箱、域名白名单、关闭即销毁）；`scrypt` 本机口令门禁与 AES-256-GCM 加密迁移包 |
| Fail-Closed 护栏 | 网络准入自检与断连自动锁屏、受保护外部业务目录禁写校验、只读导入解耦、进程树回收、脱敏诊断摘要与全仓 Zero-PII 规则 |

---

## 快速开始 · 构建与门禁

### 获取桌面端安装包（Windows 10/11 x64）
前往 **[Releases](../../releases/latest)** 下载单包 `Luck-Hermes-v1.0.0-Setup.exe`，双击安装或直接覆盖升级（保留 `appId` 与本机 `userData` 数据）。

### 本地开发与 9/9 离线门禁
> 所有单元测试、冒烟测试与布局巡检均使用临时目录、模拟替身与离线合成数据执行，不连接真实云端或业务系统。

```bash
# 安装依赖（零新增重型原生依赖）
npm ci

# 1–4. 类型检查 / JS 单测 / Python 单测 / 生产构建
npm run typecheck
npm test
python -B -m unittest discover -s tests -p "test_*.py"
npm run build

# 5–9. 隔离 E2E 冒烟与 9 视图 × 5 视口结构化布局巡检
node tests/smoke.cjs
node tests/inventory-smoke.cjs
node tests/ops-capture.cjs
node tests/leap-session.cjs
node tests/layout-health.cjs

# 本地打包 Windows NSIS 单安装包
npm run dist:win
```

| 门禁项 | 实测结果（v1.0.0） |
| :--- | :---: |
| `npm run typecheck` | ✅ Passed |
| `npm test` | ✅ 99 / 99 |
| `python unittest` | ✅ 238 / 238 |
| `npm run build` | ✅ Passed |
| `smoke` / `inventory-smoke` / `ops-capture` / `leap-session` / `layout-health` | ✅ 5 / 5 Passed（9 视图 × 5 视口） |

---

## 生态协同（可选）

可与 **Luck Hermes Mini** 配套，通过受控本地桥接同步精简配方与效期配置；未启用协同终端的用户可直接以纯本地模式独立闭环运行。

---

## 开源协议 & 免责声明

本项目基于 **[MIT License](LICENSE)** 开源。

`Luck Hermes` 为独立的桌面效率与本地数据分析工具，仓库与发布资产中**不包含**任何真实门店数据、内部接口凭证或专有品牌素材。使用外部系统只读适配能力时，请遵循所在组织的安全合规与授权规范。
