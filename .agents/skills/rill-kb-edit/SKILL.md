---
name: rill-kb-edit
description: 在 Rill 知识库中新增或修改文档页面、修改标题摘要、添加或更新外部链接、维护主页目录分组时使用。通过 portal.mjs CLI 写入 Git 源文件并同步侧边栏与主页，保证人机共用同一份源。
---

# Rill 知识库页面与外部链接编辑契约（Agent 专用）

当用户要求「给知识库加一页 / 修改某页内容或标题 / 加一个外部链接 / 调整主页目录」时，使用本 Skill，不要手改主页 `index.mdx` 或 `_meta.json`。

## 单一权威源结构

1. **目录、分组、外部链接与首页卡片**：唯一配置源是 `portal/catalog.json`（进 Git）。
   - 一个分组（`groups[]`）包含：`id`（小写连字符）、`title`、`icon`（emoji）、`dir`（页面目录名；纯外链分组为 `null`）、`showOnHome` 和 `items[]`。
   - 页面项（`type: "page"`）由工具维护 `slug`、`file`（相对 `docs/v1/` 的文件路径）、`route`、`title`、`emoji`、`summary`、`createdAt`、`updatedAt`。
   - 外链项（`type: "link"`）包含 `id`、`url`（仅允许 `http://` 或 `https://`，禁止 `javascript:` 等伪协议）、`title`、`emoji`、`summary`。
2. **正文内容**：仍是 `docs/v1/<分组dir>/<slug>.md`（新建默认 `.md`）文件。
3. **自动生成文件（禁止手改）**：`docs/v1/index.mdx`（主页分组标题与卡片引用）和各分组目录的 `_meta.json` 都由 `portal.mjs` 根据 `catalog.json` 生成；`rspress.config.ts` 的侧边栏在构建时读取 `catalog.json`，并由 `theme/sidebar-tree.ts` **按 `dir` 路径前缀自动推导父子关系**（如 `market/cognition` 自动挂在顶层 `market` 下，无需改 `rspress.config.ts` 写死拼接；组目录有子目录或超过 10 篇时默认折叠，组标题点击直达该组首个页面并展开）。主页卡片在组含子目录或超过 8 篇时只先展示前 6 篇，提供「查看全部」展开按钮。
4. **Venus 与市场分析的边界**：Venus 目录树（根组 `venus` 及子目录组如 `venus-social`「玩吧社交研究」`dir: venus/social`）只放 `venus-exp-`/`venus-project-` 前缀的经验/项目记录（强制四行元信息、跨根组与子组一主题一页查重与已合并短格式），非 `venus-` slug 不能进任何 Venus 目录组，`venus-` slug 也不能进 Venus 以外的组。往「玩吧社交研究」加文档用 `--group venus-social`（文件落在 `docs/v1/venus/social/`，路由 `/venus/social/<slug>`）。市场分析已迁出为**根目录顶层独立板块**：父组 `market`（`dir: 'market'`，入口页 `market-home`）下有 `market-cognition`（统一市场认知）、`market-history`（历史数据与经验）、`market-assets`（资产复用与世界书）、`market-data`（数据接口与取数）四个子组。往市场板块写内容时选择对应子组 id 作为 `--group`，slug 建议以 `market-` 开头保证全库唯一（不要用 `venus-` 前缀），正文用普通 Markdown；内部敏感经营数值与密钥不入公开仓库，通过数据接口页登记的受控接口查询。
5. **TypeDoc API 目录不纳管**：`docs/v1/api/` 是 TypeDoc 从 `components/*.ts` 自动生成的，不要往 `catalog.json` 塞 API 自动生成页。

## 标准操作命令（在仓库根目录执行）

优先用 `--content-file` 或 stdin 管道传正文，避免命令行转义中文标点、引号和换行出错：

```bash
# 查看当前目录/分组/外链
node scripts/portal.mjs list

# 新增正文页（也可用 echo "..." | node scripts/portal.mjs add-page ... 从 stdin 读正文）
node scripts/portal.mjs add-page --group guide --slug sdk-quickstart --title "SDK 快速接入" --emoji "📦" --summary "一句话说明这篇讲什么" --content-file /path/to/draft.md

# 更新已有页面（可只改标题/摘要/图标，也可传新正文）
node scripts/portal.mjs update-page --slug sdk-quickstart --summary "新的摘要" --content-file /path/to/new-body.md

# 添加外部链接（同分组同 URL 或同 id 会自动更新而不是重复添加）
node scripts/portal.mjs add-link --group links --title "Phaser API 文档" --url "https://phaser.io" --emoji "🎮" --summary "引擎官方文档与示例"

# 编辑外链（按 id 或同分组内 URL 匹配）
node scripts/portal.mjs edit-link --id link-phaser-io-xxx --group links --title "新标题" --url "https://phaser.io/" --summary "新简介"

# 批量登记：文件已写入 docs/v1/<dir>/ 目录但尚未进 catalog 时，用校验式 import（不改动原 .md/.mdx 字节）：
node scripts/portal.mjs import --group venus --dry-run       # 1) 先 dry-run 预检（只读，不写盘）
node scripts/portal.mjs import --group venus                 # 2) 默认整批事务：全部通过才写 catalog，任一失败整批不写并退出码 1
node scripts/portal.mjs import --dir market/cognition --partial  # 可选 --partial 只导通过项、--dir 按目录指定组

# 需要新建一个带目录的新分组时，可先用 CLI 建页（或直接在 catalog 编辑后用 sync 派生）：
# 添加完成后同步生成主页与 _meta.json（add/update 命令内部已自动执行，无需重复跑）
node scripts/portal.mjs sync
```

## 线上网页管理员场景（无 GitHub 权限 Agent 的令牌接口）

当用户没有 GitHub 权限、但提供网页管理员在 `/admin` 生成的「Agent 编辑令牌」（`rkb_pat_...`）时，**不要走本地 Git CLI 修改**，直接用 `Authorization: Bearer <令牌>` 调用线上 HTTP 接口（无需 Cookie）：

**通道收敛与防重复铁律（有 GitHub 权限也适用）**：Git push 与令牌接口都是知识库的合法写入通道，后端会自动收敛同步，但**同一个变更只应通过一条通道提交一次**。已 push 到 GitHub `main` 的内容会在后台周期同步（默认约 45 秒拉取间隔 + 构建耗时）内自动上线，**不要为了「让网页赶紧更新」而再用令牌 `save` 一遍同一内容**（服务端保存前会先 fetch 并快进对齐最新基线，若目标文件与线上源文件字节一致会直接返回 `noop: true`，不会重复提交；但若两次内容不同、而你在旧基线上强写，仍可能制造分叉冲突）。保存前养成先 `GET /api/agent/page` 核对线上源文件的习惯：线上已包含你的修改就直接结束，不要重复保存。

1. **先预检再保存**：保存前调用 `POST <站点前缀>/api/agent/validate`（Content-Type: application/json，Body 与 save 完全相同），秒级返回 `valid=true` 再执行保存，避免拿线上 20~40 秒构建去试错。
2. **上传附件**：调用 `POST <站点前缀>/api/agent/upload`（Content-Type: application/octet-stream，Body 为文件原始字节，文件名放 `?filename=<encodeURIComponent(文件名)>`），支持 zip/pdf/md/txt/png/jpg/jpeg/webp、最大 20MB。返回的 `attachment.markdownSnippet` 直接写进页面正文 `content`。
3. **正文链接写标准 Markdown 即可**：站点已内置附件链接插件，`[下载 xx](/attachments/xx.zip)` 在构建时会自动加 base 前缀与 `download` 属性。不要手写 `/kb/` 前缀，也不要写 `<a href="../...">`。
4. **读取与保存**：读取源正文用 `GET <站点前缀>/api/agent/page?group=<groupId>&slug=<slug>`；保存用 `POST <站点前缀>/api/agent/save`（`kind: 'page'` 或 `kind: 'link'`）。
   - 正常返回：`ok=true` 且 `published=true` 表示已构建并切换上线。返回 `published: true, gitPushScheduled: true, gitPushed: false` 是**正常异步状态**（网页已上线，GitHub 由服务端后台自动推送），**切勿重复调 `save` 或自己再 `git push` 同一内容**。`noop: true, gitCommitted: false` 表示内容无变化被幂等忽略（不产生新提交），同样属于成功。
   - 写前基线保护失败（**本次零写入**，响应带 `savedToGit: false, gitCommitted: false`，文件中不会出现你的修改）：HTTP **409 `base_diverged`**（服务器有未推本地提交且 GitHub 有新提交，已触发后台自动收敛）、HTTP **409 `worktree_dirty` / `repo_busy` / `base_sync_failed`**（服务器工作区脏 / 有未完成 rebase 或锁 / 快进拉取失败）、HTTP **503 `base_check_unavailable`**（暂时连不上 GitHub 做 fetch 基线核对）。遇到 409/503 不要盲目并发重发：先只读检查状态、间隔十几秒后用相同内容重试一次；仍失败则联系运维按 `deploy/online-server.md` 第 4 节 SOP 处理（运维严禁 `git reset --hard`）。
5. **批量导入本地已就绪的页面（线上场景）**：若文件已经在目标仓库工作区（例如 Agent 有服务器或共享工作区写文件权限、但没有 GitHub 权限），调用 `POST <站点前缀>/api/agent/import`（Bearer 写令牌，`Content-Type: application/json`），Body 为 `{ "groupId": "venus", "dryRun": true }` 先预检，再传 `{ "groupId": "venus" }` 正式导入。校验在毫秒级完成、不过构建试错；默认整批事务失败返回 400 且 catalog 零改动。服务端会在 `enqueueSave` 串行队列里完成写 catalog、本地 commit、构建切换 `current` release 并调度后台 Git 同步（**不要在运行中的服务器 `/opt/rill-dev-kb/repo` 手工跑写模式 `portal.mjs import`**，那会绕过服务串行队列且不构建发布）。导入到 Venus 目录组（`venus` 或 `venus-social` 等子目录组）会强制四行元信息、跨子组一主题一页、`venus-exp-`/`venus-project-` 前缀与「已合并」6 行短格式；导入到 `market` 及 `market-*` 子组则使用普通 slug 与普通 Markdown（仍禁止 `venus-` 前缀混入）。失败的 `skipped` 会给出每篇具体原因，不要试图用 `autoDiscover` 绕过治理。
6. 这些令牌只能调用 `/api/agent/*` 与静态读取，不能用于管理接口（`/api/admin/*`，包括 `/api/admin/import`）；401 表示令牌过期、吊销或归属管理员已被移出名单。

## 编辑后必做校验

1. 运行 `node scripts/portal.mjs check`（快检：主页派生文件、`_meta.json`、磁盘文件与 catalog 是否一致，目录内是否有漏登记的孤儿 `.md` 文件）。
2. 正式交付前运行 `npm run verify`（完整门禁含类型检查、单测、模板构建、根与子路径构建断言与搜索回归）。
3. 修改只留在工作区 Git 文件中，**未经用户明确授权不要执行 `git add` / `git commit` / `git push`**。
