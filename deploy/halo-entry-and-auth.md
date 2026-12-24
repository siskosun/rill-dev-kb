# Halo 挂入口与公司网关鉴权说明（不改动 Halo 本身配置）

按选定方案一，Halo 只承担「门户入口跳转」，知识库文档与可玩 demo 由独立的 Rill 知识库服务承载。

> **当前已上线形态**：知识库已部署在试玩台/Halo 同一台主机（`172.31.0.231`），线上地址为 `https://wbgameshelf.dynv6.net/kb/`，通过 **Caddy 子路径反代 + 飞书登录与试玩台同规则管理员权限**保护（不再是裸静态只读站）。Halo 菜单直接添加自定义链接 `https://wbgameshelf.dynv6.net/kb/` 即可。部署、权限与回滚细节见同目录 **`online-server.md`**。下文保留 Halo 菜单操作步骤与备选独立域名/网关方案说明。

## 1. Halo 侧操作（在 Halo 后台手工点几下即可）

1. 进入 Halo 后台 → **外观 → 菜单**。
2. 选择现有前台导航菜单，添加一个 **自定义链接** 菜单项：
   - 名称：`研发知识库`（或 `Rill 开发文档`）
   - 链接：当前已上线的 `https://wbgameshelf.dynv6.net/kb/`（推荐直接填这个，飞书登录后可达），或未来新规划的独立子域名 `https://kb.你的公司域名/`
   - 打开方式：新标签页打开（可选，方便研发边看文档边回 Halo 页面）
3. 保存菜单即可。无需安装 Docsme、MCP Server 或其他 Halo 插件，也不会往 Halo 数据库导入任何文档。

## 2. 域名与子路径怎么选

| 方式 | 构建参数 | 优点 | 注意点 |
| --- | --- | --- | --- |
| **独立子域名**（推荐）`kb.example.com` | 默认即可（`base: '/'`） | 与 Halo 根路径完全隔离；不碰 Halo 官方不支持的子目录反代约束；证书可用泛域名证书 | 需要在公司 DNS/内网 DNS 加一条记录 |
| 同域子路径 `example.com/kb/` | `KB_BASE=kb npm run build` | 共享主域名 | 外层网关/Nginx 要把 `location /kb/` 放在 `location /`（反代 Halo）之前优先匹配本地静态目录；`alias` 末尾带 `/` |

子路径模式已内置进 `npm run verify` 的 `/kb/` 子路径阶段自动实测（干净构建 + 关闭持久缓存，对 `doc_build_subpath` 的全路由 HTML/`.md`、链接精确前缀和搜索回归做断言），并由 `npm run test:e2e:live` 在真实 Chrome 中验证 `/kb/` 下的搜索、Phaser 试玩 iframe 与在线编辑发布：`llms.txt` 链接、每页 `.md` 内的 demo 链接、`<PlayableDemo>` 的 iframe `src` 都会带上 `/kb/` 前缀。

## 3. 访问权限保护（二选一或叠加）

- **公司已有统一网关/SSO**：把知识库子域名（或 `/kb/` 路径）放到网关后面，配置仅允许公司成员或研发角色访问，未登录流量由网关跳 SSO。静态文件本身不需要改一行代码。
- **没有现成网关时**：在 Nginx/Caddy 层做简单保护（参考 `nginx-gateway.example.conf`）：
  - 最小方案：HTTPS + Basic Auth；
  - 多人独立账号：Authelia Lite（文件用户库 + SQLite，接 Nginx `auth_request`）；
  - 纯内网/VPN：确保静态端口只对内网网卡开放，或用 Tailscale Serve + ACL（同时封死非 tailnet 来源直连）。

注意：不要假设「放在 Halo 同一台服务器上」或「放在同一域名下」就会自动受 Halo 登录态保护——Halo 登录态只在请求进入 Halo 后端时生效，Nginx 直接发出的静态文件必须靠外层网关保护。
