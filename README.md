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
npm test                 # 76 个单元测试（组件、门户/置顶提示词、侧边栏树/导入、Venus 子目录治理、市场白名单与仅市场编辑者边界、飞书鉴权/Git 守卫）
npm run verify           # 完整 10 阶段门禁（提交前 / CI 必跑，含无市场公开变体零泄漏断言与搜索隔离）
```

### 三种角色/方式的编辑闭环

- **AI Agent**：通过 `node scripts/portal.mjs` CLI（`list` / `add-page` / `update-page` / `add-link` / `edit-link` / `import` / `sync` / `check`）和 `rill-kb-edit` Skill 直接修改源文件。详情见仓库内指南页 `/guide/editing`。
- **管理员网页编辑**：访问 `/admin`（左侧黑底激活菜单 + 目录表格 + 搜索/分组筛选 + 原生 `<dialog>` 编辑弹窗）。页面挂载时请求同源 `/api/auth/session`（不带 `Accept: application/json`，因此静态预览不会触发 404），按返回 `mode` 自动选择模式：
  1. **飞书在线管理模式（`live`，生产默认）**：部署了 `npm run start:kb`（`server/kb-server.mjs`）时启用。仅 `ADMIN_FEISHU_IDS` 内且满足内网、非手机、`PC_IPS`、`ADMIN_IPS` 规则的飞书管理员可编辑（规则与试玩台完全一致，普通员工/手机端/非 PC 网段只读且后端强制 403）。保存后后端先在 `enqueueSave` 串行队列内做写前基线校验（落后先快进对齐 GitHub，分叉返回 409、fetch 失败返回 503，均零写入）并按拟写文件字节做幂等判断（无变化 `noop` 不重复提交/构建），有实质变化才写源文件 → 精确 `git add` 本地 `git commit` → 构建并原子切换 `current` symlink 发布（纯 `.md` 正文或外链走 `content-only` 快路径：跳过 `tsc`/demo 重打包/TypeDoc、复用已有产物，通常 5～10 秒即上线；`.mdx` 或缺少已有产物时自动走完整流水线）。GitHub 同步由同一串行队列内的统一 reconcile 负责（4 秒防抖 + 默认 45 秒周期：拉取 GitHub 新提交并自动构建发布、推送本地网页提交，冲突自动 `rebase --abort` 绝不 `reset --hard`），**无需重启进程也不阻塞网页保存，Agent 推 Git 后约 1 分钟内网页自动更新**；`/admin` 每 20 秒轮询 `/api/admin/status` 的实时 `gitRepo.ahead/behind` 与持久化 `gitReconcile` 状态，在分叉或同步异常时显示独立告警条（重启后依然可见）。
  2. **本地写入桥模式**（`npm run edit:dev` 或 `edit:bridge`）：保存直写本机 `portal/catalog.json` 与 `docs/v1/` 源文件并自动同步派生文件；本地 dev 监听重启自动刷新侧边栏与主页。
  3. **File System Access 模式**（桌面 Chrome/Edge 选本地仓库文件夹）：浏览器直接把源文件写入所选目录，无需桥。
  4. **导出文件模式**（纯静态托管站默认）：生成 `.md` / `portal/catalog.json` 等文件供下载并按路径放回仓库，绝不拿浏览器临时状态冒充已保存上线。
- **写入桥安全**：仅绑 `127.0.0.1`，校验回环 `Host`/`Origin`，POST 强制 `X-Rill-Editor: 1` 头与 JSON 体、512KB 上限，外链仅允许 `http/https`（拒绝 `javascript:` 等伪协议）。

### `portal/catalog.json` 与侧边栏热更新机制

- `portal/catalog.json` 是分组、页面条目与外部链接的**目录单一源**；它驱动主页卡片与左侧侧边栏。
- 主页 `docs/v1/index.mdx`（`<PortalHero>`、各组 `<PortalGroupGrid>`、`<PortalApiSummary>`）与各目录 `_meta.json` 由 `npm run sync:portal`（以及每次 CLI/桥保存）自动生成；`npm run check:portal` 校验一致性和漏登记孤儿页面。
- 侧边栏通过 `rspress.config.ts` 内的本地插件 `portalCatalogSidebarPlugin` 在每次 `config` 钩子里**用 `fs.readFileSync` 从磁盘实时读取 `catalog.json`** 重建，避开 Rsbuild `loadConfig` 把静态 import 的 JSON 内联进配置缓存导致改目录不刷新的问题。
- **多级目录自动成树（`theme/sidebar-tree.ts`）**：侧边栏父子关系完全由 `group.dir` 前缀推导（如 `market/cognition` 自动成为 `market` 的子组，不在 `rspress.config.ts` 写死 id 拼接），组内直属条目在前、子目录组在后；有子目录或超过 10 篇的组默认折叠，组标题 `link` 指向该组首个页面（Rspress 首次点击导航并展开）。主页在组有子目录或超过 8 篇时先展示前 6 篇卡片并提供「查看全部 N 篇」前端展开按钮；`/admin` 列表超过 50 条自动分页。
- **独立的知识空间分组**：
  - `Venus 工作室`（目录 `docs/v1/venus/`）：只维护「经验」（`venus-exp-`）与「项目」（`venus-project-`）两类记录，强制四行元信息、跨子目录一主题一页与已合并短格式；`venus-` 前缀 slug 只能放在 Venus 目录树内（根组 `venus` 或子目录组 `venus-` 开头且 `dir` 为 `venus/...` 的组）。当前含子目录组 **`venus-social`「玩吧社交研究」**（`dir: 'venus/social'`，目录 `docs/v1/venus/social/`，路由 `/venus/social/<slug>`），收纳 9 篇游戏内社交/匹配/关系研究记录；`venus-home`、`记录与维护`、`技能系统设计规范` 保留在 Venus 根组。
  - `市场分析`（`group.id = 'market'`，目录 `docs/v1/market/`）：根目录顶层独立市场知识库，侧边栏顶层组 + 顶部导航项直达 `/market/market-home`。下设四个子目录组：`market-cognition`（统一市场认知，`market/cognition`）、`market-history`（历史数据与经验，`market/history`）、`market-assets`（资产复用与世界书，`market/assets`，含独立「世界书入口」页）、`market-data`（数据接口与取数，`market/data`，含真实只读数据查询入口登记表与 `docs/public/market/data-interfaces.json` 机器可读清单）。市场各组使用普通 slug 与普通 Markdown，不走 Venus 前缀和四行格式校验；市场页中的 `- 类型：...` 仅作普通说明文字。

### 批量导入（校验式 import，替代绕检 autoDiscover）

当大量 `.md`/`.mdx` 已写入某个分组目录（如 `docs/v1/venus/` 或新建的子目录组 `docs/v1/venus/competitor/`），需要一次性登记进目录时，用**校验式导入**保持 `catalog.json` 唯一权威源和 Venus 治理规则不被绕过：

- **CLI（本地仓库）**：`node scripts/portal.mjs import --group <groupId或名称> --dry-run` 先预检；通过后执行 `node scripts/portal.mjs import --group <groupId>`（也支持 `--dir market/cognition`、`--partial`、`--json`、`--root <本地仓库路径>`）。**不改动原 `.md`/`.mdx` 文件字节**（自动读 frontmatter `title`/`description` 或首个 H1 作为标题），只原子写入 `catalog.json` 与派生文件，不做 git 操作。
- **事务与校验**：默认整批事务——任一文件不合规（slug 非法/同名双文件/跨组 slug 冲突/标题超长/Venus 元信息缺失或重复主题或合并格式错误等）则**整批不写盘**并逐文件返回原因；`--partial` 才只导入通过项。基线已有非导入可修复的不一致（如已登记页源文件缺失）会拒绝导入；写入后再次跑一致性校验，异常自动回滚。
- **线上 HTTP（在服务端 `enqueueSave` 串行队列内执行，与网页保存/Git 后台同步不并发）**：`POST /kb/api/agent/import`（Agent 写令牌 Bearer）和 `POST /kb/api/admin/import`（飞书管理员 session + CSRF），Body `{ "groupId": "venus", "dryRun": true }` 先毫秒级预检，再正式提交。正式导入成功后在队列内本地 commit → 构建（全部为 `.md` 且有 demo/API 产物时走 `content-only` 快路径，含 `.mdx` 走完整流水线）→ 原子切换 `current` release → 调度后台 Git 推送。`dryRun` 或目录无新文件时不构建、秒级返回。
- **运维红线**：**不要在运行中的服务器 `/opt/rill-dev-kb/repo` 手工执行写模式 `portal.mjs import`**（会绕过服务串行队列、构建切换与后台 Git 推送）；线上批量登记一律走上述 HTTP 接口。
- `verify` 共 **10 个阶段**：Skills 全目录校验 → portal 一致性校验 → 模板 `tsc`+Vite 构建校验 → 全仓 `tsc` → 单元测试 → 根构建+产物断言+搜索回归 → `/kb/` 子路径构建+产物断言+搜索回归 → 公开无市场变体 `/kb/` 构建+零泄漏断言+无市场搜索隔离测试 → 恢复干净根产物 `doc_build` → 清理子路径与公开变体产物目录。

### 市场分析板块的网页访问与编辑权限（显式飞书白名单）

市场分析（`/market/...`）在网页端采用**显式飞书 `open_id` 白名单授权**（不查部门、无需飞书额外权限）。授权名单只存服务器 `/etc/rill-dev-kb.env`，不写进公开 Git 仓库。当前线上策略（对应环境变量名单）：

- **编辑 + 访问（`KB_MARKET_EDIT_OPEN_IDS`）**：陈炯璇、董克敌、李翠贤、赵钰。四人都可阅读市场全部页面并编辑市场内容：
  - 陈炯璇、董克敌本身在 `ADMIN_FEISHU_IDS` 内，拥有全站管理员权限（含市场导入、外链等全部管理员能力）。
  - **李翠贤、赵钰属于「仅市场编辑授权」（不要求写进 `ADMIN_FEISHU_IDS`，全站管理员名单不变）**：在受管内网 PC（非手机、命中 `PC_IPS`）登录后打开 `/admin` 即可编辑、新建、保存市场页面并上传附件（同样自动构建发布与 Git 提交），后台目录和编辑弹窗只显示市场分组。限制边界：不能新建/修改外链、不能新建分组、不能把市场页与非市场页跨组搬动、不能通过编辑接口读取非市场页源文件、不能签发 Agent 令牌、不能调批量 import 或管理状态接口（这些仍仅限 `ADMIN_FEISHU_IDS`）；手机或非内网环境下自动变为只读。
- **仅访问（阅读，不含编辑）（`KB_MARKET_ACCESS_OPEN_IDS`）**：孙志超、张肖依、马松枝、梁名珠。可读市场全部网页、`.md`、`data-interfaces.json` 以及完整版侧边栏/主页/搜索/`llms`，但**不能**编辑市场页面（即使孙志超本身是全站管理员，市场板块也保持只读；梁名珠与张肖依、马松枝一样无需是全站管理员即可阅读）。`KB_MARKET_EDIT_OPEN_IDS` 中的成员自动包含在访问名单内。
- **名单外的人一律不可访问市场板块**：不在两个名单中的飞书用户（即使 `ADMIN_FEISHU_IDS` 里的其它管理员）访问 `/market/*` 一律 403，`/api/auth/session` 返回 `marketAccess.allowed=false`。

- **双构建产物隔离（不是仅隐藏菜单）**：每次发布（`publish-release.mjs` 或服务端保存/导入）会构建两份独立静态站并放在 `releases/<stamp>/` 下：`market/` 为完整版（含市场路由、侧边栏、主页卡片、搜索索引、JS bundle、`llms*.txt`），`public/` 为无市场公开版（路由、sitemap、侧边栏、主页、JS bundle、搜索索引 JSON、`llms*.txt` 全部物理不含市场页面内容，构建断言 `check-build.mjs` 会对所有 HTML/MD/TXT/JSON/JS 扫描市场正文与目录哨兵确保零泄漏）。
- **请求分流**：服务端 `kb-server.mjs` 按请求者的 `open_id` 是否在访问名单内选择视图——无访问权用户请求非市场静态文件都从 `public/` 读取（侧边栏/主页/搜索看不到市场板块）；请求 `/market/*` 页面、`.md`、JSON 一律 403（HTML 请求返回干净的 403 说明页）。
- **令牌与后台接口同步收紧**：通用只读 `KB_AGENT_API_TOKEN` 和 Agent 令牌的 Bearer 头**不能**直接读取 `/market/*` 静态文件（必须飞书用户本人 session）；`/api/agent/page` 按令牌归属人的访问权校验，`/api/agent/save|import` 与 `/api/admin/page|save|import` 按操作者/归属人的**编辑权**校验（跨组「搬走」市场 slug 也会拦截）；`/api/admin/portal` 只对拥有市场编辑权的用户输出市场分组（仅访问用户不在编辑器列表看到它们）。
- **配置生效方式**：白名单在服务启动时从环境变量读入内存（`O(1)` 集合查询，运行时零飞书 API 调用），修改 `/etc/rill-dev-kb.env` 的 `KB_MARKET_EDIT_OPEN_IDS` / `KB_MARKET_ACCESS_OPEN_IDS` 后执行 `systemctl restart rill-dev-kb` 生效（会话持久化，重启不掉登录态）；配置格式非 `ou_` 开头会拒绝启动并报配置错误。
- **公开 GitHub 边界不变**：网页可见权限只保护线上网页与 HTTP 接口；`siskosun/rill-dev-kb` 是公开仓库，`docs/v1/market/` 源文件与 Git 历史在 GitHub 上仍公开可读。内部敏感经营数值、密钥不要写进市场正文或附件，应通过受控数据接口/内网平台获取。
- 详细名单运维说明见 `deploy/online-server.md`「市场分析板块访问与编辑授权」一节。

构建固定 `RSPRESS_PERSISTENT_CACHE=false`（Rspress 默认持久缓存的 `cacheDigest` 不含 `base`，跨根/子路径复用会污染链接前缀）；`clean-generated` 原子移出旧目录再尽力删除以兼容删除保护沙箱；`check-build.mjs` 按 `sitemap.xml` 全路由校验 HTML+`.md`、精确 base 前缀、demo 资源与 TypeDoc 页面。

## 目录一览

| 路径 | 作用 | 是否人工编辑 |
| --- | --- | --- |
| `portal/catalog.json` | 分组、目录页面项与外部链接的单一配置源（驱动主页卡片与左侧目录树） | 通过 CLI / 管理页 / bridge 写，也可手编后 sync |
| `docs/v1/` | 正文 Markdown/MDX 源（单版本，无 v2 版本树）；主页 `docs/v1/index.mdx` 为 catalog 派生文件 | 正文手编或工具写；`index.mdx` 自动生成 |
| `docs/v1/admin.mdx` | 管理后台页 `/admin`（`pageType: doc-wide`） | 是 |
| `components/` | 纯 TS 组件（`ObjectPool`、`CooldownGate`） | 是（配 TSDoc） |
| `web/portal/` | 主页组件（Hero 摘要框、分组卡片、API 入口） | 是 |
| `web/admin/` | 管理页组件（目录列表、搜索筛选、超过 50 条分页、原生 dialog 表单、多模式保存） | 是 |
| `theme/global.css` | PandaWiki 风格侧边栏激活竖条/圆角、通用按钮样式 | 是 |
| `theme/portal-shared.ts` | 跨 Node 与浏览器的纯校验、catalog 更新、主页限量判定与分页纯函数 | 是 |
| `theme/sidebar-tree.ts` | 按 `dir` 前缀推导侧边栏父子树、入口 link 与默认折叠规则（不写死 group id） | 是 |
| `scripts/import-pages.ts` | 校验式批量导入核心（CLI 与服务端 HTTP 共用，原子提交/回滚，零 git 操作） | 是 |
| `server/market-access.mjs` | 市场板块显式 `open_id` 白名单判定（编辑+访问名单、仅访问名单、访问并集计算，纯内存零外呼） | 是 |
| `scripts/release-variants.mjs` | 双视图构建与发布组装（`releases/<stamp>/market` 完整版 + `public` 无市场版） | 是 |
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
- `e2e-report.json`：针对**生产静态构建**的 E2E 报告（运行 `npm run test:e2e`，43 项断言，覆盖可玩 Phaser demo、中文搜索（条件等待）、PandaWiki 新主页与管理页只读导出模式、站点名与置顶文档顺序/加粗/三篇飞书链接、置顶文档底部 OneDev 提示词代码块与一键复制按钮真实剪贴板一致性验证、市场分析顶层组四子目录嵌套与默认折叠及无 v2 残留，且断言仓库不产生幽灵文件、控制台零报错）。
- `admin-edit-e2e-report.json`：针对**本机写入桥 + dev 热更新模式**的 E2E 报告（运行 `npm run test:e2e:admin`，16 项断言，脚本自动起临时桥与 dev 服务、跑安全与读写断言、结束后自动还原测试数据并通过一致性检查）。
- `live-server-e2e-report.json`：针对**线上飞书登录 + 管理员在线编辑模式**的 E2E 报告（运行 `npm run test:e2e:live`，65 项断言，模拟 Caddy Cookie 分流回调 + 模拟飞书 OAuth + 本地 bare Git 远端 + 真实 Chrome 与真实双视图构建切换 release，验证普通员工/手机/非 PC 网段拒绝写入、市场板块白名单隔离（白名单内可见/名单外 403 且 public 视图零市场链接/通用 token 401/仅市场编辑者非全站管理员时 `/admin` 只显市场分组并可开编辑弹窗）、GitHub push 后周期 reconcile 自动拉取构建发布且双视图齐全、Agent 编辑令牌的生成/独立保存/吊销、正文内容快路径构建（content-only）+ Git 后台防抖推送、网页上传附件自动插链与发布、粘贴自动提取链接以及 CSP 零报错）。

两套脚本都可用环境变量 `PLAYWRIGHT_CORE_PATH` 或本地临时安装的 `playwright-core` 驱动本机 Chrome/Edge（路径用 `CHROME_PATH` 覆盖）。截图 `*.png` 输出在 `verification/`（gitignore，可随时用脚本重新生成）。
