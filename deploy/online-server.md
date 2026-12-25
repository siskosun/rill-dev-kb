# 线上部署运维手册（飞书登录 + 试玩台同规则管理员权限）

当前生产部署（与试玩台同机、同域名子路径）：

- 知识库首页：`https://wbgameshelf.dynv6.net/kb/`
- 管理员后台：`https://wbgameshelf.dynv6.net/kb/admin`
- 所在主机：试玩台主机 `172.31.0.231`（同时运行 `wanba-shelf.service`、`wanba-halo.service`、`caddy.service`）
- 代码仓库：`https://github.com/siskosun/rill-dev-kb`（公开仓库，**任何密钥、飞书 `open_id` 白名单、会话签名密钥、Bearer token 都只存在于服务器 `/etc/rill-dev-kb.env`，绝不提交进仓库**）

## 1. 架构与数据流

```text
浏览器 / AI Agent
    │  HTTPS（内网 IP 白名单由 Caddy @outside 限定）
    ▼
Caddy (https://wbgameshelf.dynv6.net)
    │  （站点块内使用单一 route { ... } 固定以下中间件执行顺序）
    ├── 0. request_body / encode @publicText / respond @outside 403（非内网先 403）
    ├── 1. path=/auth/callback 且带一次性 Cookie rill_kb_oauth_cb → 127.0.0.1:18120 (KB)
    ├── 2. path=/kb 或 /kb/*（普通请求 body 上限 2MB；两个 upload 路径 22MB） → 127.0.0.1:18120 (KB)
    └── 3. 其余全部路径                                          → 127.0.0.1:18000 (试玩台，原样不变)

KB 服务（server/kb-server.mjs，systemd: rill-dev-kb.service，User=rill-kb）
    ├── 飞书 OAuth + PKCE + 会话校验（server/auth.mjs）
    ├── 读取静态构建产物：/opt/rill-dev-kb/current（symlink，指向 releases/<版本>）
    └── 管理员保存（串行队列）：
        前台串行队列：applySavePayload 写源文件 → 本地 git commit（不碰网络）
        → 内容快路径 node scripts/run-build.mjs --content-only（跳过 tsc/demo 重打包/TypeDoc，复用已有 demos 与 docs/v1/api）
          或完整构建 run-build.mjs（.mdx 或缺少已有产物时回退）→ 原子替换 current symlink → 立即返回 HTTP
        后台：4 秒防抖后在同一个串行队列里执行 git pull --rebase + git push origin main（批量合并连续保存，失败指数退避自动重试 3 次）
```

- 网页（HTML）、每页 `.md`、`llms.txt`、`demos/` 全部来自 `current` 指向的已验证 release 目录，请求只读 release，不直接读构建中的工作目录。
- 发布新版本通过原子替换 `current` symlink 完成，**KB 进程无需重启、试玩台与 Halo 完全不受影响**，用户下一次请求即看到新版本。
- 保存只在后端校验通过后才执行；`AGENT_API_TOKEN` 仅允许读取静态内容，没有任何线上写权限。

## 2. 与试玩台完全一致的鉴权与管理员权限规则

| 项目 | 规则（与 `wanba-game-shelf` 对齐） |
| --- | --- |
| 登录方式 | 飞书自建应用 OAuth（复用试玩台应用 `FEISHU_APP_ID`/`FEISHU_APP_SECRET`/`FEISHU_TENANT_KEY`） |
| OAuth 防护 | PKCE S256（`code_challenge`/`code_verifier`）、`state` 5 分钟有效且消费即删、回调一次性防重放、令牌接口 8s 超时、`redirect:'error'` |
| 身份校验 | `user_info.code===0`、`tenant_key === FEISHU_TENANT_KEY`、`open_id` 非空、`name` 非空（截 80 字） |
| 会话 Cookie | `rill_kb_session`：`HttpOnly; Secure; SameSite=Lax; Path=/kb`；值为 `token.HMAC-SHA256(token)`，服务端存 `tokenHash` |
| 会话存储与期限 | `AUTH_SESSION_TTL_SECONDS`（生产 `28800`，上限 `86400`）；持久化在 `/var/lib/rill-dev-kb/sessions.json`（0600 原子写入），服务重启会话不丢；绑定 `KB_PUBLIC_ORIGIN` |
| 登出 | `POST /kb/auth/logout`（CSRF 校验通过）清除当前飞书身份 `subjectHash` 下的**全部**会话（与试玩台一致） |
| 客户端 IP 判定 | 仅当 socket 对端命中 `TRUSTED_PROXIES`（`127.0.0.1`）且 `X-Forwarded-Proto: https` 且 `X-Forwarded-For` 为单个合法 IP 并与 `X-Real-IP` 完全一致时采信，否则 IP 视为空（只读/拒绝） |
| 读权限（普通页面） | 登录的飞书员工（`ALLOWED_CIDRS` 内网/VPN 网段内；手机端也可阅读文档与试玩）；或持 `KB_AGENT_API_TOKEN` 的 Bearer 只读访问 |
| **市场分析板块读权限（`/market/...`）** | **仅限飞书本人会话 + 组织架构在「游戏研发部-用户增长团队」（含其子部门）的成员**（`KB_MARKET_DEPARTMENT_PATH` 默认 `游戏研发部/用户增长团队`）。通用 `KB_AGENT_API_TOKEN`、Agent Bearer 令牌不能直接读市场静态文件；管理员不在该部门同样不能访问市场网页或调用市场读写/导入接口 |
| `canWrite`（试玩台原始语义） | `allowedNetwork && !isMobile && isPcAllowed && Boolean(ip) && authenticated`；`isMobile` 由 `MOBILE_IPS`、`sec-ch-ua-mobile:?1`、手机 UA 正则判定；`isPcAllowed` 要求命中 `PC_IPS` |
| **`isAdmin`（KB 写权限唯一门槛）** | 在 `canWrite` 为真基础上，要求 `session.openId` 在 **`ADMIN_FEISHU_IDS`**（从试玩台环境原样复制）内，且若 `ADMIN_IPS` 非空还要求 IP 命中 `ADMIN_IPS` |
| CSRF 与来源校验 | 写请求必须 `Sec-Fetch-Site != cross-site`、`X-Wanba: admin`（登出为 `login`）、`Origin === KB_PUBLIC_ORIGIN`、`X-Wanba-CSRF` 与 session 中 token 做 `timingSafeEqual`、`Content-Type: application/json` |
| 隐私最小化 | `/api/auth/session` 只返回 `name` 等必要字段，不向浏览器返回 `open_id`、`subjectHash` 或任何密钥 |

### 回调地址为什么不改飞书后台也能用

飞书应用安全设置里已登记了试玩台的 `https://wbgameshelf.dynv6.net/auth/callback`。

- KB 登录（`/kb/auth/login`）把 `redirect_uri` 设为该地址，同时在 `Path=/auth/callback`、`Max-Age=300` 下写入一次性标记 Cookie `rill_kb_oauth_cb`（`HttpOnly; Secure; SameSite=Lax`）。
- 飞书回跳 `/auth/callback` 时，Caddy 检查 `rill_kb_oauth_cb` Cookie：有则转给 KB（18120），无则照常转给试玩台（18000）。
- 试玩台登录只写 `__Host-wb_auth_state`，永远不会带 `rill_kb_oauth_cb`，所以试玩台登录回调 100% 仍由试玩台处理。
- KB 的 `state` Cookie（`rill_kb_auth_state`）同样 `Path=/auth/callback`，只在回调路径发送，不会进入试玩台其他请求；KB 回调处理完立即清除 state、next、marker 三个临时 Cookie。
- 若用户手动带着过期标记 Cookie 访问 `/auth/callback` 且参数不属于 KB，KB 只会校验失败返回 400（或参数不属于试玩台时返回 400），不会创建任何会话。

如果以后希望回调改成独立地址（如 `/kb/auth/callback`），需要在飞书开发者后台「安全设置 → 重定向 URL」中**新增**该 URL，再把服务器 `/etc/rill-dev-kb.env` 的 `KB_OAUTH_CALLBACK_PATH` 改为 `/kb/auth/callback` 并调整 Caddy（或直接依靠 `/kb/*` 路由透传，无需特殊 Cookie 匹配）。

## 2A. 网页管理员专属 Agent 编辑令牌（无 GitHub 权限的 Agent 独立写）

适用场景：某位用户没有 GitHub 推送权限，但在知识库管理员名单（`ADMIN_FEISHU_IDS`）里、能登录网页 `/admin`。他想让自己的 Agent 不依赖浏览器在线，直接改知识库。

### 生成与吊销

1. 管理员在公司内网电脑浏览器登录 `https://wbgameshelf.dynv6.net/kb/admin`。
2. 点状态卡下方的「Agent 编辑令牌 → 管理 Agent 令牌」：填备注、选有效期（1 / 7 / 30 天，最长 30 天），点「生成令牌」。
3. 页面显示一次完整明文（形如 `rkb_pat_<43 位随机字符>`），可直接点「一键复制：令牌 + 给 Agent 的说明」发给 Agent。点「我已保存，隐藏明文」后页面 DOM 不再保留明文。
4. 在列表里可随时点「吊销」立即删除令牌。服务器配置文件里**只有 SHA-256 哈希**，保存在 `/var/lib/rill-dev-kb/agent-tokens.json`（`0600` 原子写入，目录 `0700`），不在 Git 仓库目录内，服务重启后令牌继续有效。

### Agent 调用接口（请求头 `Authorization: Bearer <令牌>`）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/kb/api/agent/me` | 校验令牌并返回归属管理员姓名与过期时间（不返回 open_id） |
| GET | `/kb/api/agent/page?group=<groupId>&slug=<slug>` | 从服务器仓库源文件读取该页 Markdown 正文供编辑器回填 |
| POST | `/kb/api/agent/save` | Body 与 `/kb/api/admin/save` 完全相同（`kind: 'page'/'link'` 等）。前台串行写源文件 + 本地 commit（作者名为令牌归属管理员姓名）+ 构建并原子切换 `current` 后立即返回；`git pull --rebase` + `push` 由后台防抖任务在同一串行队列中自动完成。返回 `published: true, gitPushScheduled: true, gitPushed: false` 属正常异步状态，切勿重复保存 |
| POST | `/kb/api/agent/import` | 批量校验并登记目录下未收录的 `.md`/`.mdx`（Body `{ groupId 或 dir, partial?, dryRun? }`，`dryRun: true` 毫秒级只读预检）。详见下方「2C. 批量导入接口」 |

另外：持有效编辑令牌也可像只读 token 一样通过 `Authorization: Bearer <令牌>` 读取线上 `.md` / `llms.txt` 等静态 GET 文件。管理员还可用 `GET /kb/api/admin/status` 查看最近一次发布模式（`lastPublish.buildMode` 为 `content-only` 或 `full`）、构建耗时和后台 Git 同步状态（`gitSync.state`：`idle/scheduled/running/ok/error`）。

### 安全约束

- **归属管理员实时校验**：每次请求都会检查令牌未过期、未被吊销，且**令牌的 `ownerOpenId` 仍在当前 `config.adminFeishuIds` 内**——一旦该管理员被移出名单（例如换人时替换掉），其名下所有令牌立即 401，不需要逐个手工吊销。
- **网络限制不变**：请求同样要求 `client.allowedNetwork`（且 Caddy 外层还有 `@outside` 非内网 IP 拦截）。由于是自定义请求头 Bearer 鉴权，浏览器跨站自动携带的风险天然不存在，另显式拒绝 `Sec-Fetch-Site: cross-site` 与非 `application/json` 的 POST。
- **严格防提权**：写令牌只能访问 `/api/agent/*` 和静态读取；访问 `/api/admin/agent-tokens`（签发/列表）或 `/api/admin/save` 一律按无会话处理返回 `401`——Agent 拿到令牌后不能给自己增发或提权。
- **只读 token 仍只读**：原有 `KB_AGENT_API_TOKEN` 不能调用任何写接口（在 `/api/agent/save` 上返回 401）。
- **频率限制与日志**：同一令牌保存频率限制与网页管理员一致（10 分钟最多 20 次）；明文令牌不写入任何日志、不进 Git 提交内容，Git 提交者记录为对应管理员的飞书姓名（便于审计是谁的令牌改的）。
- 运维升级包含后端代码变更时需 `systemctl restart rill-dev-kb` 加载新后端（会话与令牌均已持久化，用户登录态与已发令牌不丢失），并执行一次 `publish-release.mjs` 使前端按钮上线。

## 2B. 附件上传与保存前秒级预检（消灭链接/附件试错）

- **普通 Markdown 链接直接可用**：在 `rspress.config.ts` 中配置了 `markdown.link.checkDeadLinks.excludes`（只豁免 `docs/public/` 下真实存在的文件路径）和 `attachmentRehypePlugin`（构建 HTML 时把这类 `<a>` 的 `href` 重写为带 `base` 的精确地址并加 `download` 属性）。正文里直接写 `[下载 xx](/attachments/xx.zip)` 即可，根路径与 `/kb/` 子路径都能正确跳转；不要手写 `/kb/` 前缀。
- **上传接口**（网页管理员走 `/api/admin/upload` + 会话 CSRF；Agent 写令牌走 `/api/agent/upload` + Bearer）：
  - 请求方式：Body 为文件**原始字节**，`Content-Type: application/octet-stream`，文件名用 `?filename=<encodeURIComponent(name)>` 或 `X-Rill-File-Name` 头传递（后端解码后清洗路径与非法字符）。
  - 白名单扩展名：`zip / pdf / md / txt / png / jpg / jpeg / webp`；默认单文件 ≤20MB（`KB_MAX_UPLOAD_BYTES` 可调）。
  - 落盘位置：`docs/public/attachments/<文件名>`（在 `portal.mjs check` 与 `performSave` 白名单内）。同名同 SHA256 自动复用，同名不同内容自动加短哈希后缀防覆盖，原子写盘。
  - 上传会在现有 `enqueueSave` 串行队列里立即写盘并单独 `git add <该文件>` → commit → push（**不立即构建**），返回 `attachment.markdownSnippet` 和 `publicUrl`。把 `markdownSnippet` 放进正文后再调一次保存接口，即可附件与页面**只花一次构建一起上线**，且仓库工作区不会遗留未提交孤儿文件。
- **秒级预检接口**（`/api/admin/validate` 或 `/api/agent/validate`，Body 与 save 相同，JSON）：只读校验分组、slug、标题摘要长度、URL 协议、正文非代码区内部链接对应的页面路由或已上传附件是否存在，秒级返回 `{ ok, valid, errors, warnings, suggestedUrl }`（HTTP 200，不用 `buildLogTail` 试错；`url` 混杂文字时 `suggestedUrl` 给出提取出的建议 URL）。不发起外网请求，因此保持秒级。
- **Caddy 配套要求**：`route` 块内普通 `@kbPath` 的 `request_body` 上限为 `2097152`（2MB），紧接其后有 `@kbUploadPath path /kb/api/admin/upload /kb/api/agent/upload` 的 `request_body` 上限 `23068672`（22MB，略大于 Node 的 20MB 上限以便超限由 Node 返回中文 JSON 413）。

## 2C. 批量导入接口（大量文件已落盘后的校验式登记）

当一批 `.md`/`.mdx` 文件已经写入目标分组目录（如 `/opt/rill-dev-kb/repo/docs/v1/venus/`），需要登记进 `portal/catalog.json` 并上线时，**必须走服务端导入接口**，不要在服务器上手工跑写模式 `node scripts/portal.mjs import`：

- **入口**：
  - `POST /kb/api/agent/import`：Agent 写令牌 `Authorization: Bearer <rkb_pat_...>`（旧只读 `KB_AGENT_API_TOKEN` 返回 401）。
  - `POST /kb/api/admin/import`：飞书管理员会话 Cookie + `Origin` + `X-Wanba: admin` + `X-Wanba-CSRF`；Bearer 令牌调此接口返回 401，普通员工/非管理员 403。
  - Body 为 JSON（`Content-Type: application/json`，受普通 `/kb` 2MB 请求体上限约束，远够用）：`groupId`（分组 id 或名称）或 `dir`（分组目录如 `venus`、`market` 或 `market/cognition`）二选一；`dryRun`（默认 `false`）；`partial`（默认 `false` 整批事务）。
- **执行语义**：
  - `dryRun: true`：只读预检，不写 catalog、不 commit、不构建，HTTP 200 返回 `imported`（本次可导入清单）与 `skipped`（逐文件 `reasons`）。该预检有独立限速桶（120 次/10 分钟）。
  - 正式调用：在服务端 `enqueueSave` 串行队列内执行（与网页保存、后台 Git `pull --rebase`/`push` 严格串行）。默认整批事务：只要有一个候选文件不合规（slug/双文件/跨组冲突/Venus 元信息、主题重复或已合并格式错误等），直接返回 **HTTP 400 且 catalog 零写入、不触发构建**，并附 `skipped` 明细。基线已有非导入可修复漂移（如已登记页缺源文件）同样拒绝。
  - 正式导入通过后：不改动原 `.md`/`.mdx` 字节，仅写 `catalog.json` 与派生文件 → 本地 `git add -- portal docs` + 白名单检查后 commit → 构建（全部 `.md` 且已有 demo/API 产物走 `content-only` 快路径，含 `.mdx` 走完整流水线；限速 10 次/10 分钟）→ 成功后原子切换 `current` release 并调度后台 Git 推送，返回 `published: true, gitPushScheduled: true, gitPushed: false`。若目录无新文件（`noop: true`）则不构建直接返回 200。
- **运维同步 Git 到服务器后**：若线上代码更新需 `git pull`，仍遵守第 5 节运维纪律（先停服务或确认 `gitSync.running === false` 且无保存/导入进行中，拉取后执行 `publish-release.mjs` 并重启 `rill-dev-kb.service`）。

## 2D. 市场分析板块部门可见权限（组织架构准入）

### 规则语义

- 只有飞书组织架构路径包含连续两级 **`游戏研发部` → `用户增长团队`** 的成员能访问市场板块；用户在该团队下属子部门（如 `游戏研发部/用户增长团队/投放一组`）也算在范围内；同名部门但父部门不是 `游戏研发部` 不算。
- 判定基于用户 `open_id` 调飞书 `GET /open-apis/contact/v3/users/:user_id` 拿 `department_ids`，再逐级调 `GET /open-apis/contact/v3/departments/:department_id` 沿 `parent_department_id` 上溯比对部门 `name`。一人多部门时任一部门链命中即放行。
- **与管理员权限解耦**：市场可见性看的是「部门归属」，不是 `ADMIN_FEISHU_IDS`——非管理员的部门成员可以正常阅读市场网页、`.md`、`llms`；部门外的知识库管理员不能访问市场网页、不能在市场新建/编辑/导入页面，也不能把市场页面 slug 移到别的分组。编辑市场内容仍需同时满足「在市场部门」+「飞书管理员（PC 内网等现有规则）」。
- **缓存与失败策略**：按用户缓存部门判定 5 分钟（`KB_MARKET_ACCESS_CACHE_MS`），接口/字段异常缓存 15 秒（`KB_MARKET_ACCESS_ERROR_CACHE_MS`）并合并并发请求；部门元信息缓存 30 分钟。**字段缺失或查询失败一律拒绝（fail-closed）**，返回明确区分 `not_in_team` 与 `org_lookup_unavailable` 的 403 说明。修改 `/etc/rill-dev-kb.env` 或紧急调整权限后立即生效可重启服务（`systemctl restart rill-dev-kb` 清内存缓存，会话不丢）。
- **调整部门路径**：在 `/etc/rill-dev-kb.env` 设置 `KB_MARKET_DEPARTMENT_PATH=游戏研发部/用户增长团队`（用 `/` 分隔各级部门名），然后重启 `rill-dev-kb`。

### 飞书应用前置权限（必须由飞书管理员配置一次，否则全员按安全默认拒绝）

2026-12-25 实测线上飞书应用：`contact:user.department:readonly`、`contact:department.base:readonly`、`contact:department.organize:readonly` 字段权限**尚未开通**（用户接口返回里无 `department_ids`，部门接口返回里无 `name`/`parent_department_id`），且应用「获取通讯录权限范围」只包含 12 个部门 + 3 个用户（非全员/未覆盖完整部门链）。**在飞书管理员完成以下配置前，市场板块网页会对所有人（包括团队内成员）保持 403 拒绝，以保护内容不被越权访问。**

需要配置的两步：

1. **开通 3 个权限**（飞书开放平台 → 应用 → 开发配置 → 权限管理 → 批量导入权限，粘贴）：
   ```json
   {
     "scopes": {
       "tenant": [
         "contact:user.department:readonly",
         "contact:department.base:readonly",
         "contact:department.organize:readonly"
       ],
       "user": []
     }
   }
   ```
   对应中文权限名：`获取用户组织架构信息`（`department_ids`）、`获取部门基础信息`（`name`）、`获取部门组织架构信息`（`parent_department_id`）。其中带「高级」标识的权限开通后**需要创建新版本并发布**后才生效。
2. **扩大「获取通讯录权限范围」（数据范围）**：在开发者后台「权限管理 → 可访问的数据范围 / 获取通讯录权限范围」（或飞书管理后台 → 工作台 → 应用管理 → 对应应用 → 通讯录设置）加入 **`游戏研发部` 整个部门**（飞书勾选父部门时确认包含下级 `用户增长团队`）。代码在匹配到「用户增长团队 → 游戏研发部」后即停止上溯，因此只需这两级部门的读取权限，无需授权到公司根节点；若勾选了父部门需确认飞书数据范围包含其下级部门，否则查询会报 `40004 no dept authority error` 被安全拒绝。应用「可用范围」需确保这些成员能登录应用。
3. 配置生效后，可在服务器临时验证（只读，不影响服务）：重启一次 `rill-dev-kb` 清空负缓存，用团队内成员与团队外成员账号分别访问 `/kb/market/market-home` 应分别得到 200 与 403。

### 双视图构建产物结构（防搜索索引 / llms / JS bundle 泄漏）

因为 Rspress 是静态站点生成器，普通页面的 HTML 里嵌着侧边栏、JS bundle 里打包了 `catalog.json`、`llms-full.txt` 和搜索索引 JSON 包含所有页面正文——如果只拦截 `/market/*.html` 而保留单份产物，非授权用户仍可通过搜索索引或 `llms-full.txt` 读到市场全文。因此本服务采用**一次发布构建两套完整视图**：

```text
/opt/rill-dev-kb/releases/<stamp>/
├── market/   # KB_BUILD_VARIANT=full（默认完整构建）：含市场全部页面、侧边栏、主页卡片、搜索索引、JS bundle、llms
└── public/   # KB_BUILD_VARIANT=public：market 路由 exclude、目录与 _meta/JS bundle 走过滤 catalog、主页去市场标题与卡片、
              # 物理删除 market/ 静态目录；sitemap/搜索索引/llms 均不含市场页面，check-build.mjs 全文件扫市场哨兵验证零泄漏
```

- 服务端 `kb-server.mjs` 对所有 GET 静态请求分流：有部门权限用户从 `market/` 视图读取（只看到完整站，侧边栏/主页/搜索体验与之前完全一致）；无权限或未登录用户（非 `/market/*` 请求）只从 `public/` 视图读取；`/market/*` 请求额外强制校验飞书 session + 部门归属。允许从 `market` 回退到 `public`（供跨视图旧标签页找通用静态资源），**绝不允许从 `public` 回退到 `market`**。
- `publish-release.mjs` 与网页保存/导入快路径都会先后构建两个视图（公开版复用完整版的 demo 与 TypeDoc 产物、跳过 tsc/demo/TypeDoc 重跑，额外耗时约几秒）并原子切换 `current`。
- **升级切换注意**：从单目录旧 release 升级到双视图后，先用停服 → `git pull` → `publish-release.mjs` → 启动的顺序生成首个双视图 release。若回滚到旧版 `initial`（单目录扁平 release），服务端仍会对 `/market/*` 路径对非成员返回 403，但 `initial` 内的侧边栏 HTML 可能残留市场入口链接（点击也是 403）；日常回滚请用 `--rollback-latest` 回到上一个双视图 release。
- **公开 GitHub 边界**：上述控制作用于 `wbgameshelf.dynv6.net/kb` 网页与 `kb-server.mjs` 的 HTTP 接口；GitHub 仓库 `siskosun/rill-dev-kb` 为公开仓库，源码 Markdown 与 Git 历史在 GitHub 上仍然公开。若未来要求源文件也保密，需将仓库私有化或把受限内容移出公开 Git（属另一层决策）。

## 3. 主机目录与文件权限

| 路径 | 属主 / 权限 | 说明 |
| --- | --- | --- |
| `/opt/rill-dev-kb/runtime/` | root（只读运行） | 官方 Node 22.23.4 Linux x64 运行时（不动试玩台 `/opt/wanba-shelf/node`） |
| `/opt/rill-dev-kb/repo/` | `rill-kb:rill-kb` | 从 GitHub 克隆的工作仓库（`npm ci` 已执行），SSH origin 使用仓库专用 deploy key |
| `/opt/rill-dev-kb/releases/<stamp>/` | `rill-kb:rill-kb` | 每次构建成功后的完整静态产物目录 |
| `/opt/rill-dev-kb/current` | symlink | 当前线上版本指针（原子切换），KB 每次请求解析其目标 |
| `/var/lib/rill-dev-kb/` | `rill-kb:rill-kb` `0700` | `HOME`、`.ssh/`（deploy key、known_hosts）、`sessions.json`（0600）、`agent-tokens.json`（0600，只存哈希）、`publish-state.json`、`logs/` 构建日志、npm 缓存 |
| `/etc/rill-dev-kb.env` | `root:rill-kb` `0640` | 全部运行环境变量与密钥（由服务器本地脚本从 `/etc/wanba-shelf.env` 复制飞书凭据/网段/管理员列表生成，密钥不出主机） |
| `/etc/systemd/system/rill-dev-kb.service` | `root:root` `0644` | 参考仓库 `deploy/rill-dev-kb.service.example` |

systemd 加固要点：`ProtectSystem=strict`、`ProtectHome=true`、`NoNewPrivileges=true`、`PrivateTmp=true`、`MemoryMax=1536M`、`ReadWritePaths=/opt/rill-dev-kb /var/lib/rill-dev-kb`，服务只绑定 `127.0.0.1:18120`（外部只能经 Caddy 内网白名单进入）。

### deploy key 与自动推送

- 服务器为 `rill-kb` 生成专用 ed25519 密钥对 `/var/lib/rill-dev-kb/.ssh/id_ed25519`（0600）。
- 公钥通过 GitHub 仓库 Settings → Deploy keys 添加为 **`siskosun/rill-dev-kb` 专用读写 deploy key**（`allow write`），不绑定个人账号私钥、不访问其他仓库。
- `GIT_SSH_COMMAND` 指定该私钥与独立 `known_hosts`（`/var/lib/rill-dev-kb/.ssh/known_hosts`，`StrictHostKeyChecking=accept-new`），放在 systemd drop-in 或环境配置中（不含密钥本体，可写 systemd unit）：

```ini
Environment=GIT_SSH_COMMAND=ssh -i /var/lib/rill-dev-kb/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/var/lib/rill-dev-kb/.ssh/known_hosts -o StrictHostKeyChecking=accept-new
```

## 4. 日常运维命令（在 `172.31.0.231` 上执行）

查看状态与日志：

```bash
systemctl status rill-dev-kb --no-pager
journalctl -u rill-dev-kb -f
ss -ltnp | grep 18120          # 应只看到 127.0.0.1:18120
curl -s http://127.0.0.1:18120/api/health
```

查看 release 与回滚（回滚只切 symlink，秒级生效，无需重启进程）：

```bash
# 下列 KB_* 路径变量也可直接 systemctl show rill-dev-kb -p Environment 取得，这里显式写出避免依赖环境
sudo -u rill-kb env \
  KB_RELEASES_DIR=/opt/rill-dev-kb/releases \
  KB_CURRENT_LINK=/opt/rill-dev-kb/current \
  /opt/rill-dev-kb/runtime/bin/node /opt/rill-dev-kb/repo/scripts/publish-release.mjs --list

# 回退到上一个非当前版本
sudo -u rill-kb env KB_RELEASES_DIR=/opt/rill-dev-kb/releases KB_CURRENT_LINK=/opt/rill-dev-kb/current \
  /opt/rill-dev-kb/runtime/bin/node /opt/rill-dev-kb/repo/scripts/publish-release.mjs --rollback-latest

# 或指定版本回滚（initial 为初始上线版本，永远保留）
sudo -u rill-kb env KB_RELEASES_DIR=/opt/rill-dev-kb/releases KB_CURRENT_LINK=/opt/rill-dev-kb/current \
  /opt/rill-dev-kb/runtime/bin/node /opt/rill-dev-kb/repo/scripts/publish-release.mjs --rollback-to initial
```

把外部（Agent 直接 push 到 GitHub `main`）的更新同步到线上：

```bash
cd /opt/rill-dev-kb/repo
sudo -u rill-kb env HOME=/var/lib/rill-dev-kb \
  GIT_SSH_COMMAND='ssh -i /var/lib/rill-dev-kb/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/var/lib/rill-dev-kb/.ssh/known_hosts -o StrictHostKeyChecking=accept-new' \
  PATH=/opt/rill-dev-kb/runtime/bin:/usr/bin:/bin \
  git pull --rebase origin main

sudo -u rill-kb env HOME=/var/lib/rill-dev-kb \
  PATH=/opt/rill-dev-kb/runtime/bin:/usr/bin:/bin \
  KB_REPO_DIR=/opt/rill-dev-kb/repo \
  KB_RELEASES_DIR=/opt/rill-dev-kb/releases \
  KB_CURRENT_LINK=/opt/rill-dev-kb/current \
  KB_BASE_PATH=/kb \
  KB_NODE_BIN=/opt/rill-dev-kb/runtime/bin/node \
  /opt/rill-dev-kb/runtime/bin/node scripts/publish-release.mjs
```

> 服务内置后台 Git 防抖推送（默认 4 秒防抖），通常无需手工 push。若需**运维手工**在服务器上执行 git 变更命令，请先确认管理接口 `/api/admin/status` 的 `gitSync.running === false` 且无保存进行中（必要时临时 `systemctl stop rill-dev-kb` 操作完再启动），避免手工 git 与后台推送同时操作 `.git` 索引锁。若后台同步因冲突失败，会在 `/api/admin/status` 的 `gitSync.state` 显示 `error` 并自动退避重试（最多 3 次）；冲突时服务内部已执行 `git rebase --abort` 保持工作区可继续提交，不要 `git reset --hard` 丢弃管理员的网页修改。

代码版本升级（仓库代码变更，非内容修改）：

```bash
cd /opt/rill-dev-kb/repo
sudo -u rill-kb env HOME=/var/lib/rill-dev-kb PATH=/opt/rill-dev-kb/runtime/bin:/usr/bin:/bin \
  GIT_SSH_COMMAND='ssh -i /var/lib/rill-dev-kb/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/var/lib/rill-dev-kb/.ssh/known_hosts' \
  git pull --ff-only origin main
sudo -u rill-kb env HOME=/var/lib/rill-dev-kb NPM_CONFIG_CACHE=/var/lib/rill-dev-kb/.npm \
  PATH=/opt/rill-dev-kb/runtime/bin:/usr/local/bin:/usr/bin:/bin \
  /opt/rill-dev-kb/runtime/bin/npm ci --prefix /opt/rill-dev-kb/repo
sudo systemctl restart rill-dev-kb
# 代码里含前端/构建改动时，同步执行上面的 publish-release.mjs 构建发布一次
```

Caddy 配置变更安全流程（不影响试玩台和 Halo）：

1. 先备份：`sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-rillkb-$(date +%Y%m%d%H%M%S)`
2. 编辑 `https://wbgameshelf.dynv6.net` 块。当前线上该站点块全文可直接参考 `deploy/caddy-wbgameshelf-kb.conf.example`（与线上 `/etc/caddy/Caddyfile` 中的站点块逐字一致）。注意**不要**改用裸 `handle` 块替代 `route`：实测 Caddy 默认指令排序会把 `handle` 放到 `respond @outside 403` 之前从而绕过非内网 403；`route` 内的 `reverse_proxy` 链才能保证 `@outside` 先执行。
3. 验证语法与路由树：`sudo /usr/local/bin/caddy validate --config /etc/caddy/Caddyfile`，并可用 `sudo /usr/local/bin/caddy adapt --config /etc/caddy/Caddyfile` 核对 `host: wbgameshelf.dynv6.net` 下中间件顺序为 body → encode → 403 → KB → 18000。
4. 优雅重载（不中断现有连接）：`sudo systemctl reload caddy`
5. 立即回归检查：
   - `curl -s -o /dev/null -w '%{http_code}\n' https://wbgameshelf.dynv6.net/` → 与改动前一致
   - `curl -s -o /dev/null -w '%{http_code}\n' https://wbgameshelf.dynv6.net/auth/login` → 302 到飞书（试玩台登录未受影响）
   - `curl -s -o /dev/null -w '%{http_code}\n' https://wbgameshelf.dynv6.net/kb/auth/login` → 302，`Location` 中 `redirect_uri` 为 `https%3A%2F%2Fwbgameshelf.dynv6.net%2Fauth%2Fcallback`
   - 不带 Cookie 请求 `/auth/callback` → 仍落到试玩台
6. 若任何异常：恢复第 1 步备份并再次 `systemctl reload caddy`。

## 5. 本地与 CI 测试

- `npm test`：含飞书 OAuth/PKCE、重放、跨租户拒绝、会话持久化、管理员矩阵（手机/非 PC 网段/公网/`ADMIN_IPS`/XFF 伪造）、CSRF/Origin 拦截、登出全清、Git 提交隔离、Bearer 与路径穿越的离线测试。
- `npm run test:e2e:live`：起临时仓库副本 + 本地 Git bare 远端 + 模拟飞书 HTTP 服务 + 模拟 Caddy（Cookie 分流回调）+ 独立 `kb-server.mjs` 子进程，用真实 Chrome 验证登录、搜索、Phaser 试玩、两次真实构建发布切换 symlink、权限拒绝、登出和 CSP 零报错；报告写入 `verification/live-server-e2e-report.json`。
