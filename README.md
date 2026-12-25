# 巴吉度知识库（Git + Rspress 2.2.0）

面向 Rill（**Phaser 4.3 + TypeScript 5.9**）的人机共用研发知识库。采用 **PandaWiki 风格门户界面**（左侧目录树 + 顶部居中搜索 + 主页「内容摘要」灰框与分组卡片 + 右侧小节大纲 + 管理后台页 `/admin`），支持 **AI Agent 和管理员**共同编辑页面正文与外部链接。

约定在**独立 Git 仓库**中以源码文件（`portal/catalog.json`、`docs/`、`components/`、`templates/`、`tests/`、Skills 源）作为唯一权威版本；Rspress 从同一份源构建出静态 HTML 站与给 AI 阅读的 Markdown（每页 `.md`、`llms.txt`）。所有编辑都落到同一批 Git 源文件，绝不使用浏览器缓存冒充保存。

- 代码仓库：`https://github.com/siskosun/rill-dev-kb`（公开仓库；飞书密钥、会话密钥、`ADMIN_FEISHU_IDS` 等只放服务器环境文件，不入库）。
- 当前线上部署：`https://wbgameshelf.dynv6.net/kb/`（部署在试玩台主机 `172.31.0.231`，通过 `server/kb-server.mjs` 提供**与试玩台一致的飞书登录与管理员权限**，管理员可在网页直接编辑并自动提交 Git、构建发布；纯静态托管时 `/admin` 仍自动保持只读导出模式）。详见 `deploy/online-server.md`。

## 运行环境

- **Node >= 22.18.0**（`package.json` `engines.node` 已声明）：Node 原生免 flag 执行 `.ts`（type stripping）自 22.18.0 起默认开启；测试文件由 `scripts/run-unit-tests.mjs` 显式枚举传给 `node --test`，兼容 Node 22 与 Node 26（已在官方 Node 22.23.4 与 26.10 实测）。
- 包管理器：npm（`package-lock.json` 锁版本）。

## 快速开始、编辑模式与门禁

```bash
npm ci
npm run build            # 单目标生产构建（默认根路径 doc_build；含 TypeDoc 与全量产物断言）
npm run preview          # 预览生产构建（http://127.0.0.1:4173）
npm run dev              # 普通开发模式（改仓库文件后热更新，但管理页只走导出）

# 管理员网页实时编辑模式（推荐本机写稿）：同时启动 Rspress dev (4173) 与本地写入桥 (127.0.0.1:4175)
npm run edit:dev
# 若已有 npm run dev 在跑，只需单独启动写入桥：
npm run edit:bridge

# 质量门禁与测试
npm test                 # 42 个单元测试（组件、门户/站点配置、搜索 + 飞书鉴权/权限矩阵/CSRF/会话/Git 提交隔离）
npm run verify           # 完整 9 阶段门禁（提交前 / CI 必跑）
```

### 三种角色/方式的编辑闭环

- **AI Agent**：通过 `node scripts/portal.mjs` CLI（`list` / `add-page` / `update-page` / `add-link` / `edit-link` / `sync` / `check`）和 `rill-kb-edit` Skill 直接修改源文件。详情见仓库内指南页 `/guide/editing`。
- **管理员网页编辑**：访问 `/admin`（左侧黑底激活菜单 + 目录表格 + 搜索/分组筛选 + 原生 `<dialog>` 编辑弹窗）。页面挂载时请求同源 `/api/auth/session`（不带 `Accept: application/json`，因此静态预览不会触发 404），按返回 `mode` 自动选择模式：
  1. **飞书在线管理模式（`live`，生产默认）**：部署了 `npm run start:kb`（`server/kb-server.mjs`）时启用。仅 `ADMIN_FEISHU_IDS` 内且满足内网、非手机、`PC_IPS`、`ADMIN_IPS` 规则的飞书管理员可编辑（规则与试玩台完全一致，普通员工/手机端/非 PC 网段只读且后端强制 403）。保存后后端串行写源文件 → 本地 `git commit` → 构建并原子切换 `current` symlink 发布（纯 `.md` 正文或外链走 `content-only` 快路径：跳过 `tsc`/demo 重打包/TypeDoc、复用已有产物，通常 5～10 秒即上线；`.mdx` 或缺少已有产物时自动走完整流水线），GitHub `pull --rebase` + `push` 由后台防抖合并同步，**无需重启进程也不阻塞网页保存**。
  2. **本地写入桥模式**（`npm run edit:dev` 或 `edit:bridge`）：保存直写本机 `portal/catalog.json` 与 `docs/v1/` 源文件并自动同步派生文件；本地 dev 监听重启自动刷新侧边栏与主页。
  3. **File System Access 模式**（桌面 Chrome/Edge 选本地仓库文件夹）：浏览器直接把源文件写入所选目录，无需桥。
  4. **导出文件模式**（纯静态托管站默认）：生成 `.md` / `portal/catalog.json` 等文件供下载并按路径放回仓库，绝不拿浏览器临时状态冒充已保存上线。
- **写入桥安全**：仅绑 `127.0.0.1`，校验回环 `Host`/`Origin`，POST 强制 `X-Rill-Editor: 1` 头与 JSON 体、512KB 上限，外链仅允许 `http/https`（拒绝 `javascript:` 等伪协议）。

### `portal/catalog.json` 与侧边栏热更新机制

- `portal/catalog.json` 是分组、页面条目与外部链接的**目录单一源**；它驱动主页卡片与左侧侧边栏。
- 主页 `docs/v1/index.mdx`（`<PortalHero>`、各组 `<PortalGroupGrid>`、`<PortalApiSummary>`）与各目录 `_meta.json` 由 `npm run sync:portal`（以及每次 CLI/桥保存）自动生成；`npm run check:portal` 校验一致性和漏登记孤儿页面。
- 侧边栏通过 `rspress.config.ts` 内的本地插件 `portalCatalogSidebarPlugin` 在每次 `config` 钩子里**用 `fs.readFileSync` 从磁盘实时读取 `catalog.json`** 重建，避开 Rsbuild `loadConfig` 把静态 import 的 JSON 内联进配置缓存导致改目录不刷新的问题。
- `verify` 共 **9 个阶段**：Skills 全目录校验 → portal 一致性校验 → 模板 `tsc`+Vite 构建校验 → 全仓 `tsc` → 单元测试 → 根构建+产物断言+搜索回归 → `/kb/` 子路径构建+产物断言+搜索回归 → 恢复干净根产物 `doc_build` → 清理 `doc_build_subpath`。

构建固定 `RSPRESS_PERSISTENT_CACHE=false`（Rspress 默认持久缓存的 `cacheDigest` 不含 `base`，跨根/子路径复用会污染链接前缀）；`clean-generated` 原子移出旧目录再尽力删除以兼容删除保护沙箱；`check-build.mjs` 按 `sitemap.xml` 全路由校验 HTML+`.md`、精确 base 前缀、demo 资源与 TypeDoc 页面。

## 目录一览

| 路径 | 作用 | 是否人工编辑 |
| --- | --- | --- |
| `portal/catalog.json` | 分组、目录页面项与外部链接的单一配置源（驱动主页卡片与左侧目录树） | 通过 CLI / 管理页 / bridge 写，也可手编后 sync |
| `docs/v1/` | 正文 Markdown/MDX 源（单版本，无 v2 版本树）；主页 `docs/v1/index.mdx` 为 catalog 派生文件 | 正文手编或工具写；`index.mdx` 自动生成 |
| `docs/v1/admin.mdx` | 管理后台页 `/admin`（`pageType: doc-wide`） | 是 |
| `components/` | 纯 TS 组件（`ObjectPool`、`CooldownGate`） | 是（配 TSDoc） |
| `web/portal/` | 主页组件（Hero 摘要框、分组卡片、API 入口） | 是 |
| `web/admin/` | 管理页组件（目录列表、搜索筛选、原生 dialog 表单、三模式保存） | 是 |
| `theme/global.css` | PandaWiki 风格侧边栏激活竖条/圆角、通用按钮样式 | 是 |
| `theme/portal-shared.ts` | 跨 Node 与浏览器的纯校验、catalog 更新与序列化函数 | 是 |
| `theme/token-search.ts`、`theme/search-hooks.ts` | 中文搜索分词 AND 补丁与合并去重 | 是 |
| `scripts/portal.mjs` / `portal-store.ts` | Agent/人共用 CLI 与 Node 源文件读写层 | 是 |
| `scripts/edit-bridge.mjs` / `dev-with-edit.mjs` | 本地回环写入桥与 `edit:dev` 一键启动器 | 是 |
| `server/auth.mjs` / `session-store.mjs` / `agent-tokens.mjs` / `kb-server.mjs` | 线上飞书 OAuth、权限判定、CSRF、持久化会话、Agent 编辑令牌（哈希存储）与在线编辑发布服务（纯 JS，无新增运行时依赖；含附件上传 `upload-store.mjs`、秒级预检 `validate-content.ts`） | 是 |
| `scripts/publish-release.mjs` | 运维发布与回滚脚本（`--list` / `--rollback-latest` / `--rollback-to <名称>`） | 是 |
| `scripts/public-assets.ts` / `attachment-link-plugin.ts` | 附件路径/base 解析与 rehype 插件：正文中指向 `docs/public/` 附件的普通 Markdown 链接自动重写为带 base 的 `<a download>` | 是 |
| `scripts/`（其余） | 构建流水线、原子清理、全量断言、模板与一致性校验、测试脚本 | 是 |
| `demos/`、`templates/` | Phaser 可玩示例与游戏模板（自动构建验证） | 是 |
| `.agents/skills/` | Agent Skills 唯一编辑源（含 `rill-kb-edit` 等 3 个 Skill） | 是 |
| `.claude/skills/` | Claude Code 全目录同步副本（`sync:skills` 生成） | 否 |
| `AGENTS.md` | AI 工作契约 | 是 |
| `deploy/`、`.github/workflows/`、`.gitea/workflows/` | 线上运维手册、systemd/Caddy 示例、Halo 入口说明与 CI（Node 22.23.4 / 26.x 矩阵） | 是 |
| `doc_build/`、`doc_build_subpath/`、`docs/v1/api/`、`docs/public/demos/` | 构建与生成目录 | 否（gitignore） |
| `verification/` | `e2e-report.json`、`admin-edit-e2e-report.json`、`live-server-e2e-report.json` 入库留档；`*.png` 本地截图（gitignore） | 脚本生成 |

## CI 说明

`.github/workflows/verify.yml` 与 `.gitea/workflows/verify.yml`（Node `22.23.4` 与 `26.x` 矩阵执行 `npm ci && npm run verify`）随仓库提供。内网离线 runner 使用预装 Node ≥ 22.18 环境执行 `npm ci` 与 `npm run verify` 即可。

## 中文搜索补丁（保持前序已验证能力）

默认 `PageSearcher` 对完整查询串做 `includes` 导致空格分隔、缺空格、非连续相邻词 0 召回；本工程用官方 `searchHooks` 叠加 `Intl.Segmenter` 分词 AND（带 `fallbackSegmentQuery` 回退与词边界单字母规则）、归一化 `WeakMap` 缓存、去锚点同页去重、小节深链与失败重试缓存。5 类问题查询均锚定「默认 0 条 → 叠加钩子恢复命中」，并保持多版本隔离与同页不重复。

## 版本固定说明

- Rspress 2.2 安装包名为 **`@rspress/core@2.2.0`**（无 scope 的 `rspress` npm `latest` 仍为 1.47.2）。
- `typescript` 锁 **5.9.3**（TypeDoc 0.28 仅支持 TS `5.0–6.0`，npm `latest` 已到 7.x）。
- `phaser` 锁 **4.3.0**；`flexsearch` 锁 **0.8.212** 并显式声明在 `devDependencies`。

## 子路径与部署

根路径构建 `npm run build`；子路径用 `KB_BASE=kb npm run build`（Git Bash 环境务必写 `kb` 不要写 `/kb/`，避免被 MSYS 改写成 Git 安装路径）。`npm run verify` 已内置 `/kb/` 子路径全量断言与搜索回归。

**当前已部署的线上形态**：`https://wbgameshelf.dynv6.net/kb/`，由 Caddy 把 `/kb/*` 反代到本机 `127.0.0.1:18120` 的 `rill-dev-kb.service`，并用一次性 Cookie 将 KB 的 `/auth/callback` 回调从同域试玩台分流到 KB——因此**无需改动飞书后台已登记的回调 URL，也不影响试玩台登录**。完整部署、权限矩阵、AI Agent Bearer 只读 token 说明与回滚命令见 `deploy/online-server.md`。Halo 侧只需在菜单加一个指向 `https://wbgameshelf.dynv6.net/kb/` 的自定义链接即可（见 `deploy/halo-entry-and-auth.md`）。

## 浏览器验证证据与复现

`verification/` 下保留三份纯文本测试报告（可入 Git）：
- `e2e-report.json`：针对**生产静态构建**的 E2E 报告（运行 `npm run test:e2e`，38 项断言，覆盖可玩 Phaser demo、中文搜索、PandaWiki 新主页与管理页只读导出模式、站点名与置顶文档顺序/加粗/三篇飞书链接及无 v2 残留，且断言仓库不产生幽灵文件、控制台零报错）。
- `admin-edit-e2e-report.json`：针对**本机写入桥 + dev 热更新模式**的 E2E 报告（运行 `npm run test:e2e:admin`，16 项断言，脚本自动起临时桥与 dev 服务、跑安全与读写断言、结束后自动还原测试数据并通过一致性检查）。
- `live-server-e2e-report.json`：针对**线上飞书登录 + 管理员在线编辑模式**的 E2E 报告（运行 `npm run test:e2e:live`，52 项断言，模拟 Caddy Cookie 分流回调 + 模拟飞书 + 本地 bare Git 远端 + 真实 Chrome 与真实构建切换 release，验证普通员工/手机/非 PC 网段拒绝写入、Agent 编辑令牌的生成/独立保存/吊销、正文内容快路径构建（content-only）+ Git 后台防抖推送、网页上传附件自动插链与发布、粘贴自动提取链接以及 CSP 零报错）。

两套脚本都可用环境变量 `PLAYWRIGHT_CORE_PATH` 或本地临时安装的 `playwright-core` 驱动本机 Chrome/Edge（路径用 `CHROME_PATH` 覆盖）。截图 `*.png` 输出在 `verification/`（gitignore，可随时用脚本重新生成）。
