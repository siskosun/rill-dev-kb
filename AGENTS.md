# 巴吉度知识库 · Agent 工作契约

本工程约定：在独立 Git 仓库（`https://github.com/siskosun/rill-dev-kb`）中，`portal/catalog.json`、`docs/` 正文源、`components/`、`templates/`、`tests/` 与 Skills 源文件是唯一权威源；网页（Rspress 2.2.0 静态站）、每页 `.md`、`llms.txt` 和 API 文档都是构建产物。所有编辑一律落 Git 源文件：线上 `server/kb-server.mjs` 在飞书管理员权限 + CSRF 校验后写源文件并自动 commit/push、构建、原子切换 `current` release；纯静态托管站只读导出；本机用 `edit:dev` 回环桥。任何密钥、飞书 `open_id` 白名单、会话密钥、token 都不得写入仓库（只用 `/etc/rill-dev-kb.env`）。

## 目录职责

- `portal/catalog.json`：**目录、分组、页面条目与外部链接的单一配置源**。同时驱动主页卡片和左侧侧边栏。
- `docs/v1/<group.dir>/<slug>.md(x)`：正文 Markdown/MDX 源文件（`group.dir` 支持多级小写目录如 `market/cognition`）。左侧侧边栏由 `theme/sidebar-tree.ts` **按 `dir` 前缀自动推导父子树**（无需改 `rspress.config.ts` 写死父子拼接；组有子目录或超过 10 篇时默认折叠，组标题 `link` 直达首个页面并展开）。主页 `docs/v1/index.mdx`（主页分组与卡片）和各分组 `_meta.json` **由 `portal.mjs` 派生生成，禁止手改**；主页在组有子目录或超过 8 篇时先展示前 6 篇卡片（`limit={6}`）并提供前端「查看全部」展开；`/admin` 目录表格超过 50 条自动分页。
- **Venus 与市场分析边界**：Venus 治理（`scripts/venus-records.ts` + `theme/portal-shared.ts` 的 `isVenusGroup`）作用于整个 **Venus 目录树**（`group.id === 'venus'` 或 `dir` 为 `venus` / 以 `venus/` 开头的分组，例如根组 `venus` 与玩吧社交研究子组 `venus-social` `dir: 'venus/social'`）：经验 `venus-exp-`、项目 `venus-project-` 前缀 + 四行元信息 + 跨子组一主题一页查重 + 已合并 6 行短格式（`转至` 链接支持 `/venus/<slug>` 与 `/venus/<子目录>/<slug>`），`venus-` slug 只能进 Venus 目录组，非 `venus-` slug 不能进任何 Venus 目录组。当前 `venus-social` 收纳社交研究 9 篇记录（`docs/v1/venus/social/`，路由 `/venus/social/<slug>`，`showOnHome: false`）。**市场分析已迁出为根目录顶层独立板块**：父组 `market`（`dir: 'market'`）下含 `market-cognition`（统一市场认知）、`market-history`（历史数据与经验）、`market-assets`（资产复用与世界书，含世界书入口规范页）、`market-data`（数据接口与取数，含已验证只读数据查询入口登记表与 `docs/public/market/data-interfaces.json`）。市场各组使用普通 slug 和普通 Markdown，不强制 Venus 前缀与四行元信息；公开仓库不得写入内部敏感经营数值或密钥，数据明细走受控接口/内网查询。
- `docs/v1/admin.mdx`：管理员可视化编辑页 `/admin`。`docs/v1/api/` 为 TypeDoc 自动产物，不纳管进 `catalog.json`。
- `components/`：纯 TS 组件（与渲染解耦、可 Node 单测）。API 由 `@rspress/plugin-typedoc` 生成。
- `demos/<slug>/`：Phaser 可玩示例（含 `index.html` 的目录自动构建，无需登记 slug）。
- `templates/<slug>/`：游戏模板骨架（`verify` 会对每个模板跑独立 `tsc` 与临时目录 Vite 构建，通过才可标 `verified`）。
- `.agents/skills/<name>/SKILL.md`：Skills 唯一编辑源（含 `rill-kb-edit` 编辑专用 Skill）。`.claude/skills/` 由 `sync:skills` 全目录生成，不要直接编辑。
- `web/`：React 展示组件（`portal/PortalHome.tsx`、`admin/AdminApp.tsx`；`AdminApp` 自动探测 `/api/auth/session` 的 `mode:'live'` 进入线上管理模式，否则回退本地桥 / 文件夹 / 导出模式）。
- `server/`：线上 HTTP 服务（纯 JS `.mjs`，不引入新运行时 npm 依赖）：`auth.mjs`（飞书 OAuth PKCE、会话 HMAC、试玩台同规则 `classifyClient` 与 `checkMutationOrigin`）、`session-store.mjs`（原子写 JSON 持久化会话）、`kb-server.mjs`（鉴权门、静态 release 服务、Bearer 只读、Agent 令牌接口 `/api/agent/me|page|save|upload|validate|import`（另有同语义管理员 session 接口 `/api/admin/import`）、串行仓库队列 `enqueueSave`（`save`/`import` 写盘前统一做基线校验 `ensureSaveBaseFresh`：fetch 后纯落后先 `pull --ff-only` 再写，分叉 409、fetch 失败 503，零写入；保存按 `planSavePayload` 拟写文件最终字节比对，`noop` 不 commit 不重建；本地 commit 用精确路径 `git add`；Git 同步与自动发布统一走同一队列内的 `runReconcileOnce`：防抖 + 周期 `KB_GIT_RECONCILE_INTERVAL_MS` 默认 45s，负责拉取 GitHub 新提交、自动双视图构建切 `current`、推送本地提交，绝不与前台写入并发；`runChild` 超时会杀进程组）、`/api/admin/status` 输出实时 `gitRepo.ahead/behind` 与持久化 `gitReconcile` 状态、`agent-tokens.mjs`（网页管理员签发给 Agent 的写令牌：仅在 `<dataDir>/agent-tokens.json` 存 SHA-256 哈希，明文只签发时返回一次，校验时实时核对归属 open_id 仍在当前 `adminFeishuIds` 内）。
- `scripts/publish-release.mjs`：独立运维发布与回滚脚本（不需要飞书密钥环境变量即可 `--list` / 回滚 symlink）。
- 附件与预检：`scripts/public-assets.ts` + `scripts/attachment-link-plugin.ts`（rehype 插件让指向 `docs/public/` 真实文件的普通 Markdown 链接自动带 base 和 `download`，配合 `rspress.config.ts` 的 `markdown.link.checkDeadLinks.excludes`）；上传落盘到 `docs/public/attachments/`（`server/upload-store.mjs` 白名单 zip/pdf/md/txt/png/jpg/jpeg/webp、默认 ≤20MB、重名哈希防覆盖）；预检在 `server/validate-content.ts`（只读不写盘）。
- `theme/`：门户共享纯逻辑（`portal-shared.ts`）、中文搜索补丁（`token-search.ts` / `search-hooks.ts`）、全局样式（`global.css`，含「置顶文档」侧边栏加粗规则）。当前仅保留 `v1` 单版本（`multiVersion` 的 `versions` 只有 `['v1']`，Rspress 版本切换器在单版本时自动隐藏；`search.versioned=false` 使用单份索引；`docs/v2` 已删除，不要恢复 v2 或改动 `docs/v1/` 目录结构以免改变无前缀路由）。
- `scripts/`：CLI、写入桥、构建与测试门禁脚本（`import-pages.ts` 为校验式批量导入核心：只登记目标 group 直属未收录 `.md/.mdx`、不改原文件字节、不做 git 操作；默认整批事务，`partial` 才部分导入；Venus 规则全量执行）。

## 编辑页面与外部链接（Agent 标准姿势）

优先使用专用 Skill `rill-kb-edit` 与 CLI `node scripts/portal.mjs`：

- 新建页：`node scripts/portal.mjs add-page --group guide --slug <slug> --title "标题" --emoji "📄" --summary "摘要" --content-file <正文md路径>`（支持 stdin 管道；不要用命令行硬拼长段含引号中文）。
- 更新页：`node scripts/portal.mjs update-page --slug <slug> [--title ...] [--summary ...] [--content-file ...]`。
- 加外链：`node scripts/portal.mjs add-link --group links --title "名称" --url "https://..." [--emoji ...] [--summary ...]`（仅允许 http/https，同 URL 自动去重更新）。
- 批量导入已落盘未登记的页面：先 `node scripts/portal.mjs import --group <groupId> --dry-run` 预检，再 `node scripts/portal.mjs import --group <groupId>`（默认整批事务；`--partial` 只导通过项；`--dir` 按目录匹配组）。只写 catalog 与派生文件、不动原正文、不做 git。
- **线上批量导入纪律**：线上运行中的服务器仓库 `/opt/rill-dev-kb/repo` **禁止手工跑写模式 `portal.mjs import`**（会绕过 `kb-server.mjs` 的 `enqueueSave` 串行队列、后台 Git 推送和构建切换）。线上批量导入一律走 `POST /kb/api/agent/import`（Agent 写令牌）或 `POST /kb/api/admin/import`（飞书管理员 session + CSRF），Body `{ groupId 或 dir, partial?, dryRun? }`，两者都在服务端 `enqueueSave` 队列里执行。不要实现绕开 catalog 与 Venus 治理的 `autoDiscover`。
- 改目录后确认派生一致：保存命令内部已自动同步派生文件；快检用 `node scripts/portal.mjs check`。

## 运行环境

- **Node >= 22.18.0**（`engines` 已声明；Node 22.18.0 起 type stripping 默认开启，可直接执行 `.ts` 测试）。已在官方 Node 22.23.4 与 26.10.0 实测单测通过。

## 常用命令

- `npm run verify`：完整 **10 阶段**门禁 = Skills 校验 → portal 一致性校验 → 模板构建校验 → `tsc` → 单测 → 根路径构建+断言+搜索回归 → `/kb/` 子路径构建+断言+搜索回归 → 公开无市场变体（`KB_BUILD_VARIANT=public`）`/kb/` 构建+零泄漏断言+搜索隔离 → 恢复干净根产物 → 清理 `doc_build_subpath` 与 `doc_build_public_subpath`。
- `npm run build`：单目标干净构建（前置 `tsc`、原子清理、demo 构建、`RSPRESS_PERSISTENT_CACHE=false` 的 `rspress build`、全路由产物断言）。
- `npm test`：运行 `tests/unit/*.test.ts` 与 `*.test.mjs`（由 `scripts/run-unit-tests.mjs` 显式枚举文件传给 `node --test`，兼容 Node 22/26）。
- `npm run edit:dev`：管理员本机网页实时编辑（启动 Rspress dev 4173 + 本地回环写入桥 127.0.0.1:4175）。**不要把 `edit:dev` 或 `edit:bridge` 作为线上公开服务部署。**
- `npm run edit:bridge`：单独启动写入桥（配合已运行的 `npm run dev`）。
- `npm run start:kb`：启动线上鉴权与在线编辑服务 `server/kb-server.mjs`（需通过环境文件注入飞书配置；生产由 systemd `rill-dev-kb.service` 托管）。
- `npm run publish:release`：发布当前构建产物到新 release 并原子切换 `current` symlink（支持 `--list`、`--rollback-latest`、`--rollback-to <名称>`）。
- `npm run test:e2e` / `npm run test:e2e:admin` / `npm run test:e2e:live`：可选浏览器 E2E（需 `playwright-core` 与 Chrome；`test:e2e` 打生产预览 4173；`test:e2e:admin` 自起临时桥与 4273 dev 并自动还原测试数据；`test:e2e:live` 自起临时仓库副本、模拟飞书、模拟 Caddy、本地 bare Git 远端与真实构建，完整验证线上登录与在线编辑发布）。

## 修改规则

1. **改组件必同步**：更新 `components/` 签名或行为时同步 TSDoc、单测、`demos/` 引用和文档。TypeDoc 在 TS 报错时会静默跳过，绝不能绕过 `typecheck` 和 `check-build` 判断构建成功。
2. **侧边栏读取机制**：`rspress.config.ts` 中的 `portalCatalogSidebarPlugin` 在每次 `config` 钩子用 `fs.readFileSync` 读 `portal/catalog.json` 覆盖 `themeConfig.sidebar`——保留这一机制，不要把 `catalog.json` 改回配置顶层静态 `import`（会被 Rsbuild 配置缓存内联而漏更新）。
3. **持久缓存隔离**：构建走 `npm run build` / `verify`（固定 `RSPRESS_PERSISTENT_CACHE=false`），不要裸跑 `rspress build` 来回切 `KB_BASE`；临时手动跑必须带 `RSPRESS_PERSISTENT_CACHE=false` 并执行 `node scripts/check-build.mjs`。
4. **引代码不抄代码**：`.mdx` 用 ` ```ts file="<root>/components/xxx.ts" ` 引入源码（整文件引入，长文件拆小模块）。
5. **权限与提交**：未经用户明确授权，不执行 `git add` / `git commit` / `git push`。本地写入桥写盘仅改源文件，不自动 git commit。
   - **线上 Git 同步纪律**：线上 `/opt/rill-dev-kb/repo` 的手工 `git pull`/分叉收敛一律遵守 `deploy/online-server.md` 第 4 节停服 SOP（先跑 `scripts/precheck-deploy.mjs --strict` 预检再停服，停服后确认无残留 git 进程再动 `.git`）；**严禁 `git reset --hard`**，分叉先打 `backup/` 分支再 `git rebase origin/main`、普通 `git push` 闭环。飞书涉及新 scope/部门字段权限的改动上线前必须用 `scripts/precheck-deploy.mjs` 做停服前只读预检，不得靠上线后全员 403 来发现权限缺失。
6. **测试语法**：`components/` 与 `tests/unit/` 不使用 TS `enum`/`namespace`/参数属性；`.mjs` 脚本（含 `server/*.mjs`、`scripts/*.mjs`）只写纯 JS，不写 TS 类型标注或 `as` 强转；`.ts` 文件才用 TS 语法，且线上 Node 22 原生加载 `.ts` 依赖时不得含非擦除语法（enum/namespace/参数属性）。
7. **线上服务安全边界**：`server/auth.mjs` 的 `getClientIp`、`classifyClient`、`checkMutationOrigin` 规则与试玩台 `wanba-game-shelf/security.mjs` 对齐——改动前先看 `deploy/online-server.md` 和 `tests/unit/auth-server.test.mjs`，不得放宽 `isAdmin` 判定（`ADMIN_FEISHU_IDS` 只存飞书 `open_id`）。
   - **市场板块白名单权限（硬约束）**：市场分析（`market` 及 `dir` 为 `market/` 开头的分组，路由 `/market/...`）采用显式飞书 `open_id` 白名单（`server/market-access.mjs`）：`KB_MARKET_EDIT_OPEN_IDS` 有编辑+访问权，`KB_MARKET_ACCESS_OPEN_IDS` 仅有访问（阅读）权（编辑权自动含访问权），两名单之外的 `open_id`（包括其它 `ADMIN_FEISHU_IDS` 管理员）一律无访问权；真实 `open_id` 只写服务器 `/etc/rill-dev-kb.env`，严禁提交进公开仓库。访问权放行 `/market/*` 静态与 `/api/agent/page` 读取。编辑分两类：在 `ADMIN_FEISHU_IDS` 内的全站管理员（如陈炯璇、董克敌）拥有市场完整管理能力（仍需 `marketEdit` 名单且过原 `isAdmin` 门槛）；不在 `ADMIN_FEISHU_IDS` 内但列入 `KB_MARKET_EDIT_OPEN_IDS` 的「仅市场编辑者」（如李翠贤、赵钰）走独立受限通道，服务端仅放行 `portal`（只给市场组）/`page`（只给市场页）/`save`（只给市场普通 page、禁外链/新分组/跨组进出搬动，且强制 `client.canWrite`）/`upload` 四个接口，其余管理接口一律 403；`/api/admin/portal` 只对拥有市场编辑权的用户输出市场分组。通用 `KB_AGENT_API_TOKEN` 与 Bearer 令牌不能直接读 `/market/*` 静态文件。严禁把市场内容混回单一静态产物视图：线上每个 release 必须含 `market/`（完整版）与 `public/`（无市场版，`KB_BUILD_VARIANT=public` 构建，`check-build.mjs` 强制哨兵零泄漏），无访问权请求的非市场静态文件只能读 `public/`。修改 env 白名单后需 `systemctl restart rill-dev-kb` 生效。
   - 本地 `edit-bridge.mjs` 只能绑 `127.0.0.1`，绝不能挂到线上。Agent 写令牌只能调 `/api/agent/*`（含 `save`/`page`/`me`/`upload`/`validate`/`import`）和静态读取，**绝不能**允许它调用 `/api/admin/*`（含管理上传接口）或签发/吊销令牌；`/api/admin/upload`、`/api/admin/validate` 必须走飞书会话 + CSRF（上传请求 Content-Type 为 `application/octet-stream`，`checkMutationOrigin` 第 5 参数已支持）。Caddy 中普通 `/kb` 请求体上限 2MB，两个 upload 路径单独设为 22MB，修改上传大小上限时需同步调整 Caddy `request_body` 与 `KB_MAX_UPLOAD_BYTES`。

## 浏览器支持策略

- 目标浏览器：公司内部现代 Chromium / Edge / Chrome（支持 ES2022、WebGL2、`aspect-ratio`、`Intl.Segmenter`、`HTMLDialogElement.showModal()`）。
- `Intl.Segmenter` 有 `fallbackSegmentQuery` 回退；File System Access API（`showDirectoryPicker`）仅作为增强路径，不支持时自动降级为导出文件下载，不做旧浏览器 polyfill。
- 编辑弹窗使用原生 `<dialog>` `showModal()` 与原生 HTML5 表单约束（`required`/`pattern`/`type="url"`），不用 `localStorage` 存知识内容；`sessionStorage` 也不作为内容源。
